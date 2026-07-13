import { closeSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, writeFileSync, unlinkSync } from "node:fs";
import { join } from "node:path";

import { STATE_DIR, STATE_PATH } from "./config.ts";
import type { State } from "./types.ts";

const LOCK_PATH = join(STATE_DIR, "sync.lock");

const EMPTY: State = { version: 1, links: [], consecutiveFailures: 0 };

export function loadState(): State {
  if (!existsSync(STATE_PATH)) return structuredClone(EMPTY);
  try {
    const state = JSON.parse(readFileSync(STATE_PATH, "utf8")) as State;
    return { ...structuredClone(EMPTY), ...state };
  } catch {
    // A corrupt state file is recoverable: the Notion page id is stashed in every
    // reminder's notes, so the next run re-links from scratch rather than duplicating.
    console.warn("state file unreadable; starting from empty");
    return structuredClone(EMPTY);
  }
}

/// Write via temp file + rename. rename(2) is atomic, so a crash mid-write leaves the
/// previous state intact rather than a truncated file that loses every link we have.
export function saveState(state: State): void {
  mkdirSync(STATE_DIR, { recursive: true });
  const temp = `${STATE_PATH}.${process.pid}.tmp`;
  writeFileSync(temp, JSON.stringify(state, null, 2) + "\n", "utf8");
  renameSync(temp, STATE_PATH);
}

/// Only one sync may run at a time. launchd will happily fire the next run while a slow
/// one is still going, and two concurrent reconciles would each see a half-applied world
/// and duplicate everything the other is mid-way through creating.
export function acquireLock(): (() => void) | null {
  mkdirSync(STATE_DIR, { recursive: true });
  try {
    // wx: fail if it already exists. Atomic against a racing process.
    const fd = openSync(LOCK_PATH, "wx");
    writeFileSync(fd, String(process.pid));
    closeSync(fd);
  } catch {
    if (isLockStale()) {
      // Previous run was killed (crash, reboot, SIGKILL) and never cleaned up.
      unlinkSync(LOCK_PATH);
      return acquireLock();
    }
    return null;
  }

  return () => {
    try {
      unlinkSync(LOCK_PATH);
    } catch {
      // already gone; nothing to do
    }
  };
}

function isLockStale(): boolean {
  try {
    const pid = Number(readFileSync(LOCK_PATH, "utf8").trim());
    if (!Number.isInteger(pid) || pid <= 0) return true;
    // Signal 0 tests for existence without actually signalling.
    process.kill(pid, 0);
    return false;
  } catch {
    return true;
  }
}
