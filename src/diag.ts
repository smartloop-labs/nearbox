/**
 * the Luxor API (no SSH tunnel, no sandbox-gateway DNS):
 *   tail the setup log, `gpushed status`, and a short SSH probe of the GPU box.
 *
 * Usage: npm run diag
 */
import { LuxorSandbox, stdoutText, stderrText } from "@luxorai/sandbox";
import { existsSync, readFileSync } from "node:fs";
import { resolveLuxorApiKey } from "./lib/auth.js";
import { SESSION_FILE } from "./lib/session-file.js";

if (!existsSync(SESSION_FILE)) {
  console.error(`No ${SESSION_FILE} found. Run 'npm run deploy -- --sandbox-only' first.`);
  process.exit(1);
}
const { sessionId } = JSON.parse(readFileSync(SESSION_FILE, "utf8"));

resolveLuxorApiKey();
const session = await new LuxorSandbox().get(sessionId);
await session.refresh();
if (session.state !== "RUNNING") {
  console.error(`Sandbox is ${session.state}, not RUNNING — run 'npm run resume' first.`);
  process.exit(1);
}

const path = `export PATH="$HOME/.local/bin:$HOME/.cargo/bin:/usr/local/bin:$PATH"`;

async function run(label: string, cmd: string) {
  console.log(`\n==> ${label}`);
  const result = await session.exec("bash", { args: ["-lc", cmd] });
  const out = stdoutText(result);
  const err = stderrText(result);
  if (out.trim()) console.log(out.trim());
  if (err.trim()) console.log(`[stderr] ${err.trim()}`);
  console.log(`[exit ${result.exitCode}]`);
  return out;
}

await run("Sandbox state", `echo "${session.state} / ${session.id}"`);
await run(
  "Last setup step (~/nearbox-step.log + exit code)",
  "tail -20 ~/nearbox-step.log 2>/dev/null || echo '(no step log)'; echo \"last step exit: $(cat ~/nearbox-step.exit 2>/dev/null || echo none)\"",
);
const status = await run("gpushed status", `${path}; (gpushed status || true)`);
const ip = status.match(/\b(?:\d{1,3}\.){3}\d{1,3}\b/)?.[0];
if (ip) {
  // TCP + banner test with no ssh client: separates "network/egress problem"
  // from "SSH-layer problem" (host key, auth, sshd).
  await run(
    `TCP port 22 on the box (${ip}) — banner test`,
    `if timeout 8 bash -c "exec 3<>/dev/tcp/${ip}/22; head -1 <&3"; then echo tcp-ok; else echo "tcp-22 unreachable (exit $?) — sandbox egress or box firewall, not SSH"; fi`,
  );
  await run(
    "known_hosts entry for the box IP (stale key from a recycled IP?)",
    `ssh-keygen -F ${ip} || echo '(no entry — clean)'`,
  );
  await run(
    "Direct SSH with the box key (verbose)",
    `timeout 25 ssh -v -i ~/.gpushed/state/box_ssh_key -o BatchMode=yes -o StrictHostKeyChecking=accept-new -o ConnectTimeout=10 boxuser@${ip} 'echo direct-ssh-ok' 2>&1 | tail -30; echo "(ssh exit \${PIPESTATUS[0]})"`,
  );
}
await run(
  "SSH probe of the GPU box (20s timeout)",
  `${path}; timeout 20 gpushed ssh 'echo ssh-ok' 2>&1; ec=$?; [ $ec -eq 0 ] || echo "probe failed (exit $ec)"`,
);
console.log("\nDone. 'tcp-ok' + 'direct-ssh-ok' means the box is healthy; a host-key warning means run: ssh-keygen -R " + (ip ?? "<box-ip>") + " on the sandbox.");
