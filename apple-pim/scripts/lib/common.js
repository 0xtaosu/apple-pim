// common.js — shared JXA helpers. Concatenated in front of <app>.js by
// common.sh, so everything here is global to the app script.
//
// An app script defines:
//   var APP_NAME = 'Notes';
//   var COMMANDS = { sub: { opts: [...], required: [...], write: bool, fn: function (o) {...} } };
// and each fn returns { data: ..., meta: {...} } (meta optional).

ObjC.import('Foundation');

var BOOL_FLAGS = { 'incomplete': 1, 'include-completed': 1, 'dry-run': 1, 'confirm': 1, 'all-day': 1 };
var COMMON_OPTS = ['limit', 'dry-run'];
var DEFAULT_LIMIT = 50;
var MAX_LIMIT = 1000;
var PERMISSION_ERRNOS = [-1743, -1744, -10004];

function PimError(code, message, hint, extra) {
  this.code = code;
  this.message = message;
  this.hint = hint || '';
  this.extra = extra;
}

function fail(code, message, hint, extra) {
  throw new PimError(code, message, hint, extra);
}

// A name that matches several containers; candidates go in error.candidates.
function ambiguous(label, name, candidates) {
  var e = new PimError('INVALID_ARGS', label + ' name "' + name + '" matches ' + candidates.length + ' items',
    'Pass the id of the one you mean (see error.candidates, with account), or ask the user which.');
  e.candidates = candidates;
  throw e;
}

function env(name) {
  var v = $.NSProcessInfo.processInfo.environment.objectForKey(name);
  return v ? ObjC.unwrap(v) : '';
}

// ---------- arguments ----------

function parseArgs(argv) {
  var sub = argv.length ? argv[0] : 'help';
  var opts = {};
  for (var i = 1; i < argv.length; i++) {
    var a = argv[i];
    if (a.indexOf('--') !== 0) fail('INVALID_ARGS', 'Unexpected argument: ' + a, 'Options look like --name value.');
    var key = a.slice(2), val;
    var eq = key.indexOf('=');
    if (eq >= 0) {
      val = key.slice(eq + 1);
      key = key.slice(0, eq);
    } else if (BOOL_FLAGS[key]) {
      val = true;
    } else {
      if (i + 1 >= argv.length) fail('INVALID_ARGS', 'Missing value for --' + key, '');
      val = argv[++i];
      // `--body --dry-run` must not swallow the flag as the body text.
      if (val.indexOf('--') === 0) {
        fail('INVALID_ARGS', 'Missing value for --' + key + ' (got option ' + val + ')',
          'To pass a value that starts with "--", write --' + key + '=' + val + '.');
      }
    }
    if (BOOL_FLAGS[key] && typeof val === 'string') {
      if (/^(1|true|yes)$/i.test(val)) val = true;
      else if (/^(0|false|no)$/i.test(val)) val = false;
      else fail('INVALID_ARGS', '--' + key + ' takes no value (or true/false), got: "' + val + '"', 'Write it as a bare --' + key + '.');
    }
    if (Object.prototype.hasOwnProperty.call(opts, key)) fail('INVALID_ARGS', '--' + key + ' was given more than once', '');
    opts[key] = val;
  }
  return { sub: sub, opts: opts };
}

function checkOpts(sub, spec, opts) {
  var allowed = {};
  var common = spec.write ? COMMON_OPTS : ['limit'];
  spec.opts.concat(common).forEach(function (k) { allowed[k] = 1; });
  Object.keys(opts).forEach(function (k) {
    if (!allowed[k]) fail('INVALID_ARGS', 'Unknown option --' + k + ' for ' + sub,
      'Allowed: ' + spec.opts.concat(common).map(function (x) { return '--' + x; }).join(' '));
  });
  (spec.required || []).forEach(function (k) {
    if (opts[k] === undefined || opts[k] === '') fail('INVALID_ARGS', '--' + k + ' is required for ' + sub, '');
  });
  if (opts['dry-run'] && !spec.write) fail('INVALID_ARGS', '--dry-run only applies to write commands', '');
}

function limitOf(o) {
  if (o.limit === undefined) return DEFAULT_LIMIT;
  var n = Number(o.limit);
  if (!/^\d+$/.test(String(o.limit)) || n < 1 || n > MAX_LIMIT) fail('INVALID_ARGS', '--limit must be an integer 1–' + MAX_LIMIT, '');
  return n;
}

// ---------- dates ----------

// Accepts YYYY-MM-DD, YYYY-MM-DDTHH:MM[:SS] (system time zone) or either
// with Z / ±HH:MM. Returns { date: Date, dateOnly: bool }.
function parseDate(s, name) {
  var str = String(s).trim(), m;
  if ((m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(str))) {
    return checkDate({ date: new Date(+m[1], +m[2] - 1, +m[3]), dateOnly: true }, str, name, m);
  }
  if ((m = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2}))?$/.exec(str))) {
    checkTime(m, str, name);
    var local = checkDate({ date: new Date(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +(m[6] || 0)), dateOnly: false }, str, name, m);
    // A wall-clock time skipped by a DST change comes back shifted.
    if (local.date.getHours() !== +m[4] || local.date.getMinutes() !== +m[5]) {
      fail('INVALID_ARGS', '--' + name + ' does not exist in the local time zone (daylight saving change): ' + str,
        'Pick a time outside the skipped hour, or give an explicit offset.');
    }
    return local;
  }
  if ((m = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2}))?(Z|[+-]\d{2}:?\d{2})$/.exec(str))) {
    checkTime(m, str, name);
    checkDate({ date: new Date(+m[1], +m[2] - 1, +m[3]), dateOnly: true }, str, name, m);
    var tz = m[7] === 'Z' ? 'Z' : m[7].replace(/^([+-]\d{2}):?(\d{2})$/, '$1:$2');
    var d = new Date(m[1] + '-' + m[2] + '-' + m[3] + 'T' + m[4] + ':' + m[5] + ':' + (m[6] || '00') + tz);
    if (!isNaN(d.getTime())) return { date: d, dateOnly: false };
  }
  fail('INVALID_ARGS', '--' + name + ' must be ISO 8601 (2026-12-01T15:00 or 2026-12-01), got: ' + str,
    'Convert natural-language dates to ISO before calling.');
}

function checkTime(m, str, name) {
  if (+m[4] > 23 || +m[5] > 59 || +(m[6] || 0) > 59) fail('INVALID_ARGS', '--' + name + ' is not a real time: ' + str, '');
}

function checkDate(r, str, name, m) {
  var d = r.date;
  if (isNaN(d.getTime()) || d.getFullYear() !== +m[1] || d.getMonth() !== +m[2] - 1 || d.getDate() !== +m[3]) {
    fail('INVALID_ARGS', '--' + name + ' is not a real date: ' + str, '');
  }
  return r;
}

function pad(n) { return (n < 10 ? '0' : '') + n; }

function fmtDate(d) {
  if (!d || !(d instanceof Date) || isNaN(d.getTime())) return null;
  var off = -d.getTimezoneOffset();
  var sign = off >= 0 ? '+' : '-';
  off = Math.abs(off);
  return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()) +
    'T' + pad(d.getHours()) + ':' + pad(d.getMinutes()) + ':' + pad(d.getSeconds()) +
    sign + pad(Math.floor(off / 60)) + ':' + pad(off % 60);
}

function fmtDay(d) {
  if (!d || !(d instanceof Date) || isNaN(d.getTime())) return null;
  return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate());
}

function startOfDay(d) { return new Date(d.getFullYear(), d.getMonth(), d.getDate()); }
function addDays(d, n) { return new Date(d.getFullYear(), d.getMonth(), d.getDate() + n, d.getHours(), d.getMinutes(), d.getSeconds()); }

// ---------- misc ----------

function str(v) { return v === null || v === undefined ? '' : String(v); }
function orNull(v) { return v === null || v === undefined || v === '' ? null : v; }

function lc(s) { return str(s).toLowerCase(); }

function readTextFile(path) {
  var err = $();
  var s = $.NSString.stringWithContentsOfFileEncodingError($(path).stringByExpandingTildeInPath, $.NSUTF8StringEncoding, err);
  if (!s || s.isNil()) fail('NOT_FOUND', 'Cannot read file: ' + path, 'Pass an existing UTF-8 text file.');
  return ObjC.unwrap(s);
}

// Bulk-fetch properties from an element specifier: one Apple event per
// property instead of one per object × property. Errors propagate, except
// for properties listed in `optional`, which become null.
function bulk(coll, props, optional) {
  var out = {};
  props.forEach(function (p) {
    try { out[p] = coll[p](); } catch (e) {
      if (isPermissionError(e) || !optional || optional.indexOf(p) < 0) throw e;
      out[p] = null;
    }
  });
  return out;
}

function at(arr, i) { return arr ? arr[i] : null; }

function listResult(items, limit) {
  return { data: items.slice(0, limit), meta: { count: Math.min(items.length, limit), truncated: items.length > limit } };
}

function isPermissionError(e) {
  if (!e) return false;
  if (PERMISSION_ERRNOS.indexOf(e.errorNumber) >= 0) return true;
  return /not authori[sz]ed|not allowed to send/i.test(String(e.message || e));
}

function errorJson(e) {
  var err;
  if (e instanceof PimError) {
    err = { code: e.code, message: e.message, hint: e.hint };
    if (e.extra) err.item = e.extra;
    if (e.candidates) err.candidates = e.candidates;
  } else if (isPermissionError(e)) {
    err = { code: 'PERMISSION_DENIED', message: String(e.message || e), hint: '' };
  } else {
    var msg = String((e && e.message) || e);
    if (e && e.errorNumber !== undefined) msg += ' (' + e.errorNumber + ')';
    err = { code: 'INTERNAL', message: msg, hint: '' };
  }
  return JSON.stringify({ ok: false, error: err });
}

function helpData() {
  return {
    app: APP_NAME,
    commands: Object.keys(COMMANDS).map(function (k) {
      var c = COMMANDS[k];
      return {
        name: k,
        options: c.opts.map(function (x) { return '--' + x; }),
        required: (c.required || []).map(function (x) { return '--' + x; }),
        write: !!c.write,
        summary: c.summary || ''
      };
    })
  };
}

function run(argv) {
  try {
    var a = parseArgs(argv);
    if (a.sub === 'help' || a.sub === '--help' || a.sub === '-h') {
      return JSON.stringify({ ok: true, data: helpData(), meta: { count: 1, truncated: false } });
    }
    var spec = COMMANDS[a.sub];
    if (!spec) fail('INVALID_ARGS', 'Unknown subcommand: ' + a.sub, 'Subcommands: ' + Object.keys(COMMANDS).join(', '));
    checkOpts(a.sub, spec, a.opts);
    limitOf(a.opts); // validate --limit for every command, before any app access
    var r = spec.fn(a.opts) || {};
    var data = r.data === undefined ? null : r.data;
    // Every success has meta.count/truncated: lists set them, single items are 1 (or 0 for null).
    var meta = r.meta || { count: data === null ? 0 : Array.isArray(data) ? data.length : 1, truncated: false };
    return JSON.stringify({ ok: true, data: data, meta: meta });
  } catch (e) {
    return errorJson(e);
  }
}
