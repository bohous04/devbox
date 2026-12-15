import { afterEach, beforeEach, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ServerWebSocket } from "bun";
import { MAX_PENDING } from "../../shared/socketWriter";
import { RELAY_SOCK, SshRelay, relayUrl } from "../src/sshRelay";

const ID = "dev-mac-notes";

let root: string;
let relay: SshRelay;
let logs: string[];
let devd: ReturnType<typeof fakeDevd>;

// `onOpen`: runs with the socket once it is open.
function fakeDevd(o: { upgradeDelayMs?: number; closeWith?: [number, string]; onOpen?: (ws: ServerWebSocket<unknown>) => void } = {}) {
  const seen = { path: "", auth: "" as string | null, closes: [] as number[] };
  const server = Bun.serve({
    port: 0,
    async fetch(req, srv) {
      seen.path = new URL(req.url).pathname;
      seen.auth = req.headers.get("authorization");
      if (o.upgradeDelayMs) await Bun.sleep(o.upgradeDelayMs);
      return srv.upgrade(req) ? undefined : new Response("no", { status: 400 });
    },
    websocket: {
      open(ws) { o.onOpen?.(ws); if (o.closeWith) ws.close(...o.closeWith); },
      message(ws, m) { ws.send(m); },
      close(_ws, code) { seen.closes.push(code); },
    },
  });
  return {
    url: `http://127.0.0.1:${server.port}`, stop: () => server.stop(true), closes: seen.closes,
    get path() { return seen.path; }, get auth() { return seen.auth; },
  };
}

async function client(path: string) {
  const got: number[] = [];
  const state = { closed: false };
  const sock = await Bun.connect({
    unix: path,
    socket: {
      data(_s, d) { got.push(...d); },
      close() { state.closed = true; },
    },
  });
  return { write: (b: Uint8Array) => sock.write(b), got: () => got, state, end: () => sock.end(), pause: () => sock.pause() };
}

async function waitFor(cond: () => boolean) {
  for (let i = 0; i < 200 && !cond(); i++) await Bun.sleep(10);
  expect(cond()).toBe(true);
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "relay-"));
  mkdirSync(join(root, ID), { mode: 0o700 });
  logs = [];
  devd = fakeDevd();
  relay = new SshRelay({ sessionsDir: root, token: "t", log: (m) => logs.push(m) });
});
afterEach(() => {
  for (const id of relay.ids()) relay.close(id);
  devd.stop();
  rmSync(root, { recursive: true, force: true });
});

test("open makes a 0600 socket in the session dir and carries bytes to devd's relay route with the listener token", async () => {
  relay.open(ID, devd.url);
  expect(statSync(relay.sockPath(ID)).mode & 0o777).toBe(0o600);
  expect(relay.sockPath(ID)).toBe(join(root, ID, RELAY_SOCK));
  const c = await client(relay.sockPath(ID));
  c.write(new Uint8Array([0, 0, 0, 1, 11]));
  await waitFor(() => c.got().length === 5);
  expect(c.got()).toEqual([0, 0, 0, 1, 11]);
  expect([devd.path, devd.auth]).toEqual([`/api/sessions/${ID}/ssh-agent`, "Bearer t"]);
});

test("bytes the client sends before the WebSocket is open are not lost", async () => {
  devd.stop();
  devd = fakeDevd({ upgradeDelayMs: 200 });
  relay.open(ID, devd.url);
  const c = await client(relay.sockPath(ID));
  c.write(new Uint8Array([1, 2]));
  c.write(new Uint8Array([3]));
  c.write(new Uint8Array([4, 5]));
  await waitFor(() => c.got().length === 5);
  expect(c.got()).toEqual([1, 2, 3, 4, 5]);
});

test("devd closing the WebSocket ends the client connection and logs the reason", async () => {
  devd.stop();
  devd = fakeDevd({ closeWith: [1011, "no ssh key is active for this session: run srv first"] });
  relay.open(ID, devd.url);
  const c = await client(relay.sockPath(ID));
  await waitFor(() => c.state.closed);
  expect(logs).toContain(`ssh relay of ${ID} closed by devd: 1011 no ssh key is active for this session: run srv first`);
});

test("a refused upgrade is logged and ends the client connection, without a retry", async () => {
  devd.stop();
  let requests = 0;
  const refuser = Bun.serve({ port: 0, fetch: () => { requests++; return new Response("no", { status: 401 }); } });
  try {
    relay.open(ID, `http://127.0.0.1:${refuser.port}`);
    const c = await client(relay.sockPath(ID));
    await waitFor(() => c.state.closed);
    expect(logs.some((l) => l.startsWith(`ssh relay of ${ID} closed by devd: 1002`) || l.startsWith(`ssh relay of ${ID} closed by devd: 1006`))).toBe(true);
    // The ssh client sees its connection end and may connect again; the relay itself never redials.
    await Bun.sleep(200);
    expect(requests).toBe(1);
  } finally { refuser.stop(true); }
});

test("a socket path longer than macOS allows is refused before anything is created", () => {
  const sessionsDir = join(root, "x".repeat(104 - (root.length + 3 + ID.length + RELAY_SOCK.length)));
  const long = new SshRelay({ sessionsDir, token: "t", log: (m) => logs.push(m) });
  expect(Buffer.byteLength(long.sockPath(ID))).toBe(104);
  expect(() => long.open(ID, devd.url)).toThrow(expect.objectContaining({ status: 409, code: "socket-path-too-long" }));
  expect(existsSync(long.sockPath(ID))).toBe(false);
  expect(existsSync(sessionsDir)).toBe(false);
});

test("a devd URL that is not http(s) is a bad request and creates nothing", () => {
  expect(() => relay.open(ID, "ftp://devd.example")).toThrow(expect.objectContaining({ status: 400, code: "bad-request" }));
  expect(existsSync(relay.sockPath(ID))).toBe(false);
});

test("a missing session dir is refused", () => {
  expect(() => relay.open("dev-mac-other", devd.url)).toThrow(expect.objectContaining({ status: 500, code: "fs-failed" }));
});

test("a stale socket file is replaced; a regular file at that path is refused and kept", async () => {
  const path = relay.sockPath(ID);
  // A socket file with no listener, as a killed listener process leaves it.
  const killed = Bun.spawn([process.execPath, "-e", `require("net").createServer().listen(process.argv[1], () => console.log("up")); setInterval(() => {}, 1000)`, path], { stdout: "pipe" });
  await killed.stdout.getReader().read();
  killed.kill("SIGKILL");
  await killed.exited;
  expect(existsSync(path)).toBe(true);
  relay.open(ID, devd.url);
  const c = await client(path);
  c.write(new Uint8Array([9]));
  await waitFor(() => c.got().length === 1);
  relay.close(ID);

  writeFileSync(path, "x");
  expect(() => relay.open(ID, devd.url)).toThrow(expect.objectContaining({ status: 500, code: "fs-failed" }));
  expect(readFileSync(path, "utf8")).toBe("x");
});

test("open is idempotent while open", () => {
  relay.open(ID, devd.url);
  relay.open(ID, devd.url);
  expect(relay.ids()).toEqual([ID]);
});

test("close stops accepting and removes the socket; close of an unknown id is a no-op", async () => {
  relay.open(ID, devd.url);
  const c = await client(relay.sockPath(ID));
  const path = relay.sockPath(ID);
  relay.close(ID);
  expect(existsSync(path)).toBe(false);
  expect(relay.ids()).toEqual([]);
  await waitFor(() => c.state.closed);
  await expect(client(path)).rejects.toThrow();
  expect(() => relay.close("dev-unknown")).not.toThrow();
});

test("relayUrl maps http to ws and https to wss and keeps a base path", () => {
  expect(relayUrl("http://100.64.0.1:4300", "dev-mac-notes")).toBe("ws://100.64.0.1:4300/api/sessions/dev-mac-notes/ssh-agent");
  expect(relayUrl("https://devd.example/", "dev-mac-notes")).toBe("wss://devd.example/api/sessions/dev-mac-notes/ssh-agent");
  expect(relayUrl("https://devd.example/base/", "dev-mac-notes")).toBe("wss://devd.example/base/api/sessions/dev-mac-notes/ssh-agent");
});

test("a session dir that is not mode 0700 is refused and nothing is created in it", () => {
  chmodSync(join(root, ID), 0o755);
  expect(() => relay.open(ID, devd.url)).toThrow(expect.objectContaining({ status: 500, code: "fs-failed", message: expect.stringContaining("not 700") }));
  expect(existsSync(relay.sockPath(ID))).toBe(false);
});

test("a session dir owned by someone else is refused", () => {
  const uid = process.getuid!;
  process.getuid = () => uid.call(process) + 1;
  try {
    expect(() => relay.open(ID, devd.url)).toThrow(expect.objectContaining({ status: 500, code: "fs-failed", message: expect.stringContaining("not owned by this user") }));
  } finally { process.getuid = uid; }
  expect(existsSync(relay.sockPath(ID))).toBe(false);
});

test("a text frame from devd is logged with the session id before the connection ends", async () => {
  devd.stop();
  const textServer = Bun.serve({
    port: 0,
    fetch: (req, srv) => (srv.upgrade(req) ? undefined : new Response("no", { status: 400 })),
    websocket: { open(ws) { ws.send("hello"); }, message() {} },
  });
  try {
    relay.open(ID, `http://127.0.0.1:${textServer.port}`);
    const c = await client(relay.sockPath(ID));
    await waitFor(() => c.state.closed);
    expect(logs.some((l) => l.startsWith(`ssh relay of ${ID}: devd sent a text frame`))).toBe(true);
  } finally { textServer.stop(true); }
});

// devd closes 1000 only when the session's ssh-agent closed the connection under a client still using it (the agent
// stopped or was replaced, or it dropped a bad message): the client finishing first ends the relay before that close.
test("devd's 1000 close is a warning with its reason: the ssh run lost its agent", async () => {
  devd.stop();
  devd = fakeDevd({ closeWith: [1000, "the ssh-agent closed the connection"] });
  relay.open(ID, devd.url);
  const c = await client(relay.sockPath(ID));
  await waitFor(() => c.state.closed);
  expect(logs).toEqual([`ssh relay of ${ID} closed by devd: 1000 the ssh-agent closed the connection`]);
});

test("the ssh client closing its socket closes the WebSocket to devd", async () => {
  relay.open(ID, devd.url);
  const c = await client(relay.sockPath(ID));
  c.write(new Uint8Array([1]));
  await waitFor(() => c.got().length === 1);
  c.end();
  await waitFor(() => devd.closes.length === 1);
  expect(logs).toEqual([]);
});

test("an ssh client that stops reading ends the relay once more than the pending cap waits for it", async () => {
  devd.stop();
  // 3 MiB: more than any socket buffer plus the 1 MiB cap.
  devd = fakeDevd({ onOpen: (ws) => { for (let i = 0; i < 48; i++) ws.send(new Uint8Array(64 * 1024)); } });
  relay.open(ID, devd.url);
  const c = await client(relay.sockPath(ID));
  c.pause();
  await waitFor(() => devd.closes.length === 1);
  expect(logs).toContain(`ssh relay of ${ID}: the ssh client is not reading; closing the connection`);
});

/** A WebSocket that never connects anywhere: the test opens it and sets how much it holds unsent. */
class HeldWS extends EventTarget {
  static last: HeldWS | null = null;
  readyState = 0;
  bufferedAmount = 0;
  binaryType = "";
  closed = false;
  constructor(_url: string, _init: unknown) { super(); HeldWS.last = this; }
  send(d: Uint8Array) { this.bufferedAmount += d.length; }
  close() { this.closed = true; }
  open() { this.readyState = 1; this.dispatchEvent(new Event("open")); }
}

/** Writes 64 KiB chunks until more than `total` bytes went into the socket or it closed; the socket may take a chunk in part. */
async function writeOver(c: Awaited<ReturnType<typeof client>>, total: number) {
  let sent = 0;
  while (sent <= total && !c.state.closed) { sent += Math.max(c.write(new Uint8Array(64 * 1024)), 0); await Bun.sleep(1); }
}

test("devd that stops reading ends the relay once more than the pending cap waits for it", async () => {
  const held = new SshRelay({ sessionsDir: root, token: "t", WS: HeldWS as unknown as typeof WebSocket, log: (m) => logs.push(m) });
  held.open(ID, devd.url);
  try {
    const c = await client(held.sockPath(ID));
    await waitFor(() => HeldWS.last !== null);
    HeldWS.last!.open();
    await writeOver(c, MAX_PENDING);
    await waitFor(() => c.state.closed);
    expect(HeldWS.last!.closed).toBe(true);
    expect(HeldWS.last!.bufferedAmount).toBeLessThanOrEqual(MAX_PENDING);
    expect(logs).toEqual([`ssh relay of ${ID}: devd is not reading, and more than ${MAX_PENDING} bytes wait for it; closing the connection`]);
  } finally { held.close(ID); HeldWS.last = null; }
});

test("bytes waiting for the WebSocket to open are capped too", async () => {
  const held = new SshRelay({ sessionsDir: root, token: "t", WS: HeldWS as unknown as typeof WebSocket, log: (m) => logs.push(m) });
  held.open(ID, devd.url);
  try {
    const c = await client(held.sockPath(ID));
    await writeOver(c, MAX_PENDING);
    await waitFor(() => c.state.closed);
    expect(HeldWS.last!.closed).toBe(true);
    expect(logs).toEqual([`ssh relay of ${ID}: the connection to devd is still opening, and more than ${MAX_PENDING} bytes wait for it; closing the connection`]);
  } finally { held.close(ID); HeldWS.last = null; }
});
