/**
 * Runs on your machine once the tunnel is up (localhost:PORT -> box agent):
 *   1. Smartloop sign-in for the box's agent, by code (same flow as Docent's
 *      /login): open the link, confirm the code. Stored on the box's disk, so
 *      this is once per box. gpushed uses the same Smartloop account.
 *   2. Optional: download + enable NEARBOX_MODELS on the box (empty by default;
 *      normally you pick models from your local docent's /models).
 *
 * Usage: npm run agent-setup   (nearbox up / nearbox login call it)
 */
import { spawn } from "node:child_process";

const PORT = Number(process.env.NEARBOX_AGENT_PORT ?? 38540);
const API = `http://127.0.0.1:${PORT}/v1`;
const MODELS = (process.env.NEARBOX_MODELS ?? "").split(/\s+/).filter(Boolean);

async function json(path: string, init?: RequestInit): Promise<any> {
  const res = await fetch(`${API}${path}`, {
    ...init,
    headers: { "content-type": "application/json", ...(init?.headers ?? {}) },
  });
  if (!res.ok) throw new Error(`${init?.method ?? "GET"} ${path}: HTTP ${res.status} ${await res.text()}`);
  return res.json();
}

function openBrowser(url: string): void {
  const cmd = process.platform === "darwin" ? "open" : process.platform === "win32" ? "start" : "xdg-open";
  try {
    spawn(cmd, [url], { stdio: "ignore", detached: true }).on("error", () => {}).unref();
  } catch { /* the URL is printed anyway */ }
}

async function signIn(): Promise<void> {
  const status = await json("/auth/status");
  if (status.authenticated && status.user?.email) {
    console.log(`==> Smartloop: box agent signed in as ${status.user.email}`);
    return;
  }
  console.log("==> Smartloop: signing the box's agent in (once per box)");
  const started = await json("/auth/device", { method: "POST", body: JSON.stringify({ client_id: "docent-code" }) });
  const code: string = started.user_code;
  const url: string = started.verification_uri_complete ?? started.verification_uri;
  console.log(`\n    Open ${url}\n    and confirm the code ${code}  (the same account you use for gpushed)\n`);
  openBrowser(url);
  const deadline = Date.now() + ((started.expires_in ?? 600) + 10) * 1000;
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 2_000));
    let st: any;
    try { st = await json("/auth/device"); } catch { continue; }
    if (st.user_code && st.user_code !== code) throw new Error("Sign-in was replaced by another one; run 'nearbox login' again.");
    if (st.status === "pending") continue;
    if (st.status === "approved") {
      const who = (await json("/auth/status")).user?.email ?? "your account";
      console.log(`    signed in as ${who}`);
      return;
    }
    throw new Error(`Sign-in ${st.status ?? "ended"}${st.message ? `: ${st.message}` : ""}; run 'nearbox login' again.`);
  }
  throw new Error("Timed out waiting for the code to be approved; run 'nearbox login' again.");
}

/** Download `model` through the agent (`POST /v1/init`, an SSE stream), as
 *  Docent's /models does; progress every 5%. Resolves on model_ready/done. */
async function download(model: string, projectId: string): Promise<void> {
  const res = await fetch(`${API}/init`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model_name: model, project_id: projectId }),
  });
  if (!res.ok || !res.body) throw new Error(`POST /init: HTTP ${res.status} ${await res.text()}`);
  const files = new Map<string, [number, number]>();
  let event = "", buf = "", lastPct = -5;
  const decoder = new TextDecoder();
  for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
    buf += decoder.decode(chunk, { stream: true });
    let i;
    while ((i = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, i).trim();
      buf = buf.slice(i + 1);
      if (!line) { event = ""; continue; }
      if (line.startsWith("event:")) { event = line.slice(6).trim(); continue; }
      if (!line.startsWith("data:")) continue;
      let d: any;
      try { d = JSON.parse(line.slice(5)); } catch { continue; }
      if (event === "error" || d.status === "error") throw new Error(d.message ?? "download failed");
      if (event === "cancelled" || d.status === "cancelled") throw new Error(d.message ?? "download cancelled");
      if (typeof d.downloaded === "number" && typeof d.total === "number" && d.total > 0) {
        files.set(d.filename ?? "", [d.downloaded, d.total]);
        let done = 0, total = 0;
        for (const [fd, ft] of files.values()) { done += fd; total += ft; }
        const pct = Math.floor((done / total) * 100);
        if (pct >= lastPct + 5) {
          lastPct = pct;
          console.log(`    … downloading ${model} ${pct}% (${(done / 2 ** 30).toFixed(1)}/${(total / 2 ** 30).toFixed(1)} GB) on the box`);
        }
      }
      if (d.status === "model_ready") return;
    }
  }
}

async function enableModels(): Promise<void> {
  if (!MODELS.length) return;
  const { projects } = await json("/projects");
  const ids: string[] = (projects ?? []).map((p: { id: string }) => p.id);
  if (!ids.length) { console.log("NOTE: the box agent has no projects yet; enable models from docent's /models"); return; }
  for (const m of MODELS) {
    try {
      console.log(`==> Model ${m}: downloading on the box`);
      await download(m, ids[0]);
      let ok = 0, lastErr = "";
      for (const id of ids) {
        try {
          await json(`/projects/${id}/models/${encodeURIComponent(m)}`, { method: "PATCH", body: JSON.stringify({ enabled: true }) });
          ok++;
        } catch (err) { lastErr = (err as Error).message; }
      }
      console.log(ok ? `==> Model ${m}: ready, enabled in ${ok} project(s)` : `NOTE: couldn't enable ${m}: ${lastErr}`);
    } catch (err) {
      console.log(`NOTE: couldn't enable ${m}: ${(err as Error).message}`);
    }
  }
}

try {
  await fetch(`http://127.0.0.1:${PORT}/health`);
} catch {
  console.error(`No agent on localhost:${PORT}. Run 'nearbox forward --detach' (or 'nearbox up') first.`);
  process.exit(1);
}
await signIn();
await enableModels();
