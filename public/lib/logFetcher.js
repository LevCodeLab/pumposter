import {
  TRANSFER_TOPIC,
  padTopicAddress,
  unpadTopicAddress,
} from "./chains.js";
import { rpcBatch, rpcSingle } from "./rpc.js";

/**
 * Decode Transfer(from, to, value) raw log into compact tuple.
 */
function parseTransferLog(log) {
  const topics = log.topics || [];
  if (topics.length < 3) return null;
  const from = unpadTopicAddress(topics[1]);
  const to = unpadTopicAddress(topics[2]);
  if (!from || !to) return null;
  let value = 0n;
  if (log.data && log.data !== "0x") {
    try {
      value = BigInt(log.data);
    } catch {
      value = 0n;
    }
  }
  const blockNumber =
    typeof log.blockNumber === "number"
      ? log.blockNumber
      : Number(BigInt(log.blockNumber || "0x0"));
  const txHash = (log.transactionHash || log.transaction_hash || "").toLowerCase() || null;
  return { from, to, value, blockNumber, txHash };
}

/**
 * TIER 1: Envio HyperSync (fastest when ENVIO_API_TOKEN is provided).
 * Supports topic1 / topic2 server-side OR filtering so cascading intersections drop 99% of data.
 */
async function fetchViaHyperSync(chain, tokenAddr, fromBlock, toBlock, candidateWallets, stats) {
  const token = typeof process !== "undefined" ? process.env?.ENVIO_API_TOKEN : undefined;
  if (!token || !chain.hypersyncUrl) return null;

  const logsFilter = [];
  if (candidateWallets && candidateWallets.length > 0 && candidateWallets.length <= 1000) {
    const padded = candidateWallets.map(padTopicAddress);
    logsFilter.push({ address: [tokenAddr], topics: [[TRANSFER_TOPIC], padded] });
    logsFilter.push({ address: [tokenAddr], topics: [[TRANSFER_TOPIC], [], padded] });
  } else {
    logsFilter.push({ address: [tokenAddr], topics: [[TRANSFER_TOPIC]] });
  }

  const collected = [];
  let cursor = fromBlock;
  const endExclusive = toBlock + 1;

  while (cursor < endExclusive) {
    if (stats) stats.apiHttpCalls += 1;
    const res = await fetch(`${chain.hypersyncUrl}/query`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({
        from_block: cursor,
        to_block: endExclusive,
        logs: logsFilter,
        field_selection: {
          log: ["block_number", "transaction_hash", "topic0", "topic1", "topic2", "data"],
        },
      }),
      signal: AbortSignal.timeout(15000),
    });

    if (!res.ok) {
      throw new Error(`HyperSync HTTP ${res.status}`);
    }
    const json = await res.json();
    const batches = Array.isArray(json?.data) ? json.data : [];
    for (const batch of batches) {
      const logs = Array.isArray(batch?.logs) ? batch.logs : [];
      for (const l of logs) {
        const parsed = parseTransferLog({
          topics: [l.topic0, l.topic1, l.topic2],
          data: l.data,
          blockNumber: l.block_number,
          transactionHash: l.transaction_hash,
        });
        if (parsed) collected.push(parsed);
      }
    }

    const nextBlock = json?.next_block;
    if (!nextBlock || nextBlock <= cursor || nextBlock >= endExclusive) break;
    cursor = nextBlock;
  }

  return { source: "hypersync", logs: collected };
}

/**
 * TIER 2: SQD Portal (zero-API-key compressed NDJSON stream for BSC).
 * SQD `/stream` returns one worker chunk per HTTP response (e.g. ~5,000 blocks) even with HTTP 200,
 * so we advance `cursor = maxBlockSeen + 1` across chunks and return the EXACT `syncedTo` block!
 */
async function fetchViaSqdPortal(chain, tokenAddr, fromBlock, toBlock, stats) {
  if (!chain.sqdDatasetUrl) return null;
  const collected = [];
  let cursor = fromBlock;

  try {
    if (stats) stats.apiHttpCalls += 1;
    const heightRes = await fetch(
      chain.sqdDatasetUrl.replace(/\/stream$/, "/height"),
      { signal: AbortSignal.timeout(3500) }
    );
    if (!heightRes.ok) return null;
    const sqdHead = Number(await heightRes.text());
    if (!Number.isFinite(sqdHead) || fromBlock > sqdHead) return null;

    const sqdEnd = Math.min(toBlock, sqdHead);
    let iterations = 0;

    while (cursor <= sqdEnd && iterations < 40) {
      iterations += 1;
      if (stats) stats.apiHttpCalls += 1;
      const res = await fetch(chain.sqdDatasetUrl, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          type: "evm",
          fromBlock: cursor,
          toBlock: sqdEnd,
          logs: [{ address: [tokenAddr], topic0: [TRANSFER_TOPIC] }],
          fields: {
            block: { number: true },
            log: { topics: true, data: true },
          },
        }),
        signal: AbortSignal.timeout(10000),
      });

      if (!res.ok) break;
      const text = await res.text();
      let maxBlockSeen = -1;
      let hitError = false;

      for (const line of text.split("\n")) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        const obj = JSON.parse(trimmed);
        if (obj?.error) {
          hitError = true;
          break;
        }
        const blkNum = obj?.header?.number;
        if (typeof blkNum === "number" && blkNum > maxBlockSeen) {
          maxBlockSeen = blkNum;
        }
        const logs = Array.isArray(obj?.logs) ? obj.logs : [];
        for (const l of logs) {
          const parsed = parseTransferLog({
            topics: l.topics,
            data: l.data,
            blockNumber: blkNum,
          });
          if (parsed) collected.push(parsed);
        }
      }

      if (hitError || maxBlockSeen < cursor) break;
      cursor = maxBlockSeen + 1;
    }

    if (cursor <= fromBlock) return null;
    return { source: "sqd_portal", syncedTo: cursor - 1, logs: collected };
  } catch {
    if (cursor > fromBlock) {
      return { source: "sqd_portal", syncedTo: cursor - 1, logs: collected };
    }
    return null;
  }
}

/**
 * Detect if an RPC error means we should bisect the block range in half.
 */
function isRangeOrLimitError(err) {
  const msg = String(err?.message || "").toLowerCase();
  return (
    err?.code === -32000 ||
    err?.code === -32005 ||
    err?.code === -32602 ||
    msg.includes("limit") ||
    msg.includes("range") ||
    msg.includes("exceed") ||
    msg.includes("too many") ||
    msg.includes("more than")
  );
}

/**
 * Adaptive binary-split eth_getLogs with optional server-side Topic-OR wallet filter.
 */
async function fetchRangeAdaptiveRpc(
  chain,
  tokenAddr,
  fromBlock,
  toBlock,
  candidateWallets,
  stats,
  depth = 0,
  startOffset = 0
) {
  const hexFrom = "0x" + fromBlock.toString(16);
  const hexTo = "0x" + toBlock.toString(16);

  try {
    // Cascading Topic-OR trick: when candidateWallets <= 200, let the RPC node filter out ~99% of unrelated transfers server-side in 1 small batch!
    if (candidateWallets && candidateWallets.length > 0 && candidateWallets.length <= 200) {
      const padded = candidateWallets.map(padTopicAddress);
      const batchCalls = [
        {
          method: "eth_getLogs",
          params: [
            {
              address: tokenAddr,
              fromBlock: hexFrom,
              toBlock: hexTo,
              topics: [TRANSFER_TOPIC, padded],
            },
          ],
        },
        {
          method: "eth_getLogs",
          params: [
            {
              address: tokenAddr,
              fromBlock: hexFrom,
              toBlock: hexTo,
              topics: [TRANSFER_TOPIC, null, padded],
            },
          ],
        },
      ];

      const results = await rpcBatch(chain.rpcs, batchCalls, { timeoutMs: 12000, stats, startOffset });
      const seen = new Set();
      const merged = [];
      for (const item of results) {
        if (item?.error) {
          throw Object.assign(new Error(item.error.message), { code: item.error.code });
        }
        for (const raw of item?.result || []) {
          const key = `${raw.blockNumber}:${raw.logIndex}`;
          if (seen.has(key)) continue;
          seen.add(key);
          const parsed = parseTransferLog(raw);
          if (parsed) merged.push(parsed);
        }
      }
      return merged;
    }

    // Standard single-filter eth_getLogs for the seed token
    const [rawRes] = await rpcBatch(
      chain.rpcs,
      [
        {
          method: "eth_getLogs",
          params: [
            {
              address: tokenAddr,
              fromBlock: hexFrom,
              toBlock: hexTo,
              topics: [TRANSFER_TOPIC],
            },
          ],
        },
      ],
      { timeoutMs: 10000, stats, startOffset }
    );
    if (rawRes?.error) {
      throw Object.assign(new Error(rawRes.error.message), { code: rawRes.error.code });
    }
    const out = [];
    for (const raw of rawRes?.result || []) {
      const parsed = parseTransferLog(raw);
      if (parsed) out.push(parsed);
    }
    return out;
  } catch (err) {
    if (isRangeOrLimitError(err) && toBlock > fromBlock && depth < 14) {
      const mid = Math.floor((fromBlock + toBlock) / 2);
      if (chain.rpcs.length === 1 && depth >= 1) {
        const left = await fetchRangeAdaptiveRpc(chain, tokenAddr, fromBlock, mid, candidateWallets, stats, depth + 1, startOffset);
        const right = await fetchRangeAdaptiveRpc(chain, tokenAddr, mid + 1, toBlock, candidateWallets, stats, depth + 1, startOffset);
        return left.concat(right);
      }
      const [left, right] = await Promise.all([
        fetchRangeAdaptiveRpc(chain, tokenAddr, fromBlock, mid, candidateWallets, stats, depth + 1, startOffset),
        fetchRangeAdaptiveRpc(chain, tokenAddr, mid + 1, toBlock, candidateWallets, stats, depth + 1, startOffset + 1),
      ]);
      return left.concat(right);
    }
    throw err;
  }
}

/**
 * TIER 3: Multi-RPC sharded + JSON-RPC batched adaptive scanner.
 */
async function fetchViaAdaptiveRpc(
  chain,
  tokenAddr,
  fromBlock,
  toBlock,
  candidateWallets,
  stats,
  concurrency = 12
) {
  if (fromBlock > toBlock) return { source: "rpc", logs: [] };
  const span = chain.maxGetLogsSpan;
  const windows = [];
  for (let start = fromBlock; start <= toBlock; start += span) {
    windows.push([start, Math.min(toBlock, start + span - 1)]);
  }

  const allLogs = [];

  // Many free RPCs (bsc-dataseed, drpc free) reject >1 eth_getLogs in a batch array;
  // shard 1 window per HTTP request across multiple independent RPCs in parallel instead!
  const batchSize = 1;
  const groups = [];
  for (let i = 0; i < windows.length; i += batchSize) {
    groups.push(windows.slice(i, i + batchSize));
  }

  let idx = 0;

  async function worker(workerId) {
    while (idx < groups.length) {
      const myIdx = idx++;
      const grp = groups[myIdx];
      const shardOffset = workerId + myIdx;

      if (grp.length === 1) {
        const chunk = await fetchRangeAdaptiveRpc(
          chain,
          tokenAddr,
          grp[0][0],
          grp[0][1],
          candidateWallets,
          stats,
          0,
          shardOffset
        );
        for (const l of chunk) allLogs.push(l);
        continue;
      }

      // Batched multi-window eth_getLogs in 1 HTTP POST
      const calls = grp.map(([s, e]) => ({
        method: "eth_getLogs",
        params: [
          {
            address: tokenAddr,
            fromBlock: "0x" + s.toString(16),
            toBlock: "0x" + e.toString(16),
            topics: [TRANSFER_TOPIC],
          },
        ],
      }));

      try {
        const results = await rpcBatch(chain.rpcs, calls, {
          timeoutMs: 12000,
          stats,
          startOffset: shardOffset,
        });

        for (let j = 0; j < results.length; j++) {
          const item = results[j];
          if (item?.error) {
            if (isRangeOrLimitError(item.error)) {
              const sub = await fetchRangeAdaptiveRpc(
                chain,
                tokenAddr,
                grp[j][0],
                grp[j][1],
                null,
                stats,
                0,
                shardOffset + j + 1
              );
              for (const l of sub) allLogs.push(l);
            } else {
              throw Object.assign(new Error(item.error.message), { code: item.error.code });
            }
          } else {
            for (const raw of item?.result || []) {
              const parsed = parseTransferLog(raw);
              if (parsed) allLogs.push(parsed);
            }
          }
        }
      } catch {
        // If entire batch failed on a node, fall back per-window across sharded RPCs
        for (let j = 0; j < grp.length; j++) {
          const sub = await fetchRangeAdaptiveRpc(
            chain,
            tokenAddr,
            grp[j][0],
            grp[j][1],
            null,
            stats,
            0,
            shardOffset + j + 1
          );
          for (const l of sub) allLogs.push(l);
        }
      }
    }
  }

  const workerCount = Math.min(chain.rpcs.length === 1 ? 4 : concurrency, groups.length);
  const workers = Array.from({ length: workerCount }, (_, i) => worker(i));
  await Promise.all(workers);
  return { source: "rpc", logs: allLogs };
}

/**
 * Unified Transfer log fetcher:
 * 1. Tries HyperSync if ENVIO_API_TOKEN is set.
 * 2. Tries SQD Portal on BSC if full history is needed and SQD is available (plus RPC tail).
 * 3. Falls back seamlessly to parallel adaptive binary-split RPC + Topic-OR cascading.
 */
export async function fetchTransferLogs({
  chain,
  tokenAddress,
  fromBlock,
  toBlock,
  candidateWallets = null,
  stats,
}) {
  const sourcesUsed = [];

  const envToken = typeof process !== "undefined" ? process.env?.ENVIO_API_TOKEN : undefined;
  if (envToken && chain.hypersyncUrl) {
    try {
      const hs = await fetchViaHyperSync(
        chain,
        tokenAddress,
        fromBlock,
        toBlock,
        candidateWallets,
        stats
      );
      if (hs) {
        sourcesUsed.push("hypersync");
        return { logs: hs.logs, sourcesUsed };
      }
    } catch {
      // Fall through to SQD / RPC
    }
  }

  let cursor = fromBlock;
  const combined = [];

  // Use SQD Portal opportunistically for very deep full-history scans (> 600,000 blocks)
  // when not using Topic-OR RPC filtering; for <= 600k blocks parallel rpc_adaptive is faster & reliable.
  const span = toBlock - fromBlock + 1;
  if (
    chain.sqdDatasetUrl &&
    span > 600000 &&
    (!candidateWallets || candidateWallets.length > 750)
  ) {
    const sqd = await fetchViaSqdPortal(chain, tokenAddress, cursor, toBlock, stats);
    if (sqd) {
      sourcesUsed.push("sqd_portal");
      for (const l of sqd.logs) combined.push(l);
      cursor = sqd.syncedTo + 1;
    }
  }

  if (cursor <= toBlock) {
    const rpcRes = await fetchViaAdaptiveRpc(
      chain,
      tokenAddress,
      cursor,
      toBlock,
      candidateWallets,
      stats
    );
    sourcesUsed.push(candidateWallets?.length ? "rpc_topic_or" : "rpc_adaptive");
    for (const l of rpcRes.logs) combined.push(l);
  }

  return { logs: combined, sourcesUsed };
}
