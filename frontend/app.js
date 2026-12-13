/* Xanpad — real GRC20 memecoin launchpad frontend.
 * Reads live chain state via the Gno RPC abci_query vm/qeval endpoint
 * (no wallet needed). Writes go through the Adena wallet extension.
 * TESTNET ONLY (Onyx, chain-id onyx-1). Play money: testnet GNOT only.
 *
 * v3 tokens are REAL GRC20 coins: each launched token is its own
 * token realm (gno.land/r/.../xanpad_token_<symbol>) plus its own
 * bonding-curve pool realm (gno.land/r/.../xanpad_pool_<symbol>).
 * Tokens are keyed by SYMBOL, not numeric IDs.
 *
 * A launch is TWO steps, and the site says so honestly: (1) the
 * creator files an on-chain launch request (RequestLaunch, 15
 * GNOT), (2) the deployer deploys the token + pool realms off-chain
 * and registers the token. A Gno realm cannot deploy another realm,
 * so there is no one-click on-chain launch to fake.
 *
 * Measured gas budgets (local gnodev e2e, 8 Dec 2026, v3 realms):
 *   RequestLaunch ~5.4M · Buy ~12.7M · Sell ~13.2M · Approve ~5.7M
 *   Transfer ~6.6M · ClaimCreatorFees ~4.2M · ClaimPlatformFees ~2.6M
 * Budgets used here: buy/sell 20,000,000 wanted / 20,000 fee,
 * RequestLaunch 30,000,000 / 30,000, approve/transfer/claims
 * 15,000,000 / 15,000. Chain minimum fee is 1 ugnot per 1000 gas,
 * so fee >= wanted/1000.
 *
 * Curve accounting is in WHOLE tokens; the GRC20 boundary converts
 * whole <-> base units (x1,000,000). QuoteSell / Sell take BASE
 * units; Buy returns whole tokens. Sells must be whole-token
 * amounts (base units divisible by 1e6).
 */

const DEPLOYER = 'g1wxpdsh7kt77eg4pm4wc2jx9lm5q5afnx6y053r';
const BASE_PATH = 'gno.land/r/' + DEPLOYER;
const REGISTRY = BASE_PATH + '/xanpad_registry_v2';

const CHAIN_ID = 'onyx-1';
const DEFAULT_RPC = 'https://rpc.latest.testnets.gno.land:443';
const GAS_TRADE = { wanted: 20000000, fee: 20000 };   // Buy / Sell
const GAS_REQUEST = { wanted: 30000000, fee: 30000 }; // RequestLaunch
const GAS_STD = { wanted: 15000000, fee: 15000 };     // Approve / Transfer / claims / cancel
/* Gas-cost estimates shown in the trade box (item 34) — MEASURED values,
 * not guesses: live Buy measured ~13.8M gas, Sell ~13.2M, Approve ~5.7M
 * (local gnodev e2e 8 Dec 2026 + the live buy). Chain minimum fee is
 * 1 ugnot per 1000 gas, so Buy ≈ 13,800 ugnot ≈ 0.014 GNOT, Sell ≈
 * 0.013 GNOT, Approve ≈ 0.006 GNOT. Shown with "(est.)" — never exact. */
const CREATE_FEE_UGNOT = 15000000; // 15 GNOT
const UNIT = 1000000; // base units per whole token (6 decimals)

const params = new URLSearchParams(location.search);
const RPC = params.get('rpc') || DEFAULT_RPC;

let account = null; // { address, coins, chainId } from Adena
let tokens = [];    // parsed GetToken/ListTokens rows, keyed by symbol
let trades = [];    // parsed RecentTrades rows, newest first
let requests = [];  // parsed ListRequests rows (pending only)
let requestsLoaded = false; // true once a ListRequests read has succeeded (even when empty)
let tokensLoaded = false; // true once a chain read has confirmed the list (even when empty)
let launchStats = null; // { tokens, trades, volume, fees }
let holdings = {}; // symbol -> GRC20 base units (or null when a balance read failed)
let currentDetailSymbol = null;
let currentHeight = null; // latest chain height from abci_info (null until first read)

/* ---------- Group C — token info state ----------
 * Creator/trader profile pages (items 8 + 9): the address currently
 * shown, or null when no profile page is open. Compare (item 26):
 * the set of symbols picked for comparison, max 3. */
let currentViewName = 'launches';
let currentCreator = null;
let currentTrader = null;
let traderBackView = 'activity'; // view to return to from a trader profile
const compareSet = new Set();
const COMPARE_MAX = 3;
const COMPARE_COLORS = ['#73e0a9', '#93c5fd', '#d855d3'];

/* ---------- block-height time (Group A, items 10 + 23) ----------
 * The registry stores only block heights — no clock timestamps anywhere.
 * Gno Onyx blocks average ~5 seconds, so a height difference converts
 * to an APPROXIMATE duration. Every display of it carries "(est.)" and
 * the code never presents it as exact clock time. NEW_BADGE_BLOCKS is
 * ~24h at that rate (24*3600/5 = 17,280 blocks). */
const BLOCK_SECONDS = 5;
const NEW_BADGE_BLOCKS = 17280; // ~24h at ~5s/block — estimate, not exact
function estAgeText(height) {
  if (!Number.isFinite(height)) return '';
  if (currentHeight == null) return 'block ' + fmtInt(height);
  const mins = Math.max(0, Math.round((currentHeight - height) * BLOCK_SECONDS / 60));
  if (mins < 1) return 'just now (est.)';
  if (mins < 60) return '~' + mins + 'm ago (est.)';
  const hours = mins / 60;
  if (hours < 24) return '~' + (Number.isInteger(hours) ? hours : hours.toFixed(1)) + 'h ago (est.)';
  const days = hours / 24;
  return '~' + (Number.isInteger(days) ? days : days.toFixed(1)) + 'd ago (est.)';
}
function isNewToken(tok) {
  if (currentHeight == null || !Number.isFinite(tok.createdHeight)) return false;
  return tok.createdHeight >= currentHeight - NEW_BADGE_BLOCKS;
}

/* ---------- watchlist / favorites (item 2) ----------
 * Starred symbols, persisted in localStorage. No token names are ever
 * hardcoded — the list holds whatever symbols the user starred. */
const WATCHLIST_KEY = 'xanpad-watchlist';
let watchlist = new Set();
let favOnly = false;
try {
  const saved = JSON.parse(localStorage.getItem(WATCHLIST_KEY) || '[]');
  if (Array.isArray(saved)) saved.forEach((s) => { if (typeof s === 'string') watchlist.add(s.toUpperCase()); });
} catch (_) { watchlist = new Set(); }
function saveWatchlist() {
  try { localStorage.setItem(WATCHLIST_KEY, JSON.stringify([...watchlist])); } catch (_) { /* storage unavailable — stars just don't persist */ }
}
function isWatched(symbol) { return watchlist.has(String(symbol).toUpperCase()); }
function toggleWatch(symbol) {
  const sym = String(symbol).toUpperCase();
  if (watchlist.has(sym)) watchlist.delete(sym); else watchlist.add(sym);
  saveWatchlist();
}

/* ---------- recently viewed (item 30, part A) ----------
 * Symbols the user opened via openDetail, most recent first, max 8.
 * localStorage only — nothing leaves the browser. */
const RECENT_KEY = 'xanpad-recently-viewed';
const RECENT_MAX = 8;
let recentlyViewed = [];
try {
  const saved = JSON.parse(localStorage.getItem(RECENT_KEY) || '[]');
  if (Array.isArray(saved)) recentlyViewed = saved.filter((s) => typeof s === 'string').slice(0, RECENT_MAX);
} catch (_) { recentlyViewed = []; }
function recordRecent(symbol) {
  const sym = String(symbol).toUpperCase();
  recentlyViewed = [sym, ...recentlyViewed.filter((s) => s !== sym)].slice(0, RECENT_MAX);
  try { localStorage.setItem(RECENT_KEY, JSON.stringify(recentlyViewed)); } catch (_) { /* ignore */ }
  renderRecent();
}

/* ---------- Group B — trading UX state ----------
 * Slippage (item 15): one shared setting, 1% default, wired into the
 * minOut guard of buyToken/sellToken. Custom input validates 0–50%.
 * Activity filters (items 5 + 31): side + per-token + My trades.
 * Price alerts (item 12): localStorage `xanpad-alerts`.
 * Trade notifications (item 11): localStorage `xanpad-trade-notify`.
 * GNOT balance (item 17): bank balances read, null = unknown/failed. */
let slippagePct = 1; // default 1%
let activitySide = 'all'; // all | buy | sell
let activityToken = 'all';
let myTradesOnly = false;
let gnotBalanceUgnot = null; // null = unknown (no wallet or read failed)
let myDetailBalanceBase = null; // whole-token BalanceOf of the open token, base units
let lastSeenTradeKey = null; // newest-trade key at last refresh; null = baseline not set
let userInteracted = false;
['pointerdown', 'keydown'].forEach((ev) => document.addEventListener(ev, () => { userInteracted = true; }, { once: true }));

const ALERTS_KEY = 'xanpad-alerts';
let alerts = [];
try {
  const saved = JSON.parse(localStorage.getItem(ALERTS_KEY) || '[]');
  if (Array.isArray(saved)) {
    alerts = saved.filter((a) => a && typeof a.symbol === 'string' &&
      Number.isFinite(a.targetMicro) && (a.direction === 'above' || a.direction === 'below'));
  }
} catch (_) { alerts = []; }
function saveAlerts() {
  try { localStorage.setItem(ALERTS_KEY, JSON.stringify(alerts)); } catch (_) { /* storage unavailable */ }
}

const TRADE_NOTIFY_KEY = 'xanpad-trade-notify';
let tradeNotifyOn = false;
try { tradeNotifyOn = localStorage.getItem(TRADE_NOTIFY_KEY) === '1'; } catch (_) { /* ignore */ }

const $ = (id) => document.getElementById(id);

/* Token / pool realm paths for a symbol (lowercased in the path). */
function tokenPath(symbol) { return BASE_PATH + '/xanpad_token_' + symbol.toLowerCase(); }
function poolPath(symbol) { return BASE_PATH + '/xanpad_pool_' + symbol.toLowerCase(); }

/* ---------- formatting ---------- */
function ugnotToGnot(u) {
  return (Number(u) / 1e6).toLocaleString('en-US', { maximumFractionDigits: 6 });
}
/* Amounts under 0.01 GNOT round to "0 GNOT" — show them in ugnot instead
 * so a dust quote never reads as zero. */
function fmtAmount(u) {
  const n = Number(u) || 0;
  return n > 0 && n < 10000 ? fmtInt(n) + ' ugnot' : ugnotToGnot(n) + ' GNOT';
}
function gnotToUgnot(g) { return Math.round(Number(g) * 1e6); }
function fmtInt(n) { return Number(n || 0).toLocaleString('en-US'); }
/* priceMicro is ugnot per whole token, scaled by 1e6. */
function fmtPrice(pm) {
  return (Number(pm) / 1e6).toFixed(4) + ' ugnot';
}

/* ---------- USD estimates (item 47) ----------
 * The GNOT shown everywhere on this site is Onyx TESTNET play money
 * (worth $0). The USD figures are estimates only: they multiply the
 * GNOT amount by the MAINNET GNOT price from CoinGecko (id `gno-land`
 * — NOT `gno`, which is Gnosis, a completely different token ~2000x
 * more expensive; mixing them up would inflate every estimate ~2000x).
 * Price is fetched once at load and every 5 minutes — never every
 * 30s, to stay far under CoinGecko's free rate limit. On ANY fetch
 * failure the price is dropped (null) and every USD figure hides: a
 * stale or wrong dollar number is worse than none. */
const COINGECKO_URL = 'https://api.coingecko.com/api/v3/simple/price?ids=gno-land&vs_currencies=usd';
const USD_REFRESH_MS = 5 * 60 * 1000;
let gnotUsd = null; // USD per 1 mainnet GNOT (CoinGecko gno-land); null = unknown, hide USD
async function refreshGnotUsd() {
  try {
    const res = await fetch(COINGECKO_URL);
    if (!res.ok) throw new Error('CoinGecko HTTP ' + res.status);
    const json = await res.json();
    const p = json && json['gno-land'] && json['gno-land'].usd;
    if (!Number.isFinite(p) || p <= 0) throw new Error('bad CoinGecko price');
    gnotUsd = p;
  } catch (e) {
    console.warn('CoinGecko price unavailable — hiding USD estimates:', e);
    gnotUsd = null;
  }
  renderUsdNote();
  renderAll();
  if (currentDetailSymbol) openDetail(currentDetailSymbol, true);
}
function fmtUsdValue(usd) {
  const v = Number(usd);
  if (!Number.isFinite(v)) return '';
  if (v >= 100) return '$' + v.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  if (v >= 1) return '$' + v.toFixed(2);
  if (v >= 0.01) return '$' + v.toFixed(4);
  // Dust (e.g. one token's price): up to 10 decimals, trailing zeros trimmed.
  return '$' + v.toFixed(10).replace(/0+$/, '').replace(/\.$/, '');
}
/* USD value of an amount in ugnot, or null when the price is unknown. */
function usdForUgnot(ugnot) {
  if (gnotUsd == null) return null;
  return (Number(ugnot) / 1e6) * gnotUsd;
}
/* HTML snippet for an amount in ugnot ('' when the price is unknown).
 * br=true puts it on its own line — use it inside inline contexts
 * (a <br> inside an inline element is safe; a block <span> is not). */
function usdHTML(ugnot, br) {
  const usd = usdForUgnot(ugnot);
  if (usd == null) return '';
  return (br ? '<br>' : '') + `<span class="usd-est">≈ ${fmtUsdValue(usd)}</span>`;
}
/* Plain-text form for string-built lines ('' when unknown). */
function usdText(ugnot) {
  const usd = usdForUgnot(ugnot);
  if (usd == null) return '';
  return ` (≈ ${fmtUsdValue(usd)})`;
}
/* USD value of a token price (priceMicro is ugnot per token, scaled 1e6). */
function usdPriceHTML(priceMicro, br) {
  if (gnotUsd == null) return '';
  return (br ? '<br>' : '') + `<span class="usd-est">≈ ${fmtUsdValue((Number(priceMicro) / 1e6 / 1e6) * gnotUsd)}</span>`;
}
/* The disclaimer line under the hero stats strip — always visible,
 * and it says plainly that testnet GNOT is worth $0. Item 49: the
 * same line also shows on the Analytics page (analyticsUsdNote),
 * kept in sync from this one place. */
function renderUsdNote() {
  const text = gnotUsd == null
    ? 'USD estimates are unavailable right now (the CoinGecko price could not be loaded). Testnet GNOT itself is worth $0.'
    : `USD estimates use the <strong>mainnet</strong> GNOT price from CoinGecko (gno-land): 1 GNOT ≈ ${fmtUsdValue(gnotUsd)}. Testnet GNOT itself is worth $0.`;
  const el = $('usdNote');
  if (el) el.innerHTML = text;
  const ael = $('analyticsUsdNote');
  if (ael) ael.innerHTML = text;
}
/* Whole-token amounts from GRC20 base units (6 decimals). */
function fmtWhole(base) {
  return (Number(base || 0) / UNIT).toLocaleString('en-US', { maximumFractionDigits: 6 });
}
function shortAddr(a) {
  if (!a) return '—';
  return a.length > 16 ? a.slice(0, 8) + '…' + a.slice(-6) : a;
}
function esc(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
function showToast(msg, isError) {
  const el = $('toast');
  el.textContent = msg;
  el.className = 'toast' + (isError ? ' err' : '');
  clearTimeout(showToast._t);
  showToast._t = setTimeout(() => el.classList.add('hidden'), 5000);
}
function setStatus(msg, isError) {
  const el = $('statusLine');
  el.textContent = msg;
  el.className = 'status-line' + (isError ? ' err' : '');
}

/* Human-readable chain errors: the raw qeval dump (InvalidPkgPathError +
 * a 15-line stack trace) means nothing to a visitor. Map known causes to
 * one short line; anything else gets trimmed to its first sentence.
 * The full error is still logged to the console for debugging. */
function friendlyChainError(e) {
  const msg = (e && e.message) || String(e || 'unknown error');
  console.warn('chain read failed:', e);
  if (/InvalidPkgPathError|package not found/i.test(msg)) {
    return 'Xanpad is not live on-chain yet — it is still in the testnet review queue. Launches appear automatically once it is enabled.';
  }
  if (/RPC HTTP \d+|bad RPC response|Failed to fetch|NetworkError|network|timeout/i.test(msg)) {
    return 'Could not reach the chain right now — the testnet RPC is having a moment. Retrying automatically.';
  }
  const first = msg.split(/[.\n]/)[0].trim();
  return (first.length > 140 ? first.slice(0, 137) + '…' : first) + ' — retrying.';
}

/* ---------- chain reads (qeval) ---------- */
async function qeval(expr) {
  const data = encodeURIComponent(btoa(expr));
  const res = await fetch(`${RPC}/abci_query?path=vm/qeval&data=${data}`);
  if (!res.ok) throw new Error('RPC HTTP ' + res.status);
  const json = await res.json();
  const r = json.result && json.result.response;
  if (!r) throw new Error('bad RPC response');
  if (r.ResponseBase && r.ResponseBase.Error) throw new Error('qeval error: ' + (r.ResponseBase.Log || 'unknown'));
  const raw = r.ResponseBase ? r.ResponseBase.Data : r.Data;
  // atob yields a Latin-1 string, so multi-byte UTF-8 chars from the
  // chain (e.g. the em dash in a token description) would come back as
  // mojibake. Decode the bytes as UTF-8 instead.
  const bytes = Uint8Array.from(atob(raw || ''), (c) => c.charCodeAt(0));
  return new TextDecoder('utf-8').decode(bytes);
}
/* Tolerant parsers for qeval output like:
 *   (123 int64)  ("1" string)  (g1abc… address)  (true bool) */
function intsIn(str) {
  return [...str.matchAll(/(-?\d+) int64/g)].map((m) => Number(m[1]));
}
function stringsIn(str) {
  return [...str.matchAll(/"((?:[^"\\]|\\.)*)"/g)].map((m) => m[1]);
}
function addressIn(str) {
  // Live Onyx renders an address as (g1… "uverse.address") — a quoted
  // type string with a uverse. prefix — while local gnodev renders a
  // bare `address`. Match the bech32 address itself, any suffix.
  const m = str.match(/g1[0-9a-z]+/);
  return m ? m[0] : '';
}
/* qeval renders a returned string as ("..." string) with Go escapes.
 * Unwrap it to the raw string (needed for ListTokens/GetToken).
 * Escape order matters: protect literal backslashes first, then
 * decode \n, \" and \t. */
function unwrapQevalString(s) {
  let out = s.trim();
  if (out.startsWith('("') && out.endsWith('" string)')) {
    out = out.slice(2, -9); // drop (" prefix and " string) suffix
  }
  const BS = '\u0000';
  return out
    .replace(/\\\\/g, BS)
    .replace(/\\n/g, '\n')
    .replace(/\\"/g, '"')
    .replace(/\\t/g, '\t')
    .replace(new RegExp(BS, 'g'), '\\');
}

/* ---------- token rows ---------- */
/* GetToken/ListTokens field order (v3 — 17 fields):
 * symbol|name|description|creator|createdHeight|poolGnot|
 * tokenReserve|priceMicro|marketCapUgnot|trades|volumeGnot|traders|
 * creatorFees|priceHistoryCSV|imageURL|tokenPath|poolPath */
function parseToken(line) {
  const f = line.split('|');
  if (f.length < 17) return null;
  const history = f[13] ? f[13].split(',').map(Number).filter((n) => Number.isFinite(n)) : [];
  return {
    symbol: f[0], name: f[1], description: f[2],
    creator: f[3], createdHeight: Number(f[4]),
    poolGnot: Number(f[5]), tokenReserve: Number(f[6]),
    priceMicro: Number(f[7]), marketCapUgnot: Number(f[8]),
    trades: Number(f[9]), volumeGnot: Number(f[10]),
    traders: Number(f[11]), creatorFees: Number(f[12]),
    history,
    imageURL: (f[14] || '').trim(),
    tokenPath: f[15] || tokenPath(f[0]),
    poolPath: f[16] || poolPath(f[0]),
  };
}
/* RecentTrades() — one pipe-delimited line per trade, newest first:
 * trader|symbol|side|gnotAmount|tokenAmount|priceMicro|height
 * gnotAmount is ugnot sent for buys, gross ugnot out (before the 1%
 * fee) for sells; tokenAmount is whole tokens out for buys, whole
 * tokens in for sells. */
function parseTrade(line) {
  const f = line.split('|');
  if (f.length < 7) return null;
  return {
    trader: f[0], symbol: f[1], side: f[2],
    gnotAmount: Number(f[3]), tokenAmount: Number(f[4]),
    priceMicro: Number(f[5]), height: Number(f[6]),
  };
}
/* GetRequest/ListRequests — 7 pipe fields:
 * symbol|name|description|creator|height|status|imageURL */
function parseRequest(line) {
  const f = line.split('|');
  if (f.length < 7) return null;
  return {
    symbol: f[0], name: f[1], description: f[2],
    creator: f[3], height: Number(f[4]), status: f[5],
    imageURL: (f[6] || '').trim(),
  };
}
function findToken(symbol) {
  return tokens.find((x) => x.symbol === String(symbol).toUpperCase());
}
function changePct(tok) {
  if (!tok.history || tok.history.length < 2) return null;
  const first = tok.history[0];
  if (!first) return null;
  return ((tok.history[tok.history.length - 1] - first) / first) * 100;
}
function fmtChange(pct) {
  if (pct == null) return '<span>—</span>';
  const sign = pct >= 0 ? '+' : '';
  const cls = pct >= 0 ? 'up' : 'down';
  return `<span class="${cls}">${sign}${pct.toFixed(1)}%</span>`;
}
/* Bonding-curve progress: market cap toward 100 GNOT. There is NO
 * graduation mechanic on-chain — this is only a progress display, and
 * the label says so plainly. MOON appears at 100 GNOT market cap. */
const MC_TARGET_UGNOT = 100000000; // 100 GNOT
function mcProgressHTML(tok) {
  const pct = Math.min(100, (tok.marketCapUgnot / MC_TARGET_UGNOT) * 100);
  const moon = tok.marketCapUgnot >= MC_TARGET_UGNOT;
  return `<div class="mc-progress">
    <div class="mc-progress-label"><span>MC progress to 100 GNOT</span><span class="mc-progress-pct">${pct.toFixed(1)}%</span>${moon ? '<span class="moon-badge">MOON</span>' : ''}</div>
    <div class="mc-progress-bar"><div class="mc-progress-fill" style="width:${pct.toFixed(1)}%"></div></div>
  </div>`;
}

/* ---------- per-token gradient avatars ----------
 * Deterministic gradient per token (stable hash over the symbol) from
 * a small curated palette — mint / periwinkle / blue tones, tuned
 * for the dark Caramel design. Same token always gets the same gradient. */
const TOKEN_GRADIENTS = [
  { bg: 'linear-gradient(135deg,#73e0a9 0%,#5b68df 100%)', fg: '#1e1e1e' },
  { bg: 'linear-gradient(135deg,#5b68df 0%,#4491f2 100%)', fg: '#ffffff' },
  { bg: 'linear-gradient(135deg,#93c5fd 0%,#73e0a9 100%)', fg: '#1e1e1e' },
  { bg: 'linear-gradient(135deg,#d855d3 0%,#5b68df 100%)', fg: '#ffffff' },
  { bg: 'linear-gradient(135deg,#73e0a9 0%,#4491f2 100%)', fg: '#1e1e1e' },
  { bg: 'linear-gradient(135deg,#5b68df 0%,#d855d3 100%)', fg: '#ffffff' },
];
function tokenGradient(tok) {
  const key = String(tok.symbol);
  let h = 0;
  for (let i = 0; i < key.length; i++) h = (h * 31 + key.charCodeAt(i)) >>> 0;
  // Final avalanche mix: the plain hash clustered short similar keys —
  // all four live tokens landed on one palette entry. The mix spreads
  // them across the palette while staying fully deterministic.
  // NOTE: JS ^ yields a *signed* 32-bit int, so the final step must
  // >>> 0 back to unsigned — otherwise h % 6 can go negative and the
  // palette lookup returns undefined.
  h ^= h >>> 16;
  h = Math.imul(h, 2246822519) >>> 0;
  h = (h ^ (h >>> 13)) >>> 0;
  return TOKEN_GRADIENTS[h % TOKEN_GRADIENTS.length];
}
/* ---------- token tiles (image or gradient) ----------
 * A token with an imageURL shows the image; anything else (no image,
 * or an image that fails to load) falls back to the deterministic
 * gradient letter tile. The gradient + letters sit underneath the
 * <img>, so a broken image degrades gracefully instead of showing a
 * broken-image icon. */
function tileHTML(tok) {
  const grad = tokenGradient(tok);
  const letters = esc(tok.symbol.slice(0, 4));
  const img = tok.imageURL
    ? `<img src="${esc(tok.imageURL)}" alt="" loading="lazy" onerror="this.remove()">`
    : '';
  return `<div class="symbol-tile" style="background:${grad.bg};color:${grad.fg}"><span>${letters}</span>${img}</div>`;
}
function setTile(el, tok) {
  const grad = tokenGradient(tok);
  el.style.background = grad.bg;
  el.style.color = grad.fg;
  const letters = esc(tok.symbol.slice(0, 4));
  const img = tok.imageURL
    ? `<img src="${esc(tok.imageURL)}" alt="" loading="lazy" onerror="this.remove()">`
    : '';
  el.innerHTML = `<span>${letters}</span>${img}`;
}

/* ---------- sparkline / chart ---------- */
function sparklineSVG(history, width, height, stroke) {
  if (!history || history.length === 0) return '';
  const w = width || 260, h = height || 44;
  const min = Math.min(...history), max = Math.max(...history);
  const span = (max - min) || 1;
  const pts = history.map((v, i) => {
    const x = history.length === 1 ? w / 2 : (i / (history.length - 1)) * w;
    const y = h - 4 - ((v - min) / span) * (h - 8);
    return `${x.toFixed(1)},${y.toFixed(1)}`;
  }).join(' ');
  const color = stroke || (history[history.length - 1] >= history[0] ? '#73e0a9' : '#f87171');
  return `<svg viewBox="0 0 ${w} ${h}" preserveAspectRatio="none" aria-hidden="true">` +
    `<polyline points="${pts}" fill="none" stroke="${color}" stroke-width="2" stroke-linejoin="round" stroke-linecap="round"/></svg>`;
}

/* ---------- full chain refresh ---------- */
async function refreshAll() {
  updateNetStatus(); // fire-and-forget: header dot + latest height (item 43)
  setStatus('Loading…');
  try {
    // Current chain height for NEW badges + block-height ages. abci_info
    // is a plain JSON-RPC read on the same RPC (CORS allows *). If it
    // fails, currentHeight stays null and falls back below to the newest
    // known block — ages then read from the newest token/trade instead.
    try {
      const info = await (await fetch(`${RPC}/abci_info`)).json();
      const h = Number(info && info.result && info.result.response && info.result.response.LastBlockHeight);
      if (Number.isFinite(h) && h > 0) currentHeight = h;
    } catch (_) { /* fallback below */ }
    let count = 0;
    try {
      const [n] = intsIn(await qeval(`${REGISTRY}.TokenCount()`));
      count = Number.isFinite(n) ? n : 0;
    } catch (e) {
      // Never clobber the last good list on a failed read: a flaky RPC
      // used to empty the feed and print "No tokens launched yet" while
      // the hero still showed tokens — a false empty state.
      setStatus(friendlyChainError(e), true);
      renderAll();
      return;
    }
    if (count > 0) {
      const raw = unwrapQevalString(await qeval(`${REGISTRY}.ListTokens()`));
      tokens = raw.split('\n').map((l) => parseToken(l.trim())).filter(Boolean);
    } else {
      tokens = [];
    }
    tokensLoaded = true;
    try {
      const [t, tr, vol, fees] = intsIn(await qeval(`${REGISTRY}.Stats()`));
      launchStats = { tokens: t || 0, trades: tr || 0, volume: vol || 0, fees: fees || 0 };
    } catch (_) { launchStats = null; }
    try {
      const rawTrades = unwrapQevalString(await qeval(`${REGISTRY}.RecentTrades()`));
      trades = rawTrades.trim()
        ? rawTrades.split('\n').map((l) => parseTrade(l.trim())).filter(Boolean)
        : [];
    } catch (_) { trades = []; }
    try {
      const rawReqs = unwrapQevalString(await qeval(`${REGISTRY}.ListRequests()`));
      requests = rawReqs.trim()
        ? rawReqs.split('\n').map((l) => parseRequest(l.trim())).filter(Boolean)
        : [];
      requestsLoaded = true;
    } catch (_) {
      // Keep the last good list: a flaky RPC must not flash a false
      // "No pending launches" while a request is actually deploying.
    }
    if (currentHeight == null) {
      // No abci_info read yet: newest known block is the honest floor.
      currentHeight = Math.max(0, ...tokens.map((t) => t.createdHeight), ...trades.map((t) => t.height));
    }
    renderAll();
    checkTradeNotifications();
    checkAlerts();
    refreshGnotBalance(); // fire-and-forget: header balance, Buy max state
    await refreshHoldings();
    updatePlatformFees(); // deployer-only footer line; no-op for others
    setStatus(tokens.length
      ? `${tokens.length} token${tokens.length === 1 ? '' : 's'} loaded from the chain.`
      : 'No tokens launched yet — file the first launch request below.');
    if (currentDetailSymbol) openDetail(currentDetailSymbol, true);
  } catch (e) {
    setStatus(friendlyChainError(e), true);
    renderAll();
  }
}

/* One call that re-renders every section from the current live data —
 * used by refreshAll on every path (fresh load, flaky-RPC fallback,
 * and hard failure) so no section ever goes stale while others update. */
function renderAll() {
  renderHeroStats();
  renderTotd();
  renderRecent();
  renderGrid();
  renderPendingLaunches(); // item 46: public pending-launches section
  renderJustLaunched();
  renderTraders();
  renderHotNow();
  renderCreators();
  renderMilestones();
  renderActivity();
  renderTicker();
  renderTrending();
  renderRequests();
  renderHoldings();
  renderMyLaunches();
  renderEarnings();
  // Group C: keep an open profile/compare view fresh on every refresh.
  if (currentCreator) renderCreatorPage(currentCreator);
  if (currentTrader) renderTraderPage(currentTrader);
  if (currentViewName === 'compare') renderComparePage();
  // Explorer (item 39): refresh the live chain strip / recent blocks /
  // directory when it is open. The lookup result is never re-rendered here.
  if (currentViewName === 'explorer') renderExplorer();
  if (currentViewName === 'analytics') renderAnalytics();
}

/* ---------- hero stats ---------- */
function renderHeroStats() {
  $('statTokens').textContent = launchStats ? fmtInt(launchStats.tokens) : '—';
  $('statTrades').textContent = launchStats ? fmtInt(launchStats.trades) : '—';
  $('statVolume').innerHTML = launchStats ? ugnotToGnot(launchStats.volume) + ' GNOT' + usdHTML(launchStats.volume, true) : '—';
  $('statFees').innerHTML = launchStats ? ugnotToGnot(launchStats.fees) + ' GNOT' + usdHTML(launchStats.fees, true) : '—';
}

/* ---------- My Holdings ----------
 * Real GRC20 balances for the connected wallet, one BalanceOf qeval
 * per token realm (tokenPath comes from GetToken, never the v1
 * helper). Value = whole-token balance x live curve price. Never
 * fake numbers: no wallet -> quiet empty state; a failed balance
 * read -> null, and the row is skipped with an honest note. */
async function refreshHoldings() {
  if (!account || !tokens.length) { holdings = {}; renderHoldings(); return; }
  const next = {};
  await Promise.all(tokens.map(async (tok) => {
    try {
      const [b] = intsIn(await qeval(`${tok.tokenPath}.BalanceOf("${account.address}")`));
      next[tok.symbol] = Number.isFinite(b) ? b : null;
    } catch (_) { next[tok.symbol] = null; }
  }));
  holdings = next;
  renderHoldings();
}
function renderHoldings() {
  updateHoldingsCsvBtn(); // item 30B: disabled state follows wallet + rows
  const noteEl = $('holdingsNote');
  const totalEl = $('holdingsTotal');
  const listEl = $('holdingsList');
  if (!account) {
    noteEl.textContent = 'Connect your wallet to see your holdings.';
    totalEl.classList.add('hidden');
    listEl.innerHTML = '';
    return;
  }
  if (!tokensLoaded) {
    noteEl.textContent = 'Loading your holdings…';
    totalEl.classList.add('hidden');
    listEl.innerHTML = '';
    return;
  }
  const rows = tokens
    .map((tok) => ({ tok, base: holdings[tok.symbol] }))
    .filter((r) => r.base != null && r.base > 0);
  const someFailed = tokens.some((tok) => holdings[tok.symbol] == null);
  if (!rows.length) {
    noteEl.textContent = someFailed
      ? 'Couldn’t read some balances from the chain — retrying automatically.'
      : 'No Xanpad tokens in this wallet yet. Buy one from a launch below.';
    totalEl.classList.add('hidden');
    listEl.innerHTML = '';
    return;
  }
  noteEl.textContent = '';
  let totalUgnot = 0;
  listEl.innerHTML = '';
  rows.forEach(({ tok, base }) => {
    // Value in ugnot: whole-token balance x ugnot per token (priceMicro / 1e6).
    const valueUgnot = (base / UNIT) * (tok.priceMicro / 1e6);
    totalUgnot += valueUgnot;
    const row = document.createElement('div');
    row.className = 'holding-row';
    row.setAttribute('role', 'button');
    row.tabIndex = 0;
    row.setAttribute('aria-label', tok.name);
    row.innerHTML = `${tileHTML(tok)}
      <div><div class="holding-name">${esc(tok.name)}</div><div class="holding-sym">${esc(tok.symbol)}</div></div>
      <div class="holding-balance"><strong>${fmtWhole(base)} ${esc(tok.symbol)}</strong><span>≈ ${fmtAmount(Math.round(valueUgnot))}</span>${usdHTML(Math.round(valueUgnot), true)}</div>`;
    row.addEventListener('click', () => openDetail(tok.symbol));
    row.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); openDetail(tok.symbol); } });
    listEl.appendChild(row);
  });
  totalEl.innerHTML = `Total portfolio value: <strong>${fmtAmount(Math.round(totalUgnot))}</strong>`;
  totalEl.classList.remove('hidden');
}

/* ---------- launches grid ---------- */
function filteredTokens() {
  const q = ($('searchInput').value || '').trim().toLowerCase();
  const sort = $('sortSelect').value;
  let list = tokens.filter((t) => !q || t.name.toLowerCase().includes(q) || t.symbol.toLowerCase().includes(q));
  if (favOnly) list = list.filter((t) => isWatched(t.symbol));
  if (sort === 'mcap') list = [...list].sort((a, b) => b.marketCapUgnot - a.marketCapUgnot);
  else if (sort === 'price') list = [...list].sort((a, b) => b.priceMicro - a.priceMicro);
  else if (sort === 'trades') list = [...list].sort((a, b) => b.trades - a.trades);
  else if (sort === 'traders') list = [...list].sort((a, b) => b.traders - a.traders);
  else if (sort === 'gainers') {
    // Top gainers by % change from priceHistoryCSV; tokens with fewer
    // than 2 price points (changePct null) sort last.
    const pctOf = (t) => { const p = changePct(t); return p == null ? -Infinity : p; };
    list = [...list].sort((a, b) => pctOf(b) - pctOf(a));
  }
  return list; // 'newest' is the ListTokens order already
}

function renderGrid() {
  const grid = $('tokenGrid');
  const list = filteredTokens();
  $('gridCount').textContent = !tokensLoaded
    ? 'Couldn’t load launches.'
    : tokens.length
      ? favOnly
        ? `Showing ${list.length} favorite${list.length === 1 ? '' : 's'}`
        : `Showing ${list.length} of ${tokens.length} token${tokens.length === 1 ? '' : 's'}`
      : 'No tokens launched yet.';
  if (!tokensLoaded) {
    grid.innerHTML = '<p class="empty-state">Couldn’t load launches from the chain — the testnet RPC is having a moment. Your tokens are safe; <button type="button" class="link-btn" onclick="refreshAll()">tap to try again</button>.</p>';
    return;
  }
  if (!tokens.length) {
    grid.innerHTML = '<p class="empty-state">No tokens launched yet. File the first launch request — it takes one click and 15 GNOT, and your token and pool deploy automatically within minutes.</p>';
    return;
  }
  if (favOnly && watchlist.size === 0) {
    grid.innerHTML = '<p class="empty-state">No favorites yet — tap the star on a token.</p>';
    return;
  }
  if (!list.length) {
    grid.innerHTML = favOnly
      ? '<p class="empty-state">No favorites match that search. Try a different name or symbol, or turn Favorites off.</p>'
      : '<p class="empty-state">No launches match that search. Try a different name or symbol.</p>';
    return;
  }
  grid.innerHTML = '';
  list.forEach((tok) => {
    const card = document.createElement('article');
    card.className = 'token-card';
    card.tabIndex = 0;
    card.setAttribute('role', 'button');
    card.setAttribute('aria-label', tok.name);
    card.innerHTML = tokenCardHTML(tok, null);
    wireCardButtons(card, tok);
    card.addEventListener('click', () => openDetail(tok.symbol));
    card.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); openDetail(tok.symbol); } });
    grid.appendChild(card);
  });
}

/* ---------- Group C — creator counts (item 37) ----------
 * Computed from the live ListTokens data at render time — NEVER
 * hardcoded: any creator with 3+ launched tokens is prolific. */
function creatorTokenCount(address) {
  return tokens.filter((t) => t.creator === address).length;
}
function isProlificCreator(address) {
  return creatorTokenCount(address) >= 3;
}

/* ---------- Caramel token card ----------
 * Image on top (token image, gradient letter tile underneath as the
 * fallback), rank pill top-right on Top 4 cards, title, "Owned By"
 * row with a round avatar, "Current Bid" (the live curve price),
 * market-cap / trades / change meta, sparkline, description, and two
 * small actions: Buy Coin (opens the modal on the buy box) and View
 * History (opens the modal on the price-history chart).
 * Group C: the template safety line (item 7) describes the SHARED
 * GRC20 template every token uses — never a per-token audit; the
 * Traders count (item 33) is the registry's `traders` field — unique
 * addresses that traded the token (the realm comment is explicit:
 * holders need an indexer, so it is labelled Traders, not Holders);
 * the creator address opens the creator page (item 8); prolific
 * creators (item 37) get a badge; the Compare checkbox (item 26). */
function tokenCardHTML(tok, rank) {
  const pct = changePct(tok);
  const creatorInitial = (tok.creator || '?').replace(/^g1/, '').charAt(0).toUpperCase() || '?';
  const watched = isWatched(tok.symbol);
  return `
    <div class="card-image">
      ${tileHTML(tok)}
      ${rank ? `<span class="card-rank">#${rank}</span>` : ''}
      ${isNewToken(tok) ? '<span class="card-new">NEW</span>' : ''}
      <button type="button" class="card-star${watched ? ' watched' : ''}" data-watch="${esc(tok.symbol)}" aria-pressed="${watched}" aria-label="${watched ? 'Remove ' + esc(tok.symbol) + ' from favorites' : 'Add ' + esc(tok.symbol) + ' to favorites'}">★</button>
    </div>
    <div class="card-title">${esc(tok.name)}</div>
    <div class="card-owned"><span class="mini-avatar">${esc(creatorInitial)}</span>Owned By <button type="button" class="link-btn addr-btn card-creator-btn" data-creator="${esc(tok.creator)}"><code>${shortAddr(tok.creator)}</code></button>${isProlificCreator(tok.creator) ? '<span class="prolific-badge">PROLIFIC CREATOR</span>' : ''}</div>
    <div class="card-bid">Current Bid<strong>${fmtPrice(tok.priceMicro)}</strong>${usdPriceHTML(tok.priceMicro)}</div>
    <div class="card-meta"><span>MC <strong>${ugnotToGnot(tok.marketCapUgnot)} GNOT</strong>${usdHTML(tok.marketCapUgnot, true)}</span><span>Trades <strong>${fmtInt(tok.trades)}</strong></span><span>Traders <strong>${fmtInt(tok.traders)}</strong></span><span>${fmtChange(pct)}</span></div>
    ${mcProgressHTML(tok)}
    <div class="card-safety">Fixed supply • No mint • No owner controls</div>
    <div class="card-spark">${sparklineSVG(tok.history, 260, 36)}</div>
    <p class="card-desc">${esc(tok.description || 'No description.')}</p>
    <div class="card-actions">
      <button type="button" class="card-buy" data-buy="${esc(tok.symbol)}">◈ Buy Coin</button>
      <button type="button" class="card-history" data-history="${esc(tok.symbol)}">◷ View History</button>
      <button type="button" class="card-share" data-share="${esc(tok.symbol)}">↗ Share card</button>
    </div>
    <label class="card-compare"><input type="checkbox" data-compare="${esc(tok.symbol)}"${compareSet.has(tok.symbol) ? ' checked' : ''}> Compare</label>`;
}
function wireCardButtons(card, tok) {
  card.querySelectorAll('[data-watch]').forEach((b) => b.addEventListener('click', (e) => {
    e.stopPropagation(); // starring must not open the token modal
    toggleWatch(tok.symbol);
    // Update every star for this token in place (grid + Top 4 both
    // render the same card), then re-filter if Favorites is on.
    document.querySelectorAll(`[data-watch="${CSS.escape(tok.symbol)}"]`).forEach((x) => {
      const on = isWatched(tok.symbol);
      x.classList.toggle('watched', on);
      x.setAttribute('aria-pressed', String(on));
      x.setAttribute('aria-label', (on ? 'Remove ' : 'Add ') + tok.symbol + (on ? ' from favorites' : ' to favorites'));
    });
    if (favOnly) renderGrid();
  }));
  card.querySelectorAll('[data-creator]').forEach((b) => b.addEventListener('click', (e) => {
    e.stopPropagation(); // the creator link must not open the token modal
    openCreator(tok.creator);
  }));
  card.querySelectorAll('[data-compare]').forEach((cb) => {
    // Clicking the checkbox (or its label) must not open the modal.
    cb.addEventListener('click', (e) => e.stopPropagation());
    cb.closest('label').addEventListener('click', (e) => e.stopPropagation());
    cb.addEventListener('change', () => toggleCompare(tok.symbol, cb.checked));
  });
  card.querySelectorAll('[data-buy]').forEach((b) => b.addEventListener('click', (e) => {
    e.stopPropagation();
    openDetail(tok.symbol);
    setTimeout(() => { const f = $('buyAmount'); if (f) f.focus(); }, 50);
  }));
  card.querySelectorAll('[data-history]').forEach((b) => b.addEventListener('click', (e) => {
    e.stopPropagation();
    openDetail(tok.symbol);
    setTimeout(() => { const c = document.querySelector('.detail-chart'); if (c) c.scrollIntoView({ behavior: 'smooth', block: 'center' }); }, 50);
  }));
  card.querySelectorAll('[data-share]').forEach((b) => b.addEventListener('click', (e) => {
    e.stopPropagation(); // sharing must not open the token modal
    shareTokenCard(tok);
  }));
}

/* Top tokens by volume, from the same live ListTokens data. The realm has
 * no time window, so volumes are totals since launch — labelled as such. */
function topByVolume(n) {
  return [...tokens].sort((a, b) => b.volumeGnot - a.volumeGnot).slice(0, n);
}
/* ---------- header activity pills (real RecentTrades data) ----------
 * The Caramel header has two thin long pills: pink = latest sells,
 * blue = latest token creations. Each scrolls marquee-style and shows
 * only real on-chain events — never fake entries. When there is
 * nothing to show yet, the pill says so and stays static. */
function renderTicker() {
  const sells = trades.filter((t) => t.side === 'sell').slice(0, 8);
  const sellTrack = $('pillSellsTrack');
  const sellItems = sells.map((t) =>
    `${esc(shortAddr(t.trader))} sold ${ugnotToGnot(t.gnotAmount)} GNOT of ${esc(t.symbol)}`);
  setPillTrack(sellTrack, sellItems, 'No sells yet');
  const sellInitial = sells.length
    ? (sells[0].trader || '?').replace(/^g1/, '').charAt(0).toUpperCase() : '·';
  $('pillSellAvatarL').textContent = sellInitial;
  $('pillSellAvatarR').textContent = sellInitial;

  const created = [...tokens].sort((a, b) => b.createdHeight - a.createdHeight).slice(0, 8);
  const createTrack = $('pillCreatesTrack');
  const createItems = created.map((t) =>
    `${esc(shortAddr(t.creator))} created ${esc(t.symbol)}`);
  setPillTrack(createTrack, createItems, 'No tokens launched yet');
  const createInitial = created.length
    ? (created[0].symbol || '?').charAt(0).toUpperCase() : '·';
  $('pillCreateAvatarL').textContent = createInitial;
  $('pillCreateAvatarR').textContent = createInitial;
}
/* Fill a pill track: items duplicated once for the seamless -50%
 * marquee loop; static (no animation) when there are fewer than 3
 * items or nothing real to show. */
function setPillTrack(track, items, emptyText) {
  if (!items.length) {
    track.innerHTML = `<span>${emptyText}</span>`;
    track.classList.add('static');
    return;
  }
  const one = items.map((s) => `<span>${s}</span>`).join('');
  track.innerHTML = one + one;
  track.classList.toggle('static', items.length < 3);
}
function renderTrending() {
  const section = $('trendingSection');
  const grid = $('trendingGrid');
  if (!tokensLoaded || !tokens.length) { section.classList.add('hidden'); grid.innerHTML = ''; return; }
  section.classList.remove('hidden');
  grid.innerHTML = '';
  topByVolume(4).forEach((tok, i) => {
    const card = document.createElement('article');
    card.className = 'token-card';
    card.tabIndex = 0;
    card.setAttribute('role', 'button');
    card.setAttribute('aria-label', tok.name);
    card.innerHTML = tokenCardHTML(tok, i + 1);
    wireCardButtons(card, tok);
    card.addEventListener('click', () => openDetail(tok.symbol));
    card.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); openDetail(tok.symbol); } });
    grid.appendChild(card);
  });
}

/* ---------- Token of the Day (item 3) ----------
 * The biggest gainer (largest changePct, needs >=2 price points)
 * featured in the hero. The label is honest: price history has NO
 * timestamps, so this is the biggest gainer SINCE LAUNCH — never
 * "today's" by clock time. No qualifying token -> panel stays hidden. */
function topGainer() {
  let best = null, bestPct = null;
  tokens.forEach((tok) => {
    const p = changePct(tok);
    if (p != null && (bestPct == null || p > bestPct)) { best = tok; bestPct = p; }
  });
  return best ? { tok: best, pct: bestPct } : null;
}
function renderTotd() {
  const panel = $('totdPanel');
  const top = tokensLoaded ? topGainer() : null;
  if (!top) { panel.classList.add('hidden'); return; }
  panel.classList.remove('hidden');
  $('totdTile').innerHTML = tileHTML(top.tok);
  $('totdName').textContent = `${top.tok.name} (${top.tok.symbol})`;
  $('totdMeta').innerHTML =
    `${fmtPrice(top.tok.priceMicro)} ${usdPriceHTML(top.tok.priceMicro)} · ${fmtChange(top.pct)} · MC ${ugnotToGnot(top.tok.marketCapUgnot)} GNOT ${usdHTML(top.tok.marketCapUgnot)}`;
  $('totdBtn').onclick = () => openDetail(top.tok.symbol);
}

/* ---------- Recently viewed (item 30, part A) ----------
 * Chips for tokens opened via openDetail, most recent first. Hidden
 * when empty; symbols that no longer exist on-chain are skipped. */
function renderRecent() {
  const section = $('recentSection');
  const row = $('recentRow');
  const items = recentlyViewed.map((s) => findToken(s)).filter(Boolean);
  if (!items.length) { section.classList.add('hidden'); row.innerHTML = ''; return; }
  section.classList.remove('hidden');
  row.innerHTML = '';
  items.forEach((tok) => {
    const chip = document.createElement('button');
    chip.type = 'button';
    chip.className = 'recent-chip';
    chip.setAttribute('aria-label', tok.name);
    chip.innerHTML = `${tileHTML(tok)}<span class="recent-sym">${esc(tok.symbol)}</span><span class="recent-name">${esc(tok.name)}</span>`;
    chip.addEventListener('click', () => openDetail(tok.symbol));
    row.appendChild(chip);
  });
}

/* ---------- Just launched feed (item 23) ----------
 * Every token, newest first by createdHeight, with an estimated age.
 * Distinct from the grid (which is searchable/sortable) and from the
 * NEW badge (item 10, a per-card marker). */
function renderJustLaunched() {
  const listEl = $('justLaunchedList');
  if (!tokensLoaded) {
    listEl.innerHTML = '<p class="empty-state">Couldn’t load launches from the chain yet.</p>';
    return;
  }
  if (!tokens.length) {
    listEl.innerHTML = '<p class="empty-state">No tokens launched yet — the first launch will appear here.</p>';
    return;
  }
  const sorted = [...tokens].sort((a, b) => b.createdHeight - a.createdHeight);
  listEl.innerHTML = '';
  sorted.forEach((tok) => {
    const row = document.createElement('button');
    row.type = 'button';
    row.className = 'feed-row';
    row.setAttribute('aria-label', tok.name);
    row.innerHTML = `${tileHTML(tok)}
      <span class="feed-row-main"><span class="feed-row-name">${esc(tok.name)} <span class="feed-row-sym">${esc(tok.symbol)}</span></span>
      <span class="feed-row-sub">Launched ${estAgeText(tok.createdHeight)} · block ${fmtInt(tok.createdHeight)}</span></span>
      <span class="feed-row-stats"><strong>${ugnotToGnot(tok.marketCapUgnot)} GNOT</strong><span>MC · ${fmtPrice(tok.priceMicro)} ${usdHTML(tok.marketCapUgnot)}</span></span>`;
    row.addEventListener('click', () => openDetail(tok.symbol));
    listEl.appendChild(row);
  });
}

/* ---------- Top Traders leaderboard (item 4) ----------
 * Ranked by total GNOT volume (sum of gnotAmount) across RecentTrades
 * (last 100 trades), with trade count and best token (highest-volume
 * symbol for that trader). Top 5. Rows show address + stats only —
 * trader profile pages are a later item; no dead links. */
function renderTraders() {
  const listEl = $('tradersList');
  if (!tokensLoaded) {
    listEl.innerHTML = '<p class="empty-state">Couldn’t load trades from the chain yet.</p>';
    return;
  }
  if (!trades.length) {
    listEl.innerHTML = '<p class="empty-state">No trades yet — the leaderboard fills in once trading starts.</p>';
    return;
  }
  const byTrader = new Map();
  trades.forEach((tr) => {
    const cur = byTrader.get(tr.trader) || { trader: tr.trader, volume: 0, count: 0, bySymbol: new Map() };
    cur.volume += tr.gnotAmount || 0;
    cur.count += 1;
    cur.bySymbol.set(tr.symbol, (cur.bySymbol.get(tr.symbol) || 0) + (tr.gnotAmount || 0));
    byTrader.set(tr.trader, cur);
  });
  const ranked = [...byTrader.values()].sort((a, b) => b.volume - a.volume).slice(0, 5);
  listEl.innerHTML = '';
  ranked.forEach((entry, i) => {
    let bestSym = '', bestVol = -1;
    entry.bySymbol.forEach((v, s) => { if (v > bestVol) { bestVol = v; bestSym = s; } });
    const row = document.createElement('div');
    row.className = 'leader-row';
    row.setAttribute('role', 'button');
    row.tabIndex = 0;
    row.setAttribute('aria-label', 'Trader ' + entry.trader);
    row.innerHTML = `<span class="leader-rank">#${i + 1}</span>
      <span class="leader-main"><span class="leader-addr"><code>${shortAddr(entry.trader)}</code></span>
      <span class="leader-sub">${fmtInt(entry.count)} trade${entry.count === 1 ? '' : 's'} · best: ${esc(bestSym)}</span></span>
      <span class="leader-stat"><strong>${ugnotToGnot(entry.volume)} GNOT</strong><span>volume</span>${usdHTML(entry.volume, true)}</span>`;
    row.addEventListener('click', () => openTrader(entry.trader));
    row.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); openTrader(entry.trader); } });
    listEl.appendChild(row);
  });
}

/* ---------- Top Creators leaderboard (item 19) ----------
 * Ranked by total volume of the tokens they created (sum of
 * volumeGnot across their tokens from ListTokens), with token count.
 * Top 5. Rows show address + stats only — creator pages are a later
 * item; no dead links. */
function renderCreators() {
  const listEl = $('creatorsList');
  if (!tokensLoaded) {
    listEl.innerHTML = '<p class="empty-state">Couldn’t load tokens from the chain yet.</p>';
    return;
  }
  if (!tokens.length) {
    listEl.innerHTML = '<p class="empty-state">No tokens launched yet — the leaderboard fills in once creators launch.</p>';
    return;
  }
  const byCreator = new Map();
  tokens.forEach((tok) => {
    const cur = byCreator.get(tok.creator) || { creator: tok.creator, volume: 0, symbols: [] };
    cur.volume += tok.volumeGnot || 0;
    cur.symbols.push(tok.symbol);
    byCreator.set(tok.creator, cur);
  });
  const ranked = [...byCreator.values()].sort((a, b) => b.volume - a.volume).slice(0, 5);
  listEl.innerHTML = '';
  ranked.forEach((entry, i) => {
    const row = document.createElement('div');
    row.className = 'leader-row';
    row.setAttribute('role', 'button');
    row.tabIndex = 0;
    row.setAttribute('aria-label', 'Creator ' + entry.creator);
    row.innerHTML = `<span class="leader-rank">#${i + 1}</span>
      <span class="leader-main"><span class="leader-addr"><code>${shortAddr(entry.creator)}</code></span>
      <span class="leader-sub">${entry.symbols.length} token${entry.symbols.length === 1 ? '' : 's'}: ${esc(entry.symbols.join(', '))}</span></span>
      <span class="leader-stat"><strong>${ugnotToGnot(entry.volume)} GNOT</strong><span>total volume</span>${usdHTML(entry.volume, true)}</span>`;
    row.addEventListener('click', () => openCreator(entry.creator));
    row.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); openCreator(entry.creator); } });
    listEl.appendChild(row);
  });
}

/* ---------- Milestones feed (item 18) ----------
 * Auto-generated events, computed ONLY from live chain data. Every
 * event carries its block height — never an invented date/time:
 *   "Token #N launched" (tokens ordered by createdHeight),
 *   "First trade in SYMBOL" (earliest trade per symbol),
 *   "SYMBOL crossed 50 GNOT MC" (marketCapUgnot >= 50,000,000 ugnot).
 * The MC-crossing block is NOT recorded on-chain, so that milestone
 * sorts by the token's launch block and says so in its text. */
const MC_MILESTONE_UGNOT = 50000000; // 50 GNOT
function renderMilestones() {
  const listEl = $('milestonesList');
  if (!tokensLoaded) {
    listEl.innerHTML = '<p class="empty-state">Couldn’t load chain data yet.</p>';
    return;
  }
  const events = [];
  const byHeight = [...tokens].sort((a, b) => a.createdHeight - b.createdHeight);
  byHeight.forEach((tok, i) => {
    events.push({
      height: tok.createdHeight,
      text: `Token #${i + 1} launched — ${tok.name} (${tok.symbol})`,
    });
  });
  const firstBySymbol = new Map();
  trades.forEach((tr) => {
    const cur = firstBySymbol.get(tr.symbol);
    if (!cur || tr.height < cur.height) firstBySymbol.set(tr.symbol, tr);
  });
  firstBySymbol.forEach((tr) => {
    events.push({
      height: tr.height,
      text: `First trade in ${tr.symbol} — ${tr.side === 'buy' ? 'bought' : 'sold'} ${ugnotToGnot(tr.gnotAmount)} GNOT`,
    });
  });
  tokens.forEach((tok) => {
    if (tok.marketCapUgnot >= MC_MILESTONE_UGNOT) {
      events.push({
        height: tok.createdHeight, // crossing block is not recorded on-chain; sorts by launch block
        text: `${tok.symbol} crossed 50 GNOT market cap (now ${ugnotToGnot(tok.marketCapUgnot)} GNOT)`,
      });
    }
  });
  if (!events.length) {
    listEl.innerHTML = '<p class="empty-state">No milestones yet.</p>';
    return;
  }
  events.sort((a, b) => b.height - a.height);
  listEl.innerHTML = '';
  events.forEach((ev) => {
    const row = document.createElement('div');
    row.className = 'milestone-row';
    row.innerHTML = `<span class="milestone-dot"></span><span class="milestone-text">${esc(ev.text)}</span><span class="milestone-block">block ${fmtInt(ev.height)}</span>`;
    listEl.appendChild(row);
  });
}

/* ---------- Whale watch (item 29) ----------
 * The single biggest trade (max gnotAmount in RecentTrades) at the top
 * of the Activity view. Distinct from Top Traders (cumulative volume). */
function renderWhaleWatch() {
  const el = $('whaleWatch');
  if (!tokensLoaded) {
    el.innerHTML = '<p class="whale-text">Loading the largest trade…</p>';
    return;
  }
  if (!trades.length) {
    el.innerHTML = '<p class="whale-text">No trades yet — the largest trade will appear here once trading starts.</p>';
    return;
  }
  let biggest = trades[0];
  trades.forEach((tr) => { if (tr.gnotAmount > biggest.gnotAmount) biggest = tr; });
  el.innerHTML = `<p class="whale-label">Largest trade</p>
    <p class="whale-text"><button type="button" class="link-btn addr-btn whale-trader"><code>${shortAddr(biggest.trader)}</code></button> ${biggest.side === 'buy' ? 'bought' : 'sold'} <strong>${ugnotToGnot(biggest.gnotAmount)} GNOT</strong> of ${esc(biggest.symbol)} at block ${fmtInt(biggest.height)}</p>`;
  el.querySelector('.whale-trader').addEventListener('click', () => openTrader(biggest.trader));
}

/* ---------- Pending Launches (item 46) ----------
 * Public, for every visitor — not filtered by wallet like My Launches.
 * Shows every ListRequests row with status "pending": the request is
 * on-chain, the token and pool are not deployed yet. Deliberately NO
 * price, market cap, or Buy/Sell here — the pool does not exist until
 * deployment, so any number would be invented. Cards are not
 * clickable: there is no token page to open yet. On every 30s
 * refreshAll, a fulfilled request leaves ListRequests and its token
 * appears in the Live Launches grid instead — the card moves on its
 * own, no manual refresh needed. */
function renderPendingLaunches() {
  const grid = $('pendingGrid');
  const countEl = $('pendingCount');
  if (!requestsLoaded) {
    countEl.textContent = '';
    grid.innerHTML = '<p class="empty-state">Couldn’t load pending launches from the chain yet — retrying automatically.</p>';
    return;
  }
  const pending = requests.filter((r) => r.status === 'pending');
  countEl.textContent = pending.length
    ? `${pending.length} pending · deploying automatically`
    : '';
  if (!pending.length) {
    grid.innerHTML = '<p class="empty-state">No pending launches — every launch request so far has been deployed. File a request above and it will show up here while it deploys.</p>';
    return;
  }
  grid.innerHTML = '';
  pending.forEach((req) => {
    const card = document.createElement('article');
    card.className = 'pending-card';
    card.setAttribute('aria-label', req.name + ' — pending launch');
    card.innerHTML = `
      <div class="pending-card-top">
        ${tileHTML(req)}
        <div class="pending-card-head">
          <div class="pending-card-name">${esc(req.name)} <span class="request-sym">${esc(req.symbol)}</span></div>
          <span class="pending-badge">PENDING</span>
        </div>
      </div>
      <p class="card-desc">${esc(req.description || 'No description.')}</p>
      <p class="request-meta">Filed by ${shortAddr(req.creator)} · block ${fmtInt(req.height)} · ${estAgeText(req.height)}</p>
      <p class="pending-status">Deploying — waiting for chain approval</p>`;
    grid.appendChild(card);
  });
}

/* ---------- pending launch requests ---------- */
function renderRequests() {
  const section = $('requestsSection');
  const listEl = $('requestsList');
  if (!tokensLoaded || !requests.length) {
    section.classList.add('hidden');
    listEl.innerHTML = '';
    $('requestsCount').textContent = '';
    return;
  }
  section.classList.remove('hidden');
  $('requestsCount').textContent = `${requests.length} pending · deploying automatically`;
  listEl.innerHTML = '';
  requests.forEach((req) => {
    const card = document.createElement('div');
    card.className = 'request-card';
    const mine = account && req.creator === account.address;
    card.innerHTML = `
      <div class="request-main">
        <div class="request-name">${esc(req.name)} <span class="request-sym">${esc(req.symbol)}</span></div>
        <p class="request-desc">${esc(req.description || 'No description.')}</p>
        <p class="request-meta">Filed by ${shortAddr(req.creator)} · block ${fmtInt(req.height)} · status ${esc(req.status)}</p>
      </div>
      ${mine ? `<button type="button" class="btn btn-ghost btn-sm" data-cancel="${esc(req.symbol)}">Cancel — refund 15 GNOT</button>` : ''}`;
    const btn = card.querySelector('[data-cancel]');
    if (btn) btn.addEventListener('click', () => cancelRequest(req.symbol));
    listEl.appendChild(card);
  });
}

/* ---------- My Launches tracker (item 40) ----------
 * The connected wallet's own launch requests (pending, from
 * ListRequests) plus its already-live tokens (from ListTokens,
 * creator === my address). A fulfilled request leaves
 * ListRequests, so the live-token list is what proves a launch
 * finished — the tracker shows both, honestly labelled. */
function renderMyLaunches() {
  const section = $('myLaunchesSection');
  const noteEl = $('myLaunchesNote');
  const listEl = $('myLaunchesList');
  const countEl = $('myLaunchesCount');
  if (!account) {
    noteEl.textContent = 'Connect your wallet to track your launch requests.';
    countEl.textContent = '';
    listEl.innerHTML = '';
    return;
  }
  if (!tokensLoaded) {
    noteEl.textContent = 'Loading your launches…';
    countEl.textContent = '';
    listEl.innerHTML = '';
    return;
  }
  const mine = requests.filter((r) => r.creator === account.address);
  const live = tokens.filter((t) => t.creator === account.address);
  countEl.textContent = (mine.length || live.length)
    ? `${mine.length} pending · ${live.length} live`
    : '';
  listEl.innerHTML = '';
  if (!mine.length && !live.length) {
    noteEl.textContent = 'You haven’t filed a launch request yet — file one in the form above.';
    return;
  }
  noteEl.textContent = 'Pending requests deploy automatically. A request you filed can be cancelled for a full 15 GNOT refund until it is fulfilled.';
  mine.forEach((req) => {
    const card = document.createElement('div');
    card.className = 'request-card';
    card.innerHTML = `
      <div class="request-main">
        <div class="request-name">${esc(req.name)} <span class="request-sym">${esc(req.symbol)}</span></div>
        <p class="request-desc">${esc(req.description || 'No description.')}</p>
        <p class="request-meta">Filed block ${fmtInt(req.height)} · ${estAgeText(req.height)} · status: Pending — deploying automatically</p>
      </div>
      <button type="button" class="btn btn-ghost btn-sm" data-cancel="${esc(req.symbol)}">Cancel — refund 15 GNOT</button>`;
    const btn = card.querySelector('[data-cancel]');
    if (btn) btn.addEventListener('click', () => cancelRequest(req.symbol));
    listEl.appendChild(card);
  });
  live.forEach((tok) => {
    const row = document.createElement('div');
    row.className = 'request-card';
    row.innerHTML = `
      <div class="request-main">
        <div class="request-name">${esc(tok.name)} <span class="request-sym">${esc(tok.symbol)}</span></div>
        <p class="request-desc">${esc(tok.description || 'No description.')}</p>
        <p class="request-meta">Live since block ${fmtInt(tok.createdHeight)} · ${estAgeText(tok.createdHeight)} · ${fmtInt(tok.trades)} trade${tok.trades === 1 ? '' : 's'} · ${ugnotToGnot(tok.volumeGnot)} GNOT volume${usdText(tok.volumeGnot)}</p>
      </div>
      <button type="button" class="btn btn-ghost btn-sm" data-open="${esc(tok.symbol)}">Open token</button>`;
    row.querySelector('[data-open]').addEventListener('click', () => openDetail(tok.symbol));
    listEl.appendChild(row);
  });
}

/* ---------- Creator earnings (item 41) ----------
 * Claimable creator fees per token, from GetToken's creatorFees
 * field (0.5% of every trade in the token, accrued on-chain).
 * Only tokens this wallet created. Claim reuses the exact
 * ClaimCreatorFees flow as the token modal. */
function renderEarnings() {
  updateClaimAllBtn(); // item 50: button state follows wallet + claimable total
  const noteEl = $('earningsNote');
  const listEl = $('earningsList');
  if (!account) {
    noteEl.textContent = 'Connect the wallet that created a token to see claimable creator fees.';
    listEl.innerHTML = '';
    return;
  }
  if (!tokensLoaded) {
    noteEl.textContent = 'Loading your tokens…';
    listEl.innerHTML = '';
    return;
  }
  const mine = tokens.filter((t) => t.creator === account.address);
  if (!mine.length) {
    noteEl.textContent = 'This wallet hasn’t created a token yet — launch one and you earn 0.5% of every trade in it.';
    listEl.innerHTML = '';
    return;
  }
  const total = mine.reduce((s, t) => s + (Number.isFinite(t.creatorFees) ? t.creatorFees : 0), 0);
  noteEl.innerHTML = `Total claimable across your ${mine.length} token${mine.length === 1 ? '' : 's'}: <strong>${fmtAmount(total)}</strong>${usdHTML(total, true)} (0.5% of every trade — claimed on-chain, any time).`;
  listEl.innerHTML = '';
  mine.forEach((tok) => {
    const fees = Number.isFinite(tok.creatorFees) ? tok.creatorFees : 0;
    const row = document.createElement('div');
    row.className = 'leader-row';
    row.innerHTML = `${tileHTML(tok)}
      <span class="leader-main"><span class="leader-addr">${esc(tok.name)} <span class="feed-row-sym">${esc(tok.symbol)}</span></span>
      <span class="leader-sub">${fmtInt(tok.trades)} trade${tok.trades === 1 ? '' : 's'} · ${ugnotToGnot(tok.volumeGnot)} GNOT volume</span></span>
      <span class="leader-stat"><strong>${fmtAmount(fees)}</strong><span>claimable</span>${usdHTML(fees, true)}</span>
      <button type="button" class="btn btn-ghost btn-sm" data-claim="${esc(tok.symbol)}"${fees > 0 ? '' : ' disabled'}>Claim</button>`;
    row.querySelector('[data-claim]').addEventListener('click', () => claimCreatorFeesFor(tok.symbol));
    listEl.appendChild(row);
  });
}
async function claimCreatorFeesFor(symbol) {
  const tok = findToken(symbol);
  if (!tok) return null;
  return runTx('Claim creator fees (' + symbol + ')', () => [tok.poolPath, 'ClaimCreatorFees', [], 0, GAS_STD]);
}

/* ---------- Claim all creator fees (item 50) ----------
 * One Adena confirmation per token, in order, through the exact
 * per-token ClaimCreatorFees flow above — no realm change and no
 * batch call (the pool has no multi-claim entry). runTx returns
 * the tx on success and null on failure, so a failure stops the
 * run immediately: the status line says which token failed and
 * which already succeeded, and nothing is silently skipped. */
let claimAllRunning = false;
let claimAllProgress = '';
function updateClaimAllBtn() {
  const btn = $('claimAllBtn');
  if (!btn) return;
  if (claimAllRunning) {
    btn.disabled = true;
    btn.textContent = claimAllProgress || 'Claiming…';
    return;
  }
  btn.textContent = 'Claim all';
  if (!account || !tokensLoaded) { btn.disabled = true; return; }
  const mine = tokens.filter((t) => t.creator === account.address);
  const total = mine.reduce((s, t) => s + (Number.isFinite(t.creatorFees) ? t.creatorFees : 0), 0);
  btn.disabled = total <= 0;
}
async function claimAllCreatorFees() {
  if (!account) { showToast('Connect Adena first (top right).', true); return; }
  if (claimAllRunning) return;
  const claimable = tokens.filter((t) => t.creator === account.address && Number.isFinite(t.creatorFees) && t.creatorFees > 0);
  if (!claimable.length) { showToast('Nothing to claim — no creator fees accrued yet.', true); return; }
  claimAllRunning = true;
  const statusEl = $('claimAllStatus');
  const done = [];
  for (let i = 0; i < claimable.length; i++) {
    const tok = claimable[i];
    claimAllProgress = `Claiming ${i + 1}/${claimable.length}…`;
    updateClaimAllBtn();
    if (statusEl) statusEl.textContent = `Claiming ${tok.symbol} (${i + 1} of ${claimable.length}) — confirm in Adena.`;
    const tx = await claimCreatorFeesFor(tok.symbol);
    if (!tx) {
      claimAllRunning = false;
      claimAllProgress = '';
      updateClaimAllBtn();
      const already = done.length ? ` Already claimed: ${done.join(', ')}.` : ' Nothing was claimed yet.';
      if (statusEl) statusEl.textContent = `Stopped: ${tok.symbol} failed.${already} Try again, or claim ${tok.symbol} on its own.`;
      showToast(`Claim all stopped — ${tok.symbol} failed.${done.length ? ' Already claimed: ' + done.join(', ') + '.' : ''}`, true);
      return;
    }
    done.push(tok.symbol);
    if (statusEl) statusEl.textContent = `Claimed: ${done.join(', ')}${i + 1 < claimable.length ? ' — continuing…' : '.'}`;
  }
  claimAllRunning = false;
  claimAllProgress = '';
  updateClaimAllBtn();
  if (statusEl) statusEl.textContent = `Claimed creator fees for ${done.join(', ')}.`;
  showToast('Claimed creator fees for: ' + done.join(', '));
}

/* ---------- Hot Now (item 32) ----------
 * Tokens ranked by trade COUNT in the last 100 trades (RecentTrades),
 * most active first, top 5 with count + volume. Distinct from Top
 * Gainers (price %) and Most traded (all-time volume). Rows open the
 * token modal. No trades -> honest empty state, never invented rows. */
function renderHotNow() {
  const listEl = $('hotNowList');
  if (!tokensLoaded) {
    listEl.innerHTML = '<p class="empty-state">Couldn’t load trades from the chain yet.</p>';
    return;
  }
  if (!trades.length) {
    listEl.innerHTML = '<p class="empty-state">No trades yet — nothing is hot.</p>';
    return;
  }
  const bySymbol = new Map();
  trades.forEach((tr) => {
    const cur = bySymbol.get(tr.symbol) || { symbol: tr.symbol, count: 0, volume: 0 };
    cur.count += 1;
    cur.volume += tr.gnotAmount || 0;
    bySymbol.set(tr.symbol, cur);
  });
  const ranked = [...bySymbol.values()]
    .sort((a, b) => b.count - a.count || b.volume - a.volume)
    .slice(0, 5);
  listEl.innerHTML = '';
  ranked.forEach((entry, i) => {
    const tok = findToken(entry.symbol);
    const row = document.createElement('div');
    row.className = 'leader-row';
    row.setAttribute('role', 'button');
    row.tabIndex = 0;
    row.setAttribute('aria-label', tok ? tok.name : entry.symbol);
    row.innerHTML = `<span class="leader-rank">#${i + 1}</span>
      <span class="leader-main"><span class="leader-addr">${tok ? esc(tok.name) : esc(entry.symbol)} <span class="feed-row-sym">${esc(entry.symbol)}</span></span>
      <span class="leader-sub">${fmtInt(entry.count)} trade${entry.count === 1 ? '' : 's'} in the last 100 trades</span></span>
      <span class="leader-stat"><strong>${ugnotToGnot(entry.volume)} GNOT</strong><span>volume</span>${usdHTML(entry.volume, true)}</span>`;
    row.addEventListener('click', () => openDetail(entry.symbol));
    row.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); openDetail(entry.symbol); } });
    listEl.appendChild(row);
  });
}

/* ---------- activity: real trade feed ---------- */
/* RecentTrades() from the registry — every buy/sell, newest first.
 * Filters (items 5 + 31): side (All/Buys/Sells), per-token dropdown,
 * and My trades (only the connected wallet's trades). The whale-watch
 * line above always shows the GLOBAL largest trade, regardless of
 * the filters — it is a separate, labelled signal. */
function filteredTrades() {
  return trades.filter((tr) =>
    (activitySide === 'all' || tr.side === activitySide) &&
    (activityToken === 'all' || tr.symbol === activityToken) &&
    (!myTradesOnly || (account && tr.trader === account.address)));
}
/* Rebuild the per-token dropdown from live symbols, keeping the
 * current selection when the symbol still exists. */
function syncActivityTokenFilter() {
  const sel = $('activityTokenFilter');
  const prev = sel.value || 'all';
  const symbols = tokens.map((t) => t.symbol);
  sel.innerHTML = '<option value="all">All tokens</option>' +
    symbols.map((s) => `<option value="${esc(s)}">${esc(s)}</option>`).join('');
  sel.value = symbols.includes(prev) ? prev : 'all';
  activityToken = sel.value;
}
function renderActivity() {
  renderWhaleWatch();
  syncActivityTokenFilter();
  updateTradesCsvBtn(); // item 30B: disabled state follows the current filters
  const body = $('activityBody');
  const foot = $('activityFoot');
  const statsFoot = launchStats
    ? `${launchStats.tokens} tokens · ${launchStats.trades} trades · ${ugnotToGnot(launchStats.volume)} GNOT volume · ${ugnotToGnot(launchStats.fees)} GNOT fees collected (1% per trade).`
    : '';
  if (!tokensLoaded) {
    body.innerHTML = '<tr><td colspan="7" class="empty-state">Couldn’t load activity from the chain yet — the testnet RPC is having a moment. Try again in a bit.</td></tr>';
    foot.textContent = '';
    return;
  }
  if (!trades.length) {
    body.innerHTML = '<tr><td colspan="7" class="empty-state">No trades yet. When the first token launches and trades, it will appear here.</td></tr>';
    foot.textContent = statsFoot;
    return;
  }
  if (myTradesOnly && !account) {
    body.innerHTML = '<tr><td colspan="7" class="empty-state">Connect your wallet to see your trades.</td></tr>';
    foot.textContent = statsFoot;
    return;
  }
  const list = filteredTrades();
  if (!list.length) {
    body.innerHTML = '<tr><td colspan="7" class="empty-state">' +
      (myTradesOnly ? 'No trades from this wallet yet.' : 'No trades match these filters.') +
      '</td></tr>';
    foot.textContent = statsFoot;
    return;
  }
  body.innerHTML = '';
  list.forEach((tr) => {
    const tok = findToken(tr.symbol);
    const row = document.createElement('tr');
    const sideCls = tr.side === 'buy' ? 'up' : 'down';
    row.innerHTML = `
      <td><button type="button" class="link-btn addr-btn" data-trader="${esc(tr.trader)}"><code>${shortAddr(tr.trader)}</code></button></td>
      <td><strong>${tok ? esc(tok.name) : esc(tr.symbol)}</strong> <span style="color:var(--faint)">${esc(tr.symbol)}</span></td>
      <td><span class="trade-side ${sideCls}">${tr.side === 'buy' ? 'Buy' : 'Sell'}</span></td>
      <td>${ugnotToGnot(tr.gnotAmount)} GNOT ${usdHTML(tr.gnotAmount)}</td>
      <td>${fmtInt(tr.tokenAmount)}</td>
      <td>${fmtPrice(tr.priceMicro)}</td>
      <td>${fmtInt(tr.height)}</td>`;
    row.style.cursor = 'pointer';
    row.querySelector('[data-trader]').addEventListener('click', (e) => {
      e.stopPropagation(); // the trader link opens the profile, not the token modal
      openTrader(tr.trader);
    });
    row.addEventListener('click', () => openDetail(tr.symbol));
    body.appendChild(row);
  });
  foot.textContent = (list.length !== trades.length
    ? `Showing ${list.length} of ${trades.length} trades · `
    : '') + statsFoot;
}

/* ---------- token detail ---------- */
async function openDetail(symbol, keepOpen) {
  const tok = findToken(symbol);
  if (!tok) return;
  currentDetailSymbol = tok.symbol;
  // The trade-share box belongs to the token it was shown for; opening
  // a different token clears it. A 30s refresh re-opens the same token
  // (keepOpen) and keeps the box.
  if (lastTrade && lastTrade.symbol !== tok.symbol) hideTradeShareBox();
  recordRecent(tok.symbol); // item 30: most recent first, max 8
  // Deep link: keep the URL on the open token so it can be shared.
  // Preserves other params (e.g. ?rpc=) and never creates history spam.
  try {
    const u = new URL(location.href);
    u.searchParams.set('token', tok.symbol);
    history.replaceState(null, '', u.pathname + u.search);
  } catch (_) { /* non-http(s) contexts: ignore */ }
  setTile($('detailTile'), tok);
  $('detailName').textContent = tok.name;
  $('detailSymbol').textContent = tok.symbol;
  $('detailHeight').textContent = fmtInt(tok.createdHeight);
  $('detailDescription').textContent = tok.description || 'No description.';
  $('detailCreator').textContent = shortAddr(tok.creator);
  $('detailCreator').title = tok.creator || '';
  $('detailPrice').innerHTML = fmtPrice(tok.priceMicro) + usdPriceHTML(tok.priceMicro, true);
  $('detailMcap').innerHTML = ugnotToGnot(tok.marketCapUgnot) + ' GNOT' + usdHTML(tok.marketCapUgnot, true);
  $('detailPool').innerHTML = ugnotToGnot(tok.poolGnot) + ' GNOT' + usdHTML(tok.poolGnot, true);
  $('detailTraders').textContent = fmtInt(tok.traders);
  $('detailTrades').textContent = fmtInt(tok.trades);
  $('detailVolume').innerHTML = ugnotToGnot(tok.volumeGnot) + ' GNOT' + usdHTML(tok.volumeGnot, true);
  const pct = changePct(tok);
  $('detailChange').innerHTML = pct == null ? '' : '(' + fmtChange(pct) + ' since launch)';
  $('detailChart').innerHTML = sparklineSVG(tok.history, 620, 120, '#73e0a9') ||
    '<p class="muted">No price data yet.</p>';
  attachChartTooltip(tok); // item 13: hover/tap tooltip, point index only — no timestamps exist
  $('detailHistoryNote').textContent = tok.history.length < 2
    ? 'Only the launch price so far — buy or sell to move the price.'
    : `${tok.history.length} price points on-chain (launch to latest trade).`;
  $('detailTokenPath').textContent = tok.tokenPath;
  $('detailPoolPath').textContent = tok.poolPath;
  $('detailStatus').textContent = '';
  $('detailStatus').className = 'form-status';

  // Show the modal FIRST, then fill in the async parts (balance,
  // quotes, distribution) — the modal must not wait on a slow/flaky
  // RPC read before it appears.
  if (!keepOpen) {
    $('detailModal').classList.remove('hidden');
    document.body.style.overflow = 'hidden';
  }

  // Your GRC20 balance + creator fees (tolerate chain read failure).
  // BalanceOf takes the address as a quoted qeval arg and returns
  // BASE units (6 decimals); display in whole tokens.
  let myBalance = null;
  if (account) {
    try {
      const [b] = intsIn(await qeval(`${tok.tokenPath}.BalanceOf("${account.address}")`));
      myBalance = Number.isFinite(b) ? b : 0;
    } catch (_) { myBalance = null; }
  }
  $('yourBalance').textContent = myBalance == null ? '—' : fmtWhole(myBalance) + ' ' + tok.symbol;
  myDetailBalanceBase = myBalance; // item 16: Sell-all enable state
  updateMaxButtons();
  renderAlertsList(); // item 12: alerts for this token, incl. triggered ones
  scheduleVizUpdate(); // item 20: preview quote for the default viz size
  const isCreator = account && tok.creator === account.address;
  $('claimLine').textContent = 'Creator fees: ' + ugnotToGnot(tok.creatorFees) + ' GNOT' +
    (isCreator ? ' (yours)' : ' (to ' + shortAddr(tok.creator) + ')');
  const claimBtn = $('claimBtn');
  if (isCreator && tok.creatorFees > 0) {
    claimBtn.classList.remove('hidden');
    claimBtn.textContent = 'Claim creator fees — ' + ugnotToGnot(tok.creatorFees) + ' GNOT';
  } else {
    claimBtn.classList.add('hidden');
  }
  updateBuyQuote();
  updateSellQuote();
  renderDetailTrades(tok);
  if (!keepOpen) loadComments(tok.symbol); // item 24: fresh thread per token, only on open — never clobbers typing on the 30s refresh
  renderVolumeChart(tok); // item 36
  renderSupplyDistribution(tok); // item 21 — async, tolerates read failure
}
function closeDetail() {
  $('detailModal').classList.add('hidden');
  document.body.style.overflow = '';
  currentDetailSymbol = null;
  hideTradeShareBox();
  try {
    const u = new URL(location.href);
    u.searchParams.delete('token');
    history.replaceState(null, '', u.pathname + (u.search ? u.search : ''));
  } catch (_) { /* ignore */ }
}

/* ---------- modal per-token trades ----------
 * Filters the already-fetched global RecentTrades by symbol, newest
 * first, max 10. No extra chain read. The global Activity feed is
 * untouched. */
function renderDetailTrades(tok) {
  const body = $('detailTradesBody');
  const foot = $('detailTradesFoot');
  $('detailTradesSymbol').textContent = tok.symbol;
  const rows = trades.filter((t) => t.symbol === tok.symbol).slice(0, 10);
  if (!rows.length) {
    body.innerHTML = `<p class="detail-trade-empty">No trades in ${esc(tok.symbol)} yet.</p>`;
    foot.textContent = '';
    return;
  }
  body.innerHTML = '';
  rows.forEach((tr) => {
    const sideCls = tr.side === 'buy' ? 'up' : 'down';
    const row = document.createElement('div');
    row.className = 'detail-trade-row';
    row.innerHTML = `<span class="trade-side ${sideCls}">${tr.side === 'buy' ? 'Buy' : 'Sell'}</span>
      <span class="dt-amount">${ugnotToGnot(tr.gnotAmount)} GNOT</span>
      <span class="dt-tokens">${fmtInt(tr.tokenAmount)} ${esc(tr.symbol)}</span>
      <span class="dt-price">${fmtPrice(tr.priceMicro)}</span>
      <span class="dt-meta"><button type="button" class="link-btn addr-btn" data-trader="${esc(tr.trader)}"><code>${shortAddr(tr.trader)}</code></button> · block ${fmtInt(tr.height)}</span>`;
    row.querySelector('[data-trader]').addEventListener('click', () => openTrader(tr.trader));
    body.appendChild(row);
  });
  foot.textContent = rows.length === 10 ? 'Showing the 10 most recent trades.' : '';
}

/* ---------- Group C — creator pages (item 8) ----------
 * All data comes from the already-fetched ListTokens (creator field)
 * — no new chain reads. A creator by definition has >=1 token, so an
 * empty list only happens for an unknown address (handled honestly). */
function openCreator(address) {
  if (!address) return;
  currentCreator = address;
  renderCreatorPage(address);
  closeDetail();
  showView('creator');
}
function renderCreatorPage(address) {
  $('creatorAddr').textContent = address;
  const listEl = $('creatorTokenList');
  if (!tokensLoaded) {
    $('creatorTokenCount').textContent = '—';
    $('creatorVolume').textContent = '—';
    $('creatorProlific').classList.add('hidden');
    listEl.innerHTML = '<p class="empty-state">Loading tokens from the chain…</p>';
    return;
  }
  const toks = tokens.filter((t) => t.creator === address);
  const volume = toks.reduce((s, t) => s + (t.volumeGnot || 0), 0);
  $('creatorTokenCount').textContent = fmtInt(toks.length);
  $('creatorVolume').textContent = ugnotToGnot(volume) + ' GNOT';
  $('creatorProlific').classList.toggle('hidden', toks.length < 3);
  if (!toks.length) {
    listEl.innerHTML = '<p class="empty-state">No tokens found for this creator.</p>';
    return;
  }
  listEl.innerHTML = '';
  [...toks].sort((a, b) => b.createdHeight - a.createdHeight).forEach((tok) => {
    const row = document.createElement('button');
    row.type = 'button';
    row.className = 'feed-row';
    row.setAttribute('aria-label', tok.name);
    row.innerHTML = `${tileHTML(tok)}
      <span class="feed-row-main"><span class="feed-row-name">${esc(tok.name)} <span class="feed-row-sym">${esc(tok.symbol)}</span></span>
      <span class="feed-row-sub">Launched ${estAgeText(tok.createdHeight)} · block ${fmtInt(tok.createdHeight)}</span></span>
      <span class="feed-row-stats"><strong>${ugnotToGnot(tok.marketCapUgnot)} GNOT</strong><span>MC · ${fmtPrice(tok.priceMicro)} ${usdHTML(tok.marketCapUgnot)}</span></span>`;
    row.addEventListener('click', () => openDetail(tok.symbol));
    listEl.appendChild(row);
  });
}

/* ---------- Group C — trader profiles (item 9) ----------
 * All data comes from the already-fetched RecentTrades (last 100,
 * newest first) — no new chain reads. Clicking a trade row opens
 * that token's modal. */
function openTrader(address) {
  if (!address) return;
  currentTrader = address;
  // The view behind the modal (or the current view when opened from a
  // list) is where the Back button returns to.
  traderBackView = currentViewName;
  renderTraderPage(address);
  closeDetail();
  showView('trader');
}
function renderTraderPage(address) {
  $('traderAddr').textContent = address;
  const listEl = $('traderTradeList');
  if (!tokensLoaded) {
    $('traderVolume').textContent = '—';
    $('traderTradeCount').textContent = '—';
    $('traderBuys').textContent = '—';
    $('traderSells').textContent = '—';
    listEl.innerHTML = '<p class="empty-state">Loading trades from the chain…</p>';
    return;
  }
  const rows = trades.filter((t) => t.trader === address);
  const volume = rows.reduce((s, t) => s + (t.gnotAmount || 0), 0);
  const buys = rows.filter((t) => t.side === 'buy').length;
  $('traderVolume').textContent = ugnotToGnot(volume) + ' GNOT';
  $('traderTradeCount').textContent = fmtInt(rows.length);
  $('traderBuys').textContent = fmtInt(buys);
  $('traderSells').textContent = fmtInt(rows.length - buys);
  if (!rows.length) {
    listEl.innerHTML = '<p class="empty-state">No trades from this address in the last 100 trades on-chain.</p>';
    return;
  }
  listEl.innerHTML = '';
  rows.forEach((tr) => {
    const sideCls = tr.side === 'buy' ? 'up' : 'down';
    const row = document.createElement('div');
    row.className = 'detail-trade-row';
    row.style.cursor = 'pointer';
    row.setAttribute('role', 'button');
    row.tabIndex = 0;
    row.setAttribute('aria-label', `${tr.side} ${tr.symbol}`);
    row.innerHTML = `<span class="trade-side ${sideCls}">${tr.side === 'buy' ? 'Buy' : 'Sell'}</span>
      <span class="dt-amount">${ugnotToGnot(tr.gnotAmount)} GNOT</span>
      <span class="dt-tokens">${fmtInt(tr.tokenAmount)} ${esc(tr.symbol)}</span>
      <span class="dt-price">${fmtPrice(tr.priceMicro)}</span>
      <span class="dt-meta">block ${fmtInt(tr.height)}</span>`;
    row.addEventListener('click', () => openDetail(tr.symbol));
    row.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); openDetail(tr.symbol); } });
    listEl.appendChild(row);
  });
}

/* ---------- Group C — supply distribution (item 21) ----------
 * Real BalanceOf calls only: pool balance (pool address via
 * PoolAddress), creator balance, others = totalSupply − pool −
 * creator. Total supply is fixed at 1,000,000,000 whole tokens =
 * 1e15 base units, all minted to the pool at init. A failed read
 * shows an honest "unavailable" line — never fake numbers. This is
 * distribution data only, never a safety verdict. */
const TOTAL_SUPPLY_BASE = 1000000000000000; // 1e9 whole tokens x 1e6 base units
async function renderSupplyDistribution(tok) {
  const el = $('supplyDistBody');
  // Do not flicker back to "Loading…" on the 30s refresh while a bar
  // is already shown: keep the last good bar until new data arrives,
  // and keep it on a failed re-read too. Only the first load (no bar
  // yet) shows the loading / unavailable states.
  const hadBar = !!el.querySelector('.supply-bar');
  if (!hadBar) el.innerHTML = '<p class="muted">Loading supply distribution…</p>';
  try {
    const poolAddr = addressIn(await qeval(`${REGISTRY}.PoolAddress("${tok.symbol}")`));
    if (!poolAddr) throw new Error('no pool address');
    const [poolBal] = intsIn(await qeval(`${tok.tokenPath}.BalanceOf("${poolAddr}")`));
    const [creatorBal] = intsIn(await qeval(`${tok.tokenPath}.BalanceOf("${tok.creator}")`));
    if (!Number.isFinite(poolBal) || !Number.isFinite(creatorBal)) throw new Error('bad balance');
    const others = TOTAL_SUPPLY_BASE - poolBal - creatorBal;
    if (others < 0) throw new Error('balances exceed total supply');
    const pct = (b) => (b / TOTAL_SUPPLY_BASE) * 100;
    const row = (cls, label, bal) =>
      `<div class="supply-row"><span class="swatch ${cls}"></span><span>${label}</span><strong>${fmtWhole(bal)} ${esc(tok.symbol)} · ${pct(bal).toFixed(2)}%</strong></div>`;
    el.innerHTML =
      `<div class="supply-bar">
        <div class="supply-seg-pool" style="width:${pct(poolBal)}%"></div>
        <div class="supply-seg-creator" style="width:${pct(creatorBal)}%"></div>
        <div class="supply-seg-others" style="width:${pct(others)}%"></div>
      </div>
      <div class="supply-rows">
        ${row('supply-seg-pool', 'Pool (bonding curve)', poolBal)}
        ${row('supply-seg-creator', 'Creator', creatorBal)}
        ${row('supply-seg-others', 'Everyone else', others)}
      </div>`;
  } catch (_) {
    if (!hadBar) el.innerHTML = '<p class="muted">Supply distribution unavailable — the chain read failed. Try again later.</p>';
  }
}

/* ---------- Group C — volume chart (item 36) ----------
 * Bars from the already-fetched RecentTrades (last 100, filtered by
 * symbol). One bar per trade when there are few; with many, grouped
 * into at most 12 buckets by block-height range. Never invented bars. */
function renderVolumeChart(tok) {
  const el = $('detailVolumeChart');
  const rows = trades.filter((t) => t.symbol === tok.symbol);
  if (!rows.length) {
    el.innerHTML = '<p class="muted">No trades yet — no volume to chart.</p>';
    return;
  }
  let bars = [];
  let axisLo, axisHi;
  if (rows.length <= 12) {
    bars = [...rows].reverse().map((tr) => ({
      label: 'block ' + fmtInt(tr.height) + ': ' + ugnotToGnot(tr.gnotAmount) + ' GNOT',
      value: tr.gnotAmount,
    }));
    axisLo = Math.min(...rows.map((t) => t.height));
    axisHi = Math.max(...rows.map((t) => t.height));
  } else {
    const sorted = [...rows].sort((a, b) => a.height - b.height);
    axisLo = sorted[0].height;
    axisHi = sorted[sorted.length - 1].height;
    const n = 12;
    const buckets = Array.from({ length: n }, () => 0);
    const span = (axisHi - axisLo + 1) / n;
    sorted.forEach((tr) => {
      const idx = Math.min(n - 1, Math.floor((tr.height - axisLo) / span));
      buckets[idx] += tr.gnotAmount;
    });
    bars = buckets.map((v, i) => {
      const lo = Math.floor(axisLo + i * span);
      const hi = Math.floor(axisLo + (i + 1) * span) - 1;
      return { label: 'blocks ' + fmtInt(lo) + '–' + fmtInt(hi) + ': ' + ugnotToGnot(v) + ' GNOT', value: v };
    });
  }
  const max = Math.max(...bars.map((b) => b.value), 0);
  el.innerHTML = `<div class="volume-bars">${bars.map((b) =>
    `<div class="volume-bar" style="height:${max ? Math.max(2, (b.value / max) * 100) : 0}%" title="${esc(b.label)}"></div>`).join('')}</div>
    <div class="volume-axis"><span>block ${fmtInt(axisLo)}</span><span>block ${fmtInt(axisHi)}</span></div>`;
}

/* ---------- Group C — compare tokens (item 26) ----------
 * Pick up to 3 tokens via the checkbox on each card; a fixed bar
 * appears with the picks and opens the compare view: a side-by-side
 * stat table plus ONE overlaid price chart. Prices are indexed to
 * % change since each token's own first price point (launch = 0%),
 * so different price scales are comparable — the chart is labelled
 * exactly that way. Tokens with fewer than 2 price points have no
 * line; they are listed as "not enough price data", never a flat
 * fake line. */
function toggleCompare(symbol, on) {
  const sym = String(symbol).toUpperCase();
  if (on) {
    if (compareSet.has(sym)) return;
    if (compareSet.size >= COMPARE_MAX) {
      showToast(`Compare holds at most ${COMPARE_MAX} tokens — remove one first.`, true);
      syncCompareCheckboxes();
      return;
    }
    compareSet.add(sym);
  } else {
    compareSet.delete(sym);
  }
  syncCompareCheckboxes();
  renderCompareBar();
  if (currentViewName === 'compare') renderComparePage();
}
function syncCompareCheckboxes() {
  document.querySelectorAll('[data-compare]').forEach((cb) => {
    cb.checked = compareSet.has(cb.dataset.compare);
  });
}
function renderCompareBar() {
  const bar = $('compareBar');
  const chips = $('compareChips');
  if (!compareSet.size) { bar.classList.add('hidden'); chips.innerHTML = ''; return; }
  bar.classList.remove('hidden');
  chips.innerHTML = '';
  [...compareSet].forEach((sym) => {
    const chip = document.createElement('span');
    chip.className = 'compare-chip';
    chip.textContent = sym + ' ×';
    chip.title = 'Remove ' + sym + ' from compare';
    chip.addEventListener('click', () => toggleCompare(sym, false));
    chips.appendChild(chip);
  });
  const go = $('compareGoBtn');
  go.disabled = compareSet.size < 2;
  go.textContent = compareSet.size < 2
    ? 'Pick ' + (2 - compareSet.size) + ' more to compare'
    : 'Compare ' + compareSet.size + ' tokens';
}
function renderComparePage() {
  const wrap = $('compareWrap');
  const list = [...compareSet].map(findToken).filter(Boolean);
  if (list.length < 2) {
    wrap.innerHTML = '<p class="empty-state">Pick at least 2 tokens to compare — use the Compare checkbox on token cards.</p>';
    return;
  }
  const rows = [
    ['Price', (t) => fmtPrice(t.priceMicro)],
    ['Market cap', (t) => ugnotToGnot(t.marketCapUgnot) + ' GNOT'],
    ['Pool backing', (t) => ugnotToGnot(t.poolGnot) + ' GNOT'],
    ['Volume', (t) => ugnotToGnot(t.volumeGnot) + ' GNOT'],
    ['Trades', (t) => fmtInt(t.trades)],
    ['Traders', (t) => fmtInt(t.traders)],
    ['% change since launch', (t) => { const p = changePct(t); return p == null ? '—' : (p >= 0 ? '+' : '') + p.toFixed(1) + '%'; }],
    ['Created block', (t) => fmtInt(t.createdHeight)],
  ];
  const thead = '<tr><th></th>' + list.map((t) =>
    `<th><button type="button" class="link-btn compare-token-btn" data-open="${esc(t.symbol)}">${esc(t.symbol)}</button></th>`).join('') + '</tr>';
  const tbody = rows.map(([label, fn]) =>
    '<tr><th>' + label + '</th>' + list.map((t) => `<td>${fn(t)}</td>`).join('') + '</tr>').join('');
  wrap.innerHTML =
    `<div class="compare-table-wrap"><table class="compare-table"><thead>${thead}</thead><tbody>${tbody}</tbody></table></div>` +
    `<div class="compare-chart"><h4>% change since launch (indexed)</h4>
      <p class="chart-note">Each token's price indexed to its own launch price = 0% — not a time series, and price history has no timestamps.</p>
      <div id="compareChartBody"></div></div>`;
  wrap.querySelectorAll('[data-open]').forEach((b) =>
    b.addEventListener('click', () => openDetail(b.dataset.open)));
  renderCompareChart(list);
}
function renderCompareChart(list) {
  const el = $('compareChartBody');
  if (!el) return;
  const series = list.map((tok, i) => ({
    tok,
    color: COMPARE_COLORS[i % COMPARE_COLORS.length],
    pts: tok.history && tok.history.length >= 2
      ? tok.history.map((v) => ((v - tok.history[0]) / tok.history[0]) * 100)
      : null,
  }));
  const withData = series.filter((s) => s.pts);
  const legend = series.map((s) =>
    `<span><span class="dot" style="background:${s.color}"></span>${esc(s.tok.symbol)} — ` +
    (s.pts
      ? ((s.pts[s.pts.length - 1] >= 0 ? '+' : '') + s.pts[s.pts.length - 1].toFixed(1) + '% since launch')
      : 'not enough price data') +
    `</span>`).join('');
  if (!withData.length) {
    el.innerHTML = '<p class="muted">Not enough price data — none of these tokens has more than one price point yet.</p><div class="compare-legend">' + legend + '</div>';
    return;
  }
  let min = 0, max = 0;
  withData.forEach((s) => s.pts.forEach((p) => { min = Math.min(min, p); max = Math.max(max, p); }));
  const pad = (max - min) * 0.15 || 1;
  min -= pad; max += pad;
  const W = 620, H = 200;
  const yOf = (p) => H - 8 - ((p - min) / (max - min)) * (H - 16);
  const lines = withData.map((s) => {
    const pts = s.pts.map((p, i) => {
      const x = s.pts.length === 1 ? W / 2 : (i / (s.pts.length - 1)) * W;
      return `${x.toFixed(1)},${yOf(p).toFixed(1)}`;
    }).join(' ');
    return `<polyline points="${pts}" fill="none" stroke="${s.color}" stroke-width="2" stroke-linejoin="round" stroke-linecap="round"/>`;
  }).join('');
  const zeroLine = (min < 0 && max > 0)
    ? `<line x1="0" y1="${yOf(0)}" x2="${W}" y2="${yOf(0)}" stroke="rgba(255,255,255,0.25)" stroke-dasharray="4 4"/>`
    : '';
  el.innerHTML = `<svg viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" aria-hidden="true">${zeroLine}${lines}</svg>
    <div class="compare-legend">${legend}</div>`;
}

/* ---------- slippage (item 15) ----------
 * One shared setting for buy AND sell (two selectors, synced).
 * Wired into the minOut guard: minOut = floor(quote * (1 - slippage)).
 * Custom input validates 0–50%; an invalid value is rejected with a
 * toast and the previous setting stays. */
function slippageFactor() { return 1 - slippagePct / 100; }
function slipSuffix() { return ' · slippage ' + slippagePct + '%'; }
function setSlippage(pct) {
  if (!Number.isFinite(pct) || pct < 0 || pct > 50) return false;
  slippagePct = pct;
  document.querySelectorAll('[data-slip]').forEach((b) =>
    b.classList.toggle('active', Number(b.dataset.slip) === pct));
  // A preset value clears the custom field; a custom value leaves the
  // presets un-highlighted (no preset matches it).
  ['buySlipCustom', 'sellSlipCustom'].forEach((id) => {
    const el = $(id);
    if (el && [0.5, 1, 2].includes(pct)) el.value = '';
    else if (el) el.value = String(pct);
  });
  updateBuyQuote();
  updateSellQuote();
  return true;
}

/* ---------- bank GNOT balance (item 17) ----------
 * Reads the wallet's ugnot balance via the bank module — a different
 * abci_query path from qeval (path=bank/balances/<address>, NO data
 * param). Response data is base64 JSON: {"balances":[{"denom":"ugnot",
 * "amount":"..."}]}. Returns ugnot, or null on any failure — the UI
 * then shows an honest "—", never a stale or fake number. */
async function fetchGnotBalance(address) {
  try {
    const res = await fetch(`${RPC}/abci_query?path=bank/balances/${address}`);
    if (!res.ok) return null;
    const json = await res.json();
    const r = json.result && json.result.response;
    const raw = r && r.ResponseBase ? r.ResponseBase.Data : r && r.Data;
    if (!raw) return null;
    const decoded = atob(raw).trim();
    // Live Onyx returns a bare coin string: "308384660ugnot" (a JSON
    // string, not an object). Other nodes may return the JSON object
    // {"balances":[{"denom":"ugnot","amount":"..."}]} — accept both.
    const m = decoded.match(/(-?\d+)\s*ugnot/);
    if (m) return Number(m[1]);
    const data = JSON.parse(decoded);
    const coins = (data && (data.balances || data.Balances)) || [];
    const coin = coins.find((c) => (c.denom || c.Denom) === 'ugnot');
    const amt = coin ? Number(coin.amount || coin.Amount) : NaN;
    return Number.isFinite(amt) ? amt : null;
  } catch (_) { return null; }
}
async function refreshGnotBalance() {
  const el = $('gnotBalance');
  if (!account) {
    gnotBalanceUgnot = null;
    el.classList.add('hidden');
    el.textContent = '—';
    updateMaxButtons();
    return;
  }
  const bal = await fetchGnotBalance(account.address);
  gnotBalanceUgnot = bal;
  el.classList.remove('hidden');
  el.textContent = bal == null ? '— GNOT' : ugnotToGnot(bal) + ' GNOT';
  el.title = bal == null
    ? 'Could not read your GNOT balance from the chain.'
    : 'Your testnet GNOT balance: ' + ugnotToGnot(bal) + ' GNOT';
  updateMaxButtons();
}

/* ---------- Buy max / Sell all (item 16) ---------- */
function updateMaxButtons() {
  const buyBtn = $('buyMaxBtn');
  const sellBtn = $('sellAllBtn');
  const tok = findToken(currentDetailSymbol);
  if (!account) {
    buyBtn.disabled = true;
    buyBtn.title = 'Connect your wallet to use Buy max.';
    sellBtn.disabled = true;
    sellBtn.title = 'Connect your wallet to use Sell all.';
    return;
  }
  // Buy max needs a known balance above the 0.05 GNOT gas buffer.
  if (gnotBalanceUgnot == null || gnotBalanceUgnot / 1e6 <= 0.05) {
    buyBtn.disabled = true;
    buyBtn.title = gnotBalanceUgnot == null
      ? 'Your GNOT balance could not be read from the chain.'
      : 'Your GNOT balance is below the 0.05 GNOT gas buffer.';
  } else {
    buyBtn.disabled = false;
    buyBtn.title = 'Fill with your whole GNOT balance minus a 0.05 GNOT gas buffer.';
  }
  // Sell all needs a known whole-token balance above zero.
  if (myDetailBalanceBase == null || myDetailBalanceBase <= 0) {
    sellBtn.disabled = true;
    sellBtn.title = myDetailBalanceBase == null
      ? 'Your ' + (tok ? tok.symbol : 'token') + ' balance could not be read from the chain.'
      : 'You hold no ' + (tok ? tok.symbol : 'tokens') + ' to sell.';
  } else {
    sellBtn.disabled = false;
    sellBtn.title = 'Sell your whole balance: ' + fmtWhole(myDetailBalanceBase) + ' ' + (tok ? tok.symbol : '') + '.';
  }
}
async function buyMax() {
  if (!account || gnotBalanceUgnot == null) return;
  const maxGnot = Math.floor((gnotBalanceUgnot / 1e6 - 0.05) * 1000) / 1000;
  if (maxGnot <= 0) {
    showToast('Your GNOT balance is below the 0.05 GNOT gas buffer.', true);
    return;
  }
  $('buyAmount').value = String(maxGnot);
  document.querySelectorAll('.quick-buy-btn').forEach((x) => x.classList.remove('active'));
  updateBuyQuote();
}
async function sellAll() {
  const tok = findToken(currentDetailSymbol);
  if (!tok || !account) return;
  try {
    const [b] = intsIn(await qeval(`${tok.tokenPath}.BalanceOf("${account.address}")`));
    const whole = Math.floor((Number(b) || 0) / UNIT);
    if (whole <= 0) {
      showToast('You hold no ' + tok.symbol + ' to sell.', true);
      return;
    }
    $('sellAmount').value = String(whole);
    updateSellQuote();
  } catch (_) {
    showToast('Could not read your ' + tok.symbol + ' balance from the chain.', true);
  }
}

/* ---------- bonding-curve visualizer (item 20) ----------
 * Educational only — no trade is executed. On change (debounced
 * ~300ms) calls the pool's real QuoteBuy via qeval and shows tokens
 * out, effective price per token, price impact vs the current price,
 * and the new market cap after the buy. The new MC is derived from
 * live data: the curve price scales as C / reserve^2 (C derived from
 * the token's current live price and reserve — see updateVizQuote),
 * so the post-buy price and MC follow from the post-buy reserve.
 * If the quote fails, an honest "quote unavailable" line. */
let vizTimer = null;
function scheduleVizUpdate() {
  clearTimeout(vizTimer);
  vizTimer = setTimeout(updateVizQuote, 300);
}
async function updateVizQuote() {
  const tok = findToken(currentDetailSymbol);
  const el = $('vizResult');
  if (!tok) return;
  const g = Number($('vizAmount').value);
  if (!Number.isFinite(g) || g <= 0) {
    el.textContent = 'Enter a buy size above to preview the quote.';
    return;
  }
  const ugnot = gnotToUgnot(g);
  if (ugnot < 1000) {
    el.textContent = 'Minimum buy is 0.001 GNOT.';
    return;
  }
  el.textContent = 'Fetching quote…';
  try {
    const [out, fee] = intsIn(await qeval(`${tok.poolPath}.QuoteBuy(${ugnot})`));
    if (!Number.isFinite(out) || out <= 0) {
      el.textContent = 'Quote unavailable — the curve returned no tokens for this size.';
      return;
    }
    const effMicro = (ugnot / out) * 1e6; // ugnot per token, scaled like priceMicro
    const impact = tok.priceMicro ? ((effMicro - tok.priceMicro) / tok.priceMicro) * 100 : null;
    // New MC after the buy, derived from live state: the curve price
    // scales with the token reserve as price = C / reserve^2 — verified
    // live (XAN: launch 30,000 micro at reserve 1e9, now 32,012 micro
    // at reserve 968,054,212; 32,012 / (1e9/968,054,212)^2 = 30,000).
    // C is derived from the token's CURRENT live price/reserve, so no
    // launch constant is hardcoded. New MC = new price x 1e9 supply.
    const reserveAfter = tok.tokenReserve - out;
    let newMcUgnot = null;
    if (reserveAfter > 0 && tok.tokenReserve > 0 && tok.priceMicro > 0) {
      const c = tok.priceMicro / Math.pow(1e9 / tok.tokenReserve, 2);
      const newPriceMicro = c * Math.pow(1e9 / reserveAfter, 2);
      newMcUgnot = newPriceMicro * 1000; // priceMicro x 1e9 / 1e6
    }
    const impactTxt = impact == null ? '—'
      : (impact >= 0 ? '+' : '') + impact.toFixed(2) + '%';
    el.innerHTML = `You get <strong>${fmtInt(out)} ${esc(tok.symbol)}</strong> · ` +
      `effective price <strong>${fmtPrice(effMicro)}</strong> · ` +
      `price impact <strong>${impactTxt}</strong> · ` +
      `new MC after buy <strong>${newMcUgnot == null ? '—' : ugnotToGnot(newMcUgnot) + ' GNOT'}</strong> (est.)`;
  } catch (_) {
    el.textContent = 'Quote unavailable — check the chain and retry.';
  }
}

/* ---------- chart tooltip (item 13) ----------
 * Hover (mousemove) or tap (touch) on the modal price chart shows the
 * price at that point (in ugnot, via fmtPrice) and "point i of N".
 * Price history has NO timestamps, so only the point index is shown —
 * never a fake time. A vertical marker line marks the point. */
function attachChartTooltip(tok) {
  const wrap = $('detailChart');
  const svg = wrap.querySelector('svg');
  if (!svg || !tok.history || tok.history.length < 2) return;
  const tip = document.createElement('div');
  tip.className = 'chart-tooltip hidden';
  const marker = document.createElement('div');
  marker.className = 'chart-marker hidden';
  wrap.appendChild(marker);
  wrap.appendChild(tip);
  const showAt = (clientX) => {
    const rect = svg.getBoundingClientRect();
    const wrapRect = wrap.getBoundingClientRect();
    const px = Math.min(Math.max(clientX - rect.left, 0), rect.width);
    const idx = Math.round((px / rect.width) * (tok.history.length - 1));
    tip.textContent = fmtPrice(tok.history[idx]) + ' · point ' + (idx + 1) + ' of ' + tok.history.length;
    const left = (rect.left - wrapRect.left) + px;
    marker.style.left = left + 'px';
    tip.style.left = Math.min(Math.max(left + 8, 0), Math.max(0, wrapRect.width - 170)) + 'px';
    tip.style.top = '8px';
    marker.classList.remove('hidden');
    tip.classList.remove('hidden');
  };
  const hide = () => { tip.classList.add('hidden'); marker.classList.add('hidden'); };
  svg.addEventListener('mousemove', (e) => showAt(e.clientX));
  svg.addEventListener('mouseleave', hide);
  svg.addEventListener('touchstart', (e) => { if (e.touches[0]) showAt(e.touches[0].clientX); }, { passive: true });
  svg.addEventListener('touchmove', (e) => { if (e.touches[0]) showAt(e.touches[0].clientX); }, { passive: true });
}

/* ---------- price alerts (item 12) ----------
 * Target price (ugnot per token) + direction above/below, stored in
 * localStorage `xanpad-alerts`. On each refreshAll the live priceMicro
 * is compared; when crossed, a browser Notification fires (permission
 * asked on first set — the UI explains it) AND an in-page toast, plus
 * a persistent entry in the modal's Alerts list. A triggered alert
 * stays listed as Triggered until deleted — it never re-fires. If
 * Notification permission is denied, the UI says so honestly and the
 * in-page toast path still works. */
function checkAlerts() {
  let changed = false;
  alerts.forEach((a) => {
    if (a.triggered) return;
    const tok = findToken(a.symbol);
    if (!tok) return;
    const crossed = a.direction === 'above'
      ? tok.priceMicro >= a.targetMicro
      : tok.priceMicro <= a.targetMicro;
    if (crossed) {
      a.triggered = true;
      changed = true;
      const msg = `${a.symbol} crossed ${fmtPrice(a.targetMicro)} (${a.direction}) — now ${fmtPrice(tok.priceMicro)}.`;
      if ('Notification' in window && Notification.permission === 'granted') {
        try { new Notification('Xanpad price alert', { body: msg }); } catch (_) { /* toast still shows */ }
      }
      showToast('Price alert: ' + msg);
    }
  });
  if (changed) {
    saveAlerts();
    renderAlertsList();
  }
}
function renderAlertsList() {
  const listEl = $('alertsList');
  const tok = findToken(currentDetailSymbol);
  if (!tok) { listEl.innerHTML = ''; return; }
  const mine = alerts
    .map((a, i) => ({ a, i }))
    .filter(({ a }) => a.symbol === tok.symbol);
  if (!mine.length) {
    listEl.innerHTML = '<p class="alerts-empty">No alerts set for ' + esc(tok.symbol) + ' yet.</p>';
    return;
  }
  listEl.innerHTML = '';
  mine.forEach(({ a, i }) => {
    const row = document.createElement('div');
    row.className = 'alert-row' + (a.triggered ? ' triggered' : '');
    row.innerHTML = `<span>${esc(a.symbol)} ${a.direction === 'above' ? '≥' : '≤'} ${fmtPrice(a.targetMicro)}</span>` +
      (a.triggered ? '<span class="alert-state">Triggered</span>' : '<span class="alert-state">Watching</span>') +
      `<button type="button" class="link-btn alert-del" data-alert="${i}">Delete</button>`;
    row.querySelector('[data-alert]').addEventListener('click', () => {
      alerts.splice(i, 1);
      saveAlerts();
      renderAlertsList();
    });
    listEl.appendChild(row);
  });
}
async function setAlert() {
  const tok = findToken(currentDetailSymbol);
  if (!tok) return;
  const ugnot = Number($('alertPrice').value);
  const statusEl = $('alertsStatus');
  if (!Number.isFinite(ugnot) || ugnot <= 0) {
    statusEl.textContent = 'Enter a target price above 0 ugnot.';
    return;
  }
  const direction = $('alertDirection').value;
  // Ask Notification permission on first set; the note in the modal
  // already explains that denying it still leaves the in-page toast.
  if ('Notification' in window && Notification.permission === 'default') {
    try { await Notification.requestPermission(); } catch (_) { /* ignore */ }
  }
  alerts.push({ symbol: tok.symbol, targetMicro: Math.round(ugnot * 1e6), direction, triggered: false });
  saveAlerts();
  let permNote;
  if (!('Notification' in window)) {
    permNote = 'This browser does not support notifications — you will still get an in-page toast when it triggers.';
  } else if (Notification.permission === 'granted') {
    permNote = 'Browser notifications on.';
  } else if (Notification.permission === 'denied') {
    permNote = 'Browser notifications are blocked in this browser — you will still get an in-page toast when it triggers.';
  } else {
    permNote = 'Browser notifications not granted — you will still get an in-page toast when it triggers.';
  }
  statusEl.textContent = `Alert set: ${tok.symbol} ${direction} ${fmtPrice(Math.round(ugnot * 1e6))}. ${permNote}`;
  renderAlertsList();
}

/* ---------- trade notifications (item 11) ----------
 * OFF by default; toggle in the Activity header, persisted in
 * localStorage `xanpad-trade-notify`. When on, each refreshAll that
 * finds a trade newer than the last seen one shows a toast (and a
 * short WebAudio beep, only after the user has interacted with the
 * page — browsers block audio before a gesture). Trades are tracked
 * by max height + trader + symbol + side and deduped. The baseline
 * is established SILENTLY on enable (and on first load with the
 * toggle persisted on) — trades already on-chain are never "new". */
function tradeKey(tr) {
  return tr.height + '|' + tr.trader + '|' + tr.symbol + '|' + tr.side;
}
function checkTradeNotifications() {
  if (!trades.length) return;
  const key = tradeKey(trades[0]);
  if (lastSeenTradeKey === null) {
    lastSeenTradeKey = key; // first sighting: baseline, silent
    return;
  }
  if (key === lastSeenTradeKey) return;
  const fresh = [];
  for (const tr of trades) {
    if (tradeKey(tr) === lastSeenTradeKey) break;
    fresh.push(tr);
  }
  lastSeenTradeKey = key;
  if (tradeNotifyOn && fresh.length) {
    const tr = fresh[0];
    showToast(`New trade: ${shortAddr(tr.trader)} ${tr.side === 'buy' ? 'bought' : 'sold'} ${ugnotToGnot(tr.gnotAmount)} GNOT of ${tr.symbol}.`);
    beep();
  }
}
let audioCtx = null;
function beep() {
  if (!userInteracted) return; // no audio before a user gesture
  try {
    audioCtx = audioCtx || new (window.AudioContext || window.webkitAudioContext)();
    if (audioCtx.state === 'suspended') audioCtx.resume();
    const o = audioCtx.createOscillator();
    const g = audioCtx.createGain();
    o.type = 'sine';
    o.frequency.value = 880;
    g.gain.setValueAtTime(0.08, audioCtx.currentTime);
    g.gain.exponentialRampToValueAtTime(0.001, audioCtx.currentTime + 0.3);
    o.connect(g);
    g.connect(audioCtx.destination);
    o.start();
    o.stop(audioCtx.currentTime + 0.3);
  } catch (_) { /* audio unavailable — the toast still shows */ }
}

async function copyText(text, okMsg) {
  try {
    await navigator.clipboard.writeText(text);
    showToast(okMsg);
  } catch (_) {
    // Clipboard API needs a secure context; fall back to a temp textarea.
    try {
      const ta = document.createElement('textarea');
      ta.value = text;
      document.body.appendChild(ta);
      ta.select();
      document.execCommand('copy');
      ta.remove();
      showToast(okMsg);
    } catch (e2) {
      showToast('Copy failed — the text is: ' + text, true);
    }
  }
}
async function copyTokenLink() {
  const tok = findToken(currentDetailSymbol);
  if (!tok) return;
  const u = new URL(location.href);
  u.searchParams.set('token', tok.symbol);
  await copyText(u.toString(), 'Token link copied.');
}
async function copyTokenPath() {
  const tok = findToken(currentDetailSymbol);
  if (!tok) return;
  await copyText(tok.tokenPath, 'Token realm path copied — add it in Adena to see your balance.');
}

/* ---------- Group D — sharing / growth (batch 2) ----------
 * Item 6 (share card), item 35 (share your trade), item 38A (PWA
 * install prompt), item 38B (embed snippet). Items 25 (OG preview)
 * and 22 (API docs) live in api/og.js + vercel.json and docs.html. */

/* ---------- share card (item 6) ----------
 * Client-side canvas PNG (1200x630) from the LIVE token row: token
 * image (or the deterministic gradient tile + letters when the image
 * can't load — never fails), name, symbol, live price, MC, % change
 * when available, and "Xanpad · Gno.land" branding. No fake numbers:
 * every figure comes from the token row passed in. */
const SHARE_CARD_W = 1200;
const SHARE_CARD_H = 630;
function loadShareImage(url) {
  return new Promise((resolve) => {
    if (!url) { resolve(null); return; }
    const img = new Image();
    img.crossOrigin = 'anonymous';
    const timer = setTimeout(() => resolve(null), 6000);
    img.onload = () => { clearTimeout(timer); resolve(img); };
    img.onerror = () => { clearTimeout(timer); resolve(null); };
    img.src = url;
  });
}
/* The palette entries in tokenGradient are CSS gradient strings; pull
 * the two hex stops out of the string for a canvas gradient. */
function gradientStops(tok) {
  const m = tokenGradient(tok).bg.match(/#[0-9a-fA-F]{6}/g) || ['#73e0a9', '#5b68df'];
  return [m[0], m[1] || m[0]];
}
function roundRectPath(ctx, x, y, w, h, r) {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r);
  ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
}
async function generateShareCard(tok) {
  const canvas = document.createElement('canvas');
  canvas.width = SHARE_CARD_W;
  canvas.height = SHARE_CARD_H;
  const ctx = canvas.getContext('2d');
  // Background: near-black + mint / periwinkle glows (Caramel).
  ctx.fillStyle = '#1e1e1e';
  ctx.fillRect(0, 0, SHARE_CARD_W, SHARE_CARD_H);
  let glow = ctx.createRadialGradient(1020, 60, 20, 1020, 60, 480);
  glow.addColorStop(0, 'rgba(115, 224, 169, 0.30)');
  glow.addColorStop(1, 'rgba(115, 224, 169, 0)');
  ctx.fillStyle = glow;
  ctx.fillRect(0, 0, SHARE_CARD_W, SHARE_CARD_H);
  glow = ctx.createRadialGradient(80, 600, 20, 80, 600, 480);
  glow.addColorStop(0, 'rgba(91, 104, 223, 0.30)');
  glow.addColorStop(1, 'rgba(91, 104, 223, 0)');
  ctx.fillStyle = glow;
  ctx.fillRect(0, 0, SHARE_CARD_W, SHARE_CARD_H);
  // Best-effort display font; falls back to Arial Narrow when Anton
  // hasn't loaded — the card still renders.
  try { await document.fonts.load('400 64px Anton'); await document.fonts.load('700 28px "JetBrains Mono"'); } catch (_) { /* fallback fonts */ }
  // Tile: gradient + letters underneath, token image on top when it loads.
  const [c1, c2] = gradientStops(tok);
  const tileGrad = ctx.createLinearGradient(64, 96, 264, 296);
  tileGrad.addColorStop(0, c1);
  tileGrad.addColorStop(1, c2);
  roundRectPath(ctx, 64, 96, 200, 200, 24);
  ctx.fillStyle = tileGrad;
  ctx.fill();
  ctx.save();
  roundRectPath(ctx, 64, 96, 200, 200, 24);
  ctx.clip();
  ctx.fillStyle = '#1e1e1e';
  ctx.font = '400 64px Anton, "Arial Narrow", sans-serif';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText(tok.symbol.slice(0, 4), 164, 200);
  const img = await loadShareImage(tok.imageURL);
  if (img) {
    // Cover-fit the image into the tile.
    const s = Math.max(200 / img.naturalWidth, 200 / img.naturalHeight);
    const dw = img.naturalWidth * s, dh = img.naturalHeight * s;
    ctx.drawImage(img, 64 + (200 - dw) / 2, 96 + (200 - dh) / 2, dw, dh);
  }
  ctx.restore();
  // Name + symbol.
  ctx.textAlign = 'left';
  ctx.textBaseline = 'alphabetic';
  ctx.fillStyle = '#ffffff';
  ctx.font = '400 72px Anton, "Arial Narrow", sans-serif';
  const name = (tok.name || tok.symbol).toUpperCase().slice(0, 22);
  ctx.fillText(name, 300, 168);
  ctx.fillStyle = '#73e0a9';
  ctx.font = '700 30px "JetBrains Mono", monospace';
  ctx.fillText(tok.symbol + ' · REAL GRC20 COIN', 300, 216);
  // Price / MC / change row.
  const pct = changePct(tok);
  const stats = [
    ['PRICE', fmtPrice(tok.priceMicro), '#ffffff'],
    ['MARKET CAP', ugnotToGnot(tok.marketCapUgnot) + ' GNOT', '#ffffff'],
    ['CHANGE', pct == null ? '—' : (pct >= 0 ? '+' : '') + pct.toFixed(1) + '% since launch', pct == null ? '#ffffff' : (pct >= 0 ? '#73e0a9' : '#f87171')],
  ];
  let x = 300;
  ctx.font = '700 22px "JetBrains Mono", monospace';
  stats.forEach(([label, value, color]) => {
    ctx.fillStyle = 'rgba(255,255,255,0.5)';
    ctx.fillText(label, x, 300);
    ctx.fillStyle = color;
    ctx.font = '700 34px "JetBrains Mono", monospace';
    ctx.fillText(value, x, 344);
    ctx.font = '700 22px "JetBrains Mono", monospace';
    x += ctx.measureText(value).width + 72;
  });
  // Footer branding.
  ctx.fillStyle = 'rgba(255,255,255,0.5)';
  ctx.font = '700 24px "JetBrains Mono", monospace';
  ctx.fillText('XANPAD · GNO.LAND', 64, 560);
  ctx.textAlign = 'right';
  ctx.fillText('TESTNET PLAY MONEY ONLY', SHARE_CARD_W - 64, 560);
  ctx.textAlign = 'left';
  return canvas;
}
async function shareTokenCard(tok) {
  if (!tok) return;
  try {
    const canvas = await generateShareCard(tok);
    const blob = await new Promise((res) => canvas.toBlob(res, 'image/png'));
    if (!blob) throw new Error('could not render the card');
    const file = new File([blob], tok.symbol + '-xanpad.png', { type: 'image/png' });
    if (navigator.share && navigator.canShare && navigator.canShare({ files: [file] })) {
      await navigator.share({ files: [file], title: tok.name + ' (' + tok.symbol + ') on Xanpad' });
      showToast('Share card ready — pick an app to share it.');
      return;
    }
    downloadBlob(blob, tok.symbol + '-xanpad.png');
    showToast('Share card downloaded as ' + tok.symbol + '-xanpad.png.');
  } catch (e) {
    if (e && e.name === 'AbortError') return; // user cancelled the share sheet
    showToast('Could not make the share card: ' + (e && e.message ? e.message : e), true);
  }
}
function downloadBlob(blob, filename) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
}

/* ---------- share your trade (item 35) ----------
 * After a successful buy/sell, the modal shows a "Share this trade"
 * box with a receipt: side, amount in GNOT, tokens, price, symbol,
 * tx hash and block height when known. The trade values come from the
 * on-chain RecentTrades row for the executed trade (found after the
 * post-trade refresh) — never the pre-trade quote. If the row is not
 * in the feed yet, the box stays hidden instead of showing estimates. */
let lastTrade = null; // {side, symbol, gnotAmount, tokenAmount, priceMicro, hash, height}
function tradeReceiptText(tr) {
  const lines = [
    tr.side === 'buy'
      ? `Bought ${fmtInt(tr.tokenAmount)} ${tr.symbol} for ${ugnotToGnot(tr.gnotAmount)} GNOT`
      : `Sold ${fmtInt(tr.tokenAmount)} ${tr.symbol} for ${ugnotToGnot(tr.gnotAmount)} GNOT`,
    `Price: ${fmtPrice(tr.priceMicro)}`,
    'on Xanpad — bonding-curve memecoin launchpad on Gno.land (testnet)',
  ];
  if (tr.hash) lines.push('Tx: ' + tr.hash);
  if (tr.height) lines.push('Block: ' + fmtInt(tr.height));
  lines.push('https://xanpad-xenon231techs-projects.vercel.app/?token=' + tr.symbol);
  return lines.join('\n');
}
function showTradeShareFor(side, tok, tx) {
  if (!account) return;
  const tr = trades.find((t) =>
    t.trader === account.address && t.symbol === tok.symbol && t.side === side);
  if (!tr) return; // not in the last-100 feed yet — no box, no estimates
  lastTrade = {
    side, symbol: tok.symbol,
    gnotAmount: tr.gnotAmount, tokenAmount: tr.tokenAmount, priceMicro: tr.priceMicro,
    hash: tx && tx.hash ? tx.hash : null,
    height: tr.height || (tx && tx.height ? Number(tx.height) : null),
  };
  renderTradeShareBox();
}
function renderTradeShareBox() {
  const box = $('tradeShareBox');
  if (!lastTrade) { box.classList.add('hidden'); return; }
  const tr = lastTrade;
  const verb = tr.side === 'buy' ? 'Bought' : 'Sold';
  $('tradeShareText').textContent =
    `${verb} ${fmtInt(tr.tokenAmount)} ${tr.symbol} for ${ugnotToGnot(tr.gnotAmount)} GNOT · ${fmtPrice(tr.priceMicro)}` +
    (tr.hash ? ` · Tx ${tr.hash.slice(0, 10)}…` : '') +
    (tr.height ? ` · block ${fmtInt(tr.height)}` : '');
  box.classList.remove('hidden');
}
function hideTradeShareBox() {
  lastTrade = null;
  $('tradeShareBox').classList.add('hidden');
}
async function generateTradeCard(tr) {
  const canvas = document.createElement('canvas');
  canvas.width = SHARE_CARD_W;
  canvas.height = SHARE_CARD_H;
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#1e1e1e';
  ctx.fillRect(0, 0, SHARE_CARD_W, SHARE_CARD_H);
  let glow = ctx.createRadialGradient(1020, 60, 20, 1020, 60, 480);
  glow.addColorStop(0, tr.side === 'buy' ? 'rgba(115, 224, 169, 0.30)' : 'rgba(248, 113, 113, 0.28)');
  glow.addColorStop(1, 'rgba(115, 224, 169, 0)');
  ctx.fillStyle = glow;
  ctx.fillRect(0, 0, SHARE_CARD_W, SHARE_CARD_H);
  try { await document.fonts.load('400 72px Anton'); await document.fonts.load('700 28px "JetBrains Mono"'); } catch (_) { /* fallback fonts */ }
  // Side badge.
  ctx.fillStyle = tr.side === 'buy' ? '#73e0a9' : '#f87171';
  roundRectPath(ctx, 64, 80, 220, 72, 36);
  ctx.fill();
  ctx.fillStyle = '#1e1e1e';
  ctx.font = '400 44px Anton, "Arial Narrow", sans-serif';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText(tr.side === 'buy' ? 'BOUGHT' : 'SOLD', 174, 118);
  ctx.textAlign = 'left';
  ctx.textBaseline = 'alphabetic';
  // Headline: amount + symbol.
  ctx.fillStyle = '#ffffff';
  ctx.font = '400 76px Anton, "Arial Narrow", sans-serif';
  ctx.fillText(`${fmtInt(tr.tokenAmount)} ${tr.symbol}`.slice(0, 26), 64, 260);
  ctx.fillStyle = '#73e0a9';
  ctx.font = '700 30px "JetBrains Mono", monospace';
  ctx.fillText(`for ${ugnotToGnot(tr.gnotAmount)} GNOT · ${fmtPrice(tr.priceMicro)}`, 64, 312);
  // Tx hash / block when known — omitted entirely when unknown.
  ctx.fillStyle = 'rgba(255,255,255,0.5)';
  ctx.font = '700 24px "JetBrains Mono", monospace';
  let y = 380;
  if (tr.hash) { ctx.fillText('TX  ' + tr.hash, 64, y); y += 40; }
  if (tr.height) { ctx.fillText('BLOCK  ' + fmtInt(tr.height), 64, y); y += 40; }
  ctx.fillText('XANPAD · GNO.LAND', 64, 560);
  ctx.textAlign = 'right';
  ctx.fillText('TESTNET PLAY MONEY ONLY', SHARE_CARD_W - 64, 560);
  ctx.textAlign = 'left';
  return canvas;
}
async function shareTradeReceipt(tr) {
  if (!tr) return;
  const text = tradeReceiptText(tr);
  try {
    const canvas = await generateTradeCard(tr);
    const blob = await new Promise((res) => canvas.toBlob(res, 'image/png'));
    const file = blob ? new File([blob], `${tr.side}-${tr.symbol}-trade.png`, { type: 'image/png' }) : null;
    if (navigator.share && file && navigator.canShare && navigator.canShare({ files: [file], text })) {
      await navigator.share({ files: [file], text, title: `${tr.side === 'buy' ? 'Bought' : 'Sold'} ${tr.symbol} on Xanpad` });
      showToast('Trade receipt ready — pick an app to share it.');
      return;
    }
    if (navigator.share && navigator.canShare && navigator.canShare({ text })) {
      await navigator.share({ text, title: `${tr.side === 'buy' ? 'Bought' : 'Sold'} ${tr.symbol} on Xanpad` });
      showToast('Trade receipt ready — pick an app to share it.');
      return;
    }
    // No Web Share: copy the receipt text and download the card PNG.
    await copyText(text, 'Trade receipt copied to clipboard.');
    if (blob) downloadBlob(blob, `${tr.side}-${tr.symbol}-trade.png`);
    showToast('Receipt copied — the trade card PNG downloaded too.');
  } catch (e) {
    if (e && e.name === 'AbortError') return; // user cancelled the share sheet
    // Sharing failed mid-way (e.g. clipboard blocked): still try the PNG.
    try {
      const canvas = await generateTradeCard(tr);
      const blob = await new Promise((res) => canvas.toBlob(res, 'image/png'));
      if (blob) downloadBlob(blob, `${tr.side}-${tr.symbol}-trade.png`);
      showToast('Share failed — the trade card PNG downloaded instead.', true);
    } catch (_) {
      showToast('Could not share this trade: ' + (e && e.message ? e.message : e), true);
    }
  }
}

/* ---------- PWA install (item 38, part A) ----------
 * The "Install app" button is hidden until the browser fires
 * beforeinstallprompt (Chromium/Android). On iOS or browsers without
 * the event, the button simply never appears — never a dead button. */
let deferredInstallPrompt = null;
window.addEventListener('beforeinstallprompt', (e) => {
  e.preventDefault();
  deferredInstallPrompt = e;
  const btn = $('installBtn');
  if (btn) btn.classList.remove('hidden');
});
window.addEventListener('appinstalled', () => {
  deferredInstallPrompt = null;
  const btn = $('installBtn');
  if (btn) btn.classList.add('hidden');
});
async function installApp() {
  if (!deferredInstallPrompt) return; // button is hidden in that case
  deferredInstallPrompt.prompt();
  try { await deferredInstallPrompt.userChoice; } catch (_) { /* ignore */ }
  deferredInstallPrompt = null;
  const btn = $('installBtn');
  if (btn) btn.classList.add('hidden');
}

/* ---------- Group E — onboarding tour (item 14) ----------
 * First-visit 3-step tour. Shown once per browser by default:
 * localStorage `xanpad-onboarded` is set on dismiss/complete while the
 * "Don't show this tour again" box is checked (it is checked by
 * default); unchecking it means the tour shows again next visit. The
 * "?" button in the header reopens it any time. Never blocks the page:
 * backdrop click, Esc, Skip and the × all dismiss it. Each step
 * highlights the REAL control it talks about (Connect Wallet button,
 * a live token card, Create a Coin button) and scrolls it into view.
 * Copy describes the REAL flow: 15 GNOT request, two-step launch,
 * testnet play money. */
const ONBOARD_KEY = 'xanpad-onboarded';
const ONBOARD_STEPS = [
  {
    title: 'Connect your wallet',
    text: 'Connect your Adena wallet with the button top right. Xanpad runs on the Gno.land Onyx testnet — everything here is testnet play money with no real value. Your address is only used to read your balances and trades.',
    target: () => $('connectBtn'),
  },
  {
    title: 'Buy your first tokens',
    text: 'Pick any token card below and open it to see the live price, market cap and the buy box. Enter an amount in GNOT, hit Buy and confirm in Adena — every buy pushes the price up the bonding curve. Each trade costs 1%: 0.5% to the creator, 0.5% to the platform.',
    target: () => document.querySelector('.token-grid .token-card') || $('tokenGrid'),
  },
  {
    title: 'Launch your own coin',
    text: 'Hit Create a Coin, pick a name and symbol, and file a launch request for exactly 15 GNOT. It is two steps: your request goes on-chain, then the deployer deploys your token realm and pool — a Gno realm cannot deploy another realm, so there is no one-click launch. Your token appears on Launches once it is live, and your request is refundable until then.',
    target: () => $('heroLaunchBtn'),
  },
];
let onboardStep = 0;
let onboardOpen = false;
let onboardSpotEl = null;
function setOnboardSpot(el) {
  if (onboardSpotEl) onboardSpotEl.classList.remove('onboard-spot');
  onboardSpotEl = el || null;
  if (onboardSpotEl) {
    onboardSpotEl.classList.add('onboard-spot');
    try { onboardSpotEl.scrollIntoView({ behavior: 'smooth', block: 'center' }); } catch (_) { /* ignore */ }
  }
}
function renderOnboardStep() {
  const step = ONBOARD_STEPS[onboardStep];
  $('onboardStepLabel').textContent = `Step ${onboardStep + 1} of ${ONBOARD_STEPS.length}`;
  $('onboardTitle').textContent = step.title;
  $('onboardText').textContent = step.text;
  const dots = $('onboardDots');
  dots.innerHTML = '';
  ONBOARD_STEPS.forEach((_, i) => {
    const d = document.createElement('span');
    d.className = 'onboard-dot' + (i === onboardStep ? ' active' : '');
    d.addEventListener('click', () => { onboardStep = i; renderOnboardStep(); });
    dots.appendChild(d);
  });
  $('onboardBackBtn').disabled = onboardStep === 0;
  $('onboardNextBtn').textContent = onboardStep === ONBOARD_STEPS.length - 1 ? 'Done' : 'Next';
  setOnboardSpot(step.target());
}
function openOnboarding(step) {
  onboardStep = Number.isFinite(step) ? Math.min(Math.max(step, 0), ONBOARD_STEPS.length - 1) : 0;
  closeDetail(); // the tour points at home-page controls, not the modal
  if (currentViewName !== 'launches') showView('launches');
  onboardOpen = true;
  $('onboardBackdrop').classList.remove('hidden');
  $('onboardOverlay').classList.remove('hidden');
  document.body.style.overflow = 'hidden';
  renderOnboardStep();
}
function closeOnboarding() {
  if (!onboardOpen) return;
  onboardOpen = false;
  setOnboardSpot(null);
  $('onboardBackdrop').classList.add('hidden');
  $('onboardOverlay').classList.add('hidden');
  document.body.style.overflow = '';
  if ($('onboardAgainChk').checked) {
    try { localStorage.setItem(ONBOARD_KEY, '1'); } catch (_) { /* storage unavailable */ }
  }
}
function maybeShowOnboarding() {
  try {
    if (localStorage.getItem(ONBOARD_KEY)) return; // already seen / dismissed
  } catch (_) { /* storage unavailable — show it once per load */ }
  openOnboarding(0);
}

/* ---------- Group E — token comments (item 24) ----------
 * One thread per token, inside the token modal, stored as public JSON
 * in the Vercel Blob store (one file per token, `comments/<SYMBOL>.json`)
 * via /api/comments (GET ?token=X, POST {symbol, author, text}).
 * Posting requires a connected wallet; the author is the wallet
 * address, shown shortened. Max 500 chars, newest 100 kept, newest
 * first. User text is rendered with textContent ONLY — never innerHTML
 * — so a comment can never inject HTML. No moderation tooling exists;
 * the UI says "Comments are public and unmoderated." */
const COMMENT_MAX_CHARS = 500;
let commentsForSymbol = null; // symbol whose comments are currently shown
async function loadComments(symbol) {
  commentsForSymbol = symbol;
  const listEl = $('commentsList');
  listEl.innerHTML = '<p class="comments-empty">Loading comments…</p>';
  try {
    const res = await fetch('/api/comments?token=' + encodeURIComponent(symbol));
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || ('comments HTTP ' + res.status));
    if (commentsForSymbol !== symbol || currentDetailSymbol !== symbol) return; // user moved on
    renderComments(Array.isArray(data.comments) ? data.comments : []);
  } catch (e) {
    if (commentsForSymbol !== symbol || currentDetailSymbol !== symbol) return;
    // A 404 from a static host (no serverless function) or a 501 means
    // the endpoint is unavailable — say so honestly, never fake a thread.
    listEl.innerHTML = '';
    const p = document.createElement('p');
    p.className = 'comments-empty';
    p.textContent = 'Comments could not be loaded (' + e.message + ').';
    listEl.appendChild(p);
  }
}
function commentAgeText(ts) {
  const s = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (s < 60) return 'just now';
  const m = Math.floor(s / 60);
  if (m < 60) return m + 'm ago';
  const h = Math.floor(m / 60);
  if (h < 24) return h + 'h ago';
  return Math.floor(h / 24) + 'd ago';
}
function renderComments(comments) {
  const listEl = $('commentsList');
  listEl.innerHTML = '';
  if (!comments.length) {
    const p = document.createElement('p');
    p.className = 'comments-empty';
    p.textContent = 'No comments yet — be the first.';
    listEl.appendChild(p);
    return;
  }
  comments.forEach((c) => {
    const row = document.createElement('div');
    row.className = 'comment-row';
    const head = document.createElement('div');
    head.className = 'comment-head';
    const author = document.createElement('code');
    author.textContent = shortAddr(c.author);
    author.title = c.author || '';
    const age = document.createElement('span');
    age.className = 'comment-age';
    age.textContent = Number.isFinite(c.ts) ? commentAgeText(c.ts) : '';
    head.appendChild(author);
    head.appendChild(age);
    const body = document.createElement('p');
    body.className = 'comment-text';
    body.textContent = c.text; // textContent, never innerHTML — user text is never rendered as HTML
    row.appendChild(head);
    row.appendChild(body);
    listEl.appendChild(row);
  });
}
async function postComment() {
  const tok = findToken(currentDetailSymbol);
  const statusEl = $('commentStatus');
  if (!tok) return;
  if (!account) {
    statusEl.textContent = 'Connect your wallet to post a comment.';
    showToast('Connect your wallet to post a comment.', true);
    return;
  }
  const text = $('commentInput').value.trim();
  if (!text) { statusEl.textContent = 'Write something first.'; return; }
  if (text.length > COMMENT_MAX_CHARS) { statusEl.textContent = 'Comments are at most 500 characters.'; return; }
  statusEl.textContent = 'Posting…';
  try {
    const res = await fetch('/api/comments', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ symbol: tok.symbol, author: account.address, text }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || ('comments HTTP ' + res.status));
    $('commentInput').value = '';
    statusEl.textContent = '';
    renderComments(Array.isArray(data.comments) ? data.comments : []);
    showToast('Comment posted.');
  } catch (e) {
    statusEl.textContent = 'Could not post the comment: ' + e.message;
  }
}

/* ---------- Group E — CSV export (item 30, part B) ----------
 * Client-side Blob downloads, no server. Trades export the CURRENTLY
 * FILTERED trades (side / token / My trades filters from Group B) with
 * columns trader,symbol,side,gnot,tokens,price,block — gnot in GNOT,
 * tokens whole, price in ugnot per token. Holdings export symbol,
 * name, balance_whole_tokens, value_gnot. The UI labels the trades
 * export as the last 100 on-chain trades (the registry keeps 100) —
 * never a full history. */
function csvEscape(v) {
  const s = String(v == null ? '' : v);
  return /[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
}
function csvDate() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate());
}
function downloadTradesCSV() {
  const list = filteredTrades();
  if (!list.length) { showToast('No trades to export.', true); return; }
  const lines = ['trader,symbol,side,gnot,tokens,price,block'];
  list.forEach((tr) => {
    lines.push([
      tr.trader, tr.symbol, tr.side,
      String(tr.gnotAmount / 1e6), // GNOT
      String(tr.tokenAmount), // whole tokens
      (tr.priceMicro / 1e6).toFixed(4), // ugnot per token
      String(tr.height),
    ].map(csvEscape).join(','));
  });
  downloadBlob(new Blob([lines.join('\n') + '\n'], { type: 'text/csv' }), `xanpad-trades-${csvDate()}.csv`);
  showToast(`Downloaded ${list.length} trade${list.length === 1 ? '' : 's'} as CSV — the last 100 on-chain trades, with your filters applied.`);
}
function holdingsExportRows() {
  if (!account) return [];
  return tokens
    .map((tok) => ({ tok, base: holdings[tok.symbol] }))
    .filter((r) => r.base != null && r.base > 0);
}
function downloadHoldingsCSV() {
  const rows = holdingsExportRows();
  if (!rows.length) { showToast('No holdings to export.', true); return; }
  const lines = ['symbol,name,balance_whole_tokens,value_gnot'];
  rows.forEach(({ tok, base }) => {
    // Value in GNOT: whole-token balance x ugnot per token, / 1e6.
    const valueGnot = ((base / UNIT) * (tok.priceMicro / 1e6)) / 1e6;
    lines.push([
      tok.symbol, tok.name,
      String(base / UNIT),
      Number(valueGnot.toFixed(6)).toString(),
    ].map(csvEscape).join(','));
  });
  downloadBlob(new Blob([lines.join('\n') + '\n'], { type: 'text/csv' }), `xanpad-holdings-${csvDate()}.csv`);
  showToast(`Downloaded ${rows.length} holding${rows.length === 1 ? '' : 's'} as CSV.`);
}
function updateTradesCsvBtn() {
  const btn = $('tradesCsvBtn');
  const list = tokensLoaded ? filteredTrades() : [];
  btn.disabled = !list.length;
  btn.title = list.length ? 'Download the currently filtered trades as CSV' : 'No trades to export';
}
function updateHoldingsCsvBtn() {
  const btn = $('holdingsCsvBtn');
  if (!account) {
    btn.disabled = true;
    btn.title = 'Connect your wallet to export holdings';
    return;
  }
  const rows = holdingsExportRows();
  btn.disabled = !rows.length;
  btn.title = rows.length ? 'Download your holdings as CSV' : 'No holdings to export';
}

/* ---------- embed widget (item 38, part B) ----------
 * Copies an iframe snippet for the open token. The embed page reads
 * live chain data itself — no wallet needed. */
async function copyEmbedSnippet() {
  const tok = findToken(currentDetailSymbol);
  if (!tok) return;
  const snippet = `<iframe src="https://xanpad-xenon231techs-projects.vercel.app/embed.html?token=${tok.symbol}" width="320" height="180" frameborder="0"></iframe>`;
  await copyText(snippet, 'Embed snippet copied — paste it into any page.');
}

async function updateBuyQuote() {
  const tok = findToken(currentDetailSymbol);
  if (!tok) return;
  const g = Number($('buyAmount').value);
  if (!Number.isFinite(g) || g <= 0) {
    $('buyQuote').textContent = 'Enter an amount to see the quote.';
    return;
  }
  const ugnot = gnotToUgnot(g);
  if (ugnot < 1000) { $('buyQuote').textContent = 'Minimum buy is 0.001 GNOT.'; return; }
  try {
    const [out, fee] = intsIn(await qeval(`${tok.poolPath}.QuoteBuy(${ugnot})`));
    $('buyQuote').innerHTML = `You get <strong>${fmtInt(out)} ${esc(tok.symbol)}</strong>${usdHTML((out * tok.priceMicro) / 1e6)} · fee ${fmtAmount(fee)} (1%)${slipSuffix()}.`;
  } catch (_) {
    $('buyQuote').textContent = 'Quote unavailable — check the chain and retry.';
  }
}
async function updateSellQuote() {
  const tok = findToken(currentDetailSymbol);
  if (!tok) return;
  const n = Number($('sellAmount').value);
  if (!Number.isFinite(n) || n <= 0 || !Number.isInteger(n)) {
    $('sellQuote').textContent = 'Enter a whole-token amount to see the quote.';
    return;
  }
  try {
    const [gross, fee, net] = intsIn(await qeval(`${tok.poolPath}.QuoteSell(${Math.floor(n) * UNIT})`));
    if (net === 0) {
      // The curve pays whole ugnot only — a dust amount is worth less
      // than 1 ugnot on-chain, so say that instead of a bare "0 GNOT".
      $('sellQuote').innerHTML = `You get <strong>0 GNOT</strong> — ${fmtInt(n)} ${esc(tok.symbol)} is worth less than 1 ugnot. Try a larger amount.`;
    } else {
      $('sellQuote').innerHTML = `You get <strong>${fmtAmount(net)}</strong>${usdHTML(net)} · fee ${fmtAmount(fee)} (1%)${slipSuffix()}.`;
    }
  } catch (_) {
    $('sellQuote').textContent = 'Quote unavailable — check the chain and retry.';
  }
}

/* ---------- Adena ---------- */
// NOTE: this helper must NOT be named `adena` — the Adena extension injects
// its own `window.adena` object, which overwrites a global function of the
// same name and makes `adena()` throw "adena is not a function".
function getAdena() {
  if (typeof window.adena === 'undefined' || typeof window.adena.DoContract !== 'function') {
    throw new Error('Adena wallet not found. Install it from adena.app and reload.');
  }
  return window.adena;
}

async function connectWallet() {
  try {
    const a = getAdena();
    await a.AddEstablish('Xanpad');
    const res = await a.GetAccount();
    if (res.status !== 'success' || !res.data) throw new Error(res.message || 'Could not read Adena account.');
    account = res.data;
    const btn = $('connectBtn');
    btn.textContent = shortAddr(account.address);
    btn.classList.add('connected');
    btn.title = account.address;
    if (account.chainId && account.chainId !== CHAIN_ID) {
      showToast(`Adena is on ${account.chainId} — switch to ${CHAIN_ID} (Onyx testnet).`, true);
      try { await a.SwitchNetwork(CHAIN_ID); } catch (_) { /* user may switch manually */ }
    } else {
      showToast('Wallet connected. Testnet GNOT only.');
    }
    await refreshAll();
    refreshGnotBalance();
  } catch (e) {
    showToast('Wallet error: ' + e.message, true);
  }
}

// Silent session restore on page load, with retries: on mobile the Adena
// extension injects window.adena asynchronously, so a single GetAccount()
// at boot often runs before the extension is ready and the attempt is gone.
// Poll every ~450ms for up to ~10s; stop as soon as the session is back.
// No toast, no popup, ever: failures are swallowed and the button simply
// stays "Connect Wallet".
// If the extension IS present but GetAccount returns no session, try
// AddEstablish once (for an already-approved site it resolves silently,
// no prompt) and read the account again. It is attempted at most once per
// page load: if the site were never approved, repeating it every cycle
// would spam approval popups, which is worse than staying disconnected.
async function restoreWallet() {
  const started = Date.now();
  const DEADLINE_MS = 10000;
  const RETRY_MS = 450;
  let establishTried = false;
  const applyAccount = (data) => {
    account = data;
    const btn = $('connectBtn');
    btn.textContent = shortAddr(account.address);
    btn.classList.add('connected');
    btn.title = account.address;
    refreshHoldings(); // fire-and-forget: shows balances once tokens load
    refreshGnotBalance(); // fire-and-forget: header GNOT balance
    // Round 8: wallet-gated sections render from the same account state —
    // without this they would sit on "Connect your wallet" until the
    // next 30s refreshAll, even though the session is already back.
    renderMyLaunches();
    renderEarnings();
  };
  while (Date.now() - started < DEADLINE_MS) {
    try {
      const a = getAdena(); // throws until the extension has injected window.adena
      const res = await a.GetAccount();
      if (res.status === 'success' && res.data) {
        applyAccount(res.data);
        return;
      }
      // Extension present, but no session yet — re-establish once, silently
      // for an already-approved site, then read the account again.
      if (!establishTried) {
        establishTried = true;
        try {
          await a.AddEstablish('Xanpad');
          const res2 = await a.GetAccount();
          if (res2.status === 'success' && res2.data) {
            applyAccount(res2.data);
            return;
          }
        } catch (_) { /* not established yet — keep polling GetAccount */ }
      }
    } catch (_) { /* extension not injected yet — keep polling */ }
    await new Promise((r) => setTimeout(r, RETRY_MS));
  }
}

async function doContract(pkgPath, func, args, sendUgnot, gas) {
  const a = getAdena();
  if (!account) throw new Error('Connect Adena first.');
  const g = gas || GAS_STD;
  // Send-field rules, learned the hard way:
  //   "0ugnot"  -> chain parseCoins error (non-positive coin amount)
  //   omitted   -> Adena "invalid format" (the key must be present)
  //   "1ugnot"  -> /vm.UnobservedSendError (realm never observes the coins)
  // Correct value for zero-funds calls is the EMPTY string.
  const res = await a.DoContract({
    messages: [{
      type: '/vm.m_call',
      value: {
        caller: account.address,
        send: sendUgnot > 0 ? sendUgnot + 'ugnot' : '',
        pkg_path: pkgPath,
        func: func,
        args: args,
      },
    }],
    gasFee: g.fee,
    gasWanted: g.wanted,
  });
  if (res.status !== 'success') throw new Error(res.message || 'Transaction failed.');
  return res.data; // BroadcastTxCommitResult { hash, ... }
}

async function runTx(label, fn, after) {
  if (!account) { showToast('Connect Adena first (top right).', true); return null; }
  showToast(label + '… confirm in Adena.');
  try {
    const tx = await doContract(...fn());
    showToast(label + ' broadcast! Tx: ' + (tx && tx.hash ? tx.hash : 'pending'));
    await new Promise((r) => setTimeout(r, 5000));
    await refreshAll();
    if (after) after();
    return tx;
  } catch (e) {
    showToast(label + ' failed: ' + e.message, true);
    return null;
  }
}

/* ---------- actions ---------- */
async function buyToken() {
  const tok = findToken(currentDetailSymbol);
  if (!tok) return;
  const g = Number($('buyAmount').value);
  if (!Number.isFinite(g) || g <= 0) { $('detailStatus').textContent = 'Enter a GNOT amount to buy.'; $('detailStatus').className = 'form-status err'; return; }
  const ugnot = gnotToUgnot(g);
  if (ugnot < 1000) { $('detailStatus').textContent = 'Minimum buy is 0.001 GNOT.'; $('detailStatus').className = 'form-status err'; return; }
  let minOut = '0';
  try {
    const [out] = intsIn(await qeval(`${tok.poolPath}.QuoteBuy(${ugnot})`));
    minOut = String(Math.floor(out * slippageFactor()));
  } catch (_) { /* minOut stays 0: the pool still enforces the curve */ }
  $('detailStatus').textContent = 'Buying… confirm in Adena.';
  $('detailStatus').className = 'form-status';
  const tx = await runTx('Buy ' + tok.symbol, () => [tok.poolPath, 'Buy', [minOut], ugnot, GAS_TRADE]);
  if (tx) showTradeShareFor('buy', tok, tx);
  $('detailStatus').textContent = '';
}

async function sellToken() {
  const tok = findToken(currentDetailSymbol);
  if (!tok) return;
  const n = Number($('sellAmount').value);
  if (!Number.isFinite(n) || n <= 0 || !Number.isInteger(n)) {
    $('detailStatus').textContent = 'Enter a whole-token amount to sell.';
    $('detailStatus').className = 'form-status err';
    return;
  }
  const whole = Math.floor(n);
  const amountBase = whole * UNIT;
  let minOut = '0';
  try {
    const [, , net] = intsIn(await qeval(`${tok.poolPath}.QuoteSell(${amountBase})`));
    minOut = String(Math.floor(net * slippageFactor()));
  } catch (_) { /* minOut stays 0 */ }
  if (!account) { showToast('Connect Adena first (top right).', true); return; }
  // Selling a real GRC20 needs a prior Approve on the token realm:
  // the pool pulls your tokens with TransferFrom. Check the allowance
  // (both args quoted in qeval) and approve first when it is short.
  try {
    $('detailStatus').textContent = 'Checking your pool approval…';
    $('detailStatus').className = 'form-status';
    const poolAddr = addressIn(await qeval(`${REGISTRY}.PoolAddress("${tok.symbol}")`));
    if (!poolAddr) throw new Error('Could not read the pool address for ' + tok.symbol + '.');
    const [allowance] = intsIn(await qeval(`${tok.tokenPath}.Allowance("${account.address}", "${poolAddr}")`));
    if (!Number.isFinite(allowance) || allowance < amountBase) {
      $('detailStatus').textContent = 'Approve first — confirm in Adena (the pool needs permission to move your tokens).';
      showToast('Approve ' + tok.symbol + '… confirm in Adena.');
      await doContract(tok.tokenPath, 'Approve', [poolAddr, String(amountBase)], 0, GAS_STD);
      showToast('Approved. Now selling… confirm in Adena.');
    }
    $('detailStatus').textContent = 'Selling… confirm in Adena.';
    const tx = await doContract(tok.poolPath, 'Sell', [String(amountBase), minOut], 0, GAS_TRADE);
    showToast('Sell ' + tok.symbol + ' broadcast! Tx: ' + (tx && tx.hash ? tx.hash : 'pending'));
    await new Promise((r) => setTimeout(r, 5000));
    await refreshAll();
    showTradeShareFor('sell', tok, tx);
  } catch (e) {
    $('detailStatus').textContent = 'Sell failed: ' + e.message;
    $('detailStatus').className = 'form-status err';
    showToast('Sell failed: ' + e.message, true);
  }
  $('detailStatus').textContent = '';
}

async function claimFees() {
  const tok = findToken(currentDetailSymbol);
  if (!tok) return;
  $('detailStatus').textContent = 'Claiming… confirm in Adena.';
  $('detailStatus').className = 'form-status';
  await runTx('Claim creator fees', () => [tok.poolPath, 'ClaimCreatorFees', [], 0, GAS_STD]);
  $('detailStatus').textContent = '';
}

async function cancelRequest(symbol) {
  if (!account) { showToast('Connect Adena first (top right).', true); return; }
  await runTx('Cancel request ' + symbol, () => [REGISTRY, 'CancelRequest', [symbol], 0, GAS_STD]);
}

/* ---------- platform fees (keeper only) ----------
 * The registry accrues 0.5% of every trade as platform fees, claimable
 * only by the keeper (the deployer). This footer line stays hidden
 * unless the connected wallet is the deployer. */
async function updatePlatformFees() {
  const line = $('platformFeesLine');
  if (!account || account.address !== DEPLOYER) { line.classList.add('hidden'); return; }
  line.classList.remove('hidden');
  try {
    const [amt] = intsIn(await qeval(`${REGISTRY}.PlatformFees()`));
    const ugnot = Number.isFinite(amt) ? amt : 0;
    $('platformFeesAmount').textContent = ugnotToGnot(ugnot) + ' GNOT';
    $('claimPlatformWrap').style.display = ugnot > 0 ? '' : 'none';
  } catch (_) {
    $('platformFeesAmount').textContent = '—';
    $('claimPlatformWrap').style.display = 'none';
  }
}
async function claimPlatformFees() {
  $('platformFeesAmount').textContent = 'Claiming… confirm in Adena.';
  await runTx('Claim platform fees', () => [REGISTRY, 'ClaimPlatformFees', [], 0, GAS_STD]);
  await updatePlatformFees();
}

/* ---------- token image: upload + URL (launch form) ---------- */
/* Mirrors the registry's RequestLaunch imageURL validation exactly:
 * https, max 500 chars, no whitespace, no |, ending in .png/.jpg/
 * .jpeg/.webp/.gif, or a Vercel Blob URL. Empty string = no image. */
let uploadedImageURL = '';
let uploadInFlight = false;

function isValidImageURL(u) {
  if (!u) return true; // empty = no image
  if (u.length > 500 || /\s/.test(u) || u.includes('|')) return false;
  if (!u.startsWith('https://')) return false;
  const lower = u.toLowerCase();
  if (lower.includes('.blob.vercel-storage.com')) return true;
  return /\.(png|jpe?g|webp|gif)$/.test(lower.split('?')[0].split('#')[0]);
}
function setUploadStatus(msg, isError) {
  const el = $('uploadStatus');
  el.textContent = msg;
  el.className = 'field-hint' + (isError ? ' err' : '');
}
function showImagePreview(url) {
  const wrap = $('imagePreviewWrap');
  const img = $('launchImagePreview');
  if (!url) { wrap.classList.add('hidden'); img.removeAttribute('src'); return; }
  img.src = url;
  wrap.classList.remove('hidden');
}
function clearUploadedImage() {
  uploadedImageURL = '';
  $('launchImageFile').value = '';
  showImagePreview('');
  setUploadStatus('Upload a square image (PNG, JPG, WebP or GIF, max 4 MB). It is stored on the site and shown on the token card.', false);
}
async function handleImageFile(file) {
  if (!file) return;
  if (!file.type || !file.type.startsWith('image/')) {
    setUploadStatus('That file is not an image — pick a PNG, JPG, WebP or GIF.', true);
    return;
  }
  if (file.size > 4 * 1024 * 1024) {
    setUploadStatus('Image is bigger than 4 MB — pick a smaller one.', true);
    return;
  }
  // Local preview first, then upload in the background.
  showImagePreview(URL.createObjectURL(file));
  setUploadStatus('Uploading…', false);
  $('launchBtn').disabled = true;
  uploadInFlight = true;
  try {
    const res = await fetch('/api/upload?filename=' + encodeURIComponent(file.name), {
      method: 'POST',
      headers: { 'Content-Type': file.type },
      body: file,
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || ('upload HTTP ' + res.status));
    if (!data.url || !data.url.startsWith('https://')) throw new Error('upload returned no URL');
    uploadedImageURL = data.url;
    showImagePreview(uploadedImageURL);
    setUploadStatus('Uploaded — this image will be attached to your token.', false);
  } catch (e) {
    uploadedImageURL = '';
    showImagePreview('');
    setUploadStatus('Upload failed (' + e.message + ') — try again, or paste an image URL below.', true);
  } finally {
    uploadInFlight = false;
    $('launchBtn').disabled = false;
  }
}

async function launchToken(e) {
  e.preventDefault();
  if (!account) { $('launchStatus').textContent = 'Connect Adena first (top right).'; $('launchStatus').className = 'form-status err'; return; }
  if (uploadInFlight) { $('launchStatus').textContent = 'Still uploading your image — wait a moment.'; $('launchStatus').className = 'form-status err'; return; }
  const name = $('launchName').value.trim();
  const symbol = $('launchSymbol').value.trim().toUpperCase();
  const description = $('launchDescription').value.trim();
  if (!name || !symbol) {
    $('launchStatus').textContent = 'Fill in the token name and symbol.';
    $('launchStatus').className = 'form-status err';
    return;
  }
  if (!/^[A-Z0-9]{1,8}$/.test(symbol)) {
    $('launchStatus').textContent = 'Symbol must be 1–8 letters or digits.';
    $('launchStatus').className = 'form-status err';
    return;
  }
  if (/[|\n\r]/.test(name + symbol + description)) {
    $('launchStatus').textContent = 'Name, symbol and description cannot contain | or newlines.';
    $('launchStatus').className = 'form-status err';
    return;
  }
  // Image: an uploaded image takes priority over the URL field.
  const imageURL = uploadedImageURL || $('launchImageUrl').value.trim();
  if (!isValidImageURL(imageURL)) {
    $('launchStatus').textContent = 'That image URL is not valid — use an https link ending in .png, .jpg, .jpeg, .webp or .gif (or a Vercel Blob URL).';
    $('launchStatus').className = 'form-status err';
    return;
  }
  const btn = $('launchBtn');
  btn.disabled = true;
  $('launchStatus').textContent = 'Filing your launch request… confirm in Adena (15 GNOT).';
  $('launchStatus').className = 'form-status';
  try {
    const tx = await doContract(REGISTRY, 'RequestLaunch', [name, symbol, description, imageURL], CREATE_FEE_UGNOT, GAS_REQUEST);
    $('successText').textContent = `${symbol} — your launch request is on-chain` +
      (tx && tx.hash ? ` (Tx: ${tx.hash})` : '') +
      '. Step 2: your token realm and pool realm now deploy automatically, and ' + symbol +
      ' appears on the Launches page once it is live. Your request is refundable until then.';
    $('launchForm').reset();
    clearUploadedImage();
    await new Promise((r) => setTimeout(r, 5000));
    await refreshAll();
    showView('success');
  } catch (err) {
    $('launchStatus').textContent = 'Request failed: ' + err.message;
    $('launchStatus').className = 'form-status err';
  } finally {
    btn.disabled = false;
  }
}

/* ---------- Explorer (item 39; Gnoscan links item 48) ----------
 * Xanpad's own block/token explorer. Gnoscan (gnoscan.io) is the
 * Etherscan-style explorer for Gno.land, so every tx, block,
 * address, token and realm links out to it — gnoweb links are kept
 * alongside because gnoweb shows realm source. All data is live:
 * qeval for registry/token reads, bank/balances for addresses, and
 * the Tendermint RPC (/status, /block, /blockchain, /tx) for chain
 * data. No index, no cache, no invented rows: a hash, height or
 * address that is not found gets an honest empty state.
 *
 * Tx hashes: the RPC accepts 0x-hex AND base64, but bare hex WITHOUT
 * 0x is misread (treated as base64 — verified live 8 Dec 2026), so
 * every lookup is normalized to 0x-hex before it is sent. Tx success
 * is ResponseBase.Error == null (there is no `code` field on this
 * chain's tx_result); GasWanted/GasUsed are capitalized keys.
 * /block returns {block_meta, block} (no top-level block_id); block
 * hash is block_meta.block_id.hash, tx count is header.num_txs.
 * /blockchain metas carry num_txs inside header, not top-level. */
const GNOWEB_BASE = 'https://latest.testnets.gno.land';
let explorerLatestHeight = null; // latest height seen by the explorer strip
/* Monotonic render token: renderExplorerChain is called from showView
 * AND from the 30s refreshAll, so two runs can overlap — a slow
 * /blockchain response from the older run must not overwrite the
 * newer run's strip/blocks (last-writer-wins would show a stale
 * first block under a newer latest height). */
let explorerChainSeq = 0;

function gnowebURL(pkgPath) {
  return GNOWEB_BASE + '/' + String(pkgPath || '').replace(/^gno\.land\//, '');
}

/* ---------- Gnoscan links (item 48) ----------
 * gnoscan.io is the Gno.land explorer by Onbloc. URL patterns
 * verified 9 Dec 2026 (Onyx testnet chainId is onyx-1):
 *  tx:      /transactions/details?chainId=onyx-1&txhash=<hex WITHOUT 0x>
 *  block:   /block/<height>?chainId=onyx-1
 *  account: /account/<g1...>?chainId=onyx-1
 *  token:   /tokens/<full realm path>?chainId=onyx-1
 *  realm:   /realms/details?path=<realm path, URL-encoded>&chainId=onyx-1
 * Gnoscan shows chain data (txs, balances, token pages); gnoweb
 * shows realm source. Both links are kept side by side. */
const GNOSCAN_BASE = 'https://gnoscan.io';
function gnoscanTxURL(hex0x) {
  const hex = String(hex0x || '').replace(/^0x/, '').toLowerCase();
  return GNOSCAN_BASE + '/transactions/details?chainId=' + CHAIN_ID + '&txhash=' + hex;
}
function gnoscanBlockURL(height) {
  return GNOSCAN_BASE + '/block/' + Number(height) + '?chainId=' + CHAIN_ID;
}
function gnoscanAccountURL(addr) {
  return GNOSCAN_BASE + '/account/' + String(addr || '') + '?chainId=' + CHAIN_ID;
}
function gnoscanTokenURL(pkgPath) {
  return GNOSCAN_BASE + '/tokens/' + String(pkgPath || '') + '?chainId=' + CHAIN_ID;
}
function gnoscanRealmURL(pkgPath) {
  return GNOSCAN_BASE + '/realms/details?path=' + encodeURIComponent(String(pkgPath || '')) + '&chainId=' + CHAIN_ID;
}

/* Tendermint RPC JSON with retries — the public RPC drops connections
 * (RemoteDisconnected / truncated bodies) on large responses. Browsers
 * handle the chunked bodies fine; retries cover the drops. The parsed
 * body is returned as-is: callers check `error` for not-found cases. */
async function rpcJSON(path, tries) {
  let lastErr = null;
  for (let i = 0; i < (tries || 3); i++) {
    try {
      const res = await fetch(RPC + path);
      if (!res.ok) throw new Error('RPC HTTP ' + res.status);
      return await res.json();
    } catch (e) {
      lastErr = e;
      await new Promise((r) => setTimeout(r, 1200 * (i + 1)));
    }
  }
  throw lastErr || new Error('RPC request failed');
}

/* base64 <-> hex for tx hashes. atob/btoa work on Latin-1 strings;
 * build the hex from char codes byte by byte. */
function b64ToHex(b64) {
  const bin = atob(String(b64).replace(/-/g, '+').replace(/_/g, '/'));
  let hex = '';
  for (let i = 0; i < bin.length; i++) hex += bin.charCodeAt(i).toString(16).padStart(2, '0');
  return hex;
}
function hexToB64(hex) {
  const bytes = new Uint8Array(String(hex).match(/../g).map((h) => parseInt(h, 16)));
  let bin = '';
  bytes.forEach((b) => { bin += String.fromCharCode(b); });
  return btoa(bin);
}
/* Normalize any accepted tx-hash form to the 0x-hex the RPC wants.
 * Returns {hex, b64} or null when the input is not a 32-byte hash. */
function normalizeTxHash(q) {
  const s = String(q).trim();
  if (/^0x[0-9a-fA-F]{64}$/.test(s)) return { hex: s.toLowerCase(), b64: hexToB64(s.slice(2)) };
  if (/^[0-9a-fA-F]{64}$/.test(s)) return { hex: '0x' + s.toLowerCase(), b64: hexToB64(s) };
  if (/^[A-Za-z0-9+/]{43}=$/.test(s)) {
    try {
      const hex = b64ToHex(s);
      return hex.length === 64 ? { hex: '0x' + hex, b64: s } : null;
    } catch (_) { return null; }
  }
  return null;
}
/* SHA-256 of a base64 blob (a raw tx from /block) -> hex hash.
 * Needs a secure context (localhost / HTTPS); null when unavailable. */
async function sha256Hex(b64) {
  try {
    if (!window.crypto || !crypto.subtle) return null;
    const bin = atob(b64);
    const buf = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) buf[i] = bin.charCodeAt(i);
    const digest = await crypto.subtle.digest('SHA-256', buf);
    return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
  } catch (_) { return null; }
}
function waitForTokens(timeoutMs) {
  return new Promise((resolve) => {
    if (tokensLoaded) return resolve(true);
    const iv = setInterval(() => {
      if (tokensLoaded) { clearInterval(iv); clearTimeout(to); resolve(true); }
    }, 500);
    const to = setTimeout(() => { clearInterval(iv); resolve(false); }, timeoutMs || 10000);
  });
}
function explorerEmpty(msg) {
  $('explorerResult').innerHTML = '<p class="empty-state">' + msg + '</p>';
}

/* ---------- Explorer: lookups ---------- */
async function explorerLookup(rawQ) {
  const q = String(rawQ == null ? '' : rawQ).trim();
  if (q) $('explorerInput').value = q;
  const el = $('explorerResult');
  if (!q) {
    explorerEmpty('Type something to look up — a token symbol, a g1… address, a transaction hash, or a block height.');
    return;
  }
  el.innerHTML = '<p class="muted">Looking up…</p>';
  try {
    if (q.toLowerCase() === 'latest') { await lookupBlock(null); return; }
    if (/^g1[0-9a-z]{20,}$/.test(q)) { await lookupAddress(q); return; }
    if (/^\d{1,12}$/.test(q)) { await lookupBlock(Number(q)); return; }
    const norm = normalizeTxHash(q);
    if (norm) { await lookupTx(norm); return; }
    if (/^[A-Za-z0-9]{1,8}$/.test(q)) { await lookupToken(q.toUpperCase()); return; }
    explorerEmpty('Could not understand “' + esc(q) + '”. Try a token symbol like XAN, a g1… address, a transaction hash, or a block height.');
  } catch (e) {
    explorerEmpty('Lookup failed — the chain did not answer. ' + esc(friendlyChainError(e)));
  }
}

async function lookupToken(symbol) {
  const el = $('explorerResult');
  let tok = findToken(symbol);
  if (!tok) {
    // The in-memory list may lag a fresh launch — ask the chain directly.
    try {
      const raw = unwrapQevalString(await qeval(`${REGISTRY}.GetToken("${symbol}")`));
      tok = raw.trim() ? parseToken(raw.trim()) : null;
    } catch (_) { tok = null; }
  }
  if (!tok) {
    explorerEmpty('No token “' + esc(symbol) + '” on Xanpad. Check the symbol — lookup is by exact symbol, e.g. XAN.');
    return;
  }
  el.innerHTML =
    '<div class="explorer-card">' +
      '<div class="explorer-card-head">' + tileHTML(tok) +
        '<div><h3>' + esc(tok.name) + ' <span class="feed-row-sym">' + esc(tok.symbol) + '</span></h3>' +
        '<p>' + esc(tok.description || 'No description.') + '</p></div></div>' +
      '<dl class="explorer-kv">' +
        '<div><dt>Price</dt><dd>' + fmtPrice(tok.priceMicro) + '</dd></div>' +
        '<div><dt>Market cap</dt><dd>' + ugnotToGnot(tok.marketCapUgnot) + ' GNOT</dd></div>' +
        '<div><dt>Pool backing</dt><dd>' + ugnotToGnot(tok.poolGnot) + ' GNOT</dd></div>' +
        '<div><dt>Trades</dt><dd>' + fmtInt(tok.trades) + '</dd></div>' +
        '<div><dt>Traders</dt><dd>' + fmtInt(tok.traders) + '</dd></div>' +
        '<div><dt>Volume</dt><dd>' + ugnotToGnot(tok.volumeGnot) + ' GNOT</dd></div>' +
        '<div><dt>Creator</dt><dd><button type="button" class="link-btn" data-explorer-creator="' + esc(tok.creator) + '">' + esc(shortAddr(tok.creator)) + '</button></dd></div>' +
        '<div><dt>Launched</dt><dd>block ' + fmtInt(tok.createdHeight) + ' · ' + esc(estAgeText(tok.createdHeight)) + '</dd></div>' +
      '</dl>' +
      '<p class="explorer-links">' +
        '<a href="' + esc(gnowebURL(tok.tokenPath)) + '" target="_blank" rel="noopener">Token realm on gnoweb ↗</a> · ' +
        '<a href="' + esc(gnowebURL(tok.poolPath)) + '" target="_blank" rel="noopener">Pool realm on gnoweb ↗</a> · ' +
        '<a href="' + esc(gnoscanTokenURL(tok.tokenPath)) + '" target="_blank" rel="noopener">Token on Gnoscan ↗</a> · ' +
        '<a href="' + esc(gnoscanRealmURL(tok.tokenPath)) + '" target="_blank" rel="noopener">Token realm on Gnoscan ↗</a> · ' +
        '<a href="' + esc(gnoscanRealmURL(tok.poolPath)) + '" target="_blank" rel="noopener">Pool realm on Gnoscan ↗</a>' +
      '</p>' +
      '<div class="explorer-actions">' +
        '<button type="button" class="btn btn-primary btn-sm" data-explorer-open="' + esc(tok.symbol) + '">Open token</button>' +
        '<button type="button" class="btn btn-ghost btn-sm" data-explorer-copy="' + esc(tok.tokenPath) + '">Copy realm path</button>' +
      '</div>' +
    '</div>';
  wireExplorerResult(el);
}

async function lookupAddress(addr) {
  const el = $('explorerResult');
  if (!tokensLoaded) {
    el.innerHTML = '<p class="muted">Loading chain data…</p>';
    await waitForTokens(10000);
  }
  const bal = await fetchGnotBalance(addr);
  const created = tokens.filter((t) => t.creator === addr);
  const rows = trades.filter((t) => t.trader === addr);
  const createdHTML = !tokensLoaded
    ? '<p class="muted">Token list unavailable — the chain read failed. Balance and trades below are still live.</p>'
    : created.length
      ? created.map((tok) =>
          '<button type="button" class="feed-row" data-explorer-open="' + esc(tok.symbol) + '">' + tileHTML(tok) +
          '<span class="feed-row-main"><span class="feed-row-name">' + esc(tok.name) + ' <span class="feed-row-sym">' + esc(tok.symbol) + '</span></span>' +
          '<span class="feed-row-sub">Launched ' + esc(estAgeText(tok.createdHeight)) + ' · block ' + fmtInt(tok.createdHeight) + '</span></span>' +
          '<span class="feed-row-stats"><strong>' + ugnotToGnot(tok.marketCapUgnot) + ' GNOT</strong><span>MC · ' + fmtPrice(tok.priceMicro) + '</span></span></button>').join('')
      : '<p class="empty-state">This address has not created any Xanpad token.</p>';
  const tradesHTML = rows.length
    ? rows.map((tr) => {
        const sideCls = tr.side === 'buy' ? 'up' : 'down';
        return '<div class="detail-trade-row" data-explorer-open="' + esc(tr.symbol) + '" style="cursor:pointer" role="button" tabindex="0">' +
          '<span class="trade-side ' + sideCls + '">' + (tr.side === 'buy' ? 'Buy' : 'Sell') + '</span>' +
          '<span class="dt-amount">' + ugnotToGnot(tr.gnotAmount) + ' GNOT</span>' +
          '<span class="dt-tokens">' + fmtInt(tr.tokenAmount) + ' ' + esc(tr.symbol) + '</span>' +
          '<span class="dt-price">' + fmtPrice(tr.priceMicro) + '</span>' +
          '<span class="dt-meta">block ' + fmtInt(tr.height) + '</span></div>';
      }).join('')
    : '<p class="empty-state">No trades from this address in the last 100 trades on-chain. The registry keeps 100 — older trades are not listed here.</p>';
  el.innerHTML =
    '<div class="explorer-card">' +
      '<div class="explorer-card-head"><div><h3>Address</h3>' +
      '<p class="explorer-hash">' + esc(addr) + '</p></div></div>' +
      '<dl class="explorer-kv">' +
        '<div><dt>GNOT balance</dt><dd>' + (bal == null ? 'Unavailable — the chain read failed.' : ugnotToGnot(bal) + ' GNOT') + '</dd></div>' +
        '<div><dt>Tokens created</dt><dd>' + (tokensLoaded ? fmtInt(created.length) : '—') + '</dd></div>' +
        '<div><dt>Trades (last 100)</dt><dd>' + fmtInt(rows.length) + '</dd></div>' +
      '</dl>' +
      '<h4>Tokens created</h4>' + createdHTML +
      '<h4>Trades</h4>' + tradesHTML +
      '<p class="explorer-links">' +
        '<a href="' + esc(gnoscanAccountURL(addr)) + '" target="_blank" rel="noopener">View address on Gnoscan ↗</a>' +
      '</p>' +
      '<p class="explorer-note">Gnoscan has an account page for this address (linked above); gnoweb has no address pages — balances and history above come straight from the chain.</p>' +
    '</div>';
  wireExplorerResult(el);
}

async function lookupTx(norm) {
  const el = $('explorerResult');
  const body = await rpcJSON('/tx?hash=' + norm.hex);
  if (!body || body.error || !body.result) {
    const raw = body && body.error && body.error.data ? String(body.error.data) : '';
    const msg = raw ? raw.split('.')[0] : 'Transaction not found';
    explorerEmpty('No transaction with hash <code>' + esc(norm.b64) + '</code> on this chain. ' + esc(msg) + '.');
    return;
  }
  const r = body.result;
  const res = r.tx_result || {};
  const base = res.ResponseBase || {};
  const ok = base.Error == null;
  const log = String(base.Log || '').trim();
  let dataText = '';
  if (base.Data) {
    try {
      const decoded = atob(String(base.Data)).trim();
      if (/^[\x20-\x7e\n\r\t]{1,200}$/.test(decoded)) dataText = decoded;
    } catch (_) { /* binary result — not shown */ }
  }
  const events = Array.isArray(base.Events) ? base.Events : [];
  const eventHTML = events.length ? events.slice(0, 8).map((ev) => {
    const type = ev['@type'] || ev.type || 'event';
    if (type === '/bank.TransferEvent') {
      return '<li>Transfer ' + esc(String(ev.coins || '')) + ' · ' + esc(shortAddr(ev.from)) + ' → ' + esc(shortAddr(ev.to)) + '</li>';
    }
    if (type === '/tm.Event' && ev.type === 'Transfer' && Array.isArray(ev.attrs)) {
      const get = (k) => { const a = ev.attrs.find((x) => x.key === k); return a ? String(a.value) : ''; };
      const token = get('token').split('.').pop();
      return '<li>GRC20 transfer ' + esc(fmtWhole(Number(get('value') || 0))) + ' ' + esc(token) + ' · ' + esc(shortAddr(get('from'))) + ' → ' + esc(shortAddr(get('to'))) + '</li>';
    }
    if (type === '/tm.StorageDepositEvent') {
      const pkg = String(ev.pkg_path || '').split('/').pop();
      return '<li>Storage deposit +' + esc(String(ev.bytes_delta || '?')) + ' bytes (' + esc(String(ev.fee_delta || '')) + ') · ' + esc(pkg) + '</li>';
    }
    return '<li>' + esc(type) + (ev.pkg_path ? ' · ' + esc(String(ev.pkg_path).split('/').pop()) : '') + '</li>';
  }).join('') + (events.length > 8 ? '<li>… and ' + (events.length - 8) + ' more event(s).</li>' : '') : '<li>No events recorded.</li>';
  el.innerHTML =
    '<div class="explorer-card">' +
      '<div class="explorer-card-head"><div><h3>Transaction</h3>' +
      '<p class="explorer-hash">' + esc(norm.b64) + '</p>' +
      '<p class="explorer-hash">' + esc(norm.hex) + '</p></div></div>' +
      '<dl class="explorer-kv">' +
        '<div><dt>Status</dt><dd>' + (ok ? 'Success' : 'Failed — ' + esc(String(base.Error || 'error'))) + '</dd></div>' +
        '<div><dt>Block</dt><dd><button type="button" class="link-btn" data-explorer-block="' + esc(String(r.height)) + '">' + fmtInt(Number(r.height)) + '</button></dd></div>' +
        '<div><dt>Index in block</dt><dd>' + fmtInt(Number(r.index)) + '</dd></div>' +
        '<div><dt>Gas wanted</dt><dd>' + fmtInt(Number(res.GasWanted)) + '</dd></div>' +
        '<div><dt>Gas used</dt><dd>' + fmtInt(Number(res.GasUsed)) + '</dd></div>' +
        (log ? '<div><dt>Log</dt><dd>' + esc(log.length > 200 ? log.slice(0, 197) + '…' : log) + '</dd></div>' : '') +
        (dataText ? '<div><dt>Result</dt><dd><code>' + esc(dataText) + '</code></dd></div>' : '') +
      '</dl>' +
      '<p class="explorer-links">' +
        '<a href="' + esc(gnoscanTxURL(norm.hex)) + '" target="_blank" rel="noopener">View on Gnoscan ↗</a>' +
      '</p>' +
      '<h4>Events (' + events.length + ')</h4><ul class="explorer-events">' + eventHTML + '</ul>' +
    '</div>';
  wireExplorerResult(el);
}

async function lookupBlock(height) {
  const el = $('explorerResult');
  const path = height == null ? '/block' : '/block?height=' + height;
  const body = await rpcJSON(path);
  if (!body || body.error || !body.result || !body.result.block) {
    const raw = body && body.error && body.error.data ? String(body.error.data) : '';
    const latestNote = explorerLatestHeight ? ' Latest height is ' + fmtInt(explorerLatestHeight) + '.' : '';
    explorerEmpty(height == null
      ? 'Could not load the latest block. ' + esc(raw.split('.')[0] || 'The chain did not answer.') + '.'
      : 'No block ' + fmtInt(height) + ' on this chain. ' + esc(raw.split('.')[0] || 'Block not found.') + '.' + latestNote);
    return;
  }
  const meta = body.result.block_meta || {};
  const header = body.result.block.header;
  const h = Number(header.height);
  const hash = meta.block_id && meta.block_id.hash ? String(meta.block_id.hash) : '';
  const txs = (body.result.block.data && body.result.block.data.txs) || [];
  const shown = txs.slice(0, 50);
  const hashes = [];
  for (const raw of shown) {
    const hex = await sha256Hex(raw);
    hashes.push(hex ? '0x' + hex : null);
  }
  const txHTML = txs.length ? shown.map((_, i) => {
    const hex = hashes[i];
    return hex
      ? '<li><button type="button" class="link-btn explorer-hash" data-explorer-tx="' + hex + '">' + esc(hex.slice(0, 18)) + '…' + esc(hex.slice(-6)) + '</button> <a href="' + esc(gnoscanTxURL(hex)) + '" target="_blank" rel="noopener">Gnoscan ↗</a></li>'
      : '<li><span class="muted">Tx ' + (i + 1) + ' — hash unavailable in this browser.</span></li>';
  }).join('') + (txs.length > shown.length ? '<li>… and ' + (txs.length - shown.length) + ' more transaction(s).</li>' : '')
    : '<li>No transactions in this block.</li>';
  const prevBtn = h > 1 ? '<button type="button" class="btn btn-ghost btn-sm" data-explorer-block="' + (h - 1) + '">← Block ' + fmtInt(h - 1) + '</button>' : '';
  const nextBtn = explorerLatestHeight && h < explorerLatestHeight ? '<button type="button" class="btn btn-ghost btn-sm" data-explorer-block="' + (h + 1) + '">Block ' + fmtInt(h + 1) + ' →</button>' : '';
  el.innerHTML =
    '<div class="explorer-card">' +
      '<div class="explorer-card-head"><div><h3>Block ' + fmtInt(h) + '</h3>' +
      '<p class="explorer-hash">' + esc(hash) + '</p></div></div>' +
      '<dl class="explorer-kv">' +
        '<div><dt>Time (UTC)</dt><dd>' + esc(new Date(header.time).toUTCString()) + '</dd></div>' +
        '<div><dt>Proposer</dt><dd><code>' + esc(String(header.proposer_address || '—')) + '</code></dd></div>' +
        '<div><dt>Transactions</dt><dd>' + fmtInt(Number(header.num_txs)) + '</dd></div>' +
        '<div><dt>Chain</dt><dd>' + esc(String(header.chain_id || CHAIN_ID)) + '</dd></div>' +
      '</dl>' +
      '<p class="explorer-links">' +
        '<a href="' + esc(gnoscanBlockURL(h)) + '" target="_blank" rel="noopener">View block on Gnoscan ↗</a>' +
      '</p>' +
      '<h4>Transactions</h4><ul class="explorer-events">' + txHTML + '</ul>' +
      '<div class="explorer-actions">' + prevBtn + nextBtn + '</div>' +
    '</div>';
  wireExplorerResult(el);
}

/* Wire the buttons/links inside a rendered explorer result (delegation
 * per render keeps the handlers attached to fresh markup). */
function wireExplorerResult(el) {
  el.querySelectorAll('[data-explorer-open]').forEach((b) => b.addEventListener('click', () => openDetail(b.dataset.explorerOpen)));
  el.querySelectorAll('[data-explorer-creator]').forEach((b) => b.addEventListener('click', () => openCreator(b.dataset.explorerCreator)));
  el.querySelectorAll('[data-explorer-copy]').forEach((b) => b.addEventListener('click', async () => {
    try { await navigator.clipboard.writeText(b.dataset.explorerCopy); showToast('Realm path copied.'); }
    catch (_) { showToast('Copy failed — select the path manually.', true); }
  }));
  el.querySelectorAll('[data-explorer-block]').forEach((b) => b.addEventListener('click', () => {
    $('explorerInput').value = b.dataset.explorerBlock;
    lookupBlock(Number(b.dataset.explorerBlock));
    document.getElementById('explorerResult').scrollIntoView({ behavior: 'smooth', block: 'start' });
  }));
  el.querySelectorAll('[data-explorer-tx]').forEach((b) => b.addEventListener('click', () => {
    const norm = normalizeTxHash(b.dataset.explorerTx);
    if (norm) { $('explorerInput').value = norm.b64; lookupTx(norm); }
    document.getElementById('explorerResult').scrollIntoView({ behavior: 'smooth', block: 'start' });
  }));
}

/* ---------- Explorer: chain strip + recent blocks + directory ---------- */
async function renderExplorerChain() {
  const seq = ++explorerChainSeq;
  // Fetch /status AND /blockchain first, then write the strip and the
  // block list together: a reader must never see a new latest height
  // above a stale first block (or vice versa). On a /blockchain
  // failure the strip still updates and the old block list stays.
  let st = null;
  try { st = await rpcJSON('/status'); } catch (_) { /* strip keeps its previous values */ }
  if (seq !== explorerChainSeq) return; // a newer render started — drop this stale one
  const si = st && st.result && st.result.sync_info;
  const latest = si && Number(si.latest_block_height) > 0 ? Number(si.latest_block_height) : null;
  let metas = null;
  if (latest) {
    try {
      const body = await rpcJSON('/blockchain?minHeight=' + Math.max(1, latest - 7) + '&maxHeight=' + latest);
      if (seq !== explorerChainSeq) return;
      metas = body && body.result && body.result.block_metas;
    } catch (_) { metas = null; }
  }
  if (seq !== explorerChainSeq) return;
  if (st && st.result && st.result.node_info && st.result.node_info.network) {
    $('explorerChain').textContent = String(st.result.node_info.network);
  }
  if (latest) {
    explorerLatestHeight = latest;
    currentHeight = latest;
    $('explorerHeight').textContent = fmtInt(latest);
    $('explorerBlockTime').textContent = si.latest_block_time
      ? new Date(si.latest_block_time).toUTCString() : '—';
  }
  $('explorerTokens').textContent = launchStats ? fmtInt(launchStats.tokens)
    : (tokensLoaded ? fmtInt(tokens.length) : '—');
  const listEl = $('explorerBlocks');
  if (metas && metas.length) {
    listEl.innerHTML = '';
    // /blockchain already returns metas newest-first — do NOT reverse.
    metas.forEach((m) => {
      const hdr = m.header || {};
      /* A div (not a button) so the row can hold a real Gnoscan link —
       * an <a> inside a <button> is invalid HTML. Keyboard behaviour
       * of the old button is kept via role + Enter/Space. */
      const row = document.createElement('div');
      row.className = 'explorer-block-row';
      row.setAttribute('role', 'button');
      row.tabIndex = 0;
      row.innerHTML =
        '<span class="explorer-block-height">#' + fmtInt(Number(hdr.height)) + '</span>' +
        '<span class="explorer-block-meta">' + esc(new Date(hdr.time).toUTCString()) + '</span>' +
        '<span class="explorer-block-meta">' + fmtInt(Number(hdr.num_txs)) + ' tx' + (Number(hdr.num_txs) === 1 ? '' : 's') + '</span>' +
        '<span class="explorer-block-hash">' + esc(String((m.block_id && m.block_id.hash) || '').slice(0, 16)) + '…</span>' +
        '<a href="' + esc(gnoscanBlockURL(hdr.height)) + '" target="_blank" rel="noopener" class="explorer-block-gnoscan">Gnoscan ↗</a>';
      const openBlock = () => {
        $('explorerInput').value = String(hdr.height);
        lookupBlock(Number(hdr.height));
        document.getElementById('explorerResult').scrollIntoView({ behavior: 'smooth', block: 'start' });
      };
      row.addEventListener('click', openBlock);
      row.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); openBlock(); }
      });
      row.querySelector('.explorer-block-gnoscan').addEventListener('click', (e) => e.stopPropagation());
      listEl.appendChild(row);
    });
  } else if (!listEl.querySelector('.explorer-block-row')) {
    listEl.innerHTML = '<p class="muted">Recent blocks unavailable — the chain read failed. Try again later.</p>';
  }
}

function renderExplorerDirectory() {
  const el = $('explorerDirectory');
  if (!tokensLoaded) { el.innerHTML = '<p class="muted">Loading tokens…</p>'; return; }
  if (!tokens.length) { el.innerHTML = '<p class="empty-state">No tokens launched yet.</p>'; return; }
  el.innerHTML = '';
  [...tokens].sort((a, b) => b.createdHeight - a.createdHeight).forEach((tok) => {
    const row = document.createElement('div');
    row.className = 'explorer-dir-row';
    row.innerHTML = tileHTML(tok) +
      '<span class="feed-row-main"><span class="feed-row-name">' + esc(tok.name) + ' <span class="feed-row-sym">' + esc(tok.symbol) + '</span></span>' +
      '<span class="feed-row-sub">Launched block ' + fmtInt(tok.createdHeight) + ' · ' + fmtPrice(tok.priceMicro) + '</span></span>' +
      '<span class="explorer-dir-links">' +
        '<a href="' + esc(gnowebURL(tok.tokenPath)) + '" target="_blank" rel="noopener">Token ↗</a>' +
        '<a href="' + esc(gnowebURL(tok.poolPath)) + '" target="_blank" rel="noopener">Pool ↗</a>' +
        '<a href="' + esc(gnoscanTokenURL(tok.tokenPath)) + '" target="_blank" rel="noopener">Gnoscan ↗</a>' +
        '<button type="button" class="link-btn" data-explorer-open="' + esc(tok.symbol) + '">Open</button>' +
      '</span>';
    row.querySelector('[data-explorer-open]').addEventListener('click', () => openDetail(tok.symbol));
    el.appendChild(row);
  });
}

function renderExplorer() {
  renderExplorerChain();
  renderExplorerDirectory();
}
function openExplorer(query) {
  showView('explorer');
  if (query != null) explorerLookup(query);
}


/* ---------- Network status in header (item 43) ----------
 * Green dot + latest block height while /status answers; red dot +
 * "RPC offline" when it doesn't. Same /status the Explorer strip
 * uses. Updated on every refreshAll (30s) and at boot. */
async function updateNetStatus() {
  const el = $('netStatus');
  const dot = $('netDot');
  const h = $('netHeight');
  try {
    const st = await rpcJSON('/status', 1);
    const si = st && st.result && st.result.sync_info;
    const latest = si && Number(si.latest_block_height);
    if (Number.isFinite(latest) && latest > 0) {
      dot.classList.remove('off');
      el.classList.remove('off');
      h.textContent = 'Block ' + fmtInt(latest);
      const net = st.result.node_info && st.result.node_info.network ? st.result.node_info.network : CHAIN_ID;
      el.title = 'RPC live — latest block ' + fmtInt(latest) + ' · chain ' + net;
      return;
    }
    throw new Error('no height in /status');
  } catch (_) {
    dot.classList.add('off');
    el.classList.add('off');
    h.textContent = 'RPC offline';
    el.title = 'Cannot reach the chain RPC right now — the numbers on this page may be stale.';
  }
}

/* ---------- Analytics (item 44) ----------
 * Launchpad totals from Stats(), full token table, volume bars,
 * and launches grouped by ESTIMATED day (from createdHeight,
 * ~5s/block — labelled as estimated, never exact dates). Trade
 * history is capped at the last 100 trades on-chain, so per-token
 * trade counts/volumes reflect what the registry still returns;
 * Stats() totals are not capped. */
function renderAnalytics() {
  const s = launchStats;
  $('analyticsTokens').textContent = s ? fmtInt(s.tokens) : (tokensLoaded ? fmtInt(tokens.length) : '—');
  $('analyticsTrades').textContent = s ? fmtInt(s.trades) : '—';
  /* Item 49: same USD estimates as the home stats strip (item 47) —
   * GNOT stays, ≈ $X is only an estimate from the mainnet gno-land
   * price, and it hides entirely when the price is unknown. */
  $('analyticsVolume').innerHTML = s ? ugnotToGnot(s.volume) + ' GNOT' + usdHTML(s.volume, true) : '—';
  $('analyticsFees').innerHTML = s ? ugnotToGnot(s.fees) + ' GNOT' + usdHTML(s.fees, true) : '—';
  // Volume bars.
  const barsEl = $('analyticsVolBars');
  if (!tokensLoaded) {
    barsEl.innerHTML = '<p class="empty-state">Couldn’t load tokens from the chain yet.</p>';
  } else if (!tokens.length) {
    barsEl.innerHTML = '<p class="empty-state">No tokens launched yet.</p>';
  } else {
    const maxVol = Math.max(1, ...tokens.map((t) => t.volumeGnot || 0));
    barsEl.innerHTML = '';
    [...tokens].sort((a, b) => (b.volumeGnot || 0) - (a.volumeGnot || 0)).forEach((tok) => {
      const pct = tok.volumeGnot > 0 ? Math.max(2, (tok.volumeGnot / maxVol) * 100) : 0;
      const row = document.createElement('button');
      row.type = 'button';
      row.className = 'vol-bar-row';
      row.innerHTML = `<span class="vol-bar-label">${esc(tok.symbol)}</span>
        <span class="vol-bar-track"><span class="vol-bar-fill" style="width:${pct.toFixed(1)}%"></span></span>
        <span class="vol-bar-value">${ugnotToGnot(tok.volumeGnot || 0)} GNOT</span>`;
      row.addEventListener('click', () => openDetail(tok.symbol));
      barsEl.appendChild(row);
    });
  }
  // Token table.
  const body = $('analyticsTokensBody');
  const foot = $('analyticsTokensFoot');
  if (!tokensLoaded) {
    body.innerHTML = '<tr><td colspan="6" class="empty-state">Couldn’t load tokens from the chain yet.</td></tr>';
    foot.textContent = '';
  } else if (!tokens.length) {
    body.innerHTML = '<tr><td colspan="6" class="empty-state">No tokens launched yet.</td></tr>';
    foot.textContent = '';
  } else {
    body.innerHTML = '';
    [...tokens].sort((a, b) => (b.volumeGnot || 0) - (a.volumeGnot || 0)).forEach((tok) => {
      const tr = document.createElement('tr');
      tr.innerHTML = `<td><button type="button" class="link-btn" data-open="${esc(tok.symbol)}">${esc(tok.name)} (${esc(tok.symbol)})</button></td>
        <td>${fmtPrice(tok.priceMicro)} ${usdPriceHTML(tok.priceMicro)}</td>
        <td>${fmtAmount(tok.marketCapUgnot)}${usdHTML(tok.marketCapUgnot)}</td>
        <td>${fmtInt(tok.trades)}</td>
        <td>${ugnotToGnot(tok.volumeGnot || 0)} GNOT${usdHTML(tok.volumeGnot || 0)}</td>
        <td>${fmtInt(tok.traders)}</td>`;
      tr.querySelector('[data-open]').addEventListener('click', () => openDetail(tok.symbol));
      body.appendChild(tr);
    });
    foot.textContent = s
      ? `${fmtInt(s.tokens)} tokens · ${fmtInt(s.trades)} trades · ${ugnotToGnot(s.volume)} GNOT volume${usdText(s.volume)} · ${ugnotToGnot(s.fees)} GNOT fees collected${usdText(s.fees)}.`
      : '';
  }
  // Launches by estimated day.
  const listEl = $('analyticsLaunches');
  if (!tokensLoaded) {
    listEl.innerHTML = '<p class="empty-state">Couldn’t load tokens from the chain yet.</p>';
  } else if (!tokens.length) {
    listEl.innerHTML = '<p class="empty-state">No tokens launched yet.</p>';
  } else {
    const byDay = new Map();
    [...tokens].sort((a, b) => b.createdHeight - a.createdHeight).forEach((tok) => {
      const day = estLaunchDate(tok.createdHeight);
      if (!byDay.has(day)) byDay.set(day, []);
      byDay.get(day).push(tok);
    });
    listEl.innerHTML = '';
    [...byDay.entries()].sort((a, b) => (a[0] < b[0] ? 1 : -1)).forEach(([day, list]) => {
      const group = document.createElement('div');
      group.className = 'analytics-day';
      group.innerHTML = `<div class="analytics-day-head">${esc(day)} (est.) — ${list.length} launch${list.length === 1 ? '' : 'es'}</div>`;
      list.forEach((tok) => {
        const row = document.createElement('button');
        row.type = 'button';
        row.className = 'leader-row analytics-launch-row';
        row.innerHTML = `${tileHTML(tok)}
          <span class="leader-main"><span class="leader-addr">${esc(tok.name)} <span class="feed-row-sym">${esc(tok.symbol)}</span></span>
          <span class="leader-sub">Block ${fmtInt(tok.createdHeight)} · ${estAgeText(tok.createdHeight)}</span></span>
          <span class="leader-stat"><strong>${fmtAmount(tok.marketCapUgnot)}</strong><span>market cap</span></span>`;
        row.addEventListener('click', () => openDetail(tok.symbol));
        group.appendChild(row);
      });
      listEl.appendChild(group);
    });
  }
}
/* Estimated launch calendar date from a block height: now minus
 * (currentHeight - height) blocks at ~5s/block. An ESTIMATE — the
 * real average block time is closer to ~3.3s, so the date can be
 * hours off; callers must label it "(est.)". Returns YYYY-MM-DD
 * in UTC, or 'unknown' when the height is not usable. */
function estLaunchDate(height) {
  if (!Number.isFinite(height)) return 'unknown';
  if (currentHeight == null) return 'unknown';
  const ms = Date.now() - Math.max(0, (currentHeight - height)) * BLOCK_SECONDS * 1000;
  const d = new Date(ms);
  return d.getUTCFullYear() + '-' + String(d.getUTCMonth() + 1).padStart(2, '0') + '-' + String(d.getUTCDate()).padStart(2, '0');
}

function showView(name) {
  currentViewName = name;
  ['Launches', 'Activity', 'Launch', 'Success', 'Creator', 'Trader', 'Compare', 'Explorer', 'Analytics'].forEach((v) => {
    $('view' + v).classList.toggle('hidden', v.toLowerCase() !== name);
  });
  window.scrollTo({ top: 0 });
  if (name === 'activity') renderActivity();
  if (name === 'launch') { renderRequests(); renderMyLaunches(); }
  if (name === 'creator' && currentCreator) renderCreatorPage(currentCreator);
  if (name === 'trader' && currentTrader) renderTraderPage(currentTrader);
  if (name === 'compare') renderComparePage();
  if (name === 'explorer') renderExplorer();
  if (name === 'analytics') renderAnalytics();
}

$('brandHome').addEventListener('click', (e) => { e.preventDefault(); showView('launches'); });
$('creatorBackBtn').addEventListener('click', () => showView('launches'));
$('traderBackBtn').addEventListener('click', () => showView(traderBackView || 'activity'));
$('compareBackBtn').addEventListener('click', () => showView('launches'));
$('compareGoBtn').addEventListener('click', () => {
  if (compareSet.size < 2) { showToast('Pick at least 2 tokens to compare.', true); return; }
  showView('compare');
});
$('compareClearBtn').addEventListener('click', () => {
  compareSet.clear();
  syncCompareCheckboxes();
  renderCompareBar();
  if (currentViewName === 'compare') renderComparePage();
});
$('detailCreatorBtn').addEventListener('click', () => {
  const tok = findToken(currentDetailSymbol);
  if (tok) openCreator(tok.creator);
});
$('linkTwitter').addEventListener('click', () => showToast('Xanpad’s X account isn’t set up yet — check back soon.'));
$('linkTelegram').addEventListener('click', () => showToast('Xanpad’s Telegram isn’t set up yet — check back soon.'));
$('linkSupport').addEventListener('click', () => showToast('Support: ask in the Xanpad Telegram once it exists, or file a launch request below.'));
$('linkHow').addEventListener('click', () => { showView('launches'); document.querySelector('.how-strip').scrollIntoView({ behavior: 'smooth' }); });
$('heroLaunchBtn').addEventListener('click', () => showView('launch'));
$('heroExploreBtn').addEventListener('click', () => { showView('launches'); document.querySelector('.feed-head').scrollIntoView({ behavior: 'smooth' }); });
$('seeAllBtn').addEventListener('click', () => { showView('launches'); document.querySelector('.feed-head').scrollIntoView({ behavior: 'smooth' }); });
$('successGoLaunches').addEventListener('click', () => showView('launches'));
$('successGoLaunch').addEventListener('click', () => showView('launch'));
$('moreOptionsLink').addEventListener('click', () => {
  const body = $('moreOptions');
  const hidden = body.classList.toggle('hidden');
  $('moreOptionsLink').textContent = hidden ? 'show more options' : 'show fewer options';
});
$('connectBtn').addEventListener('click', connectWallet);
$('refreshBtn').addEventListener('click', refreshAll);
$('detailCloseBtn').addEventListener('click', closeDetail);
$('detailModal').addEventListener('click', (e) => { if (e.target === $('detailModal')) closeDetail(); });
document.addEventListener('keydown', (e) => { if (e.key === 'Escape') { closeDetail(); closeOnboarding(); } });
$('buyAmount').addEventListener('input', updateBuyQuote);
$('buyAmount').addEventListener('input', () => {
  // A hand-typed amount is no longer a preset.
  document.querySelectorAll('.quick-buy-btn').forEach((x) => x.classList.remove('active'));
});
document.querySelectorAll('.quick-buy-btn').forEach((b) => b.addEventListener('click', () => {
  $('buyAmount').value = b.dataset.qb;
  document.querySelectorAll('.quick-buy-btn').forEach((x) => x.classList.toggle('active', x === b));
  updateBuyQuote();
}));
$('sellAmount').addEventListener('input', updateSellQuote);
$('buyBtn').addEventListener('click', buyToken);
$('sellBtn').addEventListener('click', sellToken);

/* ---------- Group B wiring ---------- */
// Slippage presets (both columns share one setting) + custom inputs.
document.querySelectorAll('[data-slip]').forEach((b) => b.addEventListener('click', () => {
  setSlippage(Number(b.dataset.slip));
}));
['buySlipCustom', 'sellSlipCustom'].forEach((id) => {
  $(id).addEventListener('change', () => {
    const v = Number($(id).value);
    if (!Number.isFinite(v) || v < 0 || v > 50) {
      showToast('Slippage must be between 0% and 50%.', true);
      $(id).value = [0.5, 1, 2].includes(slippagePct) ? '' : String(slippagePct);
      return;
    }
    setSlippage(v);
  });
});
$('buyMaxBtn').addEventListener('click', buyMax);
$('sellAllBtn').addEventListener('click', sellAll);
// Bonding-curve visualizer: slider and number input stay in sync.
$('vizSlider').addEventListener('input', () => {
  $('vizAmount').value = $('vizSlider').value;
  scheduleVizUpdate();
});
$('vizAmount').addEventListener('input', () => {
  const v = Number($('vizAmount').value);
  if (Number.isFinite(v)) $('vizSlider').value = String(Math.min(20, Math.max(0.1, v)));
  scheduleVizUpdate();
});
$('vizBuyBtn').addEventListener('click', () => {
  const v = Number($('vizAmount').value);
  if (!Number.isFinite(v) || v <= 0) { showToast('Enter a buy size first.', true); return; }
  $('buyAmount').value = String(v);
  document.querySelectorAll('.quick-buy-btn').forEach((x) => x.classList.remove('active'));
  updateBuyQuote();
  $('buyAmount').focus();
});
// Price alerts.
$('alertSetBtn').addEventListener('click', setAlert);
// Trade notifications toggle (Activity header), OFF by default.
$('tradeNotifyToggle').checked = tradeNotifyOn;
$('tradeNotifyToggle').addEventListener('change', () => {
  tradeNotifyOn = $('tradeNotifyToggle').checked;
  try { localStorage.setItem(TRADE_NOTIFY_KEY, tradeNotifyOn ? '1' : '0'); } catch (_) { /* ignore */ }
  if (tradeNotifyOn) {
    // Establish the baseline silently: trades already on-chain are not "new".
    lastSeenTradeKey = trades.length ? tradeKey(trades[0]) : null;
    showToast('Trade notifications on — you will get a toast (and a short beep) when a new trade lands.');
  }
});
// Activity filters: side buttons + per-token dropdown + My trades.
document.querySelectorAll('[data-side]').forEach((b) => b.addEventListener('click', () => {
  activitySide = b.dataset.side;
  document.querySelectorAll('[data-side]').forEach((x) => x.classList.toggle('active', x === b));
  renderActivity();
}));
$('activityTokenFilter').addEventListener('change', () => {
  activityToken = $('activityTokenFilter').value;
  renderActivity();
});
$('myTradesToggle').addEventListener('click', () => {
  myTradesOnly = !myTradesOnly;
  $('myTradesToggle').classList.toggle('active', myTradesOnly);
  $('myTradesToggle').setAttribute('aria-pressed', String(myTradesOnly));
  renderActivity();
});
$('claimBtn').addEventListener('click', claimFees);
$('copyLinkBtn').addEventListener('click', copyTokenLink);
$('copyTokenPathBtn').addEventListener('click', copyTokenPath);
/* ---------- Group D wiring ---------- */
$('shareCardBtn').addEventListener('click', () => {
  const tok = findToken(currentDetailSymbol);
  if (tok) shareTokenCard(tok);
});
$('embedBtn').addEventListener('click', copyEmbedSnippet);
$('shareTradeBtn').addEventListener('click', () => shareTradeReceipt(lastTrade));
$('tradeShareDismissBtn').addEventListener('click', hideTradeShareBox);
$('installBtn').addEventListener('click', installApp);
/* ---------- Group E wiring ---------- */
$('onboardHelpBtn').addEventListener('click', () => openOnboarding(0));
$('onboardNextBtn').addEventListener('click', () => {
  if (onboardStep === ONBOARD_STEPS.length - 1) closeOnboarding();
  else { onboardStep += 1; renderOnboardStep(); }
});
$('onboardBackBtn').addEventListener('click', () => {
  if (onboardStep > 0) { onboardStep -= 1; renderOnboardStep(); }
});
$('onboardSkipBtn').addEventListener('click', closeOnboarding);
$('onboardCloseBtn').addEventListener('click', closeOnboarding);
$('onboardBackdrop').addEventListener('click', closeOnboarding);
$('commentPostBtn').addEventListener('click', postComment);
$('commentsRefreshBtn').addEventListener('click', () => {
  const tok = findToken(currentDetailSymbol);
  if (tok) loadComments(tok.symbol);
});
$('tradesCsvBtn').addEventListener('click', downloadTradesCSV);
$('holdingsCsvBtn').addEventListener('click', downloadHoldingsCSV);
$('linkApiDocs').addEventListener('click', () => { location.href = 'docs.html'; });
/* ---------- Explorer wiring (item 39) ---------- */
$('linkExplorer').addEventListener('click', () => openExplorer());
$('linkAnalytics').addEventListener('click', () => showView('analytics'));
$('analyticsBackBtn').addEventListener('click', () => showView('launches'));
$('explorerBackBtn').addEventListener('click', () => showView('launches'));
$('explorerSearchBtn').addEventListener('click', () => explorerLookup($('explorerInput').value));
$('explorerInput').addEventListener('keydown', (e) => {
  if (e.key === 'Enter') { e.preventDefault(); explorerLookup($('explorerInput').value); }
});
document.querySelectorAll('.explorer-chip').forEach((b) => b.addEventListener('click', () => explorerLookup(b.dataset.explore)));
$('claimPlatformBtn').addEventListener('click', claimPlatformFees);
$('claimAllBtn').addEventListener('click', claimAllCreatorFees);
$('launchForm').addEventListener('submit', launchToken);
$('launchImageFile').addEventListener('change', (e) => handleImageFile(e.target.files[0]));
$('removeImageBtn').addEventListener('click', clearUploadedImage);
$('launchImageUrl').addEventListener('input', () => {
  // Live preview for a pasted URL — only when nothing was uploaded.
  if (uploadedImageURL) return;
  const u = $('launchImageUrl').value.trim();
  showImagePreview(isValidImageURL(u) && u ? u : '');
});
function updateSearchClear() {
  $('searchClearBtn').classList.toggle('hidden', !$('searchInput').value);
}
$('searchInput').addEventListener('input', () => { updateSearchClear(); renderGrid(); });
$('searchClearBtn').addEventListener('click', () => {
  $('searchInput').value = '';
  updateSearchClear();
  renderGrid();
  $('searchInput').focus();
});
$('favToggle').addEventListener('click', () => {
  favOnly = !favOnly;
  $('favToggle').classList.toggle('active', favOnly);
  $('favToggle').setAttribute('aria-pressed', String(favOnly));
  renderGrid();
});
$('sortSelect').addEventListener('change', renderGrid);

/* ---------- boot ---------- */
$('rpcLabel').textContent = 'RPC: ' + RPC;
refreshAll();
restoreWallet(); // fire-and-forget: restores the Adena session without blocking the chain load
setInterval(refreshAll, 30000);
refreshGnotUsd(); // item 47: CoinGecko mainnet GNOT price for USD estimates
setInterval(refreshGnotUsd, USD_REFRESH_MS); // every 5 min, never every 30s (rate limit)

// Deep link: ?token=<symbol> opens the token detail once loaded.
const bootToken = (params.get('token') || '').toUpperCase();
if (bootToken) {
  const tryOpen = () => {
    if (findToken(bootToken)) {
      openDetail(bootToken);
      return true;
    }
    return false;
  };
  if (!tryOpen()) {
    const iv = setInterval(() => { if (tryOpen()) clearInterval(iv); }, 500);
    setTimeout(() => clearInterval(iv), 10000);
  }
}

// Deep link: ?view=activity|launch|launches|success|explorer|analytics opens that view on load
// (also used to screenshot the Activity feed, launch form and success screen).
const bootView = params.get('view');
if (bootView === 'activity' || bootView === 'launch' || bootView === 'launches' || bootView === 'success' || bootView === 'explorer' || bootView === 'analytics') {
  showView(bootView);
}

// Deep link: ?explore=<query> opens the Explorer with a lookup.
// Waits for the token list like the ?token= boot does, then runs the
// lookup even if the list never loads (tx/block lookups don't need it).
const bootExplore = (params.get('explore') || '').trim();
if (bootExplore) {
  if (bootView !== 'explorer') showView('explorer');
  const tryExplore = () => { if (tokensLoaded) { openExplorer(bootExplore); return true; } return false; };
  if (!tryExplore()) {
    const iv = setInterval(() => { if (tryExplore()) clearInterval(iv); }, 500);
    setTimeout(() => { clearInterval(iv); openExplorer(bootExplore); }, 10000);
  }
}

// First-visit onboarding tour (item 14): shown once per browser, after
// the first load settles. Skipped on deep links (?token / ?view) so the
// tour never fights a link the user followed on purpose.
if (!bootToken && !bootView && !bootExplore) {
  setTimeout(maybeShowOnboarding, 1500);
}
