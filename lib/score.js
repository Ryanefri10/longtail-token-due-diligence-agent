// Risk scoring for a Solana token. Pure function of verified data —
// every point added names the metric and the source it came from.
// Score 0-100 (higher = riskier). Verdict bands:
//   0-19 LOW, 20-39 MEDIUM, 40-69 HIGH, 70-100 EXTREME.
//
// The score is an opinionated checklist, not financial advice and not a
// guarantee. It is deliberately transparent: the report lists every rule
// that fired and the exact value behind it, so a reader can disagree
// with the weighting and still use the raw numbers.

function scoreToken(input) {
  const { token, pools, info, mint, holders } = input;
  let score = 0;
  const flags = []; // { level: 'critical'|'warning'|'info', text, value }
  const metrics = []; // { name, value, detail, source }

  const topPool = pools && pools.length > 0 ? pools[0] : null;
  const liquidityUsd = topPool?.reserveUsd ?? token.totalReserveUsd ?? null;
  const priceChange24h = topPool?.priceChange?.h24;
  const priceChange1h = topPool?.priceChange?.h1;
  const volume24h = token.volumeUsd24h ?? topPool?.volumeUsd24h ?? null;
  const mcap = token.marketCapUsd ?? null;
  const fdv = token.fdvUsd ?? null;

  const add = (points, level, text, value) => {
    score += points;
    flags.push({ level, text, value: value ?? null });
  };

  // --- 1. Mint authority (on-chain, SPL mint account) ---
  metrics.push({
    name: "Mint authority",
    value: mint.mintAuthority ? mint.mintAuthority : "None (renounced)",
    detail: mint.mintAuthority
      ? "Team can mint new tokens at any time — supply is not capped by the chain."
      : "No one can mint new tokens; supply is fixed on-chain.",
    source: "Solana RPC · getAccountInfo",
  });
  if (mint.mintAuthority) {
    add(35, "critical", "Mint authority is still active — supply can be inflated", mint.mintAuthority);
  }

  // --- 2. Freeze authority (on-chain) ---
  metrics.push({
    name: "Freeze authority",
    value: mint.freezeAuthority ? mint.freezeAuthority : "None (renounced)",
    detail: mint.freezeAuthority
      ? "Token accounts can be frozen by this authority."
      : "No one can freeze holder accounts.",
    source: "Solana RPC · getAccountInfo",
  });
  if (mint.freezeAuthority) {
    add(20, "critical", "Freeze authority is still active — holder accounts can be frozen", mint.freezeAuthority);
  }

  // Context: regulated stablecoins keep these authorities by design.
  // The score still counts them (they are real custodial powers), but a
  // reader should not confuse USDC's issuer controls with a rug vector.
  const STABLECOINS = new Set(["usd-coin", "tether", "dai", "usds", "pyusd", "usde", "frax", "first-digital-usd"]);
  if (
    (token.coingeckoCoinId && STABLECOINS.has(String(token.coingeckoCoinId).toLowerCase())) ||
    ["USDC", "USDT", "DAI", "USDS", "PYUSD", "FDUSD", "USDE"].includes(String(token.symbol || "").toUpperCase())
  ) {
    flags.push({
      level: "info",
      text: "Context: this is a regulated stablecoin — mint/freeze authorities are held by its issuer by design (custodial risk, not a typical rug vector). The score still counts them because the powers are real.",
      value: null,
    });
  }

  // --- 3. Holder concentration (on-chain, if RPC allowed it) ---
  if (holders && holders.top1SharePct != null) {
    const t1 = holders.top1SharePct;
    const t10 = holders.top10SharePct;
    metrics.push({
      name: "Top holder share",
      value: `${t1.toFixed(2)}% of supply`,
      detail: "Largest single token account, from on-chain data.",
      source: "Solana RPC · getTokenLargestAccounts",
    });
    metrics.push({
      name: "Top 10 holders share",
      value: t10 != null ? `${t10.toFixed(2)}% of supply` : "n/a",
      detail: "Combined share of the 10 largest token accounts.",
      source: "Solana RPC · getTokenLargestAccounts",
    });
    if (t1 > 50) add(25, "critical", `One wallet holds ${t1.toFixed(1)}% of supply — single-entity control`, `${t1.toFixed(2)}%`);
    else if (t1 > 30) add(18, "warning", `Top holder controls ${t1.toFixed(1)}% of supply`, `${t1.toFixed(2)}%`);
    else if (t1 > 15) add(10, "warning", `Top holder controls ${t1.toFixed(1)}% of supply`, `${t1.toFixed(2)}%`);
    else if (t1 > 10) add(5, "info", `Top holder controls ${t1.toFixed(1)}% of supply`, `${t1.toFixed(2)}%`);
    if (t10 != null) {
      if (t10 > 80) add(15, "warning", `Top 10 wallets hold ${t10.toFixed(1)}% of supply`, `${t10.toFixed(2)}%`);
      else if (t10 > 60) add(10, "warning", `Top 10 wallets hold ${t10.toFixed(1)}% of supply`, `${t10.toFixed(2)}%`);
      else if (t10 > 40) add(5, "info", `Top 10 wallets hold ${t10.toFixed(1)}% of supply`, `${t10.toFixed(2)}%`);
    }
  } else {
    metrics.push({
      name: "Top holder share",
      value: "Unavailable",
      detail: "Public Solana RPC rate-limited getTokenLargestAccounts; concentration not verified — treat as unknown, not as safe.",
      source: "Solana RPC · getTokenLargestAccounts (rate-limited)",
    });
    flags.push({ level: "info", text: "Holder concentration could not be verified (public RPC rate limit) — do not assume distribution is healthy", value: null });
  }

  // --- 4. Liquidity (CoinGecko top pool reserve) ---
  metrics.push({
    name: "Liquidity (top pool)",
    value: liquidityUsd != null ? `$${Math.round(liquidityUsd).toLocaleString("en-US")}` : "n/a",
    detail: topPool ? `Reserve in USD, ${topPool.name || topPool.dex || "top pool"}.` : "No pool reserve reported.",
    source: "CoinGecko Onchain API · token pools",
  });
  if (liquidityUsd != null) {
    if (liquidityUsd < 5000) add(20, "critical", "Liquidity is very low — a single sell can crash the price", `$${Math.round(liquidityUsd)}`);
    else if (liquidityUsd < 25000) add(15, "warning", "Liquidity is thin", `$${Math.round(liquidityUsd)}`);
    else if (liquidityUsd < 100000) add(8, "warning", "Liquidity is modest", `$${Math.round(liquidityUsd)}`);
    else if (liquidityUsd < 500000) add(3, "info", "Liquidity is moderate", `$${Math.round(liquidityUsd)}`);
  }

  // --- 5. Pool count / market structure ---
  metrics.push({
    name: "DEX pools",
    value: pools ? String(pools.length) : "n/a",
    detail: pools && pools.length > 0 ? pools.slice(0, 5).map((p) => p.name || p.dex).join(", ") : "No pools found on CoinGecko.",
    source: "CoinGecko Onchain API · token pools",
  });
  if (pools && pools.length === 1) add(3, "info", "Only one DEX pool — price depends on a single market", "1 pool");
  if (!pools || pools.length === 0) add(15, "warning", "No DEX pool found on CoinGecko — token may not be tradeable", "0 pools");

  // --- 6. Pool age ---
  if (topPool?.poolCreatedAt) {
    const ageDays = (Date.now() - new Date(topPool.poolCreatedAt).getTime()) / 86400000;
    metrics.push({
      name: "Top pool age",
      value: ageDays < 1 ? `${Math.max(1, Math.round(ageDays * 24))} hours` : `${Math.round(ageDays)} days`,
      detail: `Top pool created ${topPool.poolCreatedAt}.`,
      source: "CoinGecko Onchain API · token pools",
    });
    if (ageDays < 7) add(10, "warning", `Top pool is under a week old (${ageDays < 1 ? "hours" : Math.round(ageDays) + " days"})`, topPool.poolCreatedAt);
    else if (ageDays < 30) add(5, "info", `Top pool is under a month old (${Math.round(ageDays)} days)`, topPool.poolCreatedAt);
  }

  // --- 7. Price action (CoinGecko pool) ---
  if (priceChange24h != null) {
    const pc = Number(priceChange24h);
    metrics.push({
      name: "Price change (24h)",
      value: `${pc >= 0 ? "+" : ""}${pc.toFixed(2)}%`,
      detail: "Top pool, last 24 hours.",
      source: "CoinGecko Onchain API · token pools",
    });
    if (pc <= -50) add(10, "warning", `Price fell ${pc.toFixed(1)}% in 24h`, `${pc.toFixed(2)}%`);
    else if (pc <= -30) add(6, "warning", `Price fell ${pc.toFixed(1)}% in 24h`, `${pc.toFixed(2)}%`);
    else if (pc >= 200) add(5, "info", `Price pumped +${pc.toFixed(0)}% in 24h — parabolic moves revert fast`, `+${pc.toFixed(2)}%`);
  }
  if (priceChange1h != null && Number(priceChange1h) <= -20) {
    add(5, "warning", `Price fell ${Number(priceChange1h).toFixed(1)}% in the last hour`, `${Number(priceChange1h).toFixed(2)}%`);
  }

  // --- 8. Volume vs market cap ---
  if (volume24h != null && mcap) {
    const ratio = volume24h / mcap;
    metrics.push({
      name: "24h volume / market cap",
      value: `${(ratio * 100).toFixed(2)}%`,
      detail: `Volume $${Math.round(volume24h).toLocaleString("en-US")} vs market cap $${Math.round(mcap).toLocaleString("en-US")}.`,
      source: "CoinGecko Onchain API · token",
    });
    if (ratio < 0.005) add(8, "warning", "24h volume is under 0.5% of market cap — very illiquid", `${(ratio * 100).toFixed(2)}%`);
    else if (ratio > 3) add(5, "info", "24h volume is over 300% of market cap — unusually hot, check for wash activity", `${(ratio * 100).toFixed(2)}%`);
  }

  // --- 9. FDV vs market cap (dilution) ---
  if (fdv && mcap && mcap > 0) {
    const r = fdv / mcap;
    metrics.push({
      name: "FDV / market cap",
      value: `${r.toFixed(2)}x`,
      detail: `FDV $${Math.round(fdv).toLocaleString("en-US")} vs market cap $${Math.round(mcap).toLocaleString("en-US")}. A high ratio means most supply is not circulating yet.`,
      source: "CoinGecko Onchain API · token",
    });
    if (r > 3) add(8, "warning", `FDV is ${r.toFixed(1)}x market cap — large uncirculated supply can dilute holders`, `${r.toFixed(2)}x`);
    else if (r > 2) add(4, "info", `FDV is ${r.toFixed(1)}x market cap`, `${r.toFixed(2)}x`);
  }

  // --- 10. Buy/sell imbalance (CoinGecko pool txns, 24h) ---
  if (topPool?.transactions24h) {
    const { buys = 0, sells = 0 } = topPool.transactions24h;
    const total = buys + sells;
    if (total > 0) {
      const sellPct = (sells / total) * 100;
      metrics.push({
        name: "Sell share of 24h trades",
        value: `${sellPct.toFixed(1)}% (${sells} sells / ${buys} buys)`,
        detail: "Top pool transactions, last 24 hours.",
        source: "CoinGecko Onchain API · token pools",
      });
      if (sellPct > 70 && total >= 20) add(5, "warning", `${sellPct.toFixed(0)}% of 24h trades were sells`, `${sellPct.toFixed(1)}%`);
    }
  }

  // --- 11. Public presence (CoinGecko info) ---
  const hasSite = info && info.websites && info.websites.length > 0;
  const hasSocial = info && (info.twitterHandle || info.telegramHandle || info.discordUrl);
  metrics.push({
    name: "Public presence",
    value: hasSite || hasSocial ? "Website/socials listed" : "No website or socials on CoinGecko",
    detail: hasSite ? (info.websites || []).join(", ") : "No website, X, Telegram or Discord listed on the CoinGecko token page.",
    source: "CoinGecko Onchain API · token info",
  });
  if (!hasSite && !hasSocial) add(3, "info", "No website or socials listed on CoinGecko — team is anonymous or unlisted", null);

  score = Math.max(0, Math.min(100, Math.round(score)));
  const verdict =
    score <= 19 ? { band: "LOW", label: "Low risk", color: "#22c55e" } :
    score <= 39 ? { band: "MEDIUM", label: "Medium risk", color: "#eab308" } :
    score <= 69 ? { band: "HIGH", label: "High risk", color: "#f97316" } :
                   { band: "EXTREME", label: "Extreme risk", color: "#ef4444" };

  const criticalCount = flags.filter((f) => f.level === "critical").length;
  const warningCount = flags.filter((f) => f.level === "warning").length;

  return {
    score,
    verdict,
    flags,
    metrics,
    summary: {
      critical: criticalCount,
      warnings: warningCount,
      checksRun: metrics.length,
    },
  };
}

module.exports = { scoreToken };
