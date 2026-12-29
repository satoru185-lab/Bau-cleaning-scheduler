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
 * Dec 29 update: also reads a guest's change request ("Ying wants to change their
 * reservation"), which has no confirmation code, matches it to the booking by first name
 * and unit, and uses the new count once Airbnb's "Reservation updated" email for that guest
 * follows (a declined request changes nothing). Paste over Code.gs, Save, Run setup.
 *
 * Dec 26 update: also reads Airbnb's change (alteration) emails, so guests added after
 * booking update the app. Paste this whole file over Code.gs and Save; the 15-minute
 * timer keeps running, nothing else to do.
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
const LOOKBACK = '365d';            // how far back to read emails (a booking can be made months ahead)

const SEARCH =
  'from:airbnb.com newer_than:' + LOOKBACK + ' (' +
  'subject:"Reservation confirmed" OR subject:"Reservation altered" OR ' +
  'subject:"Reservation updated" OR subject:"Reservation change" OR ' +
  'subject:"Instant Booking" OR subject:"New booking" OR subject:"booking confirmed" OR ' +
  // Changes after booking (guests added, dates moved): Airbnb's alteration emails (Satoru, Dec 26)
  'subject:altered OR subject:alteration OR subject:"has been changed" OR subject:"has been updated" OR ' +
  'subject:"change accepted" OR subject:"trip has changed" OR subject:"reservation has changed" OR ' +
  // "Ying wants to change their reservation" (Original Guests / Requested Guests), no code in it
  'subject:"wants to change their reservation" OR "Requested Guests" OR ' +
  '"check-in time" OR "check in time")';

function setup() {
  ScriptApp.getProjectTriggers()
    .filter(t => t.getHandlerFunction() === 'syncGuestCounts')
    .forEach(t => ScriptApp.deleteTrigger(t));
  ScriptApp.newTrigger('syncGuestCounts').timeBased().everyMinutes(15).create();
  syncGuestCounts();
}

function syncGuestCounts() {
  const threads = GmailApp.search(SEARCH, 0, 500);
  // Collect every message, oldest first, so a later alteration wins.
  const msgs = [];
  threads.forEach(th => th.getMessages().forEach(m => msgs.push(m)));
  msgs.sort((a, b) => a.getDate() - b.getDate());

  const latest = {}; // code → { guests, time, subject }; a later email's value wins
  const bookings = []; // confirmations seen so far: { code, name, unit, arrive, sentAt }, to match change requests
  const pending = [];  // change requests waiting for Airbnb's "Reservation updated" (= Satoru accepted)
  msgs.forEach(m => {
    const subject = m.getSubject(), body = m.getPlainBody();
    // A guest's change request ("Ying wants to change their reservation") has no confirmation code:
    // match it to that guest's booking by first name (and unit, when both emails name it), then
    // wait for "Your reservation with Ying has been updated", which Airbnb sends once it's accepted.
    const change = parseChangeRequest(subject, body);
    if (change) {
      const b = matchBooking(bookings, change, m.getDate());
      if (b && change.guests) pending.push({ code: b.code, change: change, at: m.getDate() });
      else Logger.log('Change request not matched to a booking: %s', subject);
      return;
    }
    const upd = parseReservationUpdated(subject, body);
    if (upd) {
      const p = takePending(pending, upd, m.getDate());
      if (p) {
        const r = latest[p.code] || (latest[p.code] = { guests: null, time: null, subject: '' });
        r.guests = p.change.guests;
        r.subject = p.change.subject + ' (accepted)';
      }
      if (!/\b(HM[A-Z0-9]{8})\b/.test(body || '')) return; // nothing else to read without a code
    }
    const parsed = parseReservationEmail(subject, body);
    if (!parsed) return;
    const conf = parseConfirmation(subject, body, m.getDate(), parsed.code);
    if (conf) bookings.push(conf);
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

/**
 * A guest's change request, e.g. subject "Ying wants to change their reservation", body with
 * "Unit F · Airy Modern ...", "Original Guests 1 guest", "Requested Guests 3 guests".
 * Returns { name, unit, guests, listing, subject } or null. The new count is used only once Airbnb's
 * "Reservation updated" email for that guest follows (Satoru accepted); a declined request changes nothing.
 */
function parseChangeRequest(subject, body) {
  const subj = subject || '';
  const text = String(body || '').replace(/\r/g, '').replace(/\u00a0/g, ' ');
  const nameM = subj.match(/^(.+?)\s+wants to change (?:their|his|her) reservation/i);
  if (!nameM && !/Requested Guests/i.test(text)) return null;
  const req = text.match(/Requested Guests?\s*[:\n]?\s*([\s\S]{0,80})/i);
  const guests = req ? guestCount(req[1]) : null;
  const unitM = text.match(/\bUnit ([A-F])\b/);
  const name = nameM ? nameM[1].trim() : ((text.match(/^\s*([A-Z][\w'-]+)\s*\n/m) || [])[1] || '');
  if (!name) return null;
  const listingM = text.match(/\bUnit [A-F]\s*·\s*([^\n]+(?:\n[^\n]+)?)/);
  return { name: name, unit: unitM ? unitM[1] : null, guests: guests && guests <= 16 ? guests : null,
           listing: listingM ? normListing(listingM[1]) : '', subject: subj };
}

// "Your reservation with Ying has been updated" (subject "Reservation updated"): the change was accepted.
// Returns { name, listing } or null.
function parseReservationUpdated(subject, body) {
  const text = String(body || '').replace(/\r/g, '').replace(/\u00a0/g, ' ');
  const m = text.match(/reservation with\s+(.+?)\s+has been (?:updated|changed)/i)
         || String(subject || '').match(/reservation with\s+(.+?)\s+has been (?:updated|changed)/i);
  if (!m) return null;
  return { name: m[1].trim(), text: normListing(text) };
}
function normListing(s) { return String(s || '').replace(/\s+/g, ' ').trim().toLowerCase(); }

// The waiting change request this "updated" email accepts: same first name, sent up to 14 days
// before, and (when the request named the listing) the same listing title in the email.
function takePending(pending, upd, at) {
  const first = s => String(s || '').trim().split(/\s+/)[0].toLowerCase();
  for (let i = pending.length - 1; i >= 0; i--) {
    const p = pending[i];
    if (first(p.change.name) !== first(upd.name)) continue;
    if (at - p.at < 0 || at - p.at > 14 * 86400000) continue;
    if (p.change.listing && upd.text.indexOf(p.change.listing.slice(0, 24)) < 0) continue;
    pending.splice(i, 1);
    return p;
  }
  return null;
}

/** From a confirmation ("Reservation confirmed - Ying Wu arrives Dec 26"): who, which unit, arrival day. */
function parseConfirmation(subject, body, sentAt, code) {
  const m = String(subject || '').match(/Reservation confirmed\s*-\s*(.+?)\s+arrives\s+([A-Za-z]{3,9})\.?\s+(\d{1,2})/i);
  if (!m) return null;
  const months = { jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5, jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11 };
  const mon = months[m[2].slice(0, 3).toLowerCase()];
  if (mon === undefined) return null;
  // Arrival is on or after the email: same year, or next year if that month already passed
  let arrive = new Date(sentAt.getFullYear(), mon, parseInt(m[3], 10));
  if (arrive < new Date(sentAt.getFullYear(), sentAt.getMonth(), sentAt.getDate() - 1)) arrive = new Date(sentAt.getFullYear() + 1, mon, parseInt(m[3], 10));
  const unitM = String(body || '').match(/\bUnit ([A-F])\b/);
  return { code: code, name: m[1].trim(), unit: unitM ? unitM[1] : null, arrive: arrive, sentAt: sentAt };
}

/** The booking a change request is about: same first name (and unit when both known), not over yet. */
function matchBooking(bookings, change, sentAt) {
  const first = s => String(s || '').trim().split(/\s+/)[0].toLowerCase();
  const day = new Date(sentAt.getFullYear(), sentAt.getMonth(), sentAt.getDate());
  const hits = bookings.filter(b => first(b.name) === first(change.name)
    && (!change.unit || !b.unit || b.unit === change.unit)
    && b.arrive >= new Date(day.getTime() - 30 * 86400000)); // a stay under way can still change
  if (!hits.length) return null;
  // Upcoming stays first, the soonest one; otherwise the latest that already started
  const up = hits.filter(b => b.arrive >= day).sort((a, b) => a.arrive - b.arrive);
  return up[0] || hits.sort((a, b) => b.arrive - a.arrive)[0];
}

/** Returns { code, guests, time } (guests or time may be null) or null. Exposed for testing with testParse(). */
function parseReservationEmail(subject, body) {
  const text = (body || '').replace(/\r/g, '').replace(/\u00a0/g, ' ');
  const codeM = text.match(/\b(HM[A-Z0-9]{8})\b/) || (subject || '').match(/\b(HM[A-Z0-9]{8})\b/);
  if (!codeM) return null;
  const time = parseCheckinTime(text);
  const subj = subject || '';
  // A change the guest only asked for (not accepted yet) doesn't change the booking
  const pendingRequest = /request/i.test(subj) && !/accepted|approved|confirmed/i.test(subj);
  // Alteration / change emails can list the old and the new numbers: take the new one
  const isChange = /alter|chang|updat/i.test(subj) || /\b(?:was|previously|originally|before)\b[^\n]{0,40}\bguests?\b/i.test(text);
  let guests = pendingRequest ? null : (isChange ? newGuestCount(text) : guestCount(text));
  if (!guests || guests > 16) guests = null;
  if (!guests && !time) return null;
  return { code: codeM[1], guests: guests, time: time };
}

// Guest count in a piece of text: "3 adults, 1 child" (infants not counted), "3 guests", "Guests\n3"
function guestCount(text) {
  const adults   = text.match(/(\d+)\s+adults?\b/i);
  const children = text.match(/(\d+)\s+(?:children|child)\b/i);
  if (adults) return parseInt(adults[1], 10) + (children ? parseInt(children[1], 10) : 0);
  const g = text.match(/(\d+)\s+guests?\b/i);
  if (g) return parseInt(g[1], 10);
  const g2 = text.match(/\bGuests?\s*[:\n]\s*(\d+)/i);
  if (g2) return parseInt(g2[1], 10);
  return null;
}

// The new guest count in a change email that may also show the old one
function newGuestCount(text) {
  // Drop old values shown in brackets: "3 adults (was 1 adult)"
  text = text.replace(/\((?:was|previously|originally|before)[^)]*\)/gi, ' ');
  // "1 guest → 3 guests", "1 guest to 3 guests", "from 1 to 3 guests"
  const arrow = text.match(/(\d+)\s*(?:adults?|guests?)?[^\n\d]{0,20}?(?:→|->|=>|\bto\b)\s*(\d+)\s+(?:adults?|guests?)\b/i);
  if (arrow) {
    const tail = text.slice(arrow.index + arrow[0].length - (arrow[0].length - arrow[0].search(/(?:→|->|=>|\bto\b)/i)));
    return guestCount(tail) || parseInt(arrow[2], 10);
  }
  // A "New" / "Updated" / "Now" section: read the count right after it
  const marked = text.match(/\b(?:new|updated|now|changed to)\b[^\n]{0,30}\n?[\s\S]{0,200}/i);
  if (marked) {
    const n = guestCount(marked[0]);
    if (n) return n;
  }
  // Otherwise the last count in the email (old details usually come first)
  const all = [...text.matchAll(/(\d+)\s+(adults?|guests?)\b/gi)];
  if (!all.length) return guestCount(text);
  const last = all[all.length - 1];
  if (/adult/i.test(last[2])) {
    const after = text.slice(last.index, last.index + 60).match(/(\d+)\s+(?:children|child)\b/i);
    return parseInt(last[1], 10) + (after ? parseInt(after[1], 10) : 0);
  }
  return parseInt(last[1], 10);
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
