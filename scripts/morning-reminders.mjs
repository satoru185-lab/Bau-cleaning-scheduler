/**
 * morning-reminders.mjs
 * Runs every morning via GitHub Actions (.github/workflows/morning-reminders.yml).
 * For each cleaner with a claim today, sends Satoru one ntfy push with the
 * reminder text already written and a "Text <name>" button that opens it in
 * his messages app. Nothing is sent to cleaners automatically.
 *
 * Usage:
 *   node morning-reminders.mjs                 → today's reminders (ET), once, between 9 AM and 1 PM ET
 *   SEND_NOW=true node morning-reminders.mjs   → send now (manual run from the Actions tab)
 *   node morning-reminders.mjs --test          → send now, marked TEST
 *   node morning-reminders.mjs --test --date 2026-11-28
 */

const PROJECT    = 'bau-guesthaus-cleaning';
const API_KEY    = 'AIzaSyDuX4TVEewvrrwJqttBESb0AOf6gbJYkKs'; // same public web key as index.html
const NTFY_TOPIC = 'bau-cleaning-satoru-7x9k';
const CHECKOUT_TIME = '11 AM';
const SEND_HOUR_ET  = 9;
const FS = `https://firestore.googleapis.com/v1/projects/${PROJECT}/databases/(default)/documents`;

const args   = process.argv.slice(2);
const isTest = args.includes('--test') || process.env.TEST_MODE === 'true';
const dateArg = (args[args.indexOf('--date') + 1] && args.includes('--date'))
  ? args[args.indexOf('--date') + 1] : (process.env.TEST_DATE || '');

// ── Time helpers (always America/New_York, whatever the runner's zone) ──
function etParts(d = new Date()) {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', hour12: false, timeZoneName: 'shortOffset',
  }).formatToParts(d).map(x => [x.type, x.value]));
  const offset = parseInt((p.timeZoneName || 'GMT-5').replace('GMT', ''), 10); // -4 or -5
  return { date: `${p.year}-${p.month}-${p.day}`, hour: parseInt(p.hour, 10) % 24, offset };
}

// Backstop for the Firebase function (functions/index.js), which sends at
// about 9 AM. GitHub's timer is unreliable, so the workflow runs many times
// each morning; a run sends only from 9:15 AM to 1 PM ET, and only if today's
// alerts aren't already in Satoru's ntfy history, so he gets them once.
const FIRST_MINUTE_ET = 15;
const LAST_HOUR_ET = 13;
function inSendWindow() {
  const now = new Date();
  const { hour } = etParts(now);
  const minute = parseInt(new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', minute: '2-digit' }).format(now), 10);
  if (hour === SEND_HOUR_ET && minute < FIRST_MINUTE_ET) return false;
  return hour >= SEND_HOUR_ET && hour < LAST_HOUR_ET;
}

async function alreadySent(dayLabel, date) {
  const res = await fetch(`https://ntfy.sh/${NTFY_TOPIC}/json?poll=1&since=24h`);
  if (!res.ok) throw new Error(`ntfy poll: HTTP ${res.status}`);
  const lines = (await res.text()).split('\n').filter(Boolean);
  return lines.some(l => {
    try {
      const m = JSON.parse(l);
      if (m.event !== 'message') return false;
      const t = m.title || '';
      if (t.startsWith(`${dayLabel}: Text `) || t.startsWith(`${dayLabel}: Stage `)) return true;
      // older Firebase wording, in case that version is what's deployed
      return t.startsWith('9AM reminder') && etParts(new Date(m.time * 1000)).date === date;
    } catch { return false; }
  });
}

function dayLabelOf(date) {
  return new Date(`${date}T12:00:00Z`).toLocaleDateString('en-US', {
    weekday: 'short', month: 'short', day: 'numeric', timeZone: 'UTC',
  });
}

// ── Firestore reads (public REST, same access the web app has) ──
async function listDocs(collection) {
  const out = [];
  let token = '';
  do {
    const url = `${FS}/${collection}?pageSize=300&key=${API_KEY}${token ? `&pageToken=${token}` : ''}`;
    const res = await fetch(url);
    if (!res.ok) throw new Error(`Firestore ${collection}: HTTP ${res.status}`);
    const json = await res.json();
    for (const d of json.documents || []) {
      const f = {};
      for (const [k, v] of Object.entries(d.fields || {})) f[k] = Object.values(v)[0];
      out.push({ id: d.name.split('/').pop(), ...f });
    }
    token = json.nextPageToken || '';
  } while (token);
  return out;
}

// ── Message ────────────────────────────────────────────────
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
// for E (Unit B living room as 2 single beds). Same sentence as functions/index.js and the app.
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
export function reminderText(name, units, doneByOf, eCheckinToday = false, checkoutOf = () => null) {
  const eNote = eCheckinToday && [...units].some(u => u === 'A' || u === 'B' || u === 'E') ? ` ${UNIT_E_NOTE}` : '';
  return `Good morning ${name}! You're cleaning ${cleaningPhrase(units, doneByOf)}. ` +
         `${checkoutSentence(units, checkoutOf)}${eNote} What time are you planning to arrive?`;
}

// Airbnb confirmation code of the stay that starts on this day (YYYY-MM-DD), or null.
export function codeStartingOn(rawICal, date) {
  const ymd = date.replace(/-/g, '');
  for (const b of String(rawICal || '').replace(/\r?\n[ \t]/g, '').split('BEGIN:VEVENT').slice(1)) {
    if ((b.match(/DTSTART[^:]*:(\d{8})/) || [])[1] !== ymd) continue;
    if (/SUMMARY:.*not available/i.test(b)) continue;
    const code = (b.match(/reservations\/details\/([A-Z0-9]{8,12})/) || [])[1];
    if (code) return code;
  }
  return null;
}

// Does a Unit E stay start on this day (YYYY-MM-DD)? Reads the server's iCal copy (ical_cache/E).
// "Not available" blocks are not stays.
export function eChecksInOn(rawICal, date) {
  const ymd = date.replace(/-/g, '');
  return String(rawICal || '').replace(/\r?\n[ \t]/g, '').split('BEGIN:VEVENT').slice(1).some(b => {
    const start = (b.match(/DTSTART[^:]*:(\d{8})/) || [])[1];
    const summary = ((b.match(/SUMMARY:(.+)/) || [])[1] || '').trim();
    return start === ymd && !/not available/i.test(summary);
  });
}

// ── Staging (Satoru, Dec 21): same rules as functions/index.js and the app ──
// A unit with a check-in today and no cleaning (cleaned earlier, sat empty) gets staged by the
// cleaner working today: heat up, a few lights on. Unit E check-in: stage the free one(s) of A and B.
// Status of a unit on a day (YYYYMMDD) from the server's raw iCal: checkin / checkout / both / null
export function dayStatus(rawICal, ymd) {
  let out = false, inn = false;
  for (const b of String(rawICal || '').replace(/\r?\n[ \t]/g, '').split('BEGIN:VEVENT').slice(1)) {
    const summary = ((b.match(/SUMMARY:(.+)/) || [])[1] || '').trim();
    if (/not available/i.test(summary)) continue;
    if ((b.match(/DTSTART[^:]*:(\d{8})/) || [])[1] === ymd) inn = true;
    if ((b.match(/DTEND[^:]*:(\d{8})/) || [])[1] === ymd) out = true;
  }
  return out && inn ? 'both' : out ? 'checkout' : inn ? 'checkin' : null;
}
export function stagingNeeds(rawByUnit, date) {
  const ymd = date.replace(/-/g, '');
  const st = u => dayStatus(rawByUnit[u], ymd);
  const isOut = x => x === 'checkout' || x === 'both';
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
const stagingBuilding = u => (u === 'F' ? '245' : '251');
export function pickStager(unit, byCleaner) {
  const b = stagingBuilding(unit);
  const score = n => [...byCleaner[n]].filter(u => stagingBuilding(u) === b).length;
  return Object.keys(byCleaner).sort((x, y) => score(y) - score(x) || x.localeCompare(y))[0] || null;
}
export function stagingLabel(item) {
  if (!item.forE) return `Unit ${item.unit}`;
  return item.stageUnits.length === 2 ? 'Units A and B (Unit E)' : `Unit ${item.stageUnits[0]} (Unit E)`;
}
export function stagingSentence(item, checkinTime, alsoCleaning) {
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
export function morningText(name, units, doneByOf, eCheckinToday, stageItems, eBedsByStaging, linensOf = () => null, checkoutOf = () => null) {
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

function asciiOnly(str) {
  return String(str).replace(/[^\x00-\x7F]/g, '').trim();
}

async function pushToSatoru(title, body, actions = '') {
  const headers = { Title: asciiOnly(title), Priority: 'high', Tags: 'sunrise' };
  if (actions) headers.Actions = asciiOnly(actions);
  const res = await fetch(`https://ntfy.sh/${NTFY_TOPIC}`, { method: 'POST', headers, body });
  if (!res.ok) throw new Error(`ntfy: HTTP ${res.status}`);
}

// ── Main ───────────────────────────────────────────────────
async function main() {
  const sendNow = process.env.SEND_NOW === 'true';
  if (!isTest && !sendNow && !inSendWindow()) {
    console.log('Outside the 9 AM to 1 PM ET window, skipping.');
    return;
  }
  const date = dateArg || etParts().date;
  const dayLabel = dayLabelOf(date);
  if (!isTest && !sendNow && await alreadySent(dayLabel, date)) {
    console.log(`Alerts for ${dayLabel} already sent, skipping.`);
    return;
  }
  const [claims, cleaners, checkins, icalCache, stagingPicks] = await Promise.all([
    listDocs('claims'), listDocs('cleaners'), listDocs('checkins'),
    listDocs('ical_cache').catch(() => []), listDocs('staging').catch(() => []),
  ]);
  const rawByUnit = {};
  for (const d of icalCache) rawByUnit[d.id] = d.raw;
  const eCheckinToday = eChecksInOn((icalCache.find(d => d.id === 'E') || {}).raw, date);
  const checkinTime = {};
  const resTime = {}; // Airbnb code -> check-in time read from Airbnb's emails (Gmail sync script)
  const resGuests = {}, ciGuests = {}, ciLinens = {};
  const coTimes = {}; // checkout times set on the admin Schedule
  for (const c of checkins) {
    if (c.id.startsWith('res_')) {
      if (timeToMin(c.checkinTime) != null) resTime[c.id.slice(4)] = c.checkinTime;
      if (c.guests) resGuests[c.id.slice(4)] = parseInt(c.guests, 10);
      continue;
    }
    if (c.id.endsWith('_co')) { if (c.time) coTimes[c.id] = c.time; continue; }
    if (c.time) checkinTime[c.id] = c.time;
    if (c.guests) ciGuests[c.id] = parseInt(c.guests, 10);
    if (c.extraLinens) ciLinens[c.id] = true;
  }
  // Time set on the admin Schedule wins, then Airbnb's email, then (A/B) Unit E's. Same order as the app.
  const autoOf = unit => { const code = codeStartingOn(rawByUnit[unit], date); return code ? resTime[code] || null : null; };
  const ownTime = unit => checkinTime[`${date}_${unit}_ci`] || autoOf(unit);
  const doneByOf = unit => ownTime(unit) || ((unit === 'A' || unit === 'B') ? ownTime('E') : null);
  // Guests checking in today (count set on the admin Schedule, else Airbnb's email) and the extra linens switch
  const linensOf = unit => {
    const key = `${date}_${unit}_ci`;
    const code = codeStartingOn(rawByUnit[unit], date);
    return { guests: ciGuests[key] || (code ? resGuests[code] : 0) || 0, on: !!ciLinens[key] };
  };

  const byCleaner = {};
  for (const c of claims) {
    if (c.id.split('_')[0] !== date || !c.cleaner) continue;
    (byCleaner[c.cleaner] ||= new Set()).add(c.unit || c.id.split('_')[1]);
  }
  const phoneOf = {};
  for (const c of cleaners) if (c.name) phoneOf[c.name.toLowerCase()] = (c.phone || '').replace(/\D/g, '');

  // Staging: check-ins today with no cleaning
  const stagedIds = new Set((await listDocs('staged').catch(() => [])).map(d => d.id));
  const staging = stagingNeeds(rawByUnit, date).filter(it => !stagedIds.has(`${date}_${it.unit}`)); // already Staged & Ready: left out
  const pickOf = {};
  const stagingNote = {};
  for (const d of stagingPicks) { if (d.cleaner) pickOf[d.id] = d.cleaner; if (d.note) stagingNote[d.id] = String(d.note); }
  const stageByCleaner = {};
  const unstaffed = [];
  for (const item of staging) {
    item.note = stagingNote[`${date}_${item.unit}`] || '';
    const who = pickOf[`${date}_${item.unit}`] || pickStager(item.unit, byCleaner);
    if (who) (stageByCleaner[who] ||= []).push(item); else unstaffed.push(item);
  }
  const eBedsByStaging = staging.some(it => it.forE && it.stageUnits.includes('B'));

  const names = [...new Set([...Object.keys(byCleaner), ...Object.keys(stageByCleaner)])].sort();
  console.log(`${date}: ${names.length} cleaner(s) with cleanings or staging`);
  for (const name of names) {
    const units = byCleaner[name] || new Set();
    const stageItems = stageByCleaner[name] || [];
    // Checkout time Satoru set on the admin Schedule (checkins/{date}_{unit}_co); A or B fall back to Unit E's
    const checkoutOf = u => coTimes[`${date}_${u}_co`] || ((u === 'A' || u === 'B') ? coTimes[`${date}_E_co`] : null) || null;
    const text  = morningText(name, units, doneByOf, eCheckinToday, stageItems, eBedsByStaging, linensOf, checkoutOf);
    const phone = phoneOf[name.toLowerCase()] || '';
    const stagePart = stageItems.map(stagingLabel).join(', ');
    const what = units.size ? `${unitList(units)}${stagePart ? ` + stage ${stagePart}` : ''}` : `Stage ${stagePart}`;
    const title = `${isTest ? 'TEST - ' : ''}${dayLabel}: Text ${name} - ${what}`;
    const body  = phone ? text : `${text}\n\n(No phone on file for ${name}.)`;
    const actions = phone ? `view, Text ${name}, sms:${phone}&body=${encodeURIComponent(text)}, clear=true` : '';
    await pushToSatoru(title, body, actions);
    console.log(`Sent prompt for ${name}: ${what}${phone ? '' : ' (no phone)'}`);
  }
  if (unstaffed.length) {
    const list = unstaffed.map(stagingLabel).join(', ');
    await pushToSatoru(`${isTest ? 'TEST - ' : ''}${dayLabel}: Stage ${list} - no cleaner today`,
      `${list} ${unstaffed.length > 1 ? 'have check-ins' : 'has a check-in'} today with no cleaning, and nobody is cleaning today. ` +
      `Pick someone to stage ${unstaffed.length > 1 ? 'them' : 'it'} on the app's Schedule page (heat up, a few lights on).` + unstaffed.map(stagingNoteText).join(''));
    console.log(`Staging with no cleaner: ${list}`);
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch(e => { console.error(e); process.exit(1); });
}
