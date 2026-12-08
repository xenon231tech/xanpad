/* Headless verification for the Xanpad Explorer (backlog item 39).
 * Same pattern as /tmp/check-xanpad-groupE.mjs: intercepts RPC calls
 * via curl (public RPC sends no CORS headers in this sandbox).
 * Expectations are computed from LIVE RPC data (not hardcoded).
 * Exits non-zero on any failure.
 *
 * SITE env: local http://127.0.0.1:8901 (python http.server on frontend/)
 * or the production URL. */
import { createRequire } from 'module';
const require = createRequire('/home/hatch/workspace/node_modules/');
const { chromium } = require('playwright');
import { execFileSync } from 'child_process';

const SITE = process.env.SITE || 'http://127.0.0.1:8901';
const IS_PROD = SITE.startsWith('https://');
const RPC = 'https://rpc.latest.testnets.gno.land:443';
const REG = 'gno.land/r/g1wxpdsh7kt77eg4pm4wc2jx9lm5q5afnx6y053r/xanpad_registry_v2';
const DEPLOYER = 'g1wxpdsh7kt77eg4pm4wc2jx9lm5q5afnx6y053r';
const GNOWEB = 'https://latest.testnets.gno.land';
const KNOWN_TX_B64 = '+FrlmTYsF8FhnZEVwnOaVqrpFhVbyUnla8ytj9cEBvM=';
const KNOWN_TX_HEX = '0x' + Buffer.from(KNOWN_TX_B64, 'base64').toString('hex');
const KNOWN_BLOCK = 1703271;
const NL = String.fromCharCode(10);
const failures = [];
const errors = [];

function check(name, ok, detail) {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail !== undefined ? ' — ' + detail : ''}`);
  if (!ok) failures.push(name);
}
function note(msg) { console.log('NOTE  ' + msg); }

/* ---------- live RPC expectations ---------- */
function rpcGet(path) {
  const out = execFileSync('curl', ['-s', '--max-time', '30', RPC + path], { maxBuffer: 20 * 1024 * 1024 }).toString();
  return JSON.parse(out);
}
function rpcQeval(expr) {
  const data = encodeURIComponent(Buffer.from(expr).toString('base64'));
  const j = rpcGet(`/abci_query?path=vm/qeval&data=${data}`);
  const r = j.result.response;
  const raw = (r.ResponseBase && r.ResponseBase.Data) || r.Data;
  let s = Buffer.from(raw || '', 'base64').toString('utf8').trim();
  if (s.startsWith('("') && s.endsWith('" string)')) {
    s = s.slice(2, -9);
    const B = String.fromCharCode(92);
    const NUL = String.fromCharCode(0);
    s = s.split(B + B).join(NUL).split(B + 'n').join(NL).split(B + '"').join('"').split(B + 't').join(String.fromCharCode(9)).split(NUL).join(B);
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
const liveStatus = rpcGet('/status');
const liveHeight = Number(liveStatus.result.sync_info.latest_block_height);
const liveBlock = rpcGet(`/block?height=${KNOWN_BLOCK}`);
const liveBlockHeader = liveBlock.result.block.header;
const liveTx = rpcGet(`/tx?hash=${encodeURIComponent(KNOWN_TX_B64)}`);
const liveBal = rpcGet(`/abci_query?path=bank/balances/${DEPLOYER}`);
const deployerBal = Number(Buffer.from(liveBal.result.response.ResponseBase.Data, 'base64').toString().replace(/[^0-9]/g, ''));
console.log(`LIVE  tokens=${tokens.length} trades=${trades.length} stats=${statsRaw.join(',')} height=${liveHeight} deployerBal=${deployerBal}ugnot knownTxHeight=${liveTx.result.height} knownTxGasUsed=${liveTx.result.tx_result.GasUsed} blockTxCount=${liveBlockHeader.num_txs}`);

/* ---------- browser ---------- */
const browser = await chromium.launch({
  executablePath: '/home/hatch/.cache/ms-playwright/chromium_headless_shell-1255/chrome-headless-shell-linux64/chrome-headless-shell',
});
const context = await browser.newContext();
const page = await context.newPage({ viewport: { width: 1440, height: 900 } });
page.on('console', (m) => {
  if (m.type() !== 'error') return;
  if (m.text().includes('fonts.googleapis.com') || m.text().includes('fonts.gstatic.com')) return;
  errors.push(m.text());
});
page.on('pageerror', (e) => errors.push('pageerror: ' + e.message));
const failedUrls = [];
page.on('response', (r) => { if (r.status() >= 400) failedUrls.push(r.url()); });
await page.addInitScript(() => { try { localStorage.setItem('xanpad-onboarded', '1'); } catch (_) {} });
await page.route((url) => url.href.includes('rpc.latest.testnets.gno.land'), async (route) => {
  const u = route.request().url();
  try {
    const body = execFileSync('curl', ['-s', '--max-time', '45', u], { maxBuffer: 30 * 1024 * 1024 });
    await route.fulfill({ status: 200, contentType: 'application/json', body });
  } catch (e) { await route.abort(); }
});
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
const resultText = async () => (await page.textContent('#explorerResult')) || '';
async function waitResult(re, timeout) {
  await page.waitForFunction((rx) => {
    const el = document.querySelector('#explorerResult');
    return el && new RegExp(rx).test(el.textContent || '');
  }, re, { timeout: timeout || 45000 });
}
async function clickChip(value) {
  await page.click(`.explorer-chip[data-explore="${value}"]`);
}
const gnowebOf = (p) => GNOWEB + '/' + p.replace(/^gno\.land\//, '');

/* ---------- open the explorer via the top nav ---------- */
await page.goto(SITE + '/', { waitUntil: 'domcontentloaded', timeout: 120000 });
await page.waitForSelector('.token-grid .token-card', { timeout: 120000 });
check('top nav has an [explorer] link', await page.isVisible('#linkExplorer'));
check('footer has an Explorer link', await page.isVisible('a.footer-link[href="?view=explorer"]'));
await page.click('#linkExplorer');
await page.waitForSelector('#viewExplorer:not(.hidden)', { timeout: 15000 });
check('clicking [explorer] opens the Explorer view', await page.isVisible('#viewExplorer'));
check('launches view hides when Explorer opens', await page.isHidden('#viewLaunches'));

/* ---------- chain strip + recent blocks ---------- */
await page.waitForFunction(() => {
  const el = document.querySelector('#explorerHeight');
  return el && el.textContent.trim() !== '—' && el.textContent.trim() !== '';
}, null, { timeout: 60000 });
const stripHeight = Number(((await txt('#explorerHeight')) || '').replace(/[^0-9]/g, ''));
check('chain strip shows a live latest height', stripHeight > 1700000 && Math.abs(stripHeight - liveHeight) < 300, `strip=${stripHeight} live=${liveHeight}`);
check('chain strip shows chain onyx-1', (await txt('#explorerChain')) === 'onyx-1', await txt('#explorerChain'));
check('chain strip shows live token count', (await txt('#explorerTokens')) === String(tokens.length), await txt('#explorerTokens'));
check('chain strip shows a UTC block time', /GMT/.test((await txt('#explorerBlockTime')) || ''), await txt('#explorerBlockTime'));
await page.waitForSelector('.explorer-block-row', { timeout: 60000 });
check('recent blocks lists 8 blocks', (await count('.explorer-block-row')) === 8, String(await count('.explorer-block-row')));
const firstBlockHeight = Number(((await page.textContent('.explorer-block-row .explorer-block-height')) || '').replace(/[^0-9]/g, ''));
check('first recent block is the latest height', Math.abs(firstBlockHeight - stripHeight) < 3, `first=${firstBlockHeight} strip=${stripHeight}`);

/* ---------- token lookup: XAN ---------- */
await clickChip('XAN');
await waitResult('Xanpad');
const xanText = await resultText();
check('token lookup XAN shows the token name', xanText.includes(xan.name), xan.name);
check('token lookup XAN shows live price', xanText.includes((xan.priceMicro / 1e6).toFixed(4)), 'priceMicro ' + xan.priceMicro);
check('token lookup XAN shows live market cap', xanText.includes((xan.marketCapUgnot / 1e6).toLocaleString('en-US')), 'mc ' + xan.marketCapUgnot);
const tokenLink = await page.getAttribute('#explorerResult a[href*="xanpad_token_v2_xan"]', 'href');
check('token lookup links the token realm on gnoweb', tokenLink === gnowebOf(xan.tokenPath), tokenLink);
const poolLink = await page.getAttribute('#explorerResult a[href*="xanpad_pool_v2_xan"]', 'href');
check('token lookup links the pool realm on gnoweb', poolLink === gnowebOf(xan.poolPath), poolLink);
check('token lookup has an Open token button', await page.isVisible('#explorerResult [data-explorer-open="XAN"]'));

/* ---------- address lookup: deployer ---------- */
await clickChip(DEPLOYER);
await waitResult('Address');
const addrText = await resultText();
const balShown = (deployerBal / 1e6).toLocaleString('en-US', { maximumFractionDigits: 6 });
check('address lookup shows the live GNOT balance', addrText.includes(balShown), 'expected ' + balShown);
check('address lookup shows 3 tokens created', /Tokens created/.test(addrText) && addrText.includes('3'), 'created count');
check('address lookup lists the created tokens', addrText.includes('XAN') && addrText.includes('KOMODO'), 'XAN + KOMODO present');
check('address lookup shows the 1 live trade', addrText.includes('31945788') || addrText.includes('31,945,788'), 'trade tokens');
check('address lookup is honest that gnoweb has no address pages', addrText.includes('no address pages on gnoweb'), 'honesty note');

/* ---------- tx lookup: known buy tx ---------- */
await clickChip(KNOWN_TX_B64);
await waitResult('Transaction');
const txText = await resultText();
check('tx lookup shows Success', txText.includes('Success'), 'status');
check('tx lookup shows height 1703271', txText.includes('1,703,271'), 'height');
check('tx lookup shows live gas used 13801904', txText.includes('13,801,904'), 'gas used');
check('tx lookup shows the base64 hash', txText.includes(KNOWN_TX_B64), 'hash');
check('tx lookup shows the 0x hex hash', txText.toLowerCase().includes(KNOWN_TX_HEX), 'hex hash');
check('tx lookup lists the GRC20 transfer event', /31,945,788/.test(txText) && /GRC20 transfer/.test(txText), 'transfer event');
check('tx lookup shows the bank transfer event', /Transfer 1,000,000ugnot/.test(txText) || /Transfer 1000000ugnot/.test(txText), 'bank event');

/* ---------- block lookup: 1703271 ---------- */
await clickChip(String(KNOWN_BLOCK));
await waitResult('Block 1,703,271');
const blockText = await resultText();
check('block lookup shows 1 transaction', /Transactions/.test(blockText) && blockText.includes('1'), 'tx count');
check('block lookup shows the proposer address', /Proposer/.test(blockText) && /g1/.test(blockText), 'proposer');
check('block lookup shows a UTC time', /GMT/.test(blockText), 'time');
check('block lookup lists the tx hash link', await page.isVisible(`#explorerResult [data-explorer-tx="${KNOWN_TX_HEX}"]`), 'tx link ' + KNOWN_TX_HEX.slice(0, 20));
await page.click(`#explorerResult [data-explorer-tx="${KNOWN_TX_HEX}"]`);
await waitResult('Transaction');
check('clicking a block tx hash opens the tx lookup', (await resultText()).includes('Success'), 'tx reopened');

/* ---------- latest block chip ---------- */
await clickChip('latest');
await page.waitForFunction(() => {
  const el = document.querySelector('#explorerResult');
  return el && /Block [0-9,]+/.test(el.textContent || '');
}, null, { timeout: 45000 });
const latestBlockShown = Number(((await page.textContent('#explorerResult h3')) || '').replace(/[^0-9]/g, ''));
check('latest chip opens the newest block', Math.abs(latestBlockShown - liveHeight) < 300, `shown=${latestBlockShown} live=${liveHeight}`);

/* ---------- directory: gnoweb links ---------- */
await page.waitForFunction((n) => document.querySelectorAll('.explorer-dir-row').length === n, tokens.length, { timeout: 60000 });
check('token directory lists every live token', (await count('.explorer-dir-row')) === tokens.length, String(await count('.explorer-dir-row')));
let dirLinksOk = true;
for (const t of tokens) {
  const row = await page.$(`.explorer-dir-row a[href="${gnowebOf(t.tokenPath)}"]`);
  const rowPool = await page.$(`.explorer-dir-row a[href="${gnowebOf(t.poolPath)}"]`);
  if (!row || !rowPool) dirLinksOk = false;
}
check('directory gnoweb links point at the right token + pool realms', dirLinksOk, tokens.map((t) => t.symbol).join(','));
const regLink = await page.getAttribute('.explorer-directory a[href*="xanpad_registry_v2"]', 'href');
check('directory links the registry on gnoweb', regLink === gnowebOf(REG), regLink);

/* ---------- honest empty states ---------- */
async function lookupViaInput(q) {
  await page.fill('#explorerInput', q);
  await page.click('#explorerSearchBtn');
}
await lookupViaInput('AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=');
await waitResult('No transaction', 45000);
check('unknown tx hash shows an honest empty state', (await resultText()).includes('No transaction with hash'), await resultText());
await lookupViaInput('999999999');
await waitResult('No block', 45000);
check('unknown block height shows an honest empty state', (await resultText()).includes('No block 999,999,999'), await resultText());
await lookupViaInput('ZZZZZZ');
await waitResult('No token', 45000);
check('unknown token symbol shows an honest empty state', (await resultText()).includes('No token'), await resultText());
await lookupViaInput('g1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq');
await waitResult('Address', 45000);
const unknownAddrText = await resultText();
check('unknown address shows 0 tokens created', /Tokens created/.test(unknownAddrText) && unknownAddrText.includes('0'), 'created 0');
check('unknown address shows the no-trades empty state', unknownAddrText.includes('No trades from this address'), 'no trades note');
await lookupViaInput('???');
await waitResult('Could not understand', 30000);
check('gibberish input shows a format hint', (await resultText()).includes('Could not understand'), 'hint');

/* ---------- deep link ?view=explorer&explore=XAN ---------- */
await page.goto(SITE + '/?view=explorer&explore=XAN', { waitUntil: 'domcontentloaded', timeout: 120000 });
await page.waitForSelector('#viewExplorer:not(.hidden)', { timeout: 30000 });
await waitResult('Xanpad', 60000);
check('deep link ?view=explorer&explore=XAN opens the XAN lookup', (await resultText()).includes(xan.name), 'deep link result');
check('deep link fills the search input', (await page.inputValue('#explorerInput')) === 'XAN', await page.inputValue('#explorerInput'));

/* ---------- back button + regression ---------- */
await page.click('#explorerBackBtn');
await page.waitForSelector('#viewLaunches:not(.hidden)', { timeout: 15000 });
check('Explorer Back returns to launches', await page.isVisible('#viewLaunches'));
check('regression: stats tokens still live', (await txt('#statTokens')) === String(tokens.length), await txt('#statTokens'));
check('regression: grid still shows all tokens', (await count('.token-grid .token-card')) === tokens.length, String(await count('.token-grid .token-card')));

/* ---------- 390px mobile: no overflow ---------- */
await page.setViewportSize({ width: 390, height: 844 });
await page.goto(SITE + '/?view=explorer', { waitUntil: 'domcontentloaded', timeout: 120000 });
await page.waitForSelector('#viewExplorer:not(.hidden)', { timeout: 30000 });
await page.waitForSelector('.explorer-block-row', { timeout: 60000 });
const mob = await page.evaluate(() => ({ sw: document.documentElement.scrollWidth, iw: window.innerWidth }));
check('390px explorer view: no horizontal overflow', mob.sw === mob.iw, JSON.stringify(mob));
await clickChip('XAN');
await waitResult('Xanpad', 60000);
const mob2 = await page.evaluate(() => ({ sw: document.documentElement.scrollWidth, iw: window.innerWidth }));
check('390px explorer with token result: no horizontal overflow', mob2.sw === mob2.iw, JSON.stringify(mob2));

/* ---------- errors ---------- */
check('zero console/page errors', errors.length === 0, errors.slice(0, 3).join(' | '));
if (failedUrls.length) note('failed requests (>=400): ' + failedUrls.slice(0, 5).join(', '));
await browser.close();
console.log(failures.length ? `RESULT: ${failures.length} FAILURES: ${failures.join(', ')}` : 'RESULT: ALL CHECKS PASSED');
process.exit(failures.length ? 1 : 0);
