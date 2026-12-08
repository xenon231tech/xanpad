// GET /api/og?token=X — Open Graph preview page for one token.
//
// Why this exists: the site is static files, so index.html can only carry
// generic meta tags. Link unfurlers (X, Telegram, Discord, Slack) fetch a
// URL and read its <meta property="og:*"> tags without running JS, so a
// ?token=X link shared from the static page would show the generic card.
// This function reads the token live from the chain (qeval GetToken) at
// request time and returns a minimal HTML page with the token's real name,
// image, price and market cap in the OG tags, plus a meta refresh + JS
// redirect so a human who lands here ends up on the real app.
//
// vercel.json rewrites /?token=X to here ONLY for crawler user-agents, so
// human visitors never see this page. VERIFIED LIMIT (8 Dec 2026, four
// production deploys): that rewrite does NOT fire on this static
// file-upload deployment — Vercel serves the existing static index.html
// before evaluating a has-conditioned rewrite on / (the same has
// conditions were verified to fire on paths with no static file, so the
// function and the conditions are correct; the root path is the blocker).
// The function therefore also works standalone as the share URL
// /api/og?token=X for any client, and that URL is what the site's docs
// recommend for sharing.
//
// If the chain read fails (flaky testnet RPC) or the token does not exist,
// it falls back to the generic Xanpad meta — never a fake token card.
// No numbers are ever invented: every figure comes from GetToken.
const REGISTRY = 'gno.land/r/g1wxpdsh7kt77eg4pm4wc2jx9lm5q5afnx6y053r/xanpad_registry_v2';
const RPC = 'https://rpc.latest.testnets.gno.land:443';
const SITE = 'https://xanpad-xenon231techs-projects.vercel.app';
const GENERIC = {
  title: 'Xanpad — Launch a real GRC20 memecoin on Gno.land',
  description: 'Xanpad is a bonding-curve memecoin launchpad on Gno.land (Onyx testnet). Every launched token is a real GRC20 coin with its own bonding-curve pool. Testnet play money only.',
  image: SITE + '/assets/logo.png',
};

function esc(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

/* qeval renders a returned string as ("..." string) with Go escapes —
 * same unwrap as the frontend (see app.js unwrapQevalString). */
function unwrapQevalString(s) {
  let out = String(s || '').trim();
  if (out.startsWith('("') && out.endsWith('" string)')) out = out.slice(2, -9);
  const BS = '\u0000';
  return out
    .replace(/\\\\/g, BS)
    .replace(/\\n/g, '\n')
    .replace(/\\"/g, '"')
    .replace(/\\t/g, '\t')
    .replace(new RegExp(BS, 'g'), '\\');
}

async function qeval(expr, timeoutMs) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs || 8000);
  try {
    const data = encodeURIComponent(Buffer.from(expr).toString('base64'));
    const res = await fetch(`${RPC}/abci_query?path=vm/qeval&data=${data}`, { signal: ctrl.signal });
    if (!res.ok) throw new Error('RPC HTTP ' + res.status);
    const json = await res.json();
    const r = json.result && json.result.response;
    if (!r) throw new Error('bad RPC response');
    if (r.ResponseBase && r.ResponseBase.Error) throw new Error('qeval error: ' + (r.ResponseBase.Log || 'unknown'));
    const raw = r.ResponseBase ? r.ResponseBase.Data : r.Data;
    return Buffer.from(raw || '', 'base64').toString('utf8');
  } finally {
    clearTimeout(timer);
  }
}

/* GetToken field order (17 fields, see realm formatToken):
 * symbol|name|description|creator|createdHeight|poolGnot|tokenReserve|
 * priceMicro|marketCapUgnot|trades|volumeGnot|traders|creatorFees|
 * priceHistoryCSV|imageURL|tokenPath|poolPath */
function parseToken(line) {
  const f = String(line || '').split('|');
  if (f.length < 17) return null;
  const history = f[13] ? f[13].split(',').map(Number).filter((n) => Number.isFinite(n)) : [];
  return {
    symbol: f[0], name: f[1], description: f[2],
    priceMicro: Number(f[7]), marketCapUgnot: Number(f[8]),
    trades: Number(f[9]), volumeGnot: Number(f[10]), traders: Number(f[11]),
    history,
    imageURL: (f[14] || '').trim(),
  };
}

function ogPage(meta, redirectUrl) {
  return '<!DOCTYPE html>\n<html lang="en">\n<head>\n<meta charset="utf-8">\n' +
    '<title>' + esc(meta.title) + '</title>\n' +
    '<meta name="description" content="' + esc(meta.description) + '">\n' +
    '<meta property="og:title" content="' + esc(meta.title) + '">\n' +
    '<meta property="og:description" content="' + esc(meta.description) + '">\n' +
    '<meta property="og:type" content="website">\n' +
    '<meta property="og:url" content="' + esc(redirectUrl) + '">\n' +
    '<meta property="og:image" content="' + esc(meta.image) + '">\n' +
    '<meta name="twitter:card" content="summary_large_image">\n' +
    '<meta name="twitter:title" content="' + esc(meta.title) + '">\n' +
    '<meta name="twitter:description" content="' + esc(meta.description) + '">\n' +
    '<meta name="twitter:image" content="' + esc(meta.image) + '">\n' +
    '<meta http-equiv="refresh" content="0; url=' + esc(redirectUrl) + '">\n' +
    '<script>location.replace(' + JSON.stringify(redirectUrl) + ');</script>\n' +
    '</head>\n<body style="background:#1e1e1e;color:#fff;font-family:sans-serif;padding:32px">' +
    '<p>Redirecting to <a style="color:#73e0a9" href="' + esc(redirectUrl) + '">' + esc(redirectUrl) + '</a>…</p>\n' +
    '</body>\n</html>\n';
}

module.exports = async (req, res) => {
  const symbol = ((req.query && req.query.token) || '').toString().trim().toUpperCase();
  const appUrl = symbol ? SITE + '/?token=' + encodeURIComponent(symbol) : SITE + '/';
  if (!symbol || !/^[A-Z0-9]{1,8}$/.test(symbol)) {
    res.status(200).setHeader('Content-Type', 'text/html; charset=utf-8');
    res.send(ogPage(GENERIC, appUrl));
    return;
  }
  try {
    const raw = unwrapQevalString(await qeval(`${REGISTRY}.GetToken("${symbol}")`));
    const tok = parseToken(raw);
    if (!tok || tok.symbol !== symbol) throw new Error('token not found');
    const price = (tok.priceMicro / 1e6).toFixed(4) + ' ugnot';
    const mc = (tok.marketCapUgnot / 1e6).toLocaleString('en-US') + ' GNOT';
    let change = '';
    if (tok.history.length >= 2 && tok.history[0]) {
      const pct = ((tok.history[tok.history.length - 1] - tok.history[0]) / tok.history[0]) * 100;
      change = ' · ' + (pct >= 0 ? '+' : '') + pct.toFixed(1) + '% since launch';
    }
    const meta = {
      title: `${tok.name} (${tok.symbol}) — Xanpad`,
      description: `${tok.symbol} on Xanpad: ${price} · market cap ${mc}${change} · ${tok.trades} trades, ${tok.traders} traders. A real GRC20 memecoin on Gno.land (Onyx testnet, play money only).`,
      image: tok.imageURL && tok.imageURL.startsWith('https://') ? tok.imageURL : GENERIC.image,
    };
    res.status(200).setHeader('Content-Type', 'text/html; charset=utf-8');
    res.setHeader('Cache-Control', 'public, max-age=60, s-maxage=60');
    res.send(ogPage(meta, appUrl));
  } catch (e) {
    // Chain read failed or unknown token: generic card, never fake data.
    res.status(200).setHeader('Content-Type', 'text/html; charset=utf-8');
    res.send(ogPage(GENERIC, appUrl));
  }
};
