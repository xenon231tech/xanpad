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
const CREATE_FEE_UGNOT = 15000000; // 15 GNOT
const UNIT = 1000000; // base units per whole token (6 decimals)

const params = new URLSearchParams(location.search);
const RPC = params.get('rpc') || DEFAULT_RPC;

let account = null; // { address, coins, chainId } from Adena
let tokens = [];    // parsed GetToken/ListTokens rows, keyed by symbol
let trades = [];    // parsed RecentTrades rows, newest first
let requests = [];  // parsed ListRequests rows (pending only)
let tokensLoaded = false; // true once a chain read has confirmed the list (even when empty)
let launchStats = null; // { tokens, trades, volume, fees }
let currentDetailSymbol = null;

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
  setStatus('Loading…');
  try {
    let count = 0;
    try {
      const [n] = intsIn(await qeval(`${REGISTRY}.TokenCount()`));
      count = Number.isFinite(n) ? n : 0;
    } catch (e) {
      // Never clobber the last good list on a failed read: a flaky RPC
      // used to empty the feed and print "No tokens launched yet" while
      // the hero still showed tokens — a false empty state.
      setStatus(friendlyChainError(e), true);
      renderHeroStats();
      renderGrid();
      renderActivity();
      renderTicker();
      renderTrending();
      renderRequests();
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
    } catch (_) { requests = []; }
    renderHeroStats();
    renderGrid();
    renderActivity();
    renderTicker();
    renderTrending();
    renderRequests();
    updatePlatformFees(); // deployer-only footer line; no-op for others
    setStatus(tokens.length
      ? `${tokens.length} token${tokens.length === 1 ? '' : 's'} loaded from the chain.`
      : 'No tokens launched yet — file the first launch request below.');
    if (currentDetailSymbol) openDetail(currentDetailSymbol, true);
  } catch (e) {
    setStatus(friendlyChainError(e), true);
    renderGrid();
    renderActivity();
    renderTicker();
    renderTrending();
    renderRequests();
  }
}

/* ---------- hero stats ---------- */
function renderHeroStats() {
  $('statTokens').textContent = launchStats ? fmtInt(launchStats.tokens) : '—';
  $('statTrades').textContent = launchStats ? fmtInt(launchStats.trades) : '—';
  $('statVolume').textContent = launchStats ? ugnotToGnot(launchStats.volume) + ' GNOT' : '—';
  $('statFees').textContent = launchStats ? ugnotToGnot(launchStats.fees) + ' GNOT' : '—';
}

/* ---------- launches grid ---------- */
function filteredTokens() {
  const q = ($('searchInput').value || '').trim().toLowerCase();
  const sort = $('sortSelect').value;
  let list = tokens.filter((t) => !q || t.name.toLowerCase().includes(q) || t.symbol.toLowerCase().includes(q));
  if (sort === 'mcap') list = [...list].sort((a, b) => b.marketCapUgnot - a.marketCapUgnot);
  else if (sort === 'price') list = [...list].sort((a, b) => b.priceMicro - a.priceMicro);
  else if (sort === 'trades') list = [...list].sort((a, b) => b.trades - a.trades);
  return list; // 'newest' is the ListTokens order already
}

function renderGrid() {
  const grid = $('tokenGrid');
  const list = filteredTokens();
  $('gridCount').textContent = !tokensLoaded
    ? 'Couldn’t load launches.'
    : tokens.length
      ? `Showing ${list.length} of ${tokens.length} token${tokens.length === 1 ? '' : 's'}`
      : 'No tokens launched yet.';
  if (!tokensLoaded) {
    grid.innerHTML = '<p class="empty-state">Couldn’t load launches from the chain — the testnet RPC is having a moment. Your tokens are safe; <button type="button" class="link-btn" onclick="refreshAll()">tap to try again</button>.</p>';
    return;
  }
  if (!tokens.length) {
    grid.innerHTML = '<p class="empty-state">No tokens launched yet. File the first launch request — it takes one click and 15 GNOT, and your token and pool deploy automatically within minutes.</p>';
    return;
  }
  if (!list.length) {
    grid.innerHTML = '<p class="empty-state">No launches match that search. Try a different name or symbol.</p>';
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

/* ---------- Caramel token card ----------
 * Image on top (token image, gradient letter tile underneath as the
 * fallback), rank pill top-right on Top 4 cards, title, "Owned By"
 * row with a round avatar, "Current Bid" (the live curve price),
 * market-cap / trades / change meta, sparkline, description, and two
 * small actions: Buy Coin (opens the modal on the buy box) and View
 * History (opens the modal on the price-history chart). */
function tokenCardHTML(tok, rank) {
  const pct = changePct(tok);
  const creatorInitial = (tok.creator || '?').replace(/^g1/, '').charAt(0).toUpperCase() || '?';
  return `
    <div class="card-image">
      ${tileHTML(tok)}
      ${rank ? `<span class="card-rank">#${rank}</span>` : ''}
    </div>
    <div class="card-title">${esc(tok.name)}</div>
    <div class="card-owned"><span class="mini-avatar">${esc(creatorInitial)}</span>Owned By <code>${shortAddr(tok.creator)}</code></div>
    <div class="card-bid">Current Bid<strong>${fmtPrice(tok.priceMicro)}</strong></div>
    <div class="card-meta"><span>MC <strong>${ugnotToGnot(tok.marketCapUgnot)} GNOT</strong></span><span>Trades <strong>${fmtInt(tok.trades)}</strong></span><span>${fmtChange(pct)}</span></div>
    <div class="card-spark">${sparklineSVG(tok.history, 260, 36)}</div>
    <p class="card-desc">${esc(tok.description || 'No description.')}</p>
    <div class="card-actions">
      <button type="button" class="card-buy" data-buy="${esc(tok.symbol)}">◈ Buy Coin</button>
      <button type="button" class="card-history" data-history="${esc(tok.symbol)}">◷ View History</button>
    </div>`;
}
function wireCardButtons(card, tok) {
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

/* ---------- activity: real trade feed ---------- */
/* RecentTrades() from the registry — every buy/sell, newest first. */
function renderActivity() {
  const body = $('activityBody');
  if (!tokensLoaded) {
    body.innerHTML = '<tr><td colspan="7" class="empty-state">Couldn’t load activity from the chain yet — the testnet RPC is having a moment. Try again in a bit.</td></tr>';
    $('activityFoot').textContent = '';
    return;
  }
  if (!trades.length) {
    body.innerHTML = '<tr><td colspan="7" class="empty-state">No trades yet. When the first token launches and trades, it will appear here.</td></tr>';
    $('activityFoot').textContent = launchStats
      ? `${launchStats.tokens} tokens · ${launchStats.trades} trades · ${ugnotToGnot(launchStats.volume)} GNOT volume · ${ugnotToGnot(launchStats.fees)} GNOT fees collected (1% per trade).`
      : '';
    return;
  }
  body.innerHTML = '';
  trades.forEach((tr) => {
    const tok = findToken(tr.symbol);
    const row = document.createElement('tr');
    const sideCls = tr.side === 'buy' ? 'up' : 'down';
    row.innerHTML = `
      <td><code>${shortAddr(tr.trader)}</code></td>
      <td><strong>${tok ? esc(tok.name) : esc(tr.symbol)}</strong> <span style="color:var(--faint)">${esc(tr.symbol)}</span></td>
      <td><span class="trade-side ${sideCls}">${tr.side === 'buy' ? 'Buy' : 'Sell'}</span></td>
      <td>${ugnotToGnot(tr.gnotAmount)} GNOT</td>
      <td>${fmtInt(tr.tokenAmount)}</td>
      <td>${fmtPrice(tr.priceMicro)}</td>
      <td>${fmtInt(tr.height)}</td>`;
    row.style.cursor = 'pointer';
    row.addEventListener('click', () => openDetail(tr.symbol));
    body.appendChild(row);
  });
  $('activityFoot').textContent = launchStats
    ? `${launchStats.tokens} tokens · ${launchStats.trades} trades · ${ugnotToGnot(launchStats.volume)} GNOT volume · ${ugnotToGnot(launchStats.fees)} GNOT fees collected (1% per trade).`
    : '';
}

/* ---------- token detail ---------- */
async function openDetail(symbol, keepOpen) {
  const tok = findToken(symbol);
  if (!tok) return;
  currentDetailSymbol = tok.symbol;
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
  $('detailPrice').textContent = fmtPrice(tok.priceMicro);
  $('detailMcap').textContent = ugnotToGnot(tok.marketCapUgnot) + ' GNOT';
  $('detailPool').textContent = ugnotToGnot(tok.poolGnot) + ' GNOT';
  $('detailTraders').textContent = fmtInt(tok.traders);
  $('detailTrades').textContent = fmtInt(tok.trades);
  $('detailVolume').textContent = ugnotToGnot(tok.volumeGnot) + ' GNOT';
  const pct = changePct(tok);
  $('detailChange').innerHTML = pct == null ? '' : '(' + fmtChange(pct) + ' since launch)';
  $('detailChart').innerHTML = sparklineSVG(tok.history, 620, 120, '#73e0a9') ||
    '<p class="muted">No price data yet.</p>';
  $('detailHistoryNote').textContent = tok.history.length < 2
    ? 'Only the launch price so far — buy or sell to move the price.'
    : `${tok.history.length} price points on-chain (launch to latest trade).`;
  $('detailTokenPath').textContent = tok.tokenPath;
  $('detailPoolPath').textContent = tok.poolPath;
  $('detailStatus').textContent = '';
  $('detailStatus').className = 'form-status';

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
  if (!keepOpen) {
    $('detailModal').classList.remove('hidden');
    document.body.style.overflow = 'hidden';
  }
}
function closeDetail() {
  $('detailModal').classList.add('hidden');
  document.body.style.overflow = '';
  currentDetailSymbol = null;
  try {
    const u = new URL(location.href);
    u.searchParams.delete('token');
    history.replaceState(null, '', u.pathname + (u.search ? u.search : ''));
  } catch (_) { /* ignore */ }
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
    $('buyQuote').innerHTML = `You get <strong>${fmtInt(out)} ${esc(tok.symbol)}</strong> · fee ${fmtAmount(fee)} (1%).`;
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
      $('sellQuote').innerHTML = `You get <strong>${fmtAmount(net)}</strong> · fee ${fmtAmount(fee)} (1%).`;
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
    minOut = String(Math.floor(out * 0.99));
  } catch (_) { /* minOut stays 0: the pool still enforces the curve */ }
  $('detailStatus').textContent = 'Buying… confirm in Adena.';
  $('detailStatus').className = 'form-status';
  await runTx('Buy ' + tok.symbol, () => [tok.poolPath, 'Buy', [minOut], ugnot, GAS_TRADE]);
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
    minOut = String(Math.floor(net * 0.99));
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

/* ---------- views ---------- */
function showView(name) {
  ['Launches', 'Activity', 'Launch', 'Success'].forEach((v) => {
    $('view' + v).classList.toggle('hidden', v.toLowerCase() !== name);
  });
  window.scrollTo({ top: 0 });
  if (name === 'activity') renderActivity();
  if (name === 'launch') renderRequests();
}

$('brandHome').addEventListener('click', (e) => { e.preventDefault(); showView('launches'); });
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
document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeDetail(); });
$('buyAmount').addEventListener('input', updateBuyQuote);
$('sellAmount').addEventListener('input', updateSellQuote);
$('buyBtn').addEventListener('click', buyToken);
$('sellBtn').addEventListener('click', sellToken);
$('claimBtn').addEventListener('click', claimFees);
$('copyLinkBtn').addEventListener('click', copyTokenLink);
$('copyTokenPathBtn').addEventListener('click', copyTokenPath);
$('claimPlatformBtn').addEventListener('click', claimPlatformFees);
$('launchForm').addEventListener('submit', launchToken);
$('launchImageFile').addEventListener('change', (e) => handleImageFile(e.target.files[0]));
$('removeImageBtn').addEventListener('click', clearUploadedImage);
$('launchImageUrl').addEventListener('input', () => {
  // Live preview for a pasted URL — only when nothing was uploaded.
  if (uploadedImageURL) return;
  const u = $('launchImageUrl').value.trim();
  showImagePreview(isValidImageURL(u) && u ? u : '');
});
$('searchInput').addEventListener('input', renderGrid);
$('sortSelect').addEventListener('change', renderGrid);

/* ---------- boot ---------- */
$('rpcLabel').textContent = 'RPC: ' + RPC;
refreshAll();
restoreWallet(); // fire-and-forget: restores the Adena session without blocking the chain load
setInterval(refreshAll, 30000);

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

// Deep link: ?view=activity|launch|launches|success opens that view on load
// (also used to screenshot the Activity feed, launch form and success screen).
const bootView = params.get('view');
if (bootView === 'activity' || bootView === 'launch' || bootView === 'launches' || bootView === 'success') {
  showView(bootView);
}
