import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";

import { loadConfig, readToken } from "../src/config.ts";
import { fetchTasks, makeClient, updateTask } from "../src/notion.ts";
import * as reminders from "../src/reminders.ts";
import { plan } from "../src/reconcile.ts";
import type { Config, Link, State } from "../src/types.ts";

// The real thing: a live Notion database and a live Reminders list. Mocks cannot prove
// the two hard parts of this project — that EventKit actually grants access and attaches
// an alarm, and that Notion's 2025-09-03 data-source API behaves as we think.
//
// Opt in explicitly, because it writes to the real database:
//     NRS_E2E=1 npm run test:e2e
//
// It works on a throwaway page of its own making, in a throwaway Reminders list, and
// archives the page afterwards. It never touches an existing task.

const ENABLED = process.env.NRS_E2E === "1";
const LIST = "Notion Sync E2E";
const TITLE = `e2e probe ${Date.now()}`;
/// Far enough out that the production sync's window (today only) can't see the probe.
const PROBE_DAYS_AHEAD = 30;

describe("end-to-end", { skip: ENABLED ? false : "set NRS_E2E=1 to run (writes to real Notion)" }, () => {
  let client: ReturnType<typeof makeClient>;
  let config: Config;
  let pageId: string;
  let state: State;

  // Everything runs against a scratch list, so a bug here can't reach the real one.
  before(async () => {
    const base = loadConfig();
    // The probe is deliberately due well beyond the production window (today only), so the
    // live launchd sync ignores it entirely. Without this the background job spots the
    // probe, decides it is a real task due today, and puts it in the user's actual
    // reminder list — which it did, exactly once, before this was fixed.
    config = {
      ...base,
      listName: LIST,
      window: { pastDays: 0, futureDays: PROBE_DAYS_AHEAD + 1 },
    };
    client = makeClient(readToken());
    reminders.ensureList(LIST);

    const due = new Date();
    due.setDate(due.getDate() + PROBE_DAYS_AHEAD);
    due.setHours(14, 30, 0, 0);

    const properties: Record<string, any> = {
      [config.properties.title]: { title: [{ text: { content: TITLE } }] },
    };
    if (config.properties.due) {
      const pad = (n: number) => String(n).padStart(2, "0");
      properties[config.properties.due] = {
        date: { start: `${due.getFullYear()}-${pad(due.getMonth() + 1)}-${pad(due.getDate())}` },
      };
    }
    if (config.properties.dueTime) {
      properties[config.properties.dueTime] = { rich_text: [{ text: { content: "14:30" } }] };
    }

    const page: any = await client.pages.create({
      parent: { type: "data_source_id", data_source_id: config.dataSourceId },
      properties,
    });
    pageId = page.id;
    state = { version: 1, links: [], consecutiveFailures: 0 };

    // Notion's query index is eventually consistent: a page that was just created can be
    // missing from the very next data-source query. The live sync doesn't care — the next
    // run picks it up ten minutes later — but a test that assumes otherwise is flaky.
    //
    // Poll with a *filtered* query. Re-reading the whole database here would be 13 paged
    // API calls a go, and fifteen of those is a two-minute timeout, not a test.
    await waitUntil(async () => {
      const found = await client.dataSources.query({
        data_source_id: config.dataSourceId,
        filter: { property: config.properties.title, title: { equals: TITLE } },
        page_size: 1,
      });
      return found.results.some((r) => r.id === pageId);
    }, "the new page never showed up in the data-source query");
  });

  async function waitUntil(condition: () => Promise<boolean>, message: string): Promise<void> {
    for (let attempt = 0; attempt < 20; attempt++) {
      if (await condition()) return;
      await new Promise((resolve) => setTimeout(resolve, 1000));
    }
    throw new Error(`timed out: ${message}`);
  }

  // Always clean up, even if an assertion blew up mid-way. The last test archives the
  // page itself, so archiving again is expected to fail — tidying up is not a test.
  after(async () => {
    try {
      if (pageId) await client.pages.update({ page_id: pageId, archived: true });
    } catch {
      // already archived
    }
    for (const reminder of reminders.listReminders(LIST)) {
      reminders.deleteReminder(reminder.id);
    }
  });

  const syncOnce = async () => {
    const tasks = await fetchTasks(client, config);
    const current = reminders.listReminders(LIST);
    const result = plan(tasks, current, state, config);

    const links: Link[] = [...result.nextLinks];
    for (const action of result.actions) {
      switch (action.kind) {
        case "create-reminder": {
          const created = reminders.createReminder(LIST, action.fields, action.notes);
          links.push({ pageId: action.pageId, reminderId: created.id, base: action.fields, tombstoned: false });
          break;
        }
        case "update-reminder":
          reminders.updateReminder(action.reminderId, action.fields, action.notes);
          break;
        case "update-notion":
          await updateTask(client, config, action.pageId, action.fields, action.which);
          break;
        case "delete-reminder":
          reminders.deleteReminder(action.reminderId);
          break;
        case "tombstone":
          break;
      }
    }
    state = { version: 1, links, consecutiveFailures: 0 };
    return result;
  };

  const probe = () => reminders.listReminders(LIST).find((r) => r.title === TITLE);
  const notionStatus = async (): Promise<string> => {
    const page: any = await client.pages.retrieve({ page_id: pageId });
    const property = page.properties[config.properties.status.name];
    return config.properties.status.type === "checkbox"
      ? String(property.checkbox)
      : (property.status?.name ?? "(none)");
  };

  test("a Notion task becomes a reminder that will actually alarm", async () => {
    await syncOnce();

    const reminder = probe();
    assert.ok(reminder, "the task should have produced a reminder");
    assert.ok(reminder!.due, "it needs a due date");
    // The whole point of the project: a due date with no alarm never notifies.
    assert.equal(reminder!.hasAlarm, true, "a reminder without an alarm never nags");
    assert.match(reminder!.notes ?? "", /notion/i, "it should link back to the Notion page");

    // 14:30 local, from the separate clock-time column.
    assert.equal(new Date(reminder!.due!).getHours(), 14);
    assert.equal(new Date(reminder!.due!).getMinutes(), 30);
  });

  test("running again changes nothing", async () => {
    const result = await syncOnce();
    assert.deepEqual(result.actions, [], "a settled sync must be a no-op, or it ping-pongs forever");
  });

  test("completing the reminder marks the Notion task done", async () => {
    const reminder = probe()!;
    reminders.updateReminder(reminder.id, { ...reminder, done: true }, reminder.notes);

    await syncOnce();

    assert.equal(await notionStatus(), config.properties.status.type === "checkbox" ? "true" : "Done");
  });

  test("un-completing it in Notion un-completes the reminder", async () => {
    await updateTask(client, config, pageId, { title: TITLE, due: null, priority: null, done: false }, ["done"]);

    await syncOnce();

    assert.equal(probe()!.done, false, "Notion is the source of truth and must win");
  });

  test("renaming in Notion renames the reminder", async () => {
    const renamed = `${TITLE} (renamed)`;
    await client.pages.update({
      page_id: pageId,
      properties: { [config.properties.title]: { title: [{ text: { content: renamed } }] } },
    });

    await syncOnce();

    assert.ok(
      reminders.listReminders(LIST).some((r) => r.title === renamed),
      "the rename should have propagated",
    );

    // Put the title back so the remaining tests can still find it.
    await client.pages.update({
      page_id: pageId,
      properties: { [config.properties.title]: { title: [{ text: { content: TITLE } }] } },
    });
    await syncOnce();
  });

  test("deleting the reminder by hand does not resurrect it, and leaves Notion alone", async () => {
    reminders.deleteReminder(probe()!.id);

    await syncOnce(); // tombstones it
    await syncOnce(); // and must NOT bring it back

    assert.equal(probe(), undefined, "a reminder deleted by hand must stay deleted");
    assert.notEqual(await notionStatus(), "Done", "deleting a reminder must not complete the task");
  });

  test("archiving the Notion page removes the reminder", async () => {
    // Undo the tombstone so there's a reminder to remove.
    state = { version: 1, links: [], consecutiveFailures: 0 };
    await syncOnce();
    assert.ok(probe(), "sanity: the reminder is back after the state reset");

    await client.pages.update({ page_id: pageId, archived: true });
    await syncOnce();

    assert.equal(probe(), undefined, "archiving in Notion should take the reminder with it");
  });
});
