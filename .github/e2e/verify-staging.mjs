// Temporary check: staging tasks (check-in with no cleaning that day).
// Firestore writes are blocked and ntfy is captured, so nothing changes in the real data.
import { chromium } from 'playwright';
const url = process.argv[2];
const browser = await chromium.launch();
let fail = 0;
const ok = (c, m) => { console.log((c ? 'PASS ' : 'FAIL ') + m); if (!c) fail++; };

async function open(user, { tz = 'America/New_York', at = null, width = 390 } = {}) {
  const ctx = await browser.newContext({ timezoneId: tz, viewport: { width, height: 844 }, deviceScaleFactor: 2 });
  await ctx.addInitScript(u => { localStorage.setItem('savedUser', JSON.stringify(u)); }, user);
  const writes = [];
  await ctx.route(/firestore\.googleapis\.com\/.*\/Write\//, r => { writes.push(r.request().url()); r.abort(); });
  const pushes = [];
  await ctx.route(/ntfy\.sh/, async r => { const q = r.request(); pushes.push({ title: q.headers()['title'], body: q.postData() }); await r.fulfill({ status: 200, body: '{}' }); });
  const page = await ctx.newPage();
  if (at) { await page.clock.install({ time: new Date(at) }); }
  const errors = []; page.on('pageerror', e => errors.push(e.message));
  page.on('dialog', d => d.dismiss());
  await page.goto(url + '?v=' + Date.now());
  if (at) await page.clock.resume();
  return { ctx, page, pushes, errors, writes };
}
const blockText = (page, root, label) => page.evaluate(([root, label]) => {
  const b = [...document.querySelectorAll(root + ' .day-block')].find(x => (x.querySelector('.day-header') || {}).textContent?.includes(label));
  return b ? b.innerText.replace(/\s+/g, ' ') : '';
}, [root, label]);
const tileText = (page, label, unit) => page.evaluate(([label, unit]) => {
  const b = [...document.querySelectorAll('#admin-schedule .day-block')].find(x => (x.querySelector('.day-header') || {}).textContent?.includes(label));
  if (!b) return '';
  const t = [...b.querySelectorAll('div[style*="border: 2px"]')].find(c => c.innerText.trim().startsWith('Unit ' + unit));
  return t ? t.innerText.replace(/\s+/g, ' ') : '';
}, [label, unit]);

// ── Admin Schedule tab (real time: Mon Dec 21) ──
{
  const s = await open({ name: 'Satoru', role: 'admin' }, { width: 1100 });
  await s.page.waitForFunction(() => /checkouts assigned/.test((document.getElementById('admin-schedule') || {}).innerText || ''), null, { timeout: 90000 });
  await s.page.waitForTimeout(5000);
  const b21 = await tileText(s.page, 'Dec 21', 'B');
  const c21 = await tileText(s.page, 'Dec 21', 'C');
  const b25 = await tileText(s.page, 'Dec 25', 'B');
  const c28 = await tileText(s.page, 'Dec 28', 'C');
  const e15 = await tileText(s.page, 'Jan 15', 'E');
  const e27 = await tileText(s.page, 'Dec 27', 'E');
  console.log('Dec 21 B:', b21); console.log('Dec 21 C:', c21); console.log('Dec 25 B:', b25); console.log('Dec 28 C:', c28); console.log('Jan 15 E:', e15); console.log('Dec 27 E:', e27);
  ok(/Stage: heat up · lights on/.test(b21) && /Angelica \(cleaning that day\)/.test(b21) && /Staged ✓/.test(b21), 'Dec 21 Unit B check-in: staging goes to Angelica, with Change and Staged buttons');
  ok(!/Stage/.test(c21), 'Dec 21 Unit C cleaning tile has no staging box');
  ok(/Needs someone to stage/.test(b25), 'Dec 25 Unit B (no cleanings that day): needs someone to stage');
  ok(/Karl \(cleaning that day\)/.test(c28), 'Dec 28 Unit C staging goes to Karl (cleaning F)');
  ok(/Stage A \+ B for Unit E · B living room as 2 singles/.test(e15) && /Needs someone/.test(e15), 'Jan 15 Unit E check-in: stage A + B with the bed setup');
  ok(!/Stage/.test(e27), 'Dec 27 Unit E check-in (A and B both cleaned) has no staging');
  await s.page.evaluate(() => [...document.querySelectorAll('#admin-schedule .day-block')].find(x => x.textContent.includes('Dec 21'))?.scrollIntoView());
  await s.page.screenshot({ path: 'admin-dec21.png' });

  // Pick Karl for Dec 25 (write is blocked; the page shows it right away from its local copy)
  const sel = s.page.locator('#admin-schedule .day-block', { hasText: 'Dec 25' }).locator('select.admin-stage-select').first();
  await sel.selectOption('Karl');
  await s.page.waitForTimeout(2500);
  const b25b = await tileText(s.page, 'Dec 25', 'B');
  console.log('Dec 25 B after pick:', b25b);
  ok(/Karl/.test(b25b) && !/cleaning that day/.test(b25b) && /Back to that day's cleaner/.test(await s.page.locator('#admin-schedule .day-block', { hasText: 'Dec 25' }).locator('select.admin-stage-select').first().innerHTML()), 'Dec 25 pick shows Karl with a way back to the default');
  ok(s.pushes.length === 0, 'future-day staging pick sends no push');
  ok(s.writes.length > 0, `pick tried to save (blocked): ${s.writes.length} write call(s)`);
  await s.page.evaluate(() => [...document.querySelectorAll('#admin-schedule .day-block')].find(x => x.textContent.includes('Dec 25'))?.scrollIntoView());
  await s.page.screenshot({ path: 'admin-dec25-pick.png' });

  // Preview, Full Access
  await s.page.locator('#admin-tabs .tab', { hasText: 'Preview' }).click();
  await s.page.waitForFunction(() => (document.getElementById('admin-preview-content') || {}).innerText?.length > 50, null, { timeout: 60000 });
  await s.page.selectOption('#preview-access-select', 'full');
  await s.page.waitForTimeout(1500);
  const p21 = await blockText(s.page, '#admin-preview-content', 'Dec 21');
  console.log('PREVIEW Dec 21:', p21);
  ok(/Unit B 🏠 Stage for check-in · Done by 4:00 PM ✓ Angelica/.test(p21), 'preview Full Access Dec 21 shows Unit B staging by Angelica');
  await s.page.evaluate(() => [...document.querySelectorAll('#admin-preview-content .day-block')].find(x => x.textContent.includes('Dec 21'))?.scrollIntoView());
  await s.page.screenshot({ path: 'preview-dec21.png' });
  ok(s.errors.length === 0, 'admin: no page errors ' + s.errors.join(' | '));
  await s.ctx.close();
}

// ── Angelica today (Dec 21): home staging card, schedule row, Mark staged ──
{
  const s = await open({ name: 'Angelica', role: 'cleaner', accessLevel: 'standard', scheduleDays: 14 });
  await s.page.waitForFunction(() => document.querySelector('#next-clean-area .staging-card'), null, { timeout: 90000 });
  await s.page.waitForTimeout(3000);
  const home = await s.page.evaluate(() => document.getElementById('next-clean-area').innerText.replace(/\s+/g, ' '));
  console.log('ANGELICA home:', home);
  ok(/Stage today Unit B .*Check-in at 4:00 PM .*Turn the heat up and turn on a few lights/i.test(home), 'home has a Stage today card for Unit B');
  await s.page.screenshot({ path: 'angelica-home.png' });
  await s.page.evaluate(() => window.switchTab && window.switchTab('schedule'));
  await s.page.waitForTimeout(2500);
  const sched = await blockText(s.page, '#cleaner-view', 'Dec 21');
  console.log('ANGELICA schedule Dec 21:', sched);
  ok(/Unit B 🏠 Stage for check-in · Done by 4:00 PM Mark staged ✓/.test(sched), 'schedule shows the Unit B staging row with Mark staged');
  await s.page.screenshot({ path: 'angelica-schedule.png' });
  await s.page.evaluate(() => window.switchTab && window.switchTab('home'));
  await s.page.waitForTimeout(800);
  await s.page.locator('#next-clean-area .staging-card button.stage-btn').click();
  await s.page.waitForTimeout(2500);
  const home2 = await s.page.evaluate(() => document.getElementById('next-clean-area').innerText.replace(/\s+/g, ' '));
  console.log('ANGELICA home after tap:', home2, JSON.stringify(s.pushes));
  ok(/✅ Staged/.test(home2), 'tapping Mark staged shows ✅ Staged');
  ok(s.pushes.some(p => /Unit B staged/.test(p.title || '')), 'Satoru would get a "Unit B staged" push (captured, not sent)');
  await s.page.screenshot({ path: 'angelica-staged.png' });
  ok(s.errors.length === 0, 'Angelica: no page errors ' + s.errors.join(' | '));
  await s.ctx.close();
}

// ── Karl on Dec 28 morning: F cleaning card plus Unit C staging card ──
{
  const s = await open({ name: 'Karl', role: 'cleaner', accessLevel: 'standard', scheduleDays: 14 }, { at: '2026-12-28T15:00:00Z' });
  await s.page.waitForFunction(() => document.querySelector('#next-clean-area .staging-card'), null, { timeout: 90000 });
  await s.page.waitForTimeout(3000);
  const home = await s.page.evaluate(() => document.getElementById('next-clean-area').innerText.replace(/\s+/g, ' '));
  console.log('KARL home Dec 28:', home);
  ok(/Unit F/.test(home) && /Stage today Unit C/i.test(home), 'Karl Dec 28: Unit F cleaning card and Unit C staging card');
  await s.page.screenshot({ path: 'karl-dec28.png' });
  ok(s.errors.length === 0, 'Karl: no page errors ' + s.errors.join(' | '));
  await s.ctx.close();
}

// ── Karl today: upcoming list shows Dec 28 staging ──
{
  const s = await open({ name: 'Karl', role: 'cleaner', accessLevel: 'standard', scheduleDays: 14 });
  await s.page.waitForFunction(() => /Dec 2/.test((document.getElementById('my-claims-list') || {}).innerText || ''), null, { timeout: 90000 });
  await s.page.waitForTimeout(3000);
  const list = await s.page.evaluate(() => document.getElementById('my-claims-list').innerText.replace(/\s+/g, ' '));
  console.log('KARL upcoming:', list);
  ok(/Dec 28 — Unit F.*Dec 28 — 🏠 Stage Unit C/.test(list), 'Karl upcoming list has Dec 28 Stage Unit C after his F cleaning');
  ok(s.errors.length === 0, 'Karl today: no page errors ' + s.errors.join(' | '));
  await s.ctx.close();
}

// ── Tokyo time admin loads without errors ──
{
  const s = await open({ name: 'Satoru', role: 'admin' }, { tz: 'Asia/Tokyo' });
  await s.page.waitForFunction(() => /checkouts assigned/.test((document.getElementById('admin-schedule') || {}).innerText || ''), null, { timeout: 90000 });
  await s.page.waitForTimeout(3000);
  ok(s.errors.length === 0, 'Tokyo admin: no errors ' + s.errors.join(' | '));
  await s.ctx.close();
}
await browser.close();
console.log(fail ? `\n${fail} FAILED` : '\nALL PASS');
process.exit(fail ? 1 : 0);
