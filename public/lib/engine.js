import { CHAINS, DEAD_ADDRESSES } from "./chains.js";
import { detectAndVerifyContracts } from "./detector.js";
import { fetchTransferLogs } from "./logFetcher.js";
import { RpcStats, classifyAddressesBatch, rpcSingle } from "./rpc.js";

/**
 * Hot in-memory cache of FULL (unfiltered) token participant indexes.
 * Enables < 1 ms intersection on repeat or overlapping contract queries,
 * plus incremental tail-syncing from lastSyncedBlock + 1 to headBlock.
 */
const fullTokenCache = new Map(); // key: `${chainKey}:${tokenAddr}` -> { lastSyncedBlock, startBlock, wallets: Map }
const addressTypeCache = new Map(); // key: `${chainKey}:${addr}` -> "EOA" | "CONTRACT"

const CACHE_FRESH_TTL_MS = 3000;

function getCacheKey(chainKey, tokenAddr) {
  return `${chainKey}:${tokenAddr}`;
}

function mergeLogsIntoWalletMap(targetMap, logs, pairSet) {
  for (const l of logs) {
    const { from, to, value, blockNumber, txHash } = l;

    if (!DEAD_ADDRESSES.has(from)) {
      let s = targetMap.get(from);
      if (!s) {
        s = {
          receivedRaw: 0n,
          sentRaw: 0n,
          inCount: 0,
          outCount: 0,
          boughtFromPair: false,
          firstBlock: blockNumber,
          lastBlock: blockNumber,
          firstInBlock: Infinity,
          firstInTxHash: null,
          txHashes: new Set(),
        };
        targetMap.set(from, s);
      }
      s.sentRaw += value;
      s.outCount += 1;
      if (txHash && s.txHashes.size < 60) s.txHashes.add(txHash);
      if (blockNumber < s.firstBlock) s.firstBlock = blockNumber;
      if (blockNumber > s.lastBlock) s.lastBlock = blockNumber;
    }

    if (!DEAD_ADDRESSES.has(to)) {
      let r = targetMap.get(to);
      if (!r) {
        r = {
          receivedRaw: 0n,
          sentRaw: 0n,
          inCount: 0,
          outCount: 0,
          boughtFromPair: false,
          firstBlock: blockNumber,
          lastBlock: blockNumber,
          firstInBlock: blockNumber,
          firstInTxHash: txHash || null,
          txHashes: new Set(),
        };
        targetMap.set(to, r);
      }
      r.receivedRaw += value;
      r.inCount += 1;
      if (txHash && blockNumber <= r.firstInBlock) {
        r.firstInBlock = blockNumber;
        r.firstInTxHash = txHash;
      }
      if (txHash && r.txHashes.size < 60) r.txHashes.add(txHash);
      if (pairSet.has(from)) r.boughtFromPair = true;
      if (blockNumber < r.firstBlock) r.firstBlock = blockNumber;
      if (blockNumber > r.lastBlock) r.lastBlock = blockNumber;
    }
  }
}

function buildWalletSummary(stat, decimals) {
  const net = stat.receivedRaw - stat.sentRaw;
  const exited = stat.inCount > 0 && net <= 0n;
  const holding = net > 0n;
  const confirmedTrade = stat.outCount > 0 || stat.boughtFromPair;
  return {
    inTransfers: stat.inCount,
    outTransfers: stat.outCount,
    currentlyHolding: holding,
    exited,
    everSold: stat.outCount > 0,
    confirmedTrade,
    receivedRaw: stat.receivedRaw.toString(),
    sentRaw: stat.sentRaw.toString(),
    netBalanceRaw: (net > 0n ? net : 0n).toString(),
    decimals: decimals ?? null,
    firstBlock: stat.firstBlock,
    lastBlock: stat.lastBlock,
    firstInTxHash: stat.firstInTxHash || null,
    txHashes: stat.txHashes ? [...stat.txHashes] : [],
  };
}

/**
 * Determine effective scan window [fromBlock, toBlock] for a contract.
 */
function resolveScanWindow(contract, headBlock, chain, opts) {
  const toBlock = opts.toBlock ? Math.min(headBlock, Number(opts.toBlock)) : headBlock;

  if (opts.fromBlock !== undefined && opts.fromBlock !== null) {
    return {
      fromBlock: Math.max(0, Number(opts.fromBlock)),
      toBlock,
      truncatedByCap: false,
    };
  }

  if (opts.lookbackBlocks) {
    const lb = Math.max(1, Number(opts.lookbackBlocks));
    return {
      fromBlock: Math.max(0, toBlock - lb),
      toBlock,
      truncatedByCap: false,
    };
  }

  const hasFastIndexer = Boolean(typeof process !== "undefined" && process.env?.ENVIO_API_TOKEN);
  // Default safety cap for keyless public RPCs so requests stay fast and don't timeout on 5-year-old tokens
  const maxSafeLookback = hasFastIndexer
    ? 50_000_000
    : chain.key === "robinhood"
      ? 3_000_000
      : 500_000;

  if (contract.estimatedStartBlock !== null && contract.estimatedStartBlock !== undefined) {
    const minAllowed = Math.max(0, toBlock - maxSafeLookback);
    const truncated = contract.estimatedStartBlock < minAllowed;
    return {
      fromBlock: Math.max(contract.estimatedStartBlock, minAllowed),
      toBlock,
      truncatedByCap: truncated,
    };
  }

  return {
    fromBlock: Math.max(0, toBlock - maxSafeLookback),
    toBlock,
    truncatedByCap: true,
  };
}

/**
 * Main entry point:
 * 1. Auto-detect chain + verify all 2+ contracts exist on-chain.
 * 2. Order contracts smallest-first.
 * 3. Pull seed contract (or reuse hot cache + incremental tail sync).
 * 4. Cascade Topic-OR filter onto remaining contracts, intersecting after each step.
 * 5. Classify final intersected addresses (EOA vs CONTRACT) in 1 batch RPC call.
 */
export async function findCommonWallets({
  contracts,
  chain: chainHint = null,
  fromBlock = null,
  toBlock = null,
  lookbackBlocks = null,
  includeContracts = false,
  requireConfirmedTrade = false,
  bypassCache = false,
} = {}) {
  const tStart = performance.now();
  const stats = new RpcStats();

  // 1. Detect chain & verify contracts
  const tDetect0 = performance.now();
  const detection = await detectAndVerifyContracts(contracts, { chainHint, stats, bypassCache });
  const detectMs = Math.round((performance.now() - tDetect0) * 100) / 100;

  if (detection.ecosystem === "solana") {
    return {
      ok: false,
      ecosystem: "solana",
      contracts: detection.contracts,
      error: detection.unsupportedReason,
      timingMs: { detectMs, totalMs: Math.round((performance.now() - tStart) * 100) / 100 },
    };
  }

  const chain = CHAINS[detection.chain];
  const headBlock = detection.headBlock;
  const verified = detection.contracts;

  // Exclude the queried token contracts themselves & their known LP pair addresses from final wallet results
  const excludedSystemAddrs = new Set();
  for (const c of verified) {
    excludedSystemAddrs.add(c.address);
    for (const p of c.pairAddresses) excludedSystemAddrs.add(p);
  }

  // 2. Compute scan windows & sort SMALLEST-FIRST (cached first, then fewest 24h txns / newest launch)
  const enriched = verified.map((c) => {
    const win = resolveScanWindow(c, headBlock, chain, { fromBlock, toBlock, lookbackBlocks });
    const cacheKey = getCacheKey(chain.key, c.address);
    const cached = !bypassCache ? fullTokenCache.get(cacheKey) : null;
    const isCached = Boolean(cached && cached.startBlock <= win.fromBlock);
    return {
      ...c,
      scanFromBlock: win.fromBlock,
      scanToBlock: win.toBlock,
      truncatedByCap: win.truncatedByCap,
      isCached,
      sortWeight: isCached
        ? -1
        : (win.toBlock - win.fromBlock) * (1 + (c.txns24h || 0) / 10000),
    };
  });

  enriched.sort((a, b) => a.sortWeight - b.sortWeight);

  // 3. Fetch & cascade intersection
  const tFetch0 = performance.now();
  let cacheHits = 0;
  const perTokenMaps = new Map(); // tokenAddr -> Map<wallet, stat>
  const scanTelemetry = [];

  let activeCandidates = null; // Set<wallet> (null on first token, Set thereafter)

  for (let idx = 0; idx < enriched.length; idx++) {
    const tok = enriched[idx];
    const cacheKey = getCacheKey(chain.key, tok.address);
    const pairSet = new Set(tok.pairAddresses);
    const existingCache = !bypassCache ? fullTokenCache.get(cacheKey) : null;

    let walletMap = null;
    let sourcesUsed = [];

    if (
      existingCache &&
      existingCache.startBlock <= tok.scanFromBlock
    ) {
      // Cache hit! Only sync new tip blocks if stale (> 3s or behind scanToBlock)
      cacheHits += 1;
      walletMap = existingCache.wallets;
      const ageMs = Date.now() - existingCache.updatedAt;
      if (tok.scanToBlock > existingCache.lastSyncedBlock && ageMs > CACHE_FRESH_TTL_MS) {
        const tailFrom = existingCache.lastSyncedBlock + 1;
        const tail = await fetchTransferLogs({
          chain,
          tokenAddress: tok.address,
          fromBlock: tailFrom,
          toBlock: tok.scanToBlock,
          candidateWallets: null, // keep cache complete!
          stats,
        });
        mergeLogsIntoWalletMap(walletMap, tail.logs, pairSet);
        existingCache.lastSyncedBlock = tok.scanToBlock;
        existingCache.updatedAt = Date.now();
        sourcesUsed = ["cache_hit", ...tail.sourcesUsed.map((s) => `tail_${s}`)];
      } else {
        sourcesUsed = ["hot_memory_cache"];
      }
    } else {
      // Cold scan for this token.
      // If idx > 0 and activeCandidates is small enough (<= 200), use server-side Topic-OR filter!
      const candidateArr =
        activeCandidates && activeCandidates.size > 0 && activeCandidates.size <= 200
          ? [...activeCandidates]
          : null;

      const res = await fetchTransferLogs({
        chain,
        tokenAddress: tok.address,
        fromBlock: tok.scanFromBlock,
        toBlock: tok.scanToBlock,
        candidateWallets: candidateArr,
        stats,
      });

      sourcesUsed = res.sourcesUsed;
      walletMap = new Map();
      mergeLogsIntoWalletMap(walletMap, res.logs, pairSet);

      // Only cache FULL unfiltered scans so partial Topic-OR results never corrupt future queries
      if (!candidateArr) {
        fullTokenCache.set(cacheKey, {
          startBlock: tok.scanFromBlock,
          lastSyncedBlock: tok.scanToBlock,
          updatedAt: Date.now(),
          wallets: walletMap,
        });
      }
    }

    perTokenMaps.set(tok.address, walletMap);

    // Intersect immediately to shrink activeCandidates before the next token!
    if (idx === 0) {
      activeCandidates = new Set();
      for (const addr of walletMap.keys()) {
        if (!excludedSystemAddrs.has(addr)) activeCandidates.add(addr);
      }
    } else {
      const next = new Set();
      for (const addr of activeCandidates) {
        if (walletMap.has(addr)) next.add(addr);
      }
      activeCandidates = next;
    }

    scanTelemetry.push({
      contract: tok.address,
      symbol: tok.symbol,
      scanOrder: idx + 1,
      fromBlock: tok.scanFromBlock,
      toBlock: tok.scanToBlock,
      blocksScanned: tok.scanToBlock - tok.scanFromBlock + 1,
      truncatedByCap: tok.truncatedByCap,
      sourcesUsed,
      walletsFoundInStep: walletMap.size,
      commonRemainingAfterStep: activeCandidates.size,
    });

    // Early exit! If intersection already hit 0 wallets, skip remaining tokens completely!
    if (activeCandidates.size === 0) break;
  }

  const fetchMs = Math.round((performance.now() - tFetch0) * 100) / 100;

  // 4. Classify common candidates as EOA vs CONTRACT in 1 batched RPC call
  const tClassify0 = performance.now();
  const candidateList = activeCandidates ? [...activeCandidates] : [];
  const unknownTypeAddrs = [];

  for (const addr of candidateList) {
    const ck = `${chain.key}:${addr}`;
    if (!addressTypeCache.has(ck)) unknownTypeAddrs.push(addr);
  }

  if (unknownTypeAddrs.length > 0) {
    const classified = await classifyAddressesBatch(chain, unknownTypeAddrs, { stats });
    for (const [addr, kind] of classified.entries()) {
      addressTypeCache.set(`${chain.key}:${addr}`, kind);
    }
  }
  const classifyMs = Math.round((performance.now() - tClassify0) * 100) / 100;

  // 5. Assemble clean final output
  const tAssemble0 = performance.now();
  const commonWallets = [];
  let filteredContractsCount = 0;
  let filteredUnconfirmedCount = 0;

  for (const addr of candidateList) {
    const addrType = addressTypeCache.get(`${chain.key}:${addr}`) || "EOA";
    if (!includeContracts && addrType === "CONTRACT") {
      filteredContractsCount += 1;
      continue;
    }

    const holdings = {};
    let exitedAll = true;
    let holdingAny = false;
    let confirmedAll = true;
    let totalTrades = 0;

    for (const tok of verified) {
      const wMap = perTokenMaps.get(tok.address);
      const st = wMap?.get(addr);
      if (!st) continue;
      const summary = buildWalletSummary(st, tok.decimals);
      holdings[tok.address] = summary;
      if (summary.currentlyHolding) {
        exitedAll = false;
        holdingAny = true;
      }
      if (!summary.confirmedTrade) confirmedAll = false;
      totalTrades += summary.inTransfers + summary.outTransfers;
    }

    if (requireConfirmedTrade && !confirmedAll) {
      filteredUnconfirmedCount += 1;
      continue;
    }

    commonWallets.push({
      address: addr,
      type: addrType,
      statusAcrossAll: exitedAll ? "EXITED_ALL" : holdingAny ? "HOLDING_SOME_OR_ALL" : "INTERACTED",
      confirmedTradeInAll: confirmedAll,
      totalTransferEvents: totalTrades,
      perContract: holdings,
    });
  }

  // Sort by total activity descending
  commonWallets.sort((a, b) => b.totalTransferEvents - a.totalTransferEvents);
  const assembleMs = Math.round((performance.now() - tAssemble0) * 100) / 100;
  const totalMs = Math.round((performance.now() - tStart) * 100) / 100;

  return {
    ok: true,
    chain: {
      key: chain.key,
      name: chain.name,
      chainId: chain.chainId,
      headBlock,
      avgBlockTimeSec: chain.avgBlockTimeSec,
    },
    contracts: verified,
    commonCount: commonWallets.length,
    commonWallets,
    filteredOut: {
      smartContractsExcluded: filteredContractsCount,
      unconfirmedDustExcluded: filteredUnconfirmedCount,
      systemAddressesExcluded: excludedSystemAddrs.size,
    },
    scanTelemetry,
    performance: {
      timingMs: {
        detectAndVerifyMs: detectMs,
        fetchAndIntersectMs: fetchMs,
        classifyEoaMs: classifyMs,
        assembleMs,
        totalMs,
      },
      network: {
        rpcHttpCalls: stats.rpcHttpCalls,
        rpcBatchItems: stats.rpcBatchItems,
        externalApiCalls: stats.apiHttpCalls,
        cacheHits,
      },
    },
  };
}

export function getCacheSummary() {
  const entries = [];
  for (const [key, val] of fullTokenCache.entries()) {
    entries.push({
      key,
      startBlock: val.startBlock,
      lastSyncedBlock: val.lastSyncedBlock,
      indexedWallets: val.wallets.size,
      updatedAt: new Date(val.updatedAt).toISOString(),
    });
  }
  return {
    cachedTokens: entries.length,
    classifiedAddresses: addressTypeCache.size,
    entries,
  };
}
