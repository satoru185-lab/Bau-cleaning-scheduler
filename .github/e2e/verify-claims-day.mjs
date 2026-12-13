// Temporary check: claims saved with `day`, migration of `date`, and the in-page stale cleanup.
// Firestore writes are blocked and ntfy is captured, so nothing changes in the real data.
import { chromium } from 'playwright';
const url = process.argv[2];
const browser = await chromium.launch();
let fail = 0;
const ok = (c, m) => { console.log((c ? 'PASS ' : 'FAIL ') + m); if (!c) fail++; };
const ctx = await browser.newContext({ timezoneId: 'Asia/Tokyo', viewport: { width: 390, height: 844 } });
await ctx.addInitScript(() => { localStorage.setItem('savedUser', JSON.stringify({ name: 'Satoru', role: 'admin' })); });
await ctx.route(/firestore\.googleapis\.com\/.*\/Write\//, r => r.abort());
const pushes = [];
await ctx.route(/ntfy\.sh/, async r => { pushes.push(r.request().postData()); await r.fulfill({ status: 200, body: '{}' }); });
const page = await ctx.newPage();
const errors = []; page.on('pageerror', e => errors.push(e.message));
await page.goto(url + '?v=' + Date.now());
try {
  await page.waitForFunction(() => /checkouts assigned/.test((document.getElementById('admin-schedule') || {}).innerText || ''), null, { timeout: 90000 });
} catch (e) {
  console.log('  load failed; errors:', JSON.stringify(errors));
  console.log('  text:', (await page.evaluate(() => document.body.innerText)).slice(0, 600));
  process.exit(1);
}
await page.waitForTimeout(20000); // let the page's own housekeeping run (its writes are blocked)
console.log('  pushes from page load housekeeping:', JSON.stringify(pushes));
const r = await page.evaluate(async () => {
  const T = window.__t, fb = window._fb, saved = { ...fb };
  const out = { dels: [], upds: [] };
  // Dry run against the real claims: what would the cleanup remove?
  const real = {}; (await fb.getDocs(fb.collection(T.db, 'claims'))).forEach(d => real[d.id] = d.data());
  const hist = new Set(); (await fb.getDocs(fb.collection(T.db, 'history'))).forEach(d => hist.add(d.id));
  fb.deleteDoc = async ref => { out.dels.push(ref.id); };
  fb.updateDoc = async (ref, d) => { out.upds.push([ref.id, Object.keys(d).sort().join('+'), d.day]); };
  fb.addDoc = async () => ({});
  T.reset(); await T.cleanupStaleClaims(real, hist);
  out.realWouldRemove = out.dels.slice(); out.realCount = Object.keys(real).length;
  out.realWithDate = Object.entries(real).filter(([k, c]) => c.date).map(([k]) => k);
  // Synthetic claims
  const icals = await T.fetchAllICals();
  const today = T.nyDateKey();
  const addDays = n => { const d = new Date(today + 'T12:00:00'); d.setDate(d.getDate() + n); return d.toLocaleDateString('en-CA'); };
  let occ = null, co = null;
  for (let n = 2; n < 50 && (!occ || !co); n++) {
    const k = addDays(n), st = T.classifyDay(icals['C'] || [], new Date(k + 'T00:00:00'));
    if (!occ && st === 'ongoing') occ = k; if (!co && st === 'checkout') co = k;
  }
  out.occ = occ; out.co = co;
  const yest = addDays(-1);
  const syn = {
    [`${today}_C`]: { cleaner: 'X', unit: 'C', day: today },
    [`${yest}_C`]: { cleaner: 'X', unit: 'C', day: yest },
    [`${occ}_C`]: { cleaner: 'X', unit: 'C', day: occ },
    [`${co}_C`]: { cleaner: 'X', unit: 'C', day: co },
    [`${occ}_F`]: { cleaner: 'X', unit: 'C', day: occ, note: 'finished' },
  };
  out.dels = [];
  T.reset(); await T.cleanupStaleClaims(syn, new Set([`${occ}_F`]));
  out.synDels = out.dels.slice();
  await T.moveClaimDatesToDay({ '2027-01-05_C': { cleaner: 'X', unit: 'C', date: '2027-01-05' }, '2027-01-06_C': { cleaner: 'X', unit: 'C', day: '2027-01-06' } });
  out.dateOf = [T.claimDateOf({ day: '2027-01-02' }, '2027-01-02_A'), T.claimDateOf({ date: '2027-01-03' }, 'x_A'), T.claimDateOf({}, '2027-01-04_A')];
  // adminAssign writes `day`, not `date`
  const writes = [];
  fb.getDoc = async () => ({ exists: () => false, data: () => null });
  fb.setDoc = async (ref, d) => { writes.push(d); };
  await adminAssign('2027-01-01_A', '2027-01-01', 'A', 'Olivia');
  out.assign = writes[0];
  Object.assign(fb, saved);
  return out;
});
console.log('  real claims:', r.realCount, 'with old date field:', JSON.stringify(r.realWithDate));
console.log('  cleanup would remove from real data:', JSON.stringify(r.realWouldRemove));
console.log('  synthetic occupied day', r.occ, 'checkout day', r.co, 'removed:', JSON.stringify(r.synDels));
ok(r.occ && r.co, 'found an occupied and a checkout day for Unit C');
ok(r.synDels.length === 1 && r.synDels[0] === `${r.occ}_C`, 'only the future non-checkout claim is removed (today, yesterday, checkout and finished kept)');
ok(r.upds.length === 1 && r.upds[0][0] === '2027-01-05_C' && r.upds[0][1] === 'date+day' && r.upds[0][2] === '2027-01-05', 'old date field moved to day');
ok(JSON.stringify(r.dateOf) === '["2027-01-02","2027-01-03","2027-01-04"]', 'claimDateOf reads day, date or the id');
ok(r.assign && r.assign.day === '2027-01-01' && !('date' in r.assign) && r.assign.cleaner === 'Olivia', 'admin assign saves day, not date');
ok(errors.length === 0, 'no page errors ' + errors.join(' | '));
console.log(fail ? `${fail} FAILED` : 'ALL PASS');
await browser.close();
process.exit(fail ? 1 : 0);
