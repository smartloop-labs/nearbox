/**
 * Where tapetum keeps the Luxor sandbox it created: ~/.config/tapetum, not the
 * install folder, so a Homebrew upgrade (which replaces that folder) keeps it.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { homedir } from "node:os";
import { join } from "node:path";

export const STATE_DIR = process.env.TAPETUM_STATE_DIR || join(homedir(), ".config", "tapetum");
export const SESSION_FILE = join(STATE_DIR, "luxor-session.json");

export function ensureStateDir(): void {
  mkdirSync(STATE_DIR, { recursive: true });
}

/** Every sandbox this machine created, so teardown removes only its own. */
export const CREATED_FILE = join(STATE_DIR, "sandboxes.json");

export function createdSandboxes(): string[] {
  try { return existsSync(CREATED_FILE) ? JSON.parse(readFileSync(CREATED_FILE, "utf8")) : []; } catch { return []; }
}

export function recordSandbox(id: string): void {
  ensureStateDir();
  const ids = createdSandboxes();
  if (!ids.includes(id)) writeFileSync(CREATED_FILE, JSON.stringify([...ids, id], null, 2) + "\n");
}

const ADJ = ["amber", "brisk", "calm", "clever", "dusty", "eager", "fuzzy", "gentle", "hazy", "jolly",
  "keen", "lucky", "misty", "nimble", "proud", "quiet", "rapid", "rusty", "sunny", "swift", "tidy", "vivid", "witty", "zesty"];
const NOUN = ["badger", "comet", "falcon", "fern", "gecko", "heron", "koala", "lynx", "maple", "moose", "newt", "otter",
  "panda", "pebble", "quail", "raven", "robin", "salmon", "tiger", "walrus", "willow", "yak", "zebra", "orca"];

/** A fresh sandbox name like "swift-otter-3f2a" (TAPETUM_SANDBOX_NAME overrides). */
export function sandboxName(): string {
  if (process.env.TAPETUM_SANDBOX_NAME) return process.env.TAPETUM_SANDBOX_NAME;
  const b = randomBytes(4);
  return `${ADJ[b[0] % ADJ.length]}-${NOUN[b[1] % NOUN.length]}-${b.subarray(2).toString("hex")}`;
}
