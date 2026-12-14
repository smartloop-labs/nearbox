/**
 * tapetum's managed cloud: your smartloop account runs the agent in a cloud
 * sandbox next to a GPU box, billed to your smartloop credits. This device
 * needs only Docent: no Luxor or gpushed tools, keys or logins.
 *
 *   tapetum login    sign in with a code, as Docent's /login does
 *   tapetum up       create (or wake) the sandbox and its GPU box, then
 *                    serve it on localhost:38540 for Docent
 *   tapetum status   what's running
 *   tapetum stop     pause the sandbox (the GPU box stops when idle)
 *   tapetum down     end the sandbox and its GPU box
 *
 * Usage: tsx src/cloud.ts <login|logout|up|status|stop|down|proxy [--detach]>
 */
import { execFileSync, spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import https from "node:https";
import { homedir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { BootLog, stepText } from "./bootlog.js";
import { ConversationSync, cloudDown, localEngine, turnOf } from "./handoff.js";

const API = (process.env.TAPETUM_API ?? "https://api.smartloop.ai").replace(/\/+$/, "");
const STATE = process.env.TAPETUM_STATE_DIR ?? join(homedir(), ".config", "tapetum");
const AUTH_FILE = join(STATE, "auth.json");
const CLOUD_FILE = join(STATE, "cloud.json");
const PORT = Number(process.env.TAPETUM_AGENT_PORT ?? 38540);
const CLIENT_ID = "tapetum";
const DEVICE_GRANT = "urn:ietf:params:oauth:grant-type:device_code";

interface Auth {
  access_token: string;
  refresh_token: string;
}
export interface Cloud {
  preview_url: string;
  agent_token: string;
}
export interface Sandbox {
  id: string;
  status: string;
  plan?: string;
  preview_url: string | null;
  agent_token?: string;
  progress: string | null;
  error: string | null;
}

/** An error already shown to the user (as a [FAILED] line). */
class Reported extends Error {}

/** The proxy's own path: its pid and the sandbox it serves. */
const WHOAMI = "/__tapetum/proxy";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function save(file: string, data: unknown): void {
  mkdirSync(STATE, { recursive: true, mode: 0o700 });
  writeFileSync(file, JSON.stringify(data, null, 2), { mode: 0o600 });
  chmodSync(file, 0o600);
}

function load<T>(file: string): T | null {
  try {
    return JSON.parse(readFileSync(file, "utf8")) as T;
  } catch {
    return null;
  }
}

class ApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

async function errorText(res: Response): Promise<string> {
  const text = await res.text().catch(() => "");
  try {
    const j = JSON.parse(text);
    return j.detail ?? j.error_description ?? j.error ?? text;
  } catch {
    return text || `HTTP ${res.status}`;
  }
}

// A signed-in call; a stale access token is refreshed once and retried.
export async function api<T>(method: string, path: string, body?: unknown): Promise<T> {
  const res = await apiRaw(method, path, body === undefined ? undefined : JSON.stringify(body), "application/json");
  if (!res.ok) throw new ApiError(res.status, await errorText(res));
  return (await res.json()) as T;
}

/** The same, with a body of any type, and the answer as it comes (any status). */
export async function apiRaw(method: string, path: string, body?: string | Uint8Array, type?: string): Promise<Response> {
  let auth = load<Auth>(AUTH_FILE);
  if (!auth) throw new ApiError(401, "not signed in; run: tapetum login");
  const call = (a: Auth) =>
    fetch(`${API}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${a.access_token}`,
        accept: "application/json",
        ...(body === undefined ? {} : { "content-type": type ?? "application/octet-stream" }),
      },
      body,
    });
  let res = await call(auth);
  if (res.status === 401) {
    const r = await fetch(`${API}/v1/auth/jwt/refresh`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ refresh_token: auth.refresh_token }),
    });
    if (!r.ok) throw new ApiError(401, "your sign-in has expired; run: tapetum login");
    auth = (await r.json()) as Auth;
    save(AUTH_FILE, auth);
    res = await call(auth);
  }
  return res;
}

function openBrowser(url: string): void {
  const cmd = process.platform === "darwin" ? "open" : process.platform === "win32" ? "explorer" : "xdg-open";
  try {
    spawn(cmd, [url], { stdio: "ignore", detached: true }).unref();
  } catch {
    // no browser here: the printed link is enough
  }
}

/** A sign-in's code and the page to confirm it on. */
export interface DeviceCode {
  url: string;
  user_code: string;
  expires_at: number;
}

// Sign in with a code (RFC 8628), as Docent's /login does: show the code and
// the page to confirm it on (from any device), then collect the tokens.
// `onCode` shows them (the CLI prints, the dashboard draws a panel); `signal`
// cancels the wait. Resolves to the account's email, when the API gives it.
export async function deviceLogin(onCode: (c: DeviceCode) => void, signal?: AbortSignal): Promise<string | undefined> {
  const res = await fetch(`${API}/v1/auth/device/code`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ client_id: CLIENT_ID }),
    signal,
  });
  if (!res.ok) throw new Error(`could not start sign-in: ${await errorText(res)}`);
  const started = (await res.json()) as {
    device_code: string;
    user_code: string;
    verification_uri: string;
    verification_uri_complete?: string;
    expires_in?: number;
    interval?: number;
  };
  const url = started.verification_uri_complete ?? started.verification_uri;
  const deadline = Date.now() + ((started.expires_in ?? 600) + 10) * 1000;
  onCode({ url, user_code: started.user_code, expires_at: deadline - 10_000 });
  openBrowser(url);

  let interval = (started.interval ?? 5) * 1000;
  while (Date.now() < deadline) {
    await sleep(interval);
    signal?.throwIfAborted();
    const r = await fetch(`${API}/v1/auth/device/token`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ grant_type: DEVICE_GRANT, device_code: started.device_code, client_id: CLIENT_ID }),
      signal,
    });
    const body = (await r.json().catch(() => ({}))) as Partial<Auth> & { error?: string; error_description?: string };
    if (r.ok && body.access_token && body.refresh_token) {
      save(AUTH_FILE, { access_token: body.access_token, refresh_token: body.refresh_token });
      const me = await api<{ email?: string }>("GET", "/v1/users/me").catch(() => ({ email: undefined }));
      return me.email;
    }
    if (body.error === "authorization_pending") continue;
    if (body.error === "slow_down") {
      interval += 5000;
      continue;
    }
    throw new Error(`sign-in failed: ${body.error_description ?? body.error ?? `HTTP ${r.status}`}`);
  }
  throw new Error("timed out waiting for the code to be confirmed");
}

async function login(): Promise<void> {
  const email = await deviceLogin((c) => console.log(`To sign in, open ${c.url} and confirm the code ${c.user_code}`));
  console.log(`Signed in${email ? ` as ${email}` : ""}.`);
}

export async function getSandbox(): Promise<{ sandbox: Sandbox; box: { status: string; plan: string; ip: string | null } | null } | null> {
  try {
    const r = await api<{ sandbox: Sandbox | null; box: { status: string; plan: string; ip: string | null } | null }>("GET", "/v1/sandbox");
    return r.sandbox ? { sandbox: r.sandbox, box: r.box ?? null } : null;
  } catch (e) {
    if (e instanceof ApiError && e.status === 404) return null;
    throw e;
  }
}

async function up(): Promise<void> {
  const log = new BootLog(process.stdout, Date.now, process.env, "40min");
  try {
    let cur = await getSandbox();
    if (!cur || cur.sandbox.status === "failed") {
      const plan = process.env.TAPETUM_PLAN;
      log.step(`Requesting your agent sandbox and ${plan ? `${plan.toUpperCase()} ` : ""}GPU box`);
      await api("POST", "/v1/sandbox", plan ? { plan } : {});
    } else if (cur.sandbox.status === "paused") {
      log.step("Waking your agent sandbox");
      await api("POST", "/v1/sandbox/resume", {});
    }

    // Setup reports each step; a new box takes a few minutes.
    const deadline = Date.now() + 40 * 60 * 1000;
    for (;;) {
      cur = await getSandbox();
      if (!cur) throw new Error("the sandbox disappeared while starting");
      const sb = cur.sandbox;
      if (sb.status === "failed") throw new Error(sb.error ?? "setup failed");
      if (sb.status === "running" && sb.preview_url && sb.agent_token) {
        save(CLOUD_FILE, { preview_url: sb.preview_url, agent_token: sb.agent_token } satisfies Cloud);
        break;
      }
      const text = stepText(sb.progress, sb.status);
      if (text) log.step(text);
      if (Date.now() > deadline) throw new Error("timed out waiting for the sandbox; see: tapetum status");
      await sleep(2000);
    }
    log.ok();
    log.ok(`Reached target: agent sandbox${cur.box ? ` + ${cur.box.plan.toUpperCase()} GPU box` : ""}`);
    log.step(`Starting the local proxy on localhost:${PORT}`);
    await startProxy();
    log.ok();
  } catch (e) {
    log.fail(e instanceof Error ? e.message : String(e));
    log.stop();
    process.exitCode = 1;
    throw new Reported();
  }
  log.stop();
}

/** What the local proxy says: down, or the agent's HTTP status and detail. */
async function probe(): Promise<{ status: number; detail: string } | null> {
  try {
    const r = await fetch(`http://127.0.0.1:${PORT}/health`, { signal: AbortSignal.timeout(5000) });
    let detail = "";
    if (!r.ok) {
      const body = await r.text();
      try {
        detail = String(JSON.parse(body).detail ?? body);
      } catch {
        detail = body;
      }
    }
    return { status: r.status, detail: detail.slice(0, 300) };
  } catch {
    return null;
  }
}

export async function healthy(): Promise<boolean> {
  return (await probe())?.status === 200;
}

// The local end Docent talks to: every request goes to the sandbox's preview
// URL with the agent token (replacing any Authorization Docent sent), and the
// answer streams back as it comes (SSE). A chat's conversation is copied in
// before the turn and out after it (handoff.ts); a request the cloud doesn't
// answer goes to the local engine instead, with Docent's own headers.
export function createProxy(cloud: Cloud, opts: ProxyOptions = {}): http.Server {
  const target = new URL(cloud.preview_url);
  const client = target.protocol === "http:" ? http : https;
  const base = target.pathname.replace(/\/$/, "");
  const say = opts.say ?? ((l: string) => console.log(`[tapetum] ${l}`));
  const sync = opts.sync ?? new ConversationSync(apiRaw, say);
  const local = opts.localEngine ?? (() => localEngine(STATE, say));
  let handedOff = false;

  const toLocal = async (req: http.IncomingMessage, body: Buffer, res: http.ServerResponse, why: string) => {
    const port = await local();
    if (!port) {
      if (!res.headersSent) res.writeHead(502, { "content-type": "application/json" });
      return res.end(JSON.stringify({ detail: `tapetum: can't reach your sandbox (${why}), and there is no local engine to hand off to; try: tapetum up` }));
    }
    if (!handedOff) say(`your sandbox isn't answering (${why}): handed off to your local engine`);
    handedOff = true;
    const up = http.request(
      { hostname: "127.0.0.1", port, method: req.method, path: req.url ?? "/", headers: { ...req.headers, host: `127.0.0.1:${port}` } },
      (r) => {
        res.writeHead(r.statusCode ?? 502, r.headers);
        r.pipe(res);
      },
    );
    up.on("error", (e) => {
      if (!res.headersSent) res.writeHead(502, { "content-type": "application/json" });
      res.end(JSON.stringify({ detail: `tapetum: your local engine failed too (${e.message})` }));
    });
    up.end(body);
  };

  return http.createServer((req, res) => {
    // Which proxy this is, so tapetum can replace one serving an old sandbox.
    if (req.url === WHOAMI) {
      res.writeHead(200, { "content-type": "application/json" });
      return res.end(JSON.stringify({ pid: process.pid, target: target.host }));
    }
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", async () => {
      const body = Buffer.concat(chunks);
      const turn = turnOf(req.url ?? "/", body);
      if (turn) await sync.before(turn);
      const headers: http.OutgoingHttpHeaders = {
        ...req.headers,
        host: target.host,
        authorization: `Bearer ${cloud.agent_token}`,
        "content-length": String(body.length),
      };
      delete headers["transfer-encoding"];
      const upstream = client.request(
        { hostname: target.hostname, port: target.port || undefined, method: req.method, path: base + (req.url ?? "/"), headers },
        (r) => {
          if (cloudDown(r.statusCode)) {
            r.resume();
            return void toLocal(req, body, res, `HTTP ${r.statusCode}`);
          }
          if (handedOff) say("your sandbox answers again: back on the cloud engine");
          handedOff = false;
          res.writeHead(r.statusCode ?? 502, r.headers);
          r.pipe(res);
          if (turn) r.on("end", () => void sync.after(turn));
        },
      );
      upstream.on("error", (e) => void toLocal(req, body, res, e.message));
      upstream.end(body);
    });
  });
}

export interface ProxyOptions {
  say?: (line: string) => void;
  sync?: Pick<ConversationSync, "before" | "after">;
  localEngine?: () => Promise<number | null>;
}

function serveProxy(cloud: Cloud): void {
  createProxy(cloud).listen(PORT, "127.0.0.1", () => {
    // Written once listening: a proxy that couldn't take the port leaves no pid.
    writeFileSync(join(STATE, "proxy.pid"), String(process.pid));
    console.log(`tapetum proxy on http://127.0.0.1:${PORT} -> ${new URL(cloud.preview_url).host}`);
  });
}

/** The tapetum proxy listening on the port, if any. */
async function runningProxy(): Promise<{ pid: number; target: string } | null> {
  try {
    const r = await fetch(`http://127.0.0.1:${PORT}${WHOAMI}`, { signal: AbortSignal.timeout(3000) });
    if (!r.ok) return null;
    const j = (await r.json()) as { pid?: unknown; target?: unknown };
    return typeof j.pid === "number" && typeof j.target === "string" ? { pid: j.pid, target: j.target } : null;
  } catch {
    return null;
  }
}

async function startProxy(): Promise<void> {
  const cloud = load<Cloud>(CLOUD_FILE);
  const running = await runningProxy();
  if (running && cloud && running.target === new URL(cloud.preview_url).host && (await healthy())) return;
  // One serving another (older) sandbox, or a broken one: replace it,
  // and whatever else of tapetum's or the local agent holds the port.
  await stopProxy();
  await freePort();
  const child = spawn(process.execPath, [...process.execArgv, process.argv[1], "proxy"], {
    detached: true,
    stdio: "ignore",
    env: process.env,
  });
  child.unref();
  let last: Awaited<ReturnType<typeof probe>> = null;
  for (let i = 0; i < 30; i++) {
    last = await probe();
    if (last?.status === 200) return;
    await sleep(1000);
  }
  if (last) throw new Error(`your agent answered HTTP ${last.status}${last.detail ? `: ${last.detail}` : ""}`);
  throw new Error(`the local proxy on port ${PORT} didn't start (is something else using the port?)`);
}

/** The pids listening on a TCP port on this machine (lsof, else ss). */
function listeners(port: number): number[] {
  const run = (cmd: string, args: string[]) => {
    try {
      return execFileSync(cmd, args, { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
    } catch (e) {
      return (e as { stdout?: string }).stdout ?? "";
    }
  };
  let out = run("lsof", ["-nP", `-iTCP:${port}`, "-sTCP:LISTEN", "-t"]);
  if (!out.trim()) out = [...run("ss", ["-ltnpH", `sport = :${port}`]).matchAll(/pid=(\d+)/g)].map((m) => m[1]).join("\n");
  return [...new Set(out.split(/\s+/).filter(Boolean).map(Number))].filter((n) => n > 0 && n !== process.pid);
}

function commandOf(pid: number): string {
  try {
    return execFileSync("ps", ["-o", "args=", "-p", String(pid)], { encoding: "utf8" }).trim();
  } catch {
    return "";
  }
}

/** Which of tapetum's own (a proxy, any version) or the local agent's (docent, slp) a command line is. */
export function replaceable(cmd: string): boolean {
  return /cloud\.ts proxy|tapetum.*proxy/.test(cmd) || /(^|\/)(docent|slp)(\s|$)/.test(cmd);
}

/**
 * Free the port for the proxy: stop what holds it when that is a tapetum
 * proxy (one serving an older sandbox included) or the local agent, which
 * tapetum stands in for. Anything else is left alone and named.
 */
async function freePort(): Promise<void> {
  for (const pid of listeners(PORT)) {
    const cmd = commandOf(pid);
    if (!replaceable(cmd)) {
      throw new Error(`port ${PORT} is in use by another program (pid ${pid}: ${cmd.slice(0, 120)}); stop it, or set TAPETUM_AGENT_PORT`);
    }
    try {
      process.kill(pid);
    } catch {
      // already gone
    }
  }
  for (let i = 0; i < 30 && listeners(PORT).length > 0; i++) await sleep(100);
}

/** Stop the tapetum proxy: the one answering on the port, and the pid file's. */
async function stopProxy(): Promise<void> {
  const pids = new Set<number>();
  const running = await runningProxy();
  if (running) pids.add(running.pid);
  const f = join(STATE, "proxy.pid");
  if (existsSync(f)) pids.add(Number(readFileSync(f, "utf8")));
  for (const pid of pids) {
    try {
      process.kill(pid);
    } catch {
      // already gone
    }
  }
  rmSync(f, { force: true });
  for (let i = 0; i < 20 && running && (await runningProxy()); i++) await sleep(100);
}

async function status(): Promise<void> {
  const cur = await getSandbox();
  if (!cur) return console.log("No agent sandbox. Start one with: tapetum up");
  const sb = cur.sandbox;
  console.log(`Sandbox ${sb.id}: ${sb.status}${sb.progress ? ` (${sb.progress})` : ""}${sb.error ? ` - ${sb.error}` : ""}`);
  if (cur.box) console.log(`GPU box (${cur.box.plan}): ${cur.box.status}`);
  console.log(`Local agent: ${(await healthy()) ? `http://localhost:${PORT}` : "not connected (tapetum up)"}`);
}

async function main(): Promise<void> {
  const [cmd, ...args] = process.argv.slice(2);
  switch (cmd) {
    case "login":
      return login();
    case "logout":
      rmSync(AUTH_FILE, { force: true });
      return console.log("Signed out.");
    case "up":
      return up();
    case "status":
      return status();
    case "stop":
      await stopProxy();
      await api("POST", "/v1/sandbox/pause", {});
      return console.log("Paused. Wake it with: tapetum up");
    case "down":
      await stopProxy();
      rmSync(CLOUD_FILE, { force: true });
      try {
        await api("DELETE", "/v1/sandbox");
      } catch (e) {
        if (!(e instanceof ApiError && e.status === 404)) throw e;
      }
      return console.log("Your agent sandbox and its GPU box are being removed.");
    case "proxy": {
      const cloud = load<Cloud>(CLOUD_FILE);
      if (!cloud) throw new Error("no sandbox to connect to; run: tapetum up");
      if (args.includes("--detach")) return startProxy();
      return serveProxy(cloud);
    }
    default:
      console.error("Usage: tsx src/cloud.ts <login|logout|up|status|stop|down|proxy [--detach]>");
      process.exit(2);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((e) => {
    if (!(e instanceof Reported)) console.error(`tapetum: ${e instanceof Error ? e.message : e}`);
    process.exit(1);
  });
}
