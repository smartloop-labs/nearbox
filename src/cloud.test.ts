import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import { createProxy } from "./cloud.js";

// A stand-in for the sandbox's gate: answers only the agent token, and
// streams its reply in pieces (as the agent's SSE does).
function fakeSandbox(): Promise<{ url: string; seen: { auth?: string; path?: string; body?: string }; close: () => void }> {
  const seen: { auth?: string; path?: string; body?: string } = {};
  const server = http.createServer((req, res) => {
    seen.auth = req.headers.authorization;
    seen.path = req.url;
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      seen.body = body;
      if (req.headers.authorization !== "Bearer tok") {
        res.writeHead(401).end();
        return;
      }
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write("data: one\n\n");
      setTimeout(() => res.end("data: two\n\n"), 20);
    });
  });
  return new Promise((resolve) =>
    server.listen(0, "127.0.0.1", () =>
      resolve({ url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, seen, close: () => server.close() }),
    ),
  );
}

async function viaProxy(previewUrl: string, init: RequestInit & { path: string }): Promise<Response & { close: () => void }> {
  const proxy = createProxy({ preview_url: previewUrl, agent_token: "tok" });
  await new Promise<void>((r) => proxy.listen(0, "127.0.0.1", r));
  const port = (proxy.address() as AddressInfo).port;
  const res = await fetch(`http://127.0.0.1:${port}${init.path}`, init);
  return Object.assign(res, { close: () => proxy.close() });
}

test("the proxy sends the agent token in place of Docent's and streams the answer back", async () => {
  const sb = await fakeSandbox();
  const res = await viaProxy(sb.url, {
    path: "/v1/chat?x=1",
    method: "POST",
    headers: { authorization: "Bearer docent-own", "content-type": "application/json" },
    body: JSON.stringify({ q: "hi" }),
  });
  assert.equal(res.status, 200);
  assert.equal(await res.text(), "data: one\n\ndata: two\n\n");
  assert.equal(sb.seen.auth, "Bearer tok");
  assert.equal(sb.seen.path, "/v1/chat?x=1");
  assert.equal(sb.seen.body, '{"q":"hi"}');
  res.close();
  sb.close();
});

test("an unreachable sandbox answers 502 with a hint", async () => {
  const res = await viaProxy("http://127.0.0.1:1", { path: "/health" });
  assert.equal(res.status, 502);
  assert.match(((await res.json()) as { detail: string }).detail, /tapetum up/);
  res.close();
});
