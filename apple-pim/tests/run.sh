#!/bin/bash
# tests/run.sh — end-to-end tests against the real apps.
#
# Works only inside a Reminders list, a calendar and a Notes folder named
# "apple-pim-test-<pid>", created fresh for the run and removed by id afterwards (notes in
# the removed folder go to Notes' Recently Deleted). Needs /usr/bin/jq and the
# same permissions as the skill. Run: tests/run.sh [reminders|calendar|notes|args ...]

set -u

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
S="$ROOT/scripts"
T="apple-pim-test-$$"
JQ="${JQ:-jq}"
command -v "$JQ" >/dev/null || { echo "jq is required (macOS 15+ ships /usr/bin/jq)"; exit 1; }

pass=0 failn=0
OUT="" RC=0
SPECIAL=$'Quote "dq" \'sq\' $HOME `tick` \\back 🎉 中文 & <tag>\nline2'

run() { OUT=$("$@"); RC=$?; }
ok() { pass=$((pass + 1)); printf '  ok   %s\n' "$1"; }
bad() { failn=$((failn + 1)); printf '  FAIL %s\n' "$1"; [ -n "${2:-}" ] && printf '       %s\n' "$2"; }
expect_rc() { # name rc
  if [ "$RC" -eq "$2" ]; then ok "$1"; else bad "$1 (rc=$RC, want $2)" "$OUT"; fi
}
expect_jq() { # name jq-filter-that-must-be-true
  if printf '%s' "$OUT" | "$JQ" -e "$2" >/dev/null 2>&1; then ok "$1"; else bad "$1" "$(printf '%s' "$OUT" | head -c 400)"; fi
}
j() { printf '%s' "$OUT" | "$JQ" -r "$1"; }

# Local offset as +HH:MM, to check that output carries the system time zone.
OFFSET=$(date +%z | sed -E 's/(..)$/:\1/')
D1=$(date -v+2d +%Y-%m-%d)
D2=$(date -v+3d +%Y-%m-%d)
D3=$(date -v+4d +%Y-%m-%d)

alarms() { # reminder-id [add-minutes-before-due] -> prints alarm count
  osascript -l JavaScript - "$@" <<'EOF'
ObjC.import('EventKit');
function run(argv) {
  var store = $.EKEventStore.alloc.init, r = store.calendarItemWithIdentifier(argv[0]);
  if (argv[1]) {
    var due = $.NSCalendar.currentCalendar.dateFromComponents(r.dueDateComponents);
    r.addAlarm($.EKAlarm.alarmWithAbsoluteDate(due.dateByAddingTimeInterval(-60 * Number(argv[1]))));
    store.saveReminderCommitError(r, true, Ref());
  }
  return String(Number(r.alarms.count));
}
EOF
}

# Fixtures are created fresh for this run (unique name, refused if it already
# exists) and torn down strictly by the ids recorded at setup, so nothing the
# run did not create is ever removed.
FIXTURE_STATE=""

fixture() { # setup <kind,kind> | teardown <state-json>
  osascript -l JavaScript - "$1" "$T" "$2" <<'EOF'
ObjC.import('EventKit');
function cals(store, type) { var a = store.calendarsForEntityType(type), out = []; for (var i = 0; i < Number(a.count); i++) out.push(a.objectAtIndex(i)); return out; }
// reminders_dup: a second list with the same name, to test ambiguity refusal.
var KINDS = { reminders: [$.EKEntityTypeReminder, 'defaultCalendarForNewReminders'], calendar: [$.EKEntityTypeEvent, 'defaultCalendarForNewEvents'], reminders_dup: [$.EKEntityTypeReminder, 'defaultCalendarForNewReminders'] };
function run(argv) {
  var mode = argv[0], name = argv[1], store = $.EKEventStore.alloc.init;
  var Notes = Application('Notes');
  if (mode === 'setup') {
    var state = {};
    argv[2].split(',').forEach(function (kind) {
      if (KINDS[kind]) {
        var k = KINDS[kind];
        if (kind !== 'reminders_dup' && cals(store, k[0]).some(function (c) { return ObjC.unwrap(c.title) === name; })) throw new Error(kind + ' "' + name + '" already exists');
        var c = $.EKCalendar.calendarForEntityTypeEventStore(k[0], store);
        c.setTitle(name);
        c.setSource(store[k[1]].source);
        var err = Ref();
        if (!store.saveCalendarCommitError(c, true, err)) throw new Error('create ' + kind + ' failed: ' + ObjC.unwrap(err[0].localizedDescription));
        state[kind] = ObjC.unwrap(c.calendarIdentifier);
      } else if (kind === 'notes') {
        var acc = Notes.defaultAccount();
        if (acc.folders.whose({ name: name })().length) throw new Error('Notes folder "' + name + '" already exists');
        var before = {};
        (acc.folders.id() || []).forEach(function (x) { before[x] = 1; });
        acc.folders.push(Notes.Folder({ name: name }));
        var fresh = (acc.folders.id() || []).filter(function (x) { return !before[x]; });
        if (fresh.length !== 1) throw new Error('could not identify the new Notes folder');
        state.notes = fresh[0];
      }
    });
    return JSON.stringify(state);
  }
  var st = JSON.parse(argv[2] || '{}'), done = [];
  Object.keys(KINDS).forEach(function (kind) {
    if (!st[kind]) return;
    var c = store.calendarWithIdentifier(st[kind]);
    if (c && !c.isNil() && ObjC.unwrap(c.title) === name) { store.removeCalendarCommitError(c, true, Ref()); done.push(kind); }
  });
  if (st.notes) {
    var f = Notes.folders.byId(st.notes);
    if (f.exists() && f.name() === name) {
      var ns = f.notes();
      for (var i = ns.length - 1; i >= 0; i--) Notes.delete(ns[i]);
      Notes.delete(f);
      done.push('notes');
    }
  }
  return 'removed ' + (done.join(', ') || 'nothing');
}
EOF
}

test_args() {
  echo "args"
  run "$S/reminders.sh" list --bogus 1;                   expect_rc "unknown option → 2" 2
  run "$S/reminders.sh" list --dry-run;                   expect_rc "--dry-run on a read command → 2" 2
  run "$S/calendar.sh" range --from 2026-02-30 --to 2026-03-01; expect_rc "impossible date → 2" 2
  run "$S/calendar.sh" range --from tomorrow --to 2026-03-01;   expect_rc "natural language date → 2" 2
  run "$S/calendar.sh" range --from 2026-01-01 --to 2026-03-01; expect_rc "range > 31 days → 2" 2
  run "$S/notes.sh" nope;                                 expect_rc "unknown subcommand → 2" 2
  run "$S/reminders.sh" complete --id does-not-exist;     expect_rc "missing id → 3" 3
  run "$S/notes.sh" create --title x --body --dry-run;    expect_rc "--body swallowing --dry-run → 2" 2
  run "$S/reminders.sh" delete --id x --confirm=;         expect_rc "empty --confirm= → 2" 2
  run "$S/reminders.sh" delete --id x --confirm=pending;  expect_rc "--confirm=pending → 2" 2
  run "$S/calendar.sh" delete --id x --confirm --confirm=no; expect_rc "repeated option → 2" 2
  run "$S/reminders.sh" add --title x --due 2026-12-01T09:75 --dry-run; expect_rc "minute 75 → 2" 2
  run "$S/reminders.sh" add --title x --due 2026-12-01T24:00 --dry-run; expect_rc "hour 24 → 2" 2
  run "$S/reminders.sh" add --title x --due 2026-02-30T10:00+08:00 --dry-run; expect_rc "bad date with offset → 2" 2
  run "$S/notes.sh" create --title=--x --dry-run;         expect_jq "--name=--value is allowed" '.ok and .data.dryRun'
  run "$S/reminders.sh" help;                             expect_jq "help lists commands" '.ok and (.data.commands|length) > 5'
  expect_jq "help meta has count" '.meta.count == 1 and .meta.truncated == false'
  run "$S/calendar.sh" calendars --limit 0;               expect_rc "--limit 0 → 2" 2
  run "$S/notes.sh" folders --limit abc;                  expect_rc "--limit abc on folders → 2" 2
  run "$S/reminders.sh" complete --id x --limit 0;        expect_rc "--limit validated on single-item command → 2" 2
  run env APPLE_PIM_TIMEOUT=abc "$S/notes.sh" folders;    expect_rc "APPLE_PIM_TIMEOUT=abc → 2" 2
  run env APPLE_PIM_TIMEOUT=0 "$S/notes.sh" folders;      expect_rc "APPLE_PIM_TIMEOUT=0 → 2" 2
  run env APPLE_PIM_TIMEOUT=1 "$S/notes.sh" list --limit 1000
  if [ "$RC" -eq 7 ] || [ "$RC" -eq 0 ]; then ok "1 s timeout → 7 (or finished first)"; else bad "timeout rc=$RC" "$OUT"; fi
}

test_reminders() {
  echo "reminders"
  run "$S/reminders.sh" add --list "$T" --title "$SPECIAL" --due "${D1}T15:30" --priority high --notes "$SPECIAL" --dry-run
  expect_jq "add --dry-run returns item" '.data.dryRun == true and .data.item.list == "'"$T"'"'
  expect_jq "add --dry-run names destination id/account" '.data.item.destination.id == "'"$(printf '%s' "$FIXTURE_STATE" | "$JQ" -r .reminders)"'" and (.data.item.destination|has("account"))'
  run "$S/reminders.sh" list --list "$T";                 expect_jq "dry-run created nothing" '.meta.count == 0'
  run "$S/reminders.sh" lists --limit 1;                  expect_jq "lists honours --limit" '(.data|length) == 1 and .meta.count == 1 and .meta.truncated == true'

  run "$S/reminders.sh" add --list "$T" --title "$SPECIAL" --due "${D1}T15:30" --priority high --notes "$SPECIAL"
  expect_rc "add → 0" 0
  local id; id=$(j .data.id)
  if [ "$(j .data.title)" = "$SPECIAL" ] && [ "$(j .data.notes)" = "$SPECIAL" ]; then ok "title/notes exact"; else bad "title/notes exact" "$(j .data.title)"; fi
  expect_jq "due has local offset" '.data.due == "'"${D1}T15:30:00$OFFSET"'"'
  expect_jq "priority high" '.data.priority == "high"'

  run "$S/reminders.sh" add --list "$T" --title "all-day item" --due "$D2"
  local id2; id2=$(j .data.id)
  expect_jq "date-only due stays a date" '.data.due == "'"$D2"'"'

  run "$S/reminders.sh" list --list "$T";                 expect_jq "list sorted by due" '.meta.count == 2 and .data[0].id == "'"$id"'"'
  run "$S/reminders.sh" list --list "$T" --due-before "$D2"; expect_jq "--due-before filters" '.meta.count == 1'
  run "$S/reminders.sh" search --list "$T" --query "🎉 中文"; expect_jq "search finds emoji/CJK" '.meta.count == 1'
  run "$S/reminders.sh" list --list "$T" --limit 1;       expect_jq "limit sets truncated" '.meta.truncated == true and (.data|length) == 1'

  if [ "$(alarms "$id")" = 1 ]; then ok "timed due has one alert"; else bad "timed due alert count"; fi
  alarms "$id" 30 >/dev/null
  run "$S/reminders.sh" update --id "$id" --due "${D1}T16:00" --dry-run
  expect_jq "update --dry-run reports kept alerts" '.data.changes.otherAlertsKept == 1'
  run "$S/reminders.sh" update --id "$id" --due "${D1}T16:00"
  if [ "$(alarms "$id")" = 2 ]; then ok "due change keeps the user's other alert"; else bad "alerts after due change: $(alarms "$id")"; fi

  run "$S/reminders.sh" update --id "$id" --title "renamed" --due none --dry-run
  expect_jq "update --dry-run shows changes" '.data.changes.title == "renamed" and .data.changes.due == null'
  run "$S/reminders.sh" update --id "$id" --title "renamed" --due none
  expect_jq "update applied" '.data.title == "renamed" and .data.due == null'

  run "$S/reminders.sh" complete --id "$id";              expect_jq "complete" '.data.completed == true and (.data.completedAt|endswith("'"$OFFSET"'"))'
  run "$S/reminders.sh" list --list "$T";                 expect_jq "completed hidden by default" '.meta.count == 1'
  run "$S/reminders.sh" list --list "$T" --include-completed; expect_jq "--include-completed shows it" '.meta.count == 2'

  run "$S/reminders.sh" delete --id "$id2";               expect_rc "delete without --confirm → 5" 5
  expect_jq "CONFIRM_REQUIRED carries item" '.error.item.id == "'"$id2"'"'
  run "$S/reminders.sh" delete --id "$id2" --confirm=;    expect_rc "delete with empty --confirm= → 2" 2
  run "$S/reminders.sh" delete --id "$id2" --dry-run;     expect_rc "delete --dry-run → 0" 0
  run "$S/reminders.sh" list --list "$T";                 expect_jq "still there" '.meta.count == 1'
  run "$S/reminders.sh" delete --id "$id2" --confirm;     expect_jq "delete --confirm" '.data.deleted == true'
  run "$S/reminders.sh" complete --id "$id2";             expect_rc "deleted id → 3" 3
  "$S/reminders.sh" delete --id "$id" --confirm >/dev/null

  # Due filters use the exact instant, seconds included.
  run "$S/reminders.sh" add --list "$T" --title secs --due "${D1}T15:30:30"
  local id3; id3=$(j .data.id)
  expect_jq "single-item meta" '.meta.count == 1 and .meta.truncated == false'
  run "$S/reminders.sh" list --list "$T" --due-before "${D1}T15:30:15"; expect_jq "--due-before respects seconds" '.meta.count == 0'
  run "$S/reminders.sh" list --list "$T" --due-after "${D1}T15:30:30";  expect_jq "--due-after is inclusive to the second" '.meta.count == 1'
  "$S/reminders.sh" delete --id "$id3" --confirm >/dev/null

  # A second list with the same name: writes refuse, reads see both.
  local dup; dup=$(fixture setup reminders_dup) || { bad "create duplicate list" "$dup"; return; }
  FIXTURE_STATE=$("$JQ" -cn --argjson a "$FIXTURE_STATE" --argjson b "$dup" '$a + $b')
  run "$S/reminders.sh" add --list "$T" --title x --dry-run; expect_rc "add to a duplicated list name → 2" 2
  expect_jq "error lists both candidates" '(.error.candidates|length) == 2 and (.error.candidates[0]|has("id") and has("account"))'
  run "$S/reminders.sh" add --list "$(printf '%s' "$dup" | "$JQ" -r .reminders_dup)" --title x --dry-run
  expect_jq "add by list id works despite the duplicate" '.ok and .data.item.destination.id == "'"$(printf '%s' "$dup" | "$JQ" -r .reminders_dup)"'"'
  run "$S/reminders.sh" list --list "$T";                 expect_rc "list by duplicated name still reads → 0" 0
  echo "  dup teardown: $(fixture teardown "$dup")"
  FIXTURE_STATE=$("$JQ" -c 'del(.reminders_dup)' <<<"$FIXTURE_STATE")
}

test_calendar() {
  echo "calendar"
  run "$S/calendar.sh" add --calendar "$T" --title "$SPECIAL" --start "${D1}T10:00" --end "${D1}T11:15" --location "$SPECIAL" --dry-run
  expect_jq "add --dry-run" '.data.dryRun and .data.item.start == "'"${D1}T10:00:00$OFFSET"'"'
  expect_jq "add --dry-run names destination id" '.data.item.destination.id == "'"$(printf '%s' "$FIXTURE_STATE" | "$JQ" -r .calendar)"'"'
  run "$S/calendar.sh" calendars --limit 1;               expect_jq "calendars honours --limit" '(.data|length) == 1 and .meta.truncated == true'
  run "$S/calendar.sh" range --from "$D1" --to "$D2" --calendar "$T"; expect_jq "dry-run created nothing" '.meta.count == 0'

  run "$S/calendar.sh" add --calendar "$T" --title "$SPECIAL" --start "${D1}T10:00" --end "${D1}T11:15" --location "$SPECIAL"
  expect_rc "add → 0" 0
  local id; id=$(j .data.id)
  if [ "$(j .data.title)" = "$SPECIAL" ] && [ "$(j .data.location)" = "$SPECIAL" ]; then ok "title/location exact"; else bad "title/location exact" "$(j .data.title)"; fi
  run "$S/calendar.sh" add --calendar "$T" --title "UTC input" --start "${D1}T02:00:00Z" --end "${D1}T03:00:00Z"
  local idz; idz=$(j .data.id)
  local want; want=$(TZ=UTC0 date -j -f '%Y-%m-%dT%H:%M:%S' "${D1}T02:00:00" +%s)
  local got; got=$(j .data.start | sed -E 's/:([0-9]{2})$/\1/' | xargs -I{} date -j -f '%Y-%m-%dT%H:%M:%S%z' {} +%s)
  if [ "$want" = "$got" ]; then ok "Z input converted to local offset"; else bad "Z input" "$(j .data.start)"; fi

  run "$S/calendar.sh" add --calendar "$T" --title "all day" --start "$D2" --end "$D2" --all-day
  local ida; ida=$(j .data.id)
  expect_jq "all-day output is dates" '.data.allDay and .data.start == "'"$D2"'" and .data.end == "'"$D2"'"'
  run "$S/calendar.sh" add --calendar "$T" --title x --start "$D1" --end "$D1"; expect_rc "timed add without time → 2" 2
  run "$S/calendar.sh" add --calendar "$T" --title x --start "${D1}T11:00" --end "${D1}T10:00"; expect_rc "end before start → 2" 2

  run "$S/calendar.sh" range --from "$D1" --to "$D2" --calendar "$T"; expect_jq "range finds 3" '.meta.count == 3'
  run "$S/calendar.sh" search --query "🎉 中文" --calendar "$T";        expect_jq "search finds emoji/CJK" '.meta.count == 1'

  run "$S/calendar.sh" update --id "$id" --start "${D1}T13:00" --dry-run
  expect_jq "update --dry-run keeps duration" '.data.changes.end == "'"${D1}T14:15:00$OFFSET"'"'
  run "$S/calendar.sh" update --id "$id" --start "${D1}T13:00" --title "moved"
  expect_jq "update applied" '.data.title == "moved" and .data.start == "'"${D1}T13:00:00$OFFSET"'"'

  run "$S/calendar.sh" update --id "$ida" --start "$D3" --dry-run
  expect_jq "all-day move keeps one day" '.data.changes.start == "'"$D3"'" and .data.changes.end == "'"$D3"'"'
  run "$S/calendar.sh" update --id "$ida" --start "$D3"
  expect_jq "all-day move applied" '.data.start == "'"$D3"'" and .data.end == "'"$D3"'"'

  run "$S/calendar.sh" delete --id "$id";                  expect_rc "delete without --confirm → 5" 5
  run "$S/calendar.sh" delete --id "$id" --confirm;        expect_jq "delete --confirm" '.data.deleted == true'
  run "$S/calendar.sh" update --id "$id" --title y;        expect_rc "deleted id → 3" 3
  "$S/calendar.sh" delete --id "$idz" --confirm >/dev/null
  "$S/calendar.sh" delete --id "$ida" --confirm >/dev/null
}

test_notes() {
  echo "notes"
  local md=$'# Heading\n\n- item **bold**\n- [link](https://example.com)\n\n'"$SPECIAL"
  run "$S/notes.sh" create --folder "$T" --title "$SPECIAL" --body "$md" --dry-run
  expect_jq "create --dry-run returns html" '.data.dryRun and (.data.item.html|test("<h1>Heading</h1>"))'
  expect_jq "create --dry-run names destination id" '.data.item.destination.id == "'"$(printf '%s' "$FIXTURE_STATE" | "$JQ" -r .notes)"'"'
  run "$S/notes.sh" create --folder "$T" --title x --body 'see `a*b*c` and `__x__`' --dry-run
  expect_jq "no emphasis inside code spans" '(.data.item.html|contains("<tt>a*b*c</tt>")) and (.data.item.html|contains("<tt>__x__</tt>"))'
  run "$S/notes.sh" folders --limit 1;                     expect_jq "folders honours --limit" '(.data|length) == 1 and .meta.truncated == true'
  run "$S/notes.sh" list --folder "$T";                    expect_jq "dry-run created nothing" '.meta.count == 0'

  run "$S/notes.sh" create --folder "$T" --title "$SPECIAL" --body "$md"
  expect_rc "create → 0" 0
  local id; id=$(j .data.id)
  expect_jq "created in test folder" '.data.folder == "'"$T"'" and (.data.modified|endswith("'"$OFFSET"'"))'

  run "$S/notes.sh" read --id "$id" --format markdown
  expect_jq "markdown has heading, bold, link" '(.data.body|test("# Heading")) and (.data.body|test("\\*\\*bold\\*\\*")) and (.data.body|test("\\[link\\]\\(https://example.com/?\\)"))'
  expect_jq "special chars survive" '(.data.body|contains("$HOME")) and (.data.body|contains("🎉 中文 & <tag>"))'

  local f; f=$(mktemp "${TMPDIR:-/tmp}/apple-pim-body.XXXXXX")
  printf '%s\n' '## Appended from file' >"$f"
  run "$S/notes.sh" append --id "$id" --body-file "$f" --dry-run; expect_jq "append --dry-run" '.data.dryRun'
  run "$S/notes.sh" append --id "$id" --body-file "$f";           expect_rc "append → 0" 0
  rm -f "$f"
  run "$S/notes.sh" read --id "$id";                       expect_jq "append landed at the end" '(.data.body|test("Appended from file\\s*$"))'

  run "$S/notes.sh" search --folder "$T" --query "Appended"; expect_jq "search" '.meta.count == 1 and .data[0].id == "'"$id"'"'
  run "$S/notes.sh" read --id "$id" --format pdf;          expect_rc "bad --format → 2" 2
  run "$S/notes.sh" delete --id "$id";                     expect_rc "notes has no delete → 2" 2

  # Snippet cut at 200 UTF-16 units must not split the emoji at 199–200.
  run "$S/notes.sh" create --folder "$T" --title snip --body "$(printf 'a%.0s' $(seq 199))🎉tail"
  expect_jq "snippet does not split a surrogate pair" '(.data.snippet|contains("\ufffd")|not) and (.data.snippet|length) == 199'
  run "$S/notes.sh" list --folder "$T";                    expect_jq "list newest first" '.meta.count == 2 and .data[0].title == "snip" and (.data[0]|has("_mod")|not)'
}

main() {
  local suites=("$@")
  [ ${#suites[@]} -eq 0 ] && suites=(args reminders calendar notes)
  local kinds=() s
  for s in "${suites[@]}"; do
    case "$s" in reminders | calendar | notes) kinds+=("$s") ;; esac
  done
  if [ ${#kinds[@]} -gt 0 ]; then
    local IFS=,
    # Register teardown first so a partly failed setup is still cleaned up.
    trap 'echo "teardown: $(fixture teardown "$FIXTURE_STATE")"' EXIT
    FIXTURE_STATE=$(fixture setup "${kinds[*]}") || { echo "setup failed; aborting" >&2; exit 1; }
    unset IFS
    echo "setup: $FIXTURE_STATE"
  fi
  for s in "${suites[@]}"; do "test_$s"; done
  echo
  echo "passed $pass, failed $failn"
  [ "$failn" -eq 0 ]
}

main "$@"
