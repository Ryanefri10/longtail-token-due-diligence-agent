// Token Due-Diligence Agent — HTTP server.
// Zero dependencies: Node's built-in http + fetch only, so the judges can
// run it with a plain `node server.js` and no install step.
//
//   GET  /                  -> demo web UI (public/index.html)
//   GET  /api/health        -> { ok, coingeckoMode, solanaRpcs, uptimeSec }
//   GET  /api/analyze?mint=<solana mint address>
//                          -> full due-diligence report (JSON)
//   GET  /api/examples      -> a few well-known Solana mints to try
//
// Analysis results are cached in memory for 5 minutes (CoinGecko's free
// tier is ~30 calls/min; one analysis is 3 CoinGecko calls + up to 3 RPC
// calls, so caching keeps the demo usable under judge traffic).

const http = require("http");
const fs = require("fs");
const path = require("path");
const { URL } = require("url");

const cg = require("./lib/coingecko");
const sol = require("./lib/solana");
const { scoreToken } = require("./lib/score");

const PORT = Number(process.env.PORT || 3000);
const CACHE_TTL_MS = 5 * 60 * 1000;
const cache = new Map(); // mint -> { at, report }

const PUBLIC_DIR = path.join(__dirname, "public");

const EXAMPLES = [
  { label: "BONK — memecoin, mint/freeze renounced", mint: "DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263" },
  { label: "USDC — stablecoin (Circle)", mint: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v" },
  { label: "JUP — Jupiter aggregator token", mint: "JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN" },
  { label: "WIF — dogwifhat", mint: "EKpQGSJtjMFqKZ9KQanSqYXRcF8fBopzLHYxdM65zcjm" },
  { label: "SOL — wrapped SOL", mint: "So11111111111111111111111111111111111111112" },
];

const BASE58 = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;

function isValidMint(mint) {
  return typeof mint === "string" && BASE58.test(mint);
}

async function analyze(mint) {
  const cached = cache.get(mint);
  if (cached && Date.now() - cached.at < CACHE_TTL_MS) {
    return { ...cached.report, cacheHit: true };
  }

  const startedAt = Date.now();
  const sources = [];
  const warnings = [];

  // CoinGecko (market + pools + info) and Solana RPC (mint account) run
  // in parallel — they are independent data sources.
  const [tokenRes, poolsRes, infoRes, mintRes] = await Promise.all([
    cg.getToken(mint),
    cg.getTokenPools(mint),
    cg.getTokenInfo(mint),
    sol.getMintAccount(mint),
  ]);
  sources.push(tokenRes.source, poolsRes.source, infoRes.source, mintRes.source);

  const token = tokenRes.data;
  const pools = poolsRes.data;
  const info = infoRes.data;
  const mintAccount = mintRes.data;

  // Holder concentration: best effort, degrades gracefully (see lib/solana.js).
  const holdersRes = await sol.getLargestAccounts(mint, mintAccount.decimals, mintAccount.supply);
  sources.push(holdersRes.source);
  if (!holdersRes.data) {
    warnings.push("Holder concentration unavailable — public Solana RPC rate-limited getTokenLargestAccounts.");
  }

  const scored = scoreToken({
    token,
    pools,
    info,
    mint: mintAccount,
    holders: holdersRes.data,
  });

  const report = {
    mint,
    fetchedAt: new Date().toISOString(),
    tookMs: Date.now() - startedAt,
    cacheHit: false,
    token: {
      address: token.address,
      name: token.name,
      symbol: token.symbol,
      decimals: token.decimals,
      imageUrl: token.imageUrl,
      coingeckoCoinId: token.coingeckoCoinId,
      priceUsd: token.priceUsd,
      marketCapUsd: token.marketCapUsd,
      fdvUsd: token.fdvUsd,
      volumeUsd24h: token.volumeUsd24h,
      totalSupply: token.totalSupply,
      totalReserveUsd: token.totalReserveUsd,
    },
    onchain: {
      supply: mintAccount.supply,
      supplyRaw: mintAccount.supplyRaw,
      decimals: mintAccount.decimals,
      mintAuthority: mintAccount.mintAuthority,
      freezeAuthority: mintAccount.freezeAuthority,
      isInitialized: mintAccount.isInitialized,
    },
    info: {
      websites: info.websites,
      twitterHandle: info.twitterHandle,
      telegramHandle: info.telegramHandle,
      discordUrl: info.discordUrl,
      description: info.description,
    },
    pools: pools.slice(0, 10),
    holders: holdersRes.data,
    score: scored.score,
    verdict: scored.verdict,
    flags: scored.flags,
    metrics: scored.metrics,
    summary: scored.summary,
    sources,
    warnings,
    disclaimer:
      "Automated checklist, not financial advice. Verify every number at its source before acting on it.",
  };

  cache.set(mint, { at: Date.now(), report });
  return report;
}

function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(body),
    "Access-Control-Allow-Origin": "*",
  });
  res.end(body);
}

function serveStatic(req, res) {
  const url = new URL(req.url, "http://localhost");
  let file = url.pathname === "/" ? "index.html" : url.pathname.replace(/^\/+/, "");
  file = path.normalize(file);
  if (file.includes("..")) return sendJson(res, 400, { error: "bad path" });
  const full = path.join(PUBLIC_DIR, file);
  if (!full.startsWith(PUBLIC_DIR)) return sendJson(res, 400, { error: "bad path" });
  fs.readFile(full, (err, data) => {
    if (err) return sendJson(res, 404, { error: "not found" });
    const type = full.endsWith(".html")
      ? "text/html; charset=utf-8"
      : full.endsWith(".css")
        ? "text/css; charset=utf-8"
        : full.endsWith(".js")
          ? "text/javascript; charset=utf-8"
          : full.endsWith(".png")
            ? "image/png"
            : "application/octet-stream";
    res.writeHead(200, { "Content-Type": type, "Content-Length": data.length });
    res.end(data);
  });
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, "http://localhost");
    if (url.pathname === "/api/health") {
      const cfg = cg.config();
      return sendJson(res, 200, {
        ok: true,
        service: "token-due-diligence-agent",
        version: "1.0.0",
        coingeckoMode: cfg.mode,
        coingeckoBase: cfg.base,
        solanaRpcs: sol.rpcList(),
        uptimeSec: Math.round(process.uptime()),
        cacheEntries: cache.size,
      });
    }
    if (url.pathname === "/api/examples") {
      return sendJson(res, 200, { examples: EXAMPLES });
    }
    if (url.pathname === "/api/analyze") {
      const mint = (url.searchParams.get("mint") || "").trim();
      if (!isValidMint(mint)) {
        return sendJson(res, 400, {
          error: "Invalid Solana mint address. Expected a 32-44 character base58 address.",
          mint,
        });
      }
      const report = await analyze(mint);
      return sendJson(res, 200, report);
    }
    if (req.method === "GET") return serveStatic(req, res);
    return sendJson(res, 405, { error: "method not allowed" });
  } catch (e) {
    console.error("request failed:", e);
    return sendJson(res, 502, {
      error: "Analysis failed",
      detail: String(e && e.message ? e.message : e),
      hint: "CoinGecko's free tier allows ~30 calls/min and public Solana RPCs rate-limit heavily. Wait a few seconds and retry; results are cached for 5 minutes.",
    });
  }
});

server.listen(PORT, () => {
  const cfg = cg.config();
  console.log(`Token Due-Diligence Agent listening on http://localhost:${PORT}`);
  console.log(`CoinGecko mode: ${cfg.mode} (${cfg.base})`);
  console.log(`Solana RPCs: ${sol.rpcList().join(", ")}`);
});
