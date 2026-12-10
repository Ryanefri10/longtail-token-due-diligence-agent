# Token Due-Diligence Agent

**A grounded Solana token due-diligence agent, built for the [Long Tail: a CoinGecko API Hackathon on Solana](https://superteam.fun/earn/listing/long-tail-ai-agents-with-coingecko-data) (Superteam Earn).**

Paste any Solana token mint address and get a due-diligence report: a 0–100 risk score, red flags (live mint/freeze authority, holder concentration, thin liquidity, young pools, sell pressure, FDV dilution), and a full checklist where **every number names the exact API endpoint or RPC method it came from**. Nothing is invented; if a data point cannot be verified, the report says so instead of guessing.

This is not a trading bot and it does not promise profit. It answers one question, with receipts: *"what is actually true about this token, on-chain and on the market, right now?"*

## Screenshots

| Landing page | BONK report — Low risk (11/100) | USDC report — High risk (65/100) |
|---|---|---|
| ![Landing](screenshots/shot-1-landing.png) | ![BONK report](screenshots/shot-2-bonk-report.png) | ![USDC report](screenshots/shot-3-usdc-report.png) |

BONK scores low because its mint and freeze authorities are renounced on-chain. USDC scores high because Circle holds live mint + freeze authority — which is by design for a regulated stablecoin, and the report says exactly that (see "Context" flag) instead of calling it a rug.

## Quick start

Requires **Node.js 18+**. Zero dependencies — no `npm install` step.

```bash
node server.js
# Token Due-Diligence Agent listening on http://localhost:3000
```

Open http://localhost:3000, paste a Solana mint address (or click BONK / USDC / JUP / WIF / SOL), and press **Analyze token**. A first analysis takes ~15–30s on the free tier (CoinGecko's public API is slow from some networks, and public Solana RPCs rate-limit holder lookups); repeat analyses of the same mint are cached for 5 minutes and return instantly.

Optional configuration — copy `.env.example` to `.env`:

```bash
cp .env.example .env
```

| Variable | Default | What it does |
|---|---|---|
| `COINGECKO_API_KEY` | *(none — public tier)* | CoinGecko Demo/Pro key. Without it the app uses the public CoinGecko Onchain API (GeckoTerminal), which needs no key. With a key it uses the official `api.coingecko.com/api/v3` onchain endpoints and gets a higher rate limit. **Never commit a real key.** |
| `COINGECKO_API_BASE` | `https://api.coingecko.com/api/v3` | Override for Pro keys (`https://pro-api.coingecko.com/api/v3`). |
| `COINGECKO_API_KEY_TYPE` | `demo` | `demo` or `pro` (selects the `x-cg-demo-api-key` / `x-cg-pro-api-key` header). |
| `SOLANA_RPC_URL` | public endpoints | Any Solana mainnet JSON-RPC URL (e.g. Helius / QuickNode). Defaults to `api.mainnet-beta.solana.com`, then `solana-rpc.publicnode.com`, then GenesysGo. |
| `PORT` | `3000` | Port for the demo web UI + API. |

## API

- `GET /` — demo web UI.
- `GET /api/health` — `{ ok, coingeckoMode, solanaRpcs, uptimeSec, cacheEntries }`.
- `GET /api/examples` — well-known Solana mints to try.
- `GET /api/analyze?mint=<base58 mint address>` — the full report as JSON: token market data, on-chain mint account, top holders, pools, `score` (0–100), `verdict`, `flags`, `metrics[]` (each with a `source`), `sources[]`, and `warnings[]`.

Example:

```bash
curl "http://localhost:3000/api/analyze?mint=DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263"
```

## How CoinGecko API is used

CoinGecko is the core market-data source of this product — every market number in the report comes from it, and the UI shows the endpoint next to the number.

| Data | Endpoint (no-key mode) | Endpoint (with key) |
|---|---|---|
| Price, market cap, FDV, 24h volume, total supply, top pools | `GET /api/v2/networks/solana/tokens/{mint}` | `GET /api/v3/onchain/networks/solana/tokens/{mint}` |
| Per-pool price, liquidity (reserve), 24h volume, price changes (5m–24h), 24h buy/sell transactions, pool creation date | `GET /api/v2/networks/solana/tokens/{mint}/pools` | `GET /api/v3/onchain/networks/solana/tokens/{mint}/pools` |
| Website, X / Telegram / Discord, description (public-presence signal) | `GET /api/v2/networks/solana/tokens/{mint}/info` | `GET /api/v3/onchain/networks/solana/tokens/{mint}/info` |

Implementation: `lib/coingecko.js`. Without a key the app uses the **public CoinGecko Onchain API (GeckoTerminal)** — free, no signup, ~30 calls/min, which is enough for one analysis (3 calls) with a 5-minute in-memory cache. With `COINGECKO_API_KEY` set it switches to the official v3 onchain endpoints (Demo key via the `x-cg-demo-api-key` header; Pro via `x-cg-pro-api-key` + `COINGECKO_API_BASE`). Attribution ("Market data by CoinGecko") is shown in the UI footer and in every report's `sources[]`.

## How Solana is used

Solana on-chain data is the trust anchor — market data can be gamed, the mint account cannot. Implementation: `lib/solana.js`. No wallet, no signing, no key; read-only JSON-RPC.

| Data | Method | Why it matters |
|---|---|---|
| Mint authority, freeze authority, supply, decimals | `getAccountInfo` (`jsonParsed`) on the mint | A live mint authority means the team can print more tokens; a live freeze authority means holder accounts can be frozen. These two checks dominate the risk score. |
| Supply cross-check | `getTokenSupply` (via `getAccountInfo` data) | Confirms the supply CoinGecko reports. |
| Holder concentration (top-1 / top-10 share) | `getTokenLargestAccounts` | A single wallet over 50% of supply is a critical flag. Public RPCs rate-limit this method heavily, so it is retried across several public RPCs with backoff — and if it still fails, the report marks holder data **unavailable** instead of inventing a number. |

## How the score works

`lib/score.js` — a transparent checklist, 0–100 (higher = riskier): **0–19 Low, 20–39 Medium, 40–69 High, 70–100 Extreme.**

- Mint authority active: **+35** (critical). Freeze authority active: **+20** (critical).
- Top-1 holder >50% +25 / >30% +18 / >15% +10; top-10 >80% +15 / >60% +10.
- Top-pool liquidity <$5k +20 / <$25k +15 / <$100k +8 / <$500k +3.
- Pool age <7 days +10 / <30 days +5; single pool +3; no pools +15.
- 24h price −50% +10 / −30% +6; +200% pump +5; 1h −20% +5.
- 24h volume/market-cap <0.5% +8 (illiquid) / >300% +5; FDV/market-cap >3x +8 / >2x +4; 24h sells >70% of trades +5; no website/socials +3.
- Regulated stablecoins (USDC, USDT, DAI, …) get an explicit **Context** flag: their mint/freeze authorities are held by the issuer by design — custodial risk, not a rug vector. The points still count because the powers are real.

The score is an opinionated checklist, not financial advice. Every rule that fires is listed with the exact value behind it, so you can disagree with the weighting and still use the raw numbers.

## Project structure

```
token-due-diligence-agent/
├── server.js                 # Zero-dependency HTTP server: static UI + /api/*
├── lib/
│   ├── coingecko.js          # CoinGecko Onchain API (public or keyed v3)
│   ├── solana.js             # Solana JSON-RPC reads (authorities, holders)
│   └── score.js              # Transparent 0-100 risk checklist
├── public/
│   └── index.html            # Demo web UI (single file, no external deps)
├── screenshots/              # Landing page + BONK + USDC reports
├── .env.example              # Optional config (no real keys — never commit one)
├── .gitignore
├── package.json              # No dependencies; Node >= 18
└── README.md
```

## Known limitations

- **Holder data is often unavailable on public RPCs.** `getTokenLargestAccounts` is 429-rate-limited from many networks (including the one this was built on). The app retries across three public RPCs and degrades gracefully; a paid RPC URL (`SOLANA_RPC_URL`) or a CoinGecko API key makes it reliable.
- **First analysis is slow (~15–30s).** The public CoinGecko Onchain API is slow from some networks and the holder lookup retries. Cached repeats are instant.
- **CoinGecko's "top pool" is by reserve**, so for a token like USDC the top pool can be an unrelated pair (e.g. XMR/USDC). All pool figures are labelled with the pool they came from.
- **The score is a checklist, not a verdict on intent.** A well-known team can hold mint authority for legitimate reasons (and a renounced mint does not make a token safe). Read the flags, not just the number.

## Attribution

Market data by [CoinGecko](https://www.coingecko.com/) — CoinGecko Onchain API. On-chain data via public Solana JSON-RPC. Built for the **Long Tail: a CoinGecko API Hackathon on Solana** (Superteam Earn). MIT licensed.
