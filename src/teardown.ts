import { readFileSync, existsSync, unlinkSync } from "node:fs";
import { LuxorSandbox } from "@luxorai/sandbox";
import { resolveLuxorApiKey } from "./lib/auth.js";
import { SESSION_FILE } from "./lib/session-file.js";


async function main(): Promise<void> {
  resolveLuxorApiKey(); // env LUXOR_API_KEY, else `luxor auth token`
  const sandbox = new LuxorSandbox();

  if (existsSync(SESSION_FILE)) {
    const { sessionId } = JSON.parse(readFileSync(SESSION_FILE, "utf8"));
    console.log(`Terminating saved session ${sessionId}...`);
    try {
      const session = await sandbox.get(sessionId);
      await session.close();
    } catch {
      console.log(`    already gone (was expired or terminated earlier)`);
    }
    unlinkSync(SESSION_FILE);
  }

  // Also clean up any other nearbox sessions left over from earlier deploys
  // (e.g. a paused one whose state expired, or a half-finished deploy).
  const leftovers = [
    ...(await sandbox.list({ tags: ["nearbox"] })),
    ...(await sandbox.list({ tags: ["warp"] })), // made before the rename to nearbox
  ];
  for (const s of leftovers) {
    console.log(`Terminating leftover session ${s.id}...`);
    try {
      await s.close();
    } catch {
      console.log(`    already gone`);
    }
  }

  console.log("All nearbox sandboxes terminated. Note: self-terminated disks are not recoverable.");
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
