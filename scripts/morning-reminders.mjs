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
      if (t.startsWith(`${dayLabel}: Text `)) return true;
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
function cleaningPhrase(units, doneByOf) {
  const u = [...units].sort();
  const times = u.map(x => doneByOf(x) || DEFAULT_DONE_BY);
  if (times.every(t => t === times[0])) return `${unitList(u)} today, done by ${times[0]}`;
  const parts = u.map((x, i) => `Unit ${x} (done by ${times[i]})`);
  return `${parts.slice(0, -1).join(', ')} and ${parts[parts.length - 1]} today`;
}

// Unit E is A and B booked as one. On a day E checks in, whoever cleans A, B or E sets it up
// for E (Unit B living room as 2 single beds). Same sentence as functions/index.js and the app.
const UNIT_E_NOTE = 'Unit E (A and B together) checks in today, so please set up the Unit B living room as 2 single beds.';
export function reminderText(name, units, doneByOf, eCheckinToday = false) {
  const eNote = eCheckinToday && [...units].some(u => u === 'A' || u === 'B' || u === 'E') ? ` ${UNIT_E_NOTE}` : '';
  return `Good morning ${name}! You're cleaning ${cleaningPhrase(units, doneByOf)}. ` +
         `Checkout is at ${CHECKOUT_TIME}.${eNote} What time are you planning to arrive?`;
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
  const [claims, cleaners, checkins, icalCache] = await Promise.all([
    listDocs('claims'), listDocs('cleaners'), listDocs('checkins'),
    listDocs('ical_cache').catch(() => []),
  ]);
  const eCheckinToday = eChecksInOn((icalCache.find(d => d.id === 'E') || {}).raw, date);
  const checkinTime = {};
  for (const c of checkins) if (c.time) checkinTime[c.id] = c.time;
  const doneByOf = unit => checkinTime[`${date}_${unit}_ci`];

  const byCleaner = {};
  for (const c of claims) {
    if (c.id.split('_')[0] !== date || !c.cleaner) continue;
    (byCleaner[c.cleaner] ||= new Set()).add(c.unit || c.id.split('_')[1]);
  }
  const phoneOf = {};
  for (const c of cleaners) if (c.name) phoneOf[c.name.toLowerCase()] = (c.phone || '').replace(/\D/g, '');

  const names = Object.keys(byCleaner).sort();
  console.log(`${date}: ${names.length} cleaner(s) with cleanings`);
  for (const name of names) {
    const units = byCleaner[name];
    const text  = reminderText(name, units, doneByOf, eCheckinToday);
    const phone = phoneOf[name.toLowerCase()] || '';
    const title = `${isTest ? 'TEST - ' : ''}${dayLabel}: Text ${name} - ${unitList(units)}`;
    const body  = phone ? text : `${text}\n\n(No phone on file for ${name}.)`;
    const actions = phone ? `view, Text ${name}, sms:${phone}&body=${encodeURIComponent(text)}, clear=true` : '';
    await pushToSatoru(title, body, actions);
    console.log(`Sent prompt for ${name}: ${unitList(units)}${phone ? '' : ' (no phone)'}`);
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch(e => { console.error(e); process.exit(1); });
}
