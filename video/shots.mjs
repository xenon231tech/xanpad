/* Screenshot capture for the Xanpad demo video.
 * - Live Vercel frontend with real Onyx v2 state: the public Gno RPC sends no
 *   CORS headers, so abci_query calls are fulfilled server-side via curl
 *   (Playwright route interception). The data is unaltered pass-through.
 * - Gnoweb realm pages, live.
 * All numbers on screen are the real on-chain values (post-buy: XAN has
 * 1 trade, price 0.032012, MC 32.012 GNOT; K untouched at 0.0300).
 */
import { chromium } from 'playwright';
import { execFileSync } from 'child_process';

const OUT = '/home/hatch/workspace/gnome-tavern-xanpad/video';
const DEPLOYER = 'g1wxpdsh7kt77eg4pm4wc2jx9lm5q5afnx6y053r';
const SITE = 'https://xanpad-xenon231techs-projects.vercel.app';

function rpcRoute(page) {
  return page.route('**/abci_query?**', async (route) => {
    const url = route.request().url();
    try {
      const body = execFileSync('curl', ['-s', '--max-time', '30', url], {
        maxBuffer: 10 * 1024 * 1024,
      });
      await route.fulfill({ status: 200, contentType: 'application/json', body });
    } catch (e) {
      console.error('rpc route failed for', url, String(e).slice(0, 200));
      await route.abort();
    }
  });
}

const browser = await chromium.launch({
  // Installed playwright (1.49.1) expects headless_shell-1148, but the
  // cache only has -1255; point at the cached binary directly.
  executablePath: '/home/hatch/.cache/ms-playwright/chromium_headless_shell-1255/chrome-headless-shell-linux64/chrome-headless-shell',
  proxy: { server: 'http://127.0.0.1:8899', bypass: 'localhost,127.0.0.1' },
  args: ['--ignore-certificate-errors'],
});
const ctx = await browser.newContext({ viewport: { width: 1920, height: 1080 } });

async function shoot(url, out, waitMs = 9000) {
  const page = await ctx.newPage();
  await rpcRoute(page);
  await page.goto(url, { waitUntil: 'networkidle', timeout: 90000 });
  await page.waitForTimeout(waitMs);
  await page.screenshot({ path: `${OUT}/${out}` });
  console.log(out, 'done');
  await page.close();
}

// ---- 1. Live homepage (hero + stats + XAN/K cards) ----
await shoot(`${SITE}/`, 'live-home.png', 10000);
// ---- 2. XAN detail modal (chart + live buy/sell quotes) ----
await shoot(`${SITE}/?token=XAN`, 'live-xan-modal.png', 10000);
// ---- 3. K detail modal ----
await shoot(`${SITE}/?token=K`, 'live-k-modal.png', 9000);
// ---- 4. Launch form (15 GNOT fee line) ----
await shoot(`${SITE}/?view=launch`, 'live-launch-form.png', 9000);
// ---- 5. Activity feed (real on-chain trade: the 1 GNOT XAN buy) ----
await shoot(`${SITE}/?view=activity`, 'live-activity.png', 9000);

// ---- 6. Gnoweb realm pages ----
const g = await ctx.newPage();
for (const [name, realm] of [
  ['registry', 'xanpad_registry_v2'],
  ['xan-token', 'xanpad_token_v2_xan'],
  ['xan-pool', 'xanpad_pool_v2_xan'],
]) {
  await g.goto(`https://latest.testnets.gno.land/r/${DEPLOYER}/${realm}`, {
    waitUntil: 'networkidle',
    timeout: 90000,
  });
  await g.waitForTimeout(3000);
  await g.screenshot({ path: `${OUT}/gnoweb-${name}.png` });
  console.log(`gnoweb-${name} done`);
}
await g.close();

await browser.close();
console.log('ALL SHOTS DONE');
