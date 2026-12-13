import { readFileSync, existsSync, unlinkSync } from "node:fs";
import { LuxorSandbox } from "@luxorai/sandbox";
import { resolveLuxorApiKey } from "./lib/auth.js";
import { CREATED_FILE, SESSION_FILE, createdSandboxes } from "./lib/session-file.js";


async function main(): Promise<void> {
  resolveLuxorApiKey(); // env LUXOR_API_KEY, else `luxor auth token`
  const sandbox = new LuxorSandbox();

  if (existsSync(SESSION_FILE)) {
    const { sessionId, name } = JSON.parse(readFileSync(SESSION_FILE, "utf8"));
    console.log(`Terminating saved session ${name ? `${name} ` : ""}${sessionId}...`);
    try {
      const session = await sandbox.get(sessionId);
      await session.close();
    } catch {
      console.log(`    already gone (was expired or terminated earlier)`);
    }
    unlinkSync(SESSION_FILE);
  }

  // Also clean up sandboxes this machine created earlier and lost track of
  // (e.g. a half-finished deploy). Only ours: other sandboxes tagged tapetum
  // may belong to other machines or setups (TAPETUM_STATE_DIR) of the account.
  for (const id of createdSandboxes()) {
    try {
      const s = await sandbox.get(id);
      await s.close();
      console.log(`Terminated leftover session ${id}`);
    } catch {
      // already gone
    }
  }
  if (existsSync(CREATED_FILE)) unlinkSync(CREATED_FILE);

  console.log("This machine's tapetum sandboxes terminated. Note: self-terminated disks are not recoverable.");
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
