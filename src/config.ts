import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

import type { Config } from "./types.ts";

const KEYCHAIN_SERVICE = "notion-reminders-sync";

export const CONFIG_DIR = join(homedir(), ".config", "notion-reminders-sync");
export const CONFIG_PATH = join(CONFIG_DIR, "config.json");
export const STATE_DIR = join(homedir(), ".local", "state", "notion-reminders-sync");
export const STATE_PATH = join(STATE_DIR, "state.json");
export const LOG_PATH = join(homedir(), "Library", "Logs", "notion-reminders-sync.log");

export function loadConfig(): Config {
  if (!existsSync(CONFIG_PATH)) {
    throw new Error(`no config at ${CONFIG_PATH} — run \`npm run setup\` first`);
  }
  return JSON.parse(readFileSync(CONFIG_PATH, "utf8")) as Config;
}

export function saveConfig(config: Config): void {
  mkdirSync(CONFIG_DIR, { recursive: true });
  writeFileSync(CONFIG_PATH, JSON.stringify(config, null, 2) + "\n", "utf8");
}

// The Notion token is a bearer credential for everything the integration can see, so it
// lives in the login Keychain rather than a .env file that's one `git add -A` away from
// being published. launchd can still read it: the login keychain is unlocked after login.

export function readToken(): string {
  try {
    const token = execFileSync(
      "security",
      ["find-generic-password", "-s", KEYCHAIN_SERVICE, "-w"],
      { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] },
    ).trim();
    if (!token) throw new Error("empty");
    return token;
  } catch {
    throw new Error(
      `no Notion token in the Keychain. Store it with:\n` +
        `  security add-generic-password -a "$USER" -s ${KEYCHAIN_SERVICE} -w '<token>' -U`,
    );
  }
}

export function writeToken(token: string): void {
  execFileSync(
    "security",
    ["add-generic-password", "-a", process.env.USER ?? "", "-s", KEYCHAIN_SERVICE, "-w", token, "-U"],
    { stdio: "ignore" },
  );
}
