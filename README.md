# Notion → phone nagger

Reads a Notion tasks database every minute and pushes a notification to your phone the
moment a task comes due. Tap **Done ✓** on the notification and the Notion task is marked
complete. Runs entirely in Cloudflare — no Mac, no always-on machine.

```
Cloudflare cron (every minute)
   └── worker ──> Notion (data-sources API, 2025-09-03)
         └──────> ntfy ──> iPhone
                            └── tap "Done ✓" ──> worker /done ──> Notion ✓
```

## Only today, only when due

The database is a habit tracker with ~1,240 rows and a year of history — 770 of its
"pending" tasks are overdue by up to 349 days. Those are records, not chores.

So the worker asks Notion for **today's unfinished tasks only** (a single server-side
filtered query, not a scan of 1,240 rows — a Worker has a hard CPU budget), and pushes a
task only when its due time has actually arrived. A task nags **once**; a KV marker stops
the one-minute cron from pushing it sixty times an hour.

Nothing more than 30 minutes late is pushed at all. If the worker were down when a habit
came due, shouting about it hours later only teaches you to ignore it.

## The due time lives in two columns

Tasks store a date-only "Due Date" plus a **separate text column** "Due Time" (`5:00`,
`22:00` — a 24-hour clock). Both are read and combined **in Asia/Kolkata**, not UTC:
"Wake Up at 5 AM" on the 14th is `2026-07-13T23:30:00Z`. Get this wrong and every alarm
fires at the wrong hour. Tasks with no time default to 09:00.

## Setup

```bash
cd worker
npm install
npx wrangler kv namespace create SENT        # put the id in wrangler.toml
npx wrangler secret put NOTION_TOKEN
npx wrangler secret put NTFY_TOPIC
npx wrangler secret put SIGNING_SECRET       # any long random string
npx wrangler deploy
```

On the phone: install **ntfy**, subscribe to your topic, and set the server to the one in
`NTFY_SERVER` (see the warning below).

```bash
npm test                                      # timezone + clock parsing
curl https://<worker>/dry-run                 # what it sees and would push, changes nothing
npx wrangler tail                             # live logs
```

## ⚠️ ntfy.sh does not work from Cloudflare

**Cloudflare Workers cannot reach `ntfy.sh`.** Every request — even a plain `GET /` —
times out with a `522`, while the same request from a laptop or a GitHub runner succeeds
in under a second. ntfy.sh appears to block Cloudflare's egress.

Hence `NTFY_SERVER = https://ntfy.envs.net`, a different public ntfy server, which
Cloudflare reaches fine. The ntfy iOS app talks to any server — set the server per topic
when you subscribe. **Background push delivery on iOS was verified on a real phone**, with
the app fully closed; don't swap servers without re-testing that, because a server that
doesn't forward to Apple's push service will deliver only when you open the app, which is
useless for a 5am alarm.

Verified reachable from a Worker, if this one ever dies: Pushcut, Pushover, Telegram,
Discord, Alertzy. Verified *un*reachable: ntfy.sh.

## Security

The **Done ✓** button's URL rides through a public push server, so treat it as public. It
is HMAC-signed (`SIGNING_SECRET`): a forged or missing signature is rejected (403/400), so
seeing the link doesn't let anyone tick off your tasks — or guess at other page ids.

The ntfy topic name is itself a secret: anyone who knows it can read your notifications.
It's a Cloudflare secret, not in this repo.

## The Apple Reminders version (retired)

`src/`, `remindersctl/`, `launchd/` are the original: a Swift EventKit helper plus a
two-way sync that ran on the Mac via launchd. It worked — 51 tests, real bidirectional
sync — but Reminders only exists on a Mac you own, so it couldn't move to the cloud.
Apple publishes no server API for Reminders; EventKit is the only door and it's local.

The code is kept because it's sound and the platform notes in `AGENTS.md` are hard-won.
Nothing runs it any more; the launchd agent is uninstalled.
