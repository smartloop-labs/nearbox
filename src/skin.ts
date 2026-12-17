/**
 * Skins: the dashboard's colors from a manifest, as k9s has its skins.
 *
 * A skin is a YAML (or JSON) file laid out like k9s's (see skins/default.yaml,
 * which lists every key). Colors are names (dodgerblue, orange: the W3C
 * names), hex (#ff8800 or #f80), or `default` for the terminal's own color.
 * Keys a skin leaves out keep the default skin's colors.
 *
 * Where a skin is found, by name: ~/.config/tapetum/skins/<name>.yaml (.yml,
 * .json), then the skins tapetum ships. TAPETUM_SKIN names one (or gives a
 * path); else the one `:skin` saved; else ~/.config/tapetum/skin.yaml; else
 * the default.
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";

export type RGB = [number, number, number];
/** A role's color; undefined: the terminal's default. */
export type Color = RGB | undefined;

/** Every role a skin colors, with its place in the manifest. */
export const ROLES = {
  logo: "t6m.logoColor",
  logoMid: "t6m.logoMidColor",
  logoEnd: "t6m.logoEndColor",
  logoShadow: "t6m.logoShadowColor",
  label: "t6m.info.labelColor",
  value: "t6m.info.valueColor",
  menuKey: "t6m.menu.keyColor",
  menuNumKey: "t6m.menu.numKeyColor",
  menuDesc: "t6m.menu.descColor",
  border: "t6m.frame.borderColor",
  title: "t6m.frame.title.fgColor",
  scope: "t6m.frame.title.scopeColor",
  counter: "t6m.frame.title.counterColor",
  filter: "t6m.frame.title.filterColor",
  crumbFg: "t6m.frame.crumbs.fgColor",
  crumbBg: "t6m.frame.crumbs.bgColor",
  crumbActiveBg: "t6m.frame.crumbs.activeColor",
  flash: "t6m.frame.status.flashColor",
  promptCommand: "t6m.frame.prompt.commandColor",
  promptFilter: "t6m.frame.prompt.filterColor",
  dialogBorder: "t6m.dialog.borderColor",
  dangerFg: "t6m.dialog.buttonFgColor",
  dangerBg: "t6m.dialog.buttonDangerBgColor",
  cancelBg: "t6m.dialog.buttonBgColor",
  ok: "t6m.status.okColor",
  warn: "t6m.status.warnColor",
  bad: "t6m.status.errorColor",
  off: "t6m.status.offColor",
  accent: "t6m.status.accentColor",
  header: "t6m.views.table.headerColor",
  rowOk: "t6m.views.table.activeColor",
  rowInfo: "t6m.views.table.fgColor",
  rowDim: "t6m.views.table.dimColor",
  rowBad: "t6m.views.table.errorColor",
  cursorFg: "t6m.views.table.cursorFgColor",
  cursorBg: "t6m.views.table.cursorBgColor",
  describeKey: "t6m.views.describe.keyColor",
  describeValue: "t6m.views.describe.valueColor",
  logAgent: "t6m.views.logs.agentColor",
  logModel: "t6m.views.logs.modelColor",
  logTunnel: "t6m.views.logs.tunnelColor",
  logGate: "t6m.views.logs.gateColor",
  logSetup: "t6m.views.logs.setupColor",
  logTapetum: "t6m.views.logs.tapetumColor",
  logSandbox: "t6m.views.logs.sandboxColor",
  logBox: "t6m.views.logs.boxColor",
  logModels: "t6m.views.logs.modelsColor",
  logCommand: "t6m.views.logs.commandColor",
  logError: "t6m.views.logs.errorColor",
} as const;
export type Role = keyof typeof ROLES;
export type Skin = Record<Role, Color> & { name: string };

/**
 * The default skin, in pastel: NVIDIA's green, smartloop's lavender, pink
 * and pale blue (skins/default.yaml). k9s's own colors: skins/k9s.yaml.
 */
const DEFAULTS: Record<Role, string> = {
  logo: "#b5e07a", logoMid: "#cabdff", logoEnd: "#f9a8d4", logoShadow: "#8f86b8",
  label: "#cabdff", value: "#f5f3ff", menuKey: "#b5e07a", menuNumKey: "#f9a8d4",
  menuDesc: "#9ca3af", border: "#8f86b8", title: "#b5e07a", scope: "#f9a8d4",
  counter: "#d3f4ff", filter: "#a7f3d0", crumbFg: "#1f1d2b", crumbBg: "#cabdff",
  crumbActiveBg: "#b5e07a", flash: "#f9a8d4", promptCommand: "#cabdff", promptFilter: "#a7f3d0",
  dialogBorder: "#f9a8d4", dangerFg: "#1f1d2b", dangerBg: "#fda4af", cancelBg: "#9ca3af",
  ok: "#b5e07a", warn: "#fde68a", bad: "#fda4af", off: "#6b7280",
  accent: "#d3f4ff", header: "#f5f3ff", rowOk: "#b5e07a", rowInfo: "#d3f4ff",
  rowDim: "#8b8fa3", rowBad: "#fda4af", cursorFg: "#1f1d2b", cursorBg: "#cabdff",
  describeKey: "#cabdff", describeValue: "#f5f3ff", logAgent: "#b5e07a", logModel: "#c4b5fd",
  logTunnel: "#d3f4ff", logGate: "#a1a1aa", logSetup: "#a1a1aa", logTapetum: "#f9a8d4",
  logSandbox: "#d3f4ff", logBox: "#c4b5fd", logModels: "#f9a8d4", logCommand: "#fde68a",
  logError: "#fda4af",
}

/** W3C color names (as k9s takes them). */
const NAMES: Record<string, string> = {
  black: "000000", white: "ffffff", red: "ff0000", green: "008000", blue: "0000ff", yellow: "ffff00",
  aqua: "00ffff", cyan: "00ffff", fuchsia: "ff00ff", magenta: "ff00ff", gray: "808080", grey: "808080",
  silver: "c0c0c0", maroon: "800000", olive: "808000", lime: "00ff00", navy: "000080", purple: "800080", teal: "008080",
  orange: "ffa500", darkorange: "ff8c00", orangered: "ff4500", tomato: "ff6347", coral: "ff7f50", salmon: "fa8072",
  gold: "ffd700", khaki: "f0e68c", papayawhip: "ffefd5", moccasin: "ffe4b5", wheat: "f5deb3", beige: "f5f5dc",
  ivory: "fffff0", linen: "faf0e6", snow: "fffafa", whitesmoke: "f5f5f5", gainsboro: "dcdcdc", lightgray: "d3d3d3",
  darkgray: "a9a9a9", dimgray: "696969", slategray: "708090", lightslategray: "778899", darkslategray: "2f4f4f",
  dodgerblue: "1e90ff", deepskyblue: "00bfff", skyblue: "87ceeb", lightskyblue: "87cefa", steelblue: "4682b4",
  lightsteelblue: "b0c4de", royalblue: "4169e1", cornflowerblue: "6495ed", cadetblue: "5f9ea0", powderblue: "b0e0e6",
  lightblue: "add8e6", midnightblue: "191970", darkblue: "00008b", mediumblue: "0000cd", slateblue: "6a5acd",
  turquoise: "40e0d0", darkturquoise: "00ced1", mediumturquoise: "48d1cc", aquamarine: "7fffd4", lightcyan: "e0ffff",
  seagreen: "2e8b57", mediumseagreen: "3cb371", lightseagreen: "20b2aa", darkseagreen: "8fbc8f", springgreen: "00ff7f",
  limegreen: "32cd32", lawngreen: "7cfc00", chartreuse: "7fff00", greenyellow: "adff2f", yellowgreen: "9acd32",
  palegreen: "98fb98", lightgreen: "90ee90", forestgreen: "228b22", darkgreen: "006400", olivedrab: "6b8e23",
  violet: "ee82ee", orchid: "da70d6", plum: "dda0dd", mediumpurple: "9370db", blueviolet: "8a2be2", darkviolet: "9400d3",
  mediumorchid: "ba55d3", indigo: "4b0082", hotpink: "ff69b4", deeppink: "ff1493", pink: "ffc0cb", lightpink: "ffb6c1",
  crimson: "dc143c", firebrick: "b22222", indianred: "cd5c5c", lightcoral: "f08080", darkred: "8b0000",
  chocolate: "d2691e", sienna: "a0522d", peru: "cd853f", tan: "d2b48c", burlywood: "deb887", goldenrod: "daa520",
  darkgoldenrod: "b8860b", lightyellow: "ffffe0", lemonchiffon: "fffacd", lavender: "e6e6fa", thistle: "d8bfd8",
};

/** A color as a skin writes it; undefined for `default`; throws on one it doesn't know. */
export function parseColor(v: string): Color {
  const s = v.trim().toLowerCase();
  if (s === "default" || s === "") return undefined;
  const hex = NAMES[s] ?? (/^#([0-9a-f]{3}|[0-9a-f]{6})$/.test(s) ? s.slice(1) : undefined);
  if (!hex) throw new Error(`unknown color '${v}' (a W3C name, #rrggbb or default)`);
  const full = hex.length === 3 ? [...hex].map((x) => x + x).join("") : hex;
  return [0, 2, 4].map((i) => parseInt(full.slice(i, i + 2), 16)) as RGB;
}

/**
 * The YAML a skin needs: nested maps of `key: value` by indentation,
 * comments, quoted values. (Not lists, anchors or flow style.)
 */
export function parseYaml(text: string): Record<string, unknown> {
  const root: Record<string, unknown> = {};
  const stack: { indent: number; map: Record<string, unknown> }[] = [{ indent: -1, map: root }];
  text.split(/\r?\n/).forEach((raw, n) => {
    const line = raw.replace(/(^|\s)#.*$/, "").trimEnd();
    if (!line.trim() || line.trim() === "---") return;
    const indent = line.length - line.trimStart().length;
    const m = /^([^:]+?)\s*:\s*(.*)$/.exec(line.trim());
    if (!m) throw new Error(`line ${n + 1}: expected 'key: value'`);
    while (stack.length > 1 && indent <= stack[stack.length - 1].indent) stack.pop();
    const parent = stack[stack.length - 1].map;
    const key = m[1].replace(/^["']|["']$/g, "");
    const value = m[2].trim();
    if (!value) {
      const child: Record<string, unknown> = {};
      parent[key] = child;
      stack.push({ indent, map: child });
    } else parent[key] = value.replace(/^"(.*)"$|^'(.*)'$/, "$1$2");
  });
  return root;
}

/**
 * A skin from a manifest (YAML or JSON text) over the default: the skin, and
 * the keys it has that no role reads (likely typos).
 */
export function skinFrom(text: string, name: string): { skin: Skin; unknown: string[] } {
  const doc = text.trimStart().startsWith("{") ? (JSON.parse(text) as Record<string, unknown>) : parseYaml(text);
  const skin = defaultSkin();
  skin.name = name;
  const used = new Set<string>();
  const at = (path: string): unknown => path.split(".").reduce<unknown>((o, k) => (o && typeof o === "object" ? (o as Record<string, unknown>)[k] : undefined), doc);
  for (const [role, path] of Object.entries(ROLES) as [Role, string][]) {
    const v = at(path);
    if (v === undefined) continue;
    used.add(path);
    try { skin[role] = parseColor(String(v)); } catch (e) { throw new Error(`${path}: ${(e as Error).message}`); }
  }
  const unknown: string[] = [];
  const walk = (o: Record<string, unknown>, pre: string) => {
    for (const [k, v] of Object.entries(o)) {
      const p = pre ? `${pre}.${k}` : k;
      if (v && typeof v === "object") walk(v as Record<string, unknown>, p);
      else if (!used.has(p)) unknown.push(p);
    }
  };
  walk(doc, "");
  return { skin, unknown };
}

export function defaultSkin(): Skin {
  const s = { name: "default" } as Skin;
  for (const [role, v] of Object.entries(DEFAULTS) as [Role, string][]) s[role] = parseColor(v);
  return s;
}

const CONFIG = join(homedir(), ".config", "tapetum");
const USER_SKINS = join(CONFIG, "skins");
const UI_FILE = join(CONFIG, "ui.json");
const EXT = [".yaml", ".yml", ".json"];

/** The file of the skin `name` (or a path), in the user's skins and then `shipped`. */
export function findSkin(name: string, shipped: string): string | undefined {
  if (/[/\\]/.test(name) || EXT.some((e) => name.endsWith(e))) return existsSync(name) ? name : undefined;
  for (const dir of [USER_SKINS, shipped]) for (const e of EXT) {
    const f = join(dir, name + e);
    if (existsSync(f)) return f;
  }
  return undefined;
}

/** Every skin by name, the user's and the shipped ones. */
export function listSkins(shipped: string): string[] {
  const names = new Set<string>(["default"]);
  for (const dir of [USER_SKINS, shipped]) {
    try { for (const f of readdirSync(dir)) if (EXT.some((e) => f.endsWith(e))) names.add(basename(f).replace(/\.(ya?ml|json)$/, "")); } catch { /* no folder */ }
  }
  return [...names].sort();
}

/** Which skin to start with: TAPETUM_SKIN, then the saved one, then skin.yaml. */
export function chosenSkin(): string | undefined {
  if (process.env.TAPETUM_SKIN) return process.env.TAPETUM_SKIN;
  try {
    const saved = (JSON.parse(readFileSync(UI_FILE, "utf8")) as { skin?: string }).skin;
    if (saved) return saved;
  } catch { /* none saved */ }
  for (const e of EXT) if (existsSync(join(CONFIG, "skin" + e))) return join(CONFIG, "skin" + e);
  return undefined;
}

/** Remember `name` for the next start (what :skin does). */
export function saveSkinChoice(name: string): void {
  let ui: Record<string, unknown> = {};
  try { ui = JSON.parse(readFileSync(UI_FILE, "utf8")); } catch { /* new */ }
  ui.skin = name;
  mkdirSync(CONFIG, { recursive: true });
  writeFileSync(UI_FILE, JSON.stringify(ui, null, 2) + "\n");
}

/** Load the skin `name`: the skin, its file (to watch), and keys it has that nothing reads. */
export function loadSkin(name: string | undefined, shipped: string): { skin: Skin; file?: string; unknown: string[] } {
  if (!name || name === "default") return { skin: defaultSkin(), unknown: [] };
  const file = findSkin(name, shipped);
  if (!file) throw new Error(`no skin '${name}' (in ${USER_SKINS} or the shipped skins)`);
  const label = basename(file).replace(/\.(ya?ml|json)$/, "");
  return { ...skinFrom(readFileSync(file, "utf8"), label === "skin" ? "custom" : label), file };
}
