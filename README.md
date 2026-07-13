# Notion → Apple Reminders Sync

Keeps a Notion tasks database and one Apple Reminders list in agreement, so tasks nag you
on your Mac and iPhone without being typed twice.

Notion stays the source of truth for *what* to do. Reminders is the alarm that shouts
about it. Tick a reminder off and the Notion task is marked done; change a task in Notion
and the reminder follows.

Runs every 10 minutes as a launchd agent.

## How it works

```
launchd (every 10 min)
   └── src/cli.ts sync ──── @notionhq/client ────> Notion (data-sources API, 2025-09-03)
         │
         └──── JSON over stdio ────> remindersctl (Swift + EventKit)
                                        └──> Reminders ──iCloud──> iPhone
```

Each task's last agreed state is remembered, so the sync can tell *which side* changed
rather than merely that the two differ. If both changed, Notion wins and the conflict is
logged.

## Only today's tasks

A habit tracker accumulates a year of un-ticked rows — 770 of them overdue, in this case.
Those are records, not chores, and turning them into reminders would bury the phone.

So only tasks inside a **window** get a reminder. The default is *today only*
(`window: { pastDays: 0, futureDays: 0 }` in the config). Everything else stays in Notion.
When a task ages out of the window its reminder is retired; the Notion task is untouched.

## Setup

```bash
npm install
npm run build:helper     # builds + signs the Swift helper
npm run setup            # token, database, schema, permission, dry run
./scripts/install.sh     # installs the launchd agent
```

`setup` reads your database schema and works out which properties mean title, due date,
done and priority — including the case where the clock time lives in a separate text
column beside a date-only due date.

The Notion token goes in the **login Keychain**, never in this repo.

## Day to day

```bash
npm run sync -- --dry-run   # show what it would do, change nothing
npm run sync                # run once now
npm run doctor              # check token, permission, list, database
tail -f ~/Library/Logs/notion-reminders-sync.log
```

`--force` overrides the safety guards. You should rarely want it.

## Safety

It edits a real task list on a timer with nobody watching, so:

- It only ever touches **one list**, and only reminders it created. Anything you add to
  that list by hand is left alone.
- If Notion returns **zero tasks** while tasks are linked, it stops. An empty read is what
  a transient auth failure looks like, and acting on it would empty your list.
- More than **25 destructive actions** in one run and it stops and asks for a human.
  Creating reminders doesn't count — a big first sync is legitimate.
- A reminder you **delete by hand stays deleted**. It does not come back every ten
  minutes, and deleting it does not complete the Notion task.

## Tests

```bash
npm test                     # 44 unit tests, pure, instant
NRS_E2E=1 npm run test:e2e   # 7 tests against real Notion + real Reminders
```

The E2E suite is the only thing that can prove the two parts no mock can reach: that macOS
really grants Reminders access, and that reminders really get an alarm attached. It works
on a throwaway page in a throwaway list and cleans up after itself.

See `AGENTS.md` for the platform traps — they are not obvious and they cost real time.
