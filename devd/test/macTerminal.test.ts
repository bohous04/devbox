import { afterAll, beforeAll, expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { getConnInfo, websocket } from "hono/bun";
import { createApp } from "../src/api";
import { insertSession, type SessionRow } from "../src/db";
import { MacOfflineError } from "../src/macHost";
import { macPtyFor } from "../src/macPty";
import type { SpawnPty } from "../src/terminal";
import { fakeDeps } from "./helpers/apiHarness";

const MAC_ROW: SessionRow = {
  id: "dev-mac-notes", folder: "mac", project: "mac", repo: "notes", container: "", port_base: -1, status: "running", solo: 0,
  created_at: 0, last_active_at: 0, important: 0, agent: "claude", host: "mac", local_path: "/Users/o/notes", branch: "session/notes-1",
};
const VPS_ROW: SessionRow = {
  id: "dev-acme-web", folder: "acme", project: "portal", repo: "web", container: "dev-acme-web", port_base: 40100,
  status: "running", solo: 0, created_at: 0, last_active_at: 0, important: 0, agent: "claude",
};

const waitFor = async (cond: () => boolean, ms = 3000) => {
  const end = Date.now() + ms;
  while (!cond()) { if (Date.now() > end) throw new Error("timed out"); await Bun.sleep(10); }
};

// Fake Mac listener: records what the upgrade carried and every text frame, answers with output.
const got: string[] = [];
let upgradeAuth: string | null = null, upgradeUrl = "";
let listener: ReturnType<typeof Bun.serve>;
// Every server here binds 127.0.0.1, the address its clients dial. Bun's default bind is the IPv6 wildcard, next to
// which another process (a parallel test run) may still bind 127.0.0.1 on the same port and take the connections:
// the client then gets that server's HTTP answer and closes 1002 "Expected 101 status code".
beforeAll(() => {
  listener = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    fetch(req, server) {
      upgradeAuth = req.headers.get("authorization"); upgradeUrl = req.url;
      return server.upgrade(req, { data: {} }) ? undefined : new Response("no", { status: 426 });
    },
    websocket: {
      open(ws) { ws.send("hello from tmux"); },
      message(ws, m) { got.push(String(m)); },
    },
  });
});
afterAll(() => { listener.stop(true); });

const open = (id: string, name: string, c: number, r: number) =>
  ({ url: `ws://127.0.0.1:${listener.port}/sessions/${id}/pty?name=${name}&cols=${c}&rows=${r}`, headers: { authorization: "Bearer t" } });

test("keys and resize travel as JSON, output comes back to the sink, close ends the bridge", async () => {
  got.length = 0;
  const pty = macPtyFor(open)("dev-mac-notes")("", "web-dev-mac-notes-1", "ignored", 80, 24);
  const out: string[] = []; let exited = false;
  pty.onData((d) => out.push(d)); pty.onExit(() => { exited = true; });
  pty.write("ls\r"); pty.resize(100, 30); // before the upgrade finished: queued
  await waitFor(() => got.length === 2);
  expect(got).toEqual(['{"t":"i","d":"ls\\r"}', '{"t":"r","cols":100,"rows":30}']);
  expect(upgradeAuth).toBe("Bearer t");
  expect(upgradeUrl).toContain("name=web-dev-mac-notes-1&cols=80&rows=24");
  await waitFor(() => out.join("") === "hello from tmux");
  pty.kill();
  await waitFor(() => exited);
});

test("a listener that is not configured is refused with the reason", () => {
  expect(() => macPtyFor(() => null)("dev-mac-notes")("", "web-x-1", "main", 80, 24)).toThrow("not configured");
});

function serve(extra: Parameters<typeof fakeDeps>[0] = {}) {
  const deps = fakeDeps(extra);
  insertSession(deps.db, MAC_ROW); insertSession(deps.db, VPS_ROW);
  const app = createApp(deps);
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: app.fetch, websocket });
  return { deps, server, stop() { server.stop(true); rmSync(deps.root, { recursive: true, force: true }); rmSync(deps.dashboardDir!, { recursive: true, force: true }); } };
}
const closeOf = (url: string) => new Promise<{ code: number; reason: string; msgs: string[] }>((resolve) => {
  const ws = new WebSocket(url); const msgs: string[] = [];
  ws.onmessage = (e) => msgs.push(String(e.data));
  ws.onclose = (e) => resolve({ code: e.code, reason: e.reason, msgs });
  setTimeout(() => { ws.close(); }, 1500);
});
const online = { requireOnline() {} } as never;

test("the terminal route proxies a Mac session to the listener and refuses extra tmux windows", async () => {
  got.length = 0;
  const copyCancels: string[] = [];
  const warn = console.warn; const warned: string[] = [];
  console.warn = (m: string) => { warned.push(m); };
  const s = serve({
    mac: online, macPty: macPtyFor(open),
    listener: { ...fakeDeps().listener, macCopyModeCancel: async (id, name) => { copyCancels.push(`${id}/${name}`); throw new Error("listener returned 500: tmux-failed"); } },
  });
  try {
    const refused = await closeOf(`ws://127.0.0.1:${s.server.port}/api/sessions/dev-mac-notes/terminal?tmux=main-2`);
    expect(refused).toMatchObject({ code: 1008, reason: "Extra tmux windows is not available for Mac sessions" });

    const ws = new WebSocket(`ws://127.0.0.1:${s.server.port}/api/sessions/dev-mac-notes/terminal`);
    const out: string[] = [];
    ws.onmessage = (e) => out.push(String(e.data));
    await new Promise((r) => { ws.onopen = r; });
    ws.send(JSON.stringify({ t: "unlock" }));
    ws.send(JSON.stringify({ t: "i", d: "pwd\r" }));
    await waitFor(() => got.some((g) => g.includes("pwd")));
    expect(got).toContain('{"t":"i","d":"pwd\\r"}');
    expect(upgradeUrl).toMatch(/\/sessions\/dev-mac-notes\/pty\?name=web-dev-mac-notes-\d+&cols=80&rows=24/);
    await waitFor(() => out.join("") === "hello from tmux");
    // a failed copy-mode cancel (not in a mode) is logged, not surfaced as a terminal error
    ws.send(JSON.stringify({ t: "b" }));
    await waitFor(() => copyCancels.length === 1);
    expect(copyCancels[0]).toMatch(/^dev-mac-notes\/web-dev-mac-notes-\d+$/);
    expect(ws.readyState).toBe(WebSocket.OPEN);
    expect(warned).toHaveLength(1);
    ws.close();
  } finally { console.warn = warn; s.stop(); }
});

test("a Mac terminal while the Mac is offline closes 1011 with the reason", async () => {
  const s = serve({
    mac: { requireOnline() { throw new MacOfflineError("the Mac is offline"); } } as never,
    macPty: () => { throw new Error("must not spawn"); },
  });
  try {
    const r = await closeOf(`ws://127.0.0.1:${s.server.port}/api/sessions/dev-mac-notes/terminal`);
    expect(r.code).toBe(1011);
    expect(r.reason).toContain("offline");
  } finally { s.stop(); }
});

test("a VPS terminal still uses d.spawnPty with its container", async () => {
  const calls: unknown[][] = [];
  const spawnPty: SpawnPty = (...a) => { calls.push(a); return { onData() {}, onExit() {}, write() {}, resize() {}, kill() {} }; };
  const s = serve({ spawnPty, mac: online, macPty: () => { throw new Error("VPS must not use the Mac proxy"); } });
  try {
    const ws = new WebSocket(`ws://127.0.0.1:${s.server.port}/api/sessions/dev-acme-web/terminal`);
    await new Promise((r) => { ws.onopen = r; });
    await waitFor(() => calls.length === 1);
    expect(calls[0]!.slice(0, 2)).toEqual(["dev-acme-web", expect.stringMatching(/^web-dev-acme-web-/)]);
    expect(calls[0]![2]).toBe("main");
    ws.close();
  } finally { s.stop(); }
});

test("a Mac terminal from a container address is refused and the listener is never dialled", async () => {
  let dialled = false;
  const s = serve({
    remoteAddr: () => "172.18.0.5", mac: online,
    macPty: () => { dialled = true; throw new Error("must not dial the Mac"); },
  });
  try {
    const r = await closeOf(`ws://127.0.0.1:${s.server.port}/api/sessions/dev-mac-notes/terminal`);
    expect(r).toMatchObject({ code: 1008, reason: "a Mac session's terminal opens only from the dashboard or a trusted device" });
    expect(dialled).toBe(false);
  } finally { s.stop(); }
});

test("a VPS terminal from a container address still opens", async () => {
  const calls: unknown[][] = [];
  const spawnPty: SpawnPty = (...a) => { calls.push(a); return { onData() {}, onExit() {}, write() {}, resize() {}, kill() {} }; };
  const s = serve({ remoteAddr: () => "172.18.0.5", spawnPty, mac: online, macPty: () => { throw new Error("VPS must not use the Mac proxy"); } });
  try {
    const ws = new WebSocket(`ws://127.0.0.1:${s.server.port}/api/sessions/dev-acme-web/terminal`);
    await new Promise((r) => { ws.onopen = r; });
    await waitFor(() => calls.length === 1);
    expect(calls[0]![0]).toBe("dev-acme-web");
    ws.close();
  } finally { s.stop(); }
});

// The production remoteAddr (index.ts) is getConnInfo, which knows the address only while the upgrade request is
// handled; in onOpen it is undefined. A constant stub would hide that.
test("a Mac terminal from a trusted device opens when the address comes from the real getConnInfo", async () => {
  got.length = 0;
  const s = serve({
    remoteAddr: (c) => { try { return getConnInfo(c).remote.address; } catch { return undefined; } },
    mac: online, macPty: macPtyFor(open),
  });
  try {
    const ws = new WebSocket(`ws://127.0.0.1:${s.server.port}/api/sessions/dev-mac-notes/terminal`);
    const out: string[] = [];
    let closed: { code: number; reason: string } | null = null;
    ws.onmessage = (e) => out.push(String(e.data));
    ws.onclose = (e) => { closed = { code: e.code, reason: e.reason }; };
    await waitFor(() => out.join("") === "hello from tmux" || closed !== null);
    expect(closed).toBeNull();
    expect(out.join("")).toBe("hello from tmux");
    ws.close();
  } finally { s.stop(); }
});
