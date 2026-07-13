import assert from "node:assert/strict";
import { test } from "node:test";

import { GuardError, guardDestructive, guardEmptyResult, plan } from "../src/reconcile.ts";
import type { Config, Link, NotionTask, Reminder, State } from "../src/types.ts";

const PAGE = "1f2e3d4c5b6a79808182838485868788";
const PAGE_UUID = "1f2e3d4c-5b6a-7980-8182-838485868788";
const URL = `https://www.notion.so/Ship-the-sync-${PAGE}`;

const config: Config = {
  databaseId: "db",
  dataSourceId: "ds",
  listName: "Notion",
  properties: {
    title: "Name",
    due: "Due",
    dueTime: null,
    status: { type: "status", name: "Status", doneOptions: ["Done"], doneOption: "Done", notDoneOption: "To do" },
    priority: null,
  },
  // Today only, nothing overdue — the shape a daily habit tracker needs.
  window: { pastDays: 0, futureDays: 0 },
  defaultDueHour: 9,
  maxDestructive: 25,
};

// A fixed "now" so these tests don't drift into failure overnight.
const NOW = new Date(2026, 6, 14, 10, 0, 0); // 14 Jul 2026, 10:00 local
const at = (day: number, hour = 9, minute = 0) =>
  new Date(2026, 6, 14 + day, hour, minute, 0).toISOString();

function task(overrides: Partial<NotionTask> = {}): NotionTask {
  return {
    pageId: PAGE_UUID,
    url: URL,
    archived: false,
    title: "Ship the sync",
    due: at(0),
    priority: null,
    done: false,
    ...overrides,
  };
}

function reminder(overrides: Partial<Reminder> = {}): Reminder {
  return {
    id: "REM-1",
    title: "Ship the sync",
    due: at(0),
    priority: null,
    done: false,
    notes: URL,
    hasAlarm: true,
    ...overrides,
  };
}

function state(links: Link[] = []): State {
  return { version: 1, links, consecutiveFailures: 0 };
}

function link(overrides: Partial<Link> = {}): Link {
  return {
    pageId: PAGE_UUID,
    reminderId: "REM-1",
    base: { title: "Ship the sync", due: at(0), priority: null, done: false },
    tombstoned: false,
    ...overrides,
  };
}

test("a new pending Notion task becomes a reminder", () => {
  const result = plan([task()], [], state(), config, NOW);

  assert.equal(result.actions.length, 1);
  assert.equal(result.actions[0]!.kind, "create-reminder");
});

test("an already-done Notion task does not manufacture a reminder", () => {
  const result = plan([task({ done: true })], [], state(), config, NOW);
  assert.deepEqual(result.actions, []);
});

test("completing the reminder marks the Notion task done", () => {
  const result = plan([task()], [reminder({ done: true })], state([link()]), config, NOW);

  const update = result.actions.find((a) => a.kind === "update-notion");
  assert.ok(update, "Notion must be told");
  assert.equal(update!.kind === "update-notion" && update!.fields.done, true);
});

test("archiving the Notion page deletes the reminder", () => {
  const result = plan([task({ archived: true })], [reminder()], state([link()]), config, NOW);

  assert.equal(result.actions.length, 1);
  assert.equal(result.actions[0]!.kind, "delete-reminder");
  assert.equal(result.nextLinks.length, 0, "the link is dropped");
});

// The behaviour the user explicitly chose. Getting this wrong means a deleted reminder
// claws its way back every ten minutes forever.

test("deleting a reminder by hand tombstones it and leaves Notion alone", () => {
  const result = plan([task()], [], state([link()]), config, NOW);

  assert.equal(result.actions.length, 1);
  assert.equal(result.actions[0]!.kind, "tombstone");
  assert.equal(result.nextLinks[0]!.tombstoned, true);

  const touchesNotion = result.actions.some((a) => a.kind === "update-notion");
  assert.equal(touchesNotion, false, "the Notion task stays pending and untouched");
});

test("a tombstoned reminder is never recreated, however many times we run", () => {
  let current = state([link({ tombstoned: true })]);

  for (let i = 0; i < 3; i++) {
    const result = plan([task()], [], current, config, NOW);
    assert.deepEqual(result.actions, [], `run ${i + 1} must do nothing`);
    current = { ...current, links: result.nextLinks };
  }
});

test("reminders we didn't create are never touched", () => {
  const stranger = reminder({ id: "NOT-OURS", title: "Buy milk", notes: null });
  const result = plan([], [stranger], state(), config, NOW);

  assert.deepEqual(result.actions, []);
});

// Self-healing: the backlink in the notes makes a reminder describe its own identity.

test("a lost state file is rebuilt from the backlink instead of duplicating everything", () => {
  // State is empty, but the reminder still carries its Notion URL.
  const result = plan([task()], [reminder()], state(), config, NOW);

  assert.deepEqual(
    result.actions.filter((a) => a.kind === "create-reminder"),
    [],
    "must NOT create a second reminder for a task that already has one",
  );
  assert.equal(result.nextLinks.length, 1, "the link is re-adopted");
  assert.equal(result.nextLinks[0]!.reminderId, "REM-1");
});

// MARK: - The sync window
//
// The real database is a habit tracker holding a year of un-ticked rows: 784 pending, of
// which 770 are overdue by up to 349 days. Syncing "everything pending" would bury the
// phone. These tests pin the behaviour that stops that happening.

test("window: an overdue task never becomes a reminder", () => {
  const yesterday = task({ due: at(-1) });
  const ancient = task({ pageId: "old", due: at(-349) });

  const result = plan([yesterday, ancient], [], state(), config, NOW);

  assert.deepEqual(result.actions, [], "history stays in Notion; it does not nag");
});

test("window: a task due today becomes a reminder", () => {
  const result = plan([task({ due: at(0, 5, 0) })], [], state(), config, NOW);

  assert.equal(result.actions.length, 1);
  assert.equal(result.actions[0]!.kind, "create-reminder");
});

test("window: a task due today at 22:00 still counts as today, even at 10am", () => {
  // Whole *calendar days*, not elapsed hours — otherwise late-evening habits vanish.
  const result = plan([task({ due: at(0, 22, 0) })], [], state(), config, NOW);
  assert.equal(result.actions[0]!.kind, "create-reminder");
});

test("window: tomorrow's task waits until tomorrow", () => {
  const result = plan([task({ due: at(1) })], [], state(), config, NOW);
  assert.deepEqual(result.actions, []);
});

test("window: a task with no due date can never nag, so it is never synced", () => {
  const result = plan([task({ due: null })], [], state(), config, NOW);
  assert.deepEqual(result.actions, []);
});

test("window: yesterday's uncompleted reminder is retired, and Notion is left alone", () => {
  // Midnight rolled over. The habit was never done; Notion keeps saying so.
  const result = plan([task({ due: at(-1) })], [reminder({ due: at(-1) })], state([link({ base: { title: "Ship the sync", due: at(-1), priority: null, done: false } })]), config, NOW);

  assert.equal(result.actions.length, 1);
  assert.equal(result.actions[0]!.kind, "delete-reminder");
  assert.match((result.actions[0] as any).why, /window/);
  assert.equal(
    result.actions.some((a) => a.kind === "update-notion"),
    false,
    "retiring a stale reminder must not mark the task done",
  );
  assert.equal(result.nextLinks.length, 0);
});

// The nastiest ordering bug in the whole system.

test("window: a habit ticked off at 23:59 still reaches Notion when the sync runs at 00:05", () => {
  // The task is now "yesterday" and about to age out — but the user DID complete it.
  const yesterday = task({ due: at(-1) });
  const completed = reminder({ due: at(-1), done: true });
  const base = link({ base: { title: "Ship the sync", due: at(-1), priority: null, done: false } });

  const result = plan([yesterday], [completed], state([base]), config, NOW);

  const notionUpdate = result.actions.findIndex((a) => a.kind === "update-notion");
  const deletion = result.actions.findIndex((a) => a.kind === "delete-reminder");

  assert.notEqual(notionUpdate, -1, "the completion must not be thrown away");
  assert.equal((result.actions[notionUpdate] as any).fields.done, true);
  assert.ok(
    notionUpdate < deletion,
    "Notion must be told BEFORE the reminder is deleted, or the completion is lost forever",
  );
});

// MARK: - Guards

test("guard: an empty Notion result never wipes the reminder list", () => {
  // The exact shape of a transient auth failure: the query succeeds, returns nothing.
  assert.throws(
    () => guardEmptyResult([], state([link()])),
    GuardError,
    "must refuse to interpret an empty read as 'everything was deleted'",
  );
});

test("guard: an empty result is fine when nothing is linked yet", () => {
  assert.doesNotThrow(() => guardEmptyResult([], state()));
});

test("guard: a mass deletion is capped", () => {
  const actions = Array.from({ length: config.maxDestructive + 1 }, (_, i) => ({
    kind: "delete-reminder" as const,
    reminderId: `REM-${i}`,
    pageId: `page-${i}`,
    title: `Task ${i}`,
    why: "archived in Notion",
  }));

  assert.throws(() => guardDestructive(actions, config), GuardError);
  assert.doesNotThrow(() => guardDestructive(actions.slice(0, config.maxDestructive), config));
});

test("guard: bulk *creation* is not destructive and is never capped", () => {
  const actions = Array.from({ length: 50 }, (_, i) => ({
    kind: "create-reminder" as const,
    pageId: `page-${i}`,
    fields: { title: `Task ${i}`, due: null, priority: null, done: false },
    notes: "",
    title: `Task ${i}`,
  }));

  assert.doesNotThrow(() => guardDestructive(actions, config), "first sync of a big database must work");
});
