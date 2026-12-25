import { chromium } from 'playwright';
const url = process.argv[2];
const browser = await chromium.launch();
let fail = 0;
const ok = (c, m) => { console.log((c ? 'PASS ' : 'FAIL ') + m); if (!c) fail++; };
async function open(user, at) {
  const ctx = await browser.newContext({ timezoneId: 'America/New_York', viewport: { width: 390, height: 844 } });
  await ctx.addInitScript(u => { localStorage.setItem('savedUser', JSON.stringify(u)); }, user);
  const writes = []; await ctx.route(/firestore\.googleapis\.com\/.*\/Write\//, r => { writes.push(1); r.abort(); });
  await ctx.route(/ntfy\.sh/, r => r.fulfill({ status: 200, body: '{}' }));
  const page = await ctx.newPage();
  if (at) await page.clock.install({ time: new Date(at) });
  const errors = []; page.on('pageerror', e => errors.push(e.message)); page.on('dialog', d => d.dismiss());
  await page.goto(url + '?v=' + Date.now());
  if (at) await page.clock.resume();
  return { ctx, page, errors, writes };
}
// Angelica now (Dec 25): next clean Dec 26 Unit C plus a Dec 26 Stage Unit F card
{
  const s = await open({ name: 'Angelica', role: 'cleaner', accessLevel: 'standard', scheduleDays: 14 });
  await s.page.waitForFunction(() => document.querySelector('#next-clean-area .next-clean-card'), null, { timeout: 90000 });
  await s.page.waitForTimeout(4000);
  const home = await s.page.evaluate(() => document.getElementById('next-clean-area').innerText.replace(/\s+/g, ' '));
  console.log('Angelica home (Dec 25):', home);
  ok(/Unit C/.test(home) && /Stage for check-in Sat, Dec 26 Unit F .*Leave the air mattress and extra linen sets out for guests \(no need to set it up\) .*Available on Sat, Dec 26/i.test(home), 'Dec 25: Home shows Dec 26 Unit C and a Dec 26 Stage Unit F card with the air mattress note');
  ok(!/Unit A/.test(home), 'Unit A (already staged) has no card before the day');
  ok(s.errors.length === 0 && s.writes.length === 0, 'no errors, no writes ' + s.errors.join(' | '));
  await s.ctx.close();
}
// Angelica on Dec 26: F card is live with Mark staged
{
  const s = await open({ name: 'Angelica', role: 'cleaner', accessLevel: 'standard', scheduleDays: 14 }, '2026-12-26T15:00:00Z');
  await s.page.waitForFunction(() => document.querySelector('#next-clean-area .staging-card'), null, { timeout: 90000 });
  await s.page.waitForTimeout(3000);
  const home = await s.page.evaluate(() => document.getElementById('next-clean-area').innerText.replace(/\s+/g, ' '));
  console.log('Angelica home (Dec 26):', home);
  ok(/Stage today Unit F .*no need to set it up\) Mark staged/i.test(home), 'Dec 26: Stage today Unit F with Mark staged');
  ok(s.errors.length === 0, 'no errors ' + s.errors.join(' | '));
  await s.ctx.close();
}
// Karl now (Dec 25): no change for a cleaner with no staging
{
  const s = await open({ name: 'Karl', role: 'cleaner', accessLevel: 'standard', scheduleDays: 14 });
  await s.page.waitForFunction(() => document.querySelector('#next-clean-area .next-clean-card, #next-clean-area .card'), null, { timeout: 90000 });
  await s.page.waitForTimeout(3000);
  const home = await s.page.evaluate(() => document.getElementById('next-clean-area').innerText.replace(/\s+/g, ' '));
  console.log('Karl home (Dec 25):', home);
  ok(s.errors.length === 0, 'Karl: no errors ' + s.errors.join(' | '));
  await s.ctx.close();
}
await browser.close();
console.log(fail ? `\n${fail} FAILED` : '\nALL PASS');
process.exit(fail ? 1 : 0);
