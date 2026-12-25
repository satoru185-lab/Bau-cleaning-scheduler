import { chromium } from 'playwright';
const url = process.argv[2];
const browser = await chromium.launch();
let fail = 0;
const ok = (c, m) => { console.log((c ? 'PASS ' : 'FAIL ') + m); if (!c) fail++; };
async function open(user, at) {
  const ctx = await browser.newContext({ timezoneId: 'America/New_York', viewport: { width: 1100, height: 900 } });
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
{
  const s = await open({ name: 'Satoru', role: 'admin' });
  await s.page.waitForFunction(() => /checkouts assigned/.test((document.getElementById('admin-schedule') || {}).innerText || ''), null, { timeout: 90000 });
  await s.page.waitForTimeout(5000);
  const f = await s.page.evaluate(() => {
    const b = [...document.querySelectorAll('#admin-schedule .day-block')].find(x => (x.querySelector('.day-header') || {}).textContent?.includes('Dec 26'));
    const t = b && [...b.querySelectorAll('div[style*="border: 2px"]')].find(c => c.innerText.trim().startsWith('Unit F'));
    return t ? t.innerText.replace(/\s+/g, ' ') : '';
  });
  console.log('admin Dec 26 F:', f);
  ok(/Angelica/.test(f) && /Set up the air mattress/.test(f) && /Edit note/.test(f) && !/Staged & Ready/.test(f), 'admin Dec 26 Unit F: Angelica, air mattress note, not staged');
  ok(s.errors.length === 0 && s.writes.length === 0, 'admin: no errors, no writes ' + s.errors.join(' | '));
  await s.ctx.close();
}
{
  const s = await open({ name: 'Angelica', role: 'cleaner', accessLevel: 'standard', scheduleDays: 14 }, '2026-12-26T15:00:00Z');
  await s.page.waitForFunction(() => document.querySelector('#next-clean-area .staging-card'), null, { timeout: 90000 });
  await s.page.waitForTimeout(3000);
  const home = await s.page.evaluate(() => document.getElementById('next-clean-area').innerText.replace(/\s+/g, ' '));
  console.log('Angelica Dec 26 home:', home);
  ok(/Unit F .*Set up the air mattress/i.test(home), 'Angelica Dec 26: Stage Unit F card shows the air mattress note');
  ok(s.errors.length === 0 && s.writes.length === 0, 'cleaner: no errors, no writes ' + s.errors.join(' | '));
  await s.ctx.close();
}
await browser.close();
console.log(fail ? `\n${fail} FAILED` : '\nALL PASS');
process.exit(fail ? 1 : 0);
