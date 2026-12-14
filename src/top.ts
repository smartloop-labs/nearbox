/**
 * tapetum's dashboard: one screen.
 *
 *   header   sandbox / GPU box / local proxy state; at its right, one-line
 *            braille graphs of the box's CPU, GPU util, VRAM and power
 *   logs     the rest of the screen: the sandbox's setup, agent, tunnel and
 *            gate logs, the box's model host log, and tapetum command output
 *            (↑/↓ j/k PgUp/PgDn g/G scroll)
 *
 * Everything comes from api.smartloop.ai (GET /v1/sandbox and
 * /v1/sandbox/telemetry, every 2 s): nothing runs on this machine but tapetum.
 * Plain ANSI, no dependencies.
 *
 * `tapetum` with no arguments in a terminal opens this. Keys run the tapetum
 * commands, their output going to the logs:
 *   u up · s stop · d down (asks y/N) · L login (the code and link in a panel,
 *   right here; Esc cancels) · i sign the agent in · r reconnect docent
 *   p pick the GPU plan for up (↑/↓ or j/k, Enter, Esc) · q quit
 */
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { api, deviceLogin, getSandbox, healthy, type DeviceCode } from "./cloud.js";
import { newLines, readable } from "./loglines.js";

const PORT = Number(process.env.TAPETUM_AGENT_PORT ?? 38540);
const HISTORY = 120; // two samples per braille column of the mini graphs
const LOG_KEEP = 2000;
const LOG_LINES = 200; // asked of the sandbox each poll
/** The first poll asks for the whole of each log (the API's most), so the
 * dashboard opened mid-setup shows it from the start. */
const FIRST_LOG_LINES = 1000;
let logLines = FIRST_LOG_LINES;

// ---------------------------------------------------------------- state
type Series = number[];
const series: Record<string, Series> = { cpu: [], gpu: [], mem: [], power: [] };
const push = (k: string, v: number) => { const s = series[k]; s.push(v); if (s.length > HISTORY) s.shift(); };
const logs: string[] = [];
const log = (line: string) => {
  logs.push(line);
  if (logs.length > LOG_KEEP) logs.shift();
  // Scrolled back in the log view: keep the same lines on screen.
  else if (logView.back > 0) logView.back++;
};
/** The log scroll: `back` lines up from the newest; 0 follows new lines. */
const logView = { back: 0 };
/** The newest output line of the running command, shown in the header. */
let cmdLine = "";

let sandbox = { id: "-", status: "checking…", progress: "" };
let box = { plan: "-", status: "-", gpu: "" };
let memTotal = 0;
let powerLimit = 0; // W: the power meter's full scale, when the box reports it
let proxy = "checking…";
let signedOut = false;

// ---------------------------------------------------------------- sources
async function sampleProxy(): Promise<void> {
  const t0 = performance.now();
  if (await healthy()) proxy = `up  localhost:${PORT}  ${(performance.now() - t0).toFixed(0)} ms`;
  else proxy = sandbox.status === "running" ? "not connected (r reconnects)" : "down";
}

async function sampleSandbox(): Promise<void> {
  try {
    const cur = await getSandbox();
    signedOut = false;
    if (!cur) { sandbox = { id: "-", status: "none", progress: "" }; box = { plan: "-", status: "-", gpu: box.gpu }; return; }
    const next = { id: cur.sandbox.id, status: cur.sandbox.status, progress: cur.sandbox.progress ?? cur.sandbox.error ?? "" };
    const nextBox = { plan: cur.box?.plan ?? cur.sandbox.plan ?? "-", status: cur.box?.status ?? "-", gpu: box.gpu };
    // Every change of state goes to the logs too, so what happened stays
    // readable after the header has moved on.
    if (next.id !== sandbox.id && next.id !== "-") log(`[sandbox] ${next.id}: ${next.status}`);
    else if (next.status !== sandbox.status && sandbox.status !== "checking…") log(`[sandbox] ${next.status}`);
    if (next.progress && next.progress !== sandbox.progress) log(`[${/^GPU box/.test(next.progress) ? "box" : "sandbox"}] ${next.progress}`);
    if (nextBox.status !== box.status && nextBox.status !== "-") log(`[box] ${nextBox.plan} ${nextBox.status}`);
    sandbox = next;
    box = nextBox;
    if (sandbox.status === "running" && signedInFor !== sandbox.id) void signAgentIn();
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    if (/sign in|login|401/i.test(msg)) { signedOut = true; sandbox.status = "signed out"; }
    else sandbox.status = "unreachable";
  }
}

/** The sandbox whose agent was signed in (or tried) by this dashboard. */
let signedInFor = "";
let signingIn = false;

/**
 * Sign the sandbox's agent in to smartloop (web search needs it): the API
 * gives it a token of yours, inside the sandbox. Done once per sandbox when
 * it's first seen running, and again with [i].
 */
async function signAgentIn(): Promise<void> {
  if (signingIn) return;
  if (sandbox.status !== "running") { flash = `the sandbox is ${sandbox.status}: sign-in waits for it to run`; return; }
  signingIn = true;
  signedInFor = sandbox.id;
  log("[sandbox] signing your agent in to smartloop (for web search)");
  try {
    await api("POST", "/v1/sandbox/sign-in");
    log("[sandbox] ✔ agent signed in: web search is on");
  } catch (e) {
    log(`[sandbox] ✘ agent sign-in failed: ${e instanceof Error ? e.message : String(e)} ([i] tries again)`);
  } finally {
    signingIn = false;
    render();
  }
}

/** What the sandbox answers on /v1/sandbox/telemetry. */
interface Telemetry {
  sandbox?: { load1: number; cores: number };
  box?: null | {
    load1: number; cores: number; mem_used_mb: number; mem_total_mb: number;
    gpus?: { name: string; util: number; mem_used_mb: number; mem_total_mb: number; power_w: number; power_limit_w?: number; temp_c: number }[];
  };
  logs?: Record<string, string[]>;
}
const LOG_TAGS: Record<string, string> = { setup: "setup", agent: "agent", tunnel: "tunnel", gate: "gate", model_host: "model" };
/** Per source, the lines already shown: each poll's tail adds only what's new. */
const seen: Record<string, string[]> = {};
let telemetryNote = "";
let telemetryBusy = false;


/** No telemetry asked before this time: set by a rate limit (429). */
let telemetryPausedUntil = 0;

async function sampleTelemetry(): Promise<void> {
  if (telemetryBusy || !["running", "pending"].includes(sandbox.status)) return;
  if (Date.now() < telemetryPausedUntil) return;
  telemetryBusy = true;
  try {
    const t = await api<Telemetry>("GET", `/v1/sandbox/telemetry?lines=${logLines}`);
    logLines = LOG_LINES;
    telemetryNote = "";
    const g = t.box?.gpus?.[0];
    if (t.box) push("cpu", Math.min(100, (100 * t.box.load1) / Math.max(1, t.box.cores)));
    if (g) {
      box.gpu = g.name;
      memTotal = g.mem_total_mb;
      if (g.power_limit_w && g.power_limit_w > 0) powerLimit = g.power_limit_w;
      push("gpu", g.util); push("mem", g.mem_used_mb / 1024); push("power", g.power_w || 0);
    }
    for (const [src, lines] of Object.entries(t.logs ?? {})) {
      const tag = LOG_TAGS[src] ?? src;
      for (const l of newLines(seen[src] ?? [], lines)) if (!HEALTH_CHECK.test(l)) log(`[${tag}] ${readable(l)}`);
      seen[src] = lines;
    }
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    // Rate limited (another dashboard, say): wait out the window, quietly.
    if ((e as { status?: number }).status === 429 || /rate limit/i.test(msg)) {
      telemetryPausedUntil = Date.now() + 10_000;
      return;
    }
    if (msg !== telemetryNote) { telemetryNote = msg; log(`[tapetum] telemetry: ${msg}`); }
  } finally {
    telemetryBusy = false;
  }
}

/** The agent's and gate's own health checks (the proxy's, every second) would bury everything else. */
const HEALTH_CHECK = /GET \/health\b.*\b200\b/;

/** Until the first logs arrive, what the logs are waiting on. */
function preparingLogs(): string | undefined {
  if (Object.keys(seen).length) return undefined;
  if (sandbox.status === "checking…") return "preparing logs… checking your sandbox";
  if (sandbox.status === "pending") return `preparing logs… ${sandbox.progress || "your sandbox is starting"}`;
  if (sandbox.status === "running") return "preparing logs… asking your sandbox";
  return undefined;
}

// ---------------------------------------------------------------- up steps
/** Stages of `tapetum up`, each entered when its boot-log output first names it. */
const STAGES: { title: string; marks: RegExp }[] = [
  { title: "sign-in", marks: /sign in|Signed in/i },
  { title: "sandbox", marks: /Requesting your agent sandbox|Waking your agent sandbox|Starting the sandbox|Waiting for the sandbox/ },
  { title: "slp", marks: /Installing slp/ },
  { title: "GPU box", marks: /GPU box:|Requesting the GPU box/ },
  { title: "model host", marks: /model host/ },
  { title: "agent", marks: /Starting the agent|Reached target: agent sandbox/ },
  { title: "proxy", marks: /local proxy/ },
  { title: "docent → cloud", marks: /Pointed docent|tapetum is up/ },
];
type Splash = { stage: number; started: number[]; detail: string;
  result?: "ok" | "fail"; error?: string; endedAt?: number };
let splash: Splash | undefined;
const SPIN = "⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏";

function splashLine(raw: string): void {
  if (!splash) return;
  const l = raw.trim();
  for (let i = splash.stage + 1; i < STAGES.length; i++) {
    if (STAGES[i].marks.test(l)) { for (let j = splash.stage + 1; j <= i; j++) splash.started[j] = Date.now(); splash.stage = i; break; }
  }
  const text = l.replace(/^\[[ A-Z*]{6}\]\s*/, "");
  if (/^\[\s+OK\s+\]/.test(l) || /^\[[ *]{6}\]/.test(l) || /^Starting /.test(l)) splash.detail = text;
  if (/^\[FAILED\]/.test(l) || /^tapetum: /.test(l)) splash.error = text.replace(/^tapetum: /, "");
  else if (splash.error && /^\s{9}\S/.test(raw)) splash.error += ` · ${l}`;
}

// ---------------------------------------------------------------- commands
// TAPETUM_HOME (Homebrew: opt/tapetum/libexec) survives `brew upgrade`; this
// file's own folder (Cellar/tapetum/<version>) is deleted by it, which broke
// the keys of a dashboard left open across an upgrade.
const HOME_DIR = process.env.TAPETUM_HOME && existsSync(process.env.TAPETUM_HOME) ? process.env.TAPETUM_HOME : join(import.meta.dirname, "..");
const TAPETUM = process.env.TAPETUM_BIN || join(HOME_DIR, "bin", "tapetum"); // override: tests
/** This tool's version, from the package.json it ships with. */
const VERSION = (() => {
  try { return JSON.parse(readFileSync(join(import.meta.dirname, "..", "package.json"), "utf8")).version as string; } catch { return "?"; }
})();
/** A GPU plan; from the API's plan list when it answers, else this list. */
type Plan = { name: string; gpu: string; price: string; stopped: string; status: string };
let plans: Plan[] = [
  { name: "a100", gpu: "A100 40 GB (Spot)", price: "", stopped: "", status: "" },
  { name: "l4", gpu: "L4 24 GB (Spot)", price: "", stopped: "", status: "" },
  { name: "t4", gpu: "Tesla T4 16 GB (Spot)", price: "", stopped: "", status: "" },
  { name: "l4-ondemand", gpu: "L4 24 GB", price: "", stopped: "", status: "" },
  { name: "a100-ondemand", gpu: "A100 40 GB", price: "", stopped: "", status: "" },
];
let plan = process.env.TAPETUM_PLAN || "a100";
/** The plan picker (p): the highlighted row while it's open. */
let picker: { idx: number } | undefined;
/** Plans that can't be created yet ("coming soon") can't be picked. */
const selectable = (p: Plan) => !/coming soon/i.test(p.status);

async function loadPlans(): Promise<void> {
  try {
    const r = await api<{ plans?: { id: string; label?: string; spot?: boolean; hourly_usd?: number; stopped_hourly_usd?: number; status?: string }[] }>("GET", "/v1/sandbox/plans");
    const money = (v: unknown) => (typeof v === "number" ? `$${v.toFixed(2)}` : "");
    const rows = (r.plans ?? []).filter((p) => !/TPU/i.test(p.label ?? "")).map((p) => ({
      name: p.id,
      gpu: `${(p.label ?? "").replace(/^1x NVIDIA /, "").split(",")[0]}${p.spot ? " (Spot)" : ""}`,
      price: money(p.hourly_usd),
      stopped: money(p.stopped_hourly_usd),
      status: p.status === "available" ? "" : p.status === "elsewhere" ? "other regions" : (p.status ?? ""),
    }));
    if (rows.length) { plans = rows; render(); }
  } catch {
    // keep the built-in list
  }
}
let running: { name: string; child: ChildProcess } | undefined;
/** A sign-in in progress (L): its code, once the API gives one. */
type Login = { code?: DeviceCode; abort: AbortController };
let login: Login | undefined;

/** Sign in with a code, inside the dashboard: a panel shows the link and code. */
async function startLogin(): Promise<void> {
  if (login) return;
  const abort = new AbortController();
  const me: Login = { abort };
  login = me;
  log("[tapetum] ▶ signing in with your smartloop account");
  render();
  try {
    const email = await deviceLogin((code) => {
      me.code = code;
      log(`[tapetum] open ${code.url} and confirm the code ${code.user_code}`);
      render();
    }, abort.signal);
    if (login !== me) return; // cancelled meanwhile
    log(`[tapetum] ✔ signed in${email ? ` as ${email}` : ""}`);
    flash = "signed in";
    signedOut = false;
    sandbox.status = "checking…";
  } catch (e) {
    if (abort.signal.aborted || login !== me) return;
    log(`[tapetum] ✘ sign-in failed: ${e instanceof Error ? e.message : String(e)} (L tries again)`);
  } finally {
    if (login === me) login = undefined;
  }
  await sampleSandbox();
  render();
}

function cancelLogin(): void {
  if (!login) return;
  login.abort.abort();
  login = undefined;
  log("[tapetum] sign-in cancelled");
  flash = "sign-in cancelled";
}
let confirming = false;
let flash = "";

function runCommand(name: string, args: string[] = []): void {
  if (running) { flash = `'${running.name}' is still running`; return; }
  if (name === "up") args = [plan];
  log(`[tapetum] ▶ tapetum ${[name, ...args].join(" ")}`);
  const child = spawn("bash", [TAPETUM, name, ...args], {
    cwd: HOME_DIR, // our own cwd may be an upgraded-away version folder
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, NO_COLOR: "1" },
  });
  running = { name, child };
  cmdLine = "";
  if (name === "up") splash = { stage: -1, started: [], detail: `plan ${plan}` };
  let buf = "";
  const onData = (d: Buffer) => {
    buf += d.toString().replace(/\r/g, "\n");
    let i;
    while ((i = buf.indexOf("\n")) >= 0) {
      const l = buf.slice(0, i).replace(/\x1b\[[0-9;?]*[a-zA-Z]/g, "");
      buf = buf.slice(i + 1);
      if (l.trim()) { log(`[${name}] ${l}`); cmdLine = l.trim(); if (name === "up") splashLine(l); }
    }
  };
  child.stdout!.on("data", onData);
  child.stderr!.on("data", onData);
  child.on("close", (code) => {
    log(`[tapetum] ${code === 0 ? "✔" : "✘"} ${name} ${code === 0 ? "done" : `failed (exit ${code})`}`);
    running = undefined;
    if (name === "up" && splash) {
      splash.result = code === 0 ? "ok" : "fail";
      splash.endedAt = Date.now();
      // Done: the steps fold away after a moment; a failure stays until Esc or the next up.
      if (code === 0) { splash.stage = STAGES.length; setTimeout(() => { if (splash?.result === "ok") { splash = undefined; render(); } }, 8_000); }
    }
    void sampleSandbox();
  });
}

function onKey(k: string): void {
  flash = "";
  if (splash?.result && k === "\x1b") { splash = undefined; render(); return; }
  if (picker) { onPickerKey(k); render(); return; }
  if (login) {
    if (k === "\x1b" || k === "q" || k === "L") cancelLogin();
    else if (k === "\x03") process.exit(0);
    render();
    return;
  }
  if (!confirming && onLogKey(k)) { render(); return; }
  if (confirming) {
    confirming = false;
    if (k === "y" || k === "Y") runCommand("down", ["-y"]);
    else flash = "down cancelled";
    return;
  }
  switch (k) {
    case "q": case "\x03":
      if (running) { flash = `'${running.name}' is running: press Q to stop it and quit`; return; }
      process.exit(0);
    case "Q": running?.child.kill(); process.exit(0);
    case "u": runCommand("up"); break;
    case "s": runCommand("stop"); break;
    case "L":
      if (running) { flash = `'${running.name}' is still running`; return; }
      void startLogin();
      break;
    case "i": void signAgentIn(); break;
    case "r": runCommand("connect"); break;
    case "d":
      if (running) { flash = `'${running.name}' is still running`; return; }
      confirming = true; break;
    case "p":
      if (running) { flash = "plan applies to the next up; wait for the current command"; return; }
      picker = { idx: Math.max(0, plans.findIndex((p) => p.name === plan)) };
      void loadPlans(); // fresh prices and availability
      break;
  }
  render();
}

/** Scroll keys of the logs; false hands the key on to the commands (u, s, d, …). */
function onLogKey(k: string): boolean {
  const page = Math.max(1, (process.stdout.rows || 30) - 7);
  const maxBack = Math.max(0, logs.length - page);
  const v = logView;
  switch (k) {
    case "\x1b[A": case "k": v.back = Math.min(maxBack, v.back + 1); return true;
    case "\x1b[B": case "j": v.back = Math.max(0, v.back - 1); return true;
    case "\x1b[5~": case "b": v.back = Math.min(maxBack, v.back + page); return true;
    case "\x1b[6~": case " ": v.back = Math.max(0, v.back - page); return true;
    case "g": v.back = maxBack; return true;
    case "G": v.back = 0; return true;
    default: return false;
  }
}

function onPickerKey(k: string): void {
  const move = (d: number) => {
    // Skip rows that can't be picked; stay put if there are none that way.
    for (let i = picker!.idx + d; i >= 0 && i < plans.length; i += d) {
      if (selectable(plans[i])) { picker!.idx = i; return; }
    }
  };
  switch (k) {
    case "\x1b[A": case "k": move(-1); break;
    case "\x1b[B": case "j": move(1); break;
    case "\r": case "\n": case " ": {
      const p = plans[picker!.idx];
      if (p && selectable(p)) { plan = p.name; flash = `plan for the next up: ${plan}`; }
      picker = undefined;
      break;
    }
    case "\x1b": case "q": case "p": picker = undefined; break;
    case "\x03": process.exit(0);
    default:
      // 1-9 jump to that row and pick it.
      if (/^[1-9]$/.test(k) && plans[Number(k) - 1] && selectable(plans[Number(k) - 1])) {
        plan = plans[Number(k) - 1].name; flash = `plan for the next up: ${plan}`; picker = undefined;
      }
  }
}

// ---------------------------------------------------------------- render
const c = (code: number, s: string) => `\x1b[${code}m${s}\x1b[0m`;
const dim = (s: string) => c(2, s), bold = (s: string) => c(1, s);

type RGB = [number, number, number];
const fg = ([r, g, b]: RGB, x: string) => `\x1b[38;2;${r};${g};${b}m${x}\x1b[0m`;
/** A color `f` (0..1) of the way through a gradient of stops. */
function grad(stops: RGB[], f: number): RGB {
  const x = Math.min(1, Math.max(0, f)) * (stops.length - 1);
  const i = Math.min(stops.length - 2, Math.floor(x)), t = x - i;
  return stops[i].map((v, k) => Math.round(v + (stops[i + 1][k] - v) * t)) as RGB;
}
const HOT: RGB[] = [[80, 200, 80], [230, 200, 50], [230, 70, 60]]; // btop's cpu: green → yellow → red

/** Braille dots by [column][row from the top]: two samples per character, four levels per row. */
const DOTS = [[0x01, 0x02, 0x04, 0x40], [0x08, 0x10, 0x20, 0x80]];

/**
 * A btop-style area graph, `width` characters × `height` rows of braille:
 * filled under the line, newest on the right, each row tinted by its height.
 */
function braille(s: Series, width: number, height: number, stops: RGB[], max?: number, floor = 1e-9, byValue = false, baseline = false): string[] {
  const n = width * 2;
  const data = s.slice(-n);
  const pad = n - data.length;
  const top = max ?? Math.max(floor, ...data); // auto-scale, but never below floor
  const levels = height * 4;
  const dotsOf = (i: number) => {
    if (i < pad) return 0; // no sample yet
    const v = data[i - pad];
    // baseline: a sample of 0 (an idle GPU) still draws its bottom dot.
    return v <= 0 ? (baseline ? 1 : 0) : Math.max(1, Math.round((Math.min(v, top) / top) * levels));
  };
  const rows: string[] = [];
  for (let r = 0; r < height; r++) {
    const base = (height - 1 - r) * 4; // dot levels below this row
    const color = grad(stops, (height - 1 - r + 0.5) / height);
    let line = "";
    for (let x = 0; x < width; x++) {
      let bits = 0;
      for (let col = 0; col < 2; col++) {
        const d = dotsOf(x * 2 + col) - base; // dots this sample fills in this row
        for (let k = 0; k < 4 && k < d; k++) bits |= DOTS[col][3 - k];
      }
      const ch = bits ? String.fromCharCode(0x2800 + bits) : " ";
      // byValue: each character tinted by its own height (one-row graphs).
      line += byValue && bits ? fg(grad(stops, Math.max(dotsOf(x * 2), dotsOf(x * 2 + 1)) / levels), ch) : ch;
    }
    rows.push(byValue ? line : fg(color, line));
  }
  return rows;
}

/** Visible width of a string with ANSI colors. */
const vis = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, "").length;

/** One-line GPU graphs for the header's right: util, VRAM, temp, power; `gw` characters of graph. */
const miniWidth = (gw: number) => 4 + gw + 9;
function miniGraphs(gw: number): string[] {
  const none = !series.gpu.length;
  const rows: [string, string, number | undefined, string][] = [
    ["CPU", "cpu", 100, `${last("cpu").toFixed(0)}%`],
    ["GPU", "gpu", 100, `${last("gpu").toFixed(0)}%`],
    ["MEM", "mem", memTotal ? memTotal / 1024 : undefined, `${last("mem").toFixed(1)}G`],
    ["PWR", "power", powerLimit || undefined, `${last("power").toFixed(0)}W`],
  ];
  return rows.map(([label, key, max, val]) =>
    c(36, bold(label)) + " " + (none ? dim("·".repeat(gw)) : braille(series[key], gw, 1, HOT, max, 1e-9, true, true)[0]) + " " + (none ? dim("-".padStart(8)) : bold(val.padStart(8))));
}

/** Log lines tinted by their source tag. */
// No dark grey (90): it barely shows on a dark terminal.
const LOG_COLORS: Record<string, number> = { agent: 32, model: 34, tunnel: 36, gate: 37, setup: 37, tapetum: 35, sandbox: 36, box: 34 };
function logColor(l: string): number {
  if (/error|failed|✘|denied|refused/i.test(l)) return 31;
  const tag = l.match(/^\[(\w+)\]/)?.[1] ?? "";
  return LOG_COLORS[tag] ?? 33; // tapetum command output: yellow
}

/** A log line as screen rows `w` wide: long lines wrap, continuations indented. */
function wrapLog(l: string, w: number): string[] {
  const color = logColor(l);
  const rows: string[] = [];
  let rest = l, width = w;
  while (rest.length > width) {
    // Break at the last space that keeps at least half the row; else mid-word.
    let cut = rest.lastIndexOf(" ", width);
    if (cut < width / 2) cut = width;
    rows.push(rest.slice(0, cut));
    rest = rest.slice(cut).trimStart();
    width = Math.max(1, w - 2);
  }
  rows.push(rest);
  return rows.map((r, i) => " " + c(color, (i ? "  " : "") + r));
}

const last = (k: string) => series[k].at(-1) ?? 0;

/**
 * The steps of a running (or just finished) up, above the logs on the same
 * screen: a row of stage chips (wrapped to the width), then the current
 * detail or the outcome.
 */
function renderSteps(out: string[], W: number): void {
  const sp = splash!;
  const spin = SPIN[Math.floor(Date.now() / 100) % SPIN.length];
  const secs = (ms: number) => `${Math.round(ms / 1000)}s`;
  const chips = STAGES.map((st, i) => {
    const t0 = sp.started[i], t1 = sp.started[i + 1] ?? sp.endedAt ?? Date.now();
    if (i < sp.stage || sp.result === "ok") return { text: `✔ ${st.title}${t0 ? ` ${secs(t1 - t0)}` : ""}`, paint: (x: string) => c(32, x) };
    if (i === sp.stage) {
      const icon = sp.result === "fail" ? "✘" : spin;
      return { text: `${icon} ${st.title}${t0 ? ` ${secs((sp.endedAt ?? Date.now()) - t0)}` : ""}`, paint: (x: string) => c(sp.result === "fail" ? 31 : 33, bold(x)) };
    }
    return { text: `· ${st.title}`, paint: dim };
  });
  let line = " " + c(36, bold("up")) + dim(` ${plan} `), len = 4 + plan.length;
  for (const ch of chips) {
    if (len + ch.text.length + 3 > W) { out.push(line); line = "      "; len = 6; }
    line += (len > 6 ? dim(" › ") : "") + ch.paint(ch.text); len += ch.text.length + 3;
  }
  out.push(line);
  if (sp.result === "ok") {
    out.push(" " + c(42, c(30, " ready ")) + "  run " + bold("docent") + ": it runs on your cloud agent " + dim("(in a terminal opened earlier, run hash -r first)"));
  } else if (sp.result === "fail") {
    out.push(" " + c(41, " up failed ") + "  " + (sp.error ?? "see the logs below").slice(0, W - 16) + dim("   u: try again · Esc: hide"));
  } else if (sp.detail) {
    out.push("      " + dim(sp.detail.slice(0, W - 8)));
  }
  out.push(dim("─".repeat(W)));
}

function renderLogin(out: string[], W: number): void {
  const code = login!.code;
  const spin = SPIN[Math.floor(Date.now() / 100) % SPIN.length];
  out.push("");
  out.push("  " + bold("Sign in with your smartloop account"));
  out.push("");
  if (!code) {
    out.push("  " + c(33, spin) + " " + dim("asking api.smartloop.ai for a code…"));
    return;
  }
  out.push("  1. Open " + c(36, code.url.slice(0, Math.max(10, W - 12))));
  out.push(dim("     (a browser should have opened it; any device works)"));
  out.push("");
  out.push("  2. Confirm the code");
  out.push("");
  out.push("       " + c(7, bold(`  ${code.user_code}  `)));
  out.push("");
  const left = Math.max(0, Math.round((code.expires_at - Date.now()) / 1000));
  out.push("  " + c(33, spin) + " " + dim(`waiting for the confirmation · expires in ${Math.floor(left / 60)}:${String(left % 60).padStart(2, "0")}`));
}

function renderPicker(out: string[], W: number): void {
  out.push("");
  out.push("  " + bold("GPU plan for the next up") + dim("   ↑/↓ or j/k move · Enter pick · 1-9 quick pick · Esc cancel"));
  out.push("");
  const nw = Math.max(4, ...plans.map((p) => p.name.length));
  const gw = Math.max(3, ...plans.map((p) => p.gpu.length));
  out.push(dim(`       ${"PLAN".padEnd(nw)}  ${"GPU".padEnd(gw)}  ${"PER HOUR".padStart(8)}  ${"STOPPED".padStart(7)}  STATUS`));
  plans.forEach((p, i) => {
    const cur = p.name === plan ? c(36, "●") : " ";
    const num = i < 9 ? `${i + 1}` : " ";
    const row = `${p.name.padEnd(nw)}  ${p.gpu.padEnd(gw)}  ${p.price.padStart(8)}  ${p.stopped.padStart(7)}  ${p.status}`;
    const text = row.slice(0, Math.max(10, W - 8));
    if (i === picker!.idx) out.push(` ${c(36, "▶")} ${cur}${dim(num)} ${c(7, ` ${text} `)}`);
    else out.push(`   ${cur}${dim(num)}  ${selectable(p) ? text : dim(text)}`);
  });
  out.push("");
  out.push(dim("  Spot is cheaper but can be stopped at any time (disk kept); -ondemand isn't."));
  if (!plans.some((p) => p.price)) out.push(dim("  (prices not available yet)"));
}

/**
 * The bottom bar: every shortcut as `[k] label` on a full-width band, with the
 * flash message or scroll state at its right.
 */
function shortcutBar(W: number): string {
  const BG = "\x1b[48;5;236m", KEY = "\x1b[1;36m", OFF = "\x1b[22;39m";
  const keys: [string, string][] = [["u", "up"], ["s", "stop"], ["d", "down"], ["L", "login"], ["i", "agent sign-in"], ["r", "reconnect"],
    ["p", `gpu: ${plan}`], ["↑↓", "scroll"], ["q", "quit"]];
  let left = "", len = 0;
  for (const [k, label] of keys) {
    const piece = ` [${k}] ${label} `;
    if (len + piece.length > W) break;
    left += ` ${KEY}[${k}]${OFF} ${label} `; len += piece.length;
  }
  const note = flash || (logView.back ? `${logView.back} lines back · G follow` : "");
  const right = note && len + note.length + 2 <= W ? `\x1b[33m${note}\x1b[39m ` : "";
  const gap = Math.max(0, W - len - (right ? note.length + 1 : 0));
  return BG + left + " ".repeat(gap) + right + "\x1b[0m";
}

function render(): void {
  const W = process.stdout.columns || 100, H = process.stdout.rows || 30;
  const sbColor = sandbox.status === "running" ? 32 : ["none", "failed", "signed out", "unreachable"].includes(sandbox.status) ? 31 : 33;
  const boxColor = box.status === "running" ? 32 : box.status === "-" ? 90 : 33;
  const out: string[] = [];
  // Mini GPU graphs at the header's right, as wide as the room beside it allows.
  const gw = Math.min(24, W - 60 - miniWidth(0));
  const minis = gw >= 6;
  const room = W - 34 - VERSION.length - (minis ? miniWidth(gw) + 1 : 0);
  out.push(bold(" tapetum ") + c(36, `v${VERSION}`) + " " + dim(new Date().toLocaleTimeString()) +
    (running ? "  " + c(33, `● running: ${running.name}`) + (cmdLine ? dim(`  ${cmdLine}`.slice(0, Math.max(0, room - running.name.length))) : "") : ""));
  const progress = sandbox.status !== "running" && sandbox.progress ? dim(`  ${sandbox.progress}`.slice(0, Math.max(0, room))) : "";
  out.push(` sandbox ${c(sbColor, sandbox.status.padEnd(10))} ${dim(sandbox.id)}${progress}`);
  out.push(` box     ${c(boxColor, box.status.padEnd(10))} ${box.plan}${box.gpu ? dim(`  ${box.gpu}`) : ""}`);
  out.push(` proxy   ${proxy.startsWith("up") ? c(32, proxy) : c(sandbox.status === "running" ? 31 : 90, proxy)}`);
  if (minis) {
    miniGraphs(gw).forEach((m, i) => {
      const gap = W - vis(out[i]) - vis(m) - 1;
      out[i] = gap > 0 ? out[i] + " ".repeat(gap) + m : out[i];
    });
  }
  out.push(dim("─".repeat(W)));
  if (login) {
    renderLogin(out, W);
  } else if (picker) {
    renderPicker(out, W);
  } else {
    // An up in progress shows its steps above the logs, on the same screen.
    if (splash) renderSteps(out, W);
    // Every row between the header and the footer holds log lines, newest at
    // the bottom; long lines wrap rather than being cut off.
    const wait = logView.back ? undefined : preparingLogs();
    const rows = Math.max(1, H - out.length - 1 - (wait ? 1 : 0));
    let shown: string[] = [];
    for (let i = logs.length - logView.back - 1; i >= 0 && shown.length < rows; i--) shown = [...wrapLog(logs[i], W - 2), ...shown];
    out.push(...shown.slice(-rows));
    if (wait) out.push(" " + c(33, SPIN[Math.floor(Date.now() / 100) % SPIN.length]) + " " + dim(wait));
  }
  const footer = login
    ? c(46, c(30, " signing in: confirm the code in your browser · Esc cancel "))
    : picker
    ? c(46, c(30, " pick a GPU plan: ↑/↓ Enter · Esc cancel "))
    : confirming
    ? c(41, " Delete your agent sandbox, the GPU box and its disk? y/N ")
    : shortcutBar(W);
  // The footer sits on the last row; anything between is blank.
  while (out.length < H - 1) out.push("");
  out.length = Math.max(0, H - 1);
  out.push(footer);
  process.stdout.write("\x1b[H" + out.slice(0, H).map((l) => l + "\x1b[K").join("\n"));
}

// ---------------------------------------------------------------- main
process.stdout.write("\x1b[?1049h\x1b[?25l"); // alt screen, hide cursor
const restore = () => process.stdout.write("\x1b[?25h\x1b[?1049l");
process.on("exit", restore);
process.on("SIGINT", () => onKey("q"));
process.on("exit", () => running?.child.kill());
if (process.stdin.isTTY) {
  process.stdin.setRawMode(true);
  process.stdin.on("data", (d) => onKey(d.toString()));
}

log("[tapetum] logs and GPU stats come from your sandbox through api.smartloop.ai, every few seconds");
void loadPlans();
const tick = async () => { await sampleSandbox(); await sampleProxy(); render(); };
void tick();
setInterval(() => void tick(), 3_000);
// The API allows 5 telemetry reads per 10 s per account.
// 3 s: 3-4 asks per 10 s, under the API's 5, with room for a second one.
setInterval(() => void sampleTelemetry().then(render), 3_000);
setInterval(render, 1_000);
process.stdout.on("resize", render);
setTimeout(() => {
  if (signedOut) log("[tapetum] not signed in: press L to sign in with your smartloop account");
  else if (sandbox.status === "none") log("[tapetum] no sandbox yet: press u to bring it all up (sandbox → GPU box → agent), p to pick the GPU first");
}, 2_500);
// `tapetum up` in a terminal lands here with --run up: start it, steps above the logs.
const runArg = process.argv.indexOf("--run");
if (runArg > 0 && process.argv[runArg + 1]) runCommand(process.argv[runArg + 1]);
// The steps' spinner wants faster frames than the 1 s data tick.
setInterval(() => { if ((splash && !splash.result) || preparingLogs() || login) render(); }, 120);
render();
