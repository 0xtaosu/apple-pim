#!/bin/bash
# common.sh — shared runner for the apple-pim entry scripts.
#
# The entry scripts only pass their argv through. Argument parsing, validation
# and all app access happen in JXA (lib/common.js + lib/<app>.js), which gets
# the arguments as argv — never spliced into script source — so quotes, `$`,
# backslashes, emoji and newlines travel safely.
#
# stdout: exactly one JSON object.  stderr: debug output only.
# Exit codes: 0 ok, 1 INTERNAL, 2 INVALID_ARGS, 3 NOT_FOUND,
#             4 PERMISSION_DENIED, 5 CONFIRM_REQUIRED, 6 READ_ONLY, 7 TIMEOUT

set -u

PIM_LIB_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PIM_TIMEOUT="${APPLE_PIM_TIMEOUT:-30}"

pim_exit_code() {
  case "$1" in
    INVALID_ARGS) echo 2 ;;
    NOT_FOUND) echo 3 ;;
    PERMISSION_DENIED) echo 4 ;;
    CONFIRM_REQUIRED) echo 5 ;;
    READ_ONLY) echo 6 ;;
    TIMEOUT) echo 7 ;;
    *) echo 1 ;;
  esac
}

# JSON string literal from arbitrary text (used only for errors raised in bash).
pim_json_str() {
  local s
  s=$(printf '%s' "$1" | LC_ALL=C tr -d '\000-\010\013\014\016-\037')
  s=${s//\\/\\\\}
  s=${s//\"/\\\"}
  s=${s//$'\n'/\\n}
  s=${s//$'\r'/\\r}
  s=${s//$'\t'/\\t}
  printf '"%s"' "$s"
}

pim_fail() { # code message hint
  printf '{"ok":false,"error":{"code":"%s","message":%s,"hint":%s}}\n' \
    "$1" "$(pim_json_str "$2")" "$(pim_json_str "${3:-}")"
  exit "$(pim_exit_code "$1")"
}

# Best guess at the app that owns this process tree. macOS grants TCC
# permissions to that app, so the hint has to name it.
pim_host_app() {
  if [ -n "${APPLE_PIM_HOST:-}" ]; then echo "$APPLE_PIM_HOST"; return; fi
  if [ -n "${__CFBundleIdentifier:-}" ]; then echo "$__CFBundleIdentifier"; return; fi
  if [ -n "${TERM_PROGRAM:-}" ]; then echo "$TERM_PROGRAM"; return; fi
  if [ -n "${SSH_CONNECTION:-}" ]; then echo "sshd (headless SSH session)"; return; fi
  echo "the app that launched this agent"
}

pim_debug() {
  [ -n "${APPLE_PIM_DEBUG:-}" ] || return 0
  local line
  line="$(date '+%Y-%m-%dT%H:%M:%S%z') $*"
  if [ -n "${APPLE_PIM_DEBUG_LOG:-}" ]; then
    printf '%s\n' "$line" >>"$APPLE_PIM_DEBUG_LOG"
  else
    printf '[apple-pim] %s\n' "$line" >&2
  fi
}

PIM_TMP=""
pim_cleanup() { [ -n "$PIM_TMP" ] && rm -rf -- "$PIM_TMP"; }

# pim_main <app.js> <args...>
pim_main() {
  local app_js="$1"; shift
  local app_name="${app_js%.js}"

  command -v osascript >/dev/null 2>&1 ||
    pim_fail INTERNAL "osascript not found" "apple-pim only runs on macOS."

  case "$PIM_TIMEOUT" in
    '' | *[!0-9]* | 0*) pim_fail INVALID_ARGS "APPLE_PIM_TIMEOUT must be a positive whole number of seconds, got: $PIM_TIMEOUT" "Unset it to use the default (30)." ;;
  esac
  [ "$PIM_TIMEOUT" -le 3600 ] || pim_fail INVALID_ARGS "APPLE_PIM_TIMEOUT must be at most 3600 seconds, got: $PIM_TIMEOUT" ""

  local out err flag
  PIM_TMP=$(mktemp -d "${TMPDIR:-/tmp}/apple-pim.XXXXXX") || pim_fail INTERNAL "mktemp failed" ""
  local tmp="$PIM_TMP"
  out="$tmp/out"; err="$tmp/err"; flag="$tmp/timeout"
  trap pim_cleanup EXIT

  local parts=("$PIM_LIB_DIR/common.js")
  case "$app_name" in
    reminders | calendar) parts+=("$PIM_LIB_DIR/eventkit.js") ;;
  esac
  parts+=("$PIM_LIB_DIR/$app_js")
  cat "${parts[@]}" >"$tmp/script.js" ||
    pim_fail INTERNAL "cannot read $PIM_LIB_DIR/$app_js" ""

  local started=$SECONDS
  osascript -l JavaScript "$tmp/script.js" "$@" >"$out" 2>"$err" &
  local pid=$!
  (
    sleep "$PIM_TIMEOUT" &
    wait $!
    if kill -0 "$pid" 2>/dev/null; then
      : >"$flag"
      kill -TERM "$pid" 2>/dev/null
      # osascript can hang in an Apple event and ignore TERM: KILL after a grace period.
      sleep 3 &
      wait $!
      kill -0 "$pid" 2>/dev/null && kill -KILL "$pid" 2>/dev/null
    fi
  ) 2>/dev/null &
  local watchdog=$!

  wait "$pid" 2>/dev/null
  local rc=$?
  pkill -P "$watchdog" 2>/dev/null
  kill "$watchdog" 2>/dev/null
  wait "$watchdog" 2>/dev/null

  pim_debug "$app_name ${1:-} rc=$rc elapsed=$((SECONDS - started))s"

  if [ -e "$flag" ]; then
    case "${1:-}" in
      add | update | complete | delete | create | append)
        pim_fail TIMEOUT "$app_name ${1:-} took longer than ${PIM_TIMEOUT}s; the change may or may not have been made" \
          "Do not simply retry: list or search first to see whether it happened. If a permission dialog is waiting on screen, answer it." ;;
    esac
    pim_fail TIMEOUT "$app_name ${1:-} took longer than ${PIM_TIMEOUT}s" \
      "If a permission dialog is waiting on screen, answer it and retry. Otherwise narrow the query (--limit, --list, --folder, a shorter range)."
  fi

  local stderr_text
  stderr_text=$(cat "$err")
  [ -n "$stderr_text" ] && [ -n "${APPLE_PIM_DEBUG:-}" ] && printf '%s\n' "$stderr_text" >&2

  if [ "$rc" -ne 0 ]; then
    if printf '%s' "$stderr_text" | grep -qiE -- '-1743|-1744|-10004|not authori[sz]ed|not allowed'; then
      pim_fail PERMISSION_DENIED "macOS denied access to $app_name for $(pim_host_app)" \
        "$(pim_permission_hint "$app_name")"
    fi
    pim_fail INTERNAL "osascript failed: $stderr_text" ""
  fi

  local body
  body=$(cat "$out")
  if [ -z "$body" ]; then
    pim_fail INTERNAL "no output from osascript" "$stderr_text"
  fi

  case "$body" in
    '{"ok":false'*)
      local code
      code=$(printf '%s' "$body" | head -n 1 | sed -nE 's/^\{"ok":false,"error":\{"code":"([A-Z_]+)".*/\1/p')
      if [ "$code" = PERMISSION_DENIED ]; then
        # JXA caught the denial; bash knows the host app, so it writes the hint.
        pim_fail PERMISSION_DENIED "macOS denied access to $app_name for $(pim_host_app)" \
          "$(pim_permission_hint "$app_name")"
      fi
      printf '%s\n' "$body"
      exit "$(pim_exit_code "${code:-INTERNAL}")"
      ;;
  esac
  printf '%s\n' "$body"
  exit 0
}

pim_permission_hint() {
  local pane
  case "$1" in
    reminders) pane="Reminders (提醒事項) and Automation (自動化) → Reminders" ;;
    calendar) pane="Calendars (行事曆) and Automation (自動化) → Calendar" ;;
    notes) pane="Automation (自動化) → Notes (備忘錄)" ;;
    *) pane="Automation (自動化)" ;;
  esac
  printf '%s' "Open System Settings → Privacy & Security (系統設定 → 隱私權與安全性) → $pane, and allow \"$(pim_host_app)\". Menu names can differ by macOS version. In a headless SSH/launchd session no dialog can appear: run install.sh --grant once from the Mac's desktop in the same host app, then retry. Do not retry before the user has done this."
}
