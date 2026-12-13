/**
 * Resolve the Luxor API key without forcing a manual export:
 *   1. LUXOR_API_KEY from the environment, if valid.
 *   2. Otherwise `luxor auth token` — works whenever the luxor CLI is
 *      signed in (its config lives in ~/.config/luxor/config.yaml).
 * The resolved key is written back to process.env so `new LuxorSandbox()`
 * picks it up. No network calls here beyond the local CLI.
 */
import { execFileSync } from "node:child_process";

export function isValidLuxorKey(key: string): boolean {
  return /^(lx_|tk_)\S+$/.test(key);
}

function cliToken(): string {
  return execFileSync("luxor", ["auth", "token"], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
  });
}

export function resolveLuxorApiKey(getCliToken: () => string = cliToken): string {
  const fromEnv = process.env.LUXOR_API_KEY ?? "";
  if (isValidLuxorKey(fromEnv)) return fromEnv;

  let fromCli = "";
  try {
    fromCli = getCliToken().trim();
  } catch {
    // luxor CLI not installed or not signed in — fall through to the error.
  }
  if (isValidLuxorKey(fromCli)) {
    process.env.LUXOR_API_KEY = fromCli;
    return fromCli;
  }

  throw new Error(
    "No Luxor API key found. Either sign in with the luxor CLI " +
      "(so `luxor auth token` prints a key) or export LUXOR_API_KEY=lx_... " +
      "from https://luxor.ai/docs/account/api-keys",
  );
}
