// calendar.js — macOS Calendar through EventKit (see eventkit.js for why).

var APP_NAME = 'Calendar';
var MAX_RANGE_DAYS = 31;
var SEARCH_DEFAULT_DAYS = 30;

function eventObj(e) {
  var allDay = !!u(e.allDay);
  var start = jsDate(e.startDate), end = jsDate(e.endDate);
  return {
    id: u(e.eventIdentifier),
    title: str(u(e.title)),
    calendar: u(e.calendar.title),
    start: allDay ? fmtDay(start) : fmtDate(start),
    end: allDay ? fmtDay(end) : fmtDate(end),
    allDay: allDay,
    location: orNull(u(e.location)),
    notes: orNull(u(e.notes)),
    recurring: ekIsRecurring(e)
  };
}

function eventsBetween(store, from, to, calName) {
  var cals = calName ? ekMatchCalendars(store, 'event', calName, 'Calendar') : ekCalendars(store, 'event');
  if (!cals.length) return [];
  var pred = store.predicateForEventsWithStartDateEndDateCalendars(nsDate(from), nsDate(to), nsArray(cals));
  var evs = nsArrayToJs(store.eventsMatchingPredicate(pred));
  evs.sort(function (a, b) { return Number(a.startDate.timeIntervalSince1970) - Number(b.startDate.timeIntervalSince1970); });
  return evs;
}

// --from is inclusive; a date-only --to means "through the end of that day".
function rangeStart(p) { return p.dateOnly ? startOfDay(p.date) : p.date; }
function rangeEnd(p) { return p.dateOnly ? addDays(startOfDay(p.date), 1) : p.date; }

function getEvent(store, id) {
  var e = store.eventWithIdentifier(String(id));
  if (!e || e.isNil()) fail('NOT_FOUND', 'Event not found: ' + id, 'Use the id from `calendar.sh today`, `range` or `search`.');
  return e;
}

function refuseRecurring(e, what) {
  if (ekIsRecurring(e)) {
    fail('INVALID_ARGS', 'Cannot ' + what + ' a recurring event in this version: ' + u(e.title),
      'Change recurring events in the Calendar app.');
  }
}

function ensureWritable(cal) {
  if (!cal.allowsContentModifications) fail('READ_ONLY', 'Calendar is read-only: ' + u(cal.title), 'Pick a writable calendar from `calendar.sh calendars`.');
}

// Turns --start/--end (+ --all-day) into concrete Dates and checks order.
function times(startStr, endStr, allDay) {
  var s = parseDate(startStr, 'start'), e = parseDate(endStr, 'end');
  if (allDay) {
    var sd = startOfDay(s.date), ed = startOfDay(e.date);
    if (ed < sd) fail('INVALID_ARGS', '--end is before --start', '');
    return { start: sd, end: ed, allDay: true };
  }
  if (s.dateOnly || e.dateOnly) {
    fail('INVALID_ARGS', 'Timed events need a time in --start and --end', 'Add a time (2026-12-01T15:00) or pass --all-day.');
  }
  if (e.date <= s.date) fail('INVALID_ARGS', '--end must be after --start', '');
  return { start: s.date, end: e.date, allDay: false };
}

function preview(t) {
  return { start: t.allDay ? fmtDay(t.start) : fmtDate(t.start), end: t.allDay ? fmtDay(t.end) : fmtDate(t.end), allDay: t.allDay };
}

function save(store, e) {
  var err = Ref();
  ekCheck(store.saveEventSpanCommitError(e, 0, true, err), err, 'Saving event');
}

var COMMANDS = {
  calendars: {
    summary: 'All calendars with writable flag',
    opts: [],
    fn: function (o) {
      var store = ekStore('event');
      var data = ekCalendars(store, 'event').map(function (c) {
        var info = ekCalendarInfo(c);
        info.account = orNull(u(c.source.title));
        return info;
      });
      return listResult(data, limitOf(o));
    }
  },

  today: {
    summary: "Today's events",
    opts: ['calendar'],
    fn: function (o) {
      var limit = limitOf(o);
      var store = ekStore('event');
      var from = startOfDay(new Date());
      return listResult(eventsBetween(store, from, addDays(from, 1), o.calendar).map(eventObj), limit);
    }
  },

  range: {
    summary: 'Events between --from and --to (max 31 days, recurring expanded)',
    opts: ['from', 'to', 'calendar'],
    required: ['from', 'to'],
    fn: function (o) {
      var limit = limitOf(o);
      var from = rangeStart(parseDate(o.from, 'from')), to = rangeEnd(parseDate(o.to, 'to'));
      if (to <= from) fail('INVALID_ARGS', '--to must be after --from', '');
      if (to - from > MAX_RANGE_DAYS * 86400000 + 3600000) {
        fail('INVALID_ARGS', 'Range is longer than ' + MAX_RANGE_DAYS + ' days', 'Split it into several calls.');
      }
      var store = ekStore('event');
      return listResult(eventsBetween(store, from, to, o.calendar).map(eventObj), limit);
    }
  },

  search: {
    summary: 'Search title, location and notes (default window: ±30 days)',
    opts: ['query', 'from', 'to', 'calendar'],
    required: ['query'],
    fn: function (o) {
      var limit = limitOf(o);
      var now = new Date();
      var from = o.from ? rangeStart(parseDate(o.from, 'from')) : addDays(startOfDay(now), -SEARCH_DEFAULT_DAYS);
      var to = o.to ? rangeEnd(parseDate(o.to, 'to')) : addDays(startOfDay(now), SEARCH_DEFAULT_DAYS + 1);
      if (to <= from) fail('INVALID_ARGS', '--to must be after --from', '');
      if (to - from > 366 * 86400000) fail('INVALID_ARGS', 'Search window is longer than a year', 'Narrow --from/--to.');
      var q = lc(o.query);
      var store = ekStore('event');
      var items = eventsBetween(store, from, to, o.calendar).map(eventObj).filter(function (x) {
        return lc(x.title).indexOf(q) >= 0 || lc(x.location).indexOf(q) >= 0 || lc(x.notes).indexOf(q) >= 0;
      });
      return listResult(items, limit);
    }
  },

  add: {
    summary: 'Add an event; run with --dry-run first',
    opts: ['title', 'start', 'end', 'calendar', 'location', 'notes', 'all-day'],
    required: ['title', 'start', 'end'],
    write: true,
    fn: function (o) {
      var t = times(o.start, o.end, !!o['all-day']);
      var store = ekStore('event');
      var cal = o.calendar ? ekFindCalendar(store, 'event', o.calendar, 'Calendar') : store.defaultCalendarForNewEvents;
      if (!cal || cal.isNil()) fail('NOT_FOUND', 'No default calendar', 'Pass --calendar.');
      ensureWritable(cal);
      if (o['dry-run']) {
        var item = preview(t);
        item.title = String(o.title);
        item.calendar = u(cal.title);
        item.destination = ekDest(cal);
        item.location = orNull(o.location);
        item.notes = orNull(o.notes);
        return { data: { dryRun: true, action: 'add', item: item } };
      }
      var e = $.EKEvent.eventWithEventStore(store);
      e.setTitle(String(o.title));
      e.setCalendar(cal);
      e.setAllDay(t.allDay);
      e.setStartDate(nsDate(t.start));
      e.setEndDate(nsDate(t.end));
      if (o.location !== undefined) e.setLocation(String(o.location));
      if (o.notes !== undefined) e.setNotes(String(o.notes));
      save(store, e);
      return { data: eventObj(e) };
    }
  },

  update: {
    summary: 'Change a non-recurring event; run with --dry-run first',
    opts: ['id', 'title', 'start', 'end', 'calendar', 'location', 'notes'],
    required: ['id'],
    write: true,
    fn: function (o) {
      var keys = ['title', 'start', 'end', 'calendar', 'location', 'notes'];
      if (keys.every(function (k) { return o[k] === undefined; })) {
        fail('INVALID_ARGS', 'update needs at least one of ' + keys.map(function (k) { return '--' + k; }).join(' '), '');
      }
      var store = ekStore('event');
      var e = getEvent(store, o.id);
      refuseRecurring(e, 'update');
      ensureWritable(e.calendar);
      var cur = eventObj(e);
      var t = null;
      if (o.start !== undefined || o.end !== undefined) {
        // Keep the duration when only one end moves.
        var dur = jsDate(e.endDate) - jsDate(e.startDate);
        var s = o.start !== undefined ? o.start : null, en = o.end !== undefined ? o.end : null;
        if (cur.allDay) {
          // Shift the inclusive end date by the same number of calendar days
          // as the start. (EventKit stores a one-day event as 00:00–23:59:59,
          // so dividing the duration by 24 h would round up a day.)
          if (s && !en) {
            var shift = Math.round((startOfDay(parseDate(s, 'start').date) - startOfDay(parseDate(cur.start, 'start').date)) / 86400000);
            en = fmtDay(addDays(parseDate(cur.end, 'end').date, shift));
          }
          t = times(s || cur.start, en || cur.end, true);
        } else {
          if (s && !en) en = fmtDate(new Date(parseDate(s, 'start').date.getTime() + dur));
          t = times(s || cur.start, en, false);
        }
      }
      var cal = o.calendar !== undefined ? ekFindCalendar(store, 'event', o.calendar, 'Calendar') : null;
      if (cal) ensureWritable(cal);
      if (o['dry-run']) {
        var changes = {};
        if (o.title !== undefined) changes.title = String(o.title);
        if (t) { var p = preview(t); changes.start = p.start; changes.end = p.end; }
        if (cal) { changes.calendar = u(cal.title); changes.destination = ekDest(cal); }
        if (o.location !== undefined) changes.location = String(o.location);
        if (o.notes !== undefined) changes.notes = String(o.notes);
        return { data: { dryRun: true, action: 'update', item: cur, changes: changes } };
      }
      if (o.title !== undefined) e.setTitle(String(o.title));
      if (t) { e.setStartDate(nsDate(t.start)); e.setEndDate(nsDate(t.end)); }
      if (cal) e.setCalendar(cal);
      if (o.location !== undefined) e.setLocation(String(o.location));
      if (o.notes !== undefined) e.setNotes(String(o.notes));
      save(store, e);
      return { data: eventObj(e) };
    }
  },

  'delete': {
    summary: 'Delete a non-recurring event; refused without --confirm',
    opts: ['id', 'confirm'],
    required: ['id'],
    write: true,
    fn: function (o) {
      var store = ekStore('event');
      var e = getEvent(store, o.id);
      var item = eventObj(e);
      refuseRecurring(e, 'delete');
      if (o['dry-run']) return { data: { dryRun: true, action: 'delete', item: item } };
      if (!o.confirm) {
        fail('CONFIRM_REQUIRED', 'Deleting "' + item.title + '" needs --confirm',
          'Show the user this event, get a yes, then rerun with --confirm.', item);
      }
      ensureWritable(e.calendar);
      var err = Ref();
      ekCheck(store.removeEventSpanCommitError(e, 0, true, err), err, 'Deleting event');
      return { data: { deleted: true, item: item } };
    }
  }
};
