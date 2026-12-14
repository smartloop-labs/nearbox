// Conversations stay on this computer, and the local engine stands in for
// the cloud one when it can't be reached.
//
// A conversation is the project's own: .docent/conversations/<session>.jsonl
// in the folder docent works in, as a local agent keeps it. The cloud agent
// keeps its copy in the sandbox, so the proxy copies it in before a turn
// (when this computer's copy is longer: the session went on locally) and out
// after the turn. A stop, a down or a handoff then loses nothing.
//
// When the cloud agent doesn't answer, the proxy hands the request to the
// local engine (`docent agent start` brings it up), which reads the same
// .docent/conversations and carries the session on.

import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

/** The conversation a chat request belongs to. */
export interface Turn {
  session: string;
  dir: string;
}

const SESSION_RE = /^[A-Za-z0-9_-]{1,128}$/;

/** The turn a request body names (a chat with `session_id` and `conversation_dir`), if any. */
export function turnOf(path: string, body: Uint8Array): Turn | null {
  if (!/^\/v1\/chat\/completions(\?|$)/.test(path) || body.length === 0) return null;
  let j: { session_id?: unknown; conversation_dir?: unknown };
  try {
    j = JSON.parse(new TextDecoder().decode(body));
  } catch {
    return null;
  }
  const session = typeof j.session_id === "string" ? j.session_id : "";
  const dir = typeof j.conversation_dir === "string" ? j.conversation_dir : "";
  if (!SESSION_RE.test(session)) return null;
  if (!/[\\/]\.docent[\\/]conversations$/.test(dir) || dir.split(/[\\/]/).includes("..")) return null;
  return { session, dir };
}

/** Lines in a conversation (one message a line). */
export function lineCount(text: string): number {
  return text.split("\n").filter((l) => l.trim() !== "").length;
}

function localFile(t: Turn): string {
  return join(t.dir, `${t.session}.jsonl`);
}

function readLocal(t: Turn): string | null {
  try {
    return readFileSync(localFile(t), "utf8");
  } catch {
    return null;
  }
}

/** What the conversation sync needs of the API: a raw call. */
export type Raw = (method: string, path: string, body?: string, type?: string) => Promise<Response>;
type Say = (line: string) => void;

/** Keeps conversations in step between this computer and the cloud agent. */
export class ConversationSync {
  /** Lines both sides were last seen to have, by session. */
  private readonly synced = new Map<string, number>();

  constructor(
    private readonly raw: Raw,
    private readonly say: Say = () => {},
  ) {}

  private query(t: Turn): string {
    return `/v1/sandbox/conversation?session=${encodeURIComponent(t.session)}&dir=${encodeURIComponent(t.dir)}`;
  }

  /** Before a turn: give the cloud agent this computer's copy when it's longer. */
  async before(t: Turn): Promise<void> {
    const text = readLocal(t);
    if (text === null) return;
    const lines = lineCount(text);
    if (lines <= (this.synced.get(t.session) ?? 0)) return;
    try {
      const r = await this.raw("PUT", this.query(t), text, "application/x-ndjson");
      // 409: the cloud's copy is as long or longer; either way they agree.
      if (r.ok || r.status === 409) this.synced.set(t.session, lines);
      else this.say(`conversation ${t.session}: couldn't copy it to your sandbox (HTTP ${r.status})`);
    } catch (e) {
      this.say(`conversation ${t.session}: couldn't copy it to your sandbox (${(e as Error).message})`);
    }
  }

  /** After a turn: bring the cloud agent's copy home, when it's at least as long. */
  async after(t: Turn): Promise<void> {
    try {
      const r = await this.raw("GET", this.query(t));
      if (r.status === 404) return;
      if (!r.ok) {
        this.say(`conversation ${t.session}: couldn't copy it from your sandbox (HTTP ${r.status})`);
        return;
      }
      const text = await r.text();
      const lines = lineCount(text);
      const here = readLocal(t);
      if (here !== null && lineCount(here) > lines) return; // ours went further
      writeAtomic(localFile(t), text);
      this.synced.set(t.session, lines);
    } catch (e) {
      this.say(`conversation ${t.session}: couldn't copy it from your sandbox (${(e as Error).message})`);
    }
  }
}

function writeAtomic(file: string, text: string): void {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, text);
  renameSync(tmp, file);
}

// ------------------------------------------------------------ local engine

/** Where the local engine says it listens: ~/.smartloop/server.port. */
export function localPortFile(home = homedir()): string {
  return join(home, ".smartloop", "server.port");
}

async function answers(port: number): Promise<boolean> {
  try {
    const r = await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(2000) });
    return r.status < 500;
  } catch {
    return false;
  }
}

function boundPort(home?: string): number | null {
  try {
    const p = Number(readFileSync(localPortFile(home), "utf8").trim());
    return Number.isInteger(p) && p > 0 ? p : null;
  } catch {
    return null;
  }
}

/** The real docent (not tapetum's shim), from the shim's settings. */
export function realDocent(stateDir: string): string | null {
  const env = join(stateDir, "docent.env");
  if (!existsSync(env)) return null;
  const m = readFileSync(env, "utf8").match(/^REAL_DOCENT=(.+)$/m);
  if (!m) return null;
  // Written with printf %q: plain paths, or with backslash escapes.
  return m[1].replace(/^'(.*)'$/, "$1").replace(/\\(.)/g, "$1");
}

let starting: Promise<number | null> | null = null;

/**
 * The local engine's port: the running one's, else one started with
 * `docent agent start` (a minute at most). Null when there is none to start.
 */
export function localEngine(stateDir: string, say: Say = () => {}): Promise<number | null> {
  starting ??= (async () => {
    const now = boundPort();
    if (now && (await answers(now))) return now;
    const docent = realDocent(stateDir);
    if (!docent) return null;
    say("starting your local engine");
    const env = { ...process.env };
    delete env.SMARTLOOP_API_URL; // the local agent, not this proxy
    spawn(docent, ["agent", "start"], { env, stdio: "ignore", detached: true }).unref();
    for (let i = 0; i < 60; i++) {
      await new Promise((r) => setTimeout(r, 1000));
      const p = boundPort();
      if (p && (await answers(p))) return p;
    }
    return null;
  })().finally(() => {
    starting = null;
  });
  return starting;
}

/** Whether an answer from the cloud means it isn't there (not an answer of the agent's own). */
export function cloudDown(status: number | undefined): boolean {
  return status === undefined || status === 502 || status === 503 || status === 504;
}

