import assert from "node:assert/strict";
import { test } from "node:test";
import { newLines } from "./loglines.js";

test("each poll adds only the lines after those already shown", () => {
  assert.deepEqual(newLines([], ["a", "b"]), ["a", "b"]);
  assert.deepEqual(newLines(["a", "b", "c"], ["b", "c", "d", "e"]), ["d", "e"]);
  assert.deepEqual(newLines(["a", "b"], ["a", "b"]), []);
  // a repeated line is matched with what came before it
  assert.deepEqual(newLines(["x", "ok", "y", "ok"], ["y", "ok", "z"]), ["z"]);
  // nothing in common: the log moved on past the tail
  assert.deepEqual(newLines(["a"], ["p", "q"]), ["p", "q"]);
});

test("a JSON log line reads as level, message and its fields", async () => {
  const { readable } = await import("./loglines.js");
  assert.equal(
    readable('{"level":"info","ts":1797273867.8116872,"msg":"using config from file","file":"/home/tenki/.slp-sandbox/Caddyfile"}'),
    "using config from file  file=/home/tenki/.slp-sandbox/Caddyfile",
  );
  assert.equal(
    readable('{"level":"warn","ts":1797273867.8137386,"logger":"http","msg":"HTTP/2 skipped because it requires TLS","network":"tcp","addr":":38540"}'),
    "WARN HTTP/2 skipped because it requires TLS  network=tcp addr=:38540",
  );
  assert.equal(readable("-- Installing slp"), "-- Installing slp");
  assert.equal(readable("{not json"), "{not json");
});

test("a line is cleaned of what would move the cursor", async () => {
  const { clean, width } = await import("./loglines.js");
  assert.equal(clean("\x1b[1;32m  OK  \x1b[0m done"), "  OK   done");
  assert.equal(clean("10%\r50%\r100% done\r"), "100% done");
  assert.equal(clean("[setup] 10%\r100% done"), "[setup] 100% done");
  assert.equal(clean("a\tb"), "a       b");
  assert.equal(clean("\x1b]0;title\x07x\x07y"), "xy");
  assert.equal(width("🚀 ok"), 5);
  assert.equal(width("\x1b[31m日本\x1b[0m"), 4);
});
