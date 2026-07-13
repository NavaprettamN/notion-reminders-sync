import { mergeTask } from "./merge.ts";
import type { Config, FieldName, Fields, Link, NotionTask, Reminder, State } from "./types.ts";

// Turns "what Notion says" + "what Reminders says" + "what they last agreed on" into a
// list of actions. Pure: no network, no writes. The guards below therefore get to inspect
// the entire plan *before* a single byte of the user's data is touched, and --dry-run is
// the exact same code path as a real run rather than a hopeful approximation of it.

export type Action =
  | { kind: "create-reminder"; pageId: string; fields: Fields; notes: string; title: string }
  | { kind: "update-reminder"; reminderId: string; pageId: string; fields: Fields; notes: string; title: string; why: string }
  | { kind: "update-notion"; pageId: string; fields: Fields; which: FieldName[]; title: string; why: string }
  | { kind: "delete-reminder"; reminderId: string; pageId: string; title: string; why: string }
  | { kind: "tombstone"; pageId: string; title: string };

export type Plan = {
  actions: Action[];
  nextLinks: Link[];
  conflicts: Array<{ title: string; fields: FieldName[] }>;
};

/// An action counts as destructive if it removes a reminder or marks something finished.
/// These are the only things that can lose work, so these are the ones we cap.
export function isDestructive(action: Action): boolean {
  if (action.kind === "delete-reminder") return true;
  if (action.kind === "update-reminder" || action.kind === "update-notion") {
    return action.fields.done;
  }
  return false;
}

function syncedFields(config: Config): FieldName[] {
  const fields: FieldName[] = ["title", "done"];
  if (config.properties.due) fields.push("due");
  if (config.properties.priority) fields.push("priority");
  return fields;
}

/// Whole days between two instants, by *local calendar day* — not by elapsed hours.
/// A task due tonight at 22:00 and one due this morning at 05:00 are both "today".
function daysFromToday(due: string, now: Date): number {
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const date = new Date(due);
  const day = new Date(date.getFullYear(), date.getMonth(), date.getDate());
  return Math.round((day.getTime() - today.getTime()) / 86_400_000);
}

/// Is this task live enough to deserve a reminder?
///
/// A task with no due date can never nag, so it is never eligible. Everything outside the
/// window is history (or not yet our problem) and stays in Notion only.
export function inWindow(task: NotionTask, config: Config, now: Date): boolean {
  if (!task.due) return false;
  const days = daysFromToday(task.due, now);
  return days >= -config.window.pastDays && days <= config.window.futureDays;
}

function toFields(source: NotionTask | Reminder): Fields {
  return { title: source.title, due: source.due, priority: source.priority, done: source.done };
}

/// Notion page ids appear (dash-stripped) at the end of a page URL. Because we stash that
/// URL in every reminder's notes, a reminder is self-describing: if the local state file
/// is lost or corrupted, links are rebuilt from the reminders themselves instead of
/// duplicating every task in the database.
function pageIdFromNotes(notes: string | null): string | null {
  if (!notes) return null;
  const match = notes.match(/([0-9a-f]{32})/i);
  return match ? match[1]!.toLowerCase() : null;
}

const normaliseId = (id: string) => id.replace(/-/g, "").toLowerCase();

export function plan(
  tasks: NotionTask[],
  reminders: Reminder[],
  state: State,
  config: Config,
  now: Date = new Date(),
): Plan {
  const fields = syncedFields(config);

  const tasksById = new Map(tasks.map((t) => [normaliseId(t.pageId), t]));
  const remindersById = new Map(reminders.map((r) => [r.id, r]));

  // Rebuild any links the state file lost, using the backlink in the reminder's notes.
  const linkByPage = new Map<string, Link>();
  for (const link of state.links) linkByPage.set(normaliseId(link.pageId), link);

  const claimed = new Set(state.links.map((l) => l.reminderId));
  for (const reminder of reminders) {
    const pageId = pageIdFromNotes(reminder.notes);
    if (!pageId || claimed.has(reminder.id) || linkByPage.has(pageId)) continue;
    const task = tasksById.get(pageId);
    if (!task) continue;
    // Adopt it, treating the current reminder as the agreed base: we have no idea which
    // side moved while we had amnesia, so claim nothing changed and let the next edit win.
    linkByPage.set(pageId, {
      pageId: task.pageId,
      reminderId: reminder.id,
      base: toFields(reminder),
      tombstoned: false,
    });
  }

  const actions: Action[] = [];
  const conflicts: Plan["conflicts"] = [];
  const nextLinks: Link[] = [];

  // 1. Everything we already know about.
  for (const link of linkByPage.values()) {
    const task = tasksById.get(normaliseId(link.pageId));
    const reminder = link.tombstoned ? undefined : remindersById.get(link.reminderId);

    // The page is gone from Notion, or binned. Take the reminder with it.
    if (!task || task.archived) {
      if (reminder) {
        actions.push({
          kind: "delete-reminder",
          reminderId: link.reminderId,
          pageId: link.pageId,
          title: link.base.title,
          why: task ? "archived in Notion" : "deleted from Notion",
        });
      }
      continue; // drop the link entirely
    }

    // The task has aged out of the window (yesterday's habit, once midnight passes).
    // Retire the reminder so the list doesn't silt up — Notion keeps the record.
    if (!inWindow(task, config, now)) {
      if (reminder) {
        // Careful: tick a habit off at 23:59 and the next sync runs at 00:05, by which
        // time the task is out of the window. Deleting first would throw the completion
        // away and Notion would never learn you did it. Push it, *then* retire.
        if (reminder.done && !link.base.done) {
          actions.push({
            kind: "update-notion",
            pageId: link.pageId,
            fields: { ...toFields(reminder), title: link.base.title },
            which: ["done"],
            title: link.base.title,
            why: "completed just before it aged out",
          });
        }
        actions.push({
          kind: "delete-reminder",
          reminderId: link.reminderId,
          pageId: link.pageId,
          title: link.base.title,
          why: "no longer inside the sync window",
        });
      }
      continue; // drop the link
    }

    if (link.tombstoned) {
      // The user deleted this reminder by hand and meant it. Never bring it back.
      // Once the task is finished in Notion the tombstone has no more work to do.
      if (!task.done) nextLinks.push(link);
      continue;
    }

    // The reminder vanished and we didn't do it. That's the user deleting it.
    if (!reminder) {
      actions.push({ kind: "tombstone", pageId: link.pageId, title: link.base.title });
      nextLinks.push({ ...link, tombstoned: true });
      continue;
    }

    const outcome = mergeTask(toFields(task), toFields(reminder), link.base, fields);
    const notes = task.url;

    if (outcome.conflicts.length > 0) {
      conflicts.push({ title: outcome.merged.title, fields: outcome.conflicts });
    }

    if (outcome.pushToReminders || reminder.notes !== notes) {
      actions.push({
        kind: "update-reminder",
        reminderId: reminder.id,
        pageId: link.pageId,
        fields: outcome.merged,
        notes,
        title: outcome.merged.title,
        why: outcome.remindersFields.join(", ") || "backlink",
      });
    }

    if (outcome.pushToNotion) {
      actions.push({
        kind: "update-notion",
        pageId: link.pageId,
        fields: outcome.merged,
        which: outcome.notionFields,
        title: outcome.merged.title,
        why: outcome.notionFields.join(", "),
      });
    }

    nextLinks.push({ ...link, base: outcome.merged });
  }

  // 2. Notion tasks we've never seen. Pending ones inside the window get a reminder;
  //    finished ones don't (no point manufacturing a reminder to tick off in the same
  //    run), and neither does the year of overdue history sitting behind the window.
  for (const task of tasks) {
    if (linkByPage.has(normaliseId(task.pageId))) continue;
    if (task.archived || task.done) continue;
    if (!inWindow(task, config, now)) continue;

    actions.push({
      kind: "create-reminder",
      pageId: task.pageId,
      fields: toFields(task),
      notes: task.url,
      title: task.title,
    });
  }

  // 3. Reminders in the list that aren't ours are left strictly alone.

  return { actions, nextLinks, conflicts };
}

// MARK: - Guards

export class GuardError extends Error {}

/// The failure that would actually hurt: a transient auth error or API blip returns zero
/// pages, the reconcile reads that as "every task was deleted", and it cheerfully empties
/// the user's reminder list. An empty database is indistinguishable from a broken read,
/// so we refuse to act on it while we still hold links.
export function guardEmptyResult(tasks: NotionTask[], state: State): void {
  const active = state.links.filter((l) => !l.tombstoned).length;
  if (tasks.length === 0 && active > 0) {
    throw new GuardError(
      `Notion returned 0 tasks but ${active} are linked. Refusing to delete them — ` +
        `this looks like an API or auth failure, not an empty database. ` +
        `If the database really is empty, re-run with --force.`,
    );
  }
}

/// A backstop for whatever we failed to imagine. If one run wants to destroy a lot at
/// once, something is wrong; stop and let a human look.
export function guardDestructive(actions: Action[], config: Config): void {
  const destructive = actions.filter(isDestructive);
  if (destructive.length > config.maxDestructive) {
    const sample = destructive.slice(0, 5).map((a) => `  - ${a.kind}: ${a.title}`).join("\n");
    throw new GuardError(
      `${destructive.length} destructive actions in one run (cap is ${config.maxDestructive}).\n` +
        `${sample}\n  ...\nRefusing. Re-run with --force if this is genuinely intended.`,
    );
  }
}
