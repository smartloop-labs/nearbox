/**
 * nearbox top — live dashboard for the GPU-backed Docent agent.
 *
 *   header   sandbox / box / tunnel state
 *   meters   htop-style bars: GPU util, VRAM, temp, power (of its limit)
 *   graphs   btop-style braille tiles: traffic in/out, latency, GPU util, VRAM, temp, power
 *   logs     (l) the box agent's log (tail -F), the local tunnel log and
 *            nearbox command output, full screen
 *
 * GPU stats and agent logs stream over your local `gpushed ssh` (same
 * account as the sandbox), so nothing extra runs on the sandbox. Traffic is
 * the tunnel process's I/O counters (/proc, Linux); n/a elsewhere.
 * Plain ANSI, no dependencies.
 *
 * `nearbox` with no arguments opens this. Keys run the nearbox commands,
 * their output going to the logs (l):
 *   u up · s stop · d down (asks y/N) · L login · f reopen tunnel
 *   p pick the GPU plan for up (↑/↓ or j/k, Enter, Esc)
 *   l logs, full screen (like k9s: ↑/↓ j/k PgUp/PgDn g/G scroll, Esc back) · q quit
 */
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { existsSync, readFileSync, statSync, openSync, readSync, closeSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const PORT = Number(process.env.NEARBOX_AGENT_PORT ?? 38540);
const GPUSHED = process.env.NEARBOX_GPUSHED || "gpushed";
const STATE = join(homedir(), ".config", "nearbox");
const HISTORY = 600; // two samples per braille column, wide terminals included
const LOG_KEEP = 2000;

// ---------------------------------------------------------------- state
type Series = number[];
const series: Record<string, Series> = { rx: [], tx: [], lat: [], gpu: [], mem: [], temp: [], power: [] };
const push = (k: string, v: number) => { const s = series[k]; s.push(v); if (s.length > HISTORY) s.shift(); };
const logs: string[] = [];
const log = (line: string) => {
  logs.push(line);
  if (logs.length > LOG_KEEP) logs.shift();
  // Scrolled back in the log view: keep the same lines on screen.
  else if (logView && logView.back > 0) logView.back++;
};
/** The full-screen log view (l): `back` lines up from the newest; 0 follows new lines. */
let logView: { back: number } | undefined;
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
let lastIo: { r: number; w: number; t: number } | undefined;

// ---------------------------------------------------------------- sources
function forwardPid(): number | undefined {
  try { return Number(readFileSync(join(STATE, "forward.pid"), "utf8").trim()) || undefined; } catch { return undefined; }
}

/** Bytes through the tunnel process: rchar/wchar from /proc (Linux). */
function sampleTraffic(): void {
  const pid = forwardPid();
  if (!pid || !existsSync(`/proc/${pid}/io`)) { push("rx", 0); push("tx", 0); lastIo = undefined; return; }
  const io = readFileSync(`/proc/${pid}/io`, "utf8");
  const r = Number(io.match(/^rchar:\s*(\d+)/m)?.[1] ?? 0);
  const w = Number(io.match(/^wchar:\s*(\d+)/m)?.[1] ?? 0);
  const t = Date.now();
  if (lastIo) {
    const dt = (t - lastIo.t) / 1000 || 1;
    push("rx", Math.max(0, (r - lastIo.r) / dt / 1024));
    push("tx", Math.max(0, (w - lastIo.w) / dt / 1024));
  }
  lastIo = { r, w, t };
}

async function sampleLatency(): Promise<void> {
  const t0 = performance.now();
  try {
    const res = await fetch(`http://127.0.0.1:${PORT}/health`, { signal: AbortSignal.timeout(3000) });
    const ms = performance.now() - t0;
    tunnel = res.ok ? `up  localhost:${PORT}` : `agent HTTP ${res.status}`;
    push("lat", ms);
  } catch {
    tunnel = "down (docent will reopen it on next start)";
    push("lat", 0);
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
    if (box.status !== "running") { setTimeout(start, 5_000); return; }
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

function onGpu(line: string): void {
  const [util, used, total, temp, power, limit] = line.split(",").map((x) => parseFloat(x));
  if ([util, used, total].some(Number.isNaN)) return;
  memTotal = total;
  if (limit > 0) powerLimit = limit;
  push("gpu", util); push("mem", used / 1024); push("temp", temp || 0); push("power", power || 0);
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

// ---------------------------------------------------------------- splash (up)
const LOGO = [
  "█▄  █ █▀▀▀ ▄▀▀▀▄ █▀▀▀▄ █▀▀▀▄ ▄▀▀▀▄ ▀▄ ▄▀",
  "█ ▀▄█ █▀▀  █▀▀▀█ █▀▀▀▄ █▀▀▀▄ █   █  ▄▀▄ ",
  "▀   ▀ ▀▀▀▀ ▀   ▀ ▀   ▀ ▀▀▀▀   ▀▀▀  ▀   ▀",
];
/** Stages of `nearbox up`, each entered when its output first shows a marker. */
const STAGES: { title: string; marks: RegExp }[] = [
  { title: "Sign-ins (Luxor, gpushed)", marks: /^==> (Luxor|gpushed)/ },
  { title: "Luxor sandbox", marks: /No sandbox yet|Sandbox is|Preparing ~\/nearbox|kept running/ },
  { title: "GPU box", marks: /Creating\/starting gpushed GPU box|Starting a fresh GPU box/ },
  { title: "Connecting to the box", marks: /Testing SSH|Waiting for SSH/ },
  { title: "Installing Docent + agent", marks: /Copying scripts to the GPU box|Installing Docent/ },
  { title: "Tunnel to this machine", marks: /Starting the box and its Docent agent|Opening the sandbox -> box tunnel/ },
  { title: "Models", marks: /^==> Model|^NOTE: couldn't enable/ },
  { title: "docent → GPU box", marks: /now runs against the GPU box|nearbox is up/ },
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
// NEARBOX_HOME (Homebrew: opt/nearbox/libexec) survives `brew upgrade`; this
// file's own folder (Cellar/nearbox/<version>) is deleted by it, which broke
// the keys of a dashboard left open across an upgrade.
const HOME_DIR = process.env.NEARBOX_HOME && existsSync(process.env.NEARBOX_HOME) ? process.env.NEARBOX_HOME : join(import.meta.dirname, "..");
const NEARBOX = process.env.NEARBOX_BIN || join(HOME_DIR, "bin", "nearbox"); // override: tests
/** A row of `gpushed plans`. Until that answers (or if it can't), the fallback list. */
type Plan = { name: string; gpu: string; price: string; stopped: string; status: string };
let plans: Plan[] = [
  { name: "l4", gpu: "L4 24 GB (Spot)", price: "", stopped: "", status: "" },
  { name: "a100", gpu: "A100 40 GB (Spot)", price: "", stopped: "", status: "" },
  { name: "t4", gpu: "Tesla T4 16 GB (Spot)", price: "", stopped: "", status: "" },
  { name: "l4-ondemand", gpu: "L4 24 GB", price: "", stopped: "", status: "" },
  { name: "a100-ondemand", gpu: "A100 40 GB", price: "", stopped: "", status: "" },
];
let plan = process.env.GPUSHED_PLAN || "l4";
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
  log(`[nearbox] ▶ nearbox ${[name, ...args].join(" ")}${name === "up" ? `  (plan ${plan})` : ""}`);
  const child = spawn("bash", [NEARBOX, name, ...args], {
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
    log(`[nearbox] ${code === 0 ? "✔" : "✘"} ${name} ${code === 0 ? "done" : `failed (exit ${code})`}`);
    running = undefined;
    if (name === "up" && splash) {
      splash.result = code === 0 ? "ok" : "fail";
      splash.endedAt = Date.now();
      if (code === 0) { splash.stage = STAGES.length; setTimeout(() => { if (splash?.result === "ok") { splash = undefined; render(); } }, 4_000); }
    }
    sampleBox();
  });
}

function onKey(k: string): void {
  flash = "";
  if (splash?.result && !logView && !["q", "Q", "u", "l", "\x03"].includes(k)) { splash = undefined; render(); return; }
  if (picker) { onPickerKey(k); render(); return; }
  if (logView && !confirming) { if (onLogKey(k)) { render(); return; } }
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
      const r = spawnSync("bash", [NEARBOX, "login"], { cwd: HOME_DIR, stdio: "inherit", env: { ...process.env, GPUSHED_PLAN: plan } });
      process.stdin.setRawMode?.(true);
      process.stdout.write("\x1b[?1049h\x1b[?25l");
      log(`[nearbox] ${r.status === 0 ? "✔ login done" : `✘ login failed (exit ${r.status})`}`);
      break;
    }
    case "f": runCommand("forward", ["--detach"]); break;
    case "l": logView = { back: 0 }; break;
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

/** Keys of the log view; false hands the key on to the dashboard (u, s, d, …). */
function onLogKey(k: string): boolean {
  const page = Math.max(1, (process.stdout.rows || 30) - 8);
  const maxBack = Math.max(0, logs.length - page);
  const v = logView!;
  switch (k) {
    case "\x1b[A": case "k": v.back = Math.min(maxBack, v.back + 1); return true;
    case "\x1b[B": case "j": v.back = Math.max(0, v.back - 1); return true;
    case "\x1b[5~": case "b": v.back = Math.min(maxBack, v.back + page); return true;
    case "\x1b[6~": case " ": v.back = Math.max(0, v.back - page); return true;
    case "g": v.back = maxBack; return true;
    case "G": v.back = 0; return true;
    case "\x1b": case "l": case "q": logView = undefined; return true;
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
const COOL_IN: RGB[] = [[40, 110, 170], [70, 200, 230], [190, 240, 255]];
const COOL_OUT: RGB[] = [[120, 60, 170], [200, 90, 220], [250, 180, 250]];

/** Braille dots by [column][row from the top]: two samples per character, four levels per row. */
const DOTS = [[0x01, 0x02, 0x04, 0x40], [0x08, 0x10, 0x20, 0x80]];

/**
 * A btop-style area graph, `width` characters × `height` rows of braille:
 * filled under the line, newest on the right, each row tinted by its height.
 */
function braille(s: Series, width: number, height: number, stops: RGB[], max?: number, floor = 1e-9): string[] {
  const n = width * 2;
  const data = s.slice(-n);
  const pad = n - data.length;
  const top = max ?? Math.max(floor, ...data); // auto-scale, but never below floor
  const levels = height * 4;
  const dotsOf = (i: number) => {
    const v = i < pad ? 0 : data[i - pad];
    return v <= 0 ? 0 : Math.max(1, Math.round((Math.min(v, top) / top) * levels));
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
      line += bits ? String.fromCharCode(0x2800 + bits) : " ";
    }
    rows.push(fg(color, line));
  }
  return rows;
}

/** An htop meter: `label [|||||||     value]`, bars tinted green → red along the way. */
function meter(label: string, f: number, value: string, w: number, stops = HOT): string {
  const inner = Math.max(4, w - label.length - 2);
  const filled = Math.round(Math.min(1, Math.max(0, f)) * inner);
  const text = value.slice(0, inner);
  let bar = "";
  for (let i = 0; i < inner; i++) {
    if (i >= inner - text.length) bar += bold(text[i - (inner - text.length)]);
    else bar += i < filled ? fg(grad(stops, i / inner), "|") : " ";
  }
  return c(36, bold(label)) + dim("[") + bar + dim("]");
}

type Tile = { title: string; key: string; color: number; fmt: (v: number) => string; max?: number; floor?: number; idle?: string; stops?: RGB[] };

/** Visible width of a string with ANSI colors. */
const vis = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, "").length;

/** One bordered tile, `w` wide and `h` tall: title and value on the top edge, peak on the bottom. */
function tile(t: Tile, w: number, h: number): string[] {
  const data = series[t.key];
  const inner = Math.max(1, w - 4);
  const b = (x: string) => dim(x);
  const val = t.idle ?? t.fmt(data.at(-1) ?? 0);
  const head = ` ${c(t.color, bold(t.title))} `, tail = ` ${c(t.color, bold(val))} `;
  const top = b("╭─") + head + b("─".repeat(Math.max(0, w - 4 - vis(head) - vis(tail)))) + tail + b("─╮");
  const peak = t.idle ? "" : ` peak ${t.fmt(Math.max(0, ...data.slice(-inner)))} `;
  const bottom = b("╰" + "─".repeat(Math.max(0, w - 3 - peak.length))) + dim(peak) + b("─╯");
  const rows = Math.max(1, h - 2);
  const body = t.idle
    ? Array.from({ length: rows }, (_, r) => {
        const msg = r === Math.floor((rows - 1) / 2) ? t.idle!.slice(0, inner) : "";
        const left = Math.floor((inner - msg.length) / 2);
        return " ".repeat(left) + dim(msg) + " ".repeat(inner - left - msg.length);
      })
    : braille(data, inner, rows, t.stops ?? HOT, t.max, t.floor);
  return [top, ...body.map((l) => b("│") + " " + l + " " + b("│")), bottom];
}

/** The metrics as tiles: network in one row, the GPU in the next (fewer per row when narrow). */
function renderTiles(out: string[], W: number, avail: number): void {
  const noTraffic = !forwardPid() || !existsSync(`/proc/${forwardPid()}/io`);
  const noGpu = !series.gpu.length ? "waiting for the box" : undefined;
  const net: Tile[] = [
    { title: "traffic in", key: "rx", color: 36, fmt: fmtKB, stops: COOL_IN, floor: 1, idle: noTraffic ? "no tunnel" : undefined },
    { title: "traffic out", key: "tx", color: 35, fmt: fmtKB, stops: COOL_OUT, floor: 1, idle: noTraffic ? "no tunnel" : undefined },
    { title: "latency", key: "lat", color: 33, fmt: (v) => `${v.toFixed(0)} ms`, idle: last("lat") ? undefined : "tunnel down" },
  ];
  const gpu: Tile[] = [
    { title: "gpu util", key: "gpu", color: 32, fmt: (v) => `${v.toFixed(0)} %`, max: 100, idle: noGpu },
    { title: "vram", key: "mem", color: 34, fmt: (v) => `${v.toFixed(1)} GB`, max: memTotal ? memTotal / 1024 : undefined, idle: noGpu },
    { title: "temp", key: "temp", color: 31, fmt: (v) => `${v.toFixed(0)} °C`, max: 100, idle: noGpu },
    { title: "power", key: "power", color: 91, fmt: (v) => `${v.toFixed(0)} W`, idle: noGpu },
  ];
  // htop meters: the GPU right now, two per line.
  const g = !series.gpu.length;
  const mw = Math.floor((W - 3) / 2);
  const meters = [
    meter("GPU ", g ? 0 : last("gpu") / 100, g ? "" : `${last("gpu").toFixed(0)}%`, mw),
    meter("MEM ", g || !memTotal ? 0 : last("mem") / (memTotal / 1024), g ? "" : `${last("mem").toFixed(1)}/${(memTotal / 1024).toFixed(0)}G`, mw),
    meter("TMP ", g ? 0 : (last("temp") - 30) / 60, g ? "" : `${last("temp").toFixed(0)}°C`, mw), // 30 °C idle .. 90 °C hot
    meter("PWR ", g || !powerLimit ? 0 : last("power") / powerLimit, g ? "" : `${last("power").toFixed(0)}/${powerLimit ? powerLimit.toFixed(0) : "?"}W`, mw),
  ];
  out.push(" " + meters[0] + " " + meters[1]);
  out.push(" " + meters[2] + " " + meters[3]);
  avail -= 2;
  const perRow = W >= 100 ? 4 : W >= 60 ? 2 : 1;
  const grid: Tile[][] = [];
  for (const group of [net, gpu]) for (let i = 0; i < group.length; i += perRow) grid.push(group.slice(i, i + perRow));
  const th = Math.max(3, Math.floor(avail / grid.length));
  for (const row of grid) {
    // Tiles in a row share the width; the last ones take the remainder.
    const widths = row.map((_, i) => Math.floor((W * (i + 1)) / row.length) - Math.floor((W * i) / row.length));
    const cells = row.map((t, i) => tile(t, widths[i], th));
    for (let r = 0; r < th; r++) out.push(cells.map((cell) => cell[r]).join(""));
  }
}

/** Log lines tinted by their source tag. */
const LOG_COLORS: Record<string, number> = { agent: 32, tunnel: 36, gpu: 34, top: 90, nearbox: 35 };
function tintLog(l: string): string {
  if (/error|failed|✘|denied|refused/i.test(l)) return c(31, l);
  const tag = l.match(/^\[(\w+)\]/)?.[1] ?? "";
  return c(LOG_COLORS[tag] ?? 33, l); // nearbox command output: yellow
}

const last = (k: string) => series[k].at(-1) ?? 0;
const fmtKB = (v: number) => (v >= 1024 ? `${(v / 1024).toFixed(1)} MB/s` : `${v.toFixed(1)} KB/s`);

function renderSplash(out: string[], W: number): void {
  const sp = splash!;
  const pad = (s: string, len: number) => " ".repeat(Math.max(0, Math.floor((W - len) / 2))) + s;
  out.push("");
  for (const l of LOGO) out.push(pad(c(36, l), l.length));
  const sub = `Docent on your ${plan.toUpperCase()}, from anywhere`;
  out.push(pad(dim(sub), sub.length));
  out.push("");
  const spin = SPIN[Math.floor(Date.now() / 100) % SPIN.length];
  const secs = (ms: number) => `${Math.round(ms / 1000)}s`;
  STAGES.forEach((st, i) => {
    let icon: string, title = st.title, time = "";
    const t0 = sp.started[i], t1 = sp.started[i + 1] ?? sp.endedAt ?? Date.now();
    if (i < sp.stage || sp.result === "ok") { icon = c(32, "✔"); time = t0 ? dim(secs(t1 - t0)) : ""; }
    else if (i === sp.stage) {
      icon = sp.result === "fail" ? c(31, "✘") : c(33, spin);
      title = bold(title); time = t0 ? dim(secs((sp.endedAt ?? Date.now()) - t0)) : "";
    } else { icon = dim("·"); title = dim(title); }
    out.push(`        ${icon}  ${title} ${time}`);
    if (i === sp.stage && !sp.result && sp.detail) out.push(`           ${dim(sp.detail.slice(0, W - 14))}`);
  });
  out.push("");
  if (sp.result === "ok") {
    out.push(c(42, c(30, "  Ready  ")) + "  run " + bold("docent") + ": it runs on the GPU box " + dim("(in a terminal opened earlier, run hash -r first)"));
  } else if (sp.result === "fail") {
    out.push(c(41, "  up failed  ") + "  " + (sp.error ?? "press l for the logs").slice(0, W - 18));
    out.push(dim("  l: logs · u: try again · any other key: back to the dashboard"));
  }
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

function render(): void {
  const W = process.stdout.columns || 100, H = process.stdout.rows || 30;
  const stateColor = box.status === "running" ? 32 : box.status === "no box" ? 31 : 33;
  const out: string[] = [];
  out.push(bold(" nearbox ") + dim(new Date().toLocaleTimeString()) +
    (running ? "  " + c(33, `● running: ${running.name}`) + (cmdLine ? dim(`  ${cmdLine}`.slice(0, Math.max(0, W - 34 - running.name.length))) : "") : ""));
  out.push(` sandbox ${sandboxLabel()}`);
  out.push(` box     ${c(stateColor, box.status.padEnd(10))} ${box.plan} ${dim(box.name)}  ${box.ip}`);
  out.push(` tunnel  ${tunnel.startsWith("up") ? c(32, tunnel) : c(31, tunnel)}`);
  out.push(dim("─".repeat(W)));
  if (picker) {
    renderPicker(out, W);
  } else if (logView) {
    // Every row between the header and the footer holds log lines.
    const rows = Math.max(1, H - out.length - 1);
    const end = logs.length - logView.back;
    const shown = logs.slice(Math.max(0, end - rows), end);
    for (const l of shown) out.push(" " + tintLog(l.slice(0, W - 2)));
  } else if (splash) {
    renderSplash(out, W);
  } else {
  renderTiles(out, W, H - out.length - 1); // all rows but the footer
  }
  const footer = picker
    ? c(46, c(30, " pick a GPU plan: ↑/↓ Enter · Esc cancel "))
    : logView && !confirming
    ? c(46, c(30, ` logs ${logView.back ? `(${logView.back} lines back)` : "(following)"} `)) +
      `  ${bold("↑/↓")} scroll  ${bold("PgUp/PgDn")} page  ${bold("g/G")} top/bottom  ${bold("Esc")} back` +
      (flash ? "   " + c(33, flash) : "")
    : confirming
    ? c(41, " Delete the GPU box + disk and the Luxor sandbox? y/N ")
    : ` ${bold("u")} up  ${bold("s")} stop  ${bold("d")} down  ${bold("L")} login  ${bold("f")} tunnel  ${bold("p")} gpu: ${c(36, plan)}  ${bold("l")} logs  ${bold("q")} quit` +
      (flash ? "   " + c(33, flash) : dim("   ·  run docent in another terminal"));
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
setInterval(() => { sampleTraffic(); void sampleLatency(); tailForwardLog(); render(); }, 1_000);
stream("gpu", "nvidia-smi --query-gpu=utilization.gpu,memory.used,memory.total,temperature.gpu,power.draw,power.limit --format=csv,noheader,nounits -l 2", onGpu);
stream("agent", "tail -n 20 -F ~/.smartloop/server.log 2>/dev/null", (l) => log(`[agent] ${l}`));
process.stdout.on("resize", render);
// `nearbox up` in a terminal lands here with --run up: start it with the splash.
const runArg = process.argv.indexOf("--run");
if (runArg > 0 && process.argv[runArg + 1]) runCommand(process.argv[runArg + 1]);
// The splash spinner wants faster frames than the 1 s data tick.
setInterval(() => { if (splash && !splash.result) render(); }, 120);
render();
