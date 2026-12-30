import { chromium } from 'playwright';
const url = process.argv[2];
const browser = await chromium.launch(); let fail = 0;
const ok = (c, m) => { console.log((c ? 'PASS ' : 'FAIL ') + m); if (!c) fail++; };
async function look(user, tz, at) {
  const ctx = await browser.newContext({ timezoneId: tz, viewport: { width: 1100, height: 900 } });
  await ctx.addInitScript(u => localStorage.setItem('savedUser', JSON.stringify(u)), user);
  let writes = 0; await ctx.route(/firestore\.googleapis\.com\/.*\/Write\//, r => { writes++; r.abort(); });
  await ctx.route(/ntfy\.sh/, r => r.fulfill({ status: 200, body: '{}' }));
  const page = await ctx.newPage(); const errors = []; page.on('pageerror', e => errors.push(e.message));
  if (at) await page.clock.install({ time: new Date(at) });
  await page.goto(url + '?v=' + Date.now());
  if (at) await page.clock.resume();
  let out;
  if (user.role === 'admin') {
    await page.waitForFunction(() => /checkouts assigned/.test((document.getElementById('admin-schedule') || {}).innerText || ''), null, { timeout: 90000 });
    await page.waitForTimeout(4000);
    out = await page.evaluate(() => { const a = document.getElementById('admin-today-anchor'); return a ? a.querySelector('.day-header').innerText.replace(/\s+/g, ' ') : 'none'; });
  } else {
    await page.waitForFunction(() => document.querySelector('#next-clean-area .next-clean-card, #next-clean-area .card'), null, { timeout: 90000 });
    await page.waitForTimeout(4000);
    out = await page.evaluate(() => document.getElementById('next-clean-area').innerText.replace(/\s+/g, ' ').slice(0, 220));
  }
  await ctx.close();
  return { out, errors, writes };
}
// 1) real time now; 2) 8:30 PM ET Jan 3 = 10:30 AM Jan 4 in Tokyo; 3) 11:30 PM ET Dec 31 (Tokyo: Jan 1 1:30 PM)
for (const at of [null, '2027-01-04T01:30:00Z', '2027-01-01T04:30:00Z']) {
  const nyA = await look({ name: 'Satoru', role: 'admin' }, 'America/New_York', at);
  const tkA = await look({ name: 'Satoru', role: 'admin' }, 'Asia/Tokyo', at);
  console.log(`[${at || 'now'}] admin today NY: ${nyA.out} | Tokyo: ${tkA.out}`);
  ok(nyA.out === tkA.out && nyA.out !== 'none' && !tkA.errors.length, `admin "today" is the same in Tokyo (${at || 'now'})`);
  const nyC = await look({ name: 'Angelica', role: 'cleaner', accessLevel: 'standard', scheduleDays: 14 }, 'America/New_York', at);
  const tkC = await look({ name: 'Angelica', role: 'cleaner', accessLevel: 'standard', scheduleDays: 14 }, 'Asia/Tokyo', at);
  console.log(`[${at || 'now'}] cleaner NY: ${nyC.out}\n   Tokyo: ${tkC.out}`);
  ok(nyC.out === tkC.out && !tkC.errors.length, `cleaner Home is the same in Tokyo (${at || 'now'})`);
}
await browser.close(); console.log(fail ? `${fail} FAILED` : 'ALL PASS'); process.exit(fail ? 1 : 0);
