// eventkit.js — EventKit through the JXA Objective-C bridge, shared by
// reminders.js and calendar.js.
//
// Why not Reminders.app / Calendar.app scripting: measured on a real account,
// filtering one 923-item Reminders list took ~14 s and several lists exceeded
// 30 s, while EventKit returns every incomplete reminder in well under a
// second. EventKit also expands recurring events into single occurrences.
// It ships with macOS, so there is still nothing to install.

ObjC.import('EventKit');

var EK_STATUS = { NOT_DETERMINED: 0, RESTRICTED: 1, DENIED: 2, FULL: 3, WRITE_ONLY: 4 };
var NS_UNDEFINED = 1e15; // NSDateComponentUndefined (NSIntegerMax) bridges as a huge number
var UNIT_YMD = 4 | 8 | 16;                 // year | month | day
var UNIT_YMDHMS = 4 | 8 | 16 | 32 | 64 | 128;

function u(x) {
  if (x === undefined || x === null) return null;
  if (typeof x === 'object' && typeof x.isNil === 'function' && x.isNil()) return null;
  return ObjC.unwrap(x);
}

function nsDate(d) { return $.NSDate.dateWithTimeIntervalSince1970(d.getTime() / 1000); }

function jsDate(nd) {
  if (!nd || (typeof nd.isNil === 'function' && nd.isNil())) return null;
  return new Date(Number(nd.timeIntervalSince1970) * 1000);
}

function nsArrayToJs(arr) {
  var out = [];
  if (!arr || (typeof arr.isNil === 'function' && arr.isNil())) return out;
  var n = Number(arr.count);
  for (var i = 0; i < n; i++) out.push(arr.objectAtIndex(i));
  return out;
}

function spinUntil(cond, secs) {
  var end = Date.now() + secs * 1000;
  while (!cond() && Date.now() < end) {
    $.NSRunLoop.currentRunLoop.runUntilDate($.NSDate.dateWithTimeIntervalSinceNow(0.05));
  }
  return cond();
}

function ekEntityType(kind) { return kind === 'reminder' ? $.EKEntityTypeReminder : $.EKEntityTypeEvent; }

function ekStatus(kind) { return Number($.EKEventStore.authorizationStatusForEntityType(ekEntityType(kind))); }

// Asks for full access if macOS has not asked yet. Shows a dialog in a GUI
// session; in a headless one nothing appears and the status stays undecided.
function ekRequest(store, kind, secs) {
  var done = false;
  var cb = function () { done = true; };
  var full = kind === 'reminder' ? 'requestFullAccessToRemindersWithCompletion:' : 'requestFullAccessToEventsWithCompletion:';
  if (store.respondsToSelector(full)) {
    if (kind === 'reminder') store.requestFullAccessToRemindersWithCompletion(cb);
    else store.requestFullAccessToEventsWithCompletion(cb);
  } else {
    store.requestAccessToEntityTypeCompletion(ekEntityType(kind), cb);
  }
  spinUntil(function () { return done || ekStatus(kind) !== EK_STATUS.NOT_DETERMINED; }, secs);
  return ekStatus(kind);
}

function ekStore(kind) {
  var store = $.EKEventStore.alloc.init;
  var st = ekStatus(kind);
  if (st === EK_STATUS.NOT_DETERMINED) st = ekRequest(store, kind, 25);
  if (st !== EK_STATUS.FULL) {
    fail('PERMISSION_DENIED', (kind === 'reminder' ? 'Reminders' : 'Calendar') + ' full access not granted (status ' + st + ')', '');
  }
  return store;
}

function ekCheck(ok, errRef, what) {
  if (ok) return;
  var msg = 'unknown error';
  try { if (errRef[0]) msg = u(errRef[0].localizedDescription) || msg; } catch (e) { /* keep default */ }
  fail('INTERNAL', what + ' failed: ' + msg, '');
}

function ekCalendarInfo(c) {
  return { id: u(c.calendarIdentifier), name: u(c.title), writable: !!c.allowsContentModifications };
}

// Where a write lands: name, id and account, for previews.
function ekDest(c) {
  return { name: u(c.title), id: u(c.calendarIdentifier), account: orNull(u(c.source.title)) };
}

// A detached occurrence (one changed instance of a series) has no rules of
// its own but still belongs to a series, so it counts as recurring too.
function ekIsRecurring(e) { return !!u(e.hasRecurrenceRules) || !!u(e.isDetached); }

function ekCalendars(store, kind) {
  return nsArrayToJs(store.calendarsForEntityType(ekEntityType(kind)));
}

// Every calendar/list matching an identifier, or else a name (case-insensitive).
// Reads use all matches; writes go through ekFindCalendar, which needs one.
function ekMatchCalendars(store, kind, nameOrId, label) {
  var cals = ekCalendars(store, kind);
  var hit = cals.filter(function (c) { return u(c.calendarIdentifier) === nameOrId; });
  if (!hit.length) hit = cals.filter(function (c) { return lc(u(c.title)) === lc(nameOrId); });
  if (!hit.length) {
    fail('NOT_FOUND', label + ' not found: ' + nameOrId,
      'Run `' + (kind === 'reminder' ? 'reminders.sh lists' : 'calendar.sh calendars') + '` to see the names.');
  }
  return hit;
}

// Exactly one calendar/list, for writes. A name shared by several (e.g. in
// two accounts) is refused so content never lands in the wrong account.
function ekFindCalendar(store, kind, nameOrId, label) {
  var hit = ekMatchCalendars(store, kind, nameOrId, label);
  if (hit.length > 1) {
    ambiguous(label, nameOrId, hit.map(function (c) {
      return { id: u(c.calendarIdentifier), name: u(c.title), account: orNull(u(c.source.title)) };
    }));
  }
  return hit[0];
}

function nsArray(items) {
  var a = $.NSMutableArray.array;
  items.forEach(function (x) { a.addObject(x); });
  return a;
}

// Date ↔ NSDateComponents, for reminder due dates. A due date without a
// time of day (all-day) is written and read back as YYYY-MM-DD.
function componentsFor(parsed) {
  var cal = $.NSCalendar.currentCalendar;
  var comps = cal.componentsFromDate(parsed.dateOnly ? UNIT_YMD : UNIT_YMDHMS, nsDate(parsed.date));
  comps.setTimeZone(parsed.dateOnly ? $() : $.NSTimeZone.localTimeZone);
  return comps;
}

function componentsToOutput(comps) {
  if (!comps || (typeof comps.isNil === 'function' && comps.isNil())) return null;
  var y = Number(comps.year), m = Number(comps.month), d = Number(comps.day);
  if (!(y < NS_UNDEFINED) || !(m < NS_UNDEFINED) || !(d < NS_UNDEFINED)) return null;
  var h = Number(comps.hour);
  if (!(h < NS_UNDEFINED)) return y + '-' + pad(m) + '-' + pad(d);
  var date = jsDate($.NSCalendar.currentCalendar.dateFromComponents(comps));
  return fmtDate(date);
}

// The instant used for filtering and sorting. Timed values resolve through
// NSCalendar exactly like componentsToOutput (component time zone, seconds),
// so a filter always agrees with the time shown. Date-only = local midnight.
function componentsToDate(comps) {
  if (!comps || (typeof comps.isNil === 'function' && comps.isNil())) return null;
  var y = Number(comps.year), m = Number(comps.month), d = Number(comps.day);
  if (!(y < NS_UNDEFINED) || !(m < NS_UNDEFINED) || !(d < NS_UNDEFINED)) return null;
  if (!(Number(comps.hour) < NS_UNDEFINED)) return new Date(y, m - 1, d);
  return jsDate($.NSCalendar.currentCalendar.dateFromComponents(comps));
}
