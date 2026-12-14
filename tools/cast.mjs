#!/usr/bin/env node
/**
 * Turn a `script` recording of the tapetum dashboard into the site's demo:
 * replays the output through a small terminal emulator, samples the screen
 * and writes compact frames (unique rows + per-frame row indices) as JSON.
 *
 *   script -q -f -E always --log-out up.out --log-timing up.tm \
 *     -c "stty cols 108 rows 30; bin/tapetum up"
 *   node tools/cast.mjs up.out up.tm site/demo/up.json [cols rows] [cut-from:cut-to ...]
 *
 * A cut (in real seconds) drops a stretch from the playback; the screen still
 * replays it, so what follows looks right.
 *
 * Emails are replaced with you@example.com and IPv4 addresses masked before
 * anything is rendered. Long waits are squeezed so the whole run plays in
 * about a minute and a half.
 */
import { readFileSync, writeFileSync } from "node:fs";

const [out, tm, dest, c = "108", r = "30", ...cutArgs] = process.argv.slice(2);
const cuts = cutArgs.map((a) => a.split(":").map(Number));
const inCut = (t) => cuts.some(([a, b]) => t > a && t < b);
const COLS = Number(c), ROWS = Number(r);

// ------------------------------------------------------------ input
let bytes = readFileSync(out);
// script(1) writes a "Script started on …" header line and a "Script done" footer.
const SKIP = (() => { const nl = bytes.indexOf(10); return bytes.subarray(0, 15).toString() === "Script started " ? nl + 1 : 0; })();
const chunks = []; // [seconds since start, string]
{
  let t = 0, off = 0, skip = SKIP;
  for (const line of readFileSync(tm, "utf8").split("\n")) {
    const [d, n] = line.trim().split(/\s+/).map(Number);
    if (!n) continue;
    t += d;
    let a = off, b = off + n;
    off += n;
    if (skip > 0) { const k = Math.min(skip, b - a); a += k; skip -= k; if (a >= b) continue; }
    chunks.push([t, bytes.subarray(a, b)]);
  }
}
const decoder = new TextDecoder("utf-8");
const redact = (s) => s
  .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, "you@example.com")
  .replace(/\/home\/slp\b/g, "/home/you")
  .replace(/ · Partner/g, "")
  .replace(/⭐ GPU time: unlimited \(Partner\)\.[^\r\n\x1b]*/g, "")
  .replace(/\b([0-9a-f]{8})-[0-9a-f]{4}-[0-9a-f]{4}(?:-[0-9a-f]{1,4}(?:-[0-9a-f]{1,12})?)?/g, "$1-…")
  // IPs keep their length (the dashboard lays out columns after them).
  .replace(/\b(?!127\.)(\d{1,3})\.(\d{1,3}\.\d{1,3}\.\d{1,3})\b/g, (_, a, rest) => `${a}.${rest.replace(/\d/g, "x")}`);

// ------------------------------------------------------------ emulator
const PAL16 = ["#1b1f29", "#ff6b6b", "#76b900", "#ffc547", "#8fb8ff", "#c792ea", "#7fdbca", "#c8cbd4",
  "#555b6a", "#ff8a8a", "#9be22d", "#ffd77a", "#b3cfff", "#dab2f5", "#a5efe0", "#eceae4"];
function xterm256(n) {
  if (n < 16) return PAL16[n];
  if (n >= 232) { const v = 8 + (n - 232) * 10; return `rgb(${v},${v},${v})`; }
  n -= 16; const k = [0, 95, 135, 175, 215, 255];
  return `rgb(${k[Math.floor(n / 36)]},${k[Math.floor(n / 6) % 6]},${k[n % 6]})`;
}
const blank = () => ({ ch: " ", st: "" });
let grid = Array.from({ length: ROWS }, () => Array.from({ length: COLS }, blank));
let cx = 0, cy = 0;
let sgr = { fg: null, bg: null, b: false, d: false, i: false, u: false, inv: false };
const styleOf = () => {
  let fg = sgr.fg, bg = sgr.bg;
  if (sgr.inv) [fg, bg] = [bg ?? "#07080b", fg ?? "#eceae4"];
  const s = [];
  if (fg) s.push(`color:${fg}`);
  if (bg) s.push(`background:${bg}`);
  if (sgr.b) s.push("font-weight:700");
  if (sgr.d) s.push("opacity:.55");
  if (sgr.i) s.push("font-style:italic");
  if (sgr.u) s.push("text-decoration:underline");
  return s.join(";");
};
const wide = (cp) => cp >= 0x1f000 || (cp >= 0x2600 && cp <= 0x27bf && [0x2705, 0x2b50, 0x26a1, 0x274c].includes(cp)) || cp === 0x2b50;
// The dashboard's braille graphs (two samples per cell, four dots high) are
// drawn as block bars: they read better and every mono font has them.
const BARS = [" ", "▁", "▃", "▆", "█"];
function brailleToBar(cp) {
  const v = cp - 0x2800, h = (bits) => bits.reduce((n, b) => n + ((v >> b) & 1), 0);
  return BARS[Math.max(h([6, 2, 1, 0]), h([7, 5, 4, 3]))];
}
function put(ch) {
  { const c0 = ch.codePointAt(0); if (c0 >= 0x2800 && c0 <= 0x28ff) ch = brailleToBar(c0); }
  const cp = ch.codePointAt(0), w = wide(cp) ? 2 : 1;
  if (cx + w > COLS) { cx = 0; lf(); }
  grid[cy][cx] = { ch, st: styleOf() };
  if (w === 2 && cx + 1 < COLS) grid[cy][cx + 1] = { ch: "", st: "" };
  cx += w;
}
function lf() { if (cy < ROWS - 1) cy++; else { grid.shift(); grid.push(Array.from({ length: COLS }, blank)); } }
function applySgr(ps) {
  const p = ps.length ? ps : [0];
  for (let i = 0; i < p.length; i++) {
    const n = p[i];
    if (n === 0) sgr = { fg: null, bg: null, b: false, d: false, i: false, u: false, inv: false };
    else if (n === 1) sgr.b = true; else if (n === 2) sgr.d = true; else if (n === 3) sgr.i = true;
    else if (n === 4) sgr.u = true; else if (n === 7) sgr.inv = true;
    else if (n === 22) sgr.b = sgr.d = false; else if (n === 23) sgr.i = false; else if (n === 24) sgr.u = false; else if (n === 27) sgr.inv = false;
    else if (n >= 30 && n <= 37) sgr.fg = PAL16[n - 30]; else if (n >= 90 && n <= 97) sgr.fg = PAL16[n - 82];
    else if (n >= 40 && n <= 47) sgr.bg = PAL16[n - 40]; else if (n >= 100 && n <= 107) sgr.bg = PAL16[n - 92];
    else if (n === 39) sgr.fg = null; else if (n === 49) sgr.bg = null;
    else if (n === 38 || n === 48) {
      let col = null;
      if (p[i + 1] === 5) { col = xterm256(p[i + 2]); i += 2; }
      else if (p[i + 1] === 2) { col = `rgb(${p[i + 2]},${p[i + 3]},${p[i + 4]})`; i += 4; }
      if (n === 38) sgr.fg = col; else sgr.bg = col;
    }
  }
}
let pending = "";
function feed(text) {
  const s = pending + text; pending = "";
  for (let i = 0; i < s.length; ) {
    const ch = s[i];
    if (ch === "\x1b") {
      const m = /^\x1b(\[[0-9;?]*[ -\/]*[@-~]|[()][A-Z0-9]|[^\[(])/.exec(s.slice(i, i + 64));
      if (!m) { pending = s.slice(i); return; }
      const seq = m[1];
      if (seq[0] === "[") {
        const fin = seq.at(-1), priv = seq[1] === "?";
        const ps = seq.slice(priv ? 2 : 1, -1).split(";").filter((x) => x !== "").map(Number);
        if (!priv) switch (fin) {
          case "m": applySgr(ps); break;
          case "H": case "f": cy = Math.min(ROWS - 1, (ps[0] || 1) - 1); cx = Math.min(COLS - 1, (ps[1] || 1) - 1); break;
          case "G": cx = Math.min(COLS - 1, (ps[0] || 1) - 1); break;
          case "d": cy = Math.min(ROWS - 1, (ps[0] || 1) - 1); break;
          case "A": cy = Math.max(0, cy - (ps[0] || 1)); break;
          case "B": cy = Math.min(ROWS - 1, cy + (ps[0] || 1)); break;
          case "C": cx = Math.min(COLS - 1, cx + (ps[0] || 1)); break;
          case "D": cx = Math.max(0, cx - (ps[0] || 1)); break;
          case "K": {
            const mode = ps[0] || 0, row = grid[cy];
            const [a, b] = mode === 0 ? [cx, COLS] : mode === 1 ? [0, cx + 1] : [0, COLS];
            for (let x = a; x < b; x++) row[x] = blank();
            break;
          }
          case "J": {
            const mode = ps[0] || 0;
            if (mode === 2 || mode === 3) grid = grid.map(() => Array.from({ length: COLS }, blank));
            else if (mode === 0) { for (let x = cx; x < COLS; x++) grid[cy][x] = blank(); for (let y = cy + 1; y < ROWS; y++) grid[y] = Array.from({ length: COLS }, blank); }
            break;
          }
        }
        else if (fin === "h" && ps[0] === 1049) { grid = grid.map(() => Array.from({ length: COLS }, blank)); cx = cy = 0; }
      }
      i += m[0].length;
      continue;
    }
    if (ch === "\r") cx = 0;
    else if (ch === "\n") lf();
    else if (ch === "\b") cx = Math.max(0, cx - 1);
    else if (ch === "\t") cx = Math.min(COLS - 1, (cx + 8) & ~7);
    else if (ch >= " ") { const cp = s.codePointAt(i); const g = String.fromCodePoint(cp); put(g); i += g.length; continue; }
    i++;
  }
}
const esc = (t) => t.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
function rowHtml(row) {
  let html = "", run = "", st = null;
  const flush = () => { if (run) html += st ? `<span style="${st}">${esc(run)}</span>` : esc(run); run = ""; };
  for (const cell of row) {
    if (cell.ch === "") continue;
    if (cell.st !== st) { flush(); st = cell.st; }
    // Symbols outside ASCII get a fixed cell, so a fallback font (braille
    // graphs, emoji) can't push the columns after them out of line.
    if (cell.ch.codePointAt(0) > 0x7e && !/[─│]/.test(cell.ch)) { flush(); html += `<u class="${wide(cell.ch.codePointAt(0)) ? "w2" : "w1"}"${st ? ` style="${st}"` : ""}>${esc(cell.ch)}</u>`; continue; }
    run += cell.ch;
  }
  flush();
  return html.replace(/(?:<span style="[^"]*">\s+<\/span>|\s)+$/, "");
}

// Redact the whole stream at once, so nothing escapes by straddling two
// chunks, then split it back at the same boundaries (in characters).
const texts = (() => {
  const raw = chunks.map(([, b]) => decoder.decode(b, { stream: true }));
  const SEP = "\uE000"; // never in the output
  const joined = redact(raw.join(SEP));
  const parts = joined.split(SEP);
  if (parts.length !== raw.length) throw new Error("redaction changed the chunk count");
  return parts;
})();
// ------------------------------------------------------------ timeline
// Squeeze idle time: any pause beyond 0.6 s plays as 0.6 s, then the whole
// run is scaled to about TARGET seconds (never slower than real time).
const TARGET = 90, STEP = 0.125;
let last = 0, squeezed = 0;
const times = chunks.map(([t]) => { const d = inCut(t) ? 0 : Math.min(t - last, 0.6); last = t; return (squeezed += d); });
const scale = Math.min(1, TARGET / squeezed);
const rows = [], rowIndex = new Map(), frames = [];
let prevKey = "", nextSample = 0;
for (let k = 0; k < chunks.length; k++) {
  feed(texts[k]);
  const t = times[k] * scale;
  if (inCut(chunks[k][0])) continue;
  if (t < nextSample && k !== chunks.length - 1) continue;
  nextSample = t + STEP;
  const idx = grid.map((row) => {
    const h = rowHtml(row);
    if (!rowIndex.has(h)) { rowIndex.set(h, rows.length); rows.push(h); }
    return rowIndex.get(h);
  });
  const key = idx.join(",");
  if (key === prevKey) continue;
  prevKey = key;
  frames.push([Math.round(t * 1000), idx]);
}
writeFileSync(dest, JSON.stringify({ cols: COLS, rows: ROWS, lines: rows, frames }));
console.log(`${frames.length} frames, ${rows.length} unique rows, ${(frames.at(-1)[0] / 1000).toFixed(1)} s (scale ${scale.toFixed(2)}, real ${chunks.at(-1)[0].toFixed(0)} s)`);
