import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { defaultSkin, parseColor, parseYaml, skinFrom } from "./skin.js";

const shipped = (name: string) => readFileSync(join(import.meta.dirname, "..", "skins", `${name}.yaml`), "utf8");

test("colors: W3C names, hex, default", () => {
  assert.deepEqual(parseColor("dodgerblue"), [30, 144, 255]);
  assert.deepEqual(parseColor("#f80"), [255, 136, 0]);
  assert.deepEqual(parseColor("#1E90FF"), [30, 144, 255]);
  assert.equal(parseColor("default"), undefined);
  assert.throws(() => parseColor("blurple"), /unknown color/);
});

test("the YAML of a skin: nested maps, comments, quotes", () => {
  assert.deepEqual(parseYaml("# c\nt5m:\n  info:\n    labelColor: orange # why\n  logoColor: '#ff0000'\n"), {
    t5m: { info: { labelColor: "orange" }, logoColor: "#ff0000" },
  });
  assert.throws(() => parseYaml("t5m:\n  - a\n"), /line 2/);
});

test("a skin overrides what it names; the rest stays default; stray keys are reported", () => {
  const { skin, unknown } = skinFrom("t5m:\n  frame:\n    borderColor: red\n  menu:\n    keyColour: blue\n", "red");
  assert.deepEqual(skin.border, [255, 0, 0]);
  assert.deepEqual(skin.menuKey, defaultSkin().menuKey);
  assert.deepEqual(unknown, ["t5m.menu.keyColour"]);
  assert.deepEqual(skinFrom('{"t5m":{"logoColor":"default"}}', "j").skin.logo, undefined);
  assert.throws(() => skinFrom("t5m:\n  logoColor: nope\n", "x"), /t5m.logoColor: unknown color/);
});

test("the shipped skins load cleanly, and default.yaml is the default", () => {
  for (const name of ["default", "k9s", "mono", "light"]) assert.deepEqual(skinFrom(shipped(name), name).unknown, [], name);
  const { skin } = skinFrom(shipped("default"), "default");
  assert.deepEqual({ ...skin, name: "" }, { ...defaultSkin(), name: "" });
});
