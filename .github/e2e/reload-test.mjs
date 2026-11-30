// Temporary test: load the admin schedule many times and record what it shows.
// Firestore writes and ntfy pushes are blocked so the test changes nothing.
import { chromium } from 'playwright';
const [,, baseUrl, label, runs = '15', tz = 'America/New_York'] = process.argv;
const browser = await chromium.launch();
const ctx = await browser.newContext({ timezoneId: tz });
await ctx.addInitScript(() => {
  if (!localStorage.getItem('savedUser')) localStorage.setItem('savedUser', JSON.stringify({ name: 'Satoru', role: 'admin' }));
});
await ctx.route(/firestore\.googleapis\.com\/.*\/Write\//, r => r.abort());
await ctx.route(/ntfy\.sh/, r => r.abort());
const page = await ctx.newPage();
const results = [];
page.on('console', m => { const t = m.text(); if (/iCal/.test(t)) console.log('   console:', t.slice(0, 300)); });
for (let i = 1; i <= +runs; i++) {
  const t0 = Date.now();
  if (i === 1) await page.goto(baseUrl); else await page.reload();
  let text = 'TIMEOUT';
  try {
    await page.waitForFunction(() => document.body.innerText.includes('occupancy · next 30d'), null, { timeout: 90000 });
    text = await page.evaluate(() => {
      const t = document.body.innerText;
      const occ = (t.match(/(\S+)\s*occupancy · next 30d/) || [])[1];
      const assigned = (t.match(/(\d+\/\d+) checkouts assigned/) || [])[1];
      const warn = t.includes('Calendar data may not be loading') ? ' WARNING' : '';
      return `occupancy=${occ} checkouts=${assigned}${warn}`;
    });
  } catch (e) {}
  results.push(`${label} ${tz} load #${i}: ${text} (${((Date.now() - t0) / 1000).toFixed(1)}s)`);
  console.log(results.at(-1));
  if (i === 1) await page.waitForTimeout(3000);
}
await browser.close();
