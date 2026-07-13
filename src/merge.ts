import type { FieldName, Fields } from "./types.ts";

// The three-way merge. Pure: no I/O, no clock, no network. Everything hard about
// two-way sync lives here, so everything hard about this project is testable.

export type MergeOutcome = {
  /// The value both sides should end up holding.
  merged: Fields;
  /// True if Notion is now out of date and must be written to.
  pushToNotion: boolean;
  /// True if the reminder is now out of date and must be written to.
  pushToReminders: boolean;
  /// Exactly which fields Notion needs. We write these and nothing else: a date-only
  /// Notion date is normalised to a concrete instant so it can alarm, and blindly
  /// writing every field back would rewrite every such date in the user's database
  /// into a timestamp they never asked for.
  notionFields: FieldName[];
  /// Which fields the reminder needs. (It is rewritten wholesale, so this is advisory.)
  remindersFields: FieldName[];
  /// Fields where *both* sides moved since the last agreement. Notion won; we say so.
  conflicts: FieldName[];
};

/// Two due dates are the same instant even if spelled differently ("...Z" vs "+00:00").
/// Comparing the raw strings would invent changes that never happened and ping-pong
/// writes between the two systems forever.
function sameValue(a: unknown, b: unknown, field: FieldName): boolean {
  if (field === "due") {
    if (a === null || b === null) return a === b;
    const left = Date.parse(a as string);
    const right = Date.parse(b as string);
    if (Number.isNaN(left) || Number.isNaN(right)) return a === b;
    // Reminders stores minute precision; don't let stray seconds read as an edit.
    return Math.floor(left / 60000) === Math.floor(right / 60000);
  }
  return a === b;
}

/**
 * Reconcile one task across both systems.
 *
 * For each field we hold three values: what Notion says now (`notion`), what Reminders
 * says now (`reminders`), and what they last agreed on (`base`). The base is what turns
 * "these disagree" into "this side changed":
 *
 *   - only Reminders moved  -> Reminders wins, push to Notion
 *   - only Notion moved     -> Notion wins, push to Reminders
 *   - both moved            -> Notion wins (it is the source of truth), and we flag it
 *   - neither moved         -> nothing to do
 *
 * `fields` limits the merge to what's actually synced: if the Notion database has no
 * priority property, priority must not be merged at all, or a priority set on the
 * reminder would look like an edit we're obliged to push into a property that does
 * not exist.
 */
export function mergeTask(
  notion: Fields,
  reminders: Fields,
  base: Fields,
  fields: FieldName[],
): MergeOutcome {
  const merged: Fields = { ...base };
  const conflicts: FieldName[] = [];
  const notionFields: FieldName[] = [];
  const remindersFields: FieldName[] = [];

  for (const field of fields) {
    const n = notion[field];
    const r = reminders[field];
    const b = base[field];

    const notionMoved = !sameValue(n, b, field);
    const remindersMoved = !sameValue(r, b, field);

    if (sameValue(n, r, field)) {
      // Already agree — including the case where both were edited to the same value.
      merged[field] = n as never;
    } else if (!notionMoved && remindersMoved) {
      merged[field] = r as never;
      notionFields.push(field);
    } else if (notionMoved && !remindersMoved) {
      merged[field] = n as never;
      remindersFields.push(field);
    } else {
      // Both moved, to different values. Notion is the source of truth.
      merged[field] = n as never;
      remindersFields.push(field);
      conflicts.push(field);
    }
  }

  // Fields we don't sync must survive untouched in the new base, or the next run would
  // read the dropped value as a fresh edit.
  for (const field of Object.keys(base) as FieldName[]) {
    if (!fields.includes(field)) merged[field] = base[field] as never;
  }

  return {
    merged,
    pushToNotion: notionFields.length > 0,
    pushToReminders: remindersFields.length > 0,
    notionFields,
    remindersFields,
    conflicts,
  };
}
