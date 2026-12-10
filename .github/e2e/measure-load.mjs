// Temporary: time how long the admin Schedule tab takes to show, on a phone-like
// connection. Writes and ntfy are blocked so nothing changes in the real data.
// Usage: node measure-load.mjs <label>=<url> [<label>=<url> ...]
import { chromium } from 'playwright';
const targets = process.argv.slice(2).map(a => { const i = a.indexOf('='); return [a.slice(0, i), a.slice(i + 1)]; });
const PROFILES = {
  wifi:    { latency: 40,  downloadThroughput: 20e6 / 8, uploadThroughput: 5e6 / 8, cpu: 2 },
  slow4g:  { latency: 150, downloadThroughput: 4e6 / 8,  uploadThroughput: 1e6 / 8, cpu: 4 },
};
const browser = await chromium.launch();
const summary = [];
async function oneLoad(page, url, label) {
  const t0 = Date.now();
  await page.goto(url + (url.includes('?') ? '&' : '?') + 'v=' + Date.now(), { waitUntil: 'commit' });
  let first = null, err = null;
  try {
    await page.waitForFunction(() => {
      const el = document.getElementById('admin-schedule');
      return el && /occupancy · next 30d/.test(el.innerText) && /checkouts assigned/.test(el.innerText) && el.querySelectorAll('*').length > 50;
    }, null, { timeout: 120000, polling: 50 });
    first = Date.now() - t0;
  } catch (e) { err = e.message.split('\n')[0]; }
  // let background refreshes finish, then read the numbers
  await page.waitForTimeout(15000);
  const info = await page.evaluate(() => {
    const t = (document.getElementById('admin-schedule') || {}).innerText || '';
    const occ = (t.match(/[^\n]*occupancy · next 30d[^\n]*/) || [''])[0].trim();
    const asg = (t.match(/✓ \d+\/\d+ checkouts assigned/) || [''])[0];
    const checkoutRows = (t.match(/Checkout/g) || []).length;
    return { occ, asg, checkoutRows, len: t.length };
  });
  return { first, err, ...info };
}
for (const [label, url] of targets) {
  for (const tz of ['America/New_York', 'Asia/Tokyo']) {
    for (const [pname, p] of Object.entries(tz === 'Asia/Tokyo' ? { wifi: PROFILES.wifi } : PROFILES)) {
      const ctx = await browser.newContext({ timezoneId: tz, viewport: { width: 390, height: 844 } });
      await ctx.addInitScript(() => { if (!localStorage.getItem('savedUser')) localStorage.setItem('savedUser', JSON.stringify({ name: 'Satoru', role: 'admin' })); });
      await ctx.route(/firestore\.googleapis\.com\/.*\/Write\//, r => r.abort());
      await ctx.route(/ntfy\.sh/, r => r.abort());
      const page = await ctx.newPage();
      const errors = []; page.on('pageerror', e => errors.push(e.message));
      page.on('console', m => { const s = m.text(); if (/iCal (sources|loaded)|Admin schedule|refreshed/i.test(s)) console.log(`   [${label} ${tz} ${pname}] console: ${s.slice(0, 160)}`); });
      const cdp = await ctx.newCDPSession(page);
      await cdp.send('Network.enable');
      await cdp.send('Network.emulateNetworkConditions', { offline: false, latency: p.latency, downloadThroughput: p.downloadThroughput, uploadThroughput: p.uploadThroughput });
      await cdp.send('Emulation.setCPUThrottlingRate', { rate: p.cpu });
      const runs = [];
      runs.push(['fresh (first ever open)', await oneLoad(page, url, label)]);
      runs.push(['reopen within 15 min', await oneLoad(page, url, label)]);
      await page.evaluate(() => { const k = 'bauICal_v5'; const r = localStorage.getItem(k); if (r) { const o = JSON.parse(r); o.ts = Date.now() - 3 * 3600e3; localStorage.setItem(k, JSON.stringify(o)); } localStorage.removeItem('bauBookingSync_v1'); });
      runs.push(['reopen hours later', await oneLoad(page, url, label)]);
      await page.evaluate(() => { const k = 'bauICal_v5'; const r = localStorage.getItem(k); if (r) { const o = JSON.parse(r); o.ts = Date.now() - 3 * 3600e3; localStorage.setItem(k, JSON.stringify(o)); } });
      runs.push(['reopen hours later (2)', await oneLoad(page, url, label)]);
      for (const [name, r] of runs) {
        const line = `${label.padEnd(5)} ${tz.padEnd(17)} ${pname.padEnd(7)} ${name.padEnd(24)} schedule shown in ${r.first == null ? 'FAILED ' + r.err : (r.first / 1000).toFixed(1) + ' s'} | ${r.occ} | ${r.asg} | checkout labels ${r.checkoutRows}`;
        console.log(line); summary.push(line);
      }
      if (errors.length) { const l = `${label} ${tz} ${pname} page errors: ${errors.join(' | ')}`; console.log(l); summary.push(l); }
      await ctx.close();
    }
  }
}
await browser.close();
console.log('\n===== SUMMARY =====\n' + summary.join('\n'));
