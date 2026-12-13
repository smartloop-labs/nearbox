/**
 * Where nearbox keeps the Luxor sandbox it created: ~/.config/nearbox, not the
 * install folder, so a Homebrew upgrade (which replaces that folder) keeps it.
 */
import { mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export const STATE_DIR = process.env.NEARBOX_STATE_DIR || join(homedir(), ".config", "nearbox");
export const SESSION_FILE = join(STATE_DIR, "luxor-session.json");

export function ensureStateDir(): void {
  mkdirSync(STATE_DIR, { recursive: true });
}
