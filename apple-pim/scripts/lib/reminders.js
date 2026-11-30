// reminders.js — macOS Reminders through EventKit (see eventkit.js for why).

var APP_NAME = 'Reminders';

var PRIORITY_IN = { none: 0, high: 1, medium: 5, low: 9 };
function priorityOut(p) {
  p = Number(p) || 0;
  if (p === 0) return 'none';
  if (p <= 4) return 'high';
  if (p === 5) return 'medium';
  return 'low';
}
function priorityIn(v) {
  var k = lc(v);
  if (!(k in PRIORITY_IN)) fail('INVALID_ARGS', '--priority must be none, low, medium or high', '');
  return PRIORITY_IN[k];
}

function fetchReminders(store, pred) {
  var res = null;
  store.fetchRemindersMatchingPredicateCompletion(pred, function (r) { res = r || $.NSArray.array; });
  if (!spinUntil(function () { return res !== null; }, 25)) fail('TIMEOUT', 'Reminders fetch did not finish', '');
  return nsArrayToJs(res);
}

function reminderObj(r) {
  return {
    id: u(r.calendarItemIdentifier),
    title: str(u(r.title)),
    list: u(r.calendar.title),
    due: componentsToOutput(r.dueDateComponents),
    completed: !!u(r.completed),
    completedAt: fmtDate(jsDate(r.completionDate)),
    priority: priorityOut(u(r.priority)),
    notes: orNull(u(r.notes))
  };
}

function targetCalendars(store, listName) {
  return listName ? ekMatchCalendars(store, 'reminder', listName, 'Reminders list') : ekCalendars(store, 'reminder');
}

function getReminder(store, id) {
  var item = store.calendarItemWithIdentifier(String(id));
  if (!item || item.isNil() || !item.isKindOfClass($.EKReminder)) {
    fail('NOT_FOUND', 'Reminder not found: ' + id, 'Use the id from `reminders.sh list` or `search`.');
  }
  return item;
}

function ensureWritable(cal) {
  if (!cal.allowsContentModifications) fail('READ_ONLY', 'Reminders list is read-only: ' + u(cal.title), '');
}

function save(store, r) {
  var err = Ref();
  ekCheck(store.saveReminderCommitError(r, true, err), err, 'Saving reminder');
}

// The instant of a timed due date, or null for none / all-day.
function dueInstant(r) {
  var comps = r.dueDateComponents;
  if (!comps || (typeof comps.isNil === 'function' && comps.isNil())) return null;
  if (!(Number(comps.hour) < NS_UNDEFINED)) return null;
  var d = jsDate($.NSCalendar.currentCalendar.dateFromComponents(comps));
  return d ? d.getTime() : null;
}

// The alert this skill (and the Reminders app's "remind me at") manages is
// an absolute alarm at the due time. Every other alarm (location, relative,
// or an extra alert at another time) is the user's and is left alone.
function dueAlarms(r) {
  var t = dueInstant(r);
  var all = nsArrayToJs(r.alarms);
  var managed = all.filter(function (a) {
    var ad = jsDate(a.absoluteDate);
    return t !== null && ad && Math.abs(ad.getTime() - t) < 1000;
  });
  return { managed: managed, kept: all.length - managed.length };
}

function setDue(r, parsed) {
  dueAlarms(r).managed.forEach(function (a) { r.removeAlarm(a); });
  if (!parsed) { r.setDueDateComponents($()); return; }
  r.setDueDateComponents(componentsFor(parsed));
  // A timed due date also gets an alert, which is what the Reminders app does
  // for "remind me at"; an all-day one does not.
  if (!parsed.dateOnly) r.addAlarm($.EKAlarm.alarmWithAbsoluteDate(nsDate(parsed.date)));
}

function parseDue(v) { return lc(v) === 'none' ? null : parseDate(v, 'due'); }

function byDue(a, b) {
  var da = a._due, db = b._due;
  if (da && db && da - db !== 0) return da - db;
  if (da && !db) return -1;
  if (!da && db) return 1;
  return a.title < b.title ? -1 : a.title > b.title ? 1 : 0;
}

function collect(store, o, includeCompleted) {
  var cals = nsArray(targetCalendars(store, o.list));
  var pred = includeCompleted
    ? store.predicateForRemindersInCalendars(cals)
    : store.predicateForIncompleteRemindersWithDueDateStartingEndingCalendars($(), $(), cals);
  return fetchReminders(store, pred).map(function (r) {
    var obj = reminderObj(r);
    obj._due = componentsToDate(r.dueDateComponents);
    return obj;
  });
}

function strip(items) { items.forEach(function (x) { delete x._due; }); return items; }

var COMMANDS = {
  lists: {
    summary: 'All Reminders lists with incomplete counts',
    opts: [],
    fn: function (o) {
      var store = ekStore('reminder');
      var cals = ekCalendars(store, 'reminder');
      var counts = {};
      fetchReminders(store, store.predicateForIncompleteRemindersWithDueDateStartingEndingCalendars($(), $(), nsArray(cals)))
        .forEach(function (r) { var k = u(r.calendar.calendarIdentifier); counts[k] = (counts[k] || 0) + 1; });
      var data = cals.map(function (c) {
        var info = ekCalendarInfo(c);
        info.incomplete = counts[info.id] || 0;
        info.account = orNull(u(c.source.title));
        return info;
      });
      return listResult(data, limitOf(o));
    }
  },

  list: {
    summary: 'Reminders, incomplete only by default, sorted by due date',
    opts: ['list', 'incomplete', 'include-completed', 'due-before', 'due-after'],
    fn: function (o) {
      if (o.incomplete && o['include-completed']) fail('INVALID_ARGS', '--incomplete and --include-completed conflict', '');
      var limit = limitOf(o);
      var before = o['due-before'] ? parseDate(o['due-before'], 'due-before').date : null;
      var after = o['due-after'] ? parseDate(o['due-after'], 'due-after').date : null;
      var store = ekStore('reminder');
      var items = collect(store, o, !!o['include-completed']).filter(function (x) {
        if (before && (!x._due || x._due >= before)) return false;
        if (after && (!x._due || x._due < after)) return false;
        return true;
      });
      items.sort(byDue);
      return listResult(strip(items), limit);
    }
  },

  search: {
    summary: 'Search titles and notes (incomplete only unless --include-completed)',
    opts: ['query', 'include-completed', 'list'],
    required: ['query'],
    fn: function (o) {
      var limit = limitOf(o);
      var q = lc(o.query);
      var store = ekStore('reminder');
      var items = collect(store, o, !!o['include-completed']).filter(function (x) {
        return lc(x.title).indexOf(q) >= 0 || lc(x.notes).indexOf(q) >= 0;
      });
      items.sort(byDue);
      return listResult(strip(items), limit);
    }
  },

  add: {
    summary: 'Add a reminder; returns it with its new id',
    opts: ['title', 'list', 'due', 'notes', 'priority'],
    required: ['title'],
    write: true,
    fn: function (o) {
      var store = ekStore('reminder');
      var cal = o.list ? ekFindCalendar(store, 'reminder', o.list, 'Reminders list') : store.defaultCalendarForNewReminders;
      if (!cal || cal.isNil()) fail('NOT_FOUND', 'No default Reminders list', 'Pass --list.');
      ensureWritable(cal);
      var due = o.due !== undefined ? parseDue(o.due) : null;
      var pr = o.priority !== undefined ? priorityIn(o.priority) : 0;
      if (o['dry-run']) {
        return {
          data: {
            dryRun: true, action: 'add',
            item: { title: String(o.title), list: u(cal.title), destination: ekDest(cal), due: due ? (due.dateOnly ? fmtDay(due.date) : fmtDate(due.date)) : null, notes: orNull(o.notes), priority: priorityOut(pr) }
          }
        };
      }
      var r = $.EKReminder.reminderWithEventStore(store);
      r.setTitle(String(o.title));
      r.setCalendar(cal);
      if (o.notes !== undefined) r.setNotes(String(o.notes));
      r.setPriority(pr);
      if (due) setDue(r, due);
      save(store, r);
      return { data: reminderObj(r) };
    }
  },

  complete: {
    summary: 'Mark a reminder completed',
    opts: ['id'],
    required: ['id'],
    write: true,
    fn: function (o) {
      var store = ekStore('reminder');
      var r = getReminder(store, o.id);
      ensureWritable(r.calendar);
      if (o['dry-run']) return { data: { dryRun: true, action: 'complete', item: reminderObj(r) } };
      if (!u(r.completed)) {
        r.setCompleted(true);
        save(store, r);
      }
      return { data: reminderObj(r) };
    }
  },

  update: {
    summary: 'Change title, due (or "none"), notes, priority or list',
    opts: ['id', 'title', 'due', 'notes', 'priority', 'list'],
    required: ['id'],
    write: true,
    fn: function (o) {
      if (['title', 'due', 'notes', 'priority', 'list'].every(function (k) { return o[k] === undefined; })) {
        fail('INVALID_ARGS', 'update needs at least one of --title --due --notes --priority --list', '');
      }
      var store = ekStore('reminder');
      var r = getReminder(store, o.id);
      ensureWritable(r.calendar);
      var due = o.due !== undefined ? parseDue(o.due) : undefined;
      var pr = o.priority !== undefined ? priorityIn(o.priority) : undefined;
      var cal = o.list !== undefined ? ekFindCalendar(store, 'reminder', o.list, 'Reminders list') : null;
      if (cal) ensureWritable(cal);
      if (o['dry-run']) {
        var changes = {};
        if (o.title !== undefined) changes.title = String(o.title);
        if (due !== undefined) {
          changes.due = due ? (due.dateOnly ? fmtDay(due.date) : fmtDate(due.date)) : null;
          // Other alerts stay as they are; say so, since they no longer follow the due date.
          changes.otherAlertsKept = dueAlarms(r).kept;
        }
        if (o.notes !== undefined) changes.notes = String(o.notes);
        if (pr !== undefined) changes.priority = priorityOut(pr);
        if (cal) { changes.list = u(cal.title); changes.destination = ekDest(cal); }
        return { data: { dryRun: true, action: 'update', item: reminderObj(r), changes: changes } };
      }
      if (o.title !== undefined) r.setTitle(String(o.title));
      if (o.notes !== undefined) r.setNotes(String(o.notes));
      if (pr !== undefined) r.setPriority(pr);
      if (due !== undefined) setDue(r, due);
      if (cal) r.setCalendar(cal);
      save(store, r);
      return { data: reminderObj(r) };
    }
  },

  'delete': {
    summary: 'Delete a reminder; refused without --confirm',
    opts: ['id', 'confirm'],
    required: ['id'],
    write: true,
    fn: function (o) {
      var store = ekStore('reminder');
      var r = getReminder(store, o.id);
      var item = reminderObj(r);
      if (o['dry-run']) return { data: { dryRun: true, action: 'delete', item: item } };
      if (!o.confirm) {
        fail('CONFIRM_REQUIRED', 'Deleting "' + item.title + '" needs --confirm',
          'Show the user this reminder, get a yes, then rerun with --confirm.', item);
      }
      ensureWritable(r.calendar);
      var err = Ref();
      ekCheck(store.removeReminderCommitError(r, true, err), err, 'Deleting reminder');
      return { data: { deleted: true, item: item } };
    }
  }
};
