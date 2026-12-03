/**
 * Chain definitions & zero-config endpoint registry.
 * Supports BSC (56), Robinhood Chain (4663), plus Base (8453), Ethereum (1), Arbitrum (42161).
 */

export const TRANSFER_TOPIC =
  "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";

export const ZERO_ADDRESS = "0x0000000000000000000000000000000000000000";
export const DEAD_ADDRESSES = new Set([
  "0x0000000000000000000000000000000000000000",
  "0x000000000000000000000000000000000000dead",
  "0x0000000000000000000000000000000000000001",
]);

const ENV = typeof process !== "undefined" && process?.env ? process.env : {};
const IS_BROWSER = typeof window !== "undefined";

export const CHAINS = {
  bsc: {
    key: "bsc",
    name: "BNB Smart Chain",
    chainId: 56,
    dexscreenerId: "bsc",
    geckoSlug: "bsc",
    avgBlockTimeSec: 0.75, // BSC Maxwell/Lorentz fast blocks (~0.75s)
    maxGetLogsSpan: 10000,
    maxGetLogsCount: 10000,
    hypersyncUrl: "https://bsc.hypersync.xyz",
    sqdDatasetUrl: "https://portal.sqd.dev/datasets/binance-mainnet/stream",
    rpcs: [
      ENV.BSC_RPC_URL,
      // In browser (user's own IP), publicnode allows 10k-block eth_getLogs cleanly!
      ...(IS_BROWSER
        ? ["https://bsc-rpc.publicnode.com", "https://bsc.drpc.org"]
        : ["https://bsc.drpc.org", "https://bsc-rpc.publicnode.com"]),
    ].filter(Boolean),
  },
  robinhood: {
    key: "robinhood",
    name: "Robinhood Chain",
    chainId: 4663,
    dexscreenerId: "robinhood",
    geckoSlug: "robinhood",
    avgBlockTimeSec: 0.25, // Arbitrum Orbit fast L2 blocks
    maxGetLogsSpan: 250000, // Hood RPC restricts by log count (10k), not tight span
    maxGetLogsCount: 10000,
    hypersyncUrl: "https://robinhood.hypersync.xyz",
    sqdDatasetUrl: null, // Private on SQD
    rpcs: [
      ENV.HOOD_RPC_URL,
      ENV.ROBINHOOD_RPC_URL,
      "https://rpc.mainnet.chain.robinhood.com",
    ].filter(Boolean),
  },
  base: {
    key: "base",
    name: "Base",
    chainId: 8453,
    dexscreenerId: "base",
    geckoSlug: "base",
    avgBlockTimeSec: 2.0,
    maxGetLogsSpan: 10000,
    maxGetLogsCount: 10000,
    hypersyncUrl: "https://base.hypersync.xyz",
    sqdDatasetUrl: "https://portal.sqd.dev/datasets/base-mainnet/stream",
    rpcs: [
      ENV.BASE_RPC_URL,
      "https://base-rpc.publicnode.com",
      "https://mainnet.base.org",
    ].filter(Boolean),
  },
  ethereum: {
    key: "ethereum",
    name: "Ethereum",
    chainId: 1,
    dexscreenerId: "ethereum",
    geckoSlug: "eth",
    avgBlockTimeSec: 12.0,
    maxGetLogsSpan: 10000,
    maxGetLogsCount: 10000,
    hypersyncUrl: "https://eth.hypersync.xyz",
    sqdDatasetUrl: "https://portal.sqd.dev/datasets/ethereum-mainnet/stream",
    rpcs: [
      ENV.ETH_RPC_URL,
      "https://ethereum-rpc.publicnode.com",
      "https://eth.drpc.org",
    ].filter(Boolean),
  },
  arbitrum: {
    key: "arbitrum",
    name: "Arbitrum One",
    chainId: 42161,
    dexscreenerId: "arbitrum",
    geckoSlug: "arbitrum",
    avgBlockTimeSec: 0.25,
    maxGetLogsSpan: 10000,
    maxGetLogsCount: 10000,
    hypersyncUrl: "https://arbitrum.hypersync.xyz",
    sqdDatasetUrl: "https://portal.sqd.dev/datasets/arbitrum-one/stream",
    rpcs: [
      ENV.ARB_RPC_URL,
      "https://arbitrum-one-rpc.publicnode.com",
      "https://arb1.arbitrum.io/rpc",
    ].filter(Boolean),
  },
  solana: {
    key: "solana",
    name: "Solana",
    chainId: "SOL",
    dexscreenerId: "solana",
    geckoSlug: "solana",
    avgBlockTimeSec: 0.4,
    rpcs: [
      ENV.SOL_RPC_URL,
      "https://solana-rpc.publicnode.com",
    ].filter(Boolean),
  },
};

export const EVM_CANDIDATE_ORDER = ["bsc", "robinhood", "base", "ethereum", "arbitrum"];

export function resolveChainKey(input) {
  if (!input) return null;
  const s = String(input).trim().toLowerCase();
  if (s === "56" || s === "bnb" || s === "bsc") return "bsc";
  if (s === "4663" || s === "hood" || s === "robinhood" || s === "robinhoodchain")
    return "robinhood";
  if (s === "8453" || s === "base") return "base";
  if (s === "1" || s === "eth" || s === "ethereum") return "ethereum";
  if (s === "42161" || s === "arb" || s === "arbitrum") return "arbitrum";
  if (s === "sol" || s === "solana") return "solana";
  return CHAINS[s] ? s : null;
}

export function isEvmAddress(addr) {
  return typeof addr === "string" && /^0x[0-9a-fA-F]{40}$/.test(addr.trim());
}

export function isSolanaAddress(addr) {
  return typeof addr === "string" && /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(addr.trim());
}

export function normalizeEvm(addr) {
  return addr.trim().toLowerCase();
}

export function padTopicAddress(addr) {
  return "0x" + addr.toLowerCase().replace(/^0x/, "").padStart(64, "0");
}

export function unpadTopicAddress(topic) {
  if (!topic || topic.length < 42) return null;
  return ("0x" + topic.slice(-40)).toLowerCase();
}
