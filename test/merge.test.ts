import assert from "node:assert/strict";
import { test } from "node:test";

import { mergeTask } from "../src/merge.ts";
import type { FieldName, Fields } from "../src/types.ts";

const ALL: FieldName[] = ["title", "due", "priority", "done"];

function fields(overrides: Partial<Fields> = {}): Fields {
  return {
    title: "Write the plan",
    due: "2026-07-13T09:00:00.000Z",
    priority: "medium",
    done: false,
    ...overrides,
  };
}

// The four quadrants of the merge, applied to every field we sync. This is the whole
// contract, so it's worth stating it exhaustively rather than sampling it.

const CHANGES: Array<{ field: FieldName; from: Partial<Fields>; to: Partial<Fields> }> = [
  { field: "title", from: { title: "old" }, to: { title: "new" } },
  { field: "due", from: { due: "2026-07-13T09:00:00.000Z" }, to: { due: "2026-07-20T17:30:00.000Z" } },
  { field: "priority", from: { priority: "low" }, to: { priority: "high" } },
  { field: "done", from: { done: false }, to: { done: true } },
];

for (const { field, from, to } of CHANGES) {
  test(`${field}: neither side moved -> no writes`, () => {
    const base = fields(from);
    const out = mergeTask(fields(from), fields(from), base, ALL);

    assert.equal(out.pushToNotion, false);
    assert.equal(out.pushToReminders, false);
    assert.deepEqual(out.conflicts, []);
    assert.deepEqual(out.merged, base);
  });

  test(`${field}: only Reminders moved -> push to Notion`, () => {
    const out = mergeTask(fields(from), fields(to), fields(from), ALL);

    assert.equal(out.pushToNotion, true, "Notion is stale and must be written to");
    assert.equal(out.pushToReminders, false, "the reminder already holds the new value");
    assert.deepEqual(out.conflicts, []);
    assert.equal(out.merged[field], fields(to)[field]);
  });

  test(`${field}: only Notion moved -> push to Reminders`, () => {
    const out = mergeTask(fields(to), fields(from), fields(from), ALL);

    assert.equal(out.pushToReminders, true);
    assert.equal(out.pushToNotion, false);
    assert.deepEqual(out.conflicts, []);
    assert.equal(out.merged[field], fields(to)[field]);
  });

  test(`${field}: both moved apart -> Notion wins, conflict reported`, () => {
    const notionSide = fields(to);
    // Reminders moved too, but somewhere else.
    const remindersSide = fields({
      ...from,
      [field]: field === "done" ? true : "reminders-value",
    } as Partial<Fields>);
    // `done` is boolean: if both moved to `true` they agree, so force a real divergence.
    if (field === "done") remindersSide.done = true;

    const out = mergeTask(notionSide, remindersSide, fields(from), ALL);

    if (field === "done") {
      // Both marked it done: they agree, so this is not a conflict.
      assert.deepEqual(out.conflicts, []);
      assert.equal(out.merged.done, true);
      return;
    }

    assert.deepEqual(out.conflicts, [field], "both sides moved; must be flagged");
    assert.equal(out.merged[field], notionSide[field], "Notion is the source of truth");
    assert.equal(out.pushToReminders, true, "the reminder must be corrected to Notion's value");
  });

  test(`${field}: both moved to the same value -> agreement, no writes`, () => {
    const out = mergeTask(fields(to), fields(to), fields(from), ALL);

    assert.equal(out.pushToNotion, false);
    assert.equal(out.pushToReminders, false);
    assert.deepEqual(out.conflicts, []);
    assert.equal(out.merged[field], fields(to)[field]);
  });
}

// Due dates get their own attention: they're the field most likely to invent phantom
// edits, because the two systems spell and round the same instant differently.

test("due: the same instant spelled differently is not an edit", () => {
  const notion = fields({ due: "2026-07-13T09:00:00.000+00:00" });
  const reminders = fields({ due: "2026-07-13T09:00:00Z" });
  const base = fields({ due: "2026-07-13T09:00:00.000Z" });

  const out = mergeTask(notion, reminders, base, ALL);

  assert.equal(out.pushToNotion, false, "identical instants must not ping-pong writes");
  assert.equal(out.pushToReminders, false);
});

test("due: sub-minute drift is not an edit (Reminders stores minute precision)", () => {
  const notion = fields({ due: "2026-07-13T09:00:42.000Z" });
  const reminders = fields({ due: "2026-07-13T09:00:00.000Z" });
  const base = fields({ due: "2026-07-13T09:00:00.000Z" });

  const out = mergeTask(notion, reminders, base, ALL);

  assert.equal(out.pushToNotion, false);
  assert.equal(out.pushToReminders, false);
});

test("due: clearing a date on one side propagates", () => {
  const out = mergeTask(fields({ due: null }), fields(), fields(), ALL);

  assert.equal(out.pushToReminders, true);
  assert.equal(out.merged.due, null);
});

// Unsynced fields must be inert.

test("a field outside the sync set is never merged or pushed", () => {
  const base = fields({ priority: "low" });
  // Notion has no priority property, so it always reports null; the user set "high"
  // on the reminder. Without excluding the field this reads as an edit to push into a
  // property that doesn't exist.
  const notion = fields({ priority: null });
  const reminders = fields({ priority: "high" });

  const out = mergeTask(notion, reminders, base, ["title", "due", "done"]);

  assert.equal(out.pushToNotion, false);
  assert.equal(out.pushToReminders, false);
  assert.equal(out.merged.priority, "low", "the base value survives untouched");
});

test("independent edits on both sides merge without conflict", () => {
  // Renamed in Notion; rescheduled in Reminders. Both should land.
  const base = fields({ title: "old", due: "2026-07-13T09:00:00.000Z" });
  const notion = fields({ title: "new", due: "2026-07-13T09:00:00.000Z" });
  const reminders = fields({ title: "old", due: "2026-07-20T17:30:00.000Z" });

  const out = mergeTask(notion, reminders, base, ALL);

  assert.deepEqual(out.conflicts, []);
  assert.equal(out.merged.title, "new");
  assert.equal(out.merged.due, "2026-07-20T17:30:00.000Z");
  assert.equal(out.pushToNotion, true, "Notion needs the new due date");
  assert.equal(out.pushToReminders, true, "the reminder needs the new title");
});
