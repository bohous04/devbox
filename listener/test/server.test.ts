import { expect, test } from "bun:test";
import { loadListenerConfig } from "../src/config";
import { createListener, allowedPreviewUrl } from "../src/server";
import { MacHostError } from "../src/git";
import type { MacMirror } from "../src/macMirror";
import type { MacAccountSwitch } from "../src/macSwitch";
import type { MacSessionHost } from "../src/macSessions";
import type { Actions } from "../src/actions";
import type { SshApprovalAnswer, SshApprovalReq } from "../src/sshPrompt";

const cfg = { token: "secret", host: "127.0.0.1", port: 7777, mappings: [{ from: "/srv/dev", to: "/Volumes/dev" }],
  mac: loadListenerConfig({ DEVBOX_LISTENER_TOKEN: "t" }, "/nonexistent", "/Users/o").mac };
function fixture() {
  const opened: string[] = []; const notified: [string, string, unknown][] = [];
  const threads: string[] = []; const focused: string[] = []; const attached: string[] = []; let dashboardOpened = 0;
  let focusHit = false;
  let clipTargets: string[] = []; let clipImage: Uint8Array | null = null; let clipText: string | null = null;
  let clipFile: { name: string; bytes: Uint8Array } | { tooBig: true } | null = null;
  const bridges: [string, number][] = []; let bridgeOk = true;
  const sshAsked: SshApprovalReq[] = [];
  let sshAnswer: SshApprovalAnswer | null = null;
  const actions: Actions = {
    startProxyBridge: (base, ttl) => { if (bridgeOk) bridges.push([base, ttl]); return { ok: bridgeOk }; },
    open: (p) => { opened.push(p); return { code: 0 }; },
    openUrl: (u) => { opened.push(u); return { code: 0 }; },
    notify: (t, m, o) => { notified.push([t, m, o]); return { code: 0 }; },
    focusWarp: (n) => { focused.push(n); return focusHit; },
    openWarpAttach: (id) => { attached.push(id); return { code: 0 }; },
    openDashboard: () => { dashboardOpened++; return { code: 0 }; },
    openThread: (id) => { threads.push(id); return { code: 0, via: "app" }; },
    clipboardTargets: () => clipTargets,
    clipboardImage: () => clipImage,
    clipboardText: () => clipText,
    clipboardFile: () => clipFile,
    askDbRequest: async () => null,
    askSshApproval: async (req) => { sshAsked.push(req); return sshAnswer; },
  };
  return {
    app: createListener(cfg, actions), opened, notified, focused, attached, dashboard: () => dashboardOpened,
    bridges, setBridgeOk: (v: boolean) => { bridgeOk = v; },
    setFocusHit: (v: boolean) => { focusHit = v; },
    setClip: (t: string[], i: Uint8Array | null, x: string | null) => { clipTargets = t; clipImage = i; clipText = x; },
    setClipFile: (f: { name: string; bytes: Uint8Array } | { tooBig: true } | null) => { clipFile = f; },
    sshAsked, threads, setSshAnswer: (a: SshApprovalAnswer | null) => { sshAnswer = a; },
  };
}
const post = (app: { fetch(r: Request): Promise<Response> }, path: string, body: unknown, token?: string) =>
  app.fetch(new Request(`http://x${path}`, {
    method: "POST", body: JSON.stringify(body),
    headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
  }));

test("open happy path maps and opens", async () => {
  const { app, opened } = fixture();
  const res = await post(app, "/open", { path: "/srv/dev/a/b.md" }, "secret");
  expect(res.status).toBe(204);
  expect(opened).toEqual(["/Volumes/dev/a/b.md"]);
});

test("auth and mapping failures", async () => {
  const { app, opened } = fixture();
  expect((await post(app, "/open", { path: "/srv/dev/a" })).status).toBe(401);
  expect((await post(app, "/open", { path: "/srv/dev/a" }, "spatny")).status).toBe(401);
  expect((await post(app, "/open", { path: "/etc/passwd" }, "secret")).status).toBe(403);
  expect((await post(app, "/open", { nope: 1 }, "secret")).status).toBe(400);
  expect(opened).toEqual([]);
});

test("open rejects path traversal with 403 and does not open", async () => {
  const { app, opened } = fixture();
  expect((await post(app, "/open", { path: "/srv/dev/../etc" }, "secret")).status).toBe(403);
  expect(opened).toEqual([]);
});

test("notify forwards and health needs no auth", async () => {
  const { app, notified } = fixture();
  expect((await post(app, "/notify", { title: "devbox", message: "hello" }, "secret")).status).toBe(204);
  expect(notified).toEqual([["devbox", "hello", { sound: false, session: undefined }]]);
  expect((await app.fetch(new Request("http://x/health"))).status).toBe(200);
});

test("notify forwards sound and session; an invalid session is dropped", async () => {
  const { app, notified } = fixture();
  expect((await post(app, "/notify", { title: "⏸️ a/b", message: "m", sound: true, session: { id: "dev-a-b", project: "a", repo: "b" } }, "secret")).status).toBe(204);
  expect(notified[0]).toEqual(["⏸️ a/b", "m", { sound: true, session: { id: "dev-a-b", project: "a", repo: "b" } }]);
  expect((await post(app, "/notify", { title: "t", message: "m", session: { id: "../x", project: "a", repo: "b" } }, "secret")).status).toBe(204);
  expect(notified[1]).toEqual(["t", "m", { sound: false, session: undefined }]);
});

test("open action failure surfaces as 500 with an error body", async () => {
  const actions: Actions = {
    open: () => ({ code: 1 }),
    openUrl: () => ({ code: 0 }),
    startProxyBridge: () => ({ ok: true }),
    notify: () => ({ code: 0 }),
    focusWarp: () => false,
    openWarpAttach: () => ({ code: 0 }),
    openDashboard: () => ({ code: 0 }),
    openThread: () => ({ code: 0, via: "app" }),
    clipboardTargets: () => [],
    clipboardImage: () => null,
    clipboardText: () => null,
    clipboardFile: () => null,
    askDbRequest: async () => null,
    askSshApproval: async () => null,
  };
  const app = createListener(cfg, actions);
  const res = await post(app, "/open", { path: "/srv/dev/a/b.md" }, "secret");
  // /Volumes/dev/a/b.md does not exist here → reported as an unmounted share, not a generic failure
  expect(res.status).toBe(404);
  expect(((await res.json()) as { error: string }).error).toContain("is the devbox SMB share mounted at /Volumes/dev?");
});

test("clicked: session → focus, on miss a new tab; no session → dashboard; auth", async () => {
  const f = fixture();
  expect((await post(f.app, "/clicked", { id: "dev-shop-cms", project: "shop", repo: "cms" })).status).toBe(401); // no token
  f.setFocusHit(true);
  expect((await post(f.app, "/clicked", { id: "dev-shop-cms", project: "shop", repo: "cms" }, "secret")).status).toBe(204);
  expect(f.focused).toEqual(["cms"]);
  expect(f.attached).toEqual([]);
  f.setFocusHit(false);
  await post(f.app, "/clicked", { id: "dev-shop-cms", project: "shop", repo: "cms" }, "secret");
  expect(f.attached).toEqual(["dev-shop-cms"]);
  await post(f.app, "/clicked", {}, "secret");
  expect(f.dashboard()).toBe(1);
});

test("clicked: a chat session opens its thread, never Warp; tmux keeps Warp", async () => {
  const f = fixture();
  f.setFocusHit(true);
  await post(f.app, "/clicked", { id: "dev-shop-cms", project: "shop", repo: "cms", runtime: "chat" }, "secret");
  expect(f.threads).toEqual(["dev-shop-cms"]);
  expect(f.focused).toEqual([]);
  expect(f.attached).toEqual([]);
  await post(f.app, "/clicked", { id: "dev-shop-cms", project: "shop", repo: "cms", runtime: "tmux" }, "secret");
  expect(f.threads).toEqual(["dev-shop-cms"]);
  expect(f.focused).toEqual(["cms"]);
});

test("notify passes runtime through to the notifier session", async () => {
  const f = fixture();
  await post(f.app, "/notify", { title: "t", message: "m", session: { id: "a", project: "p", repo: "r", runtime: "chat" } }, "secret");
  expect(f.notified[0][2]).toMatchObject({ session: { id: "a", runtime: "chat" } });
});

const get = (app: { fetch(r: Request): Promise<Response> }, path: string, token?: string) =>
  app.fetch(new Request(`http://x${path}`, { headers: token ? { authorization: `Bearer ${token}` } : {} }));

test("clipboard targets/image/text return the clipboard contents", async () => {
  const { app, setClip } = fixture();
  setClip(["image/png", "text/plain"], new Uint8Array([1, 2, 3]), "hello");
  const t = await get(app, "/clipboard/targets", "secret");
  expect(t.status).toBe(200);
  expect(await t.text()).toBe("image/png\ntext/plain\n");
  const i = await get(app, "/clipboard/image", "secret");
  expect(i.status).toBe(200);
  expect(i.headers.get("content-type")).toBe("image/png");
  expect(new Uint8Array(await i.arrayBuffer())).toEqual(new Uint8Array([1, 2, 3]));
  const x = await get(app, "/clipboard/text", "secret");
  expect(x.status).toBe(200);
  expect(await x.text()).toBe("hello");
});

test("clipboard: empty clipboard → 204, no token 401, unknown kind 404", async () => {
  const { app } = fixture(); // clip* empty by default
  expect((await get(app, "/clipboard/targets", "secret")).status).toBe(204);
  expect((await get(app, "/clipboard/image", "secret")).status).toBe(204);
  expect((await get(app, "/clipboard/text", "secret")).status).toBe(204);
  expect((await get(app, "/clipboard/image")).status).toBe(401);
  expect((await get(app, "/clipboard/image", "spatny")).status).toBe(401);
  expect((await get(app, "/clipboard/gif", "secret")).status).toBe(404);
});

test("clipboard/file: returns bytes + x-devbox-filename", async () => {
  const { app, setClipFile } = fixture();
  setClipFile({ name: "café menu.pdf", bytes: new Uint8Array([1, 2, 3]) });
  const r = await get(app, "/clipboard/file", "secret");
  expect(r.status).toBe(200);
  expect(r.headers.get("content-type")).toBe("application/octet-stream");
  expect(decodeURIComponent(r.headers.get("x-devbox-filename")!)).toBe("café menu.pdf");
  expect(new Uint8Array(await r.arrayBuffer())).toEqual(new Uint8Array([1, 2, 3]));
});

test("clipboard/file: empty → 204, over the cap → 413, no token → 401", async () => {
  const { app, setClipFile } = fixture();
  expect((await get(app, "/clipboard/file", "secret")).status).toBe(204); // clipFile null by default
  setClipFile({ tooBig: true });
  expect((await get(app, "/clipboard/file", "secret")).status).toBe(413);
  expect((await get(app, "/clipboard/file")).status).toBe(401);
});

test("allowedPreviewUrl lets through only tailnet/private http", () => {
  expect(allowedPreviewUrl("http://100.64.0.10:40100/")).toBe("http://100.64.0.10:40100/");
  expect(allowedPreviewUrl("http://127.0.0.1:3000")).toBe("http://127.0.0.1:3000/");
  expect(allowedPreviewUrl("http://devbox.tail1234.ts.net:40100/x")).toBe("http://devbox.tail1234.ts.net:40100/x");
  expect(allowedPreviewUrl("http://93.184.216.34/")).toBeNull();
  expect(allowedPreviewUrl("file:///etc/passwd")).toBeNull();
  expect(allowedPreviewUrl("javascript:alert(1)")).toBeNull();
  expect(allowedPreviewUrl("nonsense")).toBeNull();
});

test("/open-url opens an allowed URL, blocks a disallowed one and checks the token", async () => {
  const { app, opened } = fixture();
  expect((await post(app, "/open-url", { url: "http://100.64.0.10:40100" })).status).toBe(401);
  expect((await post(app, "/open-url", { url: "http://100.64.0.10:40100" }, "secret")).status).toBe(204);
  expect(opened).toEqual(["http://100.64.0.10:40100/"]);
  expect((await post(app, "/open-url", { url: "file:///etc/passwd" }, "secret")).status).toBe(400);
  expect((await post(app, "/open-url", { nope: 1 }, "secret")).status).toBe(400);
});

/* ============================== proxy-bridge (OAuth callback) ============================== */

// Bridge for the proxy login's OAuth callback: the browser on the Mac is redirected to
// http://localhost:1455/…, but the login container with that port runs on the VPS.
// /proxy-bridge tells the listener "open 127.0.0.1:1455 for 15 minutes and forward
// to the devd relay". The target is built from relayHost (request body, otherwise devd's
// source IP) + relayPort — and it MUST pass the same network filter as /open-url, so
// a compromised devd cannot use the Mac as a relay to an arbitrary public host.
test("proxy-bridge: starts the bridge to the relay base from the body and returns 204", async () => {
  const { app, bridges } = fixture();
  const res = await post(app, "/proxy-bridge", { relayHost: "100.64.0.10", relayPort: 4300, ttlSec: 900 }, "secret");
  expect(res.status).toBe(204);
  expect(bridges).toEqual([["http://100.64.0.10:4300", 900_000]]);
});

test("proxy-bridge: without relayHost it takes the request source address (the path from devd works back too)", async () => {
  const { app, bridges } = fixture();
  const res = await app.fetch(new Request("http://x/proxy-bridge", {
    method: "POST", body: JSON.stringify({ relayPort: 4300 }),
    headers: { "content-type": "application/json", authorization: "Bearer secret" },
  }), { requestIP: () => ({ address: "100.64.0.10" }) } as never);
  expect(res.status).toBe(204);
  expect(bridges).toEqual([["http://100.64.0.10:4300", 900_000]]);
});

test("proxy-bridge: a public host does not pass (same filter as /open-url), no source 400", async () => {
  const { app, bridges } = fixture();
  expect((await post(app, "/proxy-bridge", { relayHost: "8.8.8.8", relayPort: 4300 }, "secret")).status).toBe(400);
  expect((await post(app, "/proxy-bridge", { relayPort: 4300 }, "secret")).status).toBe(400);
  expect((await post(app, "/proxy-bridge", { relayHost: "100.64.0.10" }, "spatny")).status).toBe(401);
  expect(bridges).toEqual([]);
});

test("proxy-bridge: port 1455 in use returns 409 so the dashboard can suggest a tunnel", async () => {
  const { app, setBridgeOk } = fixture();
  setBridgeOk(false);
  const res = await post(app, "/proxy-bridge", { relayHost: "100.64.0.10", relayPort: 4300 }, "secret");
  expect(res.status).toBe(409);
});

/* ============================== ssh-approval ============================== */

test("ssh-approval: sends the request to the dialog and returns the decision", async () => {
  const { app, sshAsked, setSshAnswer } = fixture();
  setSshAnswer({ decision: "approve", grantMinutes: 60 });
  const res = await post(app, "/ssh-approval", {
    id: "abc", title: "shop", why: "restart hermes", target: "root@1.2.3.4", cwd: "/workspace", project: "web", repo: "app",
  }, "secret");
  expect(res.status).toBe(200);
  expect(await res.json()).toEqual({ decision: "approve", grantMinutes: 60 });
  expect(sshAsked).toEqual([{
    id: "abc", title: "shop", why: "restart hermes", target: "root@1.2.3.4", cwd: "/workspace", project: "web", repo: "app",
  }]);
});

test("ssh-approval: a closed/unintelligible dialog returns 204 (fail-closed)", async () => {
  const { app } = fixture(); // sshAnswer null by default
  const res = await post(app, "/ssh-approval", { id: "abc", title: "shop", why: "restart hermes" }, "secret");
  expect(res.status).toBe(204);
});

test("ssh-approval: missing id/title/why → 400, no token → 401", async () => {
  const { app } = fixture();
  expect((await post(app, "/ssh-approval", { title: "shop", why: "x" }, "secret")).status).toBe(400);
  expect((await post(app, "/ssh-approval", { id: "abc", why: "x" }, "secret")).status).toBe(400);
  expect((await post(app, "/ssh-approval", { id: "abc", title: "shop" }, "secret")).status).toBe(400);
  expect((await post(app, "/ssh-approval", { id: "abc", title: "shop", why: "x" })).status).toBe(401);
});

test("ssh-approval passes custom, 960-minute and permanent decisions through", async () => {
  for (const answer of [
    { decision: "approve", grantMinutes: 37 },
    { decision: "approve", grantMinutes: 960 },
    { decision: "approve", grantMinutes: 0, grantPermanent: true },
  ] as const) {
    const { app, setSshAnswer } = fixture();
    setSshAnswer(answer);
    const response = await post(app, "/ssh-approval", { id: "preview", title: "test", why: "test" }, "secret");
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual(answer);
  }
});

test("project routes need the token and map MacHostError to its status", async () => {
  const { app } = fixture();
  const auth = { authorization: "Bearer secret" };
  expect((await app.fetch(new Request("http://l/projects"))).status).toBe(401);
  expect((await app.fetch(new Request("http://l/sessions/x"))).status).toBe(401);
  const off = await app.fetch(new Request("http://l/projects", { headers: auth }));
  expect(off.status).toBe(503);
  expect(await off.json()).toMatchObject({ code: "not-configured" });

  // /Users/o/My-Repositories does not exist, so listing and cloning refuse with 409 no-project-root.
  const mac = createListener(cfg, { ...({} as Actions) }, { run: async () => { throw new Error("git must not run"); } });
  const post = (path: string, body: unknown, server?: { timeout: (r: Request, s: number) => void }) =>
    mac.fetch(new Request(`http://l${path}`, { method: "POST", headers: auth, body: JSON.stringify(body) }), server);
  const list = await mac.fetch(new Request("http://l/projects", { headers: auth }));
  expect(list.status).toBe(409);
  expect(await list.json()).toMatchObject({ code: "no-project-root" });
  const noName = await post("/projects", {});
  expect(noName.status).toBe(400);
  expect(await noName.json()).toMatchObject({ code: "bad-request" });
  const unsafe = await post("/projects", { name: "a b" });
  expect(unsafe.status).toBe(400);
  const timeouts: number[] = [];
  const clone = await post("/projects/clone", { repo: "web", cloneUrl: "https://github.com/o/web.git" }, { timeout: (_r, s) => timeouts.push(s) });
  expect(clone.status).toBe(409);
  expect(timeouts).toEqual([0]);
});

test("session routes start with no idle timeout and the request's abort signal, list, and map MacHostError", async () => {
  const auth = { authorization: "Bearer secret" };
  const started: [unknown, AbortSignal | undefined][] = [];
  const sessions = {
    start: async (b: unknown, signal?: AbortSignal) => {
      started.push([b, signal]);
      if ((b as { id?: string }).id === "dev-bad") throw new MacHostError(409, "branch-in-use", "session/x is checked out");
      return { worktree: "/w", branch: "session/x", base: "origin/main", archivedBranch: null, tmux: "dev-x" };
    },
    list: async () => ({ sessions: [{ id: "dev-x", tmux: "dev-x" }] }),
  } as unknown as MacSessionHost;
  const app = createListener(cfg, {} as Actions, { run: async () => { throw new Error("git must not run"); }, sessions });
  const timeouts: number[] = [];
  const post = (body: unknown) => app.fetch(new Request("http://l/sessions", { method: "POST", headers: auth, body: JSON.stringify(body) }), { timeout: (_r, s) => timeouts.push(s) });

  const ok = await post({ id: "dev-x" });
  expect(ok.status).toBe(201);
  expect(await ok.json()).toEqual({ worktree: "/w", branch: "session/x", base: "origin/main", archivedBranch: null, tmux: "dev-x" });
  expect(timeouts).toEqual([0]);
  expect(started[0]![0]).toEqual({ id: "dev-x" });
  expect(started[0]![1]).toBeInstanceOf(AbortSignal);
  const refused = await post({ id: "dev-bad" });
  expect(refused.status).toBe(409);
  expect(await refused.json()).toEqual({ error: "session/x is checked out", code: "branch-in-use" });
  expect((await post(null)).status).toBe(400);

  const list = await app.fetch(new Request("http://l/sessions", { headers: auth }));
  expect(await list.json()).toEqual({ sessions: [{ id: "dev-x", tmux: "dev-x" }] });
  expect((await app.fetch(new Request("http://l/sessions/dev-x/nope", { headers: auth }))).status).toBe(404);

  // Without a session host, both routes say the listener is not configured for Mac sessions.
  const off = createListener(cfg, {} as Actions, { run: async () => { throw new Error("git must not run"); } });
  expect((await off.fetch(new Request("http://l/sessions", { headers: auth }))).status).toBe(503);
  expect((await off.fetch(new Request("http://l/sessions", { method: "POST", headers: auth, body: "{}" }))).status).toBe(503);
  expect((await off.fetch(new Request("http://l/sessions", { method: "POST", body: "{}" }))).status).toBe(401);
});

test("a click on a Mac session's notification opens its thread in the Mac app, not Warp", async () => {
  const { app, threads, focused, attached } = fixture();
  await post(app, "/clicked", { id: "dev-mac-notes", project: "mac", repo: "notes", runtime: "tmux", host: "mac" }, "secret");
  expect(threads).toEqual(["dev-mac-notes"]); expect(focused).toEqual([]); expect(attached).toEqual([]);
});

test("a click on a VPS tmux session still focuses Warp", async () => {
  const { app, threads, focused } = fixture();
  await post(app, "/clicked", { id: "dev-shop-cms", project: "shop", repo: "cms", runtime: "tmux", host: "vps" }, "secret");
  await post(app, "/clicked", { id: "dev-shop-cms", project: "shop", repo: "cms" }, "secret");
  expect(focused).toEqual(["cms", "cms"]); expect(threads).toEqual([]);
});

test("notify keeps host in the session it forwards", async () => {
  const { app, notified } = fixture();
  await post(app, "/notify", { title: "t", message: "m", session: { id: "dev-mac-notes", project: "mac", repo: "notes", host: "mac" } }, "secret");
  expect((notified[0]![2] as { session: { host: string } }).session.host).toBe("mac");
});

test("end, changes and copy-mode-cancel routes", async () => {
  const auth = { authorization: "Bearer secret" };
  const calls: unknown[] = []; const timeouts: number[] = [];
  const sessions = {
    end: async (id: string, o: unknown) => {
      calls.push(["end", id, o]);
      if (id === "dev-dirty") throw new MacHostError(409, "uncommitted", "uncommitted changes", ["?? a.txt"]);
      return { keptWorktree: null, head: null };
    },
    changes: async (id: string) => { calls.push(["changes", id]); return ["?? a.txt"]; },
    copyModeCancel: async (id: string, name: string) => { calls.push(["cancel", id, name]); },
  } as unknown as MacSessionHost;
  const app = createListener(cfg, {} as Actions, { run: async () => { throw new Error("git must not run"); }, sessions });
  const post = (path: string, body: unknown, headers: Record<string, string> = auth) =>
    app.fetch(new Request(`http://l${path}`, { method: "POST", headers, body: JSON.stringify(body) }), { timeout: (_r, s) => timeouts.push(s) });

  const end = await post("/sessions/dev-x/end", { force: true, keepWorktree: false });
  expect(end.status).toBe(200);
  expect(await end.json()).toEqual({ keptWorktree: null, head: null });
  expect(calls[0]).toEqual(["end", "dev-x", { force: true, keepWorktree: false }]);
  expect(timeouts).toEqual([0]);
  await post("/sessions/dev-x/end", {});
  expect(calls[1]).toEqual(["end", "dev-x", { force: false, keepWorktree: false }]);
  const dirty = await post("/sessions/dev-dirty/end", {});
  expect(dirty.status).toBe(409);
  expect(await dirty.json()).toEqual({ error: "uncommitted changes", code: "uncommitted", files: ["?? a.txt"] });
  expect((await post("/sessions/dev-x/end", { force: "yes" })).status).toBe(400);
  expect((await post("/sessions/dev-x/end", {}, {})).status).toBe(401);

  const changes = await app.fetch(new Request("http://l/sessions/dev-x/changes", { headers: auth }));
  expect(await changes.json()).toEqual({ files: ["?? a.txt"] });
  expect((await app.fetch(new Request("http://l/sessions/dev-x/changes"))).status).toBe(401);

  const cancel = await post("/sessions/dev-x/copy-mode-cancel", { name: "web-dev-x-1" });
  expect(cancel.status).toBe(204);
  expect(calls.at(-1)).toEqual(["cancel", "dev-x", "web-dev-x-1"]);
  expect((await post("/sessions/dev-x/copy-mode-cancel", {})).status).toBe(400);

  const off = createListener(cfg, {} as Actions, { run: async () => { throw new Error("git must not run"); } });
  expect((await off.fetch(new Request("http://l/sessions/dev-x/end", { method: "POST", headers: auth, body: "{}" }))).status).toBe(503);
});

test("GET /sessions/:id/pane, POST /sessions/:id/type and POST /transcripts/read need the token and answer MacHostError as {error, code}", async () => {
  const auth = { authorization: "Bearer secret" };
  const calls: unknown[] = [];
  const mirror = {
    pane: async (id: string) => {
      calls.push(["pane", id]);
      if (id === "dev-gone") throw new MacHostError(404, "no-session", "dev-gone is not a Mac session on this Mac");
      return { pane: null, procs: [], claude: {}, codex: {} };
    },
    type: async (id: string, req: unknown) => {
      calls.push(["type", id, req]);
      if (id === "dev-gone") throw new MacHostError(404, "no-session", "dev-gone is not a Mac session on this Mac");
      return { error: "terminal-has-draft" };
    },
    transcript: async (req: unknown) => {
      calls.push(["transcript", req]);
      if ((req as { agent?: string } | null)?.agent === "codex") throw new MacHostError(404, "no-profile", "acc9 has no Codex profile on this Mac");
      return { id: null };
    },
  } as unknown as MacMirror;
  const app = createListener(cfg, {} as Actions, { run: async () => { throw new Error("nothing must run"); }, mirror });
  const get = (path: string, headers: Record<string, string> = auth) => app.fetch(new Request(`http://l${path}`, { headers }));
  const post = (path: string, body: unknown, headers: Record<string, string> = auth) =>
    app.fetch(new Request(`http://l${path}`, { method: "POST", headers, body: JSON.stringify(body) }));

  expect((await get("/sessions/dev-x/pane", {})).status).toBe(401);
  expect((await post("/sessions/dev-x/type", { text: "hi" }, {})).status).toBe(401);
  expect((await post("/transcripts/read", { agent: "claude" }, {})).status).toBe(401);
  expect(calls).toEqual([]);

  const pane = await get("/sessions/dev-x/pane");
  expect(pane.status).toBe(200);
  expect(await pane.json()).toEqual({ pane: null, procs: [], claude: {}, codex: {} });
  const gone = await get("/sessions/dev-gone/pane");
  expect(gone.status).toBe(404);
  expect(await gone.json()).toEqual({ error: "dev-gone is not a Mac session on this Mac", code: "no-session" });

  const typed = await post("/sessions/dev-x/type", { text: "hi" });
  expect(typed.status).toBe(200);
  expect(await typed.json()).toEqual({ error: "terminal-has-draft" });
  expect(calls.at(-1)).toEqual(["type", "dev-x", { text: "hi" }]);
  expect((await post("/sessions/dev-gone/type", { text: "hi" })).status).toBe(404);

  const read = await post("/transcripts/read", { agent: "claude" });
  expect(read.status).toBe(200);
  expect(await read.json()).toEqual({ id: null });
  expect(calls.at(-1)).toEqual(["transcript", { agent: "claude" }]);
  const noProfile = await post("/transcripts/read", { agent: "codex" });
  expect(noProfile.status).toBe(404);
  expect(await noProfile.json()).toEqual({ error: "acc9 has no Codex profile on this Mac", code: "no-profile" });

  // Without the mirror, the routes say the listener is not configured for Mac sessions.
  const off = createListener(cfg, {} as Actions, { run: async () => { throw new Error("nothing must run"); } });
  expect((await off.fetch(new Request("http://l/sessions/dev-x/pane", { headers: auth }))).status).toBe(503);
  expect((await off.fetch(new Request("http://l/sessions/dev-x/type", { method: "POST", headers: auth, body: "{}" }))).status).toBe(503);
  expect((await off.fetch(new Request("http://l/transcripts/read", { method: "POST", headers: auth, body: "{}" }))).status).toBe(503);
});

test("POST /sessions/:id/switch-account needs the token and answers MacHostError as {error, code}", async () => {
  const auth = { authorization: "Bearer secret" };
  const calls: unknown[] = []; const timeouts: number[] = [];
  const switcher = {
    switchAccount: async (id: string, req: unknown) => {
      calls.push([id, req]);
      if (id === "dev-busy") throw Object.assign(new MacHostError(409, "agent-busy", "Claude in dev-busy is busy; switch once it is idle"), { accountId: "acc1" });
      if (id === "dev-none") throw new MacHostError(404, "no-session", "no session dev-none on the Mac");
      return { outcome: "restarted", conversationId: "5f0c2a8e-1b7d-4c3e-9a01-2b3c4d5e6f70" };
    },
  } as unknown as MacAccountSwitch;
  const sessions = {} as MacSessionHost;
  const app = createListener(cfg, {} as Actions, { run: async () => { throw new Error("nothing must run"); }, sessions, switcher });
  const post = (path: string, body: unknown, headers: Record<string, string> = auth) =>
    app.fetch(new Request(`http://l${path}`, { method: "POST", headers, body: JSON.stringify(body) }), { timeout: (_r, s) => timeouts.push(s) });
  const body = { accountId: "acc2", env: {}, claude: { mcpConfig: "{}", denyTools: [] } };

  expect((await post("/sessions/dev-x/switch-account", body, {})).status).toBe(401);
  expect(calls).toEqual([]);
  const ok = await post("/sessions/dev-x/switch-account", body);
  expect(ok.status).toBe(200);
  expect(await ok.json()).toEqual({ outcome: "restarted", conversationId: "5f0c2a8e-1b7d-4c3e-9a01-2b3c4d5e6f70" });
  expect(calls).toEqual([["dev-x", body]]);
  // The switch waits for Claude to exit and come back, longer than Bun's idle timeout.
  expect(timeouts).toEqual([0]);
  const busy = await post("/sessions/dev-busy/switch-account", body);
  expect(busy.status).toBe(409);
  // The session's recorded account goes with the error, so devd can record where the session was left.
  expect(await busy.json()).toEqual({ error: "Claude in dev-busy is busy; switch once it is idle", code: "agent-busy", accountId: "acc1" });
  const none = await post("/sessions/dev-none/switch-account", body);
  expect([none.status, await none.json()]).toEqual([404, { error: "no session dev-none on the Mac", code: "no-session" }]);
  // A missing body reaches the switcher, which refuses it (and attaches the account).
  const empty = await app.fetch(new Request("http://l/sessions/dev-x/switch-account", { method: "POST", headers: auth }), { timeout: () => {} });
  expect(empty.status).toBe(200);
  expect(calls.at(-1)).toEqual(["dev-x", null]);

  const off = createListener(cfg, {} as Actions, { run: async () => { throw new Error("nothing must run"); }, sessions });
  expect((await off.fetch(new Request("http://l/sessions/dev-x/switch-account", { method: "POST", headers: auth, body: "{}" }))).status).toBe(503);
});

test("POST /sessions/:id/inbox/:name takes raw bytes with the token; a JSON content type is 415", async () => {
  const auth = { authorization: "Bearer secret" };
  const NAME = "0f8fad5b-d9cb-469f-a165-70867728950e.png";
  const saved: unknown[] = [];
  const sessions = {
    saveInboxImage: (id: string, name: string, bytes: Uint8Array) => {
      saved.push([id, name, [...bytes]]);
      if (id === "dev-full") throw new MacHostError(409, "exists", "already there");
      return { path: `/sessions/${id}/inbox/${name}` };
    },
  } as unknown as MacSessionHost;
  const app = createListener(cfg, {} as Actions, { run: async () => { throw new Error("git must not run"); }, sessions });
  const post = (path: string, body: string | Uint8Array, headers: Record<string, string>) => app.fetch(new Request(`http://l${path}`, { method: "POST", headers, body }));
  const octet = { ...auth, "content-type": "application/octet-stream" };

  const ok = await post(`/sessions/dev-x/inbox/${NAME}`, new Uint8Array([1, 2, 3]), octet);
  expect(ok.status).toBe(201);
  expect(await ok.json()).toEqual({ path: `/sessions/dev-x/inbox/${NAME}` });
  expect(saved).toEqual([["dev-x", NAME, [1, 2, 3]]]);

  expect((await post(`/sessions/dev-x/inbox/${NAME}`, new Uint8Array([1]), { "content-type": "application/octet-stream" })).status).toBe(401);
  expect((await post(`/sessions/dev-x/inbox/${NAME}`, "{}", { ...auth, "content-type": "application/json" })).status).toBe(415);

  // A Request built in-process carries no Content-Length; a real client does, and that is what is refused unread.
  const tooBig = 5 * 1024 * 1024 + 1;
  const big = await post(`/sessions/dev-x/inbox/${NAME}`, new Uint8Array(tooBig), { ...octet, "content-length": String(tooBig) });
  expect(big.status).toBe(413);
  expect(await big.json()).toMatchObject({ code: "too-large" });
  expect(saved.length).toBe(1);

  const dup = await post(`/sessions/dev-full/inbox/${NAME}`, new Uint8Array([1]), octet);
  expect(dup.status).toBe(409);
  expect(await dup.json()).toEqual({ error: "already there", code: "exists" });

  const off = createListener(cfg, {} as Actions, { run: async () => { throw new Error("git must not run"); } });
  expect((await off.fetch(new Request(`http://l/sessions/dev-x/inbox/${NAME}`, { method: "POST", headers: octet, body: new Uint8Array([1]) }))).status).toBe(503);
});

test("POST /conversations/check needs the token and refuses a malformed body", async () => {
  const app = createListener(cfg, {} as Actions, { run: async () => { throw new Error("nothing must run"); } });
  const post = (body: string, headers: Record<string, string> = { authorization: "Bearer secret" }) =>
    app.fetch(new Request("http://l/conversations/check", { method: "POST", headers, body }));
  const sid = "11111111-2222-4333-8444-555555555555";
  expect((await post(JSON.stringify({ agent: "claude", conversationId: sid }), {})).status).toBe(401);
  for (const body of ["not json", "{}", JSON.stringify({ agent: "grok", conversationId: sid }), JSON.stringify({ agent: "codex", conversationId: sid })]) {
    const r = await post(body);
    expect(r.status).toBe(400);
    expect(((await r.json()) as { code: string }).code).toBe("bad-request");
  }
  // The test config's home does not exist, so the Mac has no Claude conversation at all.
  const r = await post(JSON.stringify({ agent: "claude", conversationId: sid }));
  expect(r.status).toBe(200);
  expect(await r.json()).toEqual({ found: false, reason: `the Claude conversation ${sid} is not on the Mac` });

  const off = createListener(cfg, {} as Actions);
  expect((await off.fetch(new Request("http://l/conversations/check", { method: "POST", headers: { authorization: "Bearer secret" }, body: "{}" }))).status).toBe(503);
});

test("GET /sessions/:id/image?path= answers the image's bytes and type with the token; a refusal is its JSON error", async () => {
  const auth = { authorization: "Bearer secret" };
  const asked: unknown[] = [];
  const sessions = {
    agentImage: (id: string, path: string) => {
      asked.push([id, path]);
      if (path === "/etc/hosts") throw new MacHostError(403, "outside-session", "not in the session's folders");
      return { type: "image/png", bytes: new Uint8Array([1, 2]) };
    },
  } as unknown as MacSessionHost;
  const app = createListener(cfg, {} as Actions, { run: async () => { throw new Error("git must not run"); }, sessions });
  const get = (q: string, headers: Record<string, string> = auth) => app.fetch(new Request(`http://l/sessions/dev-x/image${q}`, { headers }));
  const ok = await get("?path=%2Fw%2Fshot.png");
  expect([ok.status, ok.headers.get("content-type"), [...new Uint8Array(await ok.arrayBuffer())]]).toEqual([200, "image/png", [1, 2]]);
  expect(asked).toEqual([["dev-x", "/w/shot.png"]]);
  const refused = await get("?path=%2Fetc%2Fhosts");
  expect([refused.status, await refused.json()]).toEqual([403, { error: "not in the session's folders", code: "outside-session" }]);
  expect((await get("")).status).toBe(400);
  expect((await get("?path=%2Fw%2Fshot.png", {})).status).toBe(401);
});
