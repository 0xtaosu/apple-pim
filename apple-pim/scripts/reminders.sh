#!/bin/bash
# reminders.sh — see ../SKILL.md and ../references/usage.md
# shellcheck source=lib/common.sh
. "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/lib/common.sh"
pim_main reminders.js "$@"
