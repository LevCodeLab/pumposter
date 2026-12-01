import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { findCommonWallets, getCacheSummary } from "./engine.js";

const PORT = Number(process.env.PORT || 8787);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.resolve(__dirname, "../public");

const MIME_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".webmanifest": "application/manifest+json; charset=utf-8",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".svg": "image/svg+xml",
};

function tryServeStatic(res, pathname) {
  const rel = pathname === "/" ? "index.html" : pathname.replace(/^\/+/, "");
  const resolved = path.resolve(PUBLIC_DIR, rel);
  if (!resolved.startsWith(PUBLIC_DIR + path.sep) && resolved !== path.join(PUBLIC_DIR, "index.html")) {
    return false;
  }
  if (!fs.existsSync(resolved) || fs.statSync(resolved).isDirectory()) {
    return false;
  }
  const ext = path.extname(resolved).toLowerCase();
  const mime = MIME_TYPES[ext] || "application/octet-stream";
  res.writeHead(200, {
    "content-type": mime,
    "cache-control": ext === ".html" || ext === ".js" ? "no-cache" : "public, max-age=86400",
  });
  fs.createReadStream(resolved).pipe(res);
  return true;
}

function sendJson(res, status, data) {
  const body = JSON.stringify(data, null, 2);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "access-control-allow-origin": "*",
    "access-control-allow-methods": "GET,POST,OPTIONS",
    "access-control-allow-headers": "content-type,authorization",
  });
  res.end(body);
}

function readJsonBody(req, maxBytes = 1024 * 256) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on("data", (c) => {
      size += c.length;
      if (size > maxBytes) {
        reject(Object.assign(new Error("Request body too large"), { statusCode: 413 }));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => {
      if (!chunks.length) return resolve({});
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      } catch {
        reject(Object.assign(new Error("Invalid JSON body"), { statusCode: 400 }));
      }
    });
    req.on("error", reject);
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

const server = http.createServer(async (req, res) => {
  if (req.method === "OPTIONS") {
    res.writeHead(204, {
      "access-control-allow-origin": "*",
      "access-control-allow-methods": "GET,POST,OPTIONS",
      "access-control-allow-headers": "content-type,authorization",
    });
    return res.end();
  }

  const url = new URL(req.url, `http://${req.headers.host || "localhost"}`);

  try {
    if (req.method === "GET" && url.pathname === "/health") {
      return sendJson(res, 200, {
        ok: true,
        service: "common-wallet-api",
        hypersyncEnabled: Boolean(process.env.ENVIO_API_TOKEN),
        supportedChains: ["bsc (56)", "robinhood (4663)", "base (8453)", "ethereum (1)", "arbitrum (42161)"],
      });
    }

    if (req.method === "GET" && url.pathname === "/v1/cache") {
      return sendJson(res, 200, { ok: true, ...getCacheSummary() });
    }

    if (
      (req.method === "GET" || req.method === "POST") &&
      url.pathname === "/v1/common-wallets"
    ) {
      let params;
      if (req.method === "POST") {
        params = await readJsonBody(req);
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
        return sendJson(res, 400, {
          ok: false,
          error: "Provide 'contracts' as an array (POST) or comma-separated list (GET) with 2+ smart contracts.",
        });
      }

      const result = await findCommonWallets(params);
      return sendJson(res, 200, result);
    }

    if (req.method === "GET" && tryServeStatic(res, url.pathname)) {
      return;
    }

    return sendJson(res, 404, {
      ok: false,
      error: "Route not found. Open / for the PWA UI or use POST /v1/common-wallets.",
    });
  } catch (err) {
    const status = err.statusCode || 500;
    return sendJson(res, status, {
      ok: false,
      error: err.message || "Internal server error",
      ...(err.bestChain ? { bestChain: err.bestChain } : {}),
      ...(err.foundElsewhere ? { foundElsewhere: err.foundElsewhere } : {}),
      ...(err.details ? { details: err.details } : {}),
    });
  }
});

server.listen(PORT, "127.0.0.1", () => {
  console.log(`common-wallet-api + PWA UI listening on http://127.0.0.1:${PORT}`);
});
