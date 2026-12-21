// Temporary check: Unit E check-in setup note and Unit E checklist.
// Firestore writes are blocked and ntfy is captured, so nothing changes in the real data.
import { chromium } from 'playwright';
const url = process.argv[2];
const browser = await chromium.launch();
let fail = 0;
const ok = (c, m) => { console.log((c ? 'PASS ' : 'FAIL ') + m); if (!c) fail++; };

async function open(user, { tz = 'America/New_York', at = null } = {}) {
  const ctx = await browser.newContext({ timezoneId: tz, viewport: { width: 390, height: 844 }, deviceScaleFactor: 2 });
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
  return b ? b.textContent.replace(/\s+/g, ' ') : '';
}, [root, label]);

// ── Admin Schedule tab ──
{
  const s = await open({ name: 'Satoru', role: 'admin' });
  await s.page.waitForFunction(() => /checkouts assigned/.test((document.getElementById('admin-schedule') || {}).innerText || ''), null, { timeout: 90000 });
  await s.page.waitForTimeout(4000);
  const d27 = await blockText(s.page, '#admin-schedule', 'Dec 27');
  const d22 = await blockText(s.page, '#admin-schedule', 'Dec 22');
  const d23 = await blockText(s.page, '#admin-schedule', 'Dec 23');
  const d30 = await blockText(s.page, '#admin-schedule', 'Dec 30');
  console.log('ADMIN Dec 22:', d22); console.log('ADMIN Dec 23:', d23); console.log('ADMIN Dec 27:', d27); console.log('ADMIN Dec 30:', d30);
  ok(/Unit B .*Unit E checks in on Sun, Dec 27 \(A\+B together\).*2 single beds.*Use the Unit E checklist/.test(d27), 'admin Dec 27 Unit B cleaning shows the Unit E setup note');
  ok(/Unit E .*Set up the Unit B living room as 2 single beds/.test(d27), 'admin Dec 27 Unit E check-in tile shows the bed setup');
  ok(/Next check-in is Unit E on Sun, Dec 27/.test(d22), 'admin Dec 22 Unit A cleaning says the next check-in is Unit E');
  ok(!/Unit E|single beds/.test(d23), 'admin Dec 23 Unit B (a Unit B guest comes next) has no Unit E note');
  ok(/Unit E checks in on Wed, Dec 30/.test(d30), 'admin Dec 30 Unit E back-to-back cleaning shows the note');
  await s.page.evaluate(() => [...document.querySelectorAll('#admin-schedule .day-block')].find(x => x.textContent.includes('Dec 27'))?.scrollIntoView());
  await s.page.screenshot({ path: 'admin-dec27.png' });

  // Preview, Full Access
  await s.page.locator('#admin-tabs .tab', { hasText: 'Preview' }).click();
  await s.page.waitForFunction(() => (document.getElementById('admin-preview-content') || {}).innerText?.length > 50, null, { timeout: 60000 });
  await s.page.selectOption('#preview-access-select', 'full');
  await s.page.waitForTimeout(1500);
  const p27 = await blockText(s.page, '#admin-preview-content', 'Dec 27');
  console.log('PREVIEW Dec 27:', p27);
  ok(/Unit B → E.*Unit E checks in on Sun, Dec 27.*2 single beds/.test(p27), 'preview Dec 27 Unit B tile shows → E and the setup note');
  await s.page.evaluate(() => [...document.querySelectorAll('#admin-preview-content .day-block')].find(x => x.textContent.includes('Dec 27'))?.scrollIntoView());
  await s.page.screenshot({ path: 'preview-dec27.png' });
  ok(s.errors.length === 0, 'admin: no page errors ' + s.errors.join(' | '));
  ok(s.writes.length === 0 && s.pushes.length === 0, `admin: no writes (${s.writes.length}) or pushes (${s.pushes.length})`);
  await s.ctx.close();
}

// ── Karl on Dec 27 (clock set to that morning): home card, checklist, hint ──
{
  const s = await open({ name: 'Karl', role: 'cleaner', accessLevel: 'standard', scheduleDays: 14 }, { at: '2026-12-27T15:00:00Z' });
  await s.page.waitForFunction(() => document.querySelector('#next-clean-area .next-clean-card'), null, { timeout: 90000 });
  await s.page.waitForTimeout(3000);
  const card = await s.page.evaluate(() => document.getElementById('next-clean-area').innerText.replace(/\s+/g, ' '));
  console.log('KARL home Dec 27:', card);
  ok(/Unit B \(Unit E\)/.test(card) && /Unit E checks in today \(A\+B together\).*2 single beds.*Use the Unit E checklist/.test(card), 'home card says Unit E check-in, 2 single beds, Unit E checklist');
  await s.page.screenshot({ path: 'karl-home-dec27.png' });
  const sched = await (async () => {
    await s.page.evaluate(() => window.switchTab && window.switchTab('schedule'));
    await s.page.waitForTimeout(2500);
    return blockText(s.page, '#cleaner-view', 'Dec 27');
  })();
  console.log('KARL schedule Dec 27:', sched);
  ok(/Unit B → E.*Unit E checks in today.*2 single beds/.test(sched), 'cleaner schedule tile shows → E and the setup note');
  await s.page.screenshot({ path: 'karl-schedule-dec27.png' });
  await s.page.evaluate(() => window.switchTab && window.switchTab('home'));
  await s.page.waitForTimeout(800);
  await s.page.locator('#next-clean-area .next-clean-card', { hasText: 'Unit B' }).locator('button.open-checklist').click();
  await s.page.waitForTimeout(2000);
  const cl = await s.page.evaluate(() => JSON.parse(localStorage.getItem('clState_Karl') || '{}'));
  console.log('clState:', JSON.stringify(cl));
  ok(cl.unit === 'B' && cl.checklistUnit === 'E', 'checklist opens as Unit B cleaning with the Unit E checklist');
  await s.page.click('.star-btn[data-star="5"]');
  await s.page.click('#start-checklist-btn');
  await s.page.waitForTimeout(5000);
  const hint = await s.page.evaluate(() => (document.getElementById('cl-staging-hint') || {}).innerText?.replace(/\s+/g, ' '));
  const tabs = await s.page.evaluate(() => (document.getElementById('cl-room-tabs') || {}).textContent?.replace(/\s+/g, ' ').slice(0, 600));
  console.log('hint:', hint); console.log('checklist:', tabs);
  ok(/Unit E \(A\+B together\) — Check-in today · you're cleaning Unit B/.test(hint || '') && /2 single beds/.test(hint || '') && !/Use the Unit E checklist/.test(hint || ''), 'checklist top banner says Unit E check-in and 2 single beds');
  ok(/Bathroom 2|Bedroom 2/.test(tabs || ''), 'checklist rooms are the Unit E rooms');
  await s.page.screenshot({ path: 'karl-checklist-dec27.png' });
  ok(s.errors.length === 0, 'Karl: no page errors ' + s.errors.join(' | '));
  await s.ctx.close();
}


// ── Olivia on Jan 1: Unit E checks out, nobody checks in as Unit E that day ──
{
  const s = await open({ name: 'Olivia', role: 'cleaner', accessLevel: 'standard', scheduleDays: 14 }, { at: '2027-01-01T15:00:00Z' });
  await s.page.waitForFunction(() => document.querySelector('#next-clean-area .next-clean-card'), null, { timeout: 90000 });
  await s.page.waitForTimeout(3000);
  const card = await s.page.evaluate(() => document.getElementById('next-clean-area').innerText.replace(/\s+/g, ' '));
  console.log('OLIVIA home Jan 1:', card);
  ok(/Unit A/.test(card) && !/\(Unit E\)|checks in today|Use the Unit E checklist/.test(card), 'Jan 1: no Unit E check-in wording, no Unit E checklist line');
  await s.page.screenshot({ path: 'olivia-home-jan1.png' });
  await s.page.locator('#next-clean-area .next-clean-card', { hasText: 'Unit A' }).first().locator('button.open-checklist').click();
  await s.page.waitForTimeout(2000);
  const cl = await s.page.evaluate(() => JSON.parse(localStorage.getItem('clState_Olivia') || '{}'));
  console.log('clState:', JSON.stringify(cl));
  ok(cl.unit === 'A' && cl.checklistUnit === 'A', 'Jan 1: Unit A cleaning opens the Unit A checklist');
  ok(s.errors.length === 0, 'Olivia: no page errors ' + s.errors.join(' | '));
  await s.ctx.close();
}

// ── Tokyo time admin loads without errors ──
{
  const s = await open({ name: 'Satoru', role: 'admin' }, { tz: 'Asia/Tokyo' });
  await s.page.waitForFunction(() => /checkouts assigned/.test((document.getElementById('admin-schedule') || {}).innerText || ''), null, { timeout: 90000 });
  await s.page.waitForTimeout(3000);
  const d27 = await blockText(s.page, '#admin-schedule', 'Dec 27');
  ok(/Unit E checks in on Sun, Dec 27/.test(d27) && s.errors.length === 0, 'Tokyo: note shows, no errors ' + s.errors.join(' | '));
  await s.ctx.close();
}
await browser.close();
console.log(fail ? `\n${fail} FAILED` : '\nALL PASS');
process.exit(fail ? 1 : 0);
