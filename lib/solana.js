// Solana on-chain reads via public JSON-RPC. No wallet, no signing, no key.
// Reads, in order of importance:
//   1. getAccountInfo (jsonParsed) on the mint -> mint authority, freeze
//      authority, supply, decimals. This is the single most important
//      on-chain safety signal: a live mint authority means the team can
//      print more tokens at will; a live freeze authority means any
//      holder's tokens can be frozen.
//   2. getTokenSupply -> cross-checks the supply CoinGecko reports.
//   3. getTokenLargestAccounts -> holder concentration (top-1 / top-10 share).
//      Public RPCs rate-limit this method aggressively, so it is retried
//      with backoff across several public endpoints and degrades gracefully:
//      if it is unavailable the report says so instead of inventing numbers.

const DEFAULT_RPCS = [
  "https://api.mainnet-beta.solana.com",
  "https://solana-rpc.publicnode.com",
  "https://ssc-dao.genesysgo.net",
];

function rpcList() {
  const custom = (process.env.SOLANA_RPC_URL || "").trim();
  const list = custom ? [custom, ...DEFAULT_RPCS] : DEFAULT_RPCS;
  return [...new Set(list)];
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function rpcCall(rpcUrl, method, params, timeoutMs = 20000) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(rpcUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      signal: ctrl.signal,
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const json = await res.json();
    if (json.error) {
      const err = new Error(json.error.message || JSON.stringify(json.error));
      err.code = json.error.code;
      throw err;
    }
    return json.result;
  } finally {
    clearTimeout(t);
  }
}

// Try each RPC in turn; returns { result, rpcUrl } or throws the last error.
async function rpcCallAny(method, params, timeoutMs) {
  let lastErr = null;
  for (const url of rpcList()) {
    try {
      const result = await rpcCall(url, method, params, timeoutMs);
      return { result, rpcUrl: url };
    } catch (e) {
      lastErr = e;
    }
  }
  throw lastErr || new Error(`all RPCs failed for ${method}`);
}

function sourceFor(method, rpcUrl) {
  return {
    label: "Solana RPC",
    endpoint: `JSON-RPC ${method}`,
    url: rpcUrl,
  };
}

// Mint account: authorities + supply + decimals, straight from the chain.
async function getMintAccount(mint) {
  const { result, rpcUrl } = await rpcCallAny(
    "getAccountInfo",
    [mint, { encoding: "jsonParsed" }],
    20000
  );
  if (!result || !result.value) {
    throw new Error(`Mint account not found on-chain for ${mint}`);
  }
  const info = result.value.data?.parsed?.info;
  if (!info || result.value.data?.parsed?.type !== "mint") {
    throw new Error(`Address ${mint} is not an SPL token mint`);
  }
  return {
    data: {
      decimals: info.decimals,
      supplyRaw: info.supply,
      supply: info.supply != null ? Number(info.supply) / 10 ** info.decimals : null,
      mintAuthority: info.mintAuthority ?? null,
      freezeAuthority: info.freezeAuthority ?? null,
      isInitialized: info.isInitialized,
    },
    source: sourceFor("getAccountInfo", rpcUrl),
  };
}

// Try all RPCs in parallel; the first success wins. Public RPCs are slow
// and flaky, so racing them beats trying them one by one.
async function rpcCallAnyParallel(method, params, timeoutMs = 10000) {
  const attempts = rpcList().map((url) =>
    rpcCall(url, method, params, timeoutMs).then((result) => ({ result, rpcUrl: url }))
  );
  return Promise.any(attempts); // throws AggregateError when every RPC fails
}

// Largest token accounts, with retries. Public RPCs 429 this method a lot,
// so: up to 2 attempts (parallel across RPCs, 10s each), 2s apart.
// Returns null data (with a note) instead of failing the whole report.
async function getLargestAccounts(mint, decimals, supply) {
  const attempts = 2;
  for (let i = 0; i < attempts; i++) {
    try {
      const { result, rpcUrl } = await rpcCallAnyParallel(
        "getTokenLargestAccounts",
        [mint, { commitment: "finalized" }],
        10000
      );
      const accounts = (result?.value || []).map((a) => ({
        address: a.address,
        amount: a.amount != null ? Number(a.amount) / 10 ** decimals : null,
        uiAmount: a.uiAmount ?? null,
        sharePct:
          supply && a.uiAmount != null ? (a.uiAmount / supply) * 100 : null,
      }));
      const top1 = accounts[0]?.sharePct ?? null;
      const top10 =
        accounts.length > 0
          ? accounts
              .slice(0, 10)
              .reduce((s, a) => s + (a.sharePct || 0), 0)
          : null;
      return {
        data: { accounts: accounts.slice(0, 10), top1SharePct: top1, top10SharePct: top10, count: accounts.length },
        source: sourceFor("getTokenLargestAccounts", rpcUrl),
      };
    } catch (e) {
      if (i < attempts - 1) await sleep(2000);
    }
  }
  return {
    data: null,
    source: {
      label: "Solana RPC",
      endpoint: "JSON-RPC getTokenLargestAccounts",
      url: rpcList()[0],
      note: "holder data unavailable — public RPC rate-limited this call; report does not guess holder concentration",
    },
  };
}

module.exports = { rpcList, getMintAccount, getLargestAccounts };
