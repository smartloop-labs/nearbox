// Logs arrive as each poll's last N lines of every source: only what's new
// since the last poll is shown.

/** The lines of `next` that follow what `prev` already showed. */
export function newLines(prev: string[], next: string[]): string[] {
  if (!prev.length) return next;
  // The newest line already shown, found in the new tail: what follows it is new.
  for (let k = Math.min(prev.length, next.length); k > 0; k--) {
    const tail = prev.slice(-k);
    for (let i = next.length - k; i >= 0; i--) {
      if (next.slice(i, i + k).every((l, j) => l === tail[j])) return next.slice(i + k);
    }
  }
  return next; // nothing in common: the log moved on (or was rotated)
}

/**
 * A JSON log line (Caddy's, say) as "level message key=value …"; any other
 * line as it is. Timestamps and Caddy's request dumps are dropped.
 */
export function readable(line: string): string {
  if (!line.startsWith("{")) return line;
  let j: Record<string, unknown>;
  try {
    j = JSON.parse(line);
  } catch {
    return line;
  }
  if (typeof j.msg !== "string") return line;
  const skip = new Set(["level", "ts", "time", "msg", "logger", "request", "resp_headers", "user_id"]);
  const extra = Object.entries(j)
    .filter(([k]) => !skip.has(k))
    .map(([k, v]) => `${k}=${typeof v === "string" ? v : JSON.stringify(v)}`);
  const level = typeof j.level === "string" && j.level !== "info" ? `${j.level.toUpperCase()} ` : "";
  return `${level}${j.msg}${extra.length ? `  ${extra.join(" ")}` : ""}`;
}

/**
 * A line as the screen can show it in a box: escape sequences and control
 * characters out, a carriage return keeping what was written last (a
 * progress bar's final state), tabs as spaces to the next 8th column.
 * Left in, any of them moves the cursor and pushes the box's right border off.
 */
export function clean(line: string): string {
  let l = line.replace(/\x1b\][^\x07\x1b]*(\x07|\x1b\\)?/g, "") // OSC (titles, links)
    .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "") // CSI (colors, cursor moves)
    .replace(/\x1b[@-Z\\-_]|\x1b[()][0-9A-Za-z]/g, ""); // other escapes, charsets
  l = l.replace(/\r+$/, "");
  if (l.includes("\r")) {
    // The source tag (`[setup] `) stays in front of what was written last.
    const tag = /^\[\w+\] /.exec(l)?.[0] ?? "";
    l = tag + l.slice(l.lastIndexOf("\r") + 1);
  }
  let out = "", col = 0;
  for (const ch of l) {
    if (ch === "\t") { const n = 8 - (col % 8); out += " ".repeat(n); col += n; continue; }
    if (/[\x00-\x1f\x7f]/.test(ch)) continue;
    out += ch;
    col += cellWidth(ch.codePointAt(0)!);
  }
  return out;
}

/**
 * Terminal cells a character takes: 2 for wide (CJK, emoji), 0 for combining
 * marks. Symbols terminals disagree on (★ … ↓ ● ✔ ▶: East Asian "ambiguous"
 * or emoji-capable) count as 2, so a row never overflows its line and wraps;
 * where they draw as 1, a row is a cell short, which the box's pinned right
 * border covers.
 */
export function cellWidth(cp: number): number {
  if (cp === 0x2026 || (cp >= 0x2190 && cp <= 0x21ff) || (cp >= 0x25a0 && cp <= 0x25ff) || (cp >= 0x2600 && cp <= 0x27bf) || (cp >= 0x2b00 && cp <= 0x2bff)) return 2;
  if ((cp >= 0x300 && cp <= 0x36f) || (cp >= 0x200b && cp <= 0x200f) || (cp >= 0xfe00 && cp <= 0xfe0f)) return 0;
  if (
    (cp >= 0x1100 && cp <= 0x115f) || (cp >= 0x2e80 && cp <= 0xa4cf) || (cp >= 0xac00 && cp <= 0xd7a3) ||
    (cp >= 0xf900 && cp <= 0xfaff) || (cp >= 0xfe30 && cp <= 0xfe4f) || (cp >= 0xff00 && cp <= 0xff60) ||
    (cp >= 0xffe0 && cp <= 0xffe6) || (cp >= 0x1f300 && cp <= 0x1faff) || (cp >= 0x20000 && cp <= 0x3fffd)
  ) return 2;
  return 1;
}

/** Terminal cells of a string, its color codes not counted. */
export function width(s: string): number {
  let n = 0;
  for (const ch of s.replace(/\x1b\[[0-9;?]*[a-zA-Z]/g, "")) n += cellWidth(ch.codePointAt(0)!);
  return n;
}
