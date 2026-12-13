/* Headless verification for Xanpad item 46 — Pending Launches section.
 * Phase A: production page + live RPC (abci_query fulfilled server-side
 * via curl, exactly like the demo-video shots.mjs — the public Gno RPC
 * sends no CORS headers, so the browser cannot call it directly).
 * Phase B: same production page, but the ListRequests qeval answer is
 * stubbed with the REAL KNJ pending row captured 2026-12-09 ~04:05 WIB
 * (before KNJ went live) to prove the pending card renders correctly.
 * Live state at write time: TokenCount 5, ListRequests empty — so
 * Phase A must show the honest empty state, not a KNJ card.
 */
import { chromium } from 'playwright';
import { execFileSync } from 'child_process';

const SITE = 'https://xanpad-xenon231techs-projects.vercel.app';
const RPC = 'https://rpc.latest.testnets.gno.land:443';
// Real KNJ pending row as returned by ListRequests() at ~04:05 WIB,
// before the deployer finished the launch. Used ONLY as a stubbed
// RPC answer in Phase B to exercise the render path.
const KNJ_PENDING_QEVAL = '("KNJ|Kenjutsu|Always KNJ|g15mwenezpmxx0ahcclmwn60p38sx7wvk6a7mge0|1720098|pending|https://2es0svd0ln7k9vkp.public.blob.vercel-storage.com/tokens/mxf6qjuz-nk91sz.png" string)';

const results = [];
function check(name, ok, detail) {
  results.push({ name, ok: !!ok, detail: detail || '' });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ' — ' + detail : ''}`);
}

function curlRpc(url) {
  return execFileSync('curl', ['-s', '--max-time', '30', '-A', 'Mozilla/5.0', url], { encoding: 'utf-8', maxBuffer: 10 * 1024 * 1024 });
}

async function runPhase(browser, stubPending) {
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const page = await ctx.newPage();
  const errors = [];
  page.on('console', (m) => { if (m.type() === 'error') errors.push('console: ' + m.text()); });
  page.on('pageerror', (e) => errors.push('pageerror: ' + e.message));
  await page.route('**/abci_query?**', async (route) => {
    const url = route.request().url();
    try {
      const u = new URL(url);
      const expr = Buffer.from(decodeURIComponent(u.searchParams.get('data') || ''), 'base64').toString('utf-8');
      if (stubPending && expr.includes('ListRequests')) {
        const body = JSON.stringify({ result: { response: { ResponseBase: { Error: null, Data: Buffer.from(KNJ_PENDING_QEVAL).toString('base64') } } } });
        await route.fulfill({ status: 200, contentType: 'application/json', body });
        return;
      }
      const body = curlRpc(url);
      await route.fulfill({ status: 200, contentType: 'application/json', body });
    } catch (e) {
      await route.abort();
    }
  });
  await page.goto(SITE, { waitUntil: 'domcontentloaded', timeout: 60000 });
  // Wait until the app has rendered from chain data (stats strip fills).
  try {
    await page.waitForFunction(() => {
      const el = document.getElementById('statTokens');
      return el && el.textContent.trim() !== '—';
    }, { timeout: 60000 });
  } catch (_) { /* record below via statTokens value */ }
  await page.waitForTimeout(1500);
  const state = await page.evaluate(() => {
    const txt = (id) => { const el = document.getElementById(id); return el ? el.textContent.trim() : null; };
    const cards = [...document.querySelectorAll('#pendingGrid .pending-card')].map((c) => ({
      text: c.innerText.replace(/\s+/g, ' ').trim(),
      hasButton: !!c.querySelector('button'),
      hasImg: !!c.querySelector('.symbol-tile img'),
      badge: (c.querySelector('.pending-badge') || {}).textContent || null,
    }));
    return {
      statTokens: txt('statTokens'),
      pendingGridText: txt('pendingGrid'),
      pendingCount: txt('pendingCount'),
      pendingCards: cards,
      liveCards: document.querySelectorAll('#tokenGrid .token-card').length,
      statusLine: txt('statusLine'),
      sectionVisible: !!document.getElementById('pendingSection') &&
        getComputedStyle(document.getElementById('pendingSection')).display !== 'none',
    };
  });
  // 390px overflow check on the same page.
  await page.setViewportSize({ width: 390, height: 844 });
  await page.waitForTimeout(800);
  const overflow = await page.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    innerWidth: window.innerWidth,
  }));
  await ctx.close();
  return { state, errors, overflow };
}

/* The egress proxy hostname resolves to IPv6 first, and Chromium's
 * CONNECT over IPv6 fails/hangs here while curl falls back to IPv4.
 * Resolve the proxy host to IPv4 explicitly before launching. */
import dns from 'node:dns';
const PROXY_URL = new URL(process.env.https_proxy || process.env.HTTPS_PROXY || process.env.http_proxy);
const PROXY_IPV4 = await new Promise((resolve, reject) =>
  dns.lookup(PROXY_URL.hostname, { family: 4 }, (err, addr) => (err ? reject(err) : resolve(addr))));
const PROXY_SERVER = `${PROXY_URL.protocol}//${PROXY_IPV4}:${PROXY_URL.port}`;

const browser = await chromium.launch({
  executablePath: process.env.HOME + '/.cache/ms-playwright/chromium_headless_shell-1255/chrome-headless-shell-linux64/chrome-headless-shell',
  args: ['--no-sandbox'],
  // The VM reaches the internet only through the egress proxy in the
  // env; Chromium does not read proxy env vars on its own. (The
  // 127.0.0.1:8899 proxy from the demo-video session no longer listens.)
  proxy: { server: PROXY_SERVER, username: PROXY_URL.username, password: PROXY_URL.password, bypass: 'localhost,127.0.0.1' },
});

console.log('=== Phase A: production + live RPC ===');
const a = await runPhase(browser, false);
check('A1 production page loads, pending section visible', a.state.sectionVisible);
check('A2 live TokenCount rendered as 5', a.state.statTokens === '5', 'statTokens=' + a.state.statTokens);
check('A3 live grid shows 5 token cards', a.state.liveCards === 5, 'cards=' + a.state.liveCards);
check('A4 empty state shown (no pending requests live)', /No pending launches/.test(a.state.pendingGridText || ''), JSON.stringify(a.state.pendingGridText));
check('A5 no pending cards when none pending', a.state.pendingCards.length === 0, 'cards=' + a.state.pendingCards.length);
check('A6 no console/page errors', a.errors.length === 0, a.errors.join(' | ').slice(0, 300));
check('A7 no horizontal overflow at 390px', a.overflow.scrollWidth === a.overflow.innerWidth, `scrollWidth=${a.overflow.scrollWidth} innerWidth=${a.overflow.innerWidth}`);

console.log('=== Phase B: production page + stubbed KNJ-pending ListRequests ===');
const b = await runPhase(browser, true);
check('B1 pending card rendered for KNJ', b.state.pendingCards.length === 1, 'cards=' + b.state.pendingCards.length);
const card = b.state.pendingCards[0] || {};
check('B2 badge says PENDING', card.badge === 'PENDING', 'badge=' + card.badge);
check('B3 card shows Kenjutsu / KNJ + description', /Kenjutsu/.test(card.text || '') && /KNJ/.test(card.text || '') && /Always KNJ/.test(card.text || ''), (card.text || '').slice(0, 200));
check('B4 card shows creator + block height + deploying text', /g15mwene/.test(card.text || '') && /1720098/.test(card.text || '') && /Deploying — waiting for chain approval/.test(card.text || ''), (card.text || '').slice(0, 300));
check('B5 card shows token image', card.hasImg === true);
check('B6 card has NO price / MC / Buy / GNOT', !/GNOT|Buy|Market cap|MC /.test(card.text || '') && !card.hasButton, (card.text || '').slice(0, 300));
check('B7 pending count label set', /1 pending/.test(b.state.pendingCount || ''), 'count=' + b.state.pendingCount);
check('B8 no console/page errors (stubbed phase)', b.errors.length === 0, b.errors.join(' | ').slice(0, 300));
check('B9 no horizontal overflow at 390px (stubbed phase)', b.overflow.scrollWidth === b.overflow.innerWidth, `scrollWidth=${b.overflow.scrollWidth} innerWidth=${b.overflow.innerWidth}`);

await browser.close();
const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} checks passed.`);
process.exit(failed.length ? 1 : 0);
