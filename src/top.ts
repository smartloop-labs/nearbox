/**
 * nearbox top — live dashboard for the GPU-backed Docent agent.
 *
 *   header   sandbox / box / tunnel state
 *   graphs   tunnel traffic in/out, agent latency, GPU util, VRAM, temp, power
 *   logs     the box agent's log (tail -F) + the local tunnel log
 *
 * GPU stats and agent logs stream over your local `gpushed ssh` (same
 * account as the sandbox), so nothing extra runs on the sandbox. Traffic is
 * the tunnel process's I/O counters (/proc, Linux); n/a elsewhere.
 * Plain ANSI, no dependencies.
 *
 * `nearbox` with no arguments opens this. Keys run the nearbox commands,
 * their output streaming into the logs panel:
 *   u up · s stop · d down (asks y/N) · l login · f reopen tunnel
 *   p cycle GPU plan for up · q quit
 */
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { existsSync, readFileSync, statSync, openSync, readSync, closeSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const PORT = Number(process.env.NEARBOX_AGENT_PORT ?? 38540);
const GPUSHED = process.env.NEARBOX_GPUSHED || "gpushed";
const STATE = join(homedir(), ".config", "nearbox");
const HISTORY = 240;
const LOG_KEEP = 200;

// ---------------------------------------------------------------- state
type Series = number[];
const series: Record<string, Series> = { rx: [], tx: [], lat: [], gpu: [], mem: [], temp: [], power: [] };
const push = (k: string, v: number) => { const s = series[k]; s.push(v); if (s.length > HISTORY) s.shift(); };
const logs: string[] = [];
const log = (line: string) => { logs.push(line); if (logs.length > LOG_KEEP) logs.shift(); };

let box = { name: "-", plan: "-", status: "checking…", ip: "-" };
let memTotal = 0;
let tunnel = "checking…";
let gpuLine = "waiting for the box…";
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
  const [util, used, total, temp, power] = line.split(",").map((x) => parseFloat(x));
  if ([util, used, total].some(Number.isNaN)) return;
  memTotal = total;
  push("gpu", util); push("mem", used / 1024); push("temp", temp || 0); push("power", power || 0);
  gpuLine = `${util}% util · ${(used / 1024).toFixed(1)}/${(total / 1024).toFixed(0)} GB · ${temp}°C · ${power?.toFixed(0)} W`;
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
  { title: "Smartloop sign-in on the box", marks: /^==> Smartloop/ },
  { title: "Models", marks: /^==> Model|^NOTE: couldn't enable/ },
  { title: "docent → GPU box", marks: /now runs against the GPU box|nearbox is up/ },
];
type Splash = { stage: number; started: number[]; detail: string; url?: string; code?: string;
  result?: "ok" | "fail"; error?: string; endedAt?: number };
let splash: Splash | undefined;
const SPIN = "⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏";

function splashLine(raw: string): void {
  if (!splash) return;
  const l = raw.trim();
  for (let i = splash.stage + 1; i < STAGES.length; i++) {
    if (STAGES[i].marks.test(l)) { for (let j = splash.stage + 1; j <= i; j++) splash.started[j] = Date.now(); splash.stage = i; break; }
  }
  const url = l.match(/^Open (https?:\/\/\S+)/)?.[1];
  if (url) splash.url = url;
  const code = l.match(/confirm the code (\S+)/)?.[1];
  if (code) splash.code = code;
  if (/signed in as|Smartloop: box agent signed in/.test(l)) { splash.url = undefined; splash.code = undefined; }
  if (!url && !code && (/^(…|✅|ssh attempt|Box |    )/.test(raw) || /^[…✅]/.test(l))) splash.detail = l.replace(/^[…\s]+/, "");
  if (/Error|failed|never|Timed out/.test(l)) splash.error = l;
}

// ---------------------------------------------------------------- commands
const NEARBOX = process.env.NEARBOX_BIN || join(import.meta.dirname, "..", "bin", "nearbox"); // override: tests
const PLANS = ["l4", "a100", "t4", "l4-ondemand", "a100-ondemand"];
let plan = process.env.GPUSHED_PLAN && PLANS.includes(process.env.GPUSHED_PLAN) ? process.env.GPUSHED_PLAN : "l4";
let running: { name: string; child: ChildProcess } | undefined;
let confirming = false;
let flash = "";

function runCommand(name: string, args: string[] = []): void {
  if (running) { flash = `'${running.name}' is still running`; return; }
  log(`[nearbox] ▶ nearbox ${[name, ...args].join(" ")}${name === "up" ? `  (plan ${plan})` : ""}`);
  const child = spawn("bash", [NEARBOX, name, ...args], {
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, GPUSHED_PLAN: plan },
  });
  running = { name, child };
  if (name === "up") splash = { stage: -1, started: [], detail: `plan ${plan}` };
  let buf = "";
  const onData = (d: Buffer) => {
    buf += d.toString().replace(/\r/g, "\n");
    let i;
    while ((i = buf.indexOf("\n")) >= 0) {
      const l = buf.slice(0, i).replace(/\x1b\[[0-9;?]*[a-zA-Z]/g, "");
      buf = buf.slice(i + 1);
      if (l.trim()) { log(`[${name}] ${l}`); if (name === "up") splashLine(l); }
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
  if (splash?.result && !["q", "Q", "u", "\x03"].includes(k)) { splash = undefined; render(); return; }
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
    case "l": {
      // Sign-ins prompt and open a browser: hand the real terminal over.
      if (running) { flash = `'${running.name}' is still running`; return; }
      process.stdout.write("\x1b[?25h\x1b[?1049l");
      process.stdin.setRawMode?.(false);
      const r = spawnSync("bash", [NEARBOX, "login"], { stdio: "inherit", env: { ...process.env, GPUSHED_PLAN: plan } });
      process.stdin.setRawMode?.(true);
      process.stdout.write("\x1b[?1049h\x1b[?25l");
      log(`[nearbox] ${r.status === 0 ? "✔ login done" : `✘ login failed (exit ${r.status})`}`);
      break;
    }
    case "f": runCommand("forward", ["--detach"]); break;
    case "d":
      if (running) { flash = `'${running.name}' is still running`; return; }
      confirming = true; break;
    case "p":
      if (running) { flash = "plan applies to the next up; wait for the current command"; return; }
      plan = PLANS[(PLANS.indexOf(plan) + 1) % PLANS.length]; break;
  }
  render();
}

// ---------------------------------------------------------------- render
const BLOCKS = "▁▂▃▄▅▆▇█";
const LOG_LINES = 3; // the logs panel: newest lines only
const c = (code: number, s: string) => `\x1b[${code}m${s}\x1b[0m`;
const dim = (s: string) => c(2, s), bold = (s: string) => c(1, s);

/** A sparkline `height` rows tall: rows[0] is the top row. */
function spark(s: Series, width: number, height: number, max?: number): string[] {
  const data = s.slice(-width);
  const top = max ?? Math.max(1e-9, ...data);
  const rows: string[] = [];
  for (let r = 0; r < height; r++) {
    const floor = (height - 1 - r) * 8; // eighths below this row
    rows.push(data.map((v) => {
      if (v <= 0) return " ";
      const eighths = Math.max(1, Math.round((Math.min(v, top) / top) * height * 8)) - floor;
      return eighths <= 0 ? " " : eighths >= 8 ? "█" : BLOCKS[eighths - 1];
    }).join("").padStart(width));
  }
  return rows;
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
  if (sp.code && sp.url) {
    out.push(c(43, c(30, "  Sign in to Smartloop  ")) + "  open " + bold(sp.url));
    out.push(`  and confirm the code  ${c(1, c(33, sp.code))}   (same account as gpushed)`);
  } else if (sp.result === "ok") {
    out.push(c(42, c(30, "  Ready  ")) + "  run " + bold("docent") + ": it runs on the GPU box " + dim("(in a terminal opened earlier, run hash -r first)"));
  } else if (sp.result === "fail") {
    out.push(c(41, "  up failed  ") + "  " + (sp.error ?? "see logs below").slice(0, W - 18));
    out.push(dim("  any key: back to the dashboard · u: try again"));
  }
}

function render(): void {
  const W = process.stdout.columns || 100, H = process.stdout.rows || 30;
  const gw = Math.max(10, W - 34);
  const stateColor = box.status === "running" ? 32 : box.status === "no box" ? 31 : 33;
  const out: string[] = [];
  out.push(bold(" nearbox ") + dim(new Date().toLocaleTimeString()) +
    (running ? "  " + c(33, `● running: ${running.name}`) : ""));
  out.push(` box    ${c(stateColor, box.status.padEnd(10))} ${box.plan} ${dim(box.name)}  ${box.ip}`);
  out.push(` tunnel ${tunnel.startsWith("up") ? c(32, tunnel) : c(31, tunnel)}`);
  out.push(` gpu    ${gpuLine}`);
  out.push(dim("─".repeat(W)));
  if (splash) {
    renderSplash(out, W);
  } else {
  // Graphs share the height left after the header, the log lines and the footer.
  const graphs: [string, string, string, number, number?][] = [];
  const noTraffic = !forwardPid() || !existsSync(`/proc/${forwardPid()}/io`);
  graphs.push(["traffic in", "rx", noTraffic ? "n/a" : fmtKB(last("rx")), 36]);
  graphs.push(["traffic out", "tx", noTraffic ? "n/a" : fmtKB(last("tx")), 35]);
  graphs.push(["latency", "lat", last("lat") ? `${last("lat").toFixed(0)} ms` : "-", 33]);
  graphs.push(["gpu util", "gpu", `${last("gpu").toFixed(0)} %`, 32, 100]);
  graphs.push(["vram", "mem", `${last("mem").toFixed(1)} GB`, 34, memTotal ? memTotal / 1024 : undefined]);
  graphs.push(["temp", "temp", `${last("temp").toFixed(0)} °C`, 31, 100]);
  graphs.push(["power", "power", `${last("power").toFixed(0)} W`, 91]);
  const avail = H - out.length - 1 - LOG_LINES - 1; // minus log separator and footer
  const gh = Math.max(1, Math.floor(avail / graphs.length));
  for (const [label, k, val, color, max] of graphs) {
    spark(series[k], gw, gh, max).forEach((line, r) => {
      const first = r === 0;
      out.push(` ${(first ? c(color, bold(label.padEnd(12))) : " ".repeat(12))} ${c(color, line)} ${first ? c(color, val.padStart(16)) : ""}`);
    });
  }
  }
  const footer = confirming
    ? c(41, " Delete the GPU box + disk and the Luxor sandbox? y/N ")
    : ` ${bold("u")} up  ${bold("s")} stop  ${bold("d")} down  ${bold("l")} login  ${bold("f")} tunnel  ${bold("p")} plan: ${c(36, plan)}  ${bold("q")} quit` +
      (flash ? "   " + c(33, flash) : dim("   ·  run docent in another terminal"));
  const tail = logs.slice(-LOG_LINES);
  // Logs sit just above the footer; anything between is blank.
  while (out.length < H - 2 - LOG_LINES) out.push("");
  out.length = Math.max(0, H - 2 - LOG_LINES);
  out.push(dim("── logs " + "─".repeat(Math.max(0, W - 8))));
  for (let i = 0; i < LOG_LINES; i++) out.push(tail[i] ? " " + tintLog(tail[i].slice(0, W - 2)) : "");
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
setInterval(sampleBox, 15_000);
setInterval(() => { sampleTraffic(); void sampleLatency(); tailForwardLog(); render(); }, 1_000);
stream("gpu", "nvidia-smi --query-gpu=utilization.gpu,memory.used,memory.total,temperature.gpu,power.draw --format=csv,noheader,nounits -l 2", onGpu);
stream("agent", "tail -n 20 -F ~/.smartloop/server.log 2>/dev/null", (l) => log(`[agent] ${l}`));
process.stdout.on("resize", render);
// `nearbox up` in a terminal lands here with --run up: start it with the splash.
const runArg = process.argv.indexOf("--run");
if (runArg > 0 && process.argv[runArg + 1]) runCommand(process.argv[runArg + 1]);
// The splash spinner wants faster frames than the 1 s data tick.
setInterval(() => { if (splash && !splash.result) render(); }, 120);
render();
