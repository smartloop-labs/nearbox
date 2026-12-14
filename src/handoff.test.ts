import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync, mkdirSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createProxy } from "./cloud.js";
import { ConversationSync, type Turn, cloudDown, lineCount, realDocent, turnOf } from "./handoff.js";

const enc = (v: unknown) => new TextEncoder().encode(JSON.stringify(v));

test("a chat names its conversation; anything else doesn't", () => {
  const dir = "/Users/me/app/.docent/conversations";
  assert.deepEqual(turnOf("/v1/chat/completions", enc({ session_id: "s1", conversation_dir: dir })), { session: "s1", dir });
  assert.equal(turnOf("/v1/projects", enc({ session_id: "s1", conversation_dir: dir })), null);
  assert.equal(turnOf("/v1/chat/completions", enc({ session_id: "../x", conversation_dir: dir })), null);
  assert.equal(turnOf("/v1/chat/completions", enc({ session_id: "s1", conversation_dir: "/etc" })), null);
  assert.equal(turnOf("/v1/chat/completions", enc({ session_id: "s1", conversation_dir: "/a/../.docent/conversations" })), null);
  assert.equal(turnOf("/v1/chat/completions", new TextEncoder().encode("{not json")), null);
  assert.equal(lineCount('{"a":1}\n{"b":2}\n\n'), 2);
});

function folder(): Turn {
  const root = mkdtempSync(join(tmpdir(), "tapetum-conv-"));
  return { session: "s1", dir: join(root, "app", ".docent", "conversations") };
}

test("after a turn the cloud's copy comes home, unless ours went further", async () => {
  const t = folder();
  let cloud = "a\nb\n";
  const sync = new ConversationSync(async (method) => {
    assert.equal(method, "GET");
    return new Response(cloud, { status: 200 });
  });
  await sync.after(t);
  assert.equal(readFileSync(join(t.dir, "s1.jsonl"), "utf8"), "a\nb\n");
  writeFileSync(join(t.dir, "s1.jsonl"), "a\nb\nc\n");
  cloud = "a\nb\n"; // shorter than ours: ours stays
  await sync.after(t);
  assert.equal(readFileSync(join(t.dir, "s1.jsonl"), "utf8"), "a\nb\nc\n");
});

test("before a turn ours goes to the cloud once, and again only when it grew", async () => {
  const t = folder();
  const sent: string[] = [];
  const sync = new ConversationSync(async (method, _path, body) => {
    assert.equal(method, "PUT");
    sent.push(body ?? "");
    return new Response("{}", { status: 200 });
  });
  await sync.before(t); // nothing here yet: nothing sent
  mkdirSync(t.dir, { recursive: true });
  writeFileSync(join(t.dir, "s1.jsonl"), "a\n");
  await sync.before(t);
  await sync.before(t);
  writeFileSync(join(t.dir, "s1.jsonl"), "a\nb\n"); // went on locally
  await sync.before(t);
  assert.deepEqual(sent, ["a\n", "a\nb\n"]);
});

test("the shim's docent path is read back as written", () => {
  const dir = mkdtempSync(join(tmpdir(), "tapetum-env-"));
  writeFileSync(join(dir, "docent.env"), "TAPETUM_DIR=/x\nREAL_DOCENT=/opt/My\\ Apps/docent\nTAPETUM_AGENT_PORT=38540\n");
  assert.equal(realDocent(dir), "/opt/My Apps/docent");
  assert.equal(cloudDown(503), true);
  assert.equal(cloudDown(500), false);
});

// ------------------------------------------------------------------ proxy

function serve(handler: http.RequestListener): Promise<{ port: number; close: () => void }> {
  return new Promise((resolve) => {
    const s = http.createServer(handler).listen(0, "127.0.0.1", () =>
      resolve({ port: (s.address() as AddressInfo).port, close: () => s.close() }),
    );
  });
}

async function viaProxy(cloudPort: number, localPort: number | null, said: string[], turns: string[]) {
  const proxy = createProxy(
    { preview_url: `http://127.0.0.1:${cloudPort}`, agent_token: "tok" },
    {
      say: (l) => said.push(l),
      sync: { before: async (t) => void turns.push(`before ${t.session}`), after: async (t) => void turns.push(`after ${t.session}`) },
      localEngine: async () => localPort,
    },
  );
  await new Promise<void>((r) => proxy.listen(0, "127.0.0.1", () => r()));
  const port = (proxy.address() as AddressInfo).port;
  const chat = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
    method: "POST",
    headers: { authorization: "Bearer docent-own", "content-type": "application/json" },
    body: JSON.stringify({ session_id: "s1", conversation_dir: "/w/app/.docent/conversations" }),
  });
  const text = await chat.text();
  proxy.close();
  return { status: chat.status, text };
}

test("the proxy sends a chat to the cloud with the agent token, copying the conversation around it", async () => {
  let auth = "";
  const cloud = await serve((req, res) => {
    auth = String(req.headers.authorization);
    req.resume();
    req.on("end", () => res.end("from cloud"));
  });
  const said: string[] = [];
  const turns: string[] = [];
  const r = await viaProxy(cloud.port, null, said, turns);
  cloud.close();
  assert.deepEqual(r, { status: 200, text: "from cloud" });
  assert.equal(auth, "Bearer tok");
  await new Promise((r) => setTimeout(r, 50));
  assert.deepEqual(turns, ["before s1", "after s1"]);
});

test("a cloud that doesn't answer hands the chat to the local engine, with docent's own headers", async () => {
  let localAuth = "";
  let localBody = "";
  const local = await serve((req, res) => {
    localAuth = String(req.headers.authorization);
    req.on("data", (c) => (localBody += c));
    req.on("end", () => res.end("from local"));
  });
  const gateway = await serve((_req, res) => {
    res.writeHead(503);
    res.end("paused");
  });
  const said: string[] = [];
  let r = await viaProxy(gateway.port, local.port, said, []);
  assert.deepEqual(r, { status: 200, text: "from local" });
  assert.equal(localAuth, "Bearer docent-own");
  assert.match(localBody, /"session_id":"s1"/);
  assert.match(said[0], /handed off to your local engine/);

  gateway.close();
  // Nothing listening at all: the same.
  r = await viaProxy(gateway.port, local.port, said, []);
  assert.equal(r.text, "from local");

  // No local engine either: a 502 saying so.
  r = await viaProxy(gateway.port, null, said, []);
  assert.equal(r.status, 502);
  assert.match(r.text, /no local engine/);
  local.close();
});
