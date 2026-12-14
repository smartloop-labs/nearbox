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
