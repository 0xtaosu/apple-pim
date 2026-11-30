// notes.js — macOS Notes through Notes.app scripting (JXA). Notes has no
// public framework, so app scripting is the only built-in route. Properties
// are fetched in bulk per folder (one Apple event per property).
//
// No delete and no overwrite: create adds a new note, append only adds to the end.

var APP_NAME = 'Notes';
var SNIPPET_LEN = 200;
var DELETED_FOLDERS = { 'recently deleted': 1, '最近刪除': 1, '最近删除': 1, '最近刪除的備忘錄': 1, '最近删除的备忘录': 1 };

var Notes = Application('Notes');

function isDeletedFolder(name) { return !!DELETED_FOLDERS[lc(name)]; }

// [{ ref, id, name, account }] for every folder except Recently Deleted.
function allFolders() {
  var out = [];
  var accounts = Notes.accounts;
  var anames = accounts.name();
  for (var i = 0; i < anames.length; i++) {
    var fs = accounts[i].folders;
    var b = bulk(fs, ['id', 'name']);
    (b.id || []).forEach(function (id, j) {
      if (!isDeletedFolder(b.name[j])) out.push({ ref: fs[j], id: id, name: b.name[j], account: anames[i] });
    });
  }
  return out;
}

function findFolders(nameOrId) {
  var fs = allFolders();
  if (!nameOrId) return fs;
  var hit = fs.filter(function (f) { return f.id === nameOrId; });
  if (!hit.length) hit = fs.filter(function (f) { return lc(f.name) === lc(nameOrId); });
  if (!hit.length) fail('NOT_FOUND', 'Notes folder not found: ' + nameOrId, 'Run `notes.sh folders` to see the names.');
  return hit;
}

// Exactly one folder, for writes; a name shared across accounts is refused.
function findFolder(nameOrId) {
  var hit = findFolders(nameOrId);
  if (hit.length > 1) {
    ambiguous('Notes folder', nameOrId, hit.map(function (f) { return { id: f.id, name: f.name, account: f.account }; }));
  }
  return hit[0];
}

function clean(text) { return str(text).replace(/ /g, ' '); }

function snippetOf(title, plain) {
  var t = clean(plain);
  // plaintext starts with the title line; skip it so the snippet adds something.
  var nl = t.indexOf('\n');
  if (nl >= 0 && t.slice(0, nl).trim() === str(title).trim()) t = t.slice(nl + 1);
  t = t.replace(/\s+/g, ' ').trim();
  if (t.length <= SNIPPET_LEN) return t;
  var cut = SNIPPET_LEN;
  var c = t.charCodeAt(cut - 1);
  if (c >= 0xD800 && c <= 0xDBFF) cut--; // don't split an emoji's surrogate pair
  return t.slice(0, cut);
}

// Bulk-read the notes of one element specifier into output objects.
// id and name are required (an error propagates); the rest may come back null.
function readNotes(spec, folder) {
  var b = bulk(spec, ['id', 'name', 'creationDate', 'modificationDate', 'plaintext'], ['creationDate', 'modificationDate', 'plaintext']);
  return b.id.map(function (id, i) {
    var mod = at(b.modificationDate, i);
    return {
      _mod: mod instanceof Date ? mod.getTime() : null,
      id: id,
      title: str(at(b.name, i)),
      folder: folder.name,
      account: folder.account,
      created: fmtDate(at(b.creationDate, i)),
      modified: fmtDate(at(b.modificationDate, i)),
      snippet: snippetOf(at(b.name, i), at(b.plaintext, i))
    };
  });
}

// Sort by the instant, not the formatted string: offsets differ across DST.
function byModifiedDesc(a, b) {
  var ma = a._mod === null ? -Infinity : a._mod, mb = b._mod === null ? -Infinity : b._mod;
  return mb - ma;
}

function stripMod(items) { items.forEach(function (x) { delete x._mod; }); return items; }

function getNote(id) {
  var n = Notes.notes.byId(String(id));
  try { n.id(); } catch (e) {
    if (isPermissionError(e)) throw e;
    // -1728 no such object, -1719 invalid index, -1700 bad id form; other errors (timeouts, Notes busy) propagate.
    if ([-1728, -1719, -1700].indexOf(e.errorNumber) < 0 && !/can.t get|invalid index/i.test(String(e.message || e))) throw e;
    fail('NOT_FOUND', 'Note not found: ' + id, 'Use the id from `notes.sh list` or `search`.');
  }
  return n;
}

function noteMeta(n) {
  var folder = n.container(), fname = null, account = null;
  try { fname = folder.name(); } catch (e) { /* no folder */ }
  try { account = folder.container().name(); } catch (e2) { /* nested or unknown */ }
  return {
    id: n.id(),
    title: str(n.name()),
    folder: fname,
    account: account,
    created: fmtDate(n.creationDate()),
    modified: fmtDate(n.modificationDate())
  };
}

// ---------- Markdown ↔ HTML (small subset: headings, lists, bold, italic, code, links) ----------

function esc(s) { return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'); }

function inline(s) {
  // Code spans are cut out first so emphasis/link rules can't touch them.
  var code = [];
  s = esc(str(s).replace(/\u0000/g, '')).replace(/`([^`]+)`/g, function (_, c) { code.push(c); return '\u0000' + (code.length - 1) + '\u0000'; });
  s = s.replace(/\[([^\]]+)\]\((https?:\/\/[^)\s]+|mailto:[^)\s]+)\)/g, '<a href="$2">$1</a>');
  s = s.replace(/\*\*([^*]+)\*\*/g, '<b>$1</b>').replace(/__([^_]+)__/g, '<b>$1</b>');
  s = s.replace(/(^|[^*])\*([^*\s][^*]*)\*/g, '$1<i>$2</i>').replace(/(^|[^\w_])_([^_\s][^_]*)_(?![\w])/g, '$1<i>$2</i>');
  return s.replace(/\u0000(\d+)\u0000/g, function (_, i) { return '<tt>' + code[+i] + '</tt>'; });
}

function mdToHtml(md) {
  var lines = str(md).replace(/\r\n?/g, '\n').split('\n');
  var html = [], list = null, m;
  function closeList() { if (list) { html.push('</' + list + '>'); list = null; } }
  lines.forEach(function (line) {
    if ((m = /^(#{1,6})\s+(.*)$/.exec(line))) {
      closeList();
      var lvl = Math.min(m[1].length, 3);
      html.push('<div><h' + lvl + '>' + inline(m[2]) + '</h' + lvl + '></div>');
    } else if ((m = /^\s*[-*+]\s+(?:\[( |x|X)\]\s+)?(.*)$/.exec(line))) {
      if (list !== 'ul') { closeList(); html.push('<ul>'); list = 'ul'; }
      var box = m[1] === undefined ? '' : (m[1] === ' ' ? '☐ ' : '☑ ');
      html.push('<li>' + box + inline(m[2]) + '</li>');
    } else if ((m = /^\s*\d+[.)]\s+(.*)$/.exec(line))) {
      if (list !== 'ol') { closeList(); html.push('<ol>'); list = 'ol'; }
      html.push('<li>' + inline(m[1]) + '</li>');
    } else if (/^\s*$/.test(line)) {
      closeList();
      html.push('<div><br></div>');
    } else {
      closeList();
      html.push('<div>' + inline(line) + '</div>');
    }
  });
  closeList();
  return html.join('');
}

// Notes stores entities without the trailing semicolon (&quot, &amp, &lt).
function unesc(s) {
  var named = { nbsp: ' ', lt: '<', gt: '>', quot: '"', apos: "'", amp: '&' };
  return s.replace(/&(nbsp|lt|gt|quot|apos|amp);?|&#(\d+);?|&#x([0-9a-f]+);?/gi, function (m, name, dec, hex) {
    if (name) return named[name.toLowerCase()];
    return String.fromCodePoint(dec ? +dec : parseInt(hex, 16));
  });
}

// Notes rewrites stored HTML: headings become bold font-size spans
// (24px title, 18px heading, 16px subheading), code becomes a Courier font,
// links get <u>, and list items end in <br>.
function htmlToMd(html) {
  var s = str(html).replace(/\r?\n/g, '');
  s = s.replace(/<h([1-6])[^>]*>([\s\S]*?)<\/h\1>/gi, function (_, l, t) { return '\n' + '######'.slice(0, +l) + ' ' + t + '\n'; });
  // A heading line may be split into several bold runs (Notes splits at emoji/CJK).
  var HEADING_RUNS = /^(?:\s*<b>\s*(?:<font[^>]*>)?\s*<span style="font-size:\s*\d+px">[^<]*<\/span>\s*(?:<\/font>)?\s*<\/b>)+\s*(?:<br>)?\s*$/i;
  s = s.replace(/<div>([\s\S]*?)<\/div>/gi, function (m, inner) {
    if (!HEADING_RUNS.test(inner)) return m;
    var px = 0, text = '';
    inner.replace(/<span style="font-size:\s*(\d+)px">([^<]*)<\/span>/gi, function (_, p, t) { px = Math.max(px, +p); text += t; });
    if (px < 16) return m;
    return '\n' + (px >= 24 ? '#' : px >= 18 ? '##' : '###') + ' ' + text.trim() + '\n';
  });
  s = s.replace(/<font face="(?:Courier|Menlo|Monaco)[^"]*">\s*(?:<span[^>]*>)?([\s\S]*?)(?:<\/span>)?\s*<\/font>/gi, '`$1`');
  s = s.replace(/<\/?u>/gi, '').replace(/<\/?(span|font)[^>]*>/gi, '');
  s = s.replace(/<br\s*\/?>\s*<\/li>/gi, '</li>');
  s = s.replace(/<(b|strong)>([\s\S]*?)<\/\1>/gi, '**$2**');
  s = s.replace(/<(i|em)>([\s\S]*?)<\/\1>/gi, '*$2*');
  s = s.replace(/<tt>([\s\S]*?)<\/tt>/gi, '`$1`');
  s = s.replace(/<a [^>]*href="([^"]*)"[^>]*>([\s\S]*?)<\/a>/gi, '[$2]($1)');
  s = s.replace(/<ol[^>]*>([\s\S]*?)<\/ol>/gi, function (_, inner) {
    var k = 0;
    return '\n' + inner.replace(/<li[^>]*>([\s\S]*?)<\/li>/gi, function (__, t) { return (++k) + '. ' + t + '\n'; });
  });
  s = s.replace(/<li[^>]*>([\s\S]*?)<\/li>/gi, '- $1\n');
  s = s.replace(/<br\s*\/?>/gi, '\n');
  s = s.replace(/<\/(div|p|ul|ol|tr|table)>/gi, '\n');
  s = s.replace(/<[^>]+>/g, '');
  s = unesc(s).replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n');
  return s.trim() + '\n';
}

function bodyArg(o) {
  if (o.body !== undefined && o['body-file'] !== undefined) fail('INVALID_ARGS', 'Pass --body or --body-file, not both', '');
  if (o['body-file'] !== undefined) return readTextFile(o['body-file']);
  return o.body === undefined ? '' : String(o.body);
}

var COMMANDS = {
  folders: {
    summary: 'All folders with note counts (Recently Deleted excluded)',
    opts: [],
    fn: function (o) {
      var data = allFolders().map(function (f) {
        var count = null;
        try { count = f.ref.notes.length; } catch (e) { if (isPermissionError(e)) throw e; }
        return { id: f.id, name: f.name, account: f.account, count: count };
      });
      return listResult(data, limitOf(o));
    }
  },

  list: {
    summary: 'Notes, newest first, without body',
    opts: ['folder', 'modified-after'],
    fn: function (o) {
      var limit = limitOf(o);
      var after = o['modified-after'] ? parseDate(o['modified-after'], 'modified-after').date : null;
      var items = [];
      findFolders(o.folder).forEach(function (f) { items = items.concat(readNotes(f.ref.notes, f)); });
      if (after) items = items.filter(function (x) { return x._mod !== null && x._mod >= after.getTime(); });
      items.sort(byModifiedDesc);
      return listResult(stripMod(items), limit);
    }
  },

  search: {
    summary: 'Search titles and text, newest first',
    opts: ['query', 'folder'],
    required: ['query'],
    fn: function (o) {
      var limit = limitOf(o);
      var q = String(o.query);
      var items = [];
      findFolders(o.folder).forEach(function (f) {
        var hits = f.ref.notes.whose({ _or: [{ name: { _contains: q } }, { plaintext: { _contains: q } }] });
        items = items.concat(readNotes(hits, f));
      });
      items.sort(byModifiedDesc);
      return listResult(stripMod(items), limit);
    }
  },

  read: {
    summary: 'One note with body (--format text|html|markdown, default text)',
    opts: ['id', 'format'],
    required: ['id'],
    fn: function (o) {
      var fmt = lc(o.format || 'text');
      if (['text', 'html', 'markdown'].indexOf(fmt) < 0) fail('INVALID_ARGS', '--format must be text, html or markdown', '');
      var n = getNote(o.id);
      var meta = noteMeta(n);
      if (n.passwordProtected()) {
        fail('READ_ONLY', 'Note is locked: ' + meta.title, 'Unlock it in the Notes app first; apple-pim cannot read locked notes.');
      }
      var plain = clean(n.plaintext());
      meta.snippet = snippetOf(meta.title, plain);
      meta.format = fmt;
      meta.body = fmt === 'text' ? plain : fmt === 'html' ? n.body() : htmlToMd(n.body());
      return { data: meta };
    }
  },

  create: {
    summary: 'Create a note from Markdown (--body or --body-file)',
    opts: ['title', 'body', 'body-file', 'folder'],
    required: ['title'],
    write: true,
    fn: function (o) {
      var md = bodyArg(o);
      var folder;
      if (o.folder) folder = findFolder(o.folder);
      else {
        var acc = Notes.defaultAccount();
        var df = acc.defaultFolder();
        folder = { ref: df, id: df.id(), name: df.name(), account: acc.name() };
      }
      // A note's title is its first line, so newlines in --title become spaces.
      var title = String(o.title).replace(/\s*[\r\n]+\s*/g, ' ').trim();
      var html = '<div><h1>' + esc(title) + '</h1></div>' + (md ? mdToHtml(md) : '');
      if (o['dry-run']) {
        return { data: { dryRun: true, action: 'create', item: { title: title, folder: folder.name, account: folder.account, destination: { name: folder.name, id: folder.id, account: folder.account }, html: html } } };
      }
      // push() returns nothing useful, so find the new id by diffing the folder.
      var before = {};
      (folder.ref.notes.id() || []).forEach(function (x) { before[x] = 1; });
      folder.ref.notes.push(Notes.Note({ body: html }));
      var fresh = (folder.ref.notes.id() || []).filter(function (x) { return !before[x]; });
      if (fresh.length !== 1) fail('INTERNAL', 'Note was created but could not be identified (' + fresh.length + ' new notes)', 'Check the folder with `notes.sh list --folder`.');
      var n = Notes.notes.byId(fresh[0]);
      var created = noteMeta(n);
      created.snippet = snippetOf(created.title, n.plaintext());
      return { data: created };
    }
  },

  append: {
    summary: 'Append Markdown to the end of a note',
    opts: ['id', 'body', 'body-file'],
    required: ['id'],
    write: true,
    fn: function (o) {
      var md = bodyArg(o);
      if (!md) fail('INVALID_ARGS', '--body or --body-file is required for append', '');
      var n = getNote(o.id);
      var modAtStart = n.modificationDate().getTime();
      var meta = noteMeta(n);
      if (n.passwordProtected()) fail('READ_ONLY', 'Note is locked: ' + meta.title, 'Unlock it in the Notes app first.');
      var attachments;
      try { attachments = Number(n.attachments.length); } catch (e) {
        if (isPermissionError(e)) throw e;
        attachments = NaN;
      }
      if (isNaN(attachments)) {
        fail('READ_ONLY', 'Could not check this note for attachments, so it was not changed: ' + meta.title,
          'Create a new note instead, or append in the Notes app.');
      }
      if (attachments > 0) {
        fail('READ_ONLY', 'Note has ' + attachments + ' attachment(s); appending could damage them: ' + meta.title,
          'Create a new note instead, or append in the Notes app.');
      }
      var html = mdToHtml(md);
      if (o['dry-run']) return { data: { dryRun: true, action: 'append', item: meta, html: html } };
      // Notes has no atomic append: the body is read and written back whole.
      // Refuse if the note changed since the checks above (edited in the
      // Notes app or synced from a device), and keep read→write back to back.
      if (n.modificationDate().getTime() !== modAtStart) {
        fail('INTERNAL', 'Note changed while appending; nothing was written: ' + meta.title,
          'Read the note again, then retry the append once.');
      }
      n.body = n.body() + html;
      var out = noteMeta(n);
      out.snippet = snippetOf(out.title, n.plaintext());
      return { data: out };
    }
  }
};
