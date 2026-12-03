import { CHAINS, TRANSFER_TOPIC, unpadTopicAddress } from "./chains.js";
import { rpcBatch } from "./rpc.js";

const WETH_DEPOSIT_TOPIC =
  "0xe1fffcc4923d04b559f4d29a8bfc6cda04eb5b0d3c460751c2402c5c5cc9109c";
const WETH_WITHDRAWAL_TOPIC =
  "0x7fcf532c15f0a6db0bd6d0e038bea71d30d808c7d98cb3bf7268a95bf5081b65";

const NATIVE_WRAPPED = {
  bsc: { addr: "0xbb4cdb9cbd36b01bd1cbaebf2de08d9173bc095c", decimals: 18 },
  robinhood: { addr: "0x4200000000000000000000000000000000000006", decimals: 18 },
  base: { addr: "0x4200000000000000000000000000000000000006", decimals: 18 },
  arbitrum: { addr: "0x82af49447d8a07e3bd95bd0d56f35241523fbab1", decimals: 18 },
  ethereum: { addr: "0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2", decimals: 18 },
};

const STABLES_BY_CHAIN = {
  bsc: new Map([
    ["0x55d398326f99059ff775485246999027b3197955", 18], // USDT
    ["0x8ac76a51cc950d9822d68b83fe1ad97b32cd580d", 18], // USDC
    ["0xe9e7cea3dedca5984780bafc599bd69add087d56", 18], // BUSD
    ["0x8d0d000ee44948fc98c9b98a4fa4921476f08b0d", 18], // USD1
  ]),
  robinhood: new Map([
    ["0xaf88d065e77c8cc2239327c5edb3a432268e5831", 6],
    ["0x833589fcd6edb6e08f4c7c32d4f71b54bda02913", 6],
  ]),
  base: new Map([["0x833589fcd6edb6e08f4c7c32d4f71b54bda02913", 6]]),
  arbitrum: new Map([
    ["0xaf88d065e77c8cc2239327c5edb3a432268e5831", 6],
    ["0xfd086bc7cd5c481dcc9c85ebe478a1c0b69fcbb9", 6],
  ]),
  ethereum: new Map([
    ["0xdac17f958d2ee523a2206206994597c13d831ec7", 6],
    ["0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48", 6],
  ]),
};

const nativePriceCache = new Map();
const walletPnlCache = new Map();

async function getNativeUsdPrice(chainKey) {
  const now = Date.now();
  const cached = nativePriceCache.get(chainKey);
  if (cached && now - cached.ts < 60_000) return cached.priceUsd;

  const wrapped = NATIVE_WRAPPED[chainKey];
  if (!wrapped) return 0;

  try {
    const r = await fetch(
      `https://api.dexscreener.com/latest/dex/tokens/${wrapped.addr}`,
      { signal: AbortSignal.timeout(4000) }
    );
    if (r.ok) {
      const j = await r.json();
      const pair = (j?.pairs || []).find(
        (p) => p?.priceUsd && p?.baseToken?.address?.toLowerCase() === wrapped.addr
      );
      if (pair?.priceUsd) {
        const px = Number(pair.priceUsd);
        if (Number.isFinite(px) && px > 0) {
          nativePriceCache.set(chainKey, { ts: now, priceUsd: px });
          return px;
        }
      }
    }
  } catch {
    // Fallback below
  }

  return chainKey === "bsc" ? 650 : 3200;
}

function rawToFloat(rawBig, decimals) {
  if (!rawBig || rawBig <= 0n) return 0;
  const s = rawBig.toString().padStart(decimals + 1, "0");
  const intPart = s.slice(0, -decimals) || "0";
  const fracPart = s.slice(-decimals, -decimals + 6);
  return Number(`${intPart}.${fracPart}`);
}

function extractQuoteUsdFromReceipt(receipt, chainKey, nativeUsdPrice) {
  if (!receipt || !Array.isArray(receipt.logs)) return 0;
  const wrapped = NATIVE_WRAPPED[chainKey];
  const stables = STABLES_BY_CHAIN[chainKey] || new Map();

  let maxStableUsd = 0;
  let maxNativeUsd = 0;

  for (const log of receipt.logs) {
    const addr = (log.address || "").toLowerCase();
    const t0 = (log.topics?.[0] || "").toLowerCase();
    if (!log.data || log.data === "0x") continue;

    let val = 0n;
    try {
      val = BigInt(log.data);
    } catch {
      continue;
    }

    if (t0 === TRANSFER_TOPIC && stables.has(addr)) {
      const dec = stables.get(addr);
      const usd = rawToFloat(val, dec);
      if (usd > maxStableUsd) maxStableUsd = usd;
    } else if (
      wrapped &&
      addr === wrapped.addr &&
      (t0 === TRANSFER_TOPIC || t0 === WETH_DEPOSIT_TOPIC || t0 === WETH_WITHDRAWAL_TOPIC)
    ) {
      const nativeQty = rawToFloat(val, wrapped.decimals);
      const usd = nativeQty * nativeUsdPrice;
      if (usd > maxNativeUsd) maxNativeUsd = usd;
    }
  }

  return Math.max(maxStableUsd, maxNativeUsd);
}

function getTokenFlowInReceipt(receipt, tokenAddr, walletAddr, decimals) {
  let boughtRaw = 0n;
  let soldRaw = 0n;
  let maxLegRaw = 0n;
  for (const log of receipt.logs || []) {
    if ((log.address || "").toLowerCase() !== tokenAddr) continue;
    if ((log.topics?.[0] || "").toLowerCase() !== TRANSFER_TOPIC) continue;
    const from = unpadTopicAddress(log.topics?.[1]);
    const to = unpadTopicAddress(log.topics?.[2]);
    let val = 0n;
    try {
      if (log.data && log.data !== "0x") val = BigInt(log.data);
    } catch {
      val = 0n;
    }
    if (val > maxLegRaw) maxLegRaw = val;
    if (to === walletAddr) boughtRaw += val;
    if (from === walletAddr) soldRaw += val;
  }
  return {
    bought: boughtRaw > 0n,
    sold: soldRaw > 0n,
    boughtQty: rawToFloat(boughtRaw, decimals),
    soldQty: rawToFloat(soldRaw, decimals),
    primaryQty: rawToFloat(maxLegRaw, decimals),
  };
}

async function runBatchChunked(chain, calls) {
  if (!calls.length) return [];
  const chunkSize = 3;
  const chunks = [];
  for (let i = 0; i < calls.length; i += chunkSize) {
    chunks.push(calls.slice(i, i + chunkSize));
  }
  if (chain.rpcs.length === 1) {
    const out = [];
    for (let i = 0; i < chunks.length; i++) {
      out.push(await rpcBatch(chain.rpcs, chunks[i], { startOffset: i }));
    }
    return out.flat();
  }
  const res = await Promise.all(
    chunks.map((ch, idx) => rpcBatch(chain.rpcs, ch, { startOffset: idx }))
  );
  return res.flat();
}

/**
 * Lazily compute exact Realized, Unrealized & Net PnL + per-transaction feed with MCap.
 */
export async function computeExactWalletPnl({ chainKey, headBlock, wallet, contracts }) {
  if (chainKey === "solana" && wallet?.solanaExactPnl) {
    return wallet.solanaExactPnl;
  }

  const contractsKey = contracts.map((c) => c.address).sort().join(",");
  const cacheKey = `${chainKey}:${wallet.address}:${contractsKey}`;
  if (walletPnlCache.has(cacheKey)) {
    return walletPnlCache.get(cacheKey);
  }

  const chain = CHAINS[chainKey];
  if (!chain) throw new Error(`Unsupported chain: ${chainKey}`);

  const allTxHashes = new Set();
  let minFirstBlock = Infinity;
  let maxLastBlock = 0;

  for (const c of contracts) {
    const st = wallet.perContract[c.address];
    if (!st) continue;
    if (st.firstBlock < minFirstBlock) minFirstBlock = st.firstBlock;
    if (st.lastBlock > maxLastBlock) maxLastBlock = st.lastBlock;
    for (const h of st.txHashes || []) {
      if (allTxHashes.size < 45) allTxHashes.add(h);
    }
  }

  const txList = [...allTxHashes];
  const blockCalls = [];
  if (Number.isFinite(minFirstBlock)) {
    blockCalls.push({
      method: "eth_getBlockByNumber",
      params: ["0x" + minFirstBlock.toString(16), false],
    });
  }
  if (maxLastBlock > 0 && maxLastBlock !== minFirstBlock) {
    blockCalls.push({
      method: "eth_getBlockByNumber",
      params: ["0x" + maxLastBlock.toString(16), false],
    });
  }

  const receiptCalls = txList.map((h) => ({
    method: "eth_getTransactionReceipt",
    params: [h],
  }));

  const [nativeUsdPrice, chunkedRes] = await Promise.all([
    getNativeUsdPrice(chainKey),
    runBatchChunked(chain, [...blockCalls, ...receiptCalls]),
  ]);

  let exactEnterMs = null;
  let exactExitMs = null;
  if (blockCalls.length >= 1 && chunkedRes[0]?.result?.timestamp) {
    exactEnterMs = Number(BigInt(chunkedRes[0].result.timestamp)) * 1000;
  }
  if (blockCalls.length === 2 && chunkedRes[1]?.result?.timestamp) {
    exactExitMs = Number(BigInt(chunkedRes[1].result.timestamp)) * 1000;
  } else if (blockCalls.length === 1) {
    exactExitMs = exactEnterMs;
  }

  const receiptByHash = new Map();
  const zeroQuoteHashes = [];
  for (let i = 0; i < txList.length; i++) {
    const rec = chunkedRes[blockCalls.length + i]?.result;
    if (rec) {
      receiptByHash.set(txList[i], rec);
      if (extractQuoteUsdFromReceipt(rec, chainKey, nativeUsdPrice) <= 0) {
        zeroQuoteHashes.push(txList[i]);
      }
    }
  }

  // Fallback for native BNB/ETH swaps (e.g. Four.meme bonding curve or V4 without WBNB Deposit):
  // fetch eth_getTransactionByHash only for receipts that had 0 wrapped/stable quote logs.
  const txValueByHash = new Map();
  if (zeroQuoteHashes.length > 0 && zeroQuoteHashes.length <= 20) {
    try {
      const txCalls = zeroQuoteHashes.map((h) => ({
        method: "eth_getTransactionByHash",
        params: [h],
      }));
      const txRes = await runBatchChunked(chain, txCalls);
      for (let i = 0; i < zeroQuoteHashes.length; i++) {
        const txObj = txRes[i]?.result;
        if (txObj?.value && txObj.value !== "0x0") {
          const nativeVal = rawToFloat(BigInt(txObj.value), 18);
          if (nativeVal > 0) txValueByHash.set(zeroQuoteHashes[i], nativeVal * nativeUsdPrice);
        }
      }
    } catch {
      // Non-fatal
    }
  }

  let totalSpentUsd = 0;
  let totalReceivedUsd = 0;
  let totalUnrealizedUsd = 0;
  const perContractPnl = {};
  const txns = [];
  const blockSec = chain.avgBlockTimeSec || 0.75;

  for (const c of contracts) {
    const st = wallet.perContract[c.address];
    if (!st) continue;

    const dec = st.decimals ?? 18;
    const totalSupply = c.totalSupplyRaw ? rawToFloat(BigInt(c.totalSupplyRaw), dec) : 0;

    let spentUsd = 0;
    let receivedUsd = 0;
    let swapBuys = 0;
    let swapSells = 0;

    for (const h of st.txHashes || []) {
      const rec = receiptByHash.get(h);
      if (!rec) continue;

      let quoteUsd = extractQuoteUsdFromReceipt(rec, chainKey, nativeUsdPrice);
      if (quoteUsd <= 0 && txValueByHash.has(h)) {
        quoteUsd = txValueByHash.get(h);
      }

      const flow = getTokenFlowInReceipt(rec, c.address, wallet.address, dec);
      const blk = rec.blockNumber ? Number(BigInt(rec.blockNumber)) : st.lastBlock;
      const ageSec = headBlock ? Math.max(1, Math.round((headBlock - blk) * blockSec)) : 0;

      let side = "XFER";
      let qty = flow.boughtQty || flow.soldQty;
      const shareRatio =
        flow.primaryQty > 0 && qty > 0 ? Math.min(1, qty / flow.primaryQty) : 1;
      const walletQuoteUsd = quoteUsd * shareRatio;

      if (walletQuoteUsd > 0) {
        if (flow.bought && !flow.sold) {
          side = shareRatio < 0.25 ? "FEE" : "BUY";
          qty = flow.boughtQty;
          spentUsd += walletQuoteUsd;
          swapBuys += 1;
        } else if (flow.sold && !flow.bought) {
          side = "SELL";
          qty = flow.soldQty;
          receivedUsd += walletQuoteUsd;
          swapSells += 1;
        } else if (flow.bought && flow.sold) {
          side = "SWAP";
          receivedUsd += walletQuoteUsd;
        }
      }

      const poolQty = flow.primaryQty > 0 ? flow.primaryQty : qty;
      const tradePriceUsd = poolQty > 0 && quoteUsd > 0 ? quoteUsd / poolQty : c.priceUsd || 0;
      const currentMcap = totalSupply > 0 && c.priceUsd > 0 ? c.priceUsd * totalSupply : 0;
      let mcapUsd = totalSupply > 0 && tradePriceUsd > 0 ? tradePriceUsd * totalSupply : 0;
      if (currentMcap > 0 && mcapUsd > currentMcap * 50) {
        mcapUsd = currentMcap;
      }

      txns.push({
        txHash: h,
        blockNumber: blk,
        ageSec,
        symbol: c.symbol || c.address.slice(0, 6),
        contractAddress: c.address,
        side,
        qty,
        usdValue: walletQuoteUsd > 0 ? walletQuoteUsd : qty * (c.priceUsd || 0),
        mcapUsd,
      });
    }

    const holdQty = rawToFloat(BigInt(st.netBalanceRaw || "0"), dec);
    const unrealizedUsd = holdQty * (c.priceUsd || 0);
    const netPnlUsd = receivedUsd + unrealizedUsd - spentUsd;
    const netPnlPct = spentUsd > 0 ? (netPnlUsd / spentUsd) * 100 : null;

    totalSpentUsd += spentUsd;
    totalReceivedUsd += receivedUsd;
    totalUnrealizedUsd += unrealizedUsd;

    perContractPnl[c.address] = {
      spentUsd,
      receivedUsd,
      unrealizedUsd,
      netPnlUsd,
      netPnlPct,
      swapBuys,
      swapSells,
      isTransferOnly: swapBuys === 0 && swapSells === 0,
    };
  }

  txns.sort((a, b) => b.blockNumber - a.blockNumber);

  const totalNetPnlUsd = totalReceivedUsd + totalUnrealizedUsd - totalSpentUsd;
  const totalNetPnlPct = totalSpentUsd > 0 ? (totalNetPnlUsd / totalSpentUsd) * 100 : null;

  const result = {
    nativeUsdPrice,
    exactEnterMs,
    exactExitMs,
    totalSpentUsd,
    totalReceivedUsd,
    totalUnrealizedUsd,
    totalNetPnlUsd,
    totalNetPnlPct,
    perContractPnl,
    txns,
  };

  walletPnlCache.set(cacheKey, result);
  return result;
}

const entryMcapCache = new Map(); // `${chainKey}:${txHash}:${tokenAddr}` -> { entryMcapUsd, entryUsd, side }

/**
 * Batch-compute each wallet's FIRST entry MCap per coin using only 1 receipt per (wallet, coin).
 * Runs in parallel 3-item batches (~400-800ms for 40 wallets) and caches per tx+token.
 */
export async function computeEntryMcaps({ chainKey, wallets, contracts }) {
  if (chainKey === "solana") {
    const out = new Map();
    for (const w of wallets) {
      if (w.solanaEntryInfo) {
        out.set(w.address, w.solanaEntryInfo);
      }
    }
    return out;
  }

  const chain = CHAINS[chainKey];
  if (!chain) throw new Error(`Unsupported chain: ${chainKey}`);

  const neededHashes = new Set();
  for (const w of wallets.slice(0, 45)) {
    for (const c of contracts) {
      const st = w.perContract[c.address];
      const h = st?.firstInTxHash || st?.txHashes?.[0];
      if (!h) continue;
      const ck = `${chainKey}:${h}:${c.address}`;
      if (!entryMcapCache.has(ck)) neededHashes.add(h);
    }
  }

  const hashList = [...neededHashes];
  if (hashList.length > 0) {
    const [nativeUsdPrice, recRes] = await Promise.all([
      getNativeUsdPrice(chainKey),
      runBatchChunked(
        chain,
        hashList.map((h) => ({ method: "eth_getTransactionReceipt", params: [h] }))
      ),
    ]);

    const receiptMap = new Map();
    const zeroHashes = [];
    for (let i = 0; i < hashList.length; i++) {
      const rec = recRes[i]?.result;
      if (rec) {
        receiptMap.set(hashList[i], rec);
        if (extractQuoteUsdFromReceipt(rec, chainKey, nativeUsdPrice) <= 0) {
          zeroHashes.push(hashList[i]);
        }
      }
    }

    const txValMap = new Map();
    if (zeroHashes.length > 0 && zeroHashes.length <= 20) {
      try {
        const txRes = await runBatchChunked(
          chain,
          zeroHashes.map((h) => ({ method: "eth_getTransactionByHash", params: [h] }))
        );
        for (let i = 0; i < zeroHashes.length; i++) {
          const txObj = txRes[i]?.result;
          if (txObj?.value && txObj.value !== "0x0") {
            const v = rawToFloat(BigInt(txObj.value), 18);
            if (v > 0) txValMap.set(zeroHashes[i], v * nativeUsdPrice);
          }
        }
      } catch {
        // Non-fatal
      }
    }

    for (const w of wallets.slice(0, 45)) {
      for (const c of contracts) {
        const st = w.perContract[c.address];
        const h = st?.firstInTxHash || st?.txHashes?.[0];
        if (!h) continue;
        const ck = `${chainKey}:${h}:${c.address}`;
        if (entryMcapCache.has(ck)) continue;
        const rec = receiptMap.get(h);
        if (!rec) continue;

        const dec = st.decimals ?? 18;
        const totalSupply = c.totalSupplyRaw ? rawToFloat(BigInt(c.totalSupplyRaw), dec) : 0;
        let quoteUsd = extractQuoteUsdFromReceipt(rec, chainKey, nativeUsdPrice);
        if (quoteUsd <= 0 && txValMap.has(h)) quoteUsd = txValMap.get(h);

        const flow = getTokenFlowInReceipt(rec, c.address, w.address, dec);
        const qty = flow.boughtQty || flow.soldQty;
        const poolQty = flow.primaryQty > 0 ? flow.primaryQty : qty;
        const shareRatio = flow.primaryQty > 0 && qty > 0 ? Math.min(1, qty / flow.primaryQty) : 1;
        const entryUsd = quoteUsd * shareRatio;

        const tradePx = poolQty > 0 && quoteUsd > 0 ? quoteUsd / poolQty : c.priceUsd || 0;
        const currentMcap = totalSupply > 0 && c.priceUsd > 0 ? c.priceUsd * totalSupply : 0;
        let entryMcapUsd = totalSupply > 0 && tradePx > 0 ? tradePx * totalSupply : 0;
        if (currentMcap > 0 && entryMcapUsd > currentMcap * 50) entryMcapUsd = currentMcap;

        entryMcapCache.set(ck, {
          entryMcapUsd,
          entryUsd,
          isFeeSlice: shareRatio < 0.25 && quoteUsd > 0,
        });
      }
    }
  }

  const out = new Map();
  for (const w of wallets) {
    const perCoin = {};
    let maxEntryMcap = 0;
    let hasAllEntries = true;
    let buyUsdSum = 0;
    let buyUsdCount = 0;
    for (const c of contracts) {
      const st = w.perContract[c.address];
      const h = st?.firstInTxHash || st?.txHashes?.[0];
      const hit = h ? entryMcapCache.get(`${chainKey}:${h}:${c.address}`) : null;
      if (hit && hit.entryMcapUsd > 0 && !hit.isFeeSlice) {
        perCoin[c.address] = hit;
        if (hit.entryMcapUsd > maxEntryMcap) maxEntryMcap = hit.entryMcapUsd;
        if (hit.entryUsd > 0) {
          buyUsdSum += hit.entryUsd;
          buyUsdCount += 1;
        }
      } else {
        hasAllEntries = false;
        if (hit) perCoin[c.address] = hit;
      }
    }
    const avgBuyUsd = buyUsdCount > 0 ? buyUsdSum / buyUsdCount : 0;
    out.set(w.address, { perCoin, maxEntryMcap, hasAllEntries, avgBuyUsd });
  }
  return out;
}
