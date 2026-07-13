import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import type { Fields, Reminder } from "./types.ts";

// A typed front door onto remindersctl. Nothing else in the project knows EventKit exists.

const HELPER = join(
  dirname(dirname(fileURLToPath(import.meta.url))),
  "remindersctl",
  ".build",
  "release",
  "remindersctl",
);

function run(args: string[], input?: unknown): any {
  if (!existsSync(HELPER)) {
    throw new Error(`remindersctl not built at ${HELPER} — run \`npm run build:helper\``);
  }

  let stdout: string;
  try {
    stdout = execFileSync(HELPER, args, {
      encoding: "utf8",
      input: input === undefined ? undefined : JSON.stringify(input),
      stdio: ["pipe", "pipe", "pipe"],
    });
  } catch (error: any) {
    // The helper reports failures as JSON on stderr; surface that rather than a raw
    // non-zero exit, so "access denied" reads as itself instead of "command failed".
    const stderr: string = error.stderr?.toString() ?? "";
    try {
      const parsed = JSON.parse(stderr);
      if (parsed.error) throw new Error(`remindersctl: ${parsed.error}`);
    } catch (parseError) {
      if (parseError instanceof Error && parseError.message.startsWith("remindersctl:")) {
        throw parseError;
      }
    }
    throw new Error(`remindersctl ${args[0]} failed: ${stderr.trim() || error.message}`);
  }

  return stdout.trim() ? JSON.parse(stdout) : null;
}

/// Triggers the permission prompt. Must be answered by a human once; after that the
/// grant is bound to the binary and background runs inherit it.
export function auth(): void {
  run(["auth"]);
}

export function ensureList(listName: string): { created: boolean; syncsToPhone: boolean } {
  return run(["ensure-list", "--list", listName]);
}

export function listReminders(listName: string): Reminder[] {
  const raw: any[] = run(["list", "--list", listName]);
  return raw.map((r) => ({
    id: r.id,
    title: r.title ?? "",
    due: r.due ?? null,
    priority: r.priority ?? null,
    done: Boolean(r.completed),
    notes: r.notes ?? null,
    hasAlarm: Boolean(r.hasAlarm),
  }));
}

export function createReminder(listName: string, fields: Fields, notes: string | null): Reminder {
  const created = run(["create", "--list", listName], toDTO(fields, notes));
  return {
    id: created.id,
    title: created.title,
    due: created.due ?? null,
    priority: created.priority ?? null,
    done: Boolean(created.completed),
    notes: created.notes ?? null,
    hasAlarm: Boolean(created.hasAlarm),
  };
}

export function updateReminder(id: string, fields: Fields, notes: string | null): void {
  run(["update"], { id, ...toDTO(fields, notes) });
}

export function deleteReminder(id: string): void {
  run(["delete", "--id", id]);
}

function toDTO(fields: Fields, notes: string | null) {
  return {
    title: fields.title,
    due: fields.due,
    priority: fields.priority,
    notes,
    completed: fields.done,
  };
}
