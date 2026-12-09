# Tasks

## Working tree

Clean once this checkpoint is committed. Pushed to `NavaprettamN/notion-reminders-sync`
(private, branch `master`). The Worker is deployed and running the relay.

## Done

- [x] Cloudflare Worker: 1-min cron, Notion → ntfy push, deployed and live
- [x] Signed **Done ✓** button → Notion write-back (verified on a real iPhone)
- [x] KV dedupe — each task nags exactly once per day
- [x] Today-only window; tasks with no due time fire at 09:00
- [x] Timezone handling (Asia/Kolkata) — 8 unit tests
- [x] Retired the Apple Reminders sync: launchd agent uninstalled, reminders cleared
- [x] Docs: README.md (live system), AGENTS.md (platform traps)
- [x] 2026-12-08: iOS banners were missing because `ntfy.envs.net` gives no background
      push. Moved delivery to Worker -> GitHub Action (`push.yml`) -> ntfy.sh. Verified
      with a real task: banner arrived, Done ✓ wrote `Done` back to Notion.

## Not doing (decided)

- [ ] ~~Push undated tasks at 09:00~~ — user declined
- [ ] ~~ntfy scheduled delivery / GitHub Actions cron~~ — rejected, see PLAN.md

## Possible next

- [ ] Delete the retired `src/`, `remindersctl/`, `launchd/`, `test/` Reminders code
- [ ] Delete the stale `NTFY_TOPIC` Worker secret (`npx wrangler secret delete NTFY_TOPIC`)
- [ ] Unsubscribe the old `ntfy.envs.net/notion-nag…` and `ntfy.sh/notion-nag-cbd2…` topics
      in the phone app
- [ ] `nagger/` and `obsidian/relay` still post to `ntfy.envs.net` and have the same
      no-banner problem on iOS
- [ ] Failure alerting: nothing shouts if the Worker starts erroring. `wrangler tail` and
      the Cloudflare dashboard are the only visibility today.

## Live system — where to look

- Worker: `worker/src/index.ts` · deployed as `notion-nag`
  · https://notion-nag.navaprettam-n214.workers.dev
- Health/preview: `GET /dry-run` shows today's tasks and what it would push right now.
- Logs: `cd worker && npx wrangler tail`
- Secrets live in Cloudflare (`wrangler secret list`), not in the repo: `NOTION_TOKEN`,
  `SIGNING_SECRET`, `GH_TOKEN` (the ntfy topic is a GitHub repo secret, `gh secret list`). The Notion token is also in the macOS login Keychain
  (`security find-generic-password -s notion-reminders-sync -w`).
