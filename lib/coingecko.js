// Token Due-Diligence Agent — data layer for CoinGecko
//
// Two modes:
//   1. No key (default): the public CoinGecko Onchain API, a.k.a. GeckoTerminal
//      (https://api.geckoterminal.com/api/v2) — free, no key, ~30 calls/min.
//   2. With COINGECKO_API_KEY: the official CoinGecko API v3 onchain endpoints
//      (https://api.coingecko.com/api/v3) with the x-cg-demo-api-key header.
//      (For a Pro key, set COINGECKO_API_BASE=https://pro-api.coingecko.com/api/v3
//      and COINGECKO_API_KEY_TYPE=pro.)
//
// Every function returns { data, source } so the UI can show exactly where
// each number came from. No number in a report is ever invented.

const GT_BASE = "https://api.geckoterminal.com/api/v2";
const CG_V3_DEFAULT = "https://api.coingecko.com/api/v3";

function env(name, fallback = undefined) {
  const v = process.env[name];
  return v === undefined || v === "" ? fallback : v;
}

function config() {
  const key = env("COINGECKO_API_KEY");
  if (key) {
    return {
      mode: "v3",
      base: env("COINGECKO_API_BASE", CG_V3_DEFAULT),
      key,
      keyType: env("COINGECKO_API_KEY_TYPE", "demo"), // demo | pro
    };
  }
  return { mode: "geckoterminal", base: GT_BASE, key: null, keyType: null };
}

async function fetchJson(url, headers = {}, timeoutMs = 30000) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, { headers, signal: ctrl.signal });
    if (!res.ok) {
      const body = await res.text().catch(() => "");
      const err = new Error(`CoinGecko request failed: HTTP ${res.status} ${url}`);
      err.status = res.status;
      err.body = body.slice(0, 300);
      throw err;
    }
    return await res.json();
  } finally {
    clearTimeout(t);
  }
}

function headersFor(cfg) {
  if (!cfg.key) return { Accept: "application/json" };
  const h = { Accept: "application/json" };
  if (cfg.keyType === "pro") h["x-cg-pro-api-key"] = cfg.key;
  else h["x-cg-demo-api-key"] = cfg.key;
  return h;
}

// GET /networks/solana/tokens/{address}
// -> price, market cap, FDV, 24h volume, total supply, top pools.
async function getToken(mint) {
  const cfg = config();
  const path =
    cfg.mode === "v3"
      ? `/onchain/networks/solana/tokens/${mint}`
      : `/networks/solana/tokens/${mint}`;
  const url = `${cfg.base}${path}`;
  const json = await fetchJson(url, headersFor(cfg));
  const a = json.data?.attributes;
  if (!a) throw new Error(`Token not found on CoinGecko for mint ${mint}`);
  return {
    data: {
      address: a.address,
      name: a.name,
      symbol: a.symbol,
      decimals: a.decimals,
      imageUrl: a.image_url || null,
      coingeckoCoinId: a.coingecko_coin_id || null,
      priceUsd: a.price_usd != null ? Number(a.price_usd) : null,
      marketCapUsd: a.market_cap_usd != null ? Number(a.market_cap_usd) : null,
      fdvUsd: a.fdv_usd != null ? Number(a.fdv_usd) : null,
      volumeUsd24h: a.volume_usd?.h24 != null ? Number(a.volume_usd.h24) : null,
      totalSupply: a.total_supply != null ? Number(a.total_supply) : null,
      totalReserveUsd:
        a.total_reserve_in_usd != null ? Number(a.total_reserve_in_usd) : null,
      topPoolIds: (json.data?.relationships?.top_pools?.data || []).map((p) =>
        String(p.id).replace(/^solana_/, "")
      ),
    },
    source: {
      label: "CoinGecko Onchain API",
      endpoint:
        cfg.mode === "v3"
          ? `GET /api/v3/onchain/networks/solana/tokens/${mint}`
          : `GET /api/v2/networks/solana/tokens/${mint}`,
      url,
    },
  };
}

// GET /networks/solana/tokens/{address}/pools
// -> per-pool price, liquidity (reserve), 24h volume, price changes, txns.
async function getTokenPools(mint) {
  const cfg = config();
  const path =
    cfg.mode === "v3"
      ? `/onchain/networks/solana/tokens/${mint}/pools`
      : `/networks/solana/tokens/${mint}/pools`;
  const url = `${cfg.base}${path}?page=1`;
  const json = await fetchJson(url, headersFor(cfg));
  const pools = (json.data || []).map((p) => {
    const a = p.attributes || {};
    const dex = p.relationships?.dex?.data?.id || null;
    const baseId = p.relationships?.base_token?.data?.id || "";
    const quoteId = p.relationships?.quote_token?.data?.id || "";
    return {
      address: a.address,
      name: a.name || null,
      dex,
      baseToken: String(baseId).replace(/^solana_/, ""),
      quoteToken: String(quoteId).replace(/^solana_/, ""),
      priceUsd: a.token_price_usd != null ? Number(a.token_price_usd) : null,
      fdvUsd: a.fdv_usd != null ? Number(a.fdv_usd) : null,
      marketCapUsd:
        a.market_cap_usd != null ? Number(a.market_cap_usd) : null,
      reserveUsd:
        a.reserve_in_usd != null ? Number(a.reserve_in_usd) : null,
      volumeUsd24h:
        a.volume_usd?.h24 != null ? Number(a.volume_usd.h24) : null,
      priceChange: {
        m5: a.price_change_percentage?.m5 ?? null,
        h1: a.price_change_percentage?.h1 ?? null,
        h6: a.price_change_percentage?.h6 ?? null,
        h24: a.price_change_percentage?.h24 ?? null,
      },
      transactions24h: a.transactions?.h24 || null,
      poolCreatedAt: a.pool_created_at || null,
    };
  });
  return {
    data: pools,
    source: {
      label: "CoinGecko Onchain API",
      endpoint:
        cfg.mode === "v3"
          ? `GET /api/v3/onchain/networks/solana/tokens/${mint}/pools`
          : `GET /api/v2/networks/solana/tokens/${mint}/pools`,
      url,
    },
  };
}

// GET /networks/solana/tokens/{address}/info
// -> websites, socials, description (used as a weak legitimacy signal).
async function getTokenInfo(mint) {
  const cfg = config();
  const path =
    cfg.mode === "v3"
      ? `/onchain/networks/solana/tokens/${mint}/info`
      : `/networks/solana/tokens/${mint}/info`;
  const url = `${cfg.base}${path}`;
  try {
    const json = await fetchJson(url, headersFor(cfg));
    const a = json.data?.attributes || {};
    return {
      data: {
        websites: a.websites || [],
        twitterHandle: a.twitter_handle || null,
        telegramHandle: a.telegram_handle || null,
        discordUrl: a.discord_url || null,
        description: a.description || null,
      },
      source: {
        label: "CoinGecko Onchain API",
        endpoint:
          cfg.mode === "v3"
            ? `GET /api/v3/onchain/networks/solana/tokens/${mint}/info`
            : `GET /api/v2/networks/solana/tokens/${mint}/info`,
        url,
      },
    };
  } catch (e) {
    // Info is best-effort; a missing info page must not kill the report.
    return {
      data: { websites: [], twitterHandle: null, telegramHandle: null, discordUrl: null, description: null },
      source: {
        label: "CoinGecko Onchain API",
        endpoint: path,
        url,
        note: `info unavailable (${e.message})`,
      },
    };
  }
}

module.exports = { config, getToken, getTokenPools, getTokenInfo };
