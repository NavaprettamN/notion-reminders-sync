// Shared vocabulary. Kept separate so `merge.ts` stays free of any I/O import.

export type Priority = "high" | "medium" | "low";

/// The fields that actually participate in the sync. Both sides are projected into
/// this shape before anything is compared, so the merge never has to know whether a
/// value came from Notion or from EventKit.
export type Fields = {
  title: string;
  /// ISO-8601 instant, or null for "no due date". Notion date-only values are
  /// normalised to a concrete instant before they get here — see `defaultDueHour`.
  due: string | null;
  priority: Priority | null;
  done: boolean;
};

export type FieldName = keyof Fields;

/// A Notion task, projected.
export type NotionTask = Fields & {
  pageId: string;
  url: string;
  /// Notion's trash. An archived page means "delete the reminder".
  archived: boolean;
};

/// An Apple reminder, projected.
export type Reminder = Fields & {
  id: string;
  notes: string | null;
  hasAlarm: boolean;
};

/// What the sync remembers between runs: which page maps to which reminder, and the
/// last state both sides agreed on. That agreed snapshot (`base`) is what makes a
/// two-way merge possible at all — without it you can see that the two sides differ
/// but not which one moved.
export type Link = {
  pageId: string;
  reminderId: string;
  base: Fields;
  /// The user deleted this reminder by hand. Never recreate it, and leave Notion be.
  tombstoned: boolean;
};

export type State = {
  version: 1;
  links: Link[];
  /// Consecutive failed runs, used to decide when to shout.
  consecutiveFailures: number;
};

export type StatusMapping =
  | {
      type: "status";
      name: string;
      /// Option names that mean "done" (Notion's "Complete" group).
      doneOptions: string[];
      /// What to write when marking done / undone.
      doneOption: string;
      notDoneOption: string;
    }
  | { type: "checkbox"; name: string };

export type PriorityMapping = {
  name: string;
  /// Notion select-option name for each reminder priority level.
  map: Record<Priority, string>;
};

/// Which tasks are live enough to deserve a reminder, measured in days from today.
///
/// This exists because "sync every pending task" is a trap on a real database: a habit
/// tracker accumulates a year of un-ticked rows, and syncing them all would bury the
/// phone under hundreds of instantly-overdue notifications. A reminder is for something
/// you are meant to do *now*; the rest is history and belongs only in Notion.
export type Window = {
  /// How many days *back* still deserve a nag. 0 = nothing overdue.
  pastDays: number;
  /// How many days *ahead* to pull in. 0 = today only.
  futureDays: number;
};

export type Config = {
  databaseId: string;
  dataSourceId: string;
  listName: string;
  properties: {
    title: string;
    due: string | null;
    /// Some databases keep the clock time in a separate text column ("5:00", "22:00")
    /// beside a date-only due date. Without reading it, every reminder would fire at
    /// the default hour and "Wake Up at 5 AM" would nag at nine.
    dueTime: string | null;
    status: StatusMapping;
    priority: PriorityMapping | null;
  };
  window: Window;
  /// A Notion date with no time still has to fire at *some* point, or it never nags.
  defaultDueHour: number;
  /// Refuse to delete or complete more than this many things in one run.
  maxDestructive: number;
};
