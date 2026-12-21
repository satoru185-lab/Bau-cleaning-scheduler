/**
 * Bau Guesthaus — Airbnb guest-count and check-in-time sync (Google Apps Script)
 *
 * Reads Airbnb reservation emails in this Gmail account, pulls out the
 * confirmation code (HMxxxxxxxx), guest count and check-in time, and saves
 * them to the cleaning scheduler's Firestore. The scheduler matches the code
 * against the reservation link in the Airbnb calendar feed, so the guest
 * count and check-in time show up on the right unit and day automatically.
 * A check-in time set by hand on the app's admin Schedule always wins.
 *
 * UPDATING from the guest-count-only version: open the existing project at
 * https://script.google.com, replace everything in Code.gs with this file,
 * Save, then choose "setup" → Run once. Then Run "testParse" and look at the
 * log to see the times it found.
 *
 * SETUP (one time):
 *   1. Go to https://script.google.com while signed in to the Gmail that
 *      receives Airbnb booking emails → New project.
 *   2. Replace everything in Code.gs with this file → Save.
 *   3. Choose "setup" in the function dropdown → Run → allow access.
 *      That does a first sync and schedules it every 15 minutes.
 *   4. (Optional) View → Executions / Logs to see what it found.
 */

const FIREBASE_PROJECT = 'bau-guesthaus-cleaning';
const FIREBASE_API_KEY = 'AIzaSyDuX4TVEewvrrwJqttBESb0AOf6gbJYkKs';
const COLLECTION = 'checkins';      // docs saved as res_<CODE>
const LOOKBACK = '120d';            // how far back to read emails

const SEARCH =
  'from:airbnb.com newer_than:' + LOOKBACK + ' (' +
  'subject:"Reservation confirmed" OR subject:"Reservation altered" OR ' +
  'subject:"Reservation updated" OR subject:"Reservation change" OR ' +
  'subject:"Instant Booking" OR subject:"New booking" OR subject:"booking confirmed" OR ' +
  '"check-in time" OR "check in time")';

function setup() {
  ScriptApp.getProjectTriggers()
    .filter(t => t.getHandlerFunction() === 'syncGuestCounts')
    .forEach(t => ScriptApp.deleteTrigger(t));
  ScriptApp.newTrigger('syncGuestCounts').timeBased().everyMinutes(15).create();
  syncGuestCounts();
}

function syncGuestCounts() {
  const threads = GmailApp.search(SEARCH, 0, 300);
  // Collect every message, oldest first, so a later alteration wins.
  const msgs = [];
  threads.forEach(th => th.getMessages().forEach(m => msgs.push(m)));
  msgs.sort((a, b) => a.getDate() - b.getDate());

  const latest = {}; // code → { guests, time, subject }; a later email's value wins
  msgs.forEach(m => {
    const parsed = parseReservationEmail(m.getSubject(), m.getPlainBody());
    if (!parsed) return;
    const r = latest[parsed.code] || (latest[parsed.code] = { guests: null, time: null, subject: '' });
    if (parsed.guests) r.guests = parsed.guests;
    if (parsed.time) r.time = parsed.time;
    r.subject = m.getSubject();
  });

  const props = PropertiesService.getScriptProperties();
  let written = 0, skipped = 0;
  Object.keys(latest).forEach(code => {
    const r = latest[code];
    if (!r.guests && !r.time) return;
    const cacheKey = 'g_' + code;
    const cacheVal = (r.guests || '') + '|' + (r.time || '');
    if (props.getProperty(cacheKey) === cacheVal) { skipped++; return; }
    saveToFirestore(code, r.guests, r.time, r.subject);
    props.setProperty(cacheKey, cacheVal);
    written++;
  });
  Logger.log('Emails: %s · reservations parsed: %s · saved: %s · unchanged: %s',
    msgs.length, Object.keys(latest).length, written, skipped);
}

/** Returns { code, guests, time } (guests or time may be null) or null. Exposed for testing with testParse(). */
function parseReservationEmail(subject, body) {
  const text = (body || '').replace(/\r/g, '');
  const codeM = text.match(/\b(HM[A-Z0-9]{8})\b/) || (subject || '').match(/\b(HM[A-Z0-9]{8})\b/);
  if (!codeM) return null;
  const time = parseCheckinTime(text);

  let guests = null;
  // "3 adults, 1 child, 1 infant" (infants don't need a bed, so not counted)
  const adults   = text.match(/(\d+)\s+adults?\b/i);
  const children = text.match(/(\d+)\s+(?:children|child)\b/i);
  if (adults) guests = parseInt(adults[1], 10) + (children ? parseInt(children[1], 10) : 0);
  // "3 guests"
  if (!guests) {
    const g = text.match(/(\d+)\s+guests?\b/i);
    if (g) guests = parseInt(g[1], 10);
  }
  // "Guests\n3"
  if (!guests) {
    const g2 = text.match(/\bGuests?\s*[:\n]\s*(\d+)/i);
    if (g2) guests = parseInt(g2[1], 10);
  }
  if (!guests || guests > 16) guests = null;
  if (!guests && !time) return null;
  return { code: codeM[1], guests: guests, time: time };
}

// '1:00 PM' style, or null. Only times from 9 AM to 9 PM count as a check-in time.
function normTime(h, min, ap) {
  h = parseInt(h, 10); min = min ? parseInt(min, 10) : 0;
  if (!(h >= 1 && h <= 12) || min > 59) return null;
  const pm = /p/i.test(ap);
  const h24 = (h % 12) + (pm ? 12 : 0);
  if (h24 < 9 || h24 > 21) return null;
  return h + ':' + (min < 10 ? '0' : '') + min + ' ' + (pm ? 'PM' : 'AM');
}
const TIME_RE = '(\\d{1,2})(?::(\\d{2}))?\\s*([AaPp])\\.?[Mm]\\.?';

/**
 * Check-in time from an Airbnb email, or null.
 * 1. A change notice: "check-in time has been changed to 1:00 PM", "new check-in time: 1:00 PM",
 *    "check-in time is now 1:00 PM". A guest asking for a time ("can we check in at 1?") doesn't match.
 * 2. The Check-in block of a confirmation: "Check-in\nFri, Dec 26\n4:00 PM\n\nCheckout ...".
 *    Only a time between the Check-in label and the Checkout label counts, so the checkout time
 *    is never taken for it.
 */
function parseCheckinTime(text) {
  const t = String(text || '').replace(/\u00a0/g, ' ');
  const change = t.match(new RegExp(
    'check[- ]?in time\\s*(?:has been|was|is now|have been)?\\s*(?:changed|updated|moved)?\\s*(?:to|is now|:)\\s*' + TIME_RE, 'i'));
  if (change && /(?:changed|updated|moved|is now|new check[- ]?in time)/i.test(t.slice(Math.max(0, change.index - 20), change.index + change[0].length))) {
    const n = normTime(change[1], change[2], change[3]);
    if (n) return n;
  }
  // Every "Check-in" label followed by a date, then a time, then a "Checkout" label
  const DATE_RE = /\b(?:mon|tue|wed|thu|fri|sat|sun)[a-z]*\b|\b(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.?\s+\d{1,2}\b/i;
  const labelRe = /\bcheck[- ]?in\b/gi;
  let lm;
  while ((lm = labelRe.exec(t))) {
    const rest = t.slice(lm.index + lm[0].length, lm.index + 200);
    const co = rest.search(/\bcheck[- ]?out\b/i);
    if (co < 0) continue;
    const block = rest.slice(0, co);
    const tm = block.match(new RegExp(TIME_RE));
    if (!tm || !DATE_RE.test(block.slice(0, tm.index))) continue;
    const n = normTime(tm[1], tm[2], tm[3]);
    if (n) return n;
  }
  return null;
}

function saveToFirestore(code, guests, time, subject) {
  const fields = {
    code:      { stringValue: code },
    source:    { stringValue: 'gmail' },
    subject:   { stringValue: (subject || '').slice(0, 200) },
    updatedAt: { stringValue: new Date().toISOString() }
  };
  if (guests) fields.guests = { integerValue: String(guests) };
  if (time) fields.checkinTime = { stringValue: time };
  // Only the fields found are written, so a time-only email keeps the saved guest count
  const mask = Object.keys(fields).map(f => 'updateMask.fieldPaths=' + f).join('&');
  const url = 'https://firestore.googleapis.com/v1/projects/' + FIREBASE_PROJECT +
    '/databases/(default)/documents/' + COLLECTION + '/res_' + code + '?' + mask + '&key=' + FIREBASE_API_KEY;
  const body = { fields: fields };
  const res = UrlFetchApp.fetch(url, {
    method: 'patch', contentType: 'application/json',
    payload: JSON.stringify(body), muteHttpExceptions: true
  });
  if (res.getResponseCode() >= 300) {
    throw new Error('Firestore write failed for ' + code + ': ' + res.getResponseCode() + ' ' + res.getContentText());
  }
}

/** Handy check: Run this to see what the script reads from your latest Airbnb emails. */
function testParse() {
  GmailApp.search(SEARCH, 0, 5).forEach(th => {
    const m = th.getMessages().pop();
    Logger.log('%s → %s', m.getSubject(), JSON.stringify(parseReservationEmail(m.getSubject(), m.getPlainBody())));
  });
}
