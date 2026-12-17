import { test } from "node:test";
import assert from "node:assert/strict";
import { splitKeys } from "./keys.js";

test("a read with several keys is split into them", () => {
  assert.deepEqual(splitKeys(":q!\r"), [":", "q", "!", "\r"]);
  assert.deepEqual(splitKeys("jjD"), ["j", "j", "D"]);
  assert.deepEqual(splitKeys("\x1b[A\x1b[Bk"), ["\x1b[A", "\x1b[B", "k"]);
  assert.deepEqual(splitKeys("\x1b[5~\x1b[6~"), ["\x1b[5~", "\x1b[6~"]);
  assert.deepEqual(splitKeys("\x1bOA"), ["\x1bOA"]);
  assert.deepEqual(splitKeys("\x1b"), ["\x1b"]);
  assert.deepEqual(splitKeys("\x1b\x1b"), ["\x1b", "\x1b"]);
  assert.deepEqual(splitKeys("é😀"), ["é", "😀"]);
});
