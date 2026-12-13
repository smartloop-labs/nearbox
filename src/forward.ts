/**
 * "kubectl port-forward" for the Docent agent:
 *   laptop:38540 --luxor ssh -L--> sandbox:38540 --ssh -L--> GPU box:<agent port>
 *
 * Ensures the box and its agent are up, opens the sandbox->box hop in the
 * background on the sandbox, then holds the laptop->sandbox hop in this
 * terminal. In a second terminal, your local Docent uses the remote agent:
 *
 *   SMARTLOOP_API_URL=http://localhost:38540 docent
 *
 * Usage: npm run forward   (after npm run gpu has provisioned the box)
 */
import { LuxorSandbox, stdoutText } from "@luxorai/sandbox";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, openSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { resolveLuxorApiKey } from "./lib/auth.js";
import { keepSandboxAlive } from "./lib/keepalive.js";
import { SESSION_FILE } from "./lib/session-file.js";

const PORT = Number(process.env.NEARBOX_AGENT_PORT ?? 38540);
if (!existsSync(SESSION_FILE)) {
  console.error(`No ${SESSION_FILE} found. Run 'npm run deploy' first.`);
  process.exit(1);
}
const { sessionId } = JSON.parse(readFileSync(SESSION_FILE, "utf8"));

resolveLuxorApiKey();
const session = await new LuxorSandbox().get(sessionId);
await session.refresh();
if (session.state !== "RUNNING") {
  console.log(`==> Sandbox is ${session.state}; resuming (this can take a minute)...`);
  await session.resume();
}
await keepSandboxAlive(session);

async function run(label: string, cmd: string): Promise<string> {
  console.log(`\n==> ${label}`);
  const result = await session.exec("bash", { args: ["-lc", cmd] });
  const out = stdoutText(result);
  if (out.trim()) console.log(out.trim());
  if (result.exitCode !== 0) throw new Error(`${label} failed (exit ${result.exitCode})`);
  return out;
}

const path = `export PATH="$HOME/.local/bin:$HOME/.cargo/bin:/usr/local/bin:$PATH"`;

// 1. Box up (gpushed ssh auto-starts a stopped box) + agent running; read its port.
const portOut = await run(
  "Starting the box and its Docent agent",
  `${path}; gpushed ssh 'export PATH="$HOME/.local/bin:$HOME/.cargo/bin:$PATH"; ` +
    `docent agent status >/dev/null 2>&1 || SLP_PORT=${PORT} docent agent start; ` +
    `cat ~/.smartloop/server.port'`,
);
const boxPort = portOut.trim().split("\n").pop() ?? "";
if (!/^\d+$/.test(boxPort)) {
  throw new Error(`Could not read the agent port from the box (got '${boxPort}'). Run 'npm run gpu' first.`);
}
await run(
  "Agent health on the box",
  `${path}; gpushed ssh 'curl -sf http://127.0.0.1:${boxPort}/health'`,
);

// 2. Persistent sandbox -> box hop (only port 22 is open on the box, so SSH -L).
const tunnelCmd = [
  path,
  `if curl -sf --max-time 3 http://127.0.0.1:${PORT}/health >/dev/null; then echo tunnel-already-up; exit 0; fi`,
  // Stop the previous tunnel by its recorded pid. (A pkill -f pattern also
  // matched this very shell, whose command line contains it, and killed it.)
  // ~/.warp-forward.pid: a tunnel opened before the rename to nearbox.
  `for f in ~/.nearbox-forward.pid ~/.warp-forward.pid; do [ -f "$f" ] && { kill "$(cat "$f")" 2>/dev/null || true; rm -f "$f"; }; done; true`,
  `ip=$(gpushed status | grep -oE '([0-9]{1,3}\\.){3}[0-9]{1,3}' | head -1)`,
  `[ -n "$ip" ] || { echo 'no box IP in gpushed status'; exit 1; }`,
  `nohup ssh -N -L ${PORT}:127.0.0.1:${boxPort} -o ExitOnForwardFailure=yes -o ServerAliveInterval=30 -o StrictHostKeyChecking=accept-new -i ~/.gpushed/state/box_ssh_key boxuser@$ip > /tmp/nearbox-forward.log 2>&1 < /dev/null & echo $! > ~/.nearbox-forward.pid`,
  `for i in $(seq 1 15); do curl -sf --max-time 2 http://127.0.0.1:${PORT}/health >/dev/null && { echo tunnel-up; exit 0; }; sleep 2; done`,
  `cat /tmp/nearbox-forward.log; exit 1`,
].join("; ");
await run("Opening the sandbox -> box tunnel", tunnelCmd);

// 3. Laptop -> sandbox hop. --detach (used by `nearbox up` and the docent
// shim) leaves it running in the background and records its pid.
// ssh flags only pass through after the session id and a "--": with
// --session, or without "--", luxor rejects -N ("flag provided but not defined").
const sshArgs = ["sandbox", "ssh", sessionId, "--", "-N", "-L", `${PORT}:127.0.0.1:${PORT}`];
if (process.argv.includes("--detach")) {
  const stateDir = join(homedir(), ".config", "nearbox");
  mkdirSync(stateDir, { recursive: true });
  const pidFile = join(stateDir, "forward.pid");
  if (existsSync(pidFile)) {
    try { process.kill(Number(readFileSync(pidFile, "utf8")), "SIGTERM"); } catch { /* already gone */ }
  }
  const log = openSync(join(stateDir, "forward.log"), "a");
  const child = spawn("luxor", sshArgs, { detached: true, stdio: ["ignore", log, log] });
  child.unref();
  writeFileSync(pidFile, String(child.pid));
  for (let i = 0; i < 30; i++) {
    await new Promise((r) => setTimeout(r, 2_000));
    try {
      if ((await fetch(`http://127.0.0.1:${PORT}/health`)).ok) {
        console.log(`\nForward up in the background: localhost:${PORT} -> GPU box agent (pid ${child.pid}).`);
        process.exit(0);
      }
    } catch { /* not yet */ }
  }
  console.error(`Forward did not answer on localhost:${PORT}; see ${join(stateDir, "forward.log")}`);
  process.exit(1);
}

console.log(`
Forward is up to the sandbox; holding laptop:${PORT} -> sandbox:${PORT} here.
In another terminal, your local Docent now uses the GPU-backed agent:

  SMARTLOOP_API_URL=http://localhost:${PORT} docent

First time only (persists on the box's disk): /login, then /models and
enable your coding model — it downloads onto the box, not your laptop.
Ctrl-C here closes the forward; the agent keeps running on the box.
`);
const child = spawn("luxor", sshArgs, { stdio: "inherit" });
child.on("exit", (code) => process.exit(code ?? 0));
