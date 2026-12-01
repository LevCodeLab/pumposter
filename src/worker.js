import { findCommonWallets, getCacheSummary } from "./engine.js";

const CORS_HEADERS = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET,POST,OPTIONS",
  "access-control-allow-headers": "content-type,authorization",
};

function jsonResponse(data, status = 200) {
  return new Response(JSON.stringify(data, null, 2), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      ...CORS_HEADERS,
    },
  });
}

function parseBool(val, fallback) {
  if (val === undefined || val === null) return fallback;
  if (typeof val === "boolean") return val;
  const s = String(val).toLowerCase();
  if (s === "true" || s === "1") return true;
  if (s === "false" || s === "0") return false;
  return fallback;
}

export default {
  async fetch(request, env) {
    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: CORS_HEADERS });
    }

    // Bridge Cloudflare Worker secrets/vars into process.env if set
    if (env?.ENVIO_API_TOKEN && !process.env.ENVIO_API_TOKEN) {
      process.env.ENVIO_API_TOKEN = env.ENVIO_API_TOKEN;
    }
    if (env?.BSC_RPC_URL && !process.env.BSC_RPC_URL) {
      process.env.BSC_RPC_URL = env.BSC_RPC_URL;
    }
    if (env?.HOOD_RPC_URL && !process.env.HOOD_RPC_URL) {
      process.env.HOOD_RPC_URL = env.HOOD_RPC_URL;
    }

    const url = new URL(request.url);

    try {
      if (request.method === "GET" && url.pathname === "/health") {
        return jsonResponse({
          ok: true,
          service: "pumposter-app",
          runtime: "cloudflare-workers",
          hypersyncEnabled: Boolean(process.env.ENVIO_API_TOKEN),
          supportedChains: [
            "bsc (56)",
            "robinhood (4663)",
            "base (8453)",
            "ethereum (1)",
            "arbitrum (42161)",
          ],
        });
      }

      if (request.method === "GET" && url.pathname === "/v1/probe") {
        const targets = [
          ["dexscreener", "https://api.dexscreener.com/latest/dex/tokens/0x5dca35e149721d7fa598fdb6f239f5e3e4227777", null],
          ["bsc_publicnode", "https://bsc-rpc.publicnode.com", '{"jsonrpc":"2.0","id":1,"method":"eth_blockNumber","params":[]}'],
          ["bsc_drpc", "https://bsc.drpc.org", '{"jsonrpc":"2.0","id":1,"method":"eth_blockNumber","params":[]}'],
          ["bsc_dataseed", "https://bsc-dataseed.bnbchain.org", '{"jsonrpc":"2.0","id":1,"method":"eth_blockNumber","params":[]}'],
          ["hood_rpc", "https://rpc.mainnet.chain.robinhood.com", '{"jsonrpc":"2.0","id":1,"method":"eth_blockNumber","params":[]}'],
        ];
        const results = await Promise.all(
          targets.map(async ([name, u, body]) => {
            const t0 = Date.now();
            try {
              const r = await fetch(u, {
                method: body ? "POST" : "GET",
                headers: body ? { "content-type": "application/json", "user-agent": "pumposter-app/1.0" } : { "user-agent": "pumposter-app/1.0" },
                body: body || undefined,
                signal: AbortSignal.timeout(4000),
              });
              const txt = await r.text();
              return { name, status: r.status, ms: Date.now() - t0, preview: txt.slice(0, 120) };
            } catch (e) {
              return { name, status: "ERR", ms: Date.now() - t0, error: e.message };
            }
          })
        );
        return jsonResponse({ ok: true, results });
      }

      if (request.method === "GET" && url.pathname === "/v1/cache") {
        return jsonResponse({ ok: true, ...getCacheSummary() });
      }

      if (
        (request.method === "GET" || request.method === "POST") &&
        url.pathname === "/v1/common-wallets"
      ) {
        let params;
        if (request.method === "POST") {
          try {
            params = await request.json();
          } catch {
            return jsonResponse({ ok: false, error: "Invalid JSON body" }, 400);
          }
        } else {
          const raw = url.searchParams.get("contracts") || "";
          params = {
            contracts: raw
              .split(",")
              .map((s) => s.trim())
              .filter(Boolean),
            chain: url.searchParams.get("chain") || null,
            fromBlock: url.searchParams.get("fromBlock") ?? undefined,
            toBlock: url.searchParams.get("toBlock") ?? undefined,
            lookbackBlocks: url.searchParams.get("lookbackBlocks") ?? undefined,
            includeContracts: parseBool(url.searchParams.get("includeContracts"), false),
            requireConfirmedTrade: parseBool(url.searchParams.get("requireConfirmedTrade"), false),
            bypassCache: parseBool(url.searchParams.get("bypassCache"), false),
          };
        }

        if (!Array.isArray(params.contracts) || params.contracts.length < 2) {
          return jsonResponse(
            {
              ok: false,
              error:
                "Provide 'contracts' as an array (POST) or comma-separated list (GET) with 2+ smart contracts.",
            },
            400
          );
        }

        const result = await findCommonWallets(params);
        return jsonResponse(result, 200);
      }

      if (env?.ASSETS) {
        return env.ASSETS.fetch(request);
      }

      return jsonResponse({ ok: false, error: "Not found" }, 404);
    } catch (err) {
      const status = err.statusCode || 500;
      return jsonResponse(
        {
          ok: false,
          error: err.message || "Internal server error",
          ...(err.bestChain ? { bestChain: err.bestChain } : {}),
          ...(err.foundElsewhere ? { foundElsewhere: err.foundElsewhere } : {}),
          ...(err.details ? { details: err.details } : {}),
        },
        status
      );
    }
  },
};
