// Temporary: load the LIVE admin page and print the occupancy line. Writes and ntfy blocked.
import { chromium } from 'playwright';
const browser = await chromium.launch();
for (const tz of ['America/New_York', 'Asia/Tokyo']) {
  const ctx = await browser.newContext({ timezoneId: tz });
  await ctx.addInitScript(() => localStorage.setItem('savedUser', JSON.stringify({ name: 'Satoru', role: 'admin' })));
  await ctx.route(/firestore\.googleapis\.com\/.*\/Write\//, r => r.abort());
  await ctx.route(/ntfy\.sh/, r => r.abort());
  const page = await ctx.newPage();
  const errors = []; page.on('pageerror', e => errors.push(e.message)); page.on('console', m => { if (/Booking log|bookings/i.test(m.text())) console.log('   console:', m.text().slice(0, 200)); });
  await page.goto((process.argv[2] || 'https://satoru185-lab.github.io/Bau-cleaning-scheduler/') + '?v=' + Date.now());
  await page.waitForFunction(() => /occupancy · next 30d/.test(document.body.innerText), null, { timeout: 90000 });
  await page.waitForFunction(() => /· last (30d|\d+ day)/.test(document.body.innerText) && !/—<\/strong> · last 30d$/.test(document.body.innerText), null, { timeout: 30000 }).catch(() => {});
  await page.waitForFunction(() => /\d+%<?\/?[a-z]*>? · last|% · last/.test(document.body.innerText), null, { timeout: 40000 }).catch(() => console.log('   (no past % within 40s)'));
  const line = await page.evaluate(() => (document.body.innerText.match(/[^\n]*occupancy · next 30d[^\n]*/) || [''])[0].trim());
  const hasLog = await page.evaluate(() => typeof BookingLog === 'object');
  console.log(`[${tz}] "${line}" BookingLog loaded: ${hasLog}${errors.length ? ' errors: ' + errors.join(' | ') : ''}`);
  await ctx.close();
}
await browser.close();
