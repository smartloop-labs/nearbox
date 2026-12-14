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
