// Notion -> ntfy nagger.
//
// Runs in Cloudflare, not on a Mac. Apple Reminders has no server API, so the phone gets
// nagged by a push notification instead — with a "Done" button that marks the Notion task
// complete, which keeps the round trip that Reminders gave us.
//
// Two jobs:
//   scheduled()  every minute: push anything whose due time has just arrived
//   fetch()      handles the "Done ✓" button tapped on the phone

export type Env = {
  SENT: KVNamespace;

  NOTION_TOKEN: string;
  NTFY_TOPIC: string;
  SIGNING_SECRET: string;

  NOTION_DATA_SOURCE_ID: string;
  TITLE_PROP: string;
  DUE_DATE_PROP: string;
  DUE_TIME_PROP: string;
  STATUS_PROP: string;
  DONE_OPTION: string;
  TIMEZONE: string;
  DEFAULT_HOUR: string;
  NTFY_SERVER: string;
  PUBLIC_URL: string;
};

const NOTION_VERSION = "2025-09-03";

/// How late is too late. If the worker was down when a habit came due, nagging about it
/// four hours later is worse than useless — it trains you to ignore the thing.
const GRACE_MINUTES = 30;

type Task = {
  pageId: string;
  url: string;
  title: string;
  /// The moment it comes due, as a real instant.
  due: Date;
};

// MARK: - Time
//
// The worker runs in UTC; the user lives in Asia/Kolkata. "Due at 5:00" means 5am *there*,
// so every date calculation has to be done in the user's zone or every habit fires at the
// wrong hour.

/// Minutes that `tz` is offset from UTC at a given instant (handles DST properly).
function offsetMinutes(at: Date, tz: string): number {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: tz,
    hour12: false,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  }).formatToParts(at);

  const get = (type: string) => Number(parts.find((p) => p.type === type)!.value);
  // 24:00 is a legal formatToParts output for midnight; Date.UTC wants 0.
  const hour = get("hour") % 24;

  const asIfUtc = Date.UTC(get("year"), get("month") - 1, get("day"), hour, get("minute"), get("second"));
  return (asIfUtc - at.getTime()) / 60_000;
}

/// Today's calendar date in the user's zone, as "YYYY-MM-DD".
export function todayIn(tz: string, now: Date): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: tz,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(now);
}

/// Turn "2026-07-14" + 5:00 in Asia/Kolkata into the actual instant it happens.
export function instantOf(date: string, hour: number, minute: number, tz: string): Date {
  const [year, month, day] = date.split("-").map(Number);
  const guess = Date.UTC(year!, month! - 1, day!, hour, minute);
  // Correct the guess by the zone's offset *at that moment*.
  return new Date(guess - offsetMinutes(new Date(guess), tz) * 60_000);
}

/// "5:00", "9:30", "22:00" — a 24-hour clock, sometimes with am/pm. Null if unintelligible,
/// so one typo falls back to the default hour instead of firing at some arbitrary time.
export function parseClockTime(text: string): { hour: number; minute: number } | null {
  const match = text.trim().match(/^(\d{1,2})(?::(\d{2}))?\s*(am|pm)?$/i);
  if (!match) return null;

  let hour = Number(match[1]);
  const minute = Number(match[2] ?? 0);
  const meridiem = match[3]?.toLowerCase();
  if (meridiem === "pm" && hour < 12) hour += 12;
  if (meridiem === "am" && hour === 12) hour = 0;

  return hour > 23 || minute > 59 ? null : { hour, minute };
}

// MARK: - Notion

async function notion(env: Env, path: string, init: RequestInit = {}): Promise<any> {
  const response = await fetch(`https://api.notion.com/v1${path}`, {
    ...init,
    headers: {
      Authorization: `Bearer ${env.NOTION_TOKEN}`,
      "Notion-Version": NOTION_VERSION,
      "Content-Type": "application/json",
      ...(init.headers ?? {}),
    },
  });

  if (!response.ok) {
    throw new Error(`notion ${path} -> ${response.status}: ${await response.text()}`);
  }
  return response.json();
}

/// Only today's unfinished tasks, filtered *server-side*.
///
/// This is not an optimisation, it's a requirement: the database holds 1,240 rows and a
/// Worker has a hard CPU budget. Pulling the lot and filtering here would blow it — and
/// would drag in a year of overdue history we have no intention of nagging about.
async function fetchTodaysTasks(env: Env, now: Date): Promise<Task[]> {
  const today = todayIn(env.TIMEZONE, now);
  const defaultHour = Number(env.DEFAULT_HOUR || "9");

  const body = {
    filter: {
      and: [
        { property: env.DUE_DATE_PROP, date: { equals: today } },
        { property: env.STATUS_PROP, status: { does_not_equal: env.DONE_OPTION } },
      ],
    },
    page_size: 100,
  };

  const result = await notion(env, `/data_sources/${env.NOTION_DATA_SOURCE_ID}/query`, {
    method: "POST",
    body: JSON.stringify(body),
  });

  const tasks: Task[] = [];
  for (const page of result.results ?? []) {
    if (page.archived || page.in_trash) continue;

    const title = (page.properties[env.TITLE_PROP]?.title ?? [])
      .map((t: any) => t.plain_text ?? "")
      .join("")
      .trim();
    if (!title) continue;

    const start: string | undefined = page.properties[env.DUE_DATE_PROP]?.date?.start;
    if (!start) continue;

    // The clock time lives in a separate text column beside the date-only due date.
    const timeText = (page.properties[env.DUE_TIME_PROP]?.rich_text ?? [])
      .map((t: any) => t.plain_text ?? "")
      .join("")
      .trim();
    const clock = parseClockTime(timeText);

    const due = start.includes("T")
      ? new Date(start)
      : instantOf(start.slice(0, 10), clock?.hour ?? defaultHour, clock?.minute ?? 0, env.TIMEZONE);

    tasks.push({ pageId: page.id, url: page.url, title, due });
  }
  return tasks;
}

async function markDone(env: Env, pageId: string): Promise<void> {
  await notion(env, `/pages/${pageId}`, {
    method: "PATCH",
    body: JSON.stringify({
      properties: { [env.STATUS_PROP]: { status: { name: env.DONE_OPTION } } },
    }),
  });
}

// MARK: - Signing
//
// The "Done" URL is embedded in a push notification and travels through ntfy's servers, so
// treat it as public. Sign it, or anyone who saw the link could tick off your tasks — and
// worse, could tick off *any* page id they cared to guess.

async function sign(pageId: string, secret: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const signature = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(pageId));
  return [...new Uint8Array(signature)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/// Constant-time compare, so the signature can't be recovered a byte at a time.
function safeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

// MARK: - ntfy

async function push(env: Env, task: Task): Promise<void> {
  const signature = await sign(task.pageId, env.SIGNING_SECRET);
  const doneUrl = `${env.PUBLIC_URL}/done?p=${encodeURIComponent(task.pageId)}&s=${signature}`;

  const when = new Intl.DateTimeFormat("en-GB", {
    timeZone: env.TIMEZONE,
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).format(task.due);

  const response = await fetch(env.NTFY_SERVER, {
    method: "POST",
    body: JSON.stringify({
      topic: env.NTFY_TOPIC,
      title: task.title,
      message: `Due ${when}`,
      tags: ["alarm_clock"],
      priority: 4, // above default: makes it through Focus modes on iOS
      click: task.url, // tapping the body opens the Notion page
      actions: [
        {
          action: "http",
          label: "Done ✓",
          url: doneUrl,
          method: "POST",
          // Dismiss the notification once Notion has accepted it.
          clear: true,
        },
      ],
    }),
  });

  if (!response.ok) {
    throw new Error(`ntfy -> ${response.status}: ${await response.text()}`);
  }
}

// MARK: - The nag itself

export async function nag(env: Env, now: Date, dryRun = false): Promise<string[]> {
  const tasks = await fetchTodaysTasks(env, now);
  const log: string[] = [];

  for (const task of tasks) {
    const dueMs = task.due.getTime();
    const ageMinutes = (now.getTime() - dueMs) / 60_000;

    if (ageMinutes < 0) continue; // not due yet
    if (ageMinutes > GRACE_MINUTES) continue; // too stale to be worth shouting about

    // One nag per task per day. The cron fires every minute; without this it would push
    // the same habit sixty times an hour.
    const key = `sent:${task.pageId}:${todayIn(env.TIMEZONE, now)}`;
    if (await env.SENT.get(key)) continue;

    if (dryRun) {
      log.push(`would push "${task.title}" (due ${task.due.toISOString()})`);
      continue;
    }

    await push(env, task);
    await env.SENT.put(key, "1", { expirationTtl: 60 * 60 * 48 });
    log.push(`pushed "${task.title}"`);
  }

  return log;
}

export default {
  async scheduled(_event: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
    ctx.waitUntil(
      nag(env, new Date()).then((log) => {
        for (const line of log) console.log(line);
      }),
    );
  },

  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);

    if (url.pathname === "/done") {
      const pageId = url.searchParams.get("p");
      const signature = url.searchParams.get("s");
      if (!pageId || !signature) return new Response("missing p or s", { status: 400 });

      const expected = await sign(pageId, env.SIGNING_SECRET);
      if (!safeEqual(signature, expected)) return new Response("bad signature", { status: 403 });

      try {
        await markDone(env, pageId);
        return new Response("Done ✓", { status: 200 });
      } catch (error) {
        return new Response(`failed: ${error}`, { status: 500 });
      }
    }

    // Preview what the next minute would do, without sending anything.
    if (url.pathname === "/dry-run") {
      const log = await nag(env, new Date(), true);
      const tasks = await fetchTodaysTasks(env, new Date());
      return Response.json({
        now: new Date().toISOString(),
        today: todayIn(env.TIMEZONE, new Date()),
        tasksDueToday: tasks.map((t) => ({ title: t.title, due: t.due.toISOString() })),
        wouldPushNow: log,
      });
    }

    // Temporary: works out what the Worker's egress can actually reach.
    if (url.pathname === "/debug-push") {
      const attempts: Record<string, string> = {};
      const probe = async (name: string, run: () => Promise<Response>) => {
        try {
          const response = await run();
          attempts[name] = `${response.status} ${(await response.text()).slice(0, 80)}`;
        } catch (error) {
          attempts[name] = `THREW ${error}`;
        }
      };

      await probe("GET ntfy.sh", () => fetch("https://ntfy.sh/"));
      await probe("POST root json", () =>
        fetch("https://ntfy.sh/", {
          method: "POST",
          body: JSON.stringify({ topic: env.NTFY_TOPIC, title: "debug", message: "root json" }),
        }),
      );
      await probe("POST /topic", () =>
        fetch(`https://ntfy.sh/${env.NTFY_TOPIC}`, {
          method: "POST",
          headers: { Title: "debug" },
          body: "topic url",
        }),
      );
      await probe("GET example.com (egress sanity)", () => fetch("https://example.com/"));
      // Candidate replacements — do they answer a Worker at all?
      await probe("telegram api", () => fetch("https://api.telegram.org/"));
      await probe("pushover api", () => fetch("https://api.pushover.net/1/messages.json", { method: "POST" }));
      await probe("ntfy alt (ntfy.envs.net)", () => fetch("https://ntfy.envs.net/"));

      return Response.json(attempts);
    }

    if (url.pathname === "/health") return new Response("ok");

    return new Response("notion-nag", { status: 404 });
  },
};
