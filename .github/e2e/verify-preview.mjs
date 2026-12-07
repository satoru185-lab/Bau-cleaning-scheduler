// Temporary: open Preview tab as admin and print what each access level shows. Writes and ntfy blocked.
import { chromium } from 'playwright';
const url = process.argv[2];
const browser = await chromium.launch();
const ctx = await browser.newContext({ timezoneId: 'America/New_York' });
await ctx.addInitScript(() => localStorage.setItem('savedUser', JSON.stringify({ name: 'Satoru', role: 'admin' })));
await ctx.route(/firestore\.googleapis\.com\/.*\/Write\//, r => r.abort());
await ctx.route(/ntfy\.sh/, r => r.abort());
const page = await ctx.newPage();
const errors = []; page.on('pageerror', e => errors.push(e.message));
await page.goto(url + '?v=' + Date.now());
await page.waitForFunction(() => /occupancy · next 30d/.test(document.body.innerText), null, { timeout: 90000 });
await page.click('#admin-tabs .tab:has-text("Preview")');
await page.waitForFunction(() => document.getElementById('admin-preview-content').innerText.trim().length > 0, null, { timeout: 60000 });
await page.waitForTimeout(3000);
for (const level of ['full', 'standard', 'basic', 'viewonly']) {
  await page.selectOption('#preview-access-select', level);
  await page.waitForTimeout(800);
  const t = await page.evaluate(() => document.getElementById('admin-preview-content').innerText);
  const adminSummary = /occupancy · next 30d/.test(t);
  console.log(`[${level}] chars=${t.length} adminSummaryShown=${adminSummary} claimButtons=${(t.match(/Claim/g)||[]).length}`);
  console.log('   ' + t.replace(/\s+/g, ' ').slice(0, 300));
}
console.log('page errors:', errors.length ? errors.join(' | ') : 'none');
await browser.close();
