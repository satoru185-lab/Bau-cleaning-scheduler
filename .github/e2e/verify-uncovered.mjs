// Temporary check: unclaimed checkouts on the admin Schedule tab show the soft red style.
// Firestore writes are blocked and ntfy is captured, so nothing changes in the real data.
import { chromium } from 'playwright';
const url = process.argv[2];
const browser = await chromium.launch();
let fail = 0;
const ok = (c, m) => { console.log((c ? 'PASS ' : 'FAIL ') + m); if (!c) fail++; };
for (const vp of [{ width: 390, height: 844 }, { width: 1200, height: 900 }]) {
  const ctx = await browser.newContext({ timezoneId: 'America/New_York', viewport: vp, deviceScaleFactor: 2 });
  await ctx.addInitScript(u => { localStorage.setItem('savedUser', JSON.stringify(u)); }, { name: 'Satoru', role: 'admin' });
  const writes = []; await ctx.route(/firestore\.googleapis\.com\/.*\/Write\//, r => { writes.push(1); r.abort(); });
  const pushes = []; await ctx.route(/ntfy\.sh/, async r => { pushes.push(1); await r.fulfill({ status: 200, body: '{}' }); });
  const page = await ctx.newPage();
  const errors = []; page.on('pageerror', e => errors.push(e.message)); page.on('dialog', d => d.dismiss());
  await page.goto(url + '?v=' + Date.now());
  await page.waitForFunction(() => /checkouts assigned/.test((document.getElementById('admin-schedule') || {}).innerText || ''), null, { timeout: 90000 });
  await page.waitForTimeout(4000);
  const info = await page.evaluate(() => {
    const sels = [...document.querySelectorAll('#admin-schedule select.admin-assign-select')];
    const red = sels.filter(s => s.classList.contains('needs-cleaner'));
    const tiles = red.map(s => { const t = s.parentElement; const h = t.closest('.day-block').querySelector('.day-header').textContent.trim(); return h + ' ' + t.querySelector('span').textContent.trim() + ' bg=' + getComputedStyle(t).backgroundColor; });
    const claimedOk = [...document.querySelectorAll('#admin-schedule .admin-release-btn')].every(b => !b.closest('div[style]').parentElement.querySelector('.needs-cleaner-label'));
    const legend = /Needs cleaner/.test(document.querySelector('#admin-schedule .card').innerText);
    return { total: sels.length, red: red.length, labels: document.querySelectorAll('#admin-schedule .needs-cleaner-label').length, tiles, claimedOk, legend, summary: document.querySelector('#admin-schedule .card').innerText.replace(/\s+/g, ' ').slice(0, 300) };
  });
  console.log(vp.width, JSON.stringify(info, null, 1));
  ok(info.legend, 'legend shows Needs cleaner');
  ok(info.red === info.labels, 'every red Assign has a Needs a cleaner label');
  ok(info.tiles.every(t => /rgb\(253, 232, 228\)/.test(t)), 'red tiles use the soft red background');
  ok(info.claimedOk, 'claimed tiles have no red label');
  const first = await page.$('#admin-schedule .needs-cleaner-label');
  if (first) { await first.evaluate(e => e.closest('.day-block').scrollIntoView()); await page.evaluate(() => window.scrollBy(0, -60)); }
  await page.screenshot({ path: `admin-uncovered-${vp.width}.png` });
  ok(errors.length === 0, 'no page errors ' + errors.join(' | '));
  ok(writes.length === 0 && pushes.length === 0, 'no writes or pushes');
  await ctx.close();
}
await browser.close();
console.log(fail ? `\n${fail} FAILED` : '\nALL PASS');
process.exit(fail ? 1 : 0);
