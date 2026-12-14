/**
 * tapetum hackathon deploy:
 *   1. Create an always-on Luxor sandbox (random name, e.g. "swift-otter-3f2a") — your entry point via `luxor sandbox ssh`.
 *   2. Upload provisioning scripts + your local gpushed auth state (~/.gpushed) to it.
 *   3. Provision the sandbox (tmux, git, jq, Node, gpushed client).
 *   4. From the sandbox: `gpushed up` a GPU box, copy scripts over, install Docent
 *      on the box inside a detached tmux session named "docent".
 *
 * Usage:
 *   (LUXOR_API_KEY is optional when the luxor CLI is signed in — `luxor auth token`)
 *   export TAPETUM_REPO=git@github.com:you/tapetum.git   # optional, cloned on the GPU box
 *   export GPUSHED_PLAN=a100                              # optional, default a100 (use a100-ondemand to avoid spot reclaims)
 *   npm run deploy            # everything
 *   npm run deploy:sandbox-only
 *
 * NOTE: the session is deliberately NOT disposed (`await using` would terminate it).
 * The sandbox keeps running after this script exits; manage it with the luxor CLI.
 */
import { LuxorSandbox, stdoutText } from "@luxorai/sandbox";
import { execSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { resolveLuxorApiKey } from "./lib/auth.js";
import { SESSION_FILE, ensureStateDir, recordSandbox, sandboxName } from "./lib/session-file.js";

// Random per sandbox, so one account can run many side by side.
const SANDBOX_NAME = sandboxName();
const GPU_PLAN = process.env.GPUSHED_PLAN ?? "a100";
const REPO = process.env.TAPETUM_REPO ?? "";
const sandboxOnly = process.argv.includes("--sandbox-only");

resolveLuxorApiKey(); // env LUXOR_API_KEY, else `luxor auth token` from the signed-in CLI

const sandbox = new LuxorSandbox(); // reads LUXOR_API_KEY from env

console.log(`==> Creating Luxor sandbox "${SANDBOX_NAME}" (4 cores / 8 GiB)...`);
const session = await sandbox.createAndWait({
  name: SANDBOX_NAME,
  cpuCores: 4,
  memoryMb: 8192,
  tags: ["tapetum"],
});

// Saved so `npm run pause|resume|status|teardown` can find this sandbox.
ensureStateDir();
recordSandbox(session.id);
writeFileSync(
  SESSION_FILE,
  JSON.stringify({ sessionId: session.id, name: SANDBOX_NAME }, null, 2) + "\n",
);
console.log(`    session ${session.id} saved to ${SESSION_FILE}`);

async function run(label: string, cmd: string): Promise<string> {
  console.log(`\n==> ${label}`);
  const result = await session.exec("bash", { args: ["-lc", cmd] });
  const out = stdoutText(result);
  if (out.trim()) console.log(out.trim());
  if (result.exitCode !== 0) {
    throw new Error(`${label} failed (exit ${result.exitCode})`);
  }
  return out;
}

// --- 1. Upload provisioning scripts -----------------------------------------
const scriptsDir = join(process.cwd(), "scripts");
await run("Preparing ~/tapetum/scripts on the sandbox", "mkdir -p ~/tapetum/scripts");
for (const name of readdirSync(scriptsDir)) {
  if (!name.endsWith(".sh")) continue;
  const b64 = readFileSync(join(scriptsDir, name)).toString("base64");
  await run(
    `Uploading ${name}`,
    `echo '${b64}' | base64 -d > ~/tapetum/scripts/${name} && chmod +x ~/tapetum/scripts/${name}`,
  );
}

// --- 2. Carry your gpushed sign-in over (token + box SSH key) ----------------
const gpushedDir = join(homedir(), ".gpushed");
if (existsSync(gpushedDir)) {
  const tarB64 = execSync(`tar czf - -C ${JSON.stringify(homedir())} .gpushed`).toString("base64");
  await run(
    "Copying ~/.gpushed auth state to the sandbox",
    `echo '${tarB64}' | base64 -d | tar xzf - -C ~ && chmod 700 ~/.gpushed`,
  );
} else {
  console.warn(
    "\n!! ~/.gpushed not found locally. After deploy, run `luxor sandbox ssh` and\n" +
      "   `gpushed login --email` on the sandbox to sign in there instead.",
  );
}

// --- 3. Provision the sandbox ------------------------------------------------
await run("Provisioning the sandbox", "bash ~/tapetum/scripts/sandbox-setup.sh");

// --- 4. Bring up the GPU box and install Docent on it ------------------------
if (!sandboxOnly) {
  try {
    const path = `export PATH="$HOME/.local/bin:$HOME/.cargo/bin:/usr/local/bin:$PATH"`;
    await run(`Creating gpushed GPU box (${GPU_PLAN}) — takes a minute or two`, `${path}; gpushed up ${GPU_PLAN}`);
    // A box reports "running" before its SSH answers; wait for it, don't fail.
    await run(
      "Waiting for the box SSH to answer",
      `${path}; for i in $(seq 1 24); do gpushed ssh true 2>/dev/null && exit 0; sleep 5; done; exit 1`,
    );
    await run("Copying scripts to the GPU box", `${path}; gpushed cp ~/tapetum/scripts :`);
    await run(
      "Installing Docent on the GPU box (tmux session 'docent')",
      `${path}; gpushed ssh "TAPETUM_REPO='${REPO}' bash ~/scripts/gpu-setup.sh"`,
    );
  } catch (err) {
    console.error(`\nGPU step failed: ${(err as Error).message}`);
    console.error(
      "The sandbox itself is ready. Finish by hand:\n" +
        "  luxor sandbox ssh\n" +
        "  gpushed balance && gpushed topup   # if credit is low\n" +
        "  gpushed up " + GPU_PLAN + "\n" +
        "  gpushed cp ~/tapetum/scripts :\n" +
        `  gpushed ssh "TAPETUM_REPO='${REPO}' bash ~/scripts/gpu-setup.sh"`,
    );
    process.exitCode = 1;
  }
}

console.log(`
Done. Your machine is no longer needed.

  Connect:      luxor sandbox ssh          (from any machine with the luxor CLI + key)
  GPU box:      gpushed ssh                (run on the sandbox)
  Docent:       tmux attach -t docent      (run on the GPU box; first time: /models)
  Detach:       Ctrl-b d                   (task keeps running)

  Idle savings: gpushed stop        (on sandbox; keeps disk ~$0.03/hr)
                luxor sandbox pause (on your machine; stops sandbox compute billing)
  Resume:       luxor sandbox resume, then gpushed ssh (auto-starts a stopped box)
`);
