#!/bin/bash
# install.sh — link this skill folder into each agent's global skills directory.
#
#   ./install.sh                      link for every agent that is installed
#   ./install.sh --agents claude,codex
#   ./install.sh --uninstall          remove the links (only links that point here)
#   ./install.sh --grant              trigger the macOS permission dialogs (run from the desktop)
#   ./install.sh --check              show link and permission status
#
# Idempotent. Never replaces a real folder of the same name.

set -u

SRC="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"
NAME="apple-pim"
ALL_AGENTS="claude,codex,antigravity"
MIN_MACOS_MAJOR=13

agents="$ALL_AGENTS"
mode=install

usage() { sed -n '2,10p' "$0" | sed 's/^# \{0,1\}//'; }

while [ $# -gt 0 ]; do
  case "$1" in
    --agents) [ $# -ge 2 ] || { echo "--agents needs a value" >&2; exit 2; }; agents="$2"; shift 2 ;;
    --agents=*) agents="${1#--agents=}"; shift ;;
    --uninstall) mode=uninstall; shift ;;
    --grant) mode=grant; shift ;;
    --check) mode=check; shift ;;
    -h | --help) usage; exit 0 ;;
    *) echo "Unknown option: $1" >&2; usage >&2; exit 2 ;;
  esac
done

# agent -> sets AGENT_BASE and AGENT_DIR (no word splitting, so paths may
# contain spaces). AGENT_BASE decides whether the agent is installed.
agent_dirs() {
  case "$1" in
    claude) AGENT_BASE="$HOME/.claude"; AGENT_DIR="$HOME/.claude/skills" ;;
    codex) AGENT_BASE="$HOME/.codex"; AGENT_DIR="$HOME/.codex/skills" ;;
    antigravity)
      AGENT_BASE="$HOME/.gemini"
      # Current path is ~/.gemini/config/skills; older builds use ~/.gemini/antigravity/skills.
      if [ -d "$HOME/.gemini/config/skills" ] || [ ! -d "$HOME/.gemini/antigravity/skills" ]; then
        AGENT_DIR="$HOME/.gemini/config/skills"
      else
        AGENT_DIR="$HOME/.gemini/antigravity/skills"
      fi
      ;;
    *) return 1 ;;
  esac
}

check_platform() {
  if [ "$(uname -s)" != Darwin ]; then echo "apple-pim needs macOS." >&2; exit 1; fi
  if ! command -v osascript >/dev/null 2>&1; then echo "osascript not found." >&2; exit 1; fi
  local v major
  v=$(sw_vers -productVersion 2>/dev/null || echo 0)
  major=${v%%.*}
  if [ "${major:-0}" -lt "$MIN_MACOS_MAJOR" ]; then
    echo "macOS $v is older than $MIN_MACOS_MAJOR; apple-pim is untested there." >&2
  fi
}

# Prints: linked | other-link:<target> | folder | file | absent
link_state() {
  local dest="$1"
  if [ -L "$dest" ]; then
    local t
    t=$(cd "$dest" 2>/dev/null && pwd -P) || t=$(readlink "$dest")
    if [ "$t" = "$SRC" ]; then echo linked; else echo "other-link:$(readlink "$dest")"; fi
  elif [ -d "$dest" ]; then echo folder
  elif [ -e "$dest" ]; then echo file
  else echo absent
  fi
}

selected_agents() {
  local IFS=,
  for a in $agents; do
    if ! agent_dirs "$a"; then echo "Unknown agent: $a (use $ALL_AGENTS)" >&2; exit 2; fi
    echo "$a"
  done
}

do_install() {
  local rc=0 a base dir dest st
  chmod +x "$SRC"/scripts/*.sh "$SRC"/tests/*.sh 2>/dev/null
  for a in $(selected_agents); do
    agent_dirs "$a"; base="$AGENT_BASE"; dir="$AGENT_DIR"
    dest="$dir/$NAME"
    if [ ! -d "$base" ]; then echo "skip   $a: $base not found (agent not installed)"; continue; fi
    st=$(link_state "$dest")
    case "$st" in
      linked) echo "ok     $a: $dest (already linked)" ;;
      absent)
        mkdir -p "$dir" && ln -s "$SRC" "$dest" && echo "linked $a: $dest -> $SRC" || { echo "FAIL   $a: cannot create $dest" >&2; rc=1; }
        ;;
      other-link:*)
        ln -sfn "$SRC" "$dest" && echo "relink $a: $dest -> $SRC (was ${st#other-link:})" || rc=1
        ;;
      *)
        echo "STOP   $a: $dest is a real $st, not a link. Move it away and rerun." >&2
        rc=1
        ;;
    esac
  done
  [ $rc -eq 0 ] && echo "Next: run '$0 --grant' once from a Terminal on the Mac's desktop to allow access."
  return $rc
}

do_uninstall() {
  local a base dir dest st
  for a in $(selected_agents); do
    agent_dirs "$a"; base="$AGENT_BASE"; dir="$AGENT_DIR"
    dest="$dir/$NAME"
    st=$(link_state "$dest")
    case "$st" in
      linked) rm "$dest" && echo "removed $a: $dest" ;;
      absent) echo "absent  $a: $dest" ;;
      *) echo "keep    $a: $dest ($st, not a link to this folder)" ;;
    esac
  done
}

ek_status() { # reminder|event -> status word, without prompting
  osascript -l JavaScript - "$1" <<'EOF' 2>/dev/null || echo unknown
ObjC.import('EventKit');
function run(argv) {
  var t = argv[0] === 'reminder' ? $.EKEntityTypeReminder : $.EKEntityTypeEvent;
  var s = Number($.EKEventStore.authorizationStatusForEntityType(t));
  return ['not-asked', 'restricted', 'denied', 'granted', 'write-only'][s] || ('status-' + s);
}
EOF
}

do_check() {
  local a base dir dest st
  printf '%-12s %-14s %s\n' AGENT STATUS PATH
  for a in $(selected_agents); do
    agent_dirs "$a"; base="$AGENT_BASE"; dir="$AGENT_DIR"
    dest="$dir/$NAME"
    if [ ! -d "$base" ]; then st="no-agent"; else st=$(link_state "$dest"); fi
    printf '%-12s %-14s %s\n' "$a" "${st%%:*}" "$dest"
  done
  echo
  echo "macOS $(sw_vers -productVersion 2>/dev/null)  source: $SRC"
  echo "Permissions for this host app ($(. "$SRC/scripts/lib/common.sh"; pim_host_app)):"
  printf '  %-10s %s\n' Reminders "$(ek_status reminder)"
  printf '  %-10s %s\n' Calendar "$(ek_status event)"
  printf '  %-10s %s\n' Notes "unknown until used (run --grant)"
}

do_grant() {
  echo "Requesting access. Answer each macOS dialog with Allow / 允許."
  local rc=0 out
  for pair in "reminders lists" "calendar calendars" "notes folders"; do
    set -- $pair
    out=$(APPLE_PIM_TIMEOUT=60 "$SRC/scripts/$1.sh" "$2")
    if printf '%s' "$out" | grep -q '"ok":true'; then
      echo "ok     $1"
    else
      echo "FAIL   $1: $out"
      rc=1
    fi
  done
  return $rc
}

check_platform
selected_agents >/dev/null || exit 2
case "$mode" in
  install) do_install ;;
  uninstall) do_uninstall ;;
  check) do_check ;;
  grant) do_grant ;;
esac
