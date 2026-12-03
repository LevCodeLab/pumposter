import { CHAINS } from "./chains.js";

const TOKEN_PROGRAM_ID = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
const ATA_PROGRAM_ID = "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL";
const MIN_AVG_BUY_USD = 5; // Silent global rule: skip wallets with avg buy < $5

const B58_ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
const ED25519_P = (1n << 255n) - 19n;
const ED25519_D =
  37095705934669439343138083508754565189542113879843219016388785533085940283555n;

function b58Decode(str) {
  const bytes = [0];
  for (const ch of str) {
    const c = B58_ALPHABET.indexOf(ch);
    if (c < 0) throw new Error(`Invalid Base58 address: ${str}`);
    let carry = c;
    for (let i = 0; i < bytes.length; i++) {
      carry += bytes[i] * 58;
      bytes[i] = carry & 0xff;
      carry >>= 8;
    }
    while (carry > 0) {
      bytes.push(carry & 0xff);
      carry >>= 8;
    }
  }
  for (const ch of str) {
    if (ch === "1") bytes.push(0);
    else break;
  }
  return new Uint8Array(bytes.reverse());
}

function b58Encode(bytes) {
  const digits = [0];
  for (let i = 0; i < bytes.length; i++) {
    let carry = bytes[i];
    for (let j = 0; j < digits.length; j++) {
      carry += digits[j] << 8;
      digits[j] = carry % 58;
      carry = (carry / 58) | 0;
    }
    while (carry > 0) {
      digits.push(carry % 58);
      carry = (carry / 58) | 0;
    }
  }
  let res = "";
  for (let i = 0; i < bytes.length && bytes[i] === 0; i++) res += "1";
  for (let i = digits.length - 1; i >= 0; i--) res += B58_ALPHABET[digits[i]];
  return res;
}

function modP(a) {
  const r = a % ED25519_P;
  return r >= 0n ? r : r + ED25519_P;
}

function modPow(base, exp) {
  let res = 1n;
  let b = modP(base);
  while (exp > 0n) {
    if (exp & 1n) res = (res * b) % ED25519_P;
    b = (b * b) % ED25519_P;
    exp >>= 1n;
  }
  return res;
}

function isOnEd25519Curve(bytes32) {
  let y = 0n;
  for (let i = 0; i < 32; i++) {
    let b = bytes32[i];
    if (i === 31) b &= 0x7f;
    y |= BigInt(b) << BigInt(8 * i);
  }
  if (y >= ED25519_P) return false;
  const y2 = modP(y * y);
  const u = modP(y2 - 1n);
  const v = modP(ED25519_D * y2 + 1n);
  const x2 = modP(u * modPow(v, ED25519_P - 2n));
  if (x2 === 0n) return (bytes32[31] & 0x80) === 0;
  return modPow(x2, (ED25519_P - 1n) >> 1n) === 1n;
}

const ataCache = new Map();

export async function deriveSolanaAta(walletStr, mintStr) {
  const key = `${walletStr}:${mintStr}`;
  if (ataCache.has(key)) return ataCache.get(key);

  const wallet = b58Decode(walletStr);
  const tokenProg = b58Decode(TOKEN_PROGRAM_ID);
  const mint = b58Decode(mintStr);
  const ataProg = b58Decode(ATA_PROGRAM_ID);
  const marker = new TextEncoder().encode("ProgramDerivedAddress");

  for (let nonce = 255; nonce >= 0; nonce--) {
    const buf = new Uint8Array(
      wallet.length + tokenProg.length + mint.length + 1 + ataProg.length + marker.length
    );
    let o = 0;
    buf.set(wallet, o); o += wallet.length;
    buf.set(tokenProg, o); o += tokenProg.length;
    buf.set(mint, o); o += mint.length;
    buf[o++] = nonce;
    buf.set(ataProg, o); o += ataProg.length;
    buf.set(marker, o);
    const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", buf));
    if (!isOnEd25519Curve(hash)) {
      const ata = b58Encode(hash);
      ataCache.set(key, ata);
      return ata;
    }
  }
  return null;
}

function decodeBase64ToBytes(b64) {
  if (typeof atob === "function") {
    const bin = atob(b64);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  }
  return new Uint8Array(Buffer.from(b64, "base64"));
}

function readU64LE(bytes, offset = 0) {
  let val = 0n;
  for (let i = 7; i >= 0; i--) {
    val = (val << 8n) | BigInt(bytes[offset + i] || 0);
  }
  return val;
}

async function solRpcCall(method, params, stats) {
  const rpcs = CHAINS.solana.rpcs || ["https://solana-rpc.publicnode.com"];
  for (const url of rpcs) {
    try {
      if (stats) stats.rpcHttpCalls += 1;
      const res = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
        signal: AbortSignal.timeout(5500),
      });
      if (!res.ok) continue;
      const json = await res.json();
      if (json?.error) continue;
      return json?.result;
    } catch {
      // Try next RPC
    }
  }
  return null;
}

async function fetchSolanaDexMeta(mints, stats) {
  const byMint = new Map();
  try {
    if (stats) stats.apiHttpCalls += 1;
    const url = `https://api.dexscreener.com/tokens/v1/solana/${mints.slice(0, 30).join(",")}`;
    const res = await fetch(url, { signal: AbortSignal.timeout(5500) });
    if (!res.ok) return byMint;
    const pairs = await res.json();
    if (!Array.isArray(pairs)) return byMint;

    for (const p of pairs) {
      const mint = p?.baseToken?.address;
      if (!mint) continue;
      if (!byMint.has(mint)) byMint.set(mint, []);
      byMint.get(mint).push({
        pairAddress: p.pairAddress || null,
        dexId: p.dexId || null,
        liquidityUsd: Number(p.liquidity?.usd || 0),
        priceUsd: p.priceUsd ? Number(p.priceUsd) : 0,
        marketCapUsd: Number(p.marketCap || p.fdv || 0),
        txns24h: (p.txns?.h24?.buys || 0) + (p.txns?.h24?.sells || 0),
        symbol: p.baseToken?.symbol || null,
        name: p.baseToken?.name || null,
        imageUrl: p.info?.imageUrl || null,
      });
    }
  } catch {
    // Non-fatal
  }
  return byMint;
}

async function fetchGeckoSolPoolsFallback(mint, stats) {
  try {
    if (stats) stats.apiHttpCalls += 1;
    const res = await fetch(
      `https://api.geckoterminal.com/api/v2/networks/solana/tokens/${mint}/pools?page=1`,
      { headers: { accept: "application/json;version=20230203" }, signal: AbortSignal.timeout(4500) }
    );
    if (!res.ok) return [];
    const json = await res.json();
    return (Array.isArray(json?.data) ? json.data : [])
      .map((p) => ({
        pairAddress: p?.attributes?.address || null,
        liquidityUsd: Number(p?.attributes?.reserve_in_usd || 0),
        priceUsd: Number(p?.attributes?.base_token_price_usd || 0),
        marketCapUsd: Number(p?.attributes?.fdv_usd || p?.attributes?.market_cap_usd || 0),
        txns24h:
          (p?.attributes?.transactions?.h24?.buys || 0) +
          (p?.attributes?.transactions?.h24?.sells || 0),
      }))
      .filter((x) => x.pairAddress);
  } catch {
    return [];
  }
}

async function fetchPoolTrades(poolAddress, stats) {
  try {
    if (stats) stats.apiHttpCalls += 1;
    const res = await fetch(
      `https://api.geckoterminal.com/api/v2/networks/solana/pools/${poolAddress}/trades`,
      { headers: { accept: "application/json;version=20230203" }, signal: AbortSignal.timeout(5500) }
    );
    if (!res.ok) return [];
    const json = await res.json();
    return Array.isArray(json?.data) ? json.data : [];
  } catch {
    return [];
  }
}

/**
 * Zero-key Solana Common Wallet Scanner:
 * 1. DexScreener 1-call multi-mint pool discovery (exact Base58 pair addresses + MCap/price).
 * 2. Parallel GeckoTerminal pool trade fetch across top pools per mint (300 trades/pool).
 * 3. Intersects wallets across all mints & silently enforces avg buy >= $5.
 * 4. Derives ATAs locally in pure JS + 1-call `getMultipleAccounts` on-chain balance check.
 */
export async function findCommonWalletsSolana({ contracts, stats }) {
  const tStart = performance.now();
  const mints = [...new Set(contracts.map((c) => String(c).trim()).filter(Boolean))];
  if (mints.length < 2) {
    throw Object.assign(new Error("Provide at least 2 Solana token mints."), { statusCode: 400 });
  }

  const tDetect0 = performance.now();
  const dexMap = await fetchSolanaDexMeta(mints, stats);

  const verified = [];
  const excludedAddrs = new Set(mints);

  await Promise.all(
    mints.map(async (mint) => {
      let pools = dexMap.get(mint) || [];
      if (!pools.length) {
        pools = await fetchGeckoSolPoolsFallback(mint, stats);
      }
      pools.sort((a, b) => (b.liquidityUsd || 0) - (a.liquidityUsd || 0));
      const top = pools[0] || {};
      const poolAddrs = pools
        .slice(0, 2)
        .map((p) => p.pairAddress)
        .filter(Boolean);
      for (const pa of poolAddrs) excludedAddrs.add(pa);

      const priceUsd = top.priceUsd || 0;
      const marketCapUsd = top.marketCapUsd || 0;
      const impliedSupply = priceUsd > 0 && marketCapUsd > 0 ? marketCapUsd / priceUsd : 0;

      verified.push({
        address: mint,
        symbol: top.symbol || mint.slice(0, 5),
        name: top.name || "Solana Token",
        decimals: 6,
        priceUsd: priceUsd || null,
        marketCapUsd: marketCapUsd || null,
        impliedSupply,
        liquidityUsd: top.liquidityUsd || 0,
        txns24h: pools.reduce((s, p) => s + (p.txns24h || 0), 0),
        pairAddresses: poolAddrs,
        imageUrl: top.imageUrl || null,
        verified: poolAddrs.length > 0,
      });
    })
  );

  // Preserve original mint order or sort smallest-first (by pool count / txns)
  const detectMs = Math.round((performance.now() - tDetect0) * 100) / 100;

  // 2. Fetch trades across all top pools in parallel
  const tFetch0 = performance.now();
  const perMintWallets = new Map(); // mint -> Map<wallet, stat>

  await Promise.all(
    verified.map(async (tok) => {
      const wMap = new Map();
      perMintWallets.set(tok.address, wMap);
      if (!tok.pairAddresses.length) return;

      const poolTradeArrays = await Promise.all(
        tok.pairAddresses.map((pa) => fetchPoolTrades(pa, stats))
      );
      const seenTx = new Set();

      for (const trades of poolTradeArrays) {
        for (const item of trades) {
          const attr = item?.attributes;
          if (!attr?.tx_from_address || !attr?.tx_hash) continue;
          const wallet = attr.tx_from_address;
          if (excludedAddrs.has(wallet)) continue;

          const dedupKey = `${attr.tx_hash}:${wallet}`;
          if (seenTx.has(dedupKey)) continue;
          seenTx.add(dedupKey);

          const isBuy = attr.kind === "buy";
          const usdValue = Number(attr.volume_in_usd || 0);
          const tokenAmt = isBuy
            ? Number(attr.to_token_amount || 0)
            : Number(attr.from_token_amount || 0);
          const tradePx = isBuy
            ? Number(attr.price_to_in_usd || 0) || (tokenAmt > 0 ? usdValue / tokenAmt : 0)
            : Number(attr.price_from_in_usd || 0) || (tokenAmt > 0 ? usdValue / tokenAmt : 0);
          const mcapUsd =
            tok.impliedSupply > 0 && tradePx > 0
              ? tradePx * tok.impliedSupply
              : tok.marketCapUsd || 0;
          const tsMs = attr.block_timestamp ? Date.parse(attr.block_timestamp) : 0;

          let st = wMap.get(wallet);
          if (!st) {
            st = {
              inCount: 0,
              outCount: 0,
              boughtQty: 0,
              soldQty: 0,
              spentUsd: 0,
              receivedUsd: 0,
              firstBuyMs: Infinity,
              firstInTxHash: null,
              firstBuyMcapUsd: 0,
              firstBuyUsd: 0,
              firstMs: Infinity,
              lastMs: 0,
              txns: [],
            };
            wMap.set(wallet, st);
          }

          if (isBuy) {
            st.inCount += 1;
            st.boughtQty += tokenAmt;
            st.spentUsd += usdValue;
            if (tsMs && tsMs < st.firstBuyMs) {
              st.firstBuyMs = tsMs;
              st.firstInTxHash = attr.tx_hash;
              st.firstBuyMcapUsd = mcapUsd;
              st.firstBuyUsd = usdValue;
            }
          } else {
            st.outCount += 1;
            st.soldQty += tokenAmt;
            st.receivedUsd += usdValue;
          }

          if (tsMs && tsMs < st.firstMs) st.firstMs = tsMs;
          if (tsMs && tsMs > st.lastMs) st.lastMs = tsMs;
          st.txns.push({
            txHash: attr.tx_hash,
            side: isBuy ? "BUY" : "SELL",
            symbol: tok.symbol,
            tokenAddr: tok.address,
            usdValue,
            mcapUsd,
            timestampMs: tsMs,
            ageSec: tsMs ? Math.max(0, (Date.now() - tsMs) / 1000) : 0,
          });
        }
      }
    })
  );

  // 3. Intersect across all mints
  const mintMaps = verified.map((t) => perMintWallets.get(t.address));
  let commonAddrs = [];
  if (mintMaps.length >= 2 && mintMaps[0]) {
    for (const addr of mintMaps[0].keys()) {
      if (mintMaps.every((m) => m && m.has(addr))) {
        commonAddrs.push(addr);
      }
    }
  }

  // 4. Silent < $5 avg buy filter + build wallet objects
  const candidates = [];
  for (const addr of commonAddrs) {
    let totalBuyUsd = 0;
    let totalBuyCount = 0;
    for (const tok of verified) {
      const st = perMintWallets.get(tok.address)?.get(addr);
      if (!st) continue;
      totalBuyUsd += st.spentUsd;
      totalBuyCount += st.inCount;
    }
    const avgBuyUsd = totalBuyCount > 0 ? totalBuyUsd / totalBuyCount : 0;
    if (totalBuyCount > 0 && avgBuyUsd < MIN_AVG_BUY_USD) {
      continue; // Silent rule: skip avg buy under $5
    }
    candidates.push({ addr, avgBuyUsd });
  }

  const fetchMs = Math.round((performance.now() - tFetch0) * 100) / 100;

  // 5. 1-call local ATA derivation + getMultipleAccounts live balance check (top 45 candidates)
  const liveBalances = new Map(); // `${addr}:${mint}` -> uiBalance
  const checkPairs = [];
  for (const { addr } of candidates.slice(0, 45)) {
    for (const tok of verified) {
      checkPairs.push({ addr, mint: tok.address });
    }
  }

  if (checkPairs.length > 0) {
    try {
      const ataList = await Promise.all(
        checkPairs.map((p) => deriveSolanaAta(p.addr, p.mint).catch(() => null))
      );
      const validIndices = [];
      const validAtas = [];
      ataList.forEach((ata, idx) => {
        if (ata) {
          validIndices.push(idx);
          validAtas.push(ata);
        }
      });

      // Chunk 100 per getMultipleAccounts call
      for (let i = 0; i < validAtas.length; i += 100) {
        const chunkAtas = validAtas.slice(i, i + 100);
        const res = await solRpcCall(
          "getMultipleAccounts",
          [chunkAtas, { encoding: "base64", dataSlice: { offset: 64, length: 8 } }],
          stats
        );
        const vals = res?.value;
        if (Array.isArray(vals)) {
          for (let j = 0; j < vals.length; j++) {
            const pair = checkPairs[validIndices[i + j]];
            const acc = vals[j];
            if (!acc || !acc.data?.[0]) {
              liveBalances.set(`${pair.addr}:${pair.mint}`, 0);
            } else {
              const raw = readU64LE(decodeBase64ToBytes(acc.data[0]), 0);
              liveBalances.set(`${pair.addr}:${pair.mint}`, Number(raw) / 1e6);
            }
          }
        }
      }
    } catch {
      // Non-fatal; fallback to trade net quantity
    }
  }

  // 6. Assemble final commonWallets + precomputed Entry MC & Exact PnL
  const commonWallets = candidates.map(({ addr, avgBuyUsd }) => {
    const perContract = {};
    const perCoinEntry = {};
    const perContractPnl = {};
    let exitedAll = true;
    let holdingAny = false;
    let totalTrades = 0;
    let totalSpentUsd = 0;
    let totalReceivedUsd = 0;
    let totalUnrealizedUsd = 0;
    let exactEnterMs = Infinity;
    let exactExitMs = 0;
    let maxEntryMcap = 0;
    let hasAllEntries = true;
    const allTxns = [];

    for (const tok of verified) {
      const st = perMintWallets.get(tok.address).get(addr);
      const onChainKey = `${addr}:${tok.address}`;
      const netTradeQty = Math.max(0, st.boughtQty - st.soldQty);
      const holdQty = liveBalances.has(onChainKey) ? liveBalances.get(onChainKey) : netTradeQty;
      const currentlyHolding = holdQty > 0.0001;
      const exited = st.inCount > 0 && !currentlyHolding;

      if (currentlyHolding) {
        exitedAll = false;
        holdingAny = true;
      }

      const rawHold = BigInt(Math.round(holdQty * 1e6)).toString();
      const rawBought = BigInt(Math.round(st.boughtQty * 1e6)).toString();
      const rawSold = BigInt(Math.round(st.soldQty * 1e6)).toString();

      perContract[tok.address] = {
        inTransfers: st.inCount,
        outTransfers: st.outCount,
        currentlyHolding,
        exited,
        everSold: st.outCount > 0,
        confirmedTrade: true,
        receivedRaw: rawBought,
        sentRaw: rawSold,
        netBalanceRaw: rawHold,
        decimals: 6,
        firstBlock: 0,
        lastBlock: 0,
        firstInTxHash: st.firstInTxHash || st.txns[0]?.txHash || null,
        txHashes: st.txns.map((t) => t.txHash),
      };

      const unrealizedUsd = holdQty * (tok.priceUsd || 0);
      const netPnlUsd = st.receivedUsd + unrealizedUsd - st.spentUsd;
      const netPnlPct = st.spentUsd > 0 ? (netPnlUsd / st.spentUsd) * 100 : null;

      perContractPnl[tok.address] = {
        spentUsd: st.spentUsd,
        receivedUsd: st.receivedUsd,
        unrealizedUsd,
        netPnlUsd,
        netPnlPct,
        isTransferOnly: st.spentUsd === 0 && st.receivedUsd === 0,
      };

      totalSpentUsd += st.spentUsd;
      totalReceivedUsd += st.receivedUsd;
      totalUnrealizedUsd += unrealizedUsd;
      totalTrades += st.inCount + st.outCount;

      if (st.firstMs < exactEnterMs) exactEnterMs = st.firstMs;
      if (st.lastMs > exactExitMs) exactExitMs = st.lastMs;

      if (st.firstBuyMcapUsd > 0) {
        perCoinEntry[tok.address] = {
          entryMcapUsd: st.firstBuyMcapUsd,
          entryUsd: st.firstBuyUsd || avgBuyUsd,
          isFeeSlice: false,
        };
        if (st.firstBuyMcapUsd > maxEntryMcap) maxEntryMcap = st.firstBuyMcapUsd;
      } else {
        hasAllEntries = false;
      }

      allTxns.push(...st.txns);
    }

    allTxns.sort((a, b) => (b.timestampMs || 0) - (a.timestampMs || 0));
    const totalNetPnlUsd = totalReceivedUsd + totalUnrealizedUsd - totalSpentUsd;
    const totalNetPnlPct = totalSpentUsd > 0 ? (totalNetPnlUsd / totalSpentUsd) * 100 : null;

    return {
      address: addr,
      type: "EOA",
      statusAcrossAll: exitedAll ? "EXITED_ALL" : holdingAny ? "HOLDING_SOME_OR_ALL" : "INTERACTED",
      confirmedTradeInAll: true,
      totalTransferEvents: totalTrades,
      avgBuyUsd,
      perContract,
      solanaEntryInfo: {
        perCoin: perCoinEntry,
        maxEntryMcap,
        hasAllEntries,
        avgBuyUsd,
      },
      solanaExactPnl: {
        perContractPnl,
        totalSpentUsd,
        totalReceivedUsd,
        totalUnrealizedUsd,
        totalNetPnlUsd,
        totalNetPnlPct,
        exactEnterMs: Number.isFinite(exactEnterMs) ? exactEnterMs : null,
        exactExitMs: exactExitMs || null,
        txns: allTxns,
      },
    };
  });

  commonWallets.sort((a, b) => b.totalTransferEvents - a.totalTransferEvents);
  const totalMs = Math.round((performance.now() - tStart) * 100) / 100;

  return {
    ok: true,
    chain: {
      key: "solana",
      name: "Solana",
      chainId: "SOL",
      headBlock: 0,
      avgBlockTimeSec: 0.4,
    },
    contracts: verified,
    commonCount: commonWallets.length,
    commonWallets,
    filteredOut: {
      smartContractsExcluded: 0,
      unconfirmedDustExcluded: 0,
      systemAddressesExcluded: excludedAddrs.size,
    },
    scanTelemetry: [],
    performance: {
      timingMs: {
        detectAndVerifyMs: detectMs,
        fetchAndIntersectMs: fetchMs,
        classifyEoaMs: 0,
        assembleMs: Math.round((totalMs - detectMs - fetchMs) * 100) / 100,
        totalMs,
      },
      network: {
        rpcHttpCalls: stats?.rpcHttpCalls || 0,
        rpcBatchItems: stats?.rpcBatchItems || 0,
        externalApiCalls: stats?.apiHttpCalls || 0,
        cacheHits: 0,
      },
    },
  };
}
