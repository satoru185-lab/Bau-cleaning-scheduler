// Temporary check: release / change cleaner on today's cleaning in the admin Schedule tab.
// Firestore writes are blocked and ntfy is captured, so nothing changes in the real data.
import { chromium } from 'playwright';
const [live, local] = process.argv.slice(2);
const browser = await chromium.launch();
let fail = 0;
const ok = (c, m) => { console.log((c ? 'PASS ' : 'FAIL ') + m); if (!c) fail++; };

async function open(url, tz = 'America/New_York') {
  const ctx = await browser.newContext({ timezoneId: tz, viewport: { width: 390, height: 844 }, deviceScaleFactor: 2 });
  await ctx.addInitScript(() => { localStorage.setItem('savedUser', JSON.stringify({ name: 'Satoru', role: 'admin' })); });
  const writes = [];
  await ctx.route(/firestore\.googleapis\.com\/.*\/Write\//, r => { writes.push(r.request().url()); r.abort(); });
  const pushes = [];
  await ctx.route(/ntfy\.sh/, async r => { const q = r.request(); pushes.push({ title: q.headers()['title'], actions: q.headers()['actions'], body: q.postData() }); await r.fulfill({ status: 200, body: '{}' }); });
  const page = await ctx.newPage();
  const errors = []; page.on('pageerror', e => errors.push(e.message));
  const dialogs = []; page.dialogAnswer = true;
  page.on('dialog', d => { dialogs.push(d.message()); page.dialogAnswer ? d.accept() : d.dismiss(); });
  await page.goto(url + '?v=' + Date.now());
  await page.waitForFunction(() => /checkouts assigned/.test((document.getElementById('admin-schedule') || {}).innerText || ''), null, { timeout: 90000 });
  await page.waitForTimeout(6000);
  await page.evaluate(() => { const fb = window._fb; for (const k of ['setDoc', 'deleteDoc', 'addDoc']) { const o = fb[k]; fb[k] = (...a) => { o(...a).catch(() => {}); return Promise.resolve({}); }; } });
  return { ctx, page, pushes, dialogs, errors, writes };
}
const todayTiles = page => page.evaluate(() => {
  const b = document.getElementById('admin-today-anchor');
  if (!b) return null;
  return [...b.querySelectorAll('div[style*="grid"] > div')].map(c => c.innerText.replace(/\s+/g, ' ').trim());
});
const tileA = async page => (await todayTiles(page) || []).find(t => t.startsWith('Unit A')) || '';
const tileHandle = (page, unit) => page.locator('#admin-today-anchor div[style*="grid"] > div').filter({ hasText: new RegExp('^\\s*Unit ' + unit) }).first();

// ── Live page before the change ──
{
  const s = await open(live);
  console.log('LIVE today tiles:', JSON.stringify(await todayTiles(s.page)));
  const t = tileHandle(s.page, 'A');
  const x = t.locator('button:has-text("✕")');
  if (await x.count()) {
    await x.click();
    await s.page.waitForTimeout(3000);
    console.log('LIVE after tapping ✕ on Unit A:', await tileA(s.page), '| dialogs', JSON.stringify(s.dialogs), '| writes tried', s.writes.length);
  } else console.log('LIVE: no ✕ on Unit A today');
  console.log('LIVE errors:', JSON.stringify(s.errors));
  await s.page.screenshot({ path: 'live-today.png' });
  await s.ctx.close();
}

// ── New page: release ──
{
  const s = await open(local);
  const before = await tileA(s.page);
  console.log('NEW today Unit A:', before);
  ok(/Olivia/.test(before) && /Release/.test(before) && /Change to/.test(before), 'today shows Release and Change to on a claimed cleaning');
  await s.page.evaluate(() => document.getElementById('admin-today-anchor').scrollIntoView());
  await s.page.screenshot({ path: 'new-today.png' });
  // decline first: nothing changes
  s.page.dialogAnswer = false;
  await tileHandle(s.page, 'A').locator('.admin-release-btn').click();
  await s.page.waitForTimeout(2000);
  ok(/✓ Olivia/.test(await tileA(s.page)), 'Cancel on the release question keeps Olivia');
  // accept, with a double tap
  s.page.dialogAnswer = true; s.dialogs.length = 0;
  await tileHandle(s.page, 'A').locator('.admin-release-btn').dblclick();
  await s.page.waitForTimeout(3000);
  const after = await tileA(s.page);
  console.log('NEW after Release:', after, '| dialogs', JSON.stringify(s.dialogs));
  ok(s.dialogs.length === 1 && /Release Olivia from Unit A on Fri, Dec 18/.test(s.dialogs[0]), 'one release question for a double tap');
  ok(!/✓ Olivia/.test(after) && /Assign…/.test(after), 'tile is open with Assign… after release');
  ok(s.pushes.length === 0, 'no push for a release');
  ok(s.errors.length === 0, 'no page errors ' + s.errors.join(' | '));
  await s.page.screenshot({ path: 'new-released.png' });
  await s.ctx.close();
}

// ── New page: change to another cleaner ──
{
  const s = await open(local);
  const sel = tileHandle(s.page, 'A').locator('.admin-change-select');
  const names = await sel.locator('option').allInnerTexts();
  console.log('Change to options:', JSON.stringify(names));
  ok(!names.includes('Olivia') && names.length > 1, 'Change to lists the other cleaners');
  const pick = names.find(n => n === 'Angelica') || names[1];
  s.page.dialogAnswer = false;
  await sel.selectOption(pick);
  await s.page.waitForTimeout(2000);
  ok(/✓ Olivia/.test(await tileA(s.page)), 'Cancel on the switch question keeps Olivia');
  s.page.dialogAnswer = true; s.dialogs.length = 0;
  await tileHandle(s.page, 'A').locator('.admin-change-select').selectOption(pick);
  await s.page.waitForTimeout(4000);
  const after = await tileA(s.page);
  console.log('NEW after Change to', pick, ':', after, '| dialogs', JSON.stringify(s.dialogs));
  console.log('pushes:', JSON.stringify(s.pushes));
  const banner = await s.page.evaluate(() => { const b = document.getElementById('sms-prompt-banner'); return b ? b.innerText.replace(/\s+/g, ' ') : null; });
  console.log('banner:', banner);
  ok(new RegExp('Switch Unit A on Fri, Dec 18 from Olivia to ' + pick).test(s.dialogs[0] || ''), 'switch question names both cleaners');
  ok(new RegExp('✓ ' + pick).test(after), 'tile shows the new cleaner');
  ok(s.pushes.some(p => p.body === `Satoru reassigned Unit A on Fri, Dec 18 from Olivia to ${pick}`), 'reassign push as before');
  ok(s.pushes.some(p => new RegExp(`Text ${pick}, sms:`).test(p.actions || '')), 'push carries a Text button for the new cleaner');
  ok(banner && new RegExp(`${pick}.*now has Unit A today`).test(banner) && new RegExp(`Text ${pick}`).test(banner), 'in-app banner offers a one-tap text');
  await s.page.screenshot({ path: 'new-changed.png' });
  ok(s.errors.length === 0, 'no page errors ' + s.errors.join(' | '));
  await s.ctx.close();
}

// ── Tokyo time: page loads, controls there ──
{
  const s = await open(local, 'Asia/Tokyo');
  const n = await s.page.evaluate(() => document.querySelectorAll('#admin-schedule .admin-release-btn').length);
  ok(n > 0 && s.errors.length === 0, `Tokyo: ${n} Release buttons, no errors`);
  await s.ctx.close();
}
await browser.close();
console.log(fail ? `\n${fail} FAILED` : '\nALL PASS');
process.exit(fail ? 1 : 0);
