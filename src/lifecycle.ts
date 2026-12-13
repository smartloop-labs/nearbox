import { readFileSync, existsSync } from "node:fs";
import { LuxorSandbox } from "@luxorai/sandbox";
import { resolveLuxorApiKey } from "./lib/auth.js";
import { SESSION_FILE } from "./lib/session-file.js";


function loadSaved(): { sessionId: string; name?: string; port?: number } {
  if (!existsSync(SESSION_FILE)) {
    console.error(`No ${SESSION_FILE} found. Run 'npm run deploy' first.`);
    process.exit(1);
  }
  return JSON.parse(readFileSync(SESSION_FILE, "utf8"));
}

async function main(): Promise<void> {
  const action = process.argv[2];
  const { sessionId, name, port } = loadSaved();
  resolveLuxorApiKey(); // env LUXOR_API_KEY, else `luxor auth token`
  const sandbox = new LuxorSandbox();
  const session = await sandbox.get(sessionId);

  switch (action) {
    case "pause":
      console.log(`Pausing ${sessionId} (stops compute billing, keeps state)...`);
      await session.pause();
      console.log("Paused. Resume with: npm run resume");
      break;
    case "resume":
      console.log(`Resuming ${sessionId}...`);
      await session.resume();
      // Connections close on pause, so re-expose the preview port if one was saved.
      if (port !== undefined) {
        const preview = await session.exposePort(port);
        console.log("Preview:", preview);
      }
      console.log("Resumed. Connect with: luxor sandbox ssh");
      break;
    case "status":
      await session.refresh();
      console.log(`${session.state}  ${name ?? "-"}  ${session.id}`);
      break;
    default:
      console.error("Usage: tsx src/lifecycle.ts <pause|resume|status>");
      process.exit(1);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
