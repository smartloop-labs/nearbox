/**
 * tapetum top — live dashboard for the GPU-backed Docent agent: one screen.
 *
 *   header   sandbox / box / tunnel state; at its right, one-line braille
 *            graphs of the box's CPU, GPU util, VRAM and power
 *   logs     the rest of the screen: the box agent's log (tail -F), the local
 *            tunnel log and tapetum command output (↑/↓ j/k PgUp/PgDn g/G scroll)
 *
 * GPU stats and agent logs stream over your local `gpushed ssh` (same
 * account as the sandbox), so nothing extra runs on the sandbox.
 * Plain ANSI, no dependencies.
 *
 * `tapetum` with no arguments opens this. Keys run the tapetum commands,
 * their output going to the logs:
 *   u up · s stop · d down (asks y/N) · L login · f reopen tunnel
 *   p pick the GPU plan for up (↑/↓ or j/k, Enter, Esc) · q quit
 */
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { existsSync, readFileSync, statSync, openSync, readSync, closeSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const PORT = Number(process.env.TAPETUM_AGENT_PORT ?? 38540);
const GPUSHED = process.env.TAPETUM_GPUSHED || "gpushed";
const STATE = join(homedir(), ".config", "tapetum");
const HISTORY = 120; // two samples per braille column of the mini graphs
const LOG_KEEP = 2000;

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

let box = { name: "-", plan: "-", status: "checking…", ip: "-" };
/** The Luxor sandbox's (random) name from the session file; re-read as up/down change it. */
function sandboxLabel(): string {
  try { return JSON.parse(readFileSync(join(STATE, "luxor-session.json"), "utf8")).name ?? "-"; } catch { return "none"; }
}
let memTotal = 0;
let powerLimit = 0; // W, from nvidia-smi: the power meter's full scale
let tunnel = "checking…";

// ---------------------------------------------------------------- sources
async function sampleLatency(): Promise<void> {
  const t0 = performance.now();
  try {
    const res = await fetch(`http://127.0.0.1:${PORT}/health`, { signal: AbortSignal.timeout(3000) });
    const ms = performance.now() - t0;
    tunnel = res.ok ? `up  localhost:${PORT}  ${ms.toFixed(0)} ms` : `agent HTTP ${res.status}`;
  } catch {
    tunnel = "down (docent will reopen it on next start)";
  }
}

function sampleBox(): void {
  const p = spawn(GPUSHED, ["status"], { stdio: ["ignore", "pipe", "ignore"] });
  let out = "";
  p.stdout.on("data", (d) => (out += d));
  p.on("close", () => {
    if (/No box/.test(out)) { box = { name: "-", plan: "-", status: "no box", ip: "-" }; return; }
    box = {
      name: out.match(/Box\s+(\S+)/)?.[1] ?? box.name,
      plan: out.match(/Plan:\s*(\S+)/)?.[1] ?? box.plan,
      status: out.match(/Status:\s*(\S+)/)?.[1] ?? box.status,
      ip: out.match(/IP:\s*(\S+)/)?.[1] ?? box.ip,
    };
  });
  p.on("error", () => (box.status = `${GPUSHED} not found`));
}

/** A long-lived `gpushed ssh <cmd>` whose stdout lines go to onLine; restarts while the box is up. */
function stream(label: string, cmd: string, onLine: (l: string) => void): void {
  let child: ChildProcess | undefined;
  const start = () => {
    // Poll fast while the first status check is out, so logs start promptly.
    if (box.status !== "running") { setTimeout(start, box.status === "checking…" ? 500 : 5_000); return; }
    child = spawn(GPUSHED, ["ssh", cmd], { stdio: ["ignore", "pipe", "ignore"] });
    let buf = "";
    child.stdout!.on("data", (d) => {
      buf += d;
      let i;
      while ((i = buf.indexOf("\n")) >= 0) { onLine(buf.slice(0, i)); buf = buf.slice(i + 1); }
    });
    child.on("close", () => { log(`[${label}] stream ended; reconnecting`); setTimeout(start, 5_000); });
    child.on("error", () => setTimeout(start, 10_000));
  };
  start();
  process.on("exit", () => child?.kill());
}

/** The box's CPU: busy share of the time between two /proc/stat "cpu" lines. */
let lastCpu: { busy: number; total: number } | undefined;
function onCpu(line: string): void {
  const f = line.trim().split(/\s+/).slice(1).map(Number); // user nice system idle iowait irq softirq steal …
  if (f.length < 4 || f.some(Number.isNaN)) return;
  const total = f.slice(0, 8).reduce((a, b) => a + b, 0), idle = f[3] + (f[4] ?? 0);
  if (lastCpu && total > lastCpu.total) push("cpu", (100 * (total - idle - lastCpu.busy)) / (total - lastCpu.total));
  lastCpu = { busy: total - idle, total };
}

/** One line of the box stream: "G <nvidia-smi csv>" or "C <first line of /proc/stat>". */
function onBox(line: string): void {
  if (line.startsWith("G ")) onGpu(line.slice(2));
  else if (line.startsWith("C ")) onCpu(line.slice(2));
}

function onGpu(line: string): void {
  const [util, used, total, temp, power, limit] = line.split(",").map((x) => parseFloat(x));
  if ([util, used, total].some(Number.isNaN)) return;
  memTotal = total;
  if (limit > 0) powerLimit = limit;
  push("gpu", util); push("mem", used / 1024); push("power", power || 0);
}

/** New lines appended to the local tunnel log. */
let fwdOffset = -1;
function tailForwardLog(): void {
  const f = join(STATE, "forward.log");
  if (!existsSync(f)) return;
  const size = statSync(f).size;
  if (fwdOffset < 0 || size < fwdOffset) fwdOffset = Math.max(0, size - 2048);
  if (size === fwdOffset) return;
  const fd = openSync(f, "r");
  const b = Buffer.alloc(size - fwdOffset);
  readSync(fd, b, 0, b.length, fwdOffset);
  closeSync(fd);
  fwdOffset = size;
  for (const l of b.toString().split("\n")) if (l.trim()) log(`[tunnel] ${l}`);
}

/** Until the box's agent log starts flowing, what the logs are waiting on. */
let agentSeen = false;
const STARTED = Date.now();
function preparingLogs(): string | undefined {
  if (agentSeen) return undefined;
  if (box.status === "checking…") return "preparing logs… checking the GPU box";
  if (box.status !== "running") return undefined; // no box: the hint above says press u
  return Date.now() - STARTED < 30_000
    ? "preparing logs… connecting to the box's agent"
    : "still waiting for the agent's log (the box may be booting)";
}

// ---------------------------------------------------------------- up steps
/** Stages of `tapetum up`, each entered when its output first shows a marker. */
const STAGES: { title: string; marks: RegExp }[] = [
  { title: "sign-ins", marks: /^==> (Luxor|gpushed)/ },
  { title: "sandbox", marks: /No sandbox yet|Sandbox is|Preparing ~\/tapetum|kept running/ },
  { title: "GPU box", marks: /Creating\/starting gpushed GPU box|Starting a fresh GPU box/ },
  { title: "connect", marks: /Testing SSH|Waiting for SSH/ },
  { title: "Docent + agent", marks: /Copying scripts to the GPU box|Installing Docent/ },
  { title: "tunnel", marks: /Starting the box and its Docent agent|Opening the sandbox -> box tunnel/ },
  { title: "models", marks: /^==> Model|^NOTE: couldn't enable/ },
  { title: "docent → box", marks: /now runs against the GPU box|tapetum is up/ },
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
  if ((/^(…|✅|ssh attempt|Box |    )/.test(raw) || /^[…✅]/.test(l))) splash.detail = l.replace(/^[…\s]+/, "");
  if (/Error|failed|never|Timed out/.test(l)) splash.error = l;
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
/** A row of `gpushed plans`. Until that answers (or if it can't), the fallback list. */
type Plan = { name: string; gpu: string; price: string; stopped: string; status: string };
let plans: Plan[] = [
  { name: "a100", gpu: "A100 40 GB (Spot)", price: "", stopped: "", status: "" },
  { name: "l4", gpu: "L4 24 GB (Spot)", price: "", stopped: "", status: "" },
  { name: "t4", gpu: "Tesla T4 16 GB (Spot)", price: "", stopped: "", status: "" },
  { name: "l4-ondemand", gpu: "L4 24 GB", price: "", stopped: "", status: "" },
  { name: "a100-ondemand", gpu: "A100 40 GB", price: "", stopped: "", status: "" },
];
let plan = process.env.GPUSHED_PLAN || "a100";
/** The plan picker (p): the highlighted row while it's open. */
let picker: { idx: number } | undefined;
/** gpushed lists plans it can't create yet ("coming soon"); those can't be picked. */
const selectable = (p: Plan) => !/coming soon/i.test(p.status);

function loadPlans(): void {
  const p = spawn(GPUSHED, ["plans"], { stdio: ["ignore", "pipe", "ignore"] });
  let out = "";
  p.stdout.on("data", (d) => (out += d));
  p.on("close", () => {
    const rows: Plan[] = [];
    for (const l of out.split("\n")) {
      const m = l.match(/^\s+([a-z0-9][a-z0-9-]*)\s+(.+?)\s+(\$[\d.]+)\s+(\$[\d.]+)\s+(.*)$/);
      // The box setup needs CUDA (nvidia-smi, Docent's GPU runtime): no TPUs.
      if (m && !/TPU/i.test(m[2])) rows.push({ name: m[1], gpu: m[2].trim(), price: m[3], stopped: m[4], status: m[5].trim() });
    }
    if (rows.length) { plans = rows; render(); }
  });
  p.on("error", () => {});
}
let running: { name: string; child: ChildProcess } | undefined;
let confirming = false;
let flash = "";

function runCommand(name: string, args: string[] = []): void {
  if (running) { flash = `'${running.name}' is still running`; return; }
  log(`[tapetum] ▶ tapetum ${[name, ...args].join(" ")}${name === "up" ? `  (plan ${plan})` : ""}`);
  const child = spawn("bash", [TAPETUM, name, ...args], {
    cwd: HOME_DIR, // our own cwd may be an upgraded-away version folder
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, GPUSHED_PLAN: plan },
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
    sampleBox();
  });
}

function onKey(k: string): void {
  flash = "";
  if (splash?.result && k === "\x1b") { splash = undefined; render(); return; }
  if (picker) { onPickerKey(k); render(); return; }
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
    case "L": {
      // Sign-ins prompt and open a browser: hand the real terminal over.
      if (running) { flash = `'${running.name}' is still running`; return; }
      process.stdout.write("\x1b[?25h\x1b[?1049l");
      process.stdin.setRawMode?.(false);
      const r = spawnSync("bash", [TAPETUM, "login"], { cwd: HOME_DIR, stdio: "inherit", env: { ...process.env, GPUSHED_PLAN: plan } });
      process.stdin.setRawMode?.(true);
      process.stdout.write("\x1b[?1049h\x1b[?25l");
      log(`[tapetum] ${r.status === 0 ? "✔ login done" : `✘ login failed (exit ${r.status})`}`);
      break;
    }
    case "f": runCommand("forward", ["--detach"]); break;
    case "d":
      if (running) { flash = `'${running.name}' is still running`; return; }
      confirming = true; break;
    case "p":
      if (running) { flash = "plan applies to the next up; wait for the current command"; return; }
      picker = { idx: Math.max(0, plans.findIndex((p) => p.name === plan)) };
      loadPlans(); // fresh prices and availability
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
const LOG_COLORS: Record<string, number> = { agent: 32, tunnel: 36, gpu: 34, top: 90, tapetum: 35 };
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
    out.push(" " + c(42, c(30, " ready ")) + "  run " + bold("docent") + ": it runs on the GPU box " + dim("(in a terminal opened earlier, run hash -r first)"));
  } else if (sp.result === "fail") {
    out.push(" " + c(41, " up failed ") + "  " + (sp.error ?? "see the logs below").slice(0, W - 16) + dim("   u: try again · Esc: hide"));
  } else if (sp.detail) {
    out.push("      " + dim(sp.detail.slice(0, W - 8)));
  }
  out.push(dim("─".repeat(W)));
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
  out.push(dim("  Spot is cheaper but can be stopped by Google at any time (disk kept); -ondemand isn't."));
  if (!plans.some((p) => p.price)) out.push(dim("  (fetching prices from gpushed plans…)"));
}

/**
 * The bottom bar: every shortcut as `[k] label` on a full-width band, with the
 * flash message or scroll state at its right.
 */
function shortcutBar(W: number): string {
  const BG = "\x1b[48;5;236m", KEY = "\x1b[1;36m", OFF = "\x1b[22;39m";
  const keys: [string, string][] = [["u", "up"], ["s", "stop"], ["d", "down"], ["L", "login"], ["f", "tunnel"],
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
  const stateColor = box.status === "running" ? 32 : box.status === "no box" ? 31 : 33;
  const out: string[] = [];
  // Mini GPU graphs at the header's right, as wide as the room beside it allows.
  const gw = Math.min(24, W - 60 - miniWidth(0));
  const minis = gw >= 6;
  const room = W - 34 - VERSION.length - (minis ? miniWidth(gw) + 1 : 0);
  out.push(bold(" tapetum ") + c(36, `v${VERSION}`) + " " + dim(new Date().toLocaleTimeString()) +
    (running ? "  " + c(33, `● running: ${running.name}`) + (cmdLine ? dim(`  ${cmdLine}`.slice(0, Math.max(0, room - running.name.length))) : "") : ""));
  out.push(` sandbox ${sandboxLabel()}`);
  out.push(` box     ${c(stateColor, box.status.padEnd(10))} ${box.plan} ${dim(box.name)}  ${box.ip}`);
  out.push(` tunnel  ${tunnel.startsWith("up") ? c(32, tunnel) : c(31, tunnel)}`);
  if (minis) {
    miniGraphs(gw).forEach((m, i) => {
      const gap = W - vis(out[i]) - vis(m) - 1;
      out[i] = gap > 0 ? out[i] + " ".repeat(gap) + m : out[i];
    });
  }
  out.push(dim("─".repeat(W)));
  if (picker) {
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
  const footer = picker
    ? c(46, c(30, " pick a GPU plan: ↑/↓ Enter · Esc cancel "))
    : confirming
    ? c(41, " Delete the GPU box + disk and the Luxor sandbox? y/N ")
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

log("[top] streaming GPU stats and agent log from the box over gpushed ssh");
sampleBox();
loadPlans();
setInterval(sampleBox, 15_000);
setInterval(() => { void sampleLatency(); tailForwardLog(); render(); }, 1_000);
// One connection for both: the GPU (first one) and the box's CPU, every 2 s.
stream("gpu", `while :; do echo "G $(nvidia-smi --query-gpu=utilization.gpu,memory.used,memory.total,temperature.gpu,power.draw,power.limit --format=csv,noheader,nounits | head -1)"; echo "C $(head -1 /proc/stat)"; sleep 2; done`, onBox);
// The tunnel's own health checks (one a second) would bury everything else.
const HEALTH_CHECK = /"GET \/health HTTP\/[\d.]+" 200\b/;
stream("agent", "tail -n 20 -F ~/.smartloop/server.log 2>/dev/null", (l) => {
  agentSeen = true;
  if (!HEALTH_CHECK.test(l)) log(`[agent] ${l}`);
});
process.stdout.on("resize", render);
if (!existsSync(join(STATE, "luxor-session.json"))) log("[tapetum] no sandbox yet: press u to bring it all up (sandbox → GPU box → Docent), p to pick the GPU first");
// `tapetum up` in a terminal lands here with --run up: start it, steps above the logs.
const runArg = process.argv.indexOf("--run");
if (runArg > 0 && process.argv[runArg + 1]) runCommand(process.argv[runArg + 1]);
// The steps' spinner wants faster frames than the 1 s data tick.
setInterval(() => { if ((splash && !splash.result) || preparingLogs()) render(); }, 120);
render();
