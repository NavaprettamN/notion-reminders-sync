import { Client } from "@notionhq/client";

import type { Config, FieldName, Fields, NotionTask, Priority, StatusMapping } from "./types.ts";

// Notion, as of API version 2025-09-03: a database is a container, and the rows live in
// one or more *data sources* underneath it. `/v1/databases/{id}/query` is gone — the SDK
// no longer even exposes `databases.query`. Everything here goes through dataSources.

export function makeClient(token: string): Client {
  return new Client({ auth: token, notionVersion: "2025-09-03" });
}

/// A database id is not a data source id and cannot be used in its place. Resolve one to
/// the other once, at setup, and store it.
export async function resolveDataSourceId(client: Client, databaseId: string): Promise<string> {
  const database = (await client.databases.retrieve({ database_id: databaseId })) as {
    data_sources?: Array<{ id: string; name: string }>;
  };
  const sources = database.data_sources ?? [];

  if (sources.length === 0) {
    throw new Error(
      `database ${databaseId} exposes no data sources — is the integration shared with it?`,
    );
  }
  if (sources.length > 1) {
    const names = sources.map((s) => `${s.name} (${s.id})`).join(", ");
    throw new Error(`database ${databaseId} has multiple data sources; pick one: ${names}`);
  }
  return sources[0]!.id;
}

// MARK: - Reading

type NotionPage = {
  id: string;
  url: string;
  archived: boolean;
  in_trash?: boolean;
  properties: Record<string, any>;
};

/// Every non-archived row. At personal-task volume this is one or two API calls, and a
/// full read each run is self-healing in a way an incremental cursor is not: there is no
/// "since" bookmark to drift, corrupt, or miss an edit behind.
export async function fetchTasks(client: Client, config: Config): Promise<NotionTask[]> {
  const tasks: NotionTask[] = [];
  let cursor: string | undefined;

  do {
    const response = await client.dataSources.query({
      data_source_id: config.dataSourceId,
      start_cursor: cursor,
      page_size: 100,
    });

    for (const result of response.results) {
      const page = result as unknown as NotionPage;
      if (!page.properties) continue; // not a page (shouldn't happen, but don't crash on it)
      tasks.push(projectPage(page, config));
    }

    cursor = response.has_more ? (response.next_cursor ?? undefined) : undefined;
  } while (cursor);

  return tasks;
}

function projectPage(page: NotionPage, config: Config): NotionTask {
  const props = config.properties;
  return {
    pageId: page.id,
    url: page.url,
    archived: Boolean(page.archived || page.in_trash),
    title: readTitle(page.properties[props.title]),
    due: readDue(page, config),
    priority: props.priority ? readPriority(page.properties[props.priority.name], props.priority) : null,
    done: readDone(page.properties[props.status.name], props.status),
  };
}

function readTitle(property: any): string {
  const parts = property?.title ?? [];
  return parts.map((p: any) => p.plain_text ?? "").join("").trim();
}

function readRichText(property: any): string {
  return (property?.rich_text ?? []).map((p: any) => p.plain_text ?? "").join("").trim();
}

/// "5:00" / "9:30" / "22:00" — a 24-hour clock, sometimes with an am/pm suffix. Returns
/// null rather than guessing if it can't make sense of the text, so a typo in one row
/// falls back to the default hour instead of firing an alarm at some arbitrary time.
export function parseClockTime(text: string): { hour: number; minute: number } | null {
  const match = text.trim().match(/^(\d{1,2})(?::(\d{2}))?\s*(am|pm)?$/i);
  if (!match) return null;

  let hour = Number(match[1]);
  const minute = Number(match[2] ?? 0);
  const meridiem = match[3]?.toLowerCase();

  if (meridiem === "pm" && hour < 12) hour += 12;
  if (meridiem === "am" && hour === 12) hour = 0;

  if (hour > 23 || minute > 59) return null;
  return { hour, minute };
}

/// Notion dates come in two flavours: a bare "2026-07-13" and a full instant. A bare date
/// has no time, and a reminder with no time never fires — so it is pinned to a concrete
/// hour, taken from the separate time column when the database has one, and from
/// `defaultDueHour` otherwise. This normalisation runs on every read, so the value is
/// stable across runs and never reads as a spurious edit.
function readDue(page: NotionPage, config: Config): string | null {
  const props = config.properties;
  if (!props.due) return null;

  const start: string | undefined = page.properties[props.due]?.date?.start;
  if (!start) return null;

  // The date property carries its own time: trust it and ignore the text column.
  if (start.includes("T")) return new Date(start).toISOString();

  const clock = props.dueTime ? parseClockTime(readRichText(page.properties[props.dueTime])) : null;
  const [year, month, day] = start.split("-").map(Number);

  // Local time, deliberately: a task due "Monday at 5:00" means 5am where the user is.
  return new Date(
    year!,
    month! - 1,
    day!,
    clock?.hour ?? config.defaultDueHour,
    clock?.minute ?? 0,
    0,
    0,
  ).toISOString();
}

function readPriority(property: any, mapping: NonNullable<Config["properties"]["priority"]>): Priority | null {
  const name: string | undefined = property?.select?.name ?? property?.status?.name;
  if (!name) return null;

  for (const level of ["high", "medium", "low"] as Priority[]) {
    if (mapping.map[level]?.toLowerCase() === name.toLowerCase()) return level;
  }
  return null;
}

function readDone(property: any, mapping: StatusMapping): boolean {
  if (mapping.type === "checkbox") return Boolean(property?.checkbox);
  const name: string | undefined = property?.status?.name;
  if (!name) return false;
  return mapping.doneOptions.some((option) => option.toLowerCase() === name.toLowerCase());
}

// MARK: - Writing

/// Writes back *only* the fields the merge asked for. Writing the full set would push
/// our normalised 09:00 instant into every date-only Notion date on the very first sync.
export async function updateTask(
  client: Client,
  config: Config,
  pageId: string,
  fields: Fields,
  which: FieldName[],
): Promise<void> {
  const props = config.properties;
  const properties: Record<string, any> = {};

  for (const field of which) {
    switch (field) {
      case "title":
        properties[props.title] = { title: [{ text: { content: fields.title } }] };
        break;

      case "due":
        if (!props.due) break;
        if (!fields.due) {
          properties[props.due] = { date: null };
          if (props.dueTime) properties[props.dueTime] = { rich_text: [] };
          break;
        }
        if (props.dueTime) {
          // Write it back the way the database stores it — a date-only column plus a
          // separate clock-time text column. Collapsing that into one ISO timestamp
          // would quietly rewrite the schema convention of every row we touch.
          const local = new Date(fields.due);
          properties[props.due] = { date: { start: localDateString(local) } };
          properties[props.dueTime] = {
            rich_text: [{ text: { content: localClockString(local) } }],
          };
        } else {
          properties[props.due] = { date: { start: fields.due } };
        }
        break;

      case "priority":
        if (props.priority) {
          const option = fields.priority ? props.priority.map[fields.priority] : null;
          properties[props.priority.name] = { select: option ? { name: option } : null };
        }
        break;

      case "done":
        if (props.status.type === "checkbox") {
          properties[props.status.name] = { checkbox: fields.done };
        } else {
          const option = fields.done ? props.status.doneOption : props.status.notDoneOption;
          properties[props.status.name] = { status: { name: option } };
        }
        break;
    }
  }

  if (Object.keys(properties).length === 0) return;
  await client.pages.update({ page_id: pageId, properties });
}

/// Local calendar day, not UTC: `toISOString()` on a 22:00 local due date would roll it
/// over to the next day for anyone east of Greenwich.
function localDateString(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

function localClockString(date: Date): string {
  return `${date.getHours()}:${String(date.getMinutes()).padStart(2, "0")}`;
}

// MARK: - Schema introspection (setup)

/// Works out the property mapping by *type* rather than by name, so it adapts to whatever
/// the user's database actually looks like instead of demanding they rename columns.
export async function introspectSchema(
  client: Client,
  dataSourceId: string,
): Promise<Config["properties"]> {
  const source = (await client.dataSources.retrieve({ data_source_id: dataSourceId })) as {
    properties: Record<string, any>;
  };
  const entries = Object.entries(source.properties);

  const titleEntry = entries.find(([, p]) => p.type === "title");
  if (!titleEntry) throw new Error("the data source has no title property");

  const dateEntry = entries.find(([, p]) => p.type === "date");

  // A text column sitting next to the date, holding the clock time ("5:00", "22:00").
  // Only meaningful if there's a date to attach it to.
  const dueTimeEntry = dateEntry
    ? entries.find(([name, p]) => p.type === "rich_text" && /time/i.test(name))
    : undefined;

  // Prefer a real status property; fall back to a checkbox.
  const statusEntry = entries.find(([, p]) => p.type === "status");
  const checkboxEntry = entries.find(([, p]) => p.type === "checkbox");

  let status: StatusMapping;
  if (statusEntry) {
    const [name, property] = statusEntry;
    // A status property groups its options into To-do / In progress / Complete. Read the
    // "Complete" group rather than guessing which option names mean finished.
    const groups: Array<{ name: string; option_ids: string[] }> = property.status?.groups ?? [];
    const options: Array<{ id: string; name: string }> = property.status?.options ?? [];
    const byId = new Map(options.map((o) => [o.id, o.name]));

    const completeGroup = groups.find((g) => g.name.toLowerCase() === "complete");
    const todoGroup = groups.find((g) => g.name.toLowerCase() === "to-do");

    const doneOptions = (completeGroup?.option_ids ?? []).map((id) => byId.get(id)!).filter(Boolean);
    const notDoneOptions = (todoGroup?.option_ids ?? []).map((id) => byId.get(id)!).filter(Boolean);

    if (doneOptions.length === 0) {
      throw new Error(`status property "${name}" has no options in its Complete group`);
    }
    status = {
      type: "status",
      name,
      doneOptions,
      doneOption: doneOptions[0]!,
      notDoneOption: notDoneOptions[0] ?? options[0]!.name,
    };
  } else if (checkboxEntry) {
    status = { type: "checkbox", name: checkboxEntry[0] };
  } else {
    throw new Error("the data source has neither a status nor a checkbox property");
  }

  // Priority is optional: only wire it up if a select property plausibly is one.
  const priorityEntry = entries.find(
    ([name, p]) => p.type === "select" && name.toLowerCase().includes("priorit"),
  );
  let priority: Config["properties"]["priority"] = null;
  if (priorityEntry) {
    const [name, property] = priorityEntry;
    const options: Array<{ name: string }> = property.select?.options ?? [];
    const find = (needle: string) =>
      options.find((o) => o.name.toLowerCase().includes(needle))?.name;

    const high = find("high");
    const medium = find("med");
    const low = find("low");
    // Not every database offers all three levels; map what exists and fall back for the
    // rest, rather than refusing to sync priority at all because there's no "Low".
    if (high || medium || low) {
      const fallback = high ?? medium ?? low!;
      priority = {
        name,
        map: { high: high ?? fallback, medium: medium ?? fallback, low: low ?? fallback },
      };
    }
  }

  return {
    title: titleEntry[0],
    due: dateEntry?.[0] ?? null,
    dueTime: dueTimeEntry?.[0] ?? null,
    status,
    priority,
  };
}
