/**
 * The models the sandbox's agent serves, for the dashboard's Models view:
 * the agent's catalog (GET /v1/models) joined with its workspace state
 * (GET /v1/models/workspace: downloaded, active), both read through the
 * local proxy, which adds the agent's token.
 *
 * Pure helpers (rows, describe text, log matching, `:` commands) live here
 * so they can be tested without the screen.
 */

/** One model, as the agent's two lists describe it together. */
export interface Model {
  name: string;
  model_id: string;
  display_name?: string | null;
  description?: string | null;
  size?: string | null;
  type?: string; // "local" | "remote"
  access_level?: string | null; // free | free_login | pro | internal
  is_accessible?: boolean;
  enabled?: boolean;
  capabilities?: string[];
  thinking?: boolean | null;
  recommended?: boolean;
  url?: string | null;
  context_length?: number | null;
  n_ctx?: number | null;
  param_size_b?: number | null;
  param_size_estimated?: boolean;
  active_param_size_b?: number | null;
  attention?: string | null;
  cloud?: boolean;
  cloud_variant?: boolean;
  local?: boolean;
  sha256?: string | null;
  // from the workspace list
  downloaded?: boolean;
  is_active?: boolean;
}

interface WorkspaceModel { model_name: string; downloaded?: boolean; is_active?: boolean; enabled?: boolean }

/** The catalog with each model's workspace state; workspace-only models too. */
export function joinModels(catalog: Model[], workspace: WorkspaceModel[]): Model[] {
  const ws = new Map(workspace.map((w) => [w.model_name, w]));
  const out = catalog.map((m) => {
    const w = ws.get(m.name);
    ws.delete(m.name);
    return w ? { ...m, downloaded: w.downloaded, is_active: w.is_active, enabled: w.enabled ?? m.enabled } : m;
  });
  // Registered here but no longer in the catalog: still worth seeing.
  for (const w of ws.values()) out.push({ ...(w as unknown as Model), name: w.model_name, model_id: (w as { model_id?: string }).model_id ?? "" });
  return out;
}

/** Both lists from the agent at `base` (the local proxy). */
export async function fetchModels(base: string, signal?: AbortSignal): Promise<Model[]> {
  const get = async <T>(path: string): Promise<T> => {
    const r = await fetch(`${base}${path}`, { headers: { accept: "application/json" }, signal });
    if (!r.ok) {
      const text = (await r.text().catch(() => "")).slice(0, 200);
      let detail = text;
      try { detail = (JSON.parse(text) as { detail?: string }).detail ?? text; } catch { /* plain text */ }
      throw new Error(`${path}: ${r.status}${detail ? ` ${detail}` : ""}`);
    }
    return (await r.json()) as T;
  };
  const [catalog, workspace] = await Promise.all([
    get<Model[]>("/v1/models"),
    get<WorkspaceModel[]>("/v1/models/workspace").catch(() => [] as WorkspaceModel[]),
  ]);
  return joinModels(Array.isArray(catalog) ? catalog : [], Array.isArray(workspace) ? workspace : []);
}

/** A model's state in one word, and how to color its row. */
export function modelState(m: Model): { text: string; tone: "ok" | "info" | "dim" | "bad" } {
  if (m.is_active) return { text: "active", tone: "ok" };
  if (m.is_accessible === false) return { text: "locked", tone: "bad" };
  if (m.enabled === false) return { text: "disabled", tone: "dim" };
  if (m.downloaded) return { text: "downloaded", tone: "info" };
  if (m.type === "remote") return { text: "cloud", tone: "info" };
  return { text: "available", tone: "dim" };
}

const ACCESS: Record<string, string> = { free: "free", free_login: "free (login)", pro: "pro", internal: "internal" };

export function params(m: Model): string {
  if (m.param_size_b == null) return "-";
  const b = (v: number) => (v >= 10 ? v.toFixed(0) : v.toFixed(1).replace(/\.0$/, ""));
  return `${m.param_size_estimated ? "~" : ""}${b(m.param_size_b)}B${m.active_param_size_b != null ? `/${b(m.active_param_size_b)}A` : ""}`;
}

export function ctx(n?: number | null): string {
  if (!n) return "-";
  return n >= 1024 ? `${Math.round(n / 1024)}K` : String(n);
}

export const MODEL_COLUMNS = ["NAME", "TYPE", "PARAMS", "CTX", "ACCESS", "STATE", "CAPABILITIES"];

/** A model's cells under MODEL_COLUMNS. */
export function modelRow(m: Model): string[] {
  const type = m.type === "remote" ? "cloud" : m.cloud ? "local+cloud" : "local";
  return [
    `${m.name}${m.recommended ? " ★" : ""}`,
    type,
    params(m),
    ctx(m.n_ctx ?? m.context_length),
    ACCESS[m.access_level ?? ""] ?? m.access_level ?? "-",
    modelState(m).text,
    (m.capabilities ?? []).join(",") || "-",
  ];
}

/** Rows whose any cell contains the filter (case ignored); `!x` inverts. */
export function filterRows<T>(items: T[], cells: (t: T) => string[], filter: string): T[] {
  const f = filter.trim().toLowerCase();
  if (!f) return items;
  const not = f.startsWith("!");
  const q = not ? f.slice(1) : f;
  return items.filter((t) => cells(t).some((c) => c.toLowerCase().includes(q)) !== not);
}

/**
 * Column widths for `rows` under `header` in `width` characters: each as wide
 * as its widest cell; the last column takes what's left (or is cut).
 */
export function columnWidths(header: string[], rows: string[][], width: number, gap = 2): number[] {
  const w = header.map((h, i) => Math.max(h.length, ...rows.map((r) => (r[i] ?? "").length)));
  const fixed = w.slice(0, -1).reduce((a, b) => a + b + gap, 0);
  w[w.length - 1] = Math.max(0, width - fixed);
  // Too narrow: shrink the first (name) column, never below 12.
  if (fixed > width && w.length > 1) w[0] = Math.max(12, w[0] - (fixed - width));
  return w;
}

/** A row's cells laid out under `widths`. */
export function layoutRow(cells: string[], widths: number[], gap = 2): string {
  return cells
    .map((c, i) => {
      const w = widths[i] ?? 0;
      const t = c.length > w ? (w > 1 ? c.slice(0, w - 1) + "…" : c.slice(0, w)) : c;
      return i === cells.length - 1 ? t : t.padEnd(w);
    })
    .join(" ".repeat(gap));
}

/** Describe a model, kubectl-style: [key, value] pairs; "" key is a section break. */
export function describeModel(m: Model): [string, string][] {
  const yes = (v?: boolean | null) => (v == null ? "-" : v ? "yes" : "no");
  const st = modelState(m);
  const pairs: [string, string][] = [
    ["Name", m.name],
    ["Display Name", m.display_name || "-"],
    ["Model ID", m.model_id || "-"],
    ["State", st.text],
    ["", ""],
    ["Type", m.type === "remote" ? "remote (runs in the cloud)" : "local (runs on the GPU box)"],
    ["Cloud Variant", m.cloud_variant ? (m.cloud ? "yes" : "yes (not on your plan)") : "no"],
    ["Local Copy", yes(m.local)],
    ["Downloaded", yes(m.downloaded)],
    ["Active", yes(m.is_active)],
    ["Enabled", yes(m.enabled)],
    ["Recommended", yes(m.recommended)],
    ["", ""],
    ["Access", ACCESS[m.access_level ?? ""] ?? m.access_level ?? "-"],
    ["Accessible", yes(m.is_accessible)],
    ["", ""],
    ["Parameters", m.param_size_b == null ? "-" : `${m.param_size_estimated ? "~" : ""}${m.param_size_b}B`],
    ["Active Params", m.active_param_size_b == null ? "- (dense)" : `${m.active_param_size_b}B (mixture of experts)`],
    ["Attention", m.attention ?? "-"],
    ["Context Length", m.context_length ? `${m.context_length.toLocaleString("en-US")} tokens` : "-"],
    ["Context Here", m.n_ctx ? `${m.n_ctx.toLocaleString("en-US")} tokens` : "-"],
    ["Size", m.size || "-"],
    ["Capabilities", (m.capabilities ?? []).join(", ") || "-"],
    ["Thinking", m.thinking == null ? "-" : m.thinking ? "on" : "off"],
    ["URL", m.url || "-"],
    ["SHA256", m.sha256 || "-"],
  ];
  if (m.description) pairs.push(["", ""], ["Description", m.description]);
  return pairs;
}

/**
 * Whether a log line is about the model: naming it, or from the model host
 * while it's the active model (the one the host serves).
 */
export function logMatchesModel(line: string, m: Pick<Model, "name" | "model_id" | "is_active">): boolean {
  if (m.is_active && /^\[model\]/.test(line)) return true;
  const l = line.toLowerCase();
  return [m.name, m.model_id].some((k) => !!k && k.length > 2 && l.includes(k.toLowerCase()));
}

/** A `:` command, as typed. */
export type Command =
  | { kind: "view"; view: "models" | "plans" | "logs" | "help" }
  | { kind: "run"; name: "up" | "stop" | "down" | "connect"; args: string[] }
  | { kind: "login" }
  | { kind: "signin" }
  | { kind: "quit"; force: boolean }
  | { kind: "unknown"; text: string };

const VIEWS: Record<string, "models" | "plans" | "logs" | "help"> = {
  models: "models", model: "models", mo: "models", m: "models",
  plans: "plans", plan: "plans", pl: "plans", gpu: "plans",
  logs: "logs", log: "logs", lo: "logs",
  help: "help", "?": "help", h: "help",
};
/** Every command name, for completion. */
export const COMMANDS = ["models", "plans", "logs", "help", "up", "stop", "down", "connect", "login", "signin", "quit"];

export function parseCommand(text: string): Command | undefined {
  const [word = "", ...args] = text.trim().replace(/^:/, "").split(/\s+/).filter(Boolean);
  const w = word.toLowerCase();
  if (!w) return undefined;
  if (VIEWS[w]) return { kind: "view", view: VIEWS[w] };
  if (w === "up" || w === "stop" || w === "down") return { kind: "run", name: w, args };
  if (w === "connect" || w === "reconnect") return { kind: "run", name: "connect", args: [] };
  if (w === "login") return { kind: "login" };
  if (w === "signin" || w === "sign-in") return { kind: "signin" };
  if (w === "q" || w === "quit" || w === "exit") return { kind: "quit", force: false };
  if (w === "q!" || w === "quit!") return { kind: "quit", force: true };
  return { kind: "unknown", text: word };
}

/** The first command that starts with what's typed, for a dim completion hint. */
export function completion(text: string): string {
  const t = text.trim().toLowerCase();
  if (!t || /\s/.test(text)) return "";
  const hit = COMMANDS.find((c) => c.startsWith(t));
  return hit && hit !== t ? hit.slice(t.length) : "";
}
