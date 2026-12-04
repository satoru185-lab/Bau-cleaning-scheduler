// Temporary test: load the admin page and check the next/last 30-day occupancy line.
// Real Firestore writes and ntfy pushes are blocked; the bookings collection is
// replaced by an in-memory copy, so the test changes nothing in the live data.
import { chromium } from 'playwright';
import { createRequire } from 'module';
const require = createRequire(import.meta.url);
const BL = require(process.cwd() + '/booking-log.js');
const [,, baseUrl, tz = 'America/New_York'] = process.argv;
const KEY = 'AIzaSyDuX4TVEewvrrwJqttBESb0AOf6gbJYkKs';

// Expected numbers from the same Firestore calendar copy the page reads
const res = await fetch(`https://firestore.googleapis.com/v1/projects/bau-guesthaus-cleaning/databases/(default)/documents/ical_cache?key=${KEY}`);
const docs = (await res.json()).documents;
const feed = [];
for (const d of docs) feed.push(...BL.staysFromICalText(d.name.split('/').pop(), d.fields.raw.stringValue));
const today = BL.nyDayKey();
const mk = (u, s, e) => ({ id: BL.stayId(u, s, e), unit: u, start: s, end: e, nights: BL.daysBetween(s, e), source: 'test' });
const pastStays = [
  mk('A', BL.addDays(today, -28), BL.addDays(today, -25)),
  mk('C', BL.addDays(today, -20), BL.addDays(today, -12)),
  mk('E', BL.addDays(today, -9),  BL.addDays(today, -6)),
  mk('F', BL.addDays(today, -35), BL.addDays(today, -27)), // starts before the window
  mk('F', BL.addDays(today, -5),  BL.addDays(today, -2)),
];

const scenarios = [
  { name: 'empty log (first run)', seed: [], coverage: null },
  { name: 'log complete for 30+ days', seed: pastStays, coverage: BL.addDays(today, -60) },
  { name: 'log started 10 days ago', seed: pastStays, coverage: BL.addDays(today, -10) },
];

let failures = 0;
const browser = await chromium.launch();
for (const sc of scenarios) {
  const ctx = await browser.newContext({ timezoneId: tz });
  const seed = {};
  for (const s of sc.seed) { const { id, ...rest } = s; seed[id] = rest; }
  if (sc.coverage) seed[BL.META_ID] = { from: sc.coverage };
  await ctx.addInitScript((seedJson) => {
    localStorage.setItem('savedUser', JSON.stringify({ name: 'Satoru', role: 'admin' }));
    // Keep the fake collection across reloads, like the real one
    const kept = sessionStorage.getItem('__fakeBookings');
    const store = new Map(Object.entries(JSON.parse(kept || seedJson)));
    const persist = () => sessionStorage.setItem('__fakeBookings', JSON.stringify(Object.fromEntries(store)));
    window.__fakeBookings = store;
    const fake = x => x && x.__fakeBookings;
    const pass = (s, f) => (f || []).every(([field, op, v]) => op === '>=' ? (s[field] !== undefined && s[field] >= v) : true);
    let real;
    Object.defineProperty(window, '_fb', {
      configurable: true,
      get() { return real; },
      set(o) {
        real = {
          ...o,
          collection: (db, name, ...r) => name === 'bookings' ? { __fakeBookings: true } : o.collection(db, name, ...r),
          doc: (db, name, id, ...r) => name === 'bookings' ? { __fakeBookings: true, id } : o.doc(db, name, id, ...r),
          where: (f, op, v) => { const w = o.where(f, op, v); w.__args = [f, op, v]; return w; },
          query: (c, ...cs) => fake(c) ? { __fakeBookings: true, filters: cs.map(x => x.__args) } : o.query(c, ...cs),
          getDocs: async q => {
            if (!fake(q)) return o.getDocs(q);
            const rows = [...store.entries()].filter(([, s]) => pass(s, q.filters));
            return { size: rows.length, forEach: cb => rows.forEach(([id, s]) => cb({ id, data: () => ({ ...s }) })) };
          },
          getDoc: async r => fake(r) ? { id: r.id, exists: () => store.has(r.id), data: () => store.get(r.id) } : o.getDoc(r),
          setDoc: async (r, d, opt) => fake(r) ? void (store.set(r.id, { ...d }), persist()) : o.setDoc(r, d, opt),
          updateDoc: async (r, d) => fake(r) ? void (store.set(r.id, { ...store.get(r.id), ...d }), persist()) : o.updateDoc(r, d),
          deleteDoc: async r => fake(r) ? void (store.delete(r.id), persist()) : o.deleteDoc(r),
        };
      }
    });
  }, JSON.stringify(seed));
  await ctx.route(/firestore\.googleapis\.com\/.*\/Write\//, r => r.abort());
  await ctx.route(/ntfy\.sh/, r => r.abort());
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  page.on('console', m => { const t = m.text(); if (/Booking log|iCal sources/.test(t)) console.log('   console:', t.slice(0, 200)); });

  // Expected
  const savedForExpect = sc.seed.slice();
  const merged = BL.mergeStays(savedForExpect, feed);
  const exp = BL.occupancy(merged, today, sc.coverage || today);
  let expectedPast;
  if (exp.pastPct === null) expectedPast = '— · last 30d (booking log started today)';
  else if (exp.pastDays < 30) expectedPast = `${exp.pastPct}% · last ${exp.pastDays} days`;
  else expectedPast = `${exp.pastPct}% · last 30d`;

  for (const load of [1, 2, 3]) {
    if (load === 1) await page.goto(baseUrl);
    else { if (load === 3) await page.evaluate(() => localStorage.removeItem('bauBookingSync_v1')); await page.reload(); }
    let line = 'TIMEOUT';
    try {
      await page.waitForFunction(() => /occupancy · next 30d/.test(document.body.innerText), null, { timeout: 90000 });
      await page.waitForTimeout(4000); // let the booking log load and re-render
      line = await page.evaluate(() => (document.body.innerText.match(/[^\n]*occupancy · next 30d[^\n]*/) || [''])[0].trim());
    } catch (e) {}
    const storeInfo = await page.evaluate(() => {
      const s = window.__fakeBookings;
      return { stays: [...s.keys()].filter(k => !k.startsWith('_')).length, coverage: (s.get('_coverage') || {}).from || null };
    });
    const ok = line.includes(`${exp.nextPct}% occupancy · next 30d`) && line.includes(expectedPast) && !errors.length
      && storeInfo.coverage === (sc.coverage || today) && storeInfo.stays === BL.mergeStays(sc.seed, feed).length;
    if (!ok) failures++;
    console.log(`${ok ? 'PASS' : 'FAIL'} [${tz}] ${sc.name}, load ${load}: "${line}"`);
    console.log(`     expected next ${exp.nextPct}%, past "${expectedPast}"; log now has ${storeInfo.stays} stays (expected ${BL.mergeStays(sc.seed, feed).length}), coverage ${storeInfo.coverage}${errors.length ? '; page errors: ' + errors.join(' | ') : ''}`);
  }
  await ctx.close();
}
await browser.close();
if (failures) { console.log(`${failures} check(s) failed`); process.exit(1); }
console.log('All checks passed');
