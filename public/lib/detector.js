import {
  CHAINS,
  EVM_CANDIDATE_ORDER,
  isEvmAddress,
  isSolanaAddress,
  normalizeEvm,
  resolveChainKey,
} from "./chains.js";
import { probeContractsOnChain } from "./rpc.js";

/**
 * Fetch DexScreener pair metadata for up to 30 tokens in ONE HTTP call.
 * Returns Map<lowercaseTokenAddr, Array<PairSummary>>
 */
async function fetchDexScreenerBatch(addresses, stats) {
  const byToken = new Map();
  if (!addresses.length) return byToken;
  try {
    if (stats) stats.apiHttpCalls += 1;
    const url = `https://api.dexscreener.com/latest/dex/tokens/${addresses.slice(0, 30).join(",")}`;
    const res = await fetch(url, { signal: AbortSignal.timeout(5000) });
    if (!res.ok) return byToken;
    const json = await res.json();
    const pairs = Array.isArray(json?.pairs) ? json.pairs : [];
    for (const p of pairs) {
      const baseAddr = p?.baseToken?.address?.toLowerCase();
      if (!baseAddr) continue;
      if (!byToken.has(baseAddr)) byToken.set(baseAddr, []);
      byToken.get(baseAddr).push({
        chainId: String(p.chainId || "").toLowerCase(),
        dexId: p.dexId,
        pairAddress: p.pairAddress?.toLowerCase() || null,
        pairCreatedAtMs: typeof p.pairCreatedAt === "number" ? p.pairCreatedAt : null,
        liquidityUsd: Number(p.liquidity?.usd || 0),
        priceUsd: p.priceUsd ? Number(p.priceUsd) : null,
        txns24h: (p.txns?.h24?.buys || 0) + (p.txns?.h24?.sells || 0),
        volume24hUsd: Number(p.volume?.h24 || 0),
        baseName: p.baseToken?.name || null,
        baseSymbol: p.baseToken?.symbol || null,
        imageUrl: p.info?.imageUrl || null,
      });
    }
  } catch {
    // Non-fatal; on-chain RPC verification still works independently
  }
  return byToken;
}

/**
 * Fallback pool lookup via GeckoTerminal for tokens not yet returned by DexScreener.
 */
async function fetchGeckoTokenPools(geckoSlug, addr, stats) {
  try {
    if (stats) stats.apiHttpCalls += 1;
    const url = `https://api.geckoterminal.com/api/v2/networks/${geckoSlug}/tokens/${addr}/pools?page=1`;
    const res = await fetch(url, {
      headers: { accept: "application/json;version=20230203" },
      signal: AbortSignal.timeout(4500),
    });
    if (!res.ok) return [];
    const json = await res.json();
    const data = Array.isArray(json?.data) ? json.data : [];
    return data.map((p) => {
      const attr = p?.attributes || {};
      const createdIso = attr.pool_created_at;
      const createdMs = createdIso ? Date.parse(createdIso) : null;
      return {
        pairAddress: attr.address?.toLowerCase() || null,
        pairCreatedAtMs: Number.isFinite(createdMs) ? createdMs : null,
        liquidityUsd: Number(attr.reserve_in_usd || 0),
        txns24h:
          (attr.transactions?.h24?.buys || 0) + (attr.transactions?.h24?.sells || 0),
      };
    });
  } catch {
    return [];
  }
}

/**
 * Estimate contract/pool launch block from pairCreatedAtMs with a conservative safety margin.
 */
export function estimateStartBlock(headBlock, pairCreatedAtMs, avgBlockTimeSec) {
  if (!headBlock || !pairCreatedAtMs) return null;
  const ageSec = Math.max(0, (Date.now() - pairCreatedAtMs) / 1000);
  const blocksAgo = Math.ceil(ageSec / avgBlockTimeSec);
  // Add 15% + 10,000-block safety padding so we never miss pre-LP / curve mints & buys
  const padded = Math.ceil(blocksAgo * 1.15) + 10000;
  return Math.max(0, headBlock - padded);
}

const contractMetaCache = new Map(); // addr -> { ts, chainKey, info }
const headBlockCache = new Map(); // chainKey -> { ts, headBlock }
const META_TTL_MS = 5 * 60 * 1000;
const HEAD_TTL_MS = 3000;

/**
 * Auto-detect chain, verify every contract exists on-chain, and gather launch block hints.
 */
export async function detectAndVerifyContracts(rawContracts, { chainHint, stats, bypassCache = false } = {}) {
  const cleaned = [...new Set(rawContracts.map((c) => String(c).trim()).filter(Boolean))];
  if (cleaned.length < 2) {
    throw Object.assign(new Error("Provide at least 2 smart contract addresses."), {
      statusCode: 400,
    });
  }

  const evmInputs = [];
  const solInputs = [];
  const invalidInputs = [];

  for (const c of cleaned) {
    if (isEvmAddress(c)) evmInputs.push(normalizeEvm(c));
    else if (isSolanaAddress(c)) solInputs.push(c);
    else invalidInputs.push(c);
  }

  if (invalidInputs.length) {
    throw Object.assign(
      new Error(`Invalid contract address format: ${invalidInputs.join(", ")}`),
      { statusCode: 400 }
    );
  }

  if (solInputs.length && evmInputs.length) {
    throw Object.assign(
      new Error("Mixed Solana and EVM addresses cannot share on-chain wallets."),
      { statusCode: 400 }
    );
  }

  if (solInputs.length) {
    const ds = await fetchDexScreenerBatch(solInputs, stats);
    return {
      ecosystem: "solana",
      chain: "solana",
      contracts: solInputs.map((addr) => ({
        address: addr,
        verified: ds.has(addr.toLowerCase()),
        pairs: ds.get(addr.toLowerCase()) || [],
      })),
      unsupportedReason:
        "Solana/Pump.fun address detected. Cross-wallet historical log intersection in this API currently executes on EVM chains (BSC & Robinhood Chain); Solana requires getSignaturesForAddress/Helius.",
    };
  }

  // Fast-path: if all contracts are already in contractMetaCache on the same chain, skip multi-chain probing!
  const now = Date.now();
  if (!bypassCache) {
    const cachedEntries = evmInputs.map((a) => contractMetaCache.get(a));
    if (
      cachedEntries.every((e) => e && now - e.ts < META_TTL_MS) &&
      new Set(cachedEntries.map((e) => e.chainKey)).size === 1
    ) {
      const chainKey = cachedEntries[0].chainKey;
      const chain = CHAINS[chainKey];
      if (!chainHint || resolveChainKey(chainHint) === chainKey) {
        let cachedHead = headBlockCache.get(chainKey);
        if (!cachedHead || now - cachedHead.ts > HEAD_TTL_MS) {
          const { rpcSingle } = await import("./rpc.js");
          const hexHead = await rpcSingle(chain.rpcs, "eth_blockNumber", [], { stats });
          cachedHead = { ts: Date.now(), headBlock: Number(BigInt(hexHead)) };
          headBlockCache.set(chainKey, cachedHead);
        }
        return {
          ecosystem: "evm",
          chain: chain.key,
          chainId: chain.chainId,
          chainName: chain.name,
          headBlock: cachedHead.headBlock,
          contracts: cachedEntries.map((e) => e.info),
        };
      }
    }
  }

  const resolvedHint = resolveChainKey(chainHint);
  let candidateChains = resolvedHint
    ? [resolvedHint]
    : EVM_CANDIDATE_ORDER;

  // DexScreener-First Short-Circuit (~300ms): if DexScreener already maps ALL contracts
  // to a single supported chain, verify ONLY on that chain instead of waiting for all 5!
  const dsByToken = await fetchDexScreenerBatch(evmInputs, stats);
  if (!resolvedHint && dsByToken.size === evmInputs.length) {
    const chainSets = evmInputs.map((addr) => {
      const pairs = dsByToken.get(addr) || [];
      return new Set(
        pairs.map((p) => resolveChainKey(p.chainId)).filter(Boolean)
      );
    });
    const commonDexChains = EVM_CANDIDATE_ORDER.filter((ck) =>
      chainSets.every((s) => s.has(ck))
    );
    if (commonDexChains.length === 1) {
      candidateChains = commonDexChains;
    } else if (commonDexChains.length > 1) {
      candidateChains = commonDexChains;
    }
  }

  const chainProbes = await Promise.all(
    candidateChains.map(async (key) => {
      try {
        const res = await probeContractsOnChain(CHAINS[key], evmInputs, { stats });
        return { key, ok: true, ...res };
      } catch (err) {
        return { key, ok: false, error: err.message, headBlock: null, contracts: {} };
      }
    })
  );

  // Score each candidate chain by how many contracts exist on it + DEX presence
  const chainScores = chainProbes
    .filter((p) => p.ok)
    .map((p) => {
      let existCount = 0;
      let erc20Count = 0;
      let dexMatches = 0;
      let totalLiq = 0;
      for (const addr of evmInputs) {
        const info = p.contracts[addr];
        if (info?.exists) existCount += 1;
        if (info?.isErc20Like) erc20Count += 1;
        const pairs = (dsByToken.get(addr) || []).filter(
          (pair) => pair.chainId === CHAINS[p.key].dexscreenerId
        );
        if (pairs.length) dexMatches += 1;
        for (const pair of pairs) totalLiq += pair.liquidityUsd || 0;
      }
      return {
        ...p,
        existCount,
        erc20Count,
        dexMatches,
        totalLiq,
        score: existCount * 1000 + erc20Count * 100 + dexMatches * 50 + Math.min(totalLiq, 1e7) / 1e5,
      };
    })
    .sort((a, b) => b.score - a.score);

  const best = chainScores[0];
  if (!best || best.existCount === 0) {
    throw Object.assign(
      new Error("None of the provided addresses contain deployed contract bytecode on checked chains."),
      {
        statusCode: 404,
        details: chainProbes.map((c) => ({
          chain: c.key,
          ok: c.ok,
          error: c.error || null,
          existCount: c.ok ? Object.values(c.contracts || {}).filter((x) => x.exists).length : 0,
        })),
      }
    );
  }

  const chain = CHAINS[best.key];
  const missingOnBest = evmInputs.filter((a) => !best.contracts[a]?.exists);
  if (missingOnBest.length) {
    // Check if those missing contracts exist on a DIFFERENT chain so we give a crystal-clear diagnostic
    const foundElsewhere = {};
    for (const m of missingOnBest) {
      foundElsewhere[m] = chainScores
        .filter((c) => c.contracts[m]?.exists)
        .map((c) => c.key);
    }
    throw Object.assign(
      new Error(
        `Contracts do not all live on the same chain (best match: ${chain.name}). Missing on ${chain.key}: ${missingOnBest.join(", ")}`
      ),
      { statusCode: 422, bestChain: chain.key, foundElsewhere }
    );
  }

  // Enrich each verified contract with pair addresses & estimated creation block
  const verifiedContracts = await Promise.all(
    evmInputs.map(async (addr) => {
      const onChain = best.contracts[addr];
      let pairs = (dsByToken.get(addr) || []).filter(
        (p) => p.chainId === chain.dexscreenerId
      );
      if (!pairs.length) {
        pairs = await fetchGeckoTokenPools(chain.geckoSlug, addr, stats);
      }

      const pairAddresses = [...new Set(pairs.map((p) => p.pairAddress).filter(Boolean))];
      const createdTimes = pairs.map((p) => p.pairCreatedAtMs).filter(Boolean);
      const earliestPairMs = createdTimes.length ? Math.min(...createdTimes) : null;
      const estimatedStartBlock = estimateStartBlock(
        best.headBlock,
        earliestPairMs,
        chain.avgBlockTimeSec
      );
      const txns24h = pairs.reduce((acc, p) => acc + (p.txns24h || 0), 0);
      const liquidityUsd = pairs.reduce((acc, p) => acc + (p.liquidityUsd || 0), 0);

      return {
        address: addr,
        chain: chain.key,
        chainId: chain.chainId,
        verified: true,
        isErc20Like: onChain.isErc20Like,
        symbol: onChain.symbol || pairs[0]?.baseSymbol || null,
        name: onChain.name || pairs[0]?.baseName || null,
        decimals: onChain.decimals,
        totalSupplyRaw: onChain.totalSupplyRaw,
        bytecodeBytes: onChain.bytecodeBytes,
        pairAddresses,
        earliestPairCreatedAt: earliestPairMs ? new Date(earliestPairMs).toISOString() : null,
        estimatedStartBlock,
        txns24h,
        liquidityUsd: Math.round(liquidityUsd * 100) / 100,
        priceUsd: pairs[0]?.priceUsd ?? null,
        imageUrl: pairs.find((p) => p.imageUrl)?.imageUrl ?? null,
      };
    })
  );

  headBlockCache.set(chain.key, { ts: Date.now(), headBlock: best.headBlock });
  for (const info of verifiedContracts) {
    contractMetaCache.set(info.address, { ts: Date.now(), chainKey: chain.key, info });
  }

  return {
    ecosystem: "evm",
    chain: chain.key,
    chainId: chain.chainId,
    chainName: chain.name,
    headBlock: best.headBlock,
    contracts: verifiedContracts,
  };
}
