// Temporary check: standard access sees every unit's status each day, with no cleaner names.
// Firestore writes are blocked and ntfy is captured, so nothing changes in the real data.
import { chromium } from 'playwright';
const url = process.argv[2];
const browser = await chromium.launch();
let fail = 0;
const ok = (c, m) => { console.log((c ? 'PASS ' : 'FAIL ') + m); if (!c) fail++; };
const NAMES = ['Angelica', 'Olivia', 'Katy', 'Atsuko', 'Magdalena', 'Karl', 'Satoru', 'Molly', 'Carl'];

async function open(user, { tz = 'America/New_York', width = 390 } = {}) {
  const ctx = await browser.newContext({ timezoneId: tz, viewport: { width, height: 844 }, deviceScaleFactor: 2 });
  await ctx.addInitScript(u => { localStorage.setItem('savedUser', JSON.stringify(u)); }, user);
  const writes = [];
  await ctx.route(/firestore\.googleapis\.com\/.*\/Write\//, r => { writes.push(r.request().url()); r.abort(); });
  const pushes = [];
  await ctx.route(/ntfy\.sh/, async r => { pushes.push(r.request().url()); await r.fulfill({ status: 200, body: '{}' }); });
  const page = await ctx.newPage();
  const errors = []; page.on('pageerror', e => errors.push(e.message));
  page.on('dialog', d => d.dismiss());
  await page.goto(url + '?v=' + Date.now());
  return { ctx, page, pushes, errors, writes };
}
// Per day: list of [unit, text] tiles
const days = (page, root) => page.evaluate(root => [...document.querySelectorAll(root + ' .day-block')].map(b => ({
  head: b.querySelector('.day-header').innerText.trim(),
  tiles: [...b.querySelectorAll('.slots > .slot')].map(s => s.innerText.replace(/\s+/g, ' ').trim()),
})), root);
const unitsOf = tiles => tiles.map(t => (t.match(/^Unit ([A-F])/) || [])[1]).filter(Boolean);
function coverage(list) {
  // Every unit A, B, C, F (or E standing in for A+B) says something each day
  return list.filter(d => {
    const u = new Set(unitsOf(d.tiles));
    const ab = (u.has('A') && u.has('B')) || u.has('E');
    return !(ab && u.has('C') && u.has('F'));
  });
}
const nameHits = (text, self) => NAMES.filter(n => n !== self && new RegExp('\\b' + n + '\\b').test(text));

// ── Karl, standard access, real cleaner view ──
for (const who of [{ name: 'Karl', level: 'standard' }, { name: 'Angelica', level: 'standard' }]) {
  const s = await open({ name: who.name, role: 'cleaner', accessLevel: who.level, scheduleDays: 14 });
  await s.page.waitForFunction(() => document.querySelectorAll('#schedule-container .day-block').length > 3, null, { timeout: 90000 });
  await s.page.waitForTimeout(4000);
  await s.page.evaluate(() => window.switchTab && window.switchTab('schedule'));
  await s.page.waitForTimeout(1500);
  const list = await days(s.page, '#schedule-container');
  const access = await s.page.evaluate(() => currentUser && currentUser.accessLevel);
  console.log(`${who.name} accessLevel in app: ${access}, ${list.length} days`);
  for (const d of list.slice(0, 15)) console.log('  ' + d.head + ' | ' + d.tiles.join(' | '));
  ok(list.length >= 14, `${who.name}: every day in the 14-day window is listed (${list.length})`);
  const missing = coverage(list);
  ok(missing.length === 0, `${who.name}: every day shows all units ${missing.map(d => d.head).join(', ')}`);
  const txt = await s.page.evaluate(() => document.getElementById('schedule-container').innerText);
  const hits = nameHits(txt, who.name);
  ok(hits.length === 0, `${who.name}: no other cleaner names on the schedule ${hits.join(',')}`);
  ok(/Occupied/.test(txt) && /Check-in/.test(txt), `${who.name}: occupied and check-in tiles present`);
  const d21 = list.find(d => /Dec 21/.test(d.head));
  console.log('  Dec 21:', d21 && d21.tiles.join(' | '));
  if (who.name === 'Karl') ok(d21 && d21.tiles.some(t => /^Unit B .*Stage for check-in.*✓ Taken/.test(t)), 'Karl Dec 21: Unit B staging shows Taken, not Angelica');
  await s.page.screenshot({ path: `${who.name.toLowerCase()}-standard.png`, fullPage: false });
  ok(s.errors.length === 0, `${who.name}: no page errors ` + s.errors.join(' | '));
  ok(s.pushes.length === 0, `${who.name}: no pushes`);
  await s.ctx.close();
}

// ── Basic access unchanged (open or mine only, no grayed tiles) ──
{
  const s = await open({ name: 'Karl', role: 'cleaner', accessLevel: 'basic', scheduleDays: 14 });
  await s.page.waitForFunction(() => document.querySelectorAll('#schedule-container .day-block').length > 0, null, { timeout: 90000 });
  await s.page.waitForTimeout(4000);
  const access = await s.page.evaluate(() => currentUser && currentUser.accessLevel);
  const offs = await s.page.evaluate(() => document.querySelectorAll('#schedule-container .slot-off').length);
  console.log('basic test accessLevel in app:', access, 'off tiles:', offs);
  if (access === 'basic') ok(offs === 0, 'basic access: no grayed unit tiles (unchanged)');
  await s.ctx.close();
}

// ── Admin Preview: Standard vs Full ──
{
  const s = await open({ name: 'Satoru', role: 'admin' }, { width: 1100 });
  await s.page.waitForFunction(() => /checkouts assigned/.test((document.getElementById('admin-schedule') || {}).innerText || ''), null, { timeout: 90000 });
  await s.page.locator('#admin-tabs .tab', { hasText: 'Preview' }).click();
  await s.page.waitForFunction(() => (document.getElementById('admin-preview-content') || {}).innerText?.length > 50, null, { timeout: 60000 });
  await s.page.selectOption('#preview-access-select', 'standard');
  await s.page.waitForTimeout(1500);
  const std = await days(s.page, '#admin-preview-content');
  const stdTxt = await s.page.evaluate(() => document.getElementById('admin-preview-content').innerText);
  const desc = await s.page.evaluate(() => document.getElementById('preview-access-desc').innerText);
  console.log('Preview standard desc:', desc);
  for (const d of std.slice(0, 10)) console.log('  STD ' + d.head + ' | ' + d.tiles.join(' | '));
  ok(coverage(std).length === 0, 'Preview Standard: every day shows all units ' + coverage(std).map(d => d.head).join(','));
  const hits = nameHits(stdTxt, '(Preview)');
  ok(hits.length === 0, 'Preview Standard: no cleaner names ' + hits.join(','));
  await s.page.screenshot({ path: 'preview-standard.png' });
  await s.page.selectOption('#preview-access-select', 'full');
  await s.page.waitForTimeout(1500);
  const fullTxt = await s.page.evaluate(() => document.getElementById('admin-preview-content').innerText);
  ok(nameHits(fullTxt, '').length > 0, 'Preview Full: still shows names');
  ok(s.errors.length === 0, 'admin: no page errors ' + s.errors.join(' | '));
  ok(s.pushes.length === 0 && s.writes.length === 0, `admin: no pushes, no writes (${s.writes.length})`);
  await s.ctx.close();
}
// ── Spanish labels ──
{
  const ctxUser = { name: 'Karl', role: 'cleaner', accessLevel: 'standard', scheduleDays: 7 };
  const s = await open(ctxUser);
  await s.page.evaluate(() => { localStorage.setItem('appLang', 'es'); });
  await s.page.reload();
  await s.page.waitForFunction(() => document.querySelectorAll('#schedule-container .slot-off').length > 0, null, { timeout: 90000 });
  await s.page.waitForTimeout(2000);
  const txt = await s.page.evaluate(() => document.getElementById('schedule-container').innerText);
  ok(/Ocupada|Libre|Check-in/.test(txt), 'Spanish: grayed tiles use Spanish labels');
  ok(s.errors.length === 0, 'Spanish: no page errors ' + s.errors.join(' | '));
  await s.ctx.close();
}
await browser.close();
console.log(fail ? `\n${fail} FAILED` : '\nALL PASS');
process.exit(fail ? 1 : 0);
