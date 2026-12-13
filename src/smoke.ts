/**
 * Clean-room smoke test: clone the pushed nearbox repo into a fresh
 * Luxor Sandbox VM and run install/build/test there.
 *
 * Usage:
 *   (LUXOR_API_KEY is optional when the luxor CLI is signed in — `luxor auth token`)
 *   export NEARBOX_REPO_URL=https://github.com/<you>/nearbox
 *   export NEARBOX_BRANCH=main            # optional
 *   export GITHUB_TOKEN=ghp_...           # optional, for private repos
 *   npm run smoke
 *
 * SDK surface per https://luxor.ai/docs/sandbox/quickstart and /sessions.
 */
import {
  LuxorSandbox,
  WaitReadyFailedError,
  stdoutText,
} from "@luxorai/sandbox";
import { buildSmokePlan, commandIn } from "./lib/plan.js";
import { resolveLuxorApiKey } from "./lib/auth.js";

const repoUrl = process.env.NEARBOX_REPO_URL;
if (!repoUrl) {
  console.error("Set NEARBOX_REPO_URL to the repo you gpushed (https URL).");
  process.exit(1);
}
const plan = buildSmokePlan(repoUrl, process.env.NEARBOX_BRANCH);

resolveLuxorApiKey(); // env LUXOR_API_KEY, else `luxor auth token` from the signed-in CLI

const sandbox = new LuxorSandbox(); // reads LUXOR_API_KEY from env

let session;
try {
  session = await sandbox.createAndWait({
    name: `nearbox-smoke-${Date.now()}`,
    cpuCores: 4,
    memoryMb: 8192,
    diskSizeGb: 20, // docs: 20 GB for cloning repos + installing deps
    maxDurationMs: 30 * 60 * 1000,
    tags: ["nearbox", "smoke"],
    ...(process.env.GITHUB_TOKEN
      ? { githubToken: process.env.GITHUB_TOKEN }
      : {}),
  });
} catch (err) {
  if (err instanceof WaitReadyFailedError) {
    // Admitted but not ready in the wait budget: it is billing — close it.
    await err.session.close();
  }
  throw err;
}

let failed = false;
try {
  console.log(`Cloning ${plan.repoUrl} ...`);
  await session.git.clone(plan.repoUrl, {
    depth: 1,
    directory: plan.workdir,
  });

  for (const step of plan.steps) {
    console.log(`\n=== ${step.name} ===`);
    const result = await session.exec("bash", {
      args: ["-lc", commandIn(plan, step)],
      timeoutMs: 10 * 60 * 1000, // exec default is 30s; installs take longer
    });
    console.log(stdoutText(result));
    if (result.exitCode !== 0) {
      console.error(`Step "${step.name}" failed with exit ${result.exitCode}`);
      failed = true;
      break;
    }
  }
} finally {
  await session.close(); // dispose the VM either way
}

if (failed) process.exit(1);
console.log("\nSmoke test passed: nearbox builds and tests clean on Luxor.");
