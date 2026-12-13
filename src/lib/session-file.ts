/**
 * Where warp keeps the Luxor sandbox it created: ~/.config/warp, not the
 * install folder, so a Homebrew upgrade (which replaces that folder) keeps it.
 */
import { mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export const STATE_DIR = process.env.WARP_STATE_DIR || join(homedir(), ".config", "warp");
export const SESSION_FILE = join(STATE_DIR, "luxor-session.json");

export function ensureStateDir(): void {
  mkdirSync(STATE_DIR, { recursive: true });
}
