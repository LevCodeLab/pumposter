/**
 * High-speed JSON-RPC client with:
 * - Single-HTTP JSON-RPC batching
 * - Multi-RPC automatic failover
 * - Zero-dependency ERC-20 ABI minimal decoding (name, symbol, decimals, totalSupply)
 */

const SEL_NAME = "0x06fdde03";
const SEL_SYMBOL = "0x95d89b41";
const SEL_DECIMALS = "0x313ce567";
const SEL_TOTAL_SUPPLY = "0x18160ddd";

export class RpcStats {
  constructor() {
    this.rpcHttpCalls = 0;
    this.rpcBatchItems = 0;
    this.apiHttpCalls = 0;
  }
}

export async function rpcBatch(rpcs, calls, { timeoutMs = 15000, stats, startOffset = 0 } = {}) {
  if (!calls.length) return [];
  const isSingle = calls.length === 1;
  const payload = isSingle
    ? {
        jsonrpc: "2.0",
        id: 1,
        method: calls[0].method,
        params: calls[0].params ?? [],
      }
    : calls.map((c, idx) => ({
        jsonrpc: "2.0",
        id: idx + 1,
        method: c.method,
        params: c.params ?? [],
      }));

  const n = rpcs.length;
  const orderedRpcs =
    startOffset > 0 && n > 1
      ? rpcs.map((_, i) => rpcs[(i + startOffset) % n])
      : rpcs;

  let lastErr = null;
  for (const url of orderedRpcs) {
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        if (stats) {
          stats.rpcHttpCalls += 1;
          stats.rpcBatchItems += calls.length;
        }
        const res = await fetch(url, {
          method: "POST",
          headers: {
            "content-type": "application/json",
          },
          body: JSON.stringify(payload),
          signal: AbortSignal.timeout(timeoutMs),
        });
        if (res.status === 429 || res.status === 503 || res.status === 502) {
          lastErr = new Error(`RPC HTTP ${res.status} from ${url}`);
          // On multi-RPC chains, fail over immediately on 429 instead of sleeping 3s!
          if (orderedRpcs.length > 1) break;
          await new Promise((r) => setTimeout(r, 300 * (attempt + 1)));
          continue;
        }
        if (!res.ok) {
          lastErr = new Error(`RPC HTTP ${res.status} from ${url}`);
          break;
        }
        const json = await res.json();
        if (!Array.isArray(json) && json?.error && (json.id === null || json.id === undefined)) {
          lastErr = new Error(json.error.message || `RPC provider error from ${url}`);
          break;
        }
        if (
          isSingle &&
          json?.error?.code === -32005 &&
          String(json.error.message || "").toLowerCase() === "limit exceeded"
        ) {
          lastErr = new Error(`RPC -32005 limit exceeded from ${url}`);
          break;
        }
        const arr = Array.isArray(json) ? json : [json];
        const byId = new Map();
        for (const item of arr) {
          if (item && item.id !== undefined && item.id !== null) {
            byId.set(item.id, item);
          }
        }
        const mapped = calls.map((_, idx) => byId.get(idx + 1));
        if (mapped.some((m) => !m)) {
          lastErr = new Error(`Incomplete batch response from ${url}`);
          break;
        }
        return mapped;
      } catch (err) {
        lastErr = err;
        break;
      }
    }
  }
  throw lastErr ?? new Error("All RPC endpoints failed");
}

export async function rpcSingle(rpcs, method, params = [], opts = {}) {
  const [res] = await rpcBatch(rpcs, [{ method, params }], opts);
  if (res?.error) {
    const e = new Error(res.error.message || "RPC error");
    e.code = res.error.code;
    e.data = res.error.data;
    throw e;
  }
  return res?.result;
}

function hexToUtf8(hexStr) {
  const bytes = new Uint8Array(hexStr.length / 2);
  for (let i = 0; i < bytes.length; i++) {
    bytes[i] = parseInt(hexStr.slice(i * 2, i * 2 + 2), 16);
  }
  return new TextDecoder("utf-8", { fatal: false })
    .decode(bytes)
    .replace(/\0+$/, "")
    .trim();
}

/**
 * Decode ABI-encoded string OR bytes32 string (like old MKR/BNB tokens).
 */
export function decodeAbiString(hex) {
  if (!hex || hex === "0x" || hex.length < 66) return null;
  const clean = hex.slice(2);
  try {
    // Dynamic string: offset (32B) + length (32B) + UTF-8 bytes
    if (clean.length >= 128) {
      const offset = Number(BigInt("0x" + clean.slice(0, 64)));
      if (offset === 32) {
        const len = Number(BigInt("0x" + clean.slice(64, 128)));
        if (len >= 0 && len <= 256 && clean.length >= 128 + len * 2) {
          const strHex = clean.slice(128, 128 + len * 2);
          return hexToUtf8(strHex);
        }
      }
    }
    // Fallback bytes32 null-terminated string
    if (clean.length === 64) {
      return hexToUtf8(clean);
    }
  } catch {
    return null;
  }
  return null;
}

export function decodeUint(hex) {
  if (!hex || hex === "0x") return null;
  try {
    return BigInt(hex);
  } catch {
    return null;
  }
}

/**
 * Verify multiple contracts on ONE chain in small (<=3-item) parallel batches!
 * (Free dRPC & several public RPCs reject JSON-RPC batches larger than 3 items.)
 */
export async function probeContractsOnChain(chain, addresses, opts = {}) {
  const calls = [{ method: "eth_blockNumber", params: [] }];
  for (const addr of addresses) {
    calls.push({ method: "eth_getCode", params: [addr, "latest"] });
    calls.push({ method: "eth_call", params: [{ to: addr, data: SEL_SYMBOL }, "latest"] });
    calls.push({ method: "eth_call", params: [{ to: addr, data: SEL_NAME }, "latest"] });
    calls.push({ method: "eth_call", params: [{ to: addr, data: SEL_DECIMALS }, "latest"] });
    calls.push({ method: "eth_call", params: [{ to: addr, data: SEL_TOTAL_SUPPLY }, "latest"] });
  }

  const chunkSize = 3;
  const chunks = [];
  for (let i = 0; i < calls.length; i += chunkSize) {
    chunks.push(calls.slice(i, i + chunkSize));
  }
  const chunkResults = [];
  if (chain.rpcs.length === 1) {
    // Avoid burst 429 on single-endpoint public RPCs (e.g. Robinhood Chain)
    for (let i = 0; i < chunks.length; i++) {
      chunkResults.push(await rpcBatch(chain.rpcs, chunks[i], { ...opts, startOffset: i }));
    }
  } else {
    const res = await Promise.all(
      chunks.map((ch, idx) => rpcBatch(chain.rpcs, ch, { ...opts, startOffset: idx }))
    );
    chunkResults.push(...res);
  }
  const results = chunkResults.flat();
  const headHex = results[0]?.result;
  const headBlock = headHex ? Number(BigInt(headHex)) : null;

  const out = {};
  for (let i = 0; i < addresses.length; i++) {
    const base = 1 + i * 5;
    const code = results[base]?.result;
    const exists = Boolean(code && code !== "0x" && code.length > 2);
    const symbol = exists ? decodeAbiString(results[base + 1]?.result) : null;
    const name = exists ? decodeAbiString(results[base + 2]?.result) : null;
    const decBig = exists ? decodeUint(results[base + 3]?.result) : null;
    const supplyBig = exists ? decodeUint(results[base + 4]?.result) : null;

    out[addresses[i]] = {
      chain: chain.key,
      chainId: chain.chainId,
      headBlock,
      exists,
      bytecodeBytes: exists ? (code.length - 2) / 2 : 0,
      isErc20Like: exists && decBig !== null && supplyBig !== null,
      symbol,
      name,
      decimals: decBig !== null && decBig <= 77n ? Number(decBig) : null,
      totalSupplyRaw: supplyBig !== null ? supplyBig.toString() : null,
    };
  }
  return { headBlock, contracts: out };
}

/**
 * Classify candidate addresses as EOA vs Smart Contract in 1 single JSON-RPC batch call!
 */
export async function classifyAddressesBatch(chain, addresses, opts = {}) {
  if (!addresses.length) return new Map();
  const out = new Map();
  // Keep <= 3 items per batch for dRPC free-tier compatibility, run in parallel waves
  const CHUNK = 3;
  const slices = [];
  for (let i = 0; i < addresses.length; i += CHUNK) {
    slices.push(addresses.slice(i, i + CHUNK));
  }
  const CONCURRENCY = chain.rpcs.length === 1 ? 3 : 8;
  let idx = 0;
  async function worker() {
    while (idx < slices.length) {
      const myIdx = idx++;
      const slice = slices[myIdx];
      const calls = slice.map((a) => ({ method: "eth_getCode", params: [a, "latest"] }));
      const results = await rpcBatch(chain.rpcs, calls, { ...opts, startOffset: myIdx });
      for (let j = 0; j < slice.length; j++) {
        const code = results[j]?.result;
        const isContract = Boolean(code && code !== "0x" && code.length > 2);
        out.set(slice[j], isContract ? "CONTRACT" : "EOA");
      }
    }
  }
  await Promise.all(
    Array.from({ length: Math.min(CONCURRENCY, slices.length) }, () => worker())
  );
  return out;
}
