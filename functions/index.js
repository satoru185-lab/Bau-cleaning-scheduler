const { onSchedule } = require('firebase-functions/v2/scheduler');
const { initializeApp } = require('firebase-admin/app');
const { getFirestore, FieldValue } = require('firebase-admin/firestore');
const BookingLog = require('./booking-log');

initializeApp();
const db = getFirestore();

// Direct Airbnb iCal export URLs
const ICAL_URLS = {
  A: 'https://www.airbnb.com/calendar/ical/18235365.ics?t=f78efaf49f424d03b706bb45fa82a1ff',
  B: 'https://www.airbnb.com/calendar/ical/18238047.ics?t=fa040a67ff82429dbb059ea3caf1fb62',
  C: 'https://www.airbnb.com/calendar/ical/26917317.ics?t=e51a46ca491742c689cf28844f7586a3',
  F: 'https://www.airbnb.com/calendar/ical/46242495.ics?t=fc82344e5e4a4558880d64c9a7b80f7d',
  E: 'https://www.airbnb.com/calendar/ical/18241519.ics?t=d1151a4fbdc84d55a8cf0ff314ced1bf',
};
const UNITS      = ['A', 'B', 'C', 'F', 'E'];
const NTFY_TOPIC = 'bau-cleaning-satoru-7x9k';

// ── Helpers ────────────────────────────────────────────────
function dayKey(date) {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function getDays(n) {
  const days = [];
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  for (let i = 0; i < n; i++) {
    const d = new Date(today);
    d.setDate(today.getDate() + i);
    days.push(d);
  }
  return days;
}

function sameDay(a, b) {
  return a.getFullYear() === b.getFullYear() &&
         a.getMonth()    === b.getMonth()    &&
         a.getDate()     === b.getDate();
}

function parseICal(text) {
  const events = [];
  const blocks = text.split('BEGIN:VEVENT');
  for (const block of blocks.slice(1)) {
    const dtstart = block.match(/DTSTART[^:]*:(\d+)/)?.[1];
    const dtend   = block.match(/DTEND[^:]*:(\d+)/)?.[1];
    if (!dtstart || !dtend) continue;
    // Airbnb lists blocked nights (prep time, owner blocks) as "Not available"
    // events. They are not stays, so they must not count as checkouts.
    // Same rule as parseICal in index.html.
    const summary = block.match(/SUMMARY:(.+)/)?.[1]?.trim() || '';
    if (/not available/i.test(summary)) continue;
    const parseDate = s => new Date(
      `${s.slice(0,4)}-${s.slice(4,6)}-${s.slice(6,8)}T12:00:00`
    );
    // Airbnb confirmation code from the reservation link (matched to the Gmail sync's res_<code> docs)
    const code = block.replace(/\r?\n[ \t]/g, '').match(/reservations\/details\/([A-Z0-9]{8,12})/)?.[1] || null;
    events.push({ start: parseDate(dtstart), end: parseDate(dtend), code });
  }
  return events;
}

function classifyDay(events, day) {
  const next = new Date(day); next.setDate(day.getDate() + 1);
  const checkoutToday   = events.some(e => sameDay(e.end, day));
  const checkinToday    = events.some(e => sameDay(e.start, day));
  const checkinTomorrow = events.some(e => sameDay(e.start, next));
  const occupied        = events.some(e => e.start < day && e.end > day);
  if (checkoutToday && checkinToday) return 'both';
  if (checkoutToday)   return 'checkout';
  if (checkinToday)    return 'checkin';
  if (occupied)        return 'occupied';
  if (checkinTomorrow) return 'unavailable';
  return 'open';
}

// Save every stay in the fresh feeds to bookings/ (same rules as the app; see booking-log.js).
// Airbnb drops stays from the feed after checkout, so this log is what past occupancy is counted from.
async function syncBookingLog(rawByUnit) {
  const freshUnits = Object.keys(rawByUnit);
  if (!freshUnits.length) return;
  const today = BookingLog.nyDayKey();
  const feed = [];
  const feedCounts = {};
  for (const u of freshUnits) {
    const stays = BookingLog.staysFromICalText(u, rawByUnit[u]);
    feedCounts[u] = stays.length;
    feed.push(...stays);
  }
  const snap = await db.collection('bookings').where('end', '>=', today).get();
  const saved = [];
  snap.forEach(d => { if (d.id !== BookingLog.META_ID) saved.push({ id: d.id, ...d.data() }); });
  const plan = BookingLog.planSync(saved, feed, freshUnits, feedCounts, today);
  const now = new Date().toISOString();
  for (const s of plan.add) {
    await db.collection('bookings').doc(s.id).set({ unit: s.unit, start: s.start, end: s.end, nights: s.nights, firstSeen: now, source: 'function' });
  }
  for (const s of plan.shorten) {
    await db.collection('bookings').doc(s.id).update({ end: s.end, nights: s.nights, shortenedAt: now });
  }
  for (const id of plan.remove) {
    await db.collection('bookings').doc(id).delete();
  }
  const meta = await db.collection('bookings').doc(BookingLog.META_ID).get();
  if (!meta.exists) {
    await db.collection('bookings').doc(BookingLog.META_ID).set({ from: today, startedAt: now, note: 'First night the booking log is complete from' });
  }
  if (plan.add.length || plan.shorten.length || plan.remove.length) {
    console.log('Booking log updated:', { added: plan.add.length, shortened: plan.shorten.length, removed: plan.remove.length });
  }
}

// A real Airbnb calendar: a full VCALENDAR with at least one event. Airbnb sometimes
// answers with an error page or an empty calendar for a few minutes; that must never be
// read as "no bookings", or every future cleaning on that unit looks cancelled.
function isGoodICal(text) {
  return typeof text === 'string' && text.includes('BEGIN:VCALENDAR') &&
         text.includes('END:VCALENDAR') && text.includes('BEGIN:VEVENT');
}

async function fetchAllICals() {
  const icals = {};
  const rawByUnit = {};
  const fresh = new Set(); // units read from Airbnb just now with a good calendar
  await Promise.all(UNITS.map(async unit => {
    const url = ICAL_URLS[unit];
    if (!url) { icals[unit] = []; return; }
    try {
      const res  = await fetch(url);
      const text = await res.text();
      if (res.ok && isGoodICal(text)) {
        icals[unit] = parseICal(text);
        rawByUnit[unit] = text;
        fresh.add(unit);
        // Save raw iCal text to Firestore so the app and the Worker can serve it
        await db.collection('ical_cache').doc(unit).set({
          raw: text,
          fetchedAt: new Date().toISOString(),
          unit,
        });
        console.log(`Saved iCal for unit ${unit} to Firestore (${text.length} bytes)`);
        return;
      }
      console.warn(`iCal for unit ${unit} was not a usable calendar (HTTP ${res.status}, ${text.length} bytes)`);
    } catch (e) {
      console.warn(`iCal fetch failed for Unit ${unit}:`, e.message);
    }
    // Fall back to the last good copy so reminders and auto-assign still work. The unit is
    // not marked fresh, so nothing is removed or expired from it on this run.
    try {
      const cached = await db.collection('ical_cache').doc(unit).get();
      const raw = cached.exists ? cached.data().raw : '';
      icals[unit] = isGoodICal(raw) ? parseICal(raw) : [];
    } catch (e) {
      icals[unit] = [];
    }
  }));
  Object.defineProperty(icals, 'fresh', { value: fresh, enumerable: false });
  try {
    await syncBookingLog(rawByUnit);
  } catch (e) {
    console.warn('Booking log update failed:', e.message);
  }
  return icals;
}

function asciiOnly(str) {
  return String(str).replace(/[^\x00-\x7F]/g, '').trim();
}

async function notifySatoru(title, body, tags = 'broom', extraHeaders = {}) {
  const safeHeaders = {};
  for (const [k, v] of Object.entries(extraHeaders)) {
    safeHeaders[k] = asciiOnly(v);
  }
  try {
    await fetch(`https://ntfy.sh/${NTFY_TOPIC}`, {
      method: 'POST',
      headers: { Title: asciiOnly(title), Priority: 'high', Tags: tags, ...safeHeaders },
      body,
    });
  } catch (e) {
    console.warn('ntfy notification failed:', e.message);
  }
}

// ── Core logic (shared between scheduled + manual) ─────────
async function runAutoAssignCore(icals) {
  console.log('auto-assign: starting', new Date().toISOString());
  const days  = getDays(60);
  // Units whose calendar came from Airbnb just now. Without this info (an older caller),
  // treat nothing as fresh, so nothing is removed.
  const isFresh = u => !!(icals.fresh && icals.fresh.has(u));

  // Build checkout days
  const checkoutDays = [];
  for (const day of days) {
    for (const unit of ['A', 'B', 'C', 'F']) {
      const status = classifyDay(icals[unit] || [], day);
      if (status === 'checkout' || status === 'both') {
        checkoutDays.push({ day, unit });
      }
    }
    const eStatus = classifyDay(icals['E'] || [], day);
    if (eStatus === 'checkout' || eStatus === 'both') {
      checkoutDays.push({ day, unit: 'E' });
    }
    // Unit E checkout only: the app shows Units A and B as their own cleaning slots
    // (claims 'YYYY-MM-DD_A' and '_B'), so they count as checkouts here too. Without this,
    // the stale-claim remover below deleted A/B claims on every Unit E checkout day.
    if (eStatus === 'checkout') {
      for (const u of ['A', 'B']) {
        if (!checkoutDays.some(c => sameDay(c.day, day) && c.unit === u)) checkoutDays.push({ day, unit: u });
      }
    }
  }

  // Expire stale TBD claims after 10 PM ET
  const nowET  = new Date(new Date().toLocaleString('en-US', { timeZone: 'America/New_York' }));
  const hourET = nowET.getHours();
  if (hourET >= 22) {
    const tomorrow = new Date(nowET);
    tomorrow.setDate(tomorrow.getDate() + 1);
    tomorrow.setHours(0, 0, 0, 0);
    for (const unit of ['A', 'B', 'C', 'F', 'E']) {
      const key     = `${dayKey(tomorrow)}_${unit}`;
      const tbdSnap = await db.collection('tbd_claims').doc(key).get();
      if (!tbdSnap.exists) continue;
      if (!isFresh(unit)) continue; // calendar not read just now: don't expire on old data
      const isCheckout = checkoutDays.some(c => sameDay(c.day, tomorrow) && c.unit === unit);
      if (isCheckout) {
        if (tbdSnap.data().expireSeenAt) await db.collection('tbd_claims').doc(key).update({ expireSeenAt: FieldValue.delete() });
        continue;
      }
      // Same rule as cleanings: checks over 25+ minutes must agree before the spot is cleared.
      const seen = tbdSnap.data().expireSeenAt;
      if (!seen) { await db.collection('tbd_claims').doc(key).update({ expireSeenAt: new Date().toISOString() }); continue; }
      if (Date.now() - new Date(seen).getTime() < 25 * 60 * 1000) continue;
      const cleanerName = tbdSnap.data().cleaner;
      console.log(`Expiring stale TBD: ${cleanerName} on Unit ${unit} tomorrow`);
      await db.collection('tbd_claims').doc(key).delete();
      // No push: a waitlist spot that clears because no booking came is expected (Satoru, Dec 14).
    }
  }

  // Remove stale claims: the stay was cancelled or extended after the claim was written.
  // Only days after today in New York: today's and past claims are never touched (the old
  // version used the server's UTC day, so after 7 PM New York time it deleted today's claims,
  // finished cleanings included). A finished cleaning (history record) is never removed.
  const todayNY = etDateKey(new Date());
  const allClaimsSnap = await db.collection('claims').get();
  const historyIds = new Set((await db.collection('history').get()).docs.map(d => d.id));
  for (const claimDoc of allClaimsSnap.docs) {
    const data = claimDoc.data();
    const dateKey = data.day || data.date || claimDoc.id.split('_')[0];
    if (!/^\d{4}-\d{2}-\d{2}$/.test(dateKey) || dateKey <= todayNY) continue;
    if (historyIds.has(claimDoc.id)) continue;
    const unit = data.unit || claimDoc.id.split('_')[1];
    const slotUnit = data.slotUnit || claimDoc.id.split('_')[1];
    const isCheckout = checkoutDays.some(c => dayKey(c.day) === dateKey && (c.unit === unit || c.unit === slotUnit));
    if (isCheckout) {
      if (data.staleSeenAt) await claimDoc.ref.update({ staleSeenAt: FieldValue.delete() });
      continue; // still a valid checkout day
    }
    // Only judge with calendars read from Airbnb just now (A and B also depend on E).
    const needed = new Set([unit, slotUnit]);
    if (['A', 'B'].includes(unit) || ['A', 'B'].includes(slotUnit)) needed.add('E');
    if (![...needed].every(isFresh)) continue;
    // At least three checks over 25+ minutes must all agree before a cleaning is removed (any
    // check that still sees a checkout clears the mark), so a calendar that loads oddly for a
    // few minutes can't delete anything.
    if (!data.staleSeenAt) {
      await claimDoc.ref.update({ staleSeenAt: new Date().toISOString() });
      console.log(`Claim ${claimDoc.id} no longer looks like a checkout; will check again next run`);
      continue;
    }
    if (Date.now() - new Date(data.staleSeenAt).getTime() < 25 * 60 * 1000) continue;
    const cleanerName = data.cleaner || 'Someone';
    const dateLabel = new Date(dateKey + 'T12:00:00Z').toLocaleDateString('en-US', {
      weekday: 'short', month: 'short', day: 'numeric', timeZone: 'UTC'
    });
    console.log(`Removing stale claim: ${cleanerName} -> Unit ${slotUnit} on ${dateLabel} (no longer a checkout)`);
    await db.collection('claims').doc(claimDoc.id).delete();
    await notifySatoru(
      `Cleaning removed - Unit ${slotUnit}`,
      `${cleanerName}'s cleaning for Unit ${slotUnit} on ${dateLabel} was removed. That day is no longer a checkout, so the stay was probably extended or cancelled.`,
      'wastebasket'
    );
  }

  // Auto-assign waitlisted cleaners for confirmed checkouts
  let assigned = 0;
  for (const { day, unit } of checkoutDays) {
    const key       = `${dayKey(day)}_${unit}`;
    const claimSnap = await db.collection('claims').doc(key).get();
    if (claimSnap.exists) continue;

    const tbdSnap = await db.collection('tbd_claims').doc(key).get();
    if (!tbdSnap.exists) continue;

    const cleanerName = tbdSnap.data().cleaner;
    const dateLabel   = day.toLocaleDateString('en-US', {
      weekday: 'short', month: 'short', day: 'numeric', timeZone: 'America/New_York'
    });
    console.log(`Auto-assigning: ${cleanerName} -> Unit ${unit} on ${dateLabel}`);

    await db.collection('claims').doc(key).set({
      cleaner: cleanerName,
      day: dayKey(day),
      unit,
      claimedAt: new Date().toISOString(),
      autoAssigned: true,
    });
    await db.collection('tbd_claims').doc(key).delete();

    const cleanerSnap = await db.collection('cleaners').doc(cleanerName.toLowerCase()).get();
    const cleanerPhone = cleanerSnap.exists ? (cleanerSnap.data().phone || '') : '';
    const smsText = encodeURIComponent(
      `Hi ${cleanerName}! Unit ${unit} on ${dateLabel} just got booked - you're confirmed for cleaning. Check the app for details.`
    );
    const smsLink     = cleanerPhone ? `sms:${cleanerPhone}&body=${smsText}` : '';
    const extraHeaders = smsLink ? { Actions: `view, Text ${cleanerName}, ${smsLink}` } : {};

    await notifySatoru(
      `${cleanerName} - Unit ${unit} confirmed`,
      `${cleanerName} auto-assigned Unit ${unit} on ${dateLabel} from waitlist.${cleanerPhone ? ' Tap to send confirmation text.' : ' (No phone on file.)'}`,
      'white_check_mark',
      extraHeaders
    );
    assigned++;
  }

  console.log(`auto-assign: done. ${assigned} slot(s) assigned.`);
}

// ── 9 AM morning reminder — one ntfy per cleaner with SMS tap-to-text ──
// Same text and title as scripts/morning-reminders.mjs (the GitHub backstop,
// which only sends from 9:15 AM ET if this hasn't). Whichever runs first
// sends; the other sees today's alerts in ntfy history and skips.
const CHECKOUT_TIME = '11 AM';

function etDateKey(d) {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York' }).format(d); // YYYY-MM-DD
}

function dayLabelOf(key) {
  return new Date(`${key}T12:00:00Z`).toLocaleDateString('en-US', {
    weekday: 'short', month: 'short', day: 'numeric', timeZone: 'UTC',
  });
}

function unitList(units) {
  const u = [...units].sort();
  if (u.length === 1) return `Unit ${u[0]}`;
  return `Units ${u.slice(0, -1).join(', ')} and ${u[u.length - 1]}`;
}

// "Unit A today, done by 4:00 PM" or "Unit A (done by 4:00 PM) and Unit F
// (done by 3:00 PM) today". Done-by is the unit's check-in time set in the
// app's admin schedule, or 4:00 PM, the same default the app shows cleaners.
const DEFAULT_DONE_BY = '4:00 PM';
// '1:30 PM' -> minutes after midnight (null if unreadable). Same as timeToMin in index.html.
function timeToMin(t) {
  const m = String(t || '').trim().match(/^(\d{1,2})(?::(\d{2}))?\s*([AP])\.?M\.?$/i);
  if (!m) return null;
  let h = +m[1] % 12; if (/p/i.test(m[3])) h += 12;
  return h * 60 + (+m[2] || 0);
}
// Earlier than the usual 4:00 PM (Satoru gave the guest early check-in)
function isEarlyCheckin(t) {
  const a = timeToMin(t), b = timeToMin(DEFAULT_DONE_BY);
  return a != null && b != null && a < b;
}
function cleaningPhrase(units, doneByOf) {
  const u = [...units].sort();
  const times = u.map(x => doneByOf(x) || DEFAULT_DONE_BY);
  if (times.every(t => t === times[0])) return `${unitList(u)} today, done by ${times[0]}${isEarlyCheckin(times[0]) ? ' (early check-in)' : ''}`;
  const parts = u.map((x, i) => `Unit ${x} (done by ${times[i]}${isEarlyCheckin(times[i]) ? ', early check-in' : ''})`);
  return `${parts.slice(0, -1).join(', ')} and ${parts[parts.length - 1]} today`;
}

// Unit E is A and B booked as one. On a day E checks in, whoever cleans A, B or E sets it up
// for E (Unit B living room as 2 single beds). Same sentence as the app and scripts/morning-reminders.mjs.
const UNIT_E_NOTE = 'Unit E (A and B together) checks in today, so please set up the Unit B living room as 2 single beds.';
// "Checkout is at 11 AM." or, with a late checkout Satoru set on the admin Schedule,
// "Checkout is at 12:00 PM (late checkout)." / "Unit A checks out at 12:00 PM (late checkout), and Unit B at 11 AM."
function minOf(t) {
  const m = String(t || '').trim().match(/^(\d{1,2})(?::(\d{2}))?\s*([AP])\.?M\.?$/i);
  if (!m) return null;
  return (+m[1] % 12 + (/p/i.test(m[3]) ? 12 : 0)) * 60 + (+m[2] || 0);
}
function checkoutSentence(units, checkoutOf) {
  const u = [...units].sort();
  const late = t => (minOf(t) ?? 0) > 11 * 60 ? ' (late checkout)' : '';
  const odd = u.map(x => ({ x, t: checkoutOf(x) })).filter(o => o.t && minOf(o.t) !== 11 * 60);
  if (!odd.length) return `Checkout is at ${CHECKOUT_TIME}.`;
  if (odd.length === u.length && odd.every(o => o.t === odd[0].t)) return `Checkout is at ${odd[0].t}${late(odd[0].t)}.`;
  const rest = u.filter(x => !odd.some(o => o.x === x));
  const first = odd.map(o => `Unit ${o.x} checks out at ${o.t}${late(o.t)}`).join(', ');
  return rest.length ? `${first}, and ${unitList(rest)} at ${CHECKOUT_TIME}.` : `${first}.`;
}
function reminderText(name, units, doneByOf, eCheckinToday = false, checkoutOf = () => null) {
  const eNote = eCheckinToday && [...units].some(u => u === 'A' || u === 'B' || u === 'E') ? ` ${UNIT_E_NOTE}` : '';
  return `Good morning ${name}! You're cleaning ${cleaningPhrase(units, doneByOf)}. ` +
         `${checkoutSentence(units, checkoutOf)}${eNote} What time are you planning to arrive?`;
}

// ── Staging (Satoru, Dec 21) ──
// A unit with a guest checking in on a day it has no cleaning (cleaned earlier, sat empty)
// gets staged by the cleaner working that day: heat up, a few lights on. Same rules as
// stagingNeedsOn() in index.html and scripts/morning-reminders.mjs. A Unit E check-in with no
// Unit E cleaning stages A and B (the ones not being cleaned) as one task keyed _E.
function stagingNeeds(icals, day) {
  const st = u => classifyDay(icals[u] || [], day);
  const isOut = s => s === 'checkout' || s === 'both';
  const eSt = st('E');
  const out = [];
  for (const u of ['A', 'B', 'C', 'F']) {
    if (st(u) !== 'checkin') continue;
    if ((u === 'A' || u === 'B') && isOut(eSt)) continue;
    out.push({ unit: u, stageUnits: [u], forE: false });
  }
  if (eSt === 'checkin') {
    const free = ['A', 'B'].filter(u => !isOut(st(u)));
    if (free.length) out.push({ unit: 'E', stageUnits: free, forE: true });
  }
  return out;
}
// Units A, B, C and E are at 251 Wall St, Unit F at 245 Wall St
const stagingBuilding = u => (u === 'F' ? '245' : '251');
// Default stager: a cleaner with a cleaning that day, same building first (most cleanings there, then by name)
function pickStager(unit, byCleaner) {
  const b = stagingBuilding(unit);
  const score = n => [...byCleaner[n]].filter(u => stagingBuilding(u) === b).length;
  return Object.keys(byCleaner).sort((x, y) => score(y) - score(x) || x.localeCompare(y))[0] || null;
}
function stagingLabel(item) {
  if (!item.forE) return `Unit ${item.unit}`;
  return item.stageUnits.length === 2 ? 'Units A and B (Unit E)' : `Unit ${item.stageUnits[0]} (Unit E)`;
}
function stagingSentence(item, checkinTime, alsoCleaning) {
  const too = alsoCleaning ? ' too' : '';
  if (item.forE) {
    const units = item.stageUnits.length === 2 ? 'Units A and B' : `Unit ${item.stageUnits[0]}`;
    const beds = item.stageUnits.includes('B') ? ', and set up the Unit B living room as 2 single beds' : '';
    return `Unit E (A and B together) checks in today at ${checkinTime}, so please stage ${units}${too}: turn the heat up, turn on a few lights${beds}.`;
  }
  return `Unit ${item.unit} has a guest checking in today at ${checkinTime}, so please stage it${too}: turn the heat up and turn on a few lights.`;
}
// Satoru's note for a staging (admin Schedule), e.g. "Leave the air mattress out"
function stagingNoteText(item) {
  const n = String(item.note || '').trim().replace(/[.!]+$/, '');
  return n ? ` Also for ${item.forE ? 'Unit E' : `Unit ${item.unit}`}: ${n.charAt(0).toLowerCase()}${n.slice(1)}.` : '';
}
// The 9 AM text: cleanings (if any), then staging. Staging only: its own wording.
function morningText(name, units, doneByOf, eCheckinToday, stageItems, eBedsByStaging, linensOf = () => null, checkoutOf = () => null) {
  const ciOf = it => doneByOf(it.unit) || DEFAULT_DONE_BY;
  // Extra linens for the units this cleaner cleans or stages today (3+ guests, or switched on by Satoru)
  const linenUnits = [...new Set([...units, ...stageItems.filter(it => !it.forE).map(it => it.unit)])].sort();
  const linens = linenUnits.map(u => linenSentence(u, linensOf(u))).filter(Boolean).map(x => ' ' + x).join('');
  if (!units.size) {
    return `Good morning ${name}! ${stageItems.map(it => stagingSentence(it, ciOf(it), false) + stagingNoteText(it)).join(' ')}${linens} ` +
           `What time are you planning to stop by?`;
  }
  const stage = stageItems.length ? ` ${stageItems.map(it => stagingSentence(it, ciOf(it), true) + stagingNoteText(it)).join(' ')}` : '';
  return reminderText(name, units, doneByOf, eCheckinToday && !eBedsByStaging, checkoutOf).replace(' What time are you planning to arrive?', `${stage}${linens} What time are you planning to arrive?`);
}
// Same wording as the app: A and F leave the air mattress and linens out (no setup), C linens for the sofa bed.
// info = { guests, on } for the guests checking in today; null = nothing to add.
function linenSentence(unit, info) {
  if (!info || !['A', 'C', 'F'].includes(unit)) return '';
  const g = info.guests || 0;
  if (g < 3 && !info.on) return '';
  const why = g >= 3 ? `Unit ${unit} has ${g} guests checking in` : `The Unit ${unit} guests asked for extra linens`;
  return unit === 'C'
    ? `${why}, so please leave extra linens out for the sofa bed.`
    : `${why}, so please leave the air mattress and extra linens out (no need to set it up).`;
}

// A claim is a real cleaning only if that unit has a checkout today
// (E is A+B combined, so an E checkout also counts for A and B). If a unit's
// calendar couldn't be read, keep its claim rather than drop a real cleaning.
function isCleaningDay(icals, unit, day) {
  const isOut = u => ['checkout', 'both'].includes(classifyDay(icals[u] || [], day));
  if (!(icals[unit] || []).length) return true;
  if (isOut(unit)) return true;
  return (unit === 'A' || unit === 'B') && isOut('E');
}

// ── 7 AM alerts while Satoru is in Japan (his pick, Dec 31; was 8 AM from Dec 24) ──
// From Dec 30 to Jan 19 the alert goes out at 7:00 AM ET, which is 9 PM in Japan, so he
// can tap it that evening and the cleaners get their text the same morning.
// The 9 AM run still checks those days and sends only for cleaners who weren't in the
// 7 AM alert (a cleaning added in between). Between 7 and 9 AM it checks every 10 minutes,
// so a late deploy or a cleaning added after 7 still goes out before 9. From Jan 20 it's back to 9 AM, with no change needed.
const EARLY_FIRST = '2026-12-30';
const EARLY_LAST  = '2027-01-19';
const isEarlyAlertDay = key => key >= EARLY_FIRST && key <= EARLY_LAST;

// Which cleaners already have an alert for this day (from ntfy titles
// "<day>: Text <name> - ..."), whether the no-cleaner staging note went out, and whether
// the old "9AM reminder" wording went out today (then skip everything).
async function alertsSentFor(dayKeyStr) {
  const label = dayLabelOf(dayKeyStr);
  const res = await fetch(`https://ntfy.sh/${NTFY_TOPIC}/json?poll=1&since=24h`);
  if (!res.ok) throw new Error(`ntfy poll: HTTP ${res.status}`);
  const out = { names: new Set(), stage: false, legacy: false };
  for (const l of (await res.text()).split('\n').filter(Boolean)) {
    try {
      const m = JSON.parse(l);
      if (m.event !== 'message') continue;
      const t = m.title || '';
      if (t.startsWith(`${label}: Text `)) out.names.add(t.slice(`${label}: Text `.length).split(' - ')[0].trim());
      else if (t.startsWith(`${label}: Stage `)) out.stage = true;
      else if (t.startsWith('9AM reminder') && etDateKey(new Date(m.time * 1000)) === dayKeyStr) out.legacy = true;
    } catch { /* skip */ }
  }
  return out;
}

async function runMorningReminder(icals) {
  const todayKey = etDateKey(new Date());
  const label    = dayLabelOf(todayKey);
  const sent     = await alertsSentFor(todayKey);
  if (sent.legacy) {
    console.log(`morning-reminder: ${label} already sent, skipping`);
    return;
  }

  const today = new Date(`${todayKey}T12:00:00`);
  const byCleaner = {};
  const claimsSnap = await db.collection('claims').get();
  claimsSnap.forEach(d => {
    const { cleaner } = d.data();
    const unit = d.data().unit || d.id.split('_')[1];
    if (d.id.split('_')[0] !== todayKey || !cleaner) return;
    if (!isCleaningDay(icals, unit, today)) {
      console.log(`morning-reminder: skipping ${cleaner} Unit ${unit}, no checkout today`);
      return;
    }
    (byCleaner[cleaner] ||= new Set()).add(unit);
  });
  // Staging: check-ins today with no cleaning, given to Satoru's pick or that day's cleaner
  // Units already marked Staged & Ready are left out
  const stagedSnap = await db.collection('staged').get();
  const stagedIds = new Set(stagedSnap.docs.map(d => d.id));
  const staging = stagingNeeds(icals, today).filter(it => !stagedIds.has(`${todayKey}_${it.unit}`));
  const stagingPick = {};
  const stagingNote = {};
  if (staging.length) {
    const pickSnap = await db.collection('staging').get();
    pickSnap.forEach(d => {
      if (!d.id.startsWith(`${todayKey}_`)) return;
      if (d.data().cleaner) stagingPick[d.id] = d.data().cleaner;
      if (d.data().note) stagingNote[d.id] = String(d.data().note);
    });
  }
  const stageByCleaner = {};
  const unstaffed = [];
  for (const item of staging) {
    item.note = stagingNote[`${todayKey}_${item.unit}`] || '';
    const who = stagingPick[`${todayKey}_${item.unit}`] || pickStager(item.unit, byCleaner);
    if (who) (stageByCleaner[who] ||= []).push(item); else unstaffed.push(item);
  }
  if (Object.keys(byCleaner).length === 0 && staging.length === 0) {
    console.log('morning-reminder: no cleans today, skipping');
    return;
  }

  const checkinTime = {};
  const resTime = {}; // Airbnb code -> check-in time read from Airbnb's emails (Gmail sync script)
  const resGuests = {}, ciGuests = {}, ciLinens = {};
  const coTimes = {}; // checkout times set on the admin Schedule
  const checkinSnap = await db.collection('checkins').get();
  checkinSnap.forEach(d => {
    const data = d.data();
    if (d.id.startsWith('res_')) {
      if (timeToMin(data.checkinTime) != null) resTime[d.id.slice(4)] = data.checkinTime;
      if (data.guests) resGuests[d.id.slice(4)] = parseInt(data.guests, 10);
      return;
    }
    if (d.id.endsWith('_co')) { if (data.time) coTimes[d.id] = data.time; return; }
    if (data.time) checkinTime[d.id] = data.time;
    if (data.guests) ciGuests[d.id] = parseInt(data.guests, 10);
    if (data.extraLinens) ciLinens[d.id] = true;
  });
  // Time set on the admin Schedule wins, then Airbnb's email, then (A/B) Unit E's. Same order as ciTimeSource in index.html.
  const autoOf = unit => {
    const ev = (icals[unit] || []).find(e => e.code && resTime[e.code] && sameDay(e.start, today));
    return ev ? resTime[ev.code] : null;
  };
  const ownTime = unit => checkinTime[`${todayKey}_${unit}_ci`] || autoOf(unit);
  const doneByOf = unit => ownTime(unit) || ((unit === 'A' || unit === 'B') ? ownTime('E') : null);
  // Guests checking in today (count set on the admin Schedule, else Airbnb's email) and the extra linens switch
  const linensOf = unit => {
    const key = `${todayKey}_${unit}_ci`;
    const ev = (icals[unit] || []).find(e => e.code && sameDay(e.start, today));
    return { guests: ciGuests[key] || (ev ? resGuests[ev.code] : 0) || 0, on: !!ciLinens[key] };
  };

  const phones = {};
  const cleanersSnap = await db.collection('cleaners').get();
  cleanersSnap.forEach(d => { phones[d.id] = String(d.data().phone || '').replace(/\D/g, ''); });

  const eCheckinToday = ['checkin', 'both'].includes(classifyDay(icals['E'] || [], today));
  // When a staging task covers Unit B for an E check-in, the bed setup is in that staging sentence
  const eBedsByStaging = staging.some(it => it.forE && it.stageUnits.includes('B'));
  const names = [...new Set([...Object.keys(byCleaner), ...Object.keys(stageByCleaner)])].sort()
    .filter(n => !sent.names.has(n));
  if (!names.length && (!unstaffed.length || sent.stage)) {
    console.log(`morning-reminder: ${label} already sent, skipping`);
    return;
  }
  for (const name of names) {
    const units = byCleaner[name] || new Set();
    const stageItems = stageByCleaner[name] || [];
    // Checkout time Satoru set on the admin Schedule (checkins/{date}_{unit}_co); A or B fall back to Unit E's
    const checkoutOf = u => coTimes[`${todayKey}_${u}_co`] || ((u === 'A' || u === 'B') ? coTimes[`${todayKey}_E_co`] : null) || null;
    const text  = morningText(name, units, doneByOf, eCheckinToday, stageItems, eBedsByStaging, linensOf, checkoutOf);
    const phone = phones[name.toLowerCase()] || '';
    const actions = phone ? { Actions: `view, Text ${name}, sms:${phone}&body=${encodeURIComponent(text)}, clear=true` } : {};
    const stagePart = stageItems.map(stagingLabel).join(', ');
    const what = units.size ? `${unitList(units)}${stagePart ? ` + stage ${stagePart}` : ''}` : `Stage ${stagePart}`;
    await notifySatoru(
      `${label}: Text ${name} - ${what}`,
      phone ? text : `${text}\n\n(No phone on file for ${name}.)`,
      'sunrise',
      actions
    );
    console.log(`morning-reminder: sent for ${name} (${what})`);
  }
  // Check-ins that need staging with nobody cleaning that day: tell Satoru so he can ask someone
  if (unstaffed.length && !sent.stage) {
    const list = unstaffed.map(stagingLabel).join(', ');
    await notifySatoru(
      `${label}: Stage ${list} - no cleaner today`,
      `${list} ${unstaffed.length > 1 ? 'have check-ins' : 'has a check-in'} today with no cleaning, and nobody is cleaning today. ` +
      `Pick someone to stage ${unstaffed.length > 1 ? 'them' : 'it'} on the app's Schedule page (heat up, a few lights on).` + unstaffed.map(stagingNoteText).join(''),
      'house'
    );
    console.log(`morning-reminder: staging with no cleaner (${list})`);
  }
}

// ── Scheduled function — runs every 10 minutes ─────────────
exports.autoAssign = onSchedule(
  {
    schedule: 'every 10 minutes',
    timeZone: 'America/New_York',
    region: 'us-east1',
  },
  async () => {
    const icals = await fetchAllICals();
    const nowET = new Date(new Date().toLocaleString('en-US', { timeZone: 'America/New_York' }));
    const hourET = nowET.getHours();
    const minET  = nowET.getMinutes();

    // 9 AM window: fire between 9:00 and 9:09 ET. While Satoru is in Japan, also every run from
    // 7:00 to 8:59 AM ET (9 to 11 PM there), each sending only cleaners not yet alerted.
    const earlyDay = isEarlyAlertDay(etDateKey(new Date()));
    if ((hourET === 9 && minET < 10) || (earlyDay && (hourET === 7 || hourET === 8))) {
      try { await runMorningReminder(icals); } catch (e) { console.warn('morning-reminder failed:', e.message); }
    }

    await runAutoAssignCore(icals);
  }
);
