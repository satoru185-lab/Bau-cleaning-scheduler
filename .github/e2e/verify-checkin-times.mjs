// Temporary check: check-in times (admin menu source + early marks, cleaner views, same-day change prompt).
// Firestore writes are blocked and ntfy is captured, so nothing changes in the real data.
// Test-only values are seeded into the page's memory, not Firestore.
import { chromium } from 'playwright';
const url = process.argv[2];
const browser = await chromium.launch();
let fail = 0;
const ok = (c, m) => { console.log((c ? 'PASS ' : 'FAIL ') + m); if (!c) fail++; };
const MARK = 'let reservationTimes = {};';
const HOOK = MARK + `\nwindow.__t = { ct: checkinTimes, rt: reservationTimes, ciTimeSource, timeToMin, isEarlyCheckin, checkinChangeTextPrompt };\n` +
  `Object.assign(reservationTimes, window.__seedRT || {}); Object.assign(checkinTimes, window.__seedCT || {});\n`;

async function open(user, { tz = 'America/New_York', at = null, width = 390, seedRT = {}, seedCT = {} } = {}) {
  const ctx = await browser.newContext({ timezoneId: tz, viewport: { width, height: 844 }, deviceScaleFactor: 2 });
  await ctx.addInitScript(([u, rt, ct]) => { localStorage.setItem('savedUser', JSON.stringify(u)); window.__seedRT = rt; window.__seedCT = ct; }, [user, seedRT, seedCT]);
  let hooked = false;
  await ctx.route(r => r.href.split('?')[0] === url || r.href.split('?')[0] === url + 'index.html', async r => {
    const resp = await r.fetch(); let body = await resp.text();
    if (body.includes(MARK)) { body = body.replace(MARK, HOOK); hooked = true; }
    await r.fulfill({ response: resp, body });
  });
  const writes = [];
  await ctx.route(/firestore\.googleapis\.com\/.*\/Write\//, r => { writes.push(r.request().url()); r.abort(); });
  const pushes = [];
  await ctx.route(/ntfy\.sh/, async r => { const q = r.request(); pushes.push({ title: q.headers()['title'], actions: q.headers()['actions'] || '', body: q.postData() }); await r.fulfill({ status: 200, body: '{}' }); });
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
  const sel = [...t.querySelectorAll('select')].find(s => (s.getAttribute('onchange') || '').includes('setCheckinTime'));
  return { text: t.innerText.replace(/\s+/g, ' '), value: sel ? sel.value : null, opts: sel ? [...sel.options].map(o => o.value) : [] };
}, [label, unit]);

// ── Admin Schedule: Airbnb-email time, a time set by hand, the default ──
{
  const s = await open({ name: 'Satoru', role: 'admin' }, { width: 1100,
    seedRT: { HMP2PERM2T: '2:00 PM' }, seedCT: { '2026-12-28_F_ci': '3:30 PM' } });
  await s.page.waitForFunction(() => /checkouts assigned/.test((document.getElementById('admin-schedule') || {}).innerText || ''), null, { timeout: 90000 });
  await s.page.waitForTimeout(5000);
  ok(s.hooked(), 'test hook injected');
  const unit = await s.page.evaluate(() => ({ a: window.__t.timeToMin('1:30 PM'), b: window.__t.timeToMin('10:00 AM'), c: window.__t.isEarlyCheckin('3:30 PM'), d: window.__t.isEarlyCheckin('4:00 PM'), e: window.__t.isEarlyCheckin('5:00 PM') }));
  ok(unit.a === 810 && unit.b === 600 && unit.c && !unit.d && !unit.e, 'time helpers ' + JSON.stringify(unit));
  // Re-render so the seeded times are drawn
  await s.page.evaluate(() => document.getElementById('admin-schedule').dispatchEvent(new Event('rerender')));
  await s.page.waitForTimeout(2500);
  const f26 = await tile(s.page, 'Dec 26', 'F');
  const f28 = await tile(s.page, 'Dec 28', 'F');
  const f31 = await tile(s.page, 'Dec 31', 'F');
  console.log('Dec 26 F:', JSON.stringify(f26 && { t: f26.text, v: f26.value }));
  console.log('Dec 28 F:', JSON.stringify(f28 && { t: f28.text, v: f28.value }));
  console.log('Dec 31 F:', JSON.stringify(f31 && { t: f31.text, v: f31.value }));
  ok(f26 && f26.value === '2:00 PM' && /Early/.test(f26.text) && /from Airbnb email/.test(f26.text), 'Dec 26 F: Airbnb-email time 2:00 PM, marked Early');
  ok(f28 && f28.value === '3:30 PM' && /set by you/.test(f28.text) && /Early/.test(f28.text), 'Dec 28 F: time set by hand wins (3:30 PM)');
  ok(f31 && f31.value === '4:00 PM' && !/Early|from Airbnb|set by you/.test(f31.text), 'Dec 31 F: default 4:00 PM, no notes');
  ok(f26 && f26.opts.length === 17 && f26.opts[0] === '10:00 AM' && f26.opts.includes('12:30 PM'), 'menu runs 10:00 AM to 6:00 PM in half hours');
  await s.page.evaluate(() => [...document.querySelectorAll('#admin-schedule .day-block')].find(x => x.textContent.includes('Dec 26'))?.scrollIntoView());
  await s.page.screenshot({ path: 'admin-dec26.png' });
  ok(s.errors.length === 0, 'admin: no page errors ' + s.errors.join(' | '));
  ok(s.pushes.length === 0 && s.writes.length === 0, `admin: no pushes, no writes (${s.pushes.length}, ${s.writes.length})`);
  await s.ctx.close();
}

// ── Karl on Dec 28 at 10 AM: early time on his card; change prompts for his cleaning and his staging ──
{
  const s = await open({ name: 'Karl', role: 'cleaner', accessLevel: 'standard', scheduleDays: 14 },
    { at: '2026-12-28T15:00:00Z', seedRT: { HMKBSTMQ9B: '1:00 PM' } });
  await s.page.waitForFunction(() => /Unit F/.test(document.body.innerText) && document.querySelectorAll('.next-clean-card').length > 0, null, { timeout: 90000 });
  await s.page.waitForTimeout(4000);
  const home = await s.page.evaluate(() => [...document.querySelectorAll('.next-clean-card')].map(c => c.innerText.replace(/\s+/g, ' ')).join(' || '));
  console.log('Karl home:', home);
  ok(/1:00 PM/.test(home) && /early check-in/.test(home), 'Karl Dec 28 home card: done by 1:00 PM, early check-in');
  await s.page.screenshot({ path: 'karl-dec28.png' });
  const writesBefore = s.writes.length;
  console.log('writes from the normal page load (blocked):', writesBefore);
  await s.page.evaluate(() => window.__t.checkinChangeTextPrompt('2026-12-28', 'F', '12:30 PM'));
  await s.page.waitForTimeout(1500);
  const banner = await s.page.evaluate(() => (document.getElementById('sms-prompt-banner') || {}).innerText || '');
  console.log('pushes:', JSON.stringify(s.pushes)); console.log('banner:', banner.replace(/\s+/g, ' '));
  const p1 = s.pushes[0] || {};
  ok(s.pushes.length === 1 && /Unit F check-in now 12:30 PM/.test(p1.title || '') && /Text Karl/.test(p1.actions) && /checking%20in%20early%20at%2012%3A30%20PM/.test(p1.actions), 'change for Unit F today: one push with a Text Karl button and the new early time');
  ok(/Karl/.test(banner) && /old check-in time/.test(banner), 'change for Unit F today: in-app banner with a text');
  await s.page.evaluate(() => window.__t.checkinChangeTextPrompt('2026-12-28', 'C', '2:00 PM'));
  await s.page.waitForTimeout(2500);
  const p2 = s.pushes[1] || {};
  console.log('push 2:', JSON.stringify(p2));
  ok(s.pushes.length === 2 && /Text Karl/.test(p2.actions) && /stage%20it%20before%20then/.test(p2.actions), 'change for Unit C (staging) today: Text Karl to stage before then');
  await s.page.evaluate(() => window.__t.checkinChangeTextPrompt('2026-12-30', 'F', '1:00 PM'));
  await s.page.waitForTimeout(1000);
  ok(s.pushes.length === 2, 'change for a later day: no push');
  ok(s.errors.length === 0, 'Karl: no page errors ' + s.errors.join(' | '));
  ok(s.writes.length === writesBefore, 'Karl: the change prompts write nothing');
  await s.ctx.close();
}

// ── Before 9 AM: the 9 AM text will carry the new time, so no prompt ──
{
  const s = await open({ name: 'Karl', role: 'cleaner', accessLevel: 'standard', scheduleDays: 7 }, { at: '2026-12-28T12:30:00Z' });
  await s.page.waitForFunction(() => !!window.__t, null, { timeout: 60000 });
  await s.page.waitForTimeout(3000);
  await s.page.evaluate(() => window.__t.checkinChangeTextPrompt('2026-12-28', 'F', '12:30 PM'));
  await s.page.waitForTimeout(1500);
  ok(s.pushes.length === 0, 'change before 9 AM: no push');
  await s.ctx.close();
}

// ── Spanish label on the cleaner card ──
{
  const s = await open({ name: 'Karl', role: 'cleaner', accessLevel: 'standard', scheduleDays: 7 }, { at: '2026-12-28T15:00:00Z', seedRT: { HMKBSTMQ9B: '1:00 PM' } });
  await s.page.evaluate(() => localStorage.setItem('appLang', 'es'));
  await s.page.reload();
  await s.page.waitForFunction(() => document.querySelectorAll('.next-clean-card').length > 0, null, { timeout: 90000 });
  await s.page.waitForTimeout(3000);
  const home = await s.page.evaluate(() => [...document.querySelectorAll('.next-clean-card')].map(c => c.innerText.replace(/\s+/g, ' ')).join(' || '));
  console.log('ES home:', home);
  ok(/entrada temprana/.test(home), 'Spanish: early check-in label');
  ok(s.errors.length === 0, 'Spanish: no page errors ' + s.errors.join(' | '));
  await s.ctx.close();
}
await browser.close();
console.log(fail ? `\n${fail} FAILED` : '\nALL PASS');
process.exit(fail ? 1 : 0);
