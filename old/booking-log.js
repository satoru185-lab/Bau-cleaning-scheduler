/*
 * Booking log: remembers every Airbnb stay the app has seen, so past occupancy
 * can be shown.
 *
 * Why: Airbnb's calendar feeds only list stays whose checkout day hasn't passed
 * yet. Once a guest checks out, the stay disappears from the feed for good, so
 * "last 30 days" can't be worked out from the feed. Instead, every time the app
 * (or the Firebase function) reads a fresh feed, it saves each stay to Firestore
 * as bookings/{unit}_{start}_{end}. A stay only has to be seen once, at any
 * point between booking and checkout, to be counted later.
 *
 * Dates are 'YYYY-MM-DD' strings in New York time (the listings' own dates), so
 * the result is the same wherever the phone or server happens to be.
 *
 * This file is plain logic with no Firestore calls, so it can be tested on its
 * own. The same file is used by index.html and functions/booking-log.js (keep
 * the two copies identical; the test checks this).
 */
(function (root) {
  'use strict';

  var TZ = 'America/New_York';
  var ROOM_UNITS = ['A', 'B', 'C', 'F'];   // what occupancy is measured over
  var COVERS = { A: ['A', 'E'], B: ['B', 'E'], C: ['C'], F: ['F'] }; // Unit E = A + B booked together
  var META_ID = '_coverage';

  // Today's date in New York as 'YYYY-MM-DD'
  function nyDayKey(now) {
    var parts = new Intl.DateTimeFormat('en-CA', {
      timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit'
    }).formatToParts(now || new Date());
    var get = function (t) { return parts.filter(function (p) { return p.type === t; })[0].value; };
    return get('year') + '-' + get('month') + '-' + get('day');
  }

  // 'YYYY-MM-DD' + n days (calendar arithmetic, no time zones involved)
  function addDays(key, n) {
    var d = new Date(Date.UTC(+key.slice(0, 4), +key.slice(5, 7) - 1, +key.slice(8, 10)));
    d.setUTCDate(d.getUTCDate() + n);
    return d.toISOString().slice(0, 10);
  }

  function daysBetween(fromKey, toKey) {
    var a = Date.UTC(+fromKey.slice(0, 4), +fromKey.slice(5, 7) - 1, +fromKey.slice(8, 10));
    var b = Date.UTC(+toKey.slice(0, 4), +toKey.slice(5, 7) - 1, +toKey.slice(8, 10));
    return Math.round((b - a) / 86400000);
  }

  function isKey(v) { return typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v); }

  function stayId(unit, start, end) {
    return unit + '_' + start.replace(/-/g, '') + '_' + end.replace(/-/g, '');
  }

  // Booked stays straight from raw iCal text ("Not available" blocks are not stays)
  function staysFromICalText(unit, text) {
    var out = [];
    text = String(text || '').replace(/\r?\n[ \t]/g, '');
    var blocks = text.split('BEGIN:VEVENT');
    for (var i = 1; i < blocks.length; i++) {
      var b = blocks[i];
      var s = b.match(/DTSTART(?:;VALUE=DATE)?:(\d{8})/);
      var e = b.match(/DTEND(?:;VALUE=DATE)?:(\d{8})/);
      var sum = b.match(/SUMMARY:(.+)/);
      if (!s || !e) continue;
      if (/not available/i.test(sum ? sum[1] : '')) continue;
      var start = s[1].slice(0, 4) + '-' + s[1].slice(4, 6) + '-' + s[1].slice(6, 8);
      var end = e[1].slice(0, 4) + '-' + e[1].slice(4, 6) + '-' + e[1].slice(6, 8);
      if (end <= start) continue;
      out.push({ id: stayId(unit, start, end), unit: unit, start: start, end: end, nights: daysBetween(start, end) });
    }
    return out;
  }

  /*
   * Work out what to save, given the stays already saved and a fresh feed.
   *   saved      : array of saved stays {id, unit, start, end}
   *   feedStays  : array of stays in the feeds just read
   *   freshUnits : units whose feed was read fresh just now (others are left alone)
   *   feedCounts : { unit: number of booked stays in its fresh feed }
   * Returns { add: [...stays], shorten: [{id, end, nights}], remove: [ids] }.
   *
   * A saved stay that should still be in the feed (checkout tomorrow or later)
   * but isn't was cancelled or changed: if it hadn't started, it's removed; if
   * the guest was already there, it's cut short at today so the nights already
   * stayed still count. A unit whose feed came back with no stays at all is not
   * trusted for this, in case Airbnb sent an empty calendar by mistake.
   */
  function planSync(saved, feedStays, freshUnits, feedCounts, todayKey) {
    var savedById = {};
    saved.forEach(function (s) { savedById[s.id] = s; });
    var feedIds = {};
    feedStays.forEach(function (s) { feedIds[s.id] = true; });

    var add = feedStays.filter(function (s) {
      return freshUnits.indexOf(s.unit) !== -1 && !savedById[s.id];
    });

    var tomorrow = addDays(todayKey, 1);
    var shorten = [], remove = [];
    saved.forEach(function (s) {
      if (freshUnits.indexOf(s.unit) === -1) return;
      if (!(feedCounts[s.unit] > 0)) return;
      if (feedIds[s.id]) return;
      if (!isKey(s.end) || s.end < tomorrow) return; // already over: Airbnb dropping it is normal
      if (s.start < todayKey) shorten.push({ id: s.id, end: todayKey, nights: daysBetween(s.start, todayKey) });
      else remove.push(s.id);
    });
    return { add: add, shorten: shorten, remove: remove };
  }

  // Merge saved stays with the stays in the current feeds (feed wins on the same id)
  function mergeStays(saved, feedStays) {
    var byId = {};
    saved.forEach(function (s) { if (s && isKey(s.start) && isKey(s.end)) byId[s.id] = s; });
    feedStays.forEach(function (s) { byId[s.id] = s; });
    return Object.keys(byId).map(function (k) { return byId[k]; });
  }

  // Occupied room-nights among A, B, C, F for nights fromKey .. toKey (toKey not included).
  // A night is the date the guest sleeps there (check-in day counts, checkout day doesn't).
  function countNights(stays, fromKey, toKey) {
    var occupied = 0, possible = 0;
    for (var d = fromKey; d < toKey; d = addDays(d, 1)) {
      for (var i = 0; i < ROOM_UNITS.length; i++) {
        var u = ROOM_UNITS[i];
        possible++;
        var taken = stays.some(function (s) {
          return COVERS[u].indexOf(s.unit) !== -1 && s.start <= d && d < s.end;
        });
        if (taken) occupied++;
      }
    }
    return { occupied: occupied, possible: possible };
  }

  /*
   * Occupancy for the next 30 nights and the last 30 nights.
   *   stays       : saved stays merged with the current feeds
   *   coverageFrom: first night the log is complete from (null = not started)
   * For the past, nights before coverageFrom are unknown, so the rate is worked
   * out over the known nights only and `pastDays` says how many that is.
   */
  function occupancy(stays, todayKey, coverageFrom) {
    var next = countNights(stays, todayKey, addDays(todayKey, 30));
    var pastStart = addDays(todayKey, -30);
    var from = coverageFrom && coverageFrom > pastStart ? coverageFrom : pastStart;
    if (!coverageFrom || from > todayKey) from = todayKey;
    var past = countNights(stays, from, todayKey);
    var pastDays = daysBetween(from, todayKey);
    return {
      nextPct: Math.round(next.occupied / next.possible * 100),
      pastPct: pastDays > 0 ? Math.round(past.occupied / past.possible * 100) : null,
      pastDays: pastDays,
      fullFrom: coverageFrom ? addDays(coverageFrom, 30) : addDays(todayKey, 30) // first day "last 30" is complete
    };
  }

  var api = {
    TZ: TZ, META_ID: META_ID, ROOM_UNITS: ROOM_UNITS,
    nyDayKey: nyDayKey, addDays: addDays, daysBetween: daysBetween, stayId: stayId,
    staysFromICalText: staysFromICalText, planSync: planSync, mergeStays: mergeStays,
    countNights: countNights, occupancy: occupancy
  };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.BookingLog = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
