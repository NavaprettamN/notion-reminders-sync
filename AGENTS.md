# notion-reminders-sync — notes for whoever works on this next

Things that cost real time to discover. Read before changing the corresponding area.

## What actually runs: the Cloudflare worker (`worker/`)

The live system is `worker/` — a Cloudflare Worker on a one-minute cron that reads Notion
and pushes to the phone via ntfy, with a signed **Done ✓** button that writes back. The
Apple Reminders sync below it (`src/`, `remindersctl/`, `launchd/`) is **retired**: it
worked, but Apple publishes no server API for Reminders, so it could only ever run on a
Mac that was awake. Read `README.md` first.

## ntfy.sh blocks Cloudflare Workers, so pushes go through a GitHub Action

`fetch("https://ntfy.sh/")` from a Worker returns **522 after a ~20s timeout** — every
path, every method. The same request from a laptop or a GitHub runner returns 200 in
under a second. ntfy.sh blocks Cloudflare's egress. Test any replacement *from inside a
Worker*; a terminal will succeed and tell you nothing.

**`ntfy.envs.net` is not a fix.** It is reachable, but iOS then gets no background push:
messages land in the app (hundreds piled up) and only show when it is opened, with no
banner. An earlier note here claiming it was verified with the app closed was wrong. iOS
instant push only works through ntfy.sh's Apple-push infrastructure.

**What runs now (verified end to end 2026-12-08):** the Worker calls
`POST api.github.com/repos/NavaprettamN/notion-reminders-sync/actions/workflows/push.yml/dispatches`
with the ntfy JSON (no topic) as the `payload` input. `.github/workflows/push.yml` adds
the topic from the `NTFY_TOPIC` **repo secret** and posts to ntfy.sh. Dispatch runs start
in seconds (about 7s total); it is *scheduled* runs that are late. The Worker still owns
the cron, the KV dedupe and the signed Done button.

- Worker secrets: `NOTION_TOKEN`, `SIGNING_SECRET`, `GH_TOKEN` (fine-grained PAT, this
  repo only, Actions read/write). The PAT is also in the git-ignored `.env.local`.
  `NTFY_TOPIC` on the Worker is stale and unused. Delete it.
- The repo's branch is `master`; the dispatch `ref` must match.
- Cost: about one Actions minute per push on a private repo (2,000 free a month).
- The phone subscribes to `ntfy.sh/<topic>` (default server). Topic name is a password.

Other Worker-reachable services, if this ever dies: Pushcut, Pushover, Telegram,
Discord, Alertzy.

## Why not GitHub Actions

Its scheduled runs are routinely 10–40 minutes late and are sometimes dropped; the cron
expression you write is a hint, not a promise. That is fine for a nightly job and useless
for "nag me at 05:00".

ntfy's *scheduled delivery* (`delay`) would sidestep that — hand ntfy the message hours
early and it fires at the exact minute — but a scheduled push cannot be recalled, so
finishing a task early still nags you, and tasks added between runs get missed. Polling
every minute reads the current truth instead and has neither flaw. Don't trade it away.

## Below here: the retired Apple Reminders sync

## macOS attributes privacy prompts to the *responsible process*, not the caller

The single biggest trap here. When a CLI asks for Reminders access, macOS does not ask
"who is calling?" — it asks "who is *responsible* for this process?", which for anything
launched from a shell is the **terminal app** (Warp, Terminal, iTerm).

The consequence: the identical binary was **granted** access when launchd ran it (launchd
children are responsible for themselves) and **denied** when run from the terminal. It is
not a code bug and no amount of re-running fixes it.

`remindersctl` therefore calls `responsibility_spawnattrs_setdisclaim` and re-execs itself
(`reexecDisclaimingResponsibility` in `main.swift`) so it is *always* its own responsible
process. One TCC grant, keyed to the binary, works identically in dev and under launchd —
and the user never has to give their terminal blanket access to every reminder they own.

If you remove that re-exec, the background sync will silently stop working.

Related gotchas:
- `tccutil reset` does not affect an **already-running** responsible process, which caches
  its decision. Resetting Warp's grant does nothing until Warp restarts.
- The binary needs an embedded `Info.plist` with `NSRemindersFullAccessUsageDescription`,
  welded into `__TEXT,__info_plist` by linker flags (see `Package.swift`). Without it the
  process is killed the moment it asks for access.
- Rebuilding changes the binary's hash. If access starts failing after a rebuild, run
  `./remindersctl/.build/release/remindersctl auth` once and click Allow.

## A due date does not make a reminder alarm

In EventKit a reminder with a `dueDateComponents` but no `EKAlarm` sits silently in the
list and never notifies. Since "nag me" is the entire point of this project, `apply()` in
`main.swift` attaches an `EKAlarm` whenever there's a due date. `hasAlarm` is reported on
read and asserted in the E2E test, so a regression here fails loudly instead of producing
a tool that looks fine and never fires.

## Notion's API changed under us (version 2025-09-03)

`/v1/databases/{id}/query` is **gone**. Rows live in *data sources* beneath a database:
`client.dataSources.query({ data_source_id })`. The SDK (v5+) does not even expose
`databases.query` any more. A database id is not a data source id and cannot substitute
for one — `resolveDataSourceId()` converts one to the other, once, at setup.

Page creation takes `parent: { type: "data_source_id", data_source_id }`.

**Notion's query index is eventually consistent.** A page created via the API can be
missing from the very next data-source query. The live sync doesn't care (the next run is
ten minutes later), but tests must poll — and poll with a *filtered* query, because a full
read of TASK DATA is 13 paged calls and ~10 seconds.

## The database is a habit tracker, and that shapes everything

`TASK DATA` holds ~1,240 rows and a year of history. Of 784 "Not started" tasks, **770 are
overdue by up to 349 days** — they are records of habits not done, not a to-do list.

Syncing "every pending task" — which is what the original plan said — would create 784
reminders, 770 instantly overdue. Hence `config.window` (`pastDays` / `futureDays`),
currently `0/0`: **today only**. Everything outside the window stays in Notion.

Two consequences that are easy to break:
- Reminders whose task ages out of the window are **retired** (deleted), or the list silts
  up forever. Notion is left untouched — retiring is not completing.
- **Ordering matters.** Tick a habit off at 23:59 and the sync runs at 00:05: the task has
  aged out. If you delete the reminder before pushing the completion, the completion is
  lost forever. `plan()` emits the `update-notion` *before* the `delete-reminder`, and
  there's a test named after this exact scenario. Don't reorder it.

## Schema quirks of TASK DATA

- The clock time lives in a **separate rich-text column** ("Due Time": `5:00`, `22:00`),
  beside a date-only "Due Date". Read both, or every reminder fires at the default hour and
  "Wake Up at 5 AM" nags at nine. When writing back, write them **back in that same shape**
  — collapsing them into one ISO timestamp would rewrite the schema convention of every
  row touched.
- There's also a `Checkbox` column that exactly mirrors `Status = Done` (452 = 452). It's a
  mirror; `Status` is the real signal.
- `Skipped` sits in Notion's *In progress* group, so it counts as **pending** and will nag.
  That is deliberate — the user chose it. Only `Done` means done.

## Safety invariants — do not weaken these

This mutates a real task list on a timer with nobody watching.

1. **One list only.** Reminders in the list with no link record are never touched.
2. **Empty-result guard.** If Notion returns zero tasks while links exist, *abort*. A
   transient auth failure returning `[]` would otherwise read as "everything was deleted"
   and empty the list. This is the one bug that could actually hurt.
3. **Destructive cap** (25/run). Creates don't count — a first sync of a big database is
   legitimate; mass deletion is not.
4. **Tombstones.** A reminder deleted by hand must stay deleted, or it returns every ten
   minutes forever.

## Layout

- `remindersctl/` — Swift, the only thing that touches EventKit. JSON over stdio.
- `src/merge.ts` — the three-way merge. Pure, no I/O. The brain; start here.
- `src/reconcile.ts` — builds the action plan + the guards. Also pure, so `--dry-run` is
  the same code path as a real run rather than an approximation of it.
- `src/cli.ts` — `setup` | `sync` | `doctor`.

Token lives in the **login Keychain** (`security find-generic-password -s
notion-reminders-sync -w`), never in the repo. Config: `~/.config/notion-reminders-sync/`.
State: `~/.local/state/notion-reminders-sync/`. Logs: `~/Library/Logs/`.

## Tests

- `npm test` — 44 unit tests, pure, instant.
- `NRS_E2E=1 npm run test:e2e` — 7 tests against **real** Notion and **real** Reminders.
  Creates and archives its own throwaway page in a throwaway list; never touches real
  tasks. This is the only thing that can prove the TCC grant and the alarm actually work.
