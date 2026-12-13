/**
 * Finish (or redo) the GPU half against the sandbox saved in ~/.config/nearbox/luxor-session.json:
 *   gpushed up -> copy scripts -> install Docent + start its agent on the box.
 * The Docent CLI stays on your machine; forward.ts connects it to this agent.
 *
 * Usage:
 *   NEARBOX_MODELS="…"   optional: models to pre-download on the box
 *   npm run gpu
 */
import { LuxorSandbox, stdoutText } from "@luxorai/sandbox";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { resolveLuxorApiKey } from "./lib/auth.js";
import { keepSandboxAlive } from "./lib/keepalive.js";
import { SESSION_FILE } from "./lib/session-file.js";

if (!existsSync(SESSION_FILE)) {
  console.error(`No ${SESSION_FILE} found. Run 'npm run deploy -- --sandbox-only' first.`);
  process.exit(1);
}
const { sessionId } = JSON.parse(readFileSync(SESSION_FILE, "utf8"));

const PLAN = process.env.GPUSHED_PLAN ?? "l4";
const REPO = process.env.NEARBOX_REPO ?? "";
const MODELS = process.env.NEARBOX_MODELS ?? "";

const q = (s: string): string => `'${s.replace(/'/g, `'\\''`)}'`;

resolveLuxorApiKey();
const sandbox = new LuxorSandbox();
const session = await sandbox.get(sessionId);

// Exec only works on a RUNNING sandbox; wake it up if it was paused/shut down.
await session.refresh();
if (session.state !== "RUNNING") {
  if (["PAUSED", "USER_SHUTDOWN", "RESUMING"].includes(session.state)) {
    console.log(`==> Sandbox is ${session.state}; resuming (this can take a minute)...`);
    await session.resume(); // resolves once RUNNING; joins an in-flight resume
    console.log("    sandbox is RUNNING");
  } else {
    console.error(`Sandbox is ${session.state} and cannot be resumed. Run 'npm run deploy -- --sandbox-only' to create a new one.`);
    process.exit(1);
  }
}
await keepSandboxAlive(session);

async function run(label: string, cmd: string, quiet = false): Promise<string> {
  if (!quiet) console.log(`\n==> ${label}`);
  for (let attempt = 1; ; attempt++) {
    try {
      const result = await session.exec("bash", { args: ["-lc", cmd] });
      const out = stdoutText(result);
      if (!quiet && out.trim()) console.log(out.trim());
      if (result.exitCode !== 0) throw new Error(`${label} failed (exit ${result.exitCode})`);
      return out;
    } catch (err) {
      // "PING timed out" and friends are transient HTTP/2 keepalive failures.
      if (!(err as { retryable?: boolean }).retryable || attempt >= 4) throw err;
      console.log(`    connection blip (${(err as Error).message}); retry ${attempt}/3 in 10s...`);
      await new Promise((r) => setTimeout(r, 10_000));
    }
  }
}

/**
 * Long steps run detached ON the sandbox (nohup + log + exit-code file) and
 * are polled with short execs, so one multi-minute streaming call can't be
 * killed by an HTTP/2 keepalive timeout.
 */
async function runLong(label: string, cmd: string, timeoutMin = 45): Promise<void> {
  console.log(`\n==> ${label}`);
  const wrapped = `${cmd}; echo $? > ~/nearbox-step.exit`;
  await run(
    `${label} (starting)`,
    `rm -f ~/nearbox-step.exit ~/nearbox-step.log; nohup bash -lc ${q(wrapped)} > ~/nearbox-step.log 2>&1 < /dev/null & echo started`,
    true,
  );
  const deadline = Date.now() + timeoutMin * 60_000;
  for (;;) {
    await new Promise((r) => setTimeout(r, 10_000));
    const poll = await run(
      `${label} (polling)`,
      `if [ -f ~/nearbox-step.exit ]; then echo "EXIT $(cat ~/nearbox-step.exit)"; else tail -1 ~/nearbox-step.log; fi`,
      true,
    );
    const m = poll.match(/^EXIT (\d+)/m);
    if (m) {
      const log = await run(`${label} (log)`, `tail -30 ~/nearbox-step.log`, true);
      if (log.trim()) console.log(log.trim());
      if (m[1] !== "0") throw new Error(`${label} failed (exit ${m[1]}); full log: ~/nearbox-step.log on the sandbox`);
      return;
    }
    if (poll.trim()) console.log(`    ${poll.trim().split("\n").pop()}`);
    if (Date.now() > deadline) throw new Error(`${label} timed out after ${timeoutMin} min; see ~/nearbox-step.log on the sandbox`);
  }
}

const path = `export PATH="$HOME/.local/bin:$HOME/.cargo/bin:/usr/local/bin:$PATH"`;

// Re-upload scripts so the box always gets the current gpu-setup.sh.
const scriptsDir = join(process.cwd(), "scripts");
await run("Preparing ~/nearbox/scripts on the sandbox", "mkdir -p ~/nearbox/scripts");
for (const name of readdirSync(scriptsDir)) {
  if (!name.endsWith(".sh")) continue;
  const b64 = readFileSync(join(scriptsDir, name)).toString("base64");
  await run(
    `Uploading ${name}`,
    `echo '${b64}' | base64 -d > ~/nearbox/scripts/${name} && chmod +x ~/nearbox/scripts/${name}`,
  );
}

await run(
  "Installing 'agent' shortcut on the sandbox",
  "mkdir -p ~/.local/bin && install -m755 ~/nearbox/scripts/agent-sandbox.sh ~/.local/bin/agent",
);

/**
 * A stopped box can only `start` in its original zone, which may be out of
 * Spot GPUs. If the box was never provisioned (empty husk from a failed
 * attempt), delete it and create anew — `gpushed up` picks a region with
 * GPUs to spare. If it WAS provisioned, keep its disk and retry `start`.
 */
const PROVISIONED_MARKER = "~/nearbox/.box-provisioned"; // ~/warp/… on sandboxes from before the rename

/** Only the `Status:` line is the box state — the Plan line also contains
 *  the words "running"/"stopped" ("$0.54/h running, $0.03/h stopped"). */
function boxState(status: string): string | undefined {
  return status.match(/^\s*Status:\s*([a-z-]+)/im)?.[1]?.toLowerCase();
}

async function ensureBox(): Promise<void> {
  for (let attempt = 1; attempt <= 6; attempt++) {
    try {
      await runLong(
        `Creating/starting gpushed GPU box (${PLAN}) — attempt ${attempt}/6`,
        `${path}; gpushed up ${PLAN} || gpushed start`,
      );
      return;
    } catch (err) {
      if (attempt === 6) throw err;
      // `gpushed up`/`start` both refuse when a box is already RUNNING
      // (e.g. a half-finished earlier run) — that's not a failure.
      // A box mid-teardown ("destroying") also refuses `up` but is NOT
      // usable: it will never answer SSH. Only a genuinely "running" box
      // is one we can keep. (`gpushed status` may itself exit nonzero.)
      const status = await run("Checking box state", `${path}; (gpushed status || true)`, true);
      const state = boxState(status);
      if (state === "running") {
        console.log("    Box is already running; continuing with it.");
        return;
      }
      if (state === "destroying" || state === "stopping") {
        console.log(`    Box is mid-transition (${state}); waiting for it to settle before creating/starting a box...`);
        for (let i = 0; i < 18; i++) {
          await new Promise((r) => setTimeout(r, 10_000));
          const st = await run("Waiting out the transition", `${path}; (gpushed status || true)`, true);
          const s = boxState(st);
          if (s !== "destroying" && s !== "stopping") break;
          if (i === 17) throw new Error(`Box stuck in '${state}' for 3+ minutes; run 'gpushed down' manually on the sandbox (luxor sandbox ssh) and retry.`);
        }
        continue;
      }
      const done = await run(
        "Checking box state",
        `{ test -f ${PROVISIONED_MARKER} || test -f ~/warp/.box-provisioned; } && echo yes || echo no`,
        true,
      );
      if (done.trim() === "yes") {
        console.log("    Box has Docent installed; keeping its disk. Waiting 60s for GPU capacity, then retrying start...");
        await new Promise((r) => setTimeout(r, 60_000));
      } else {
        console.log("    Box exists but was never provisioned; deleting the empty box so a new one lands in a zone with free GPUs...");
        await runLong("Deleting the empty leftover box", `${path}; gpushed down`, 10);
      }
    }
  }
}
// An existing box keeps its GPU: `up`/`start` restart it as it is. Say so
// when a different plan was asked for (e.g. nearbox up a100 over an l4 box).
{
  const st = await run("Checking the current box", `${path}; (gpushed status || true)`, true);
  const current = st.match(/^\s*Plan:\s*(\S+)/im)?.[1];
  if (current && boxState(st) && current !== PLAN) {
    console.log(`NOTE: your box is a ${current}, so it starts as a ${current}, not ${PLAN}. To switch: nearbox down, then nearbox up ${PLAN}.`);
  }
}
await ensureBox();

/**
 * `gpushed up`/`status` say "running" as soon as the VM exists, but sshd
 * boots a bit later — and on a box left half-booted from a killed run it
 * may never answer. Wait; if it never does, bounce (down + up) for a clean
 * boot and wait once more.
 */
// Don't trust gpushed ssh's exit code — against a half-destroyed box it can
// still exit 0. Only the echoed marker counts as "SSH works".
// gpushed ssh can hang forever on a box whose sshd never came up, which
// would stall the whole probe loop past cap each attempt.
// Match with grep, not equality: gpushed ssh may print extra lines (banners).
// Each failed attempt's last lines go to the step log, so an exit 1 here is
// diagnosable (it used to leave ~/nearbox-step.log empty).
const sshProbe = (attempts: number) =>
  `${path}; ok=0; for i in $(seq 1 ${attempts}); do out=$(timeout 20 gpushed ssh 'echo ssh-ok' 2>&1); if printf '%s\\n' "$out" | grep -q '^ssh-ok'; then ok=1; break; fi; echo "ssh attempt $i: $(printf '%s' "$out" | tail -2 | tr '\\n' ' ')"; sleep 10; done; [ "$ok" = 1 ]`;
async function waitForSsh(label: string, attempts: number): Promise<boolean> {
  try {
    await runLong(label, sshProbe(attempts), 5);
    return true;
  } catch {
    return false;
  }
}

// A destroyed box's IP gets recycled by GCP: the fresh box at the same IP has
// a NEW host key, and the sandbox's known_hosts still holds the old one, so
// ssh refuses ("HOST IDENTIFICATION HAS CHANGED") even with accept-new.
// Drop any stale entry for the current box IP before probing.
async function clearStaleHostKey(): Promise<void> {
  const st = await run("Reading box IP", `${path}; (gpushed status || true)`, true);
  const boxIp = st.match(/\b(?:\d{1,3}\.){3}\d{1,3}\b/)?.[0];
  if (boxIp) {
    await run("Clearing stale known_hosts entry for the box IP", `ssh-keygen -R ${boxIp} >/dev/null 2>&1 || true; echo ok`, true);
  }
}

// Show the raw ssh error once so we can tell "connection refused" (sshd dead
// on a stale box) from a key/auth problem. 2>&1: run() only prints stdout,
// and gpushed ssh reports its failures on stderr.
await clearStaleHostKey();
await run("Testing SSH to the box (diagnostic)", `${path}; timeout 30 gpushed ssh 'echo ssh-ok' 2>&1 || true`);
if (!(await waitForSsh("Waiting for SSH on the GPU box", 12))) {
  console.log("    SSH never answered on the box; bouncing it (down + up) for a clean boot...");
  // `gpush prints its delete confirmations but can still exit 1
  // (double-delete / half-gone box). Don't trust its exit code; only trust
  // `gpushed status` for whether the box is actually gone.
  await run("Stopping the GPU box", `${path}; gpushed down || true`, true);
  for (let i = 1; i <= 12; i++) {
    const st = await run("Checking box state after the bounce", `${path}; (gpushed status || true)`, true);
    // Only the Status: line counts; the Plan price line also says "running".
    const s = boxState(st);
    if (s !== "destroying" && s !== "stopping" && s !== "running") break;
    if (i === 12) {
      throw new Error("`gpushed down` didn't remove the box; run it manually on the sandbox (luxor sandbox ssh) and retry.");
    }
    console.log("    Box still shows as running; waiting 10s before starting a fresh one...");
    await new Promise((r) => setTimeout(r, 10_000));
  }
  // `gpushed up` can exit 1 while the VM is still "pending" and then reach
  // "running" on its own a minute later; trust `gpushed status`, not the exit.
  try {
    await runLong("Starting a fresh GPU box", `${path}; gpushed up ${PLAN}`, 15);
  } catch (err) {
    console.log(`    ${(err as Error).message}; waiting for the box to finish booting...`);
    for (let i = 1; ; i++) {
      const st = boxState(await run("Checking the new box", `${path}; (gpushed status || true)`, true));
      if (st === "running") break;
      if (i >= 30 || (st !== "pending" && st !== "starting" && st !== "provisioning")) {
        throw new Error(`New GPU box never reached running (last state: ${st ?? "none"}); see ~/nearbox-step.log on the sandbox`);
      }
      await new Promise((r) => setTimeout(r, 10_000));
    }
  }
  await clearStaleHostKey(); // fresh box may reuse the old IP with a new host key
  if (!(await waitForSsh("Waiting for SSH after the bounce", 18))) {
    throw new Error("SSH on the GPU box still not answering after a bounce; try 'gpushed ssh' manually to inspect.");
  }
}
await runLong("Copying scripts to the GPU box", `${path}; gpushed cp ~/nearbox/scripts :`, 10);
const inner = `NEARBOX_REPO=${q(REPO)} NEARBOX_MODELS=${q(MODELS)} bash ~/scripts/gpu-setup.sh`;
await runLong("Installing Docent + pre-downloading the agent on the GPU box", `${path}; gpushed ssh ${q(inner)}`);
await run("Marking the box as provisioned", `touch ${PROVISIONED_MARKER}`, true);

// Nothing to copy back: the Docent agent runs as a service on the box, and
// the Docent CLI runs on your machine through the tunnel (forward.ts).
console.log(`
GPU box ready: Docent's agent is running there on port ${process.env.NEARBOX_AGENT_PORT ?? 38540}.
Next (nearbox up does this for you): open the tunnel and run docent locally.
`);
