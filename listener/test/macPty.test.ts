import { expect, test } from "bun:test";
import { loadListenerConfig } from "../src/config";
import { ptyArgv, ptyHandlers } from "../src/macPty";
import { createListener } from "../src/server";
import { frame } from "../../shared/ptyFrame";
import type { Actions } from "../src/actions";

const cfg = loadListenerConfig({ DEVBOX_LISTENER_TOKEN: "t" }, "/nonexistent", "/Users/o");
const lcfg = { token: "secret", host: "127.0.0.1", port: 7777, mappings: [], mac: cfg.mac };

function fakeProc() {
  const writes: Uint8Array[] = [];
  const calls = { end: 0, kill: 0, argv: [] as string[], env: {} as Record<string, string | undefined> };
  let push!: (b: Uint8Array) => void; let finish!: () => void; let exit!: () => void;
  const stdout = new ReadableStream<Uint8Array>({ start(c) { push = (b) => c.enqueue(b); finish = () => c.close(); } });
  const exited = new Promise<void>((r) => { exit = r; });
  const spawn = ((argv: string[], o: { env: Record<string, string | undefined> }) => {
    calls.argv = argv; calls.env = o.env;
    return { stdin: { write: (b: Uint8Array) => { writes.push(b); }, flush() {}, end: () => { calls.end++; } }, stdout, exited, kill: () => { calls.kill++; } };
  }) as unknown as typeof Bun.spawn;
  return { spawn, writes, calls, push, finish, exit };
}
function fakeWs(data: unknown) {
  const sent: string[] = []; const closed: number[] = [];
  return { ws: { data, send: (s: string) => { sent.push(s); }, close: () => { closed.push(1); } } as never, sent, closed };
}
const tick = () => new Promise((r) => setTimeout(r, 5));

test("ptyArgv groups onto <id> on the devbox socket through devbox-pty", () => {
  expect(ptyArgv(cfg.mac, "/r", "dev-mac-notes", "web-dev-mac-notes-1")).toEqual(["/usr/bin/python3", "/r/image/devbox-pty",
    "/opt/homebrew/bin/tmux", "-u", "-L", "devbox", "new-session", "-t", "dev-mac-notes", "-s", "web-dev-mac-notes-1", ";", "set-option", "destroy-unattached", "on"]);
});

test("input and resize become devbox-pty frames in order; output goes back as text", async () => {
  const f = fakeProc();
  const h = ptyHandlers({ cfg: cfg.mac, repoRoot: "/r", spawn: f.spawn, hasSession: async () => true });
  const { ws, sent } = fakeWs({ tmux: "dev-mac-notes", name: "web-dev-mac-notes-1", cols: 80, rows: 24 });
  h.websocket.open(ws);
  h.websocket.message(ws, '{"t":"r","cols":100,"rows":30}');
  h.websocket.message(ws, '{"t":"i","d":"ls\\r"}');
  h.websocket.message(ws, "not json");
  expect(f.writes).toEqual([frame("r", "80,24"), frame("r", "100,30"), frame("i", "ls\r")]);
  expect(f.calls.env.TERM).toBe("xterm-256color");
  const bytes = new TextEncoder().encode("žluť");
  f.push(bytes.slice(0, 1)); f.push(bytes.slice(1)); // a multi-byte char split across chunks stays whole
  await tick();
  expect(sent.join("")).toBe("žluť");
});

test("the upgrade needs the token, a valid name and a live <id>", async () => {
  let live = true; const upgrades: unknown[] = [];
  const h = ptyHandlers({ cfg: cfg.mac, repoRoot: "/r", hasSession: async () => live });
  const app = createListener(lcfg, {} as Actions, { run: async () => ({ code: 0, stdout: "", stderr: "" }), pty: h });
  const server = { upgrade: (_r: Request, o: { data: unknown }) => { upgrades.push(o.data); return true; } };
  const get = (path: string, auth = true) => app.fetch(new Request(`http://x${path}`, { headers: auth ? { authorization: "Bearer secret" } : {} }), server);
  expect((await get("/sessions/dev-a/pty?name=web-dev-a-1", false)).status).toBe(401);
  expect((await get("/sessions/dev-a/pty?name=x")).status).toBe(400);
  expect((await get("/sessions/dev-a/pty?name=web-dev-a-1&cols=abc")).status).toBe(400);
  live = false;
  const missing = await get("/sessions/dev-a/pty?name=web-dev-a-1");
  expect(missing.status).toBe(404);
  expect(((await missing.json()) as { code: string }).code).toBe("unknown-session");
  live = true;
  expect(await get("/sessions/dev-a/pty?name=web-dev-a-1&cols=120&rows=40")).toBeUndefined();
  expect(upgrades).toEqual([{ tmux: "dev-a", name: "web-dev-a-1", cols: 120, rows: 40 }]);
});

test("closing the socket closes stdin and kills the process", async () => {
  const f = fakeProc();
  const h = ptyHandlers({ cfg: cfg.mac, repoRoot: "/r", spawn: f.spawn, hasSession: async () => true });
  const { ws, closed } = fakeWs({ tmux: "dev-a", name: "web-dev-a-1", cols: 80, rows: 24 });
  h.websocket.open(ws);
  h.websocket.close(ws);
  f.exit(); await tick();
  expect([f.calls.end, f.calls.kill]).toEqual([1, 1]);
  h.websocket.message(ws, '{"t":"i","d":"x"}');
  expect(f.writes).toEqual([frame("r", "80,24")]);
  expect(closed.length).toBe(1); // the exit also closes the socket, harmlessly
});

test("the process exiting closes the socket", async () => {
  const f = fakeProc();
  const h = ptyHandlers({ cfg: cfg.mac, repoRoot: "/r", spawn: f.spawn, hasSession: async () => true });
  const { ws, closed } = fakeWs({ tmux: "dev-a", name: "web-dev-a-1", cols: 80, rows: 24 });
  h.websocket.open(ws);
  f.exit(); await tick();
  expect(closed.length).toBe(1);
});
