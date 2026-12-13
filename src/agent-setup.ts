/**
 * Runs on your machine once the tunnel is up (localhost:PORT -> box agent):
 * download + enable NEARBOX_MODELS on the box (empty by default; normally you
 * pick models from your local docent's /models). No Smartloop sign-in: the
 * box's agent runs local models without one. Sign in from docent's /login
 * only if you want Smartloop's cloud features.
 *
 * Usage: npm run agent-setup   (nearbox up calls it)
 */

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
await enableModels();
