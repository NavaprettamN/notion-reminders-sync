import { appendFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { createInterface } from "node:readline/promises";

import { CONFIG_PATH, LOG_PATH, loadConfig, readToken, saveConfig, writeToken } from "./config.ts";
import { fetchTasks, introspectSchema, makeClient, resolveDataSourceId, updateTask } from "./notion.ts";
import * as reminders from "./reminders.ts";
import { GuardError, guardDestructive, guardEmptyResult, isDestructive, plan } from "./reconcile.ts";
import type { Action } from "./reconcile.ts";
import { acquireLock, loadState, saveState } from "./state.ts";
import type { Config } from "./types.ts";

const args = process.argv.slice(2);
const command = args[0];
const dryRun = args.includes("--dry-run");
const force = args.includes("--force");

function log(message: string): void {
  const line = `${new Date().toISOString()} ${message}`;
  console.log(message);
  try {
    mkdirSync(dirname(LOG_PATH), { recursive: true });
    appendFileSync(LOG_PATH, line + "\n");
  } catch {
    // Logging must never be the reason a sync fails.
  }
}

function describe(action: Action): string {
  switch (action.kind) {
    case "create-reminder":
      return `+ create reminder   "${action.title}"${action.fields.due ? ` (due ${action.fields.due})` : ""}`;
    case "update-reminder":
      return `~ update reminder   "${action.title}" [${action.why}]`;
    case "update-notion":
      return `~ update Notion     "${action.title}" [${action.why}]`;
    case "delete-reminder":
      return `- delete reminder   "${action.title}" [${action.why}]`;
    case "tombstone":
      return `x tombstone         "${action.title}" (deleted by hand; will not return)`;
  }
}

// MARK: - sync

async function sync(): Promise<void> {
  const config = loadConfig();
  const release = acquireLock();
  if (!release) {
    log("another sync is already running; skipping this tick");
    return;
  }

  const state = loadState();

  try {
    const client = makeClient(readToken());
    const tasks = await fetchTasks(client, config);
    const current = reminders.listReminders(config.listName);

    if (!force) guardEmptyResult(tasks, state);

    const result = plan(tasks, current, state, config);
    if (!force) guardDestructive(result.actions, config);

    for (const conflict of result.conflicts) {
      log(`! conflict on "${conflict.title}" (${conflict.fields.join(", ")}) — Notion wins`);
    }

    if (result.actions.length === 0) {
      log(`in sync (${tasks.length} Notion tasks, ${current.length} reminders)`);
      state.consecutiveFailures = 0;
      saveState({ ...state, links: result.nextLinks });
      return;
    }

    if (dryRun) {
      console.log(`\nwould apply ${result.actions.length} action(s):\n`);
      for (const action of result.actions) console.log(describe(action));
      console.log(`\n(dry run — nothing was changed)`);
      return;
    }

    const links = [...result.nextLinks];

    for (const action of result.actions) {
      switch (action.kind) {
        case "create-reminder": {
          const created = reminders.createReminder(config.listName, action.fields, action.notes);
          links.push({
            pageId: action.pageId,
            reminderId: created.id,
            base: action.fields,
            tombstoned: false,
          });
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
          break; // the state change alone is the action
      }
      log(describe(action));
    }

    saveState({ version: 1, links, consecutiveFailures: 0 });
    log(`applied ${result.actions.length} action(s)`);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const failures = state.consecutiveFailures + 1;
    saveState({ ...state, consecutiveFailures: failures });

    log(`FAILED (${failures} in a row): ${message}`);

    // A background sync that quietly stops working is worse than one that breaks loudly,
    // because you keep trusting it. After three strikes, say so where it can't be missed.
    if (failures === 3 && !(error instanceof GuardError)) {
      try {
        reminders.createReminder(
          config.listName,
          { title: "Notion sync is failing — check the logs", due: null, priority: "high", done: false },
          `notion-reminders-sync has failed ${failures} runs in a row.\n\n${message}\n\nLog: ${LOG_PATH}`,
        );
      } catch {
        // If we can't even do that, the log is all we have.
      }
    }
    process.exitCode = 1;
  } finally {
    release();
  }
}

// MARK: - setup

async function setup(): Promise<void> {
  const rl = createInterface({ input: process.stdin, output: process.stdout });

  try {
    console.log("Setting up notion-reminders-sync.\n");

    let token: string;
    try {
      token = readToken();
      console.log("✓ Found a Notion token in the Keychain.");
    } catch {
      token = (await rl.question("Notion integration token (secret_… / ntn_…): ")).trim();
      writeToken(token);
      console.log("✓ Stored the token in the login Keychain.");
    }

    const databaseId = (await rl.question("Notion database id (or URL): ")).trim();
    const id = extractDatabaseId(databaseId);

    const client = makeClient(token);
    const dataSourceId = await resolveDataSourceId(client, id);
    console.log(`✓ Resolved data source ${dataSourceId}`);

    const properties = await introspectSchema(client, dataSourceId);
    console.log("✓ Read the schema:");
    console.log(`    title    -> "${properties.title}"`);
    console.log(`    due      -> ${properties.due ? `"${properties.due}"` : "(none — reminders won't have due dates)"}`);
    console.log(`    time     -> ${properties.dueTime ? `"${properties.dueTime}" (clock time read from text)` : "(none — the default hour is used)"}`);
    console.log(
      `    done     -> "${properties.status.name}" (${properties.status.type}` +
        (properties.status.type === "status" ? `, done = ${properties.status.doneOptions.join(" / ")}` : "") +
        ")",
    );
    console.log(`    priority -> ${properties.priority ? `"${properties.priority.name}"` : "(none)"}`);

    const listAnswer = (await rl.question('\nReminders list name [Notion]: ')).trim();
    const listName = listAnswer || "Notion";

    // A window of 0/0 means "today only". Anything wider drags in history: a habit
    // tracker keeps every un-ticked row forever, and those are records, not chores.
    const pastDays = Number((await rl.question("Remind me about tasks overdue by up to N days [0]: ")).trim() || "0");
    const futureDays = Number((await rl.question("Remind me about tasks due up to N days ahead [0]: ")).trim() || "0");

    const config: Config = {
      databaseId: id,
      dataSourceId,
      listName,
      properties,
      window: { pastDays, futureDays },
      defaultDueHour: 9,
      maxDestructive: 25,
    };
    saveConfig(config);
    console.log(`✓ Wrote ${CONFIG_PATH}`);

    reminders.auth();
    console.log("✓ Reminders access granted.");

    const list = reminders.ensureList(listName);
    console.log(`✓ List "${listName}" ${list.created ? "created" : "already existed"}.`);
    if (!list.syncsToPhone) {
      console.log("  ⚠ This list is local-only — it will NOT reach your iPhone. Move it to iCloud.");
    }

    console.log("\nDry run of the first sync:\n");
  } finally {
    rl.close();
  }

  await sync();
}

function extractDatabaseId(input: string): string {
  const match = input.match(/([0-9a-f]{32})/i);
  if (!match) throw new Error(`couldn't find a database id in "${input}"`);
  const raw = match[1]!;
  return `${raw.slice(0, 8)}-${raw.slice(8, 12)}-${raw.slice(12, 16)}-${raw.slice(16, 20)}-${raw.slice(20)}`;
}

// MARK: - doctor

async function doctor(): Promise<void> {
  const checks: Array<[string, () => Promise<string> | string]> = [
    ["config", () => { loadConfig(); return CONFIG_PATH; }],
    ["Notion token", () => { readToken(); return "found in Keychain"; }],
    ["Reminders access", () => { reminders.auth(); return "granted"; }],
    ["Reminders list", () => {
      const config = loadConfig();
      const list = reminders.ensureList(config.listName);
      return `"${config.listName}"${list.syncsToPhone ? " (syncs to iPhone)" : " (LOCAL ONLY — won't reach your iPhone)"}`;
    }],
    ["Notion database", async () => {
      const config = loadConfig();
      const tasks = await fetchTasks(makeClient(readToken()), config);
      return `${tasks.length} task(s) readable`;
    }],
  ];

  let ok = true;
  for (const [name, check] of checks) {
    try {
      console.log(`✓ ${name}: ${await check()}`);
    } catch (error) {
      ok = false;
      console.log(`✗ ${name}: ${error instanceof Error ? error.message : error}`);
    }
  }
  process.exitCode = ok ? 0 : 1;
}

// MARK: - entry

const commands: Record<string, () => Promise<void>> = { setup, sync, doctor };
const run = command ? commands[command] : undefined;

if (!run) {
  console.error("usage: cli.ts <setup|sync|doctor> [--dry-run] [--force]");
  process.exit(2);
}

await run();
