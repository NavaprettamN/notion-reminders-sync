# Tasks

## Working tree

Clean. Everything committed and pushed to `NavaprettamN/notion-reminders-sync` (private,
branch `master`). The Worker is deployed and running.

## Done

- [x] Cloudflare Worker: 1-min cron, Notion → ntfy push, deployed and live
- [x] Signed **Done ✓** button → Notion write-back (verified on a real iPhone)
- [x] KV dedupe — each task nags exactly once per day
- [x] Today-only window; tasks with no due time fire at 09:00
- [x] Timezone handling (Asia/Kolkata) — 8 unit tests
- [x] Retired the Apple Reminders sync: launchd agent uninstalled, reminders cleared
- [x] Docs: README.md (live system), AGENTS.md (platform traps)

## Not doing (decided)

- [ ] ~~Push undated tasks at 09:00~~ — user declined
- [ ] ~~ntfy scheduled delivery / GitHub Actions cron~~ — rejected, see PLAN.md

## Possible next

- [ ] Delete the retired `src/`, `remindersctl/`, `launchd/`, `test/` Reminders code
- [ ] Move off `ntfy.envs.net` if it proves unreliable (Pushover $5 is the sturdy option)
- [ ] Failure alerting: nothing shouts if the Worker starts erroring. `wrangler tail` and
      the Cloudflare dashboard are the only visibility today.

## Live system — where to look

- Worker: `worker/src/index.ts` · deployed as `notion-nag`
  · https://notion-nag.navaprettam-n214.workers.dev
- Health/preview: `GET /dry-run` shows today's tasks and what it would push right now.
- Logs: `cd worker && npx wrangler tail`
- Secrets live in Cloudflare (`wrangler secret list`), not in the repo: `NOTION_TOKEN`,
  `NTFY_TOPIC`, `SIGNING_SECRET`. The Notion token is also in the macOS login Keychain
  (`security find-generic-password -s notion-reminders-sync -w`).
