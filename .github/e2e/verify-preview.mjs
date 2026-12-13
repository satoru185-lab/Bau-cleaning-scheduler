// Temporary check: Preview > Full Access lists every unit, assign push wording, no admin claims.
// Firestore writes are blocked and ntfy is captured, so nothing changes in the real data.
import { chromium } from 'playwright';
const url = process.argv[2];
const browser = await chromium.launch();
let fail = 0;
const ok = (c, m) => { console.log((c ? 'PASS ' : 'FAIL ') + m); if (!c) fail++; };
for (const tz of ['America/New_York', 'Asia/Tokyo']) {
  const ctx = await browser.newContext({ timezoneId: tz, viewport: { width: 390, height: 844 }, deviceScaleFactor: 2 });
  await ctx.addInitScript(() => { localStorage.setItem('savedUser', JSON.stringify({ name: 'Satoru', role: 'admin' })); });
  await ctx.route(/firestore\.googleapis\.com\/.*\/Write\//, r => r.abort());
  const pushes = [];
  await ctx.route(/ntfy\.sh/, async r => { const q = r.request(); pushes.push({ title: q.headers()['title'], body: q.postData() }); await r.fulfill({ status: 200, body: '{}' }); });
  const page = await ctx.newPage();
  const errors = []; page.on('pageerror', e => errors.push(e.message));
  await page.goto(url + '?v=' + Date.now());
  await page.waitForFunction(() => /checkouts assigned/.test((document.getElementById('admin-schedule') || {}).innerText || ''), null, { timeout: 90000 });
  await page.waitForTimeout(6000);
  const adminText = await page.evaluate(() => document.getElementById('admin-schedule').innerText);
  // Preview tab
  await page.click('#admin-tabs .tab:has-text("Preview")');
  await page.waitForFunction(() => document.querySelectorAll('#admin-preview-content .day-block').length > 5, null, { timeout: 60000 });
  await page.waitForTimeout(2000);
  const prev = await page.evaluate(() => {
    const blocks = [...document.querySelectorAll('#admin-preview-content .day-block')];
    return {
      access: document.getElementById('preview-access-select').value,
      days: blocks.length,
      perDay: blocks.slice(0, 40).map(b => ({ h: b.querySelector('.day-header').innerText.trim(), units: [...b.querySelectorAll('.slot')].map(s => s.innerText.replace(/\s+/g, ' ').trim()) })),
      off: document.querySelectorAll('#admin-preview-content .slot-off').length,
      occ: [...document.querySelectorAll('#admin-preview-content .slot-off')].filter(s => /Occupied/.test(s.innerText)).length,
      liveButtons: [...document.querySelectorAll('#admin-preview-content button')].filter(b => !b.disabled).length,
      buttons: document.querySelectorAll('#admin-preview-content button').length,
    };
  });
  console.log(`--- ${tz}: preview ${prev.access}, ${prev.days} days, ${prev.off} grayed tiles (${prev.occ} occupied), buttons ${prev.buttons} (${prev.liveButtons} live)`);
  for (const d of prev.perDay.slice(0, 25)) console.log('  ' + d.h + ' | ' + d.units.join(' || '));
  ok(prev.access === 'full', 'Preview opens on Full Access');
  ok(prev.off > 0 && prev.occ > 0, 'grayed tiles shown, including occupied');
  ok(prev.liveButtons === 0, 'Preview buttons are look-only');
  // every future day lists A, B, C, F (or E standing in for A/B) at least
  const allHaveUnits = prev.perDay.every(d => ['C', 'F'].every(u => d.units.some(x => x.startsWith('Unit ' + u))));
  ok(allHaveUnits, 'every day lists Units C and F');
  const orderOk = prev.perDay.every(d => { const us = d.units.map(x => x.charAt(5)); return us.join('') === [...us].sort().join(''); });
  ok(orderOk, 'units in order A-F each day');
  // compare status with admin schedule for first days: count "Occupied" in day blocks
  const adminOcc = await page.evaluate(() => [...document.querySelectorAll('#admin-schedule .day-block')].filter(b => !b.style.opacity).slice(0, 30).map(b => ({ h: b.querySelector('.day-header').innerText.trim(), occ: (b.innerText.match(/Occupied/g) || []).length, na: (b.innerText.match(/N\/A \(Unit E\)/g) || []).length })));
  let mism = 0;
  for (const a of adminOcc) { const p = prev.perDay.find(d => d.h.split('·')[0].trim() === a.h.split('·')[0].trim()); if (!p) continue; const po = p.units.filter(x => /Occupied/.test(x)).length, pn = p.units.filter(x => /N\/A/.test(x)).length; if (po !== a.occ || pn > a.na) { mism++; console.log(`  mismatch ${a.h}: admin occ ${a.occ} na ${a.na}, preview occ ${po} na ${pn}`); } }
  ok(mism === 0, 'Occupied / N/A tiles match the Schedule tab day by day');
  const d27 = prev.perDay.find(d => /DEC 27/i.test(d.h));
  if (d27) { const ua = d27.units.find(x => x.startsWith('Unit A')) || ''; console.log('  Dec 27 Unit A:', ua.replace(/\s+/g, ' ')); ok(/TBD/.test(ua) && !/N\/A/.test(ua), 'Dec 27 Unit A is open to the waitlist (E check-in day)'); }
  if (tz === 'America/New_York') {
    await page.screenshot({ path: 'preview-full.png', fullPage: false });
    await page.evaluate(() => { const a = document.querySelectorAll('#admin-preview-content .day-block')[6]; if (a) a.scrollIntoView(); });
    await page.screenshot({ path: 'preview-full-2.png' });
  }
  // Other access levels unchanged (no grayed tiles)
  for (const lvl of ['standard', 'basic', 'viewonly']) {
    const n = await page.evaluate(l => { const s = document.getElementById('preview-access-select'); s.value = l; s.dispatchEvent(new Event('change')); return document.querySelectorAll('#admin-preview-content .slot-off').length; }, lvl);
    ok(n === 0, `${lvl}: no grayed tiles`);
  }
  // Push wording: stub Firestore calls so the functions run without writing
  pushes.length = 0;
  const res = await page.evaluate(async () => {
    const fb = window._fb; const saved = { ...fb };
    let existing = null; const writes = [];
    fb.getDoc = async () => ({ exists: () => !!existing, data: () => existing });
    fb.setDoc = async (ref, d) => { writes.push(['set', d]); };
    fb.addDoc = async () => ({});
    fb.deleteDoc = async () => {};
    await adminAssign('2027-01-01_A', '2027-01-01', 'A', 'Olivia');
    existing = { cleaner: 'Karl' };
    await adminAssign('2027-01-01_A', '2027-01-01', 'A', 'Olivia');
    existing = null;
    await claimSlot('2027-01-01_A', '2027-01-01', 'A');
    const banner = !!document.getElementById('cal-prompt');
    Object.assign(fb, saved);
    return { writes: writes.length, banner };
  });
  await page.waitForTimeout(1500);
  console.log('  pushes:', JSON.stringify(pushes));
  ok(pushes.some(p => p.body === 'Satoru assigned Unit A on Fri, Jan 1 to Olivia' && p.title === 'Unit A assigned'), 'assign push wording');
  ok(pushes.some(p => p.body === 'Satoru reassigned Unit A on Fri, Jan 1 from Karl to Olivia'), 'reassign push wording');
  ok(!pushes.some(p => /claimed/.test(p.body || '')), 'no "claimed" push for admin');
  ok(res.writes === 2 && !res.banner, 'admin claim writes nothing and shows no calendar banner');
  // Unit E checkout days: A/B claims saved as unit E with slotUnit
  const cf = await page.evaluate(async () => {
    const out = {};
    const fb = window._fb; const saved = { ...fb }; const writes = [];
    fb.getDoc = async () => ({ exists: () => false, data: () => null });
    fb.setDoc = async (ref, d) => { writes.push(d); };
    fb.addDoc = async () => ({});
    for (const [d, u] of [['2027-01-01','A'],['2027-01-01','B'],['2027-01-01','C'],['2026-12-13','A'],['2026-12-11','A']]) {
      writes.length = 0;
      await adminAssign(d + '_' + u, d, u, 'Olivia');
      const w = writes[0] || {};
      out[d + '_' + u] = { unit: w.unit, slotUnit: w.slotUnit, cleaner: w.cleaner, date: w.date };
    }
    Object.assign(fb, saved);
    return out;
  });
  console.log('  claim fields:', JSON.stringify(cf));
  ok(cf['2027-01-01_A'].unit === 'E' && cf['2027-01-01_A'].slotUnit === 'A' && cf['2027-01-01_B'].unit === 'E' && cf['2027-01-01_B'].slotUnit === 'B' && cf['2027-01-01_A'].cleaner === 'Olivia', 'Jan 1 A/B assignments saved as Unit E checkout');
  ok(cf['2027-01-01_C'].unit === 'C' && !cf['2027-01-01_C'].slotUnit && cf['2026-12-11_A'].unit === 'A' && !cf['2026-12-11_A'].slotUnit, 'other units and days saved as before');
  console.log('  Dec 13 A:', JSON.stringify(cf['2026-12-13_A']));
  // Cleaner with Full Access (real cleaner view) unchanged
  const cl = await page.evaluate(async () => { viewAsCleanerFromTab('TestFull', 'full', 30); await new Promise(r => setTimeout(r, 4000)); return { off: document.querySelectorAll('#schedule-container .slot-off').length, slots: document.querySelectorAll('#schedule-container .slot').length, live: [...document.querySelectorAll('#schedule-container button.claim')].filter(b => !b.disabled).length }; });
  ok(cl.off === 0 && cl.slots > 0, `real Full Access cleaner view unchanged (${cl.slots} slots, ${cl.live} claim buttons live)`);
  ok(errors.length === 0, 'no page errors ' + errors.join(' | '));
  await ctx.close();
}
await browser.close();
console.log(fail ? `\n${fail} FAILED` : '\nALL PASS');
process.exit(fail ? 1 : 0);
