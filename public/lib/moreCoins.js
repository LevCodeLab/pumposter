import { CHAINS, TRANSFER_TOPIC, padTopicAddress, unpadTopicAddress } from "./chains.js";
import { rpcBatch } from "./rpc.js";

const moreCoinsCache = new Map();

/**
 * Fetch trending + new active token metadata from GeckoTerminal in just 1-2 HTTP calls.
 * Reuses price, liquidity, MCap, symbol & logo so we avoid extra RPC metadata calls!
 */
async function fetchCandidateCoinsGecko(geckoSlug) {
  const byAddr = new Map();
  const endpoints = [
    `https://api.geckoterminal.com/api/v2/networks/${geckoSlug}/trending_pools?include=base_token`,
    `https://api.geckoterminal.com/api/v2/networks/${geckoSlug}/new_pools?include=base_token`,
  ];

  const responses = await Promise.all(
    endpoints.map((u) =>
      fetch(u, {
        headers: { accept: "application/json;version=20230203" },
        signal: AbortSignal.timeout(5000),
      })
        .then((r) => (r.ok ? r.json() : null))
        .catch(() => null)
    )
  );

  for (const json of responses) {
    if (!json) continue;
    const includedTokens = new Map();
    for (const inc of json.included || []) {
      if (inc.type === "token" && inc.attributes?.address) {
        includedTokens.set(inc.id, inc.attributes);
      }
    }
    for (const pool of json.data || []) {
      const baseId = pool?.relationships?.base_token?.data?.id;
      const tokAttr = includedTokens.get(baseId);
      const addr = (tokAttr?.address || baseId?.split("_").pop() || "").toLowerCase();
      if (!addr || !addr.startsWith("0x")) continue;

      const attr = pool.attributes || {};
      const existing = byAddr.get(addr);
      const liq = Number(attr.reserve_in_usd || 0);
      if (!existing || liq > existing.liquidityUsd) {
        byAddr.set(addr, {
          address: addr,
          symbol: tokAttr?.symbol || attr.name?.split("/")[0]?.trim() || addr.slice(0, 6),
          name: tokAttr?.name || null,
          imageUrl: tokAttr?.image_url && tokAttr.image_url !== "missing.png" ? tokAttr.image_url : null,
          priceUsd: attr.base_token_price_usd ? Number(attr.base_token_price_usd) : null,
          mcapUsd: attr.fdv_usd ? Number(attr.fdv_usd) : null,
          liquidityUsd: liq,
        });
      }
    }
  }
  return byAddr;
}

/**
 * Enrich discovered addresses (e.g. from Robinhood wildcard scan) in 1 single DexScreener batch.
 */
async function enrichFromDexScreener(addresses, dexscreenerId) {
  const byAddr = new Map();
  if (!addresses.length) return byAddr;
  try {
    const r = await fetch(
      `https://api.dexscreener.com/latest/dex/tokens/${addresses.slice(0, 30).join(",")}`,
      { signal: AbortSignal.timeout(5000) }
    );
    if (!r.ok) return byAddr;
    const j = await r.json();
    for (const p of j?.pairs || []) {
      if (String(p.chainId || "").toLowerCase() !== dexscreenerId) continue;
      const addr = p?.baseToken?.address?.toLowerCase();
      if (!addr) continue;
      const liq = Number(p.liquidity?.usd || 0);
      const prev = byAddr.get(addr);
      if (!prev || liq > prev.liquidityUsd) {
        byAddr.set(addr, {
          address: addr,
          symbol: p.baseToken?.symbol || addr.slice(0, 6),
          name: p.baseToken?.name || null,
          imageUrl: p.info?.imageUrl || null,
          priceUsd: p.priceUsd ? Number(p.priceUsd) : null,
          mcapUsd: p.marketCap || p.fdv || null,
          liquidityUsd: liq,
        });
      }
    }
  } catch {
    // Non-fatal
  }
  return byAddr;
}

/**
 * Find other common coins bought by the discovered common wallets.
 * - Robinhood Chain: 3 wildcard eth_getLogs calls (scans ALL tokens on chain!)
 * - BSC / EVM: 2 GeckoTerminal calls (40-60 active coins) + 4 address-array eth_getLogs calls!
 */
export async function findMoreCommonCoins({
  chainKey,
  headBlock,
  commonWallets,
  excludeContracts = [],
}) {
  const chain = CHAINS[chainKey];
  if (!chain) throw new Error(`Unsupported chain: ${chainKey}`);

  const excluded = new Set(excludeContracts.map((a) => a.toLowerCase()));
  // Exclude wrapped natives & stables so we surface actual meme/alt coins
  excluded.add("0xbb4cdb9cbd36b01bd1cbaebf2de08d9173bc095c"); // WBNB
  excluded.add("0x55d398326f99059ff775485246999027b3197955"); // USDT
  excluded.add("0x8ac76a51cc950d9822d68b83fe1ad97b32cd580d"); // USDC
  excluded.add("0xe9e7cea3dedca5984780bafc599bd69add087d56"); // BUSD
  excluded.add("0x8d0d000ee44948fc98c9b98a4fa4921476f08b0d"); // USD1
  excluded.add("0x4200000000000000000000000000000000000006"); // WETH

  const topWallets = commonWallets.slice(0, 30).map((w) => w.address.toLowerCase());
  if (!topWallets.length) return { coins: [], rpcCalls: 0, apiCalls: 0 };

  const cacheKey = `${chainKey}:${[...excluded].sort().join(",")}:${topWallets.slice(0, 5).join(",")}`;
  if (moreCoinsCache.has(cacheKey)) {
    return moreCoinsCache.get(cacheKey);
  }

  const paddedWallets = topWallets.map(padTopicAddress);
  const tokenToWallets = new Map(); // tokenAddr -> Set<walletAddr>
  let rpcCalls = 0;
  let apiCalls = 0;
  let geckoMeta = new Map();

  if (chainKey === "robinhood") {
    // Robinhood RPC allows wildcard eth_getLogs up to 30,000 blocks per call!
    const windowSpan = 30000;
    const windows = [
      [Math.max(0, headBlock - windowSpan + 1), headBlock],
      [Math.max(0, headBlock - windowSpan * 2 + 1), Math.max(0, headBlock - windowSpan)],
      [Math.max(0, headBlock - windowSpan * 3 + 1), Math.max(0, headBlock - windowSpan * 2)],
    ];

    for (let i = 0; i < windows.length; i++) {
      const [fromB, toB] = windows[i];
      if (fromB > toB) continue;
      rpcCalls += 1;
      const [res] = await rpcBatch(
        chain.rpcs,
        [
          {
            method: "eth_getLogs",
            params: [
              {
                fromBlock: "0x" + fromB.toString(16),
                toBlock: "0x" + toB.toString(16),
                topics: [TRANSFER_TOPIC, null, paddedWallets],
              },
            ],
          },
        ],
        { timeoutMs: 10000, startOffset: i }
      );
      for (const log of res?.result || []) {
        const tok = (log.address || "").toLowerCase();
        if (excluded.has(tok)) continue;
        const to = unpadTopicAddress(log.topics?.[2]);
        if (!to) continue;
        if (!tokenToWallets.has(tok)) tokenToWallets.set(tok, new Set());
        tokenToWallets.get(tok).add(to);
      }
    }

    const discoveredAddrs = [...tokenToWallets.keys()];
    if (discoveredAddrs.length) {
      apiCalls += 1;
      geckoMeta = await enrichFromDexScreener(discoveredAddrs, chain.dexscreenerId);
    }
  } else {
    // BSC & other EVMs: 2 GeckoTerminal calls -> prioritize low-cap (<$5M) meme coins first!
    apiCalls += 2;
    geckoMeta = await fetchCandidateCoinsGecko(chain.geckoSlug);
    const candidateAddrs = [...geckoMeta.values()]
      .filter((c) => !excluded.has(c.address))
      .sort((a, b) => {
        const aLow = a.mcapUsd && a.mcapUsd <= 5_000_000 ? 0 : 1;
        const bLow = b.mcapUsd && b.mcapUsd <= 5_000_000 ? 0 : 1;
        if (aLow !== bLow) return aLow - bLow;
        return (b.liquidityUsd || 0) - (a.liquidityUsd || 0);
      })
      .map((c) => c.address)
      .slice(0, 30);

    if (candidateAddrs.length) {
      const addrGroups = [];
      for (let i = 0; i < candidateAddrs.length; i += 10) {
        addrGroups.push(candidateAddrs.slice(i, i + 10));
      }
      const span = 10000;
      const windows = [0, 1, 2].map((k) => [
        Math.max(0, headBlock - (k + 1) * span + 1),
        Math.max(0, headBlock - k * span),
      ]);

      // Use PublicNode first for 10k-block address-array queries (dRPC free caps at 100 blocks)
      const logRpcs =
        chainKey === "bsc"
          ? [...new Set(["https://bsc-rpc.publicnode.com", ...chain.rpcs])]
          : chain.rpcs;

      const jobs = [];
      for (const addrs of addrGroups) {
        for (const [fromB, toB] of windows) {
          jobs.push({ addrs, fromB, toB });
        }
      }

      const results = await Promise.all(
        jobs.map((job, idx) => {
          rpcCalls += 1;
          return rpcBatch(
            logRpcs,
            [
              {
                method: "eth_getLogs",
                params: [
                  {
                    address: job.addrs,
                    fromBlock: "0x" + job.fromB.toString(16),
                    toBlock: "0x" + job.toB.toString(16),
                    topics: [TRANSFER_TOPIC, null, paddedWallets],
                  },
                ],
              },
            ],
            { timeoutMs: 10000, startOffset: 0 }
          );
        })
      );

      for (const [res] of results) {
        for (const log of res?.result || []) {
          const tok = (log.address || "").toLowerCase();
          if (excluded.has(tok)) continue;
          const to = unpadTopicAddress(log.topics?.[2]);
          if (!to) continue;
          if (!tokenToWallets.has(tok)) tokenToWallets.set(tok, new Set());
          tokenToWallets.get(tok).add(to);
        }
      }
    }
  }

  const coins = [...tokenToWallets.entries()]
    .map(([addr, wSet]) => {
      const meta = geckoMeta.get(addr) || {};
      return {
        address: addr,
        commonWalletsCount: wSet.size,
        checkedWalletsCount: topWallets.length,
        symbol: meta.symbol || addr.slice(0, 6),
        name: meta.name || null,
        imageUrl: meta.imageUrl || null,
        priceUsd: meta.priceUsd ?? null,
        mcapUsd: meta.mcapUsd ?? null,
        liquidityUsd: meta.liquidityUsd ?? 0,
      };
    })
    .filter((c) => c.commonWalletsCount >= 1)
    .sort((a, b) => {
      if (b.commonWalletsCount !== a.commonWalletsCount) {
        return b.commonWalletsCount - a.commonWalletsCount;
      }
      const aLow = a.mcapUsd && a.mcapUsd <= 10_000_000 ? 0 : 1;
      const bLow = b.mcapUsd && b.mcapUsd <= 10_000_000 ? 0 : 1;
      if (aLow !== bLow) return aLow - bLow;
      return b.liquidityUsd - a.liquidityUsd;
    });

  const out = { coins, rpcCalls, apiCalls };
  moreCoinsCache.set(cacheKey, out);
  return out;
}
