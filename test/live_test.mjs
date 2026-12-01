import assert from "node:assert/strict";
import { findCommonWallets } from "../src/engine.js";

async function fetchSampleTokens(geckoNetwork, count = 2) {
  const res = await fetch(
    `https://api.geckoterminal.com/api/v2/networks/${geckoNetwork}/trending_pools?include=base_token`,
    {
      headers: { accept: "application/json;version=20230203" },
      signal: AbortSignal.timeout(8000),
    }
  );
  assert.equal(res.status, 200, `GeckoTerminal ${geckoNetwork} failed`);
  const json = await res.json();
  const seen = new Set();
  const tokens = [];
  for (const pool of json?.data || []) {
    const id = pool?.relationships?.base_token?.data?.id;
    if (!id) continue;
    const addr = id.split("_").pop()?.toLowerCase();
    if (!addr || !addr.startsWith("0x") || seen.has(addr)) continue;
    // Skip wrapped native tokens if we want meme/smaller coins
    if (
      addr === "0xbb4cdb9cbd36b01bd1cbaebf2de08d9173bc095c" ||
      addr === "0x4200000000000000000000000000000000000006"
    ) {
      continue;
    }
    seen.add(addr);
    tokens.push(addr);
    if (tokens.length >= count) break;
  }
  assert.ok(tokens.length >= count, `Could not find ${count} sample tokens on ${geckoNetwork}`);
  return tokens;
}

async function main() {
  console.log("=== 1. Fetching live sample contracts from Robinhood Chain & BSC ===");
  const [hoodTokens, bscTokens] = await Promise.all([
    fetchSampleTokens("robinhood", 2),
    fetchSampleTokens("bsc", 2),
  ]);
  console.log("Robinhood tokens:", hoodTokens);
  console.log("BSC tokens:", bscTokens);

  console.log("\n=== 2. Testing Auto-Detect + Common Wallets on Robinhood Chain (COLD) ===");
  const hoodCold = await findCommonWallets({
    contracts: hoodTokens,
    lookbackBlocks: 200000,
  });
  assert.equal(hoodCold.ok, true);
  assert.equal(hoodCold.chain.key, "robinhood");
  console.log("Hood detected chain:", hoodCold.chain);
  console.log("Hood contracts:", hoodCold.contracts.map((c) => `${c.symbol} (${c.address})`));
  console.log("Hood scanTelemetry:", hoodCold.scanTelemetry);
  console.log("Hood commonCount:", hoodCold.commonCount);
  console.log("Hood sample wallet:", hoodCold.commonWallets[0] || null);
  console.log("Hood performance (COLD):", hoodCold.performance);

  console.log("\n=== 3. Testing Robinhood Chain (HOT CACHE REPEAT) ===");
  const hoodHot = await findCommonWallets({
    contracts: hoodTokens,
    lookbackBlocks: 200000,
  });
  assert.equal(hoodHot.ok, true);
  console.log("Hood commonCount (HOT):", hoodHot.commonCount);
  console.log("Hood performance (HOT):", hoodHot.performance);

  console.log("\n=== 4. Testing Auto-Detect + Common Wallets on BSC (COLD) ===");
  const bscCold = await findCommonWallets({
    contracts: bscTokens,
    lookbackBlocks: 30000,
  });
  assert.equal(bscCold.ok, true);
  assert.equal(bscCold.chain.key, "bsc");
  console.log("BSC detected chain:", bscCold.chain);
  console.log("BSC contracts:", bscCold.contracts.map((c) => `${c.symbol} (${c.address})`));
  console.log("BSC scanTelemetry:", bscCold.scanTelemetry);
  console.log("BSC commonCount:", bscCold.commonCount);
  console.log("BSC sample wallet:", bscCold.commonWallets[0] || null);
  console.log("BSC performance (COLD):", bscCold.performance);

  console.log("\n=== 5. Testing Cross-Chain Mismatch Detection ===");
  let mismatchCaught = false;
  try {
    await findCommonWallets({ contracts: [hoodTokens[0], bscTokens[0]] });
  } catch (err) {
    mismatchCaught = true;
    console.log("Expected mismatch error:", err.message, "foundElsewhere:", err.foundElsewhere);
  }
  assert.equal(mismatchCaught, true, "Cross-chain mismatch should throw 422");

  console.log("\nALL LIVE TESTS PASSED!");
}

main().catch((err) => {
  console.error("TEST FAILED:", err);
  process.exit(1);
});
