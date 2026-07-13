import assert from "node:assert/strict";
import { test } from "node:test";

import { instantOf, parseClockTime, todayIn } from "../src/index.ts";

const IST = "Asia/Kolkata";

// The worker runs in UTC and the user lives at +05:30. Every one of these would be an
// alarm firing at the wrong hour if it were wrong.

test("a 5:00 habit in Kolkata is 23:30 UTC the previous day", () => {
  // This exact case is why the Mac version showed due=2026-07-13T23:30:00Z for a task
  // dated the 14th. If the worker got this wrong, "Wake Up at 5 AM" would fire at 10:30.
  const instant = instantOf("2026-07-14", 5, 0, IST);
  assert.equal(instant.toISOString(), "2026-07-13T23:30:00.000Z");
});

test("a 22:00 habit in Kolkata is 16:30 UTC the same day", () => {
  assert.equal(instantOf("2026-07-14", 22, 0, IST).toISOString(), "2026-07-14T16:30:00.000Z");
});

test("the 9:30 default lands correctly", () => {
  assert.equal(instantOf("2026-07-14", 9, 30, IST).toISOString(), "2026-07-14T04:00:00.000Z");
});

test("'today' is the user's today, not UTC's", () => {
  // 20:00 UTC on the 13th is already 01:30 on the 14th in Kolkata. A worker naively using
  // UTC would query the wrong day's habits for five and a half hours out of every day.
  const lateUtc = new Date("2026-07-13T20:00:00Z");
  assert.equal(todayIn(IST, lateUtc), "2026-07-14");
  assert.equal(todayIn("UTC", lateUtc), "2026-07-13");
});

test("'today' at the very start of the Kolkata day", () => {
  // 18:31 UTC == 00:01 next day in Kolkata.
  assert.equal(todayIn(IST, new Date("2026-07-13T18:31:00Z")), "2026-07-14");
  // 18:29 UTC is still the previous day there.
  assert.equal(todayIn(IST, new Date("2026-07-13T18:29:00Z")), "2026-07-13");
});

test("a zone with DST is handled at both ends of the year", () => {
  // Not the user's zone, but proves the offset is computed *at the instant*, not assumed.
  const winter = instantOf("2026-01-15", 9, 0, "Europe/London"); // GMT, +0
  const summer = instantOf("2026-07-15", 9, 0, "Europe/London"); // BST, +1
  assert.equal(winter.toISOString(), "2026-01-15T09:00:00.000Z");
  assert.equal(summer.toISOString(), "2026-07-15T08:00:00.000Z");
});

test("clock times parse the way the database writes them", () => {
  assert.deepEqual(parseClockTime("5:00"), { hour: 5, minute: 0 });
  assert.deepEqual(parseClockTime("9:30"), { hour: 9, minute: 30 });
  assert.deepEqual(parseClockTime("22:00"), { hour: 22, minute: 0 });
  assert.deepEqual(parseClockTime(" 8:00 "), { hour: 8, minute: 0 });
  assert.deepEqual(parseClockTime("7"), { hour: 7, minute: 0 });
  assert.deepEqual(parseClockTime("7pm"), { hour: 19, minute: 0 });
  assert.deepEqual(parseClockTime("12am"), { hour: 0, minute: 0 });
});

test("nonsense in the time column falls back rather than guessing", () => {
  assert.equal(parseClockTime("whenever"), null);
  assert.equal(parseClockTime("25:00"), null);
  assert.equal(parseClockTime("9:75"), null);
  assert.equal(parseClockTime(""), null);
});
