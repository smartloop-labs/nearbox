import { test } from "node:test";
import assert from "node:assert/strict";
import { isValidLuxorKey, resolveLuxorApiKey } from "./auth.js";

test("isValidLuxorKey accepts lx_ and legacy tk_ keys", () => {
  assert.equal(isValidLuxorKey("lx_abc123"), true);
  assert.equal(isValidLuxorKey("tk_abc123"), true);
  assert.equal(isValidLuxorKey(""), false);
  assert.equal(isValidLuxorKey("sk_abc123"), false);
  assert.equal(isValidLuxorKey("lx_"), false);
  assert.equal(isValidLuxorKey("lx_abc 123"), false);
});

test("env key wins over the CLI", () => {
  const prev = process.env.LUXOR_API_KEY;
  process.env.LUXOR_API_KEY = "lx_from_env";
  try {
    const key = resolveLuxorApiKey(() => {
      throw new Error("CLI should not be called");
    });
    assert.equal(key, "lx_from_env");
  } finally {
    if (prev === undefined) delete process.env.LUXOR_API_KEY;
    else process.env.LUXOR_API_KEY = prev;
  }
});

test("falls back to the CLI token and exports it for the SDK", () => {
  const prev = process.env.LUXOR_API_KEY;
  delete process.env.LUXOR_API_KEY;
  try {
    const key = resolveLuxorApiKey(() => "lx_from_cli\n");
    assert.equal(key, "lx_from_cli");
    assert.equal(process.env.LUXOR_API_KEY, "lx_from_cli");
  } finally {
    if (prev === undefined) delete process.env.LUXOR_API_KEY;
    else process.env.LUXOR_API_KEY = prev;
  }
});

test("throws a helpful error when neither source has a key", () => {
  const prev = process.env.LUXOR_API_KEY;
  delete process.env.LUXOR_API_KEY;
  try {
    assert.throws(
      () => resolveLuxorApiKey(() => "not-a-key"),
      /No Luxor API key found/,
    );
    assert.throws(
      () =>
        resolveLuxorApiKey(() => {
          throw new Error("luxor: command not found");
        }),
      /No Luxor API key found/,
    );
  } finally {
    if (prev === undefined) delete process.env.LUXOR_API_KEY;
    else process.env.LUXOR_API_KEY = prev;
  }
});
