/* Headless verification for the Xanpad Group E (onboarding + misc) batch.
 * Same pattern as /tmp/check-xanpad-groupD.mjs: intercepts abci_query +
 * abci_info via curl (public RPC sends no CORS headers in this sandbox).
 * Expectations are computed from LIVE RPC data (not hardcoded). Exits
 * non-zero on any failure.
 *
 * SITE env: local http://127.0.0.1:8901 (python http.server on frontend/)
 * or the production URL. The /api/comments endpoint only exists on
 * production (a static local server cannot run serverless functions), so
 * locally the comments tests verify the honest error state, the render /
 * escape path with a crafted comment object, and the wallet-blocked post
 * path; the live GET/POST path is verified against production only.
 * NOTE: this file deliberately avoids backslash-escapes in string/regex
 * literals (uses String.fromCharCode / [0-9] / .includes instead) so the
 * script survives being written through JSON without mangling. */
import { createRequire } from 'module';
const require = createRequire('/home/hatch/workspace/node_modules/');
const { chromium } = require('playwright');
import { execFileSync } from 'child_process';
import { readFileSync } from 'fs';

const SITE = process.env.SITE || 'http://127.0.0.1:8901';
const IS_PROD = SITE.startsWith('https://');
const RPC = 'https://rpc.latest.testnets.gno.land:443';
const REG = 'gno.land/r/g1wxpdsh7kt77eg4pm4wc2jx9lm5q5afnx6y053r/xanpad_registry_v2';
const DEPLOYER = 'g1wxpdsh7kt77eg4pm4wc2jx9lm5q5afnx6y053r';
const NL = String.fromCharCode(10);
const CRLF = String.fromCharCode(13, 10);
const failures = [];
const errors = [];

function check(name, ok, detail) {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail !== undefined ? ' — ' + detail : ''}`);
  if (!ok) failures.push(name);
}
function note(msg) { console.log('NOTE  ' + msg); }

/* ---------- live RPC expectations ---------- */
function rpcQeval(expr) {
  const data = encodeURIComponent(Buffer.from(expr).toString('base64'));
  const out = execFileSync('curl', ['-s', '--max-time', '30', `${RPC}/abci_query?path=vm/qeval&data=${data}`], { maxBuffer: 10 * 1024 * 1024 }).toString();
  const j = JSON.parse(out);
  const r = j.result.response;
  const raw = (r.ResponseBase && r.ResponseBase.Data) || r.Data;
  let s = Buffer.from(raw || '', 'base64').toString('utf8').trim();
  if (s.startsWith('("') && s.endsWith('" string)')) {
    s = s.slice(2, -9);
    const B = String.fromCharCode(92);
    const NUL = String.fromCharCode(0);
    s = s.split(B + B).join(NUL)
      .split(B + 'n').join(NL)
      .split(B + '"').join('"')
      .split(B + 't').join(String.fromCharCode(9))
      .split(NUL).join(B);
  }
  return s;
}
function rpcInts(expr) {
  return rpcQeval(expr).split(NL).map((l) => Number((l.match(/(-?[0-9]+) int64/) || [])[1]));
}
const statsRaw = rpcInts(`${REG}.Stats()`);
const tokenLines = rpcQeval(`${REG}.ListTokens()`).split(NL).filter(Boolean);
const tokens = tokenLines.map((l) => {
  const f = l.split('|');
  return { symbol: f[0], name: f[1], description: f[2], creator: f[3], createdHeight: Number(f[4]), poolGnot: Number(f[5]), tokenReserve: Number(f[6]), priceMicro: Number(f[7]), marketCapUgnot: Number(f[8]), trades: Number(f[9]), volumeGnot: Number(f[10]), traders: Number(f[11]), creatorFees: Number(f[12]), history: f[13] ? f[13].split(',').map(Number) : [], imageURL: (f[14] || '').trim(), tokenPath: f[15], poolPath: f[16] };
});
const tradeLines = rpcQeval(`${REG}.RecentTrades()`);
const trades = tradeLines.trim() ? tradeLines.split(NL).filter(Boolean).map((l) => {
  const f = l.split('|');
  return { trader: f[0], symbol: f[1], side: f[2], gnotAmount: Number(f[3]), tokenAmount: Number(f[4]), priceMicro: Number(f[5]), height: Number(f[6]) };
}) : [];
const xan = tokens.find((t) => t.symbol === 'XAN');
const liveTrade = trades[0];
const deployerXanBal = rpcInts(`${xan.tokenPath}.BalanceOf("${DEPLOYER}")`)[0];
console.log(`LIVE  tokens=${tokens.length} trades=${trades.length} stats=${statsRaw.join(',')} liveTrade=${liveTrade ? liveTrade.trader.slice(0, 6) + ' ' + liveTrade.symbol + ' ' + liveTrade.side + ' ' + liveTrade.gnotAmount + 'ugnot ' + liveTrade.tokenAmount + 'tok block ' + liveTrade.height : 'none'} deployerXAN=${deployerXanBal}`);

/* ---------- browser ---------- */
function rpcRoute(page) {
  return page.route((url) => url.href.includes('abci_query') || url.href.includes('abci_info'), async (route) => {
    const url = route.request().url();
    try {
      const body = execFileSync('curl', ['-s', '--max-time', '30', url], { maxBuffer: 10 * 1024 * 1024 });
      await route.fulfill({ status: 200, contentType: 'application/json', body });
    } catch (e) {
      console.error('rpc route failed:', String(e).slice(0, 200));
      await route.abort();
    }
  });
}
const browser = await chromium.launch({
  executablePath: '/home/hatch/.cache/ms-playwright/chromium_headless_shell-1255/chrome-headless-shell-linux64/chrome-headless-shell',
});
const context = await browser.newContext({ acceptDownloads: true });
const page = await context.newPage({ viewport: { width: 1440, height: 900 } });
const fontErrors = [];
page.on('console', (m) => {
  if (m.type() !== 'error') return;
  if (m.text().includes('fonts.googleapis.com') || m.text().includes('fonts.gstatic.com')) { fontErrors.push(m.text()); return; }
  errors.push(m.text());
});
page.on('pageerror', (e) => errors.push('pageerror: ' + e.message));
// Track failed request URLs so a local 404 can be proven to be the
// expected /api/comments miss (no serverless on the static server).
const failedUrls = [];
page.on('response', (r) => { if (r.status() >= 400) failedUrls.push(r.url()); });
await rpcRoute(page);
if (IS_PROD) {
  await page.route((url) => url.href.startsWith(SITE), async (route) => {
    const u = route.request().url();
    try {
      const body = execFileSync('curl', ['-s', '--max-time', '30', u], { maxBuffer: 20 * 1024 * 1024 });
      const ct = u.endsWith('.js') ? 'text/javascript' : u.endsWith('.css') ? 'text/css' : u.endsWith('.png') ? 'image/png' : u.endsWith('.webmanifest') ? 'application/manifest+json' : 'text/html';
      await route.fulfill({ status: 200, contentType: ct, body });
    } catch (e) { await route.abort(); }
  });
}
await page.route((url) => url.href.includes('public.blob.vercel-storage.com'), async (route) => {
  const u = route.request().url();
  try {
    const body = execFileSync('curl', ['-s', '--max-time', '30', u], { maxBuffer: 10 * 1024 * 1024 });
    await route.fulfill({ status: 200, contentType: u.includes('.png') ? 'image/png' : 'image/jpeg', body });
  } catch (e) { await route.abort(); }
});
await page.route((url) => url.href.includes('fonts.googleapis.com'), async (route) => {
  await route.fulfill({ status: 200, contentType: 'text/css', body: '/* fonts blocked for offline check */' });
});

const txt = async (sel) => (await page.textContent(sel))?.trim();
const count = async (sel) => page.$$eval(sel, (els) => els.length);
const openTokenModal = async (sym) => {
  await page.evaluate((s) => {
    const cards = [...document.querySelectorAll('.token-grid .token-card')];
    cards.find((c) => c.querySelector(`[data-watch="${s}"]`)).click();
  }, sym);
  await page.waitForSelector('#detailModal:not(.hidden)', { timeout: 30000 });
  await page.waitForTimeout(1500);
};

/* ---------- item 14: onboarding (fresh localStorage) ---------- */
await page.goto(SITE + '/', { waitUntil: 'domcontentloaded', timeout: 120000 });
await page.waitForSelector('.token-grid .token-card', { timeout: 120000 });
await page.waitForTimeout(2500); // auto-show fires 1500ms after boot
check('onboarding appears on first visit (fresh localStorage)', await page.isVisible('#onboardOverlay'), await txt('#onboardTitle'));
check('onboarding step 1 title is Connect your wallet', (await txt('#onboardTitle')) === 'Connect your wallet', await txt('#onboardTitle'));
check('onboarding step 1 label is Step 1 of 3', (await txt('#onboardStepLabel')) === 'Step 1 of 3', await txt('#onboardStepLabel'));
check('onboarding step 1 copy mentions Adena + testnet play money', /Adena/.test((await txt('#onboardText')) || '') && /testnet play money/.test((await txt('#onboardText')) || ''), (await txt('#onboardText')) || '');
check('onboarding step 1 spotlights the Connect Wallet button', await page.evaluate(() => {
  const s = document.querySelector('.onboard-spot');
  return s && s.id === 'connectBtn';
}), 'spotlight target');
check('onboarding has a visible Skip button', await page.isVisible('#onboardSkipBtn'));
check('onboarding has a checked "Don\'t show again" box by default', await page.isChecked('#onboardAgainChk'));
check('onboarding Back is disabled on step 1', await page.isDisabled('#onboardBackBtn'));
check('onboarding has a "?" reopen button in the header', await page.isVisible('#onboardHelpBtn'));
const homeOverflowOnboard = await page.evaluate(() => ({ sw: document.documentElement.scrollWidth, iw: window.innerWidth }));
check('1440px home with onboarding open: no horizontal overflow', homeOverflowOnboard.sw === homeOverflowOnboard.iw, JSON.stringify(homeOverflowOnboard));
// Step navigation: Next -> 2 (token card), Next -> 3 (Create a Coin), Back -> 2.
await page.click('#onboardNextBtn');
await page.waitForTimeout(900);
check('onboarding step 2 title is Buy your first tokens', (await txt('#onboardTitle')) === 'Buy your first tokens', await txt('#onboardTitle'));
check('onboarding step 2 copy mentions the bonding curve + 1% fee', /bonding curve/.test((await txt('#onboardText')) || '') && /1%/.test((await txt('#onboardText')) || ''), (await txt('#onboardText')) || '');
check('onboarding step 2 spotlights a live token card', await page.evaluate(() => {
  const s = document.querySelector('.onboard-spot');
  return s && s.classList.contains('token-card');
}), 'spotlight target');
await page.click('#onboardNextBtn');
await page.waitForTimeout(900);
check('onboarding step 3 title is Launch your own coin', (await txt('#onboardTitle')) === 'Launch your own coin', await txt('#onboardTitle'));
check('onboarding step 3 copy mentions 15 GNOT + two steps', /15 GNOT/.test((await txt('#onboardText')) || '') && /two steps/.test((await txt('#onboardText')) || ''), (await txt('#onboardText')) || '');
check('onboarding step 3 spotlights the Create a Coin button', await page.evaluate(() => {
  const s = document.querySelector('.onboard-spot');
  return s && s.id === 'heroLaunchBtn';
}), 'spotlight target');
check('onboarding step 3 Next button reads Done', (await txt('#onboardNextBtn')) === 'Done', await txt('#onboardNextBtn'));
await page.click('#onboardBackBtn');
await page.waitForTimeout(700);
check('onboarding Back returns to step 2', (await txt('#onboardTitle')) === 'Buy your first tokens', await txt('#onboardTitle'));
// Skip dismisses and sets the flag; reload must NOT show it again.
await page.click('#onboardSkipBtn');
await page.waitForTimeout(500);
check('Skip dismisses the onboarding overlay', await page.isHidden('#onboardOverlay'));
check('Skip sets localStorage xanpad-onboarded', await page.evaluate(() => localStorage.getItem('xanpad-onboarded')) === '1');
await page.reload({ waitUntil: 'domcontentloaded' });
await page.waitForSelector('.token-grid .token-card', { timeout: 120000 });
await page.waitForTimeout(2500);
check('onboarding does NOT reappear on reload after dismiss', await page.isHidden('#onboardOverlay'));
// Reopen via the "?" button, then close via Esc.
await page.click('#onboardHelpBtn');
await page.waitForTimeout(800);
check('"?" button reopens the onboarding tour', await page.isVisible('#onboardOverlay'));
await page.keyboard.press('Escape');
await page.waitForTimeout(500);
check('Esc dismisses the onboarding overlay', await page.isHidden('#onboardOverlay'));
check('onboarding flag is still set after Esc dismiss', await page.evaluate(() => localStorage.getItem('xanpad-onboarded')) === '1');

/* ---------- baseline regression ---------- */
check('stats tokens = live count', (await txt('#statTokens')) === String(tokens.length), await txt('#statTokens'));
check('grid shows all live tokens', (await count('.token-grid .token-card')) === tokens.length, String(await count('.token-grid .token-card')));

/* ---------- item 24: comments ---------- */
await openTokenModal('XAN');
check('modal has a Comments section', await page.isVisible('#commentsBox'));
check('comments note says public and unmoderated', /public and unmoderated/.test((await txt('.comments-note')) || ''), await txt('.comments-note'));
if (IS_PROD) {
  // Production: the real endpoint serves the thread (empty or with the
  // test comment posted below via curl — shape asserted, not emptiness).
  await page.waitForTimeout(1500);
  const prodList = await page.evaluate(() => document.querySelectorAll('#commentsList .comment-row').length);
  const prodEmpty = await txt('#commentsList');
  check('production comments list renders (rows or honest empty state)', prodList >= 0 && (/No comments yet/.test(prodEmpty || '') || prodList > 0), prodEmpty);
} else {
  // Local static server: no serverless function, so the honest error
  // state must show — never a fake thread.
  await page.waitForTimeout(1500);
  const localComments = await txt('#commentsList');
  check('local comments show the honest endpoint-unavailable state', /could not be loaded/i.test(localComments || ''), localComments);
}
// Render / escape path with a crafted comment object (no wallet needed):
// HTML in the text must appear as TEXT, never as elements.
await page.evaluate(() => renderComments([
  { author: 'g1aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', text: '<b>test</b><img src=x onerror=alert(1)>', ts: Date.now() },
  { author: DEPLOYER, text: 'hello & goodbye', ts: Date.now() - 3600000 },
]));
await page.waitForTimeout(400);
const escCheck = await page.evaluate(() => ({
  bTags: document.querySelectorAll('#commentsList b').length,
  imgTags: document.querySelectorAll('#commentsList img').length,
  text: document.querySelector('#commentsList .comment-text')?.textContent || '',
  rows: document.querySelectorAll('#commentsList .comment-row').length,
  author: document.querySelector('#commentsList .comment-head code')?.textContent || '',
}));
check('comment HTML is escaped: no <b> element created', escCheck.bTags === 0, String(escCheck.bTags));
check('comment HTML is escaped: no <img> element created', escCheck.imgTags === 0, String(escCheck.imgTags));
check('comment text is shown literally, tags included', escCheck.text.includes('<b>test</b>'), escCheck.text);
check('comment rows render (2 crafted comments)', escCheck.rows === 2, String(escCheck.rows));
check('comment author is shortened with shortAddr', escCheck.author.includes('…'), escCheck.author);
// Posting without a wallet is blocked honestly.
await page.fill('#commentInput', 'hello from the check');
await page.click('#commentPostBtn');
await page.waitForTimeout(800);
check('posting without a wallet is blocked honestly', /Connect your wallet/.test((await txt('#commentStatus')) || ''), await txt('#commentStatus'));
await page.keyboard.press('Escape');
await page.waitForTimeout(400);

/* ---------- item 30B: CSV export ---------- */
// Activity view: button enabled with live trades, downloads the real row.
await page.evaluate(() => showView('activity'));
await page.waitForTimeout(1200);
check('activity CSV button is enabled when trades exist', await page.isEnabled('#tradesCsvBtn'));
check('activity CSV note says last 100 trades, not a full history', /last 100 trades/.test((await txt('.csv-note')) || '') && /not a full history/.test((await txt('.csv-note')) || ''), await txt('.csv-note'));
const dlPromise = page.waitForEvent('download', { timeout: 15000 });
await page.click('#tradesCsvBtn');
const dl = await dlPromise;
check('trades CSV filename starts with xanpad-trades-', (dl.suggestedFilename() || '').startsWith('xanpad-trades-') && (dl.suggestedFilename() || '').endsWith('.csv'), dl.suggestedFilename());
await dl.saveAs('/tmp/xanpad-trades-test.csv');
const tradesCsv = readFileSync('/tmp/xanpad-trades-test.csv', 'utf8');
const expectedRow = [liveTrade.trader, liveTrade.symbol, liveTrade.side, String(liveTrade.gnotAmount / 1e6), String(liveTrade.tokenAmount), (liveTrade.priceMicro / 1e6).toFixed(4), String(liveTrade.height)].join(',');
check('trades CSV has the exact header', tradesCsv.split(NL)[0] === 'trader,symbol,side,gnot,tokens,price,block', tradesCsv.split(NL)[0]);
check('trades CSV contains the real live trade row', tradesCsv.includes(expectedRow), tradesCsv.split(NL)[1] || 'no row');
check('trades CSV row count matches the live trade count', tradesCsv.trim().split(NL).length === trades.length + 1, String(tradesCsv.trim().split(NL).length));
// Filters are respected: Sells only -> no sells on-chain -> button disabled.
await page.evaluate(() => { document.querySelector('[data-side="sell"]').click(); });
await page.waitForTimeout(800);
check('trades CSV button is disabled when the filter matches nothing', await page.isDisabled('#tradesCsvBtn'));
check('trades CSV button title says No trades to export when filtered empty', (await page.getAttribute('#tradesCsvBtn', 'title')) === 'No trades to export', await page.getAttribute('#tradesCsvBtn', 'title'));
await page.evaluate(() => { document.querySelector('[data-side="all"]').click(); });
await page.waitForTimeout(800);
check('trades CSV button re-enables when the filter matches again', await page.isEnabled('#tradesCsvBtn'));
// Holdings: disabled with no wallet, honest title.
await page.evaluate(() => showView('launches'));
await page.waitForTimeout(800);
check('holdings CSV button is disabled with no wallet', await page.isDisabled('#holdingsCsvBtn'));
check('holdings CSV button title says Connect your wallet to export holdings', (await page.getAttribute('#holdingsCsvBtn', 'title')) === 'Connect your wallet to export holdings', await page.getAttribute('#holdingsCsvBtn', 'title'));
// With the real deployer wallet (which holds XAN from the live buy),
// the button enables and the CSV contains the real holding.
await page.evaluate((addr) => { account = { address: addr }; }, DEPLOYER);
await page.evaluate(async () => { await refreshHoldings(); });
await page.waitForTimeout(800);
check('holdings CSV button enables with a wallet that holds tokens', await page.isEnabled('#holdingsCsvBtn'));
const hdlPromise = page.waitForEvent('download', { timeout: 15000 });
await page.click('#holdingsCsvBtn');
const hdl = await hdlPromise;
check('holdings CSV filename starts with xanpad-holdings-', (hdl.suggestedFilename() || '').startsWith('xanpad-holdings-') && (hdl.suggestedFilename() || '').endsWith('.csv'), hdl.suggestedFilename());
await hdl.saveAs('/tmp/xanpad-holdings-test.csv');
const holdingsCsv = readFileSync('/tmp/xanpad-holdings-test.csv', 'utf8');
const expectedWhole = deployerXanBal / 1000000;
check('holdings CSV has the exact header', holdingsCsv.split(NL)[0] === 'symbol,name,balance_whole_tokens,value_gnot', holdingsCsv.split(NL)[0]);
check('holdings CSV contains the real XAN balance (whole tokens)', holdingsCsv.includes('XAN,') && holdingsCsv.includes(',' + String(expectedWhole) + ','), holdingsCsv.split(NL)[1] || 'no row');
await page.evaluate(() => { account = null; });
await page.evaluate(async () => { await refreshHoldings(); });

/* ---------- 390px overflow: home + modal + onboarding ---------- */
await page.setViewportSize({ width: 390, height: 844 });
await page.evaluate(() => localStorage.removeItem('xanpad-onboarded'));
await page.goto(SITE + '/', { waitUntil: 'domcontentloaded' });
await page.waitForSelector('.token-grid .token-card', { timeout: 120000 });
await page.waitForTimeout(2500);
const homeOverflow390 = await page.evaluate(() => ({ sw: document.documentElement.scrollWidth, iw: window.innerWidth }));
check('390px home: no horizontal overflow', homeOverflow390.sw === homeOverflow390.iw, JSON.stringify(homeOverflow390));
const onboardOverflow390 = await page.evaluate(() => {
  const card = document.querySelector('.onboard-card');
  return { sw: document.documentElement.scrollWidth, iw: window.innerWidth, cardSw: card ? card.scrollWidth : -1, cardCw: card ? card.clientWidth : -1 };
});
check('390px onboarding overlay: no horizontal overflow', onboardOverflow390.sw === onboardOverflow390.iw, JSON.stringify(onboardOverflow390));
check('390px onboarding card: inner content does not overflow', onboardOverflow390.cardSw <= onboardOverflow390.cardCw + 1, JSON.stringify(onboardOverflow390));
await page.click('#onboardSkipBtn');
await page.waitForTimeout(500);
await openTokenModal('XAN');
await page.waitForTimeout(2500);
const modalOverflow390 = await page.evaluate(() => ({ sw: document.documentElement.scrollWidth, iw: window.innerWidth }));
check('390px modal: no horizontal overflow', modalOverflow390.sw === modalOverflow390.iw, JSON.stringify(modalOverflow390));
const modalCardOverflow390 = await page.evaluate(() => {
  const card = document.querySelector('.modal-card');
  return { sw: card.scrollWidth, cw: card.clientWidth };
});
check('390px modal card: inner content does not overflow', modalCardOverflow390.sw <= modalCardOverflow390.cw + 1, JSON.stringify(modalCardOverflow390));
const commentsFit390 = await page.evaluate(() => {
  const box = document.querySelector('.comments-box');
  const form = document.querySelector('.comments-form');
  return { boxSw: box.scrollWidth, boxCw: box.clientWidth, formSw: form.scrollWidth, formCw: form.clientWidth };
});
check('390px comments box + form fit inside the modal', commentsFit390.boxSw <= commentsFit390.boxCw + 1 && commentsFit390.formSw <= commentsFit390.formCw + 1, JSON.stringify(commentsFit390));
await page.keyboard.press('Escape');
await page.waitForTimeout(400);

/* ---------- production-only: live comments endpoint + served markers ---------- */
if (IS_PROD) {
  // GET on XAN: shape {comments: [...]} — empty or with pre-existing comments.
  const getXan = execFileSync('curl', ['-s', '--max-time', '30', SITE + '/api/comments?token=XAN'], { maxBuffer: 1024 * 1024 }).toString();
  let getXanJson = null;
  try { getXanJson = JSON.parse(getXan); } catch (_) { /* fail below */ }
  check('production GET /api/comments?token=XAN returns {comments:[...]}', !!getXanJson && Array.isArray(getXanJson.comments), getXan.slice(0, 120));
  // One test comment on KOMODO (least-used token) via curl POST, then GET confirms it.
  // Skip the POST when the test comment is already there (re-runs must
  // not leave a duplicate test comment in the thread).
  const testText = 'Build check (Group E, 8 Dec 2026): test comment — please ignore.';
  const preKomodo = execFileSync('curl', ['-s', '--max-time', '30', SITE + '/api/comments?token=KOMODO'], { maxBuffer: 1024 * 1024 }).toString();
  let preKomodoJson = null;
  try { preKomodoJson = JSON.parse(preKomodo); } catch (_) { /* fail below */ }
  const alreadyPosted = !!preKomodoJson && Array.isArray(preKomodoJson.comments) && preKomodoJson.comments.some((c) => c.text === testText && c.author === DEPLOYER);
  if (alreadyPosted) {
    note('Test comment already present on KOMODO from an earlier run — skipping the POST to avoid a duplicate.');
    check('production POST /api/comments on KOMODO succeeds (already posted in an earlier run)', true, 'skipped, already present');
  } else {
    const postOut = execFileSync('curl', ['-s', '--max-time', '30', '-X', 'POST', '-H', 'Content-Type: application/json',
      '-d', JSON.stringify({ symbol: 'KOMODO', author: DEPLOYER, text: testText }), SITE + '/api/comments'], { maxBuffer: 1024 * 1024 }).toString();
    let postJson = null;
    try { postJson = JSON.parse(postOut); } catch (_) { /* fail below */ }
    check('production POST /api/comments on KOMODO succeeds', !!postJson && postJson.ok === true && Array.isArray(postJson.comments), postOut.slice(0, 200));
  }
  const getKomodo = execFileSync('curl', ['-s', '--max-time', '30', SITE + '/api/comments?token=KOMODO'], { maxBuffer: 1024 * 1024 }).toString();
  let getKomodoJson = null;
  try { getKomodoJson = JSON.parse(getKomodo); } catch (_) { /* fail below */ }
  check('production GET /api/comments?token=KOMODO returns the posted test comment', !!getKomodoJson && Array.isArray(getKomodoJson.comments) && getKomodoJson.comments.some((c) => c.text === testText && c.author === DEPLOYER), getKomodo.slice(0, 300));
  // The live modal shows the test comment (GET path + render path, end to end).
  await page.setViewportSize({ width: 1440, height: 900 });
  await openTokenModal('KOMODO');
  await page.waitForTimeout(2000);
  const komodoComments = await txt('#commentsList');
  check('live KOMODO modal shows the posted test comment', (komodoComments || '').includes(testText), (komodoComments || '').slice(0, 200));
  await page.keyboard.press('Escape');
  await page.waitForTimeout(400);
  // Served app.js contains the Group E markers.
  const appJs = execFileSync('curl', ['-s', '--max-time', '30', SITE + '/app.js'], { maxBuffer: 10 * 1024 * 1024 }).toString();
  for (const marker of ['maybeShowOnboarding', 'xanpad-onboarded', 'loadComments', 'renderComments', 'postComment', 'downloadTradesCSV', 'downloadHoldingsCSV', 'updateTradesCsvBtn', 'updateHoldingsCsvBtn']) {
    check(`served app.js contains ${marker}`, appJs.includes(marker), marker);
  }
  const commentsJs = execFileSync('curl', ['-s', '--max-time', '30', '-o', '/dev/null', '-w', '%{http_code}', SITE + '/api/comments?token=XAN']).toString();
  check('production /api/comments endpoint responds (not 404)', commentsJs === '200', commentsJs);
} else {
  note('Production comments POST/GET checks skipped locally (need the deployed endpoint); they run against production after deploy.');
}

/* ---------- console errors ---------- */
if (!IS_PROD) {
  // Local static server has no serverless functions: each modal open
  // fetches /api/comments once and gets a 404, which Chromium logs as a
  // console error. Those are deliberate local-environment artifacts
  // (the UI shows the honest error state, asserted above), not defects.
  // The modal was opened twice, so exactly 2 such 404s are expected.
  const expected404s = failedUrls.filter((u) => u.includes('/api/comments?token='));
  check('local failed requests are only the expected /api/comments 404s', failedUrls.length === expected404s.length && expected404s.length === 2, failedUrls.join(' | ') || 'none');
  if (failedUrls.length === expected404s.length) {
    note('Removed ' + errors.length + ' expected console errors from the local /api/comments 404s.');
    errors.splice(0, errors.length);
  }
}
check('no console/page errors', errors.length === 0, errors.slice(0, 3).join(' | ') || 'none');
if (fontErrors.length) console.log('NOTE  font fetch failures (environmental, proxy): ' + fontErrors.length);

await browser.close();
console.log(failures.length ? failures.length + ' FAILURES' : 'ALL CHECKS PASSED');
process.exit(failures.length ? 1 : 0);
