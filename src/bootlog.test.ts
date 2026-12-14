import assert from "node:assert/strict";
import { test } from "node:test";
import { BootLog, stepText } from "./bootlog.js";

function capture(isTTY: boolean) {
  let text = "";
  let t = 0;
  const log = new BootLog({ isTTY, write: (s: string) => (text += s) }, () => t, isTTY ? {} : { NO_COLOR: "1" });
  return { log, out: () => text, advance: (ms: number) => (t += ms) };
}

test("piped: one [  OK  ] line per finished step, with its seconds", () => {
  const { log, out, advance } = capture(false);
  log.step("Starting the sandbox");
  advance(4000);
  log.step("Installing slp");
  log.step("Installing slp"); // repeated polls change nothing
  advance(38_000);
  log.step("GPU box: booting your VM");
  advance(500);
  log.ok();
  log.ok("Reached target: agent sandbox");
  log.stop();
  assert.equal(
    out(),
    "[  OK  ] Starting the sandbox (4s)\n" +
      "[  OK  ] Installing slp (38s)\n" +
      "[  OK  ] GPU box: booting your VM (1s)\n" +
      "[  OK  ] Reached target: agent sandbox\n",
  );
});

test("a failure is [FAILED] with the reason and the log lines under it", () => {
  const { log, out, advance } = capture(false);
  log.step("Installing slp");
  advance(12_000);
  log.fail("install slp: could not install slp 1.2.56 || log: == setup|-- Installing slp|missing libfontconfig.so.1");
  log.stop();
  assert.equal(
    out(),
    "[FAILED] Installing slp (12s)\n" +
      "         install slp: could not install slp 1.2.56\n" +
      "         log: == setup\n" +
      "         -- Installing slp\n" +
      "         missing libfontconfig.so.1\n",
  );
});

test("in a terminal the running step animates in place, in colour", () => {
  const { log, out } = capture(true);
  log.step("Starting the agent");
  log.ok();
  log.stop();
  assert.match(out(), /^\r\x1b\[2K\[\x1b\[1;31m\*     \x1b\[0m\] Starting the agent/);
  assert.match(out(), /\r\x1b\[2K\[\x1b\[1;32m  OK  \x1b\[0m\] Starting the agent\n$/);
});

test("setup progress becomes step text", () => {
  assert.equal(stepText("GPU box: pending booting your VM in us-central1-a", "pending"), "GPU box: booting your VM in us-central1-a");
  assert.equal(stepText("Installing slp", "pending"), "Installing slp");
  assert.equal(stepText(null, "pending"), "Waiting for the sandbox");
  assert.equal(stepText(null, "running"), null);
});
