import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Socket } from "bun";
import { getConnInfo, websocket } from "hono/bun";
import { createApp } from "../src/api";
import { insertSession, type SessionRow } from "../src/db";
import { MAX_PENDING } from "../../shared/socketWriter";
import { bearerMatches, MAX_RELAYS_PER_SESSION, relayAgent } from "../src/sshRelay";
import { fakeDeps } from "./helpers/apiHarness";

const MAC: SessionRow = {
  id: "dev-mac-notes", folder: "mac", project: "mac", repo: "notes", container: "", port_base: -1, status: "running", solo: 0,
  created_at: 0, last_active_at: 0, important: 0, agent: "claude", host: "mac", local_path: "/Users/o/notes", branch: "session/notes-1",
};
const VPS: SessionRow = {
  id: "dev-acme-web", folder: "acme", project: "portal", repo: "web", container: "dev-acme-web", port_base: 40100,
  status: "running", solo: 0, created_at: 0, last_active_at: 0, important: 0, agent: "claude",
};
const AUTH = { headers: { authorization: "Bearer t" } };

const waitFor = async (cond: () => boolean, ms = 5000) => {
  const end = Date.now() + ms;
  while (!cond()) { if (Date.now() > end) throw new Error("timed out"); await Bun.sleep(5); }
};
const bytes = (n: number, seed = n) => Uint8Array.from({ length: n }, (_, i) => (i * 31 + seed) & 0xff);
const concat = (...parts: Uint8Array[]) => {
  const out = new Uint8Array(parts.reduce((s, p) => s + p.length, 0));
  let at = 0; for (const p of parts) { out.set(p, at); at += p.length; }
  return out;
};

const cleanups: (() => void)[] = [];
const logged: string[] = [];
const log = console.log;
beforeEach(() => { logged.length = 0; console.log = (m: string) => { logged.push(m); }; });
afterEach(() => { for (const f of cleanups.splice(0).reverse()) f(); console.log = log; });

/** A fake ssh-agent on a unix socket: records connections and every byte, writes `greeting` when a client connects,
 *  then echoes what it reads (unless `paused`, which stops reading). Handles partial writes itself, so the test does not
 *  lean on the code under test. */
function fakeAgent(path: string, opts: { greeting?: Uint8Array; paused?: boolean } = {}) {
  const chunks: Uint8Array[] = [];
  const out = new Map<Socket<undefined>, Uint8Array>();
  const sockets: Socket<undefined>[] = [];
  const state = { connections: 0, closes: 0 };
  const pump = (s: Socket<undefined>) => {
    const b = out.get(s); if (!b) return;
    const n = s.write(b);
    if (n >= b.length) out.delete(s); else out.set(s, b.subarray(Math.max(n, 0)));
  };
  const send = (s: Socket<undefined>, d: Uint8Array) => { const prev = out.get(s); out.set(s, prev ? concat(prev, d) : d.slice()); pump(s); };
  const server = Bun.listen({
    unix: path,
    socket: {
      open(s) { state.connections++; sockets.push(s); if (opts.paused) s.pause(); if (opts.greeting) send(s, opts.greeting); },
      data(s, d) { chunks.push(new Uint8Array(d)); send(s, d); },
      drain: pump,
      close() { state.closes++; },
    },
  });
  cleanups.push(() => server.stop(true));
  return {
    state, sockets,
    get connections() { return state.connections; },
    received: () => concat(...chunks),
  };
}

function serve(extra: Parameters<typeof fakeDeps>[0] = {}) {
  const dir = mkdtempSync(join(tmpdir(), "relay-"));
  const sock = join(dir, "ssh-agent.sock");
  const sockPaths: string[] = [];
  const deps = fakeDeps({
    listenerToken: () => "t",
    sshAgents: { sockPathFor: (id: string) => { sockPaths.push(id); return sock; }, activate: async () => { throw new Error("unused"); }, kill: async () => {} },
    ...extra,
  });
  insertSession(deps.db, MAC); insertSession(deps.db, VPS);
  const server = Bun.serve({ port: 0, fetch: createApp(deps).fetch, websocket });
  cleanups.push(() => {
    server.stop(true);
    for (const d of [dir, deps.root, deps.dashboardDir!]) rmSync(d, { recursive: true, force: true });
  });
  return { sock, sockPaths, db: deps.db, url: (id: string) => `ws://127.0.0.1:${server.port}/api/sessions/${id}/ssh-agent` };
}

/** A client WebSocket (Bun's constructor takes headers, as the listener's will) that collects binary frames. */
function client(url: string, init: { headers?: Record<string, string> } = {}) {
  const ws = new WebSocket(url, init as never);
  ws.binaryType = "arraybuffer";
  const frames: Uint8Array[] = [];
  let closed: { code: number; reason: string } | null = null;
  const opened = new Promise<void>((resolve, reject) => { ws.onopen = () => resolve(); ws.onerror = () => reject(new Error("ws error")); });
  opened.catch(() => {}); // a refused upgrade is asserted through closed(); only an awaited `opened` should throw
  ws.onmessage = (e) => frames.push(new Uint8Array(e.data as ArrayBuffer));
  ws.onclose = (e) => { closed = { code: e.code, reason: e.reason }; };
  return { ws, opened, got: () => concat(...frames), closed: () => closed };
}
const closeOf = async (url: string, init: { headers?: Record<string, string> } = {}) => {
  const c = client(url, init);
  await waitFor(() => c.closed() !== null);
  return c.closed()!;
};

test("the relay carries agent bytes both ways unchanged", async () => {
  const s = serve();
  const block = bytes(300 * 1024, 7);
  const agent = fakeAgent(s.sock, { greeting: block });
  const c = client(s.url(MAC.id), AUTH);
  const inputs = [bytes(5), bytes(1), bytes(70_000)];
  await c.opened;
  for (const b of inputs) c.ws.send(b);
  await waitFor(() => agent.received().length === 70_006);
  expect(agent.received()).toEqual(concat(...inputs));
  await waitFor(() => c.got().length === block.length + 70_006);
  expect(c.got()).toEqual(concat(block, ...inputs));
  expect(s.sockPaths).toEqual([MAC.id]);
  expect(c.closed()).toBeNull();
  c.ws.close();
  await waitFor(() => logged.length === 2);
  // the session id, never the bytes
  expect(logged).toEqual(["ssh-agent relay dev-mac-notes: opened", "ssh-agent relay dev-mac-notes: closed (1000)"]);
});

test("without the listener token, with a wrong one, or from a container address the relay closes 1008 and the agent socket is never dialled", async () => {
  let remote = "127.0.0.1";
  const s = serve({ remoteAddr: () => remote });
  const agent = fakeAgent(s.sock);
  const url = s.url(MAC.id);
  expect(await closeOf(url, {})).toMatchObject({ code: 1008, reason: "unauthorized" });
  expect(await closeOf(url, { headers: { authorization: "Bearer x" } })).toMatchObject({ code: 1008, reason: "unauthorized" });
  expect(await closeOf(url, { headers: { authorization: "t" } })).toMatchObject({ code: 1008, reason: "unauthorized" });
  remote = "172.18.0.5";
  expect(await closeOf(url, AUTH)).toMatchObject({ code: 1008, reason: "the ssh-agent relay opens only from the dashboard's trusted devices, not from a container" });
  expect(agent.connections).toBe(0);
  expect(s.sockPaths).toEqual([]);
});

test("a VPS session or an unknown id is refused 1008", async () => {
  const s = serve();
  const agent = fakeAgent(s.sock);
  expect(await closeOf(s.url(VPS.id), AUTH)).toMatchObject({ code: 1008, reason: "dev-acme-web is not a Mac session" });
  expect(await closeOf(s.url("dev-none"), AUTH)).toMatchObject({ code: 1008, reason: "dev-none is not a Mac session" });
  expect(agent.connections).toBe(0);
});

test("with no token in devd the relay says the vault is locked", async () => {
  for (const listenerToken of [() => undefined, undefined]) {
    const s = serve({ listenerToken });
    const agent = fakeAgent(s.sock);
    expect(await closeOf(s.url(MAC.id), AUTH)).toMatchObject({ code: 1011, reason: "the listener token is unknown: unlock the vault" });
    expect(agent.connections).toBe(0);
  }
});

test("without an ssh-agent broker the relay closes 1011", async () => {
  const s = serve({ sshAgents: undefined });
  expect(await closeOf(s.url(MAC.id), AUTH)).toMatchObject({ code: 1011, reason: "ssh-agent broker is not configured" });
});

test("no active key closes 1011 and says to run srv", async () => {
  const s = serve(); // nothing listens at the socket path
  expect(await closeOf(s.url(MAC.id), AUTH)).toMatchObject({ code: 1011, reason: "no ssh key is active for this session: run srv first" });
});

// The production remoteAddr (index.ts) is getConnInfo, which knows the address only while the upgrade request is
// handled; in onOpen it is undefined. A constant stub would hide that.
test("the address is read in the upgrade (real getConnInfo) and a trusted Mac connects", async () => {
  const s = serve({ remoteAddr: (c) => { try { return getConnInfo(c).remote.address; } catch { return undefined; } } });
  const agent = fakeAgent(s.sock);
  const c = client(s.url(MAC.id), AUTH);
  await c.opened;
  c.ws.send(bytes(3));
  await waitFor(() => c.got().length === 3 || c.closed() !== null);
  expect(c.closed()).toBeNull();
  expect(agent.received()).toEqual(bytes(3));
  expect(c.got()).toEqual(bytes(3));
});

test("a ninth concurrent connection is refused 1013; closing one frees a slot", async () => {
  const s = serve();
  const agent = fakeAgent(s.sock);
  const open = [];
  for (let i = 0; i < MAX_RELAYS_PER_SESSION; i++) open.push(client(s.url(MAC.id), AUTH));
  await Promise.all(open.map((c) => c.opened));
  await waitFor(() => agent.connections === MAX_RELAYS_PER_SESSION);
  expect(await closeOf(s.url(MAC.id), AUTH)).toMatchObject({ code: 1013, reason: "too many ssh-agent connections" });
  expect(agent.connections).toBe(MAX_RELAYS_PER_SESSION);
  open[0]!.ws.close();
  await waitFor(() => agent.state.closes === 1);
  const next = client(s.url(MAC.id), AUTH);
  await next.opened;
  await waitFor(() => agent.connections === MAX_RELAYS_PER_SESSION + 1);
  expect(next.closed()).toBeNull();
});

test("the agent closing ends the WebSocket; the WebSocket closing ends the agent connection", async () => {
  const s = serve();
  const agent = fakeAgent(s.sock);
  const a = client(s.url(MAC.id), AUTH);
  await a.opened;
  await waitFor(() => agent.connections === 1);
  agent.sockets[0]!.end();
  await waitFor(() => a.closed() !== null);
  expect(a.closed()).toMatchObject({ code: 1000, reason: "the ssh-agent closed the connection" });

  const b = client(s.url(MAC.id), AUTH);
  await b.opened;
  await waitFor(() => agent.connections === 2);
  const closesBefore = agent.state.closes;
  b.ws.close();
  await waitFor(() => agent.state.closes === closesBefore + 1);
});

test("a text frame closes 1003 and ends the agent connection", async () => {
  const s = serve();
  const agent = fakeAgent(s.sock);
  const c = client(s.url(MAC.id), AUTH);
  await c.opened;
  await waitFor(() => agent.connections === 1);
  c.ws.send("hello");
  await waitFor(() => c.closed() !== null);
  expect(c.closed()).toMatchObject({ code: 1003, reason: "binary frames only" });
  await waitFor(() => agent.state.closes === 1);
  expect(agent.received().length).toBe(0);
});

test("an agent that stops reading closes the relay 1009 once more than the pending cap waits", async () => {
  const s = serve();
  const agent = fakeAgent(s.sock, { paused: true });
  const c = client(s.url(MAC.id), AUTH);
  await c.opened;
  await waitFor(() => agent.connections === 1);
  for (let i = 0; i < 48; i++) c.ws.send(bytes(64 * 1024, i)); // 3 MiB: more than any socket buffer plus the 1 MiB cap
  await waitFor(() => c.closed() !== null);
  expect(c.closed()).toMatchObject({ code: 1009, reason: "the agent is not reading" });
  agent.sockets[0]!.resume(); // a paused socket does not read, so it would never see the relay's end
  await waitFor(() => agent.state.closes === 1);
});

test("a dropped send to the listener closes both sides 1011 instead of losing agent bytes", async () => {
  const dir = mkdtempSync(join(tmpdir(), "relay-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const agent = fakeAgent(join(dir, "ssh-agent.sock"), { greeting: bytes(10) });
  const closes: [number, string][] = [];
  const warn = console.warn; const warned: string[] = [];
  console.warn = (m: string) => { warned.push(m); };
  try {
    relayAgent("dev-mac-notes", join(dir, "ssh-agent.sock"), { send: () => 0, bufferedAmount: () => 0, close: (code, reason) => { closes.push([code, reason]); } });
    await waitFor(() => closes.length > 0 && agent.state.closes === 1);
  } finally { console.warn = warn; }
  expect(closes).toEqual([[1011, "the listener is not reading"]]);
  expect(warned.join("\n")).toContain("dev-mac-notes");
});

test("agent bytes that would put more than the pending cap in the WebSocket's buffer close both sides 1011 instead of queueing", async () => {
  const dir = mkdtempSync(join(tmpdir(), "relay-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const agent = fakeAgent(join(dir, "ssh-agent.sock"), { greeting: bytes(10) });
  const closes: [number, string][] = [];
  const sent: number[] = [];
  const warn = console.warn; const warned: string[] = [];
  console.warn = (m: string) => { warned.push(m); };
  try {
    relayAgent("dev-mac-notes", join(dir, "ssh-agent.sock"), {
      send: (b) => { sent.push(b.length); return -1; }, bufferedAmount: () => MAX_PENDING - 9, close: (code, reason) => { closes.push([code, reason]); },
    });
    await waitFor(() => closes.length > 0 && agent.state.closes === 1);
  } finally { console.warn = warn; }
  expect(sent).toEqual([]);
  expect(closes).toEqual([[1011, "the listener is not reading"]]);
  expect(warned.join("\n")).toContain("dev-mac-notes");
});

test("frames sent before the agent connection is up reach the agent in order, as copies", async () => {
  const dir = mkdtempSync(join(tmpdir(), "relay-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const agent = fakeAgent(join(dir, "ssh-agent.sock"));
  const sent: Uint8Array[] = [];
  const relay = relayAgent("dev-mac-notes", join(dir, "ssh-agent.sock"), { send: (b) => { sent.push(new Uint8Array(b)); return b.length; }, bufferedAmount: () => 0, close: () => { throw new Error("must stay open"); } });
  const first = bytes(4);
  relay.message(first); // the connect is still pending: this is queued
  first.fill(0);
  relay.message(bytes(2));
  await waitFor(() => agent.received().length === 6);
  expect(agent.received()).toEqual(concat(bytes(4), bytes(2)));
  await waitFor(() => concat(...sent).length === 6);
  expect(concat(...sent)).toEqual(concat(bytes(4), bytes(2)));
  relay.closed();
  await waitFor(() => agent.state.closes === 1);
});

test("bearerMatches needs both sides and the exact Bearer form", () => {
  expect(bearerMatches("Bearer t", "t")).toBe(true);
  expect(bearerMatches("Bearer t", undefined)).toBe(false);
  expect(bearerMatches(undefined, "t")).toBe(false);
  expect(bearerMatches("Bearer ", "")).toBe(false);
  expect(bearerMatches("bearer t", "t")).toBe(false);
  expect(bearerMatches("Bearer tt", "t")).toBe(false);
});

test("a Mac row that is not running is refused 1008 and the agent socket is never dialled", async () => {
  const s = serve();
  const agent = fakeAgent(s.sock);
  s.db.run(`UPDATE sessions SET status='stopped' WHERE id=?`, [MAC.id]);
  expect(await closeOf(s.url(MAC.id), AUTH)).toMatchObject({ code: 1008, reason: "dev-mac-notes is not running" });
  expect(agent.connections).toBe(0);
});

test("a synchronous throw while setting up the relay closes 1011 with the message and frees the slot", async () => {
  let boom = true;
  const s = serve({
    sshAgents: { sockPathFor: () => { if (boom) throw new Error("no path for you"); return s.sock; }, activate: async () => { throw new Error("unused"); }, kill: async () => {} },
  });
  const agent = fakeAgent(s.sock);
  for (let i = 0; i < MAX_RELAYS_PER_SESSION + 1; i++) {
    expect(await closeOf(s.url(MAC.id), AUTH)).toMatchObject({ code: 1011, reason: "no path for you" });
  }
  boom = false;
  const ok = client(s.url(MAC.id), AUTH);
  await ok.opened;
  await waitFor(() => agent.connections === 1);
  expect(ok.closed()).toBeNull();
});
