import { chromium } from 'playwright';
const browser = await chromium.launch(); let fail = 0;
for (const user of [{ name: 'Satoru', role: 'admin' }, { name: 'Angelica', role: 'cleaner', accessLevel: 'standard', scheduleDays: 14 }]) {
  const ctx = await browser.newContext({ timezoneId: 'America/New_York' });
  await ctx.addInitScript(u => localStorage.setItem('savedUser', JSON.stringify(u)), user);
  await ctx.route(/firestore\.googleapis\.com\/.*\/Write\//, r => r.abort());
  await ctx.route(/ntfy\.sh/, r => r.fulfill({ status: 200, body: '{}' }));
  const page = await ctx.newPage(); const errors = []; page.on('pageerror', e => errors.push(e.message));
  await page.goto(process.argv[2] + '?v=' + Date.now());
  await page.waitForTimeout(12000);
  const html = await page.content();
  const ok = errors.length === 0 && html.includes('Air mattress and extra linens are left out');
  console.log((ok ? 'PASS ' : 'FAIL ') + user.name + ' ' + errors.join(' | ')); if (!ok) fail++;
  await ctx.close();
}
await browser.close(); console.log(fail ? 'FAILED' : 'ALL PASS'); process.exit(fail ? 1 : 0);
