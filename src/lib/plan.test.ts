import { strict as assert } from "node:assert";
import { test } from "node:test";
import { buildSmokePlan, commandIn, shellQuote } from "./plan.js";

test("rejects non-https repo URLs", () => {
  assert.throws(() => buildSmokePlan("git@github.com:me/nearbox.git"));
  assert.throws(() => buildSmokePlan(""));
  assert.throws(() => buildSmokePlan("https://github.com/me/repo; rm -rf /"));
});

test("rejects unsafe workdirs", () => {
  assert.throws(() =>
    buildSmokePlan("https://github.com/me/nearbox", undefined, "../evil"),
  );
});

test("default plan installs, builds, tests in order", () => {
  const plan = buildSmokePlan("https://github.com/me/nearbox");
  assert.deepEqual(
    plan.steps.map((s) => s.name),
    ["toolchain", "install", "build", "test"],
  );
});

test("branch adds a quoted checkout step first", () => {
  const plan = buildSmokePlan("https://github.com/me/nearbox", "release/v1");
  assert.equal(plan.steps[0]?.name, "checkout branch");
  assert.equal(plan.steps[0]?.command, "git checkout 'release/v1'");
});

test("shellQuote neutralizes quotes and metacharacters", () => {
  // Expected: 'a'\''b'  (close quote, escaped quote, reopen quote).
  // A plain string keeps the backslash; a template literal would eat it.
  assert.equal(shellQuote("a'b"), "'a'\\''b'");
  const quoted = shellQuote("x; rm -rf /");
  assert.ok(quoted.startsWith("'") && quoted.endsWith("'"));
});

test("commandIn cds into the workdir", () => {
  const plan = buildSmokePlan("https://github.com/me/nearbox");
  const install = plan.steps.find((s) => s.name === "install")!;
  assert.equal(commandIn(plan, install), "cd 'nearbox' && npm ci");
});
