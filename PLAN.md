# Notion → phone nagger

Notion holds the tasks; the phone does the nagging. A task comes due, the phone buzzes,
you tap **Done ✓**, Notion is marked complete. No Mac in the loop.

**Shipped and live.** See `README.md` for how it works and `AGENTS.md` for the traps.

## Current design

Cloudflare Worker (`worker/`), one-minute cron → queries Notion for *today's unfinished
tasks only* → pushes via ntfy when a task's due time arrives → the notification's signed
Done button calls the Worker, which writes back to Notion.

## Decisions made, and why

- **Apple Reminders was abandoned.** The original build (`src/`, `remindersctl/`,
  `launchd/`) worked — two-way sync, 44 tests — but Apple publishes no server API for
  Reminders. EventKit is the only door and it is local to a Mac, so it could never run in
  the cloud. Code retained; nothing runs it.
- **Polling every minute, not ntfy scheduled delivery.** Scheduling pushes in advance
  would let an unpunctual cron work, but a scheduled push cannot be recalled (finishing a
  task early still nags) and tasks added between runs get missed. Polling reads current
  truth. Rejected deliberately — do not reintroduce.
- **Not GitHub Actions.** Its scheduled runs are 10–40 min late and sometimes dropped;
  useless for "nag me at 05:00".
- **A due-date window (today only).** The database is a habit tracker: 770 of its 784
  "pending" tasks are overdue by up to 349 days. Syncing all pending tasks would push
  hundreds of instantly-overdue nags.
- **Tasks with no due *time*** fire at `DEFAULT_HOUR` (09:00). Tasks with no due *date*
  are never pushed — user confirmed this is wanted.

## Open questions

- Delivery goes Worker -> GitHub Action -> ntfy.sh (decided 2026-12-08). `ntfy.envs.net`
  was rejected: it gives no iOS background push. A self-hosted ntfy with
  `upstream-base-url: https://ntfy.sh` was the alternative. If the GitHub dependency
  becomes a problem, Pushover ($5) is reachable from a Worker directly.
- The retired Reminders code could be deleted; kept for now.
