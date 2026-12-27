// Temporary check: checkout times (admin menu, cleaner card incl. merged Unit E card, checklist, same-day prompt).
// Firestore writes are blocked and ntfy is captured, so nothing changes in the real data.
// Test values are seeded into the page's memory only.
import { chromium } from 'playwright';
const url = process.argv[2];
const browser = await chromium.launch();
let fail = 0;
const ok = (c, m) => { console.log((c ? 'PASS ' : 'FAIL ') + m); if (!c) fail++; };
const MARK = 'let reservationTimes = {};';
const HOOK = MARK + `\nwindow.__t = { co: checkoutTimes, coTime, checkoutChangeTextPrompt, checkoutLineHtml };\n` +
  `Object.assign(checkoutTimes, window.__seedCO || {});\n`;

async function open(user, { tz = 'America/New_York', at = null, width = 390, seedCO = {} } = {}) {
  const ctx = await browser.newContext({ timezoneId: tz, viewport: { width, height: 844 }, deviceScaleFactor: 2 });
  await ctx.addInitScript(([u, co]) => { localStorage.setItem('savedUser', JSON.stringify(u)); window.__seedCO = co; }, [user, seedCO]);
  let hooked = false;
  await ctx.route(r => r.href.split('?')[0] === url || r.href.split('?')[0] === url + 'index.html', async r => {
    const resp = await r.fetch(); let body = await resp.text();
    if (body.includes(MARK)) { body = body.replace(MARK, HOOK); hooked = true; }
    await r.fulfill({ response: resp, body });
  });
  const writes = [];
  await ctx.route(/firestore\.googleapis\.com\/.*\/Write\//, r => { writes.push(r.request().url()); r.abort(); });
  const pushes = [];
  await ctx.route(/ntfy\.sh/, async r => { const q = r.request(); pushes.push({ title: q.headers()['title'], actions: q.headers()['actions'] || '' }); await r.fulfill({ status: 200, body: '{}' }); });
  const page = await ctx.newPage();
  if (at) { await page.clock.install({ time: new Date(at) }); }
  const errors = []; page.on('pageerror', e => errors.push(e.message));
  page.on('dialog', d => d.dismiss());
  await page.goto(url + '?v=' + Date.now());
  if (at) await page.clock.resume();
  return { ctx, page, pushes, errors, writes, hooked: () => hooked };
}
const tile = (page, label, unit) => page.evaluate(([label, unit]) => {
  const b = [...document.querySelectorAll('#admin-schedule .day-block')].find(x => (x.querySelector('.day-header') || {}).textContent?.includes(label));
  if (!b) return null;
  const t = [...b.querySelectorAll('div[style*="border: 2px"]')].find(c => c.innerText.trim().startsWith('Unit ' + unit));
  if (!t) return null;
  const sel = t.querySelector('select.admin-checkout-select');
  return { text: t.innerText.replace(/\s+/g, ' ').slice(0, 300), value: sel ? sel.value : null, opts: sel ? sel.options.length : 0 };
}, [label, unit]);

// ── Admin Schedule (clock: Sun Dec 27, 1 AM) ──
{
  const s = await open({ name: 'Satoru', role: 'admin' }, { width: 1100, at: '2026-12-27T06:00:00Z', seedCO: { '2026-12-27_A_co': '12:00 PM' } });
  await s.page.waitForFunction(() => /checkouts assigned/.test((document.getElementById('admin-schedule') || {}).innerText || ''), null, { timeout: 90000 });
  await s.page.waitForTimeout(5000);
  ok(s.hooked(), 'test hook injected');
  const a = await tile(s.page, 'Dec 27', 'A'), b = await tile(s.page, 'Dec 27', 'B'), e = await tile(s.page, 'Dec 27', 'E');
  console.log('Dec 27 A:', JSON.stringify(a)); console.log('Dec 27 B:', JSON.stringify(b)); console.log('Dec 27 E:', JSON.stringify(e));
  ok(a && a.value === '12:00 PM' && /Late/.test(a.text) && /set by you/.test(a.text), 'Dec 27 A: checkout menu shows 12:00 PM, Late');
  ok(b && b.value === '11:00 AM' && !/⏰ Late/.test(b.text), 'Dec 27 B: checkout 11:00 AM');
  ok(a && a.opts === 11, 'checkout menu 9:00 AM to 2:00 PM');
  ok(e && e.value === null, 'Dec 27 E (check-in only): no checkout menu');
  await s.page.evaluate(() => [...document.querySelectorAll('#admin-schedule .day-block')].find(x => x.textContent.includes('Dec 27'))?.scrollIntoView());
  await s.page.screenshot({ path: 'admin-dec27.png' });
  ok(s.errors.length === 0, 'admin: no page errors ' + s.errors.join(' | '));
  ok(s.pushes.length === 0 && s.writes.length === 0, `admin: no pushes, no writes (${s.pushes.length}, ${s.writes.length})`);
  await s.ctx.close();
}

// ── Karl on Dec 27 at 10 AM: merged Unit E card, checklist, change prompt ──
{
  const s = await open({ name: 'Karl', role: 'cleaner', accessLevel: 'standard', scheduleDays: 14 }, { at: '2026-12-27T15:00:00Z', seedCO: { '2026-12-27_A_co': '12:00 PM' } });
  await s.page.waitForFunction(() => document.querySelectorAll('.next-clean-card').length > 0, null, { timeout: 90000 });
  await s.page.waitForTimeout(4000);
  const home = await s.page.evaluate(() => [...document.querySelectorAll('.next-clean-card')].map(c => c.innerText.replace(/\s+/g, ' ')).join(' || '));
  console.log('Karl home:', home);
  ok(/Unit A checkout 12:00 PM · late checkout/.test(home), 'Karl home card: Unit A checkout 12:00 PM, late checkout');
  ok(!/Unit B checkout/.test(home), 'Karl home card: no line for Unit B (usual 11 AM)');
  await s.page.screenshot({ path: 'karl-dec27.png' });
  await s.page.evaluate(() => window.__t.checkoutChangeTextPrompt('2026-12-27', 'A', '12:30 PM'));
  await s.page.waitForTimeout(1500);
  const p = s.pushes[0] || {};
  console.log('push:', JSON.stringify(p));
  ok(s.pushes.length === 1 && /Unit A checkout now 12:30 PM/.test(p.title || '') && /Text Karl/.test(p.actions) && /late%20checkout/.test(p.actions), 'change today: push with Text Karl and the new time');
  await s.page.evaluate(() => window.__t.checkoutChangeTextPrompt('2026-12-29', 'F', '12:30 PM'));
  await s.page.waitForTimeout(800);
  ok(s.pushes.length === 1, 'change for a later day: no push');
  await s.page.evaluate(() => window.openChecklist('E', '2026-12-27', '0', '0', 'E', 'AB'));
  await s.page.waitForTimeout(4000);
  const html = await s.page.evaluate(() => document.body.innerHTML);
  ok(/Unit A checkout <strong>12:00 PM<\/strong> · late checkout/.test(html), 'checklist banner: Unit A late checkout');
  ok(s.errors.length === 0, 'Karl: no page errors ' + s.errors.join(' | '));
  await s.ctx.close();
}
// ── Spanish ──
{
  const s = await open({ name: 'Karl', role: 'cleaner', accessLevel: 'standard', scheduleDays: 7 }, { at: '2026-12-27T15:00:00Z', seedCO: { '2026-12-27_A_co': '12:00 PM' } });
  await s.page.evaluate(() => localStorage.setItem('appLang', 'es'));
  await s.page.reload();
  await s.page.waitForFunction(() => document.querySelectorAll('.next-clean-card').length > 0, null, { timeout: 90000 });
  await s.page.waitForTimeout(3000);
  const home = await s.page.evaluate(() => [...document.querySelectorAll('.next-clean-card')].map(c => c.innerText.replace(/\s+/g, ' ')).join(' || '));
  console.log('ES home:', home);
  ok(/salida 12:00 PM · salida tardía/.test(home), 'Spanish: late checkout line');
  ok(s.errors.length === 0, 'Spanish: no page errors ' + s.errors.join(' | '));
  await s.ctx.close();
}
await browser.close();
console.log(fail ? `\n${fail} FAILED` : '\nALL PASS');
process.exit(fail ? 1 : 0);
