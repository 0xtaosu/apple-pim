# apple-pim usage reference

All scripts live in `scripts/`. Arguments are `--name value`, `--name=value`, or bare flags.

## Common

| Option | Applies to | Meaning |
|---|---|---|
| `--limit N` | every command | 1–1000, default 50, validated on every command. `meta.truncated` is true when more items exist. Single-item results have `meta: {count: 1, truncated: false}`. |
| `--dry-run` | write commands only | Validate everything and return `{"dryRun":true,"action","item"[,"changes"]}`. Nothing is written. Previews of add/create (and update with a new list/calendar) include `destination: {name, id, account}`. |
| `--confirm` | `delete` | Required to actually delete. |

Envelope:

```json
{"ok":true,"data":[...],"meta":{"count":2,"truncated":false}}
{"ok":false,"error":{"code":"NOT_FOUND","message":"...","hint":"..."}}
```

| Code | Exit | When |
|---|---|---|
| INVALID_ARGS | 2 | unknown option, missing value, bad date, range too long, recurring event update/delete, a list/calendar/folder name shared by several (writes only; `error.candidates` lists `{id, name, account}`, pass the id) |
| NOT_FOUND | 3 | id, list, calendar or folder does not exist; unreadable `--body-file` |
| PERMISSION_DENIED | 4 | macOS privacy permission missing (hint names the pane and host app) |
| CONFIRM_REQUIRED | 5 | `delete` without `--confirm`; `error.item` holds the target |
| READ_ONLY | 6 | read-only calendar/list, locked note, note with attachments (append) |
| TIMEOUT | 7 | took longer than 30 s (`APPLE_PIM_TIMEOUT`, 1–3600, overrides). For a write, the change may still have happened: check before retrying. |
| INTERNAL | 1 | anything else |

Environment variables: `APPLE_PIM_TIMEOUT` (seconds), `APPLE_PIM_DEBUG=1` (osascript stderr and timing on stderr), `APPLE_PIM_DEBUG_LOG=path` (append timing lines there instead), `APPLE_PIM_HOST` (app name used in permission hints).

## Dates

Input: `YYYY-MM-DD`, `YYYY-MM-DDTHH:MM[:SS]` (system time zone), or the same with `Z` / `±HH:MM`.
Output: `YYYY-MM-DDTHH:MM:SS±HH:MM`, or `YYYY-MM-DD` for all-day values.

## reminders.sh

Item fields: `id, title, list, due, completed, completedAt, priority, notes`.
`due` is `YYYY-MM-DD` (all-day) or a timestamp. `priority` is `none|low|medium|high`.

| Subcommand | Options | Notes |
|---|---|---|
| `lists` | – | `{id, name, writable, account, incomplete}` |
| `list` | `--list L` `--incomplete` `--include-completed` `--due-before D` `--due-after D` | Incomplete only unless `--include-completed`. With a due filter, undated reminders are excluded. `--due-before` is exclusive, `--due-after` inclusive. Sorted by due, undated last. |
| `search` | `--query Q`* `--list L` `--include-completed` | Case-insensitive substring of title or notes. |
| `add` | `--title T`* `--list L` `--due D` `--notes N` `--priority P` | Default list = the Reminders default list. A timed due also gets an alert at that time. |
| `complete` | `--id ID`* | Idempotent. |
| `update` | `--id ID`* `--title` `--due D\|none` `--notes` `--priority` `--list` | At least one change. `--due none` clears it. |
| `delete` | `--id ID`* `--confirm` | |

`L` is a list name (case-insensitive) or id.

## calendar.sh

Item fields: `id, title, calendar, start, end, allDay, location, notes, recurring` (`recurring` is also true for a changed single occurrence of a series).
For recurring events every occurrence shares the same `id`; `start`/`end` are that occurrence's.

| Subcommand | Options | Notes |
|---|---|---|
| `calendars` | – | `{id, name, writable, account}` |
| `today` | `--calendar C` | Local midnight to midnight. |
| `range` | `--from D`* `--to D`* `--calendar C` | Max 31 days. Date-only `--to` includes that day. Recurring events expanded. |
| `search` | `--query Q`* `--from D` `--to D` `--calendar C` | Default window: 30 days back to 30 days ahead; max one year. Matches title, location, notes. |
| `add` | `--title T`* `--start D`* `--end D`* `--calendar C` `--location` `--notes` `--all-day` | Timed events need times on both ends and end > start. `--all-day` uses the dates; `--end` is the last day (inclusive). Default calendar = system default for new events. |
| `update` | `--id ID`* `--title` `--start` `--end` `--calendar` `--location` `--notes` | Moving only `--start` keeps the duration. Recurring events are refused. |
| `delete` | `--id ID`* `--confirm` | Recurring events are refused. |

## notes.sh

Item fields: `id, title, folder, account, created, modified, snippet` (+ `body`, `format` for `read`).
"Recently Deleted" is never listed or searched.

| Subcommand | Options | Notes |
|---|---|---|
| `folders` | – | `{id, name, account, count}` |
| `list` | `--folder F` `--modified-after D` | Newest first. |
| `search` | `--query Q`* `--folder F` | Title or text contains Q. Newest first. |
| `read` | `--id ID`* `--format text\|html\|markdown` | Default `text`. Locked notes → READ_ONLY. |
| `create` | `--title T`* `--body MD` \| `--body-file PATH` `--folder F` | Markdown subset: `#` headings, `-`/`1.` lists, `- [ ]` checkboxes (as ☐/☑ text), `**bold**`, `*italic*`, `` `code` ``, `[text](https://…)`. Default folder = account default. A folder name that exists in several accounts is refused; pass its id. |
| `append` | `--id ID`* `--body MD` \| `--body-file PATH` | Appends at the end. Refused for locked notes and notes with attachments. |

There is no delete or overwrite for notes.
