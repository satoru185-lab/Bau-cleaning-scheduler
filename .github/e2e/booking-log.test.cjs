const assert = require('assert');
const fs = require('fs');
const path = require('path');
const repo = path.resolve(process.argv[2] || '.');
const BL = require(path.join(repo, 'booking-log.js'));
assert.strictEqual(fs.readFileSync(path.join(repo,'booking-log.js'),'utf8'), fs.readFileSync(path.join(repo,'functions/booking-log.js'),'utf8'), 'copies differ');

// dates
assert.strictEqual(BL.addDays('2026-12-30', 3), '2027-01-02');
assert.strictEqual(BL.addDays('2027-03-01', -1), '2027-02-28');
assert.strictEqual(BL.daysBetween('2026-12-04', '2027-01-03'), 30);
assert.strictEqual(BL.nyDayKey(new Date('2026-12-05T03:30:00Z')), '2026-12-04'); // 10:30 PM ET
assert.strictEqual(BL.nyDayKey(new Date('2026-12-05T05:30:00Z')), '2026-12-05');

// parse: Not available skipped
const ics = 'BEGIN:VCALENDAR\r\nBEGIN:VEVENT\r\nDTSTART;VALUE=DATE:20261203\r\nDTEND;VALUE=DATE:20261205\r\nSUMMARY:Reserved\r\nEND:VEVENT\r\nBEGIN:VEVENT\r\nDTSTART;VALUE=DATE:20261227\r\nDTEND;VALUE=DATE:20270101\r\nSUMMARY:Airbnb (Not available)\r\nEND:VEVENT\r\nEND:VCALENDAR';
const st = BL.staysFromICalText('A', ics);
assert.deepStrictEqual(st, [{ id: 'A_20261203_20261205', unit: 'A', start: '2026-12-03', end: '2026-12-05', nights: 2 }]);

const mk = (u, s, e) => ({ id: BL.stayId(u, s, e), unit: u, start: s, end: e, nights: BL.daysBetween(s, e) });
const today = '2026-12-10';

// planSync
{
  const saved = [
    mk('A','2026-12-08','2026-12-12'), // in progress, still in feed -> keep
    mk('B','2026-12-08','2026-12-12'), // in progress, gone -> shorten to today
    mk('C','2026-12-15','2026-12-18'), // future, gone -> remove (cancelled)
    mk('F','2026-12-07','2026-12-10'), // ends today, gone -> leave (normal drop)
    mk('F','2026-12-20','2026-12-22'), // F feed not fresh -> leave
    mk('E','2026-12-20','2026-12-22'), // E feed came back empty -> not trusted, leave
  ];
  const feed = [mk('A','2026-12-08','2026-12-12'), mk('A','2026-12-14','2026-12-16'), mk('B','2026-12-13','2026-12-14'), mk('C','2026-12-11','2026-12-12'), mk('F','2026-12-24','2026-12-26')];
  const counts = { A: 2, B: 1, C: 1, F: 1, E: 0 };
  const plan = BL.planSync(saved, feed, ['A','B','C','E'], counts, today);
  assert.deepStrictEqual(plan.add.map(s => s.id).sort(), ['A_20261214_20261216','B_20261213_20261214','C_20261211_20261212']);
  assert.deepStrictEqual(plan.shorten, [{ id: 'B_20261208_20261212', end: '2026-12-10', nights: 2 }]);
  assert.deepStrictEqual(plan.remove, ['C_20261215_20261218']);
}

// occupancy: E covers A+B, overlaps not double counted, checkout day not a night
{
  const stays = [
    mk('A','2026-12-01','2026-12-03'),         // nights Dec 1, 2
    mk('E','2026-12-02','2026-12-04'),         // nights Dec 2, 3 for A and B
    mk('A','2026-12-01','2026-12-03'),         // duplicate
    mk('C','2026-11-01','2026-11-11'),         // nights Nov 1..10 (Nov 10 is the last 30 window's first night)
    mk('F','2026-12-10','2026-12-15'),         // future: 5 nights
  ];
  const r = BL.countNights(stays, '2026-11-10', '2026-12-10');
  // A: Dec1,2,3 =3 ; B: Dec2,3 =2 ; C: Nov 10 =1 ; F: 0 => 6 of 120
  assert.deepStrictEqual(r, { occupied: 6, possible: 120 });
  const o = BL.occupancy(stays, today, '2026-11-01');
  assert.strictEqual(o.pastDays, 30); assert.strictEqual(o.pastPct, 5);
  assert.strictEqual(o.nextPct, Math.round(5/120*100));
  // partial log: started Dec 2 -> nights Dec 2..9 (8 days): A Dec2,3; B Dec2,3 => 4 of 32
  const p = BL.occupancy(stays, today, '2026-12-02');
  assert.strictEqual(p.pastDays, 8); assert.strictEqual(p.pastPct, Math.round(4/32*100)); assert.strictEqual(p.fullFrom, '2027-01-01');
  // log started today
  const q = BL.occupancy(stays, today, today);
  assert.strictEqual(q.pastDays, 0); assert.strictEqual(q.pastPct, null); assert.strictEqual(q.fullFrom, '2027-01-09');
  // no log at all
  assert.strictEqual(BL.occupancy(stays, today, null).pastPct, null);
}

// mergeStays: feed wins, junk dropped
{
  const m = BL.mergeStays([mk('A','2026-12-01','2026-12-03'), { id: 'x', unit: 'A', start: 'bad', end: '2026-12-01' }], [mk('A','2026-12-01','2026-12-03')]);
  assert.strictEqual(m.length, 1);
}
console.log('booking-log tests: all passed');
