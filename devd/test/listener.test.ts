import { afterAll, expect, test } from "bun:test";
import { createListenerClient, ListenerError } from "../src/listener";

const received: { path: string; auth: string | null; kind: string }[] = [];
const fake = Bun.serve({
  port: 0,
  fetch: async (req) => {
    const url = new URL(req.url);
    const body = (await req.json()) as { path?: string };
    received.push({ path: body.path ?? "", auth: req.headers.get("authorization"), kind: url.pathname });
    return new Response(null, { status: 204 });
  },
});
afterAll(() => fake.stop(true));

test("open posts path with bearer token", async () => {
  const c = createListenerClient(`http://127.0.0.1:${fake.port}`, "tajny");
  await c.open("/srv/dev/a/b.md");
  expect(received[0]).toMatchObject({ kind: "/open", path: "/srv/dev/a/b.md", auth: "Bearer tajny" });
});

test("trailing slash in listener URL still hits /open, not //open", async () => {
  const c = createListenerClient(`http://127.0.0.1:${fake.port}/`, "tajny");
  await c.open("/srv/dev/a/b.md");
  expect(received.at(-1)).toMatchObject({ kind: "/open", path: "/srv/dev/a/b.md", auth: "Bearer tajny" });
});

test("unconfigured client: open throws, notify is silent no-op", async () => {
  const c = createListenerClient(undefined, undefined);
  await expect(c.open("/x")).rejects.toThrow(/not configured/);
  expect(() => c.notify("t", "m")).not.toThrow();
});

test("unreachable listener: open throws, notify swallows", async () => {
  const c = createListenerClient("http://127.0.0.1:1", "t", 300);
  await expect(c.open("/x")).rejects.toThrow();
  expect(() => c.notify("t", "m")).not.toThrow();
});

test("notify carries sound and session into the /notify body", async () => {
  const bodies: unknown[] = [];
  const srv = Bun.serve({ port: 0, fetch: async (req) => { bodies.push(await req.json()); return new Response(null, { status: 204 }); } });
  const client = createListenerClient(`http://127.0.0.1:${srv.port}`, "t");
  client.notify("shop/cms", "Claude is waiting for permission", { sound: true, session: { id: "dev-shop-cms", project: "shop", repo: "cms" } });
  await Bun.sleep(80);
  srv.stop(true);
  expect(bodies[0]).toEqual({
    title: "shop/cms", message: "Claude is waiting for permission",
    sound: true, session: { id: "dev-shop-cms", project: "shop", repo: "cms" },
  });
});

test("clipboard() GETs kind with the token and returns status+body+content-type", async () => {
  const calls: { path: string; auth: string | null }[] = [];
  const srv = Bun.serve({
    port: 0,
    fetch: async (req) => {
      const url = new URL(req.url);
      calls.push({ path: url.pathname, auth: req.headers.get("authorization") });
      return new Response(new Uint8Array([9, 8, 7]), { status: 200, headers: { "content-type": "image/png" } });
    },
  });
  try {
    const c = createListenerClient(`http://127.0.0.1:${srv.port}`, "tok");
    const r = await c.clipboard("image");
    expect(calls[0]).toMatchObject({ path: "/clipboard/image", auth: "Bearer tok" });
    expect(r).toEqual({ status: 200, contentType: "image/png", body: new Uint8Array([9, 8, 7]) });
  } finally { srv.stop(true); }
});

test("clipboard() without configuration throws an error", async () => {
  const c = createListenerClient(undefined, undefined);
  await expect(c.clipboard("text")).rejects.toThrow(/listener is not configured/);
});

test("openUrl POSTs the url to /open-url with the token", async () => {
  const bodies: { url?: string }[] = []; const paths: string[] = [];
  const srv = Bun.serve({ port: 0, fetch: async (req) => { paths.push(new URL(req.url).pathname); bodies.push((await req.json()) as { url?: string }); return new Response(null, { status: 204 }); } });
  try {
    const c = createListenerClient(`http://127.0.0.1:${srv.port}`, "tok");
    await c.openUrl("http://100.64.0.10:40100/");
    expect(paths[0]).toBe("/open-url");
    expect(bodies[0]).toEqual({ url: "http://100.64.0.10:40100/" });
  } finally { srv.stop(true); }
});

test("openUrl without configuration throws an error", async () => {
  await expect(createListenerClient(undefined, undefined).openUrl("http://x")).rejects.toThrow(/not configured/);
});

/* ============================== sshApproval ============================== */

const ROW = {
  id: "abc", session_id: "dev-web-app", title: "shop", why: "restart hermes",
  target: "root@1.2.3.4", server: null, cwd: "/workspace", project: "web", repo: "app",
  status: "pending" as const, decided_by: null, created_at: 0, decided_at: null,
  expires_at: 0, grant_until: null, grant_permanent: 0 as const, share_id: null, after_share_id: null,
};

test("sshApproval POSTs the request to /ssh-approval and passes the decision to decide", async () => {
  const bodies: unknown[] = []; const paths: string[] = [];
  const srv = Bun.serve({
    port: 0,
    fetch: async (req) => {
      paths.push(new URL(req.url).pathname);
      bodies.push(await req.json());
      return Response.json({ decision: "approve", grantMinutes: 60 });
    },
  });
  try {
    const c = createListenerClient(`http://127.0.0.1:${srv.port}`, "tok");
    const decisions: unknown[] = [];
    await c.sshApproval(ROW, (d) => decisions.push(d));
    expect(paths[0]).toBe("/ssh-approval");
    expect(bodies[0]).toEqual({
      id: "abc", title: "shop", why: "restart hermes", target: "root@1.2.3.4", server: null,
      cwd: "/workspace", project: "web", repo: "app",
    });
    expect(decisions).toEqual([{ decision: "approve", grantMinutes: 60 }]);
  } finally { srv.stop(true); }
});

test("sshApproval: a closed dialog (204) does not call decide", async () => {
  const srv = Bun.serve({ port: 0, fetch: () => new Response(null, { status: 204 }) });
  try {
    const c = createListenerClient(`http://127.0.0.1:${srv.port}`, "tok");
    let called = false;
    await c.sshApproval(ROW, () => { called = true; });
    expect(called).toBe(false);
  } finally { srv.stop(true); }
});

test("sshApproval without configuration does nothing and does not throw", async () => {
  let called = false;
  await createListenerClient(undefined, undefined).sshApproval(ROW, () => { called = true; });
  expect(called).toBe(false);
});

test("sshApproval: an unreachable Mac is fail-closed (does not throw, does not call decide)", async () => {
  let called = false;
  const c = createListenerClient("http://127.0.0.1:1", "t", 300);
  await c.sshApproval(ROW, () => { called = true; });
  expect(called).toBe(false);
});

test("Mac grant durations preserve 960 minutes, custom minutes, and explicit permanence", async () => {
  for (const answer of [
    { decision: "approve", grantMinutes: 960 },
    { decision: "approve", grantMinutes: 137 },
    { decision: "approve", grantMinutes: 0, grantPermanent: true },
  ]) {
    const srv = Bun.serve({ port: 0, fetch: () => Response.json(answer) });
    try {
      const c = createListenerClient(`http://127.0.0.1:${srv.port}`, "tok");
      const decisions: unknown[] = [];
      await c.sshApproval(ROW, (d) => decisions.push(d));
      expect(decisions).toEqual([answer]);
    } finally { srv.stop(true); }
  }
});

test("Mac malformed or conflicting durations do not approve anything", async () => {
  for (const duration of [
    { grantMinutes: -60 }, { grantMinutes: 1.5 }, { grantMinutes: "960" },
    { grantMinutes: null }, { grantMinutes: 1e300 },
    { grantPermanent: "true" }, { grantPermanent: 1 },
    { grantPermanent: true, grantMinutes: 60 },
  ]) {
    const srv = Bun.serve({ port: 0, fetch: () => Response.json({ decision: "approve", ...duration }) });
    try {
      const c = createListenerClient(`http://127.0.0.1:${srv.port}`, "tok");
      const decisions: unknown[] = [];
      await c.sshApproval(ROW, (d) => decisions.push(d));
      expect(decisions).toEqual([]);
    } finally { srv.stop(true); }
  }
});

test("a denial without grantMinutes stays valid", async () => {
  const srv = Bun.serve({ port: 0, fetch: () => Response.json({ decision: "deny" }) });
  try {
    const c = createListenerClient(`http://127.0.0.1:${srv.port}`, "tok");
    const decisions: unknown[] = [];
    await c.sshApproval(ROW, (d) => decisions.push(d));
    expect(decisions).toEqual([{ decision: "deny", grantMinutes: 0 }]);
  } finally { srv.stop(true); }
});

test("invalid/unknown decision (wrong type, forged value) — decide is not called at all", async () => {
  const srv = Bun.serve({ port: 0, fetch: () => Response.json({ decision: "maybe", grantMinutes: 60 }) });
  try {
    const c = createListenerClient(`http://127.0.0.1:${srv.port}`, "tok");
    let called = false;
    await c.sshApproval(ROW, () => { called = true; });
    expect(called).toBe(false);
  } finally { srv.stop(true); }
});

test("invalid JSON body (not an object) — decide is not called, does not throw", async () => {
  const srv = Bun.serve({ port: 0, fetch: () => Response.json("gibberish") });
  try {
    const c = createListenerClient(`http://127.0.0.1:${srv.port}`, "tok");
    let called = false;
    await expect(c.sshApproval(ROW, () => { called = true; })).resolves.toBeUndefined();
    expect(called).toBe(false);
  } finally { srv.stop(true); }
});

// Fake of the Mac routes: records what arrived and answers per path.
function macFake(answer: (req: Request, path: string) => Response) {
  const seen: { method: string; path: string; auth: string | null; body: unknown }[] = [];
  const srv = Bun.serve({
    port: 0,
    fetch: async (req) => {
      const path = new URL(req.url).pathname;
      const text = await req.text();
      seen.push({ method: req.method, path, auth: req.headers.get("authorization"), body: text ? JSON.parse(text) : undefined });
      return answer(req, path);
    },
  });
  return { seen, srv, url: `http://127.0.0.1:${srv.port}` };
}

test("macStart posts the request with the bearer token and returns the result", async () => {
  const result = { worktree: "/w", branch: "session/notes-1", base: "main", archivedBranch: null, tmux: "dev-mac-notes" };
  const f = macFake(() => Response.json(result, { status: 201 }));
  const req = { id: "dev-mac-notes", repoPath: "/r", worktreeName: "notes-1", branch: "session/notes-1", agent: "claude" as const,
    accountId: "acc1", secret: "s", devdUrl: "http://d", env: {} };
  expect(await createListenerClient(f.url, "tajny").macStart(req)).toEqual(result);
  f.srv.stop(true);
  expect(f.seen[0]).toEqual({ method: "POST", path: "/sessions", auth: "Bearer tajny", body: req });
});

test("macProjects and macChanges use GET with the bearer token; macChanges unwraps files", async () => {
  const f = macFake((_req, path) => Response.json(path === "/projects" ? { roots: ["/r"], projects: [], skipped: [] } : { files: ["?? a.txt"] }));
  const c = createListenerClient(f.url, "tajny");
  expect(await c.macProjects()).toEqual({ roots: ["/r"], projects: [], skipped: [] });
  expect(await c.macChanges("dev-mac-notes")).toEqual(["?? a.txt"]);
  f.srv.stop(true);
  expect(f.seen.map((s) => [s.method, s.path, s.auth])).toEqual([["GET", "/projects", "Bearer tajny"], ["GET", "/sessions/dev-mac-notes/changes", "Bearer tajny"]]);
});

test("macCopyModeCancel accepts 204", async () => {
  const f = macFake(() => new Response(null, { status: 204 }));
  await createListenerClient(f.url, "t").macCopyModeCancel("dev-mac-notes", "web-dev-mac-notes-1");
  f.srv.stop(true);
  expect(f.seen[0]).toMatchObject({ method: "POST", path: "/sessions/dev-mac-notes/copy-mode-cancel", body: { name: "web-dev-mac-notes-1" } });
});

test("a 409 from the listener becomes ListenerError with code and files", async () => {
  const f = macFake(() => Response.json({ error: "uncommitted changes", code: "uncommitted", files: ["?? a.txt"] }, { status: 409 }));
  const c = createListenerClient(f.url, "t");
  await expect(c.macEnd("dev-mac-notes", { force: false, keepWorktree: false })).rejects.toMatchObject({ status: 409, code: "uncommitted", files: ["?? a.txt"], message: "uncommitted changes" });
  await expect(c.macEnd("dev-mac-notes", { force: false, keepWorktree: false })).rejects.toBeInstanceOf(ListenerError);
  f.srv.stop(true);
  expect(f.seen[0].body).toEqual({ force: false, keepWorktree: false });
});

test("an aborted start (499) and a non-JSON error keep their status", async () => {
  const f = macFake((_r, path) => path === "/sessions" ? Response.json({ error: "aborted", code: "aborted" }, { status: 499 }) : new Response("boom", { status: 502 }));
  const c = createListenerClient(f.url, "t");
  await expect(c.macStart({} as never)).rejects.toMatchObject({ status: 499, code: "aborted" });
  f.srv.stop(true);
  const g = macFake(() => new Response("boom", { status: 502 }));
  await expect(createListenerClient(g.url, "t").macProjects()).rejects.toMatchObject({ status: 502, message: "listener returned 502", code: undefined });
  g.srv.stop(true);
});

test("existing post helper keeps its plain error: open on a 404 is not a ListenerError", async () => {
  const f = macFake(() => Response.json({ error: "nope", code: "x" }, { status: 404 }));
  const err = await createListenerClient(f.url, "t").open("/x").catch((e) => e);
  f.srv.stop(true);
  expect(err).not.toBeInstanceOf(ListenerError);
  expect(err.message).toBe("HTTP 404: listener returned 404: nope");
});

test("an unconfigured client refuses Mac calls with a permanent error; macPty is null", async () => {
  const c = createListenerClient(undefined, undefined);
  await expect(c.macProjects()).rejects.toMatchObject({ message: expect.stringContaining("not configured"), status: 400 });
  await expect(c.macStart({} as never)).rejects.toThrow(/not configured/);
  expect(c.macPty("dev-mac-notes", "n", 80, 24)).toBeNull();
});

test("macPty builds ws:// from http:// with the token header", () => {
  expect(createListenerClient("http://100.64.0.2:7777", "t").macPty("dev-mac-notes", "web-dev-mac-notes-1", 80, 24))
    .toEqual({ url: "ws://100.64.0.2:7777/sessions/dev-mac-notes/pty?name=web-dev-mac-notes-1&cols=80&rows=24", headers: { authorization: "Bearer t" } });
  expect(createListenerClient("https://mac.example/", "t").macPty("dev-mac-notes", "n", 1, 2)!.url).toStartWith("wss://mac.example/sessions/");
});

const TYPE_REQ = { pid: 42, start: "Mon Dec 14 10:00:00 2026", agents: ["claude"], kind: "claude" as const, thread: "c1", text: "hello" };

test("macType posts once with the bearer token and returns the listener's answer; a 502 becomes ListenerError probe-failed", async () => {
  let n = 0;
  const f = macFake(() => ++n === 1 ? Response.json({ error: "terminal-has-draft" }) : Response.json({ error: "probe failed", code: "probe-failed" }, { status: 502 }));
  const c = createListenerClient(f.url, "t");
  expect(await c.macType("dev-mac-notes", TYPE_REQ)).toEqual({ error: "terminal-has-draft" });
  await expect(c.macType("dev-mac-notes", TYPE_REQ)).rejects.toMatchObject({ status: 502, code: "probe-failed" });
  f.srv.stop(true);
  expect(f.seen.map((s) => [s.method, s.path, s.auth])).toEqual([
    ["POST", "/sessions/dev-mac-notes/type", "Bearer t"], ["POST", "/sessions/dev-mac-notes/type", "Bearer t"]]);
  expect(f.seen[0].body).toEqual(TYPE_REQ);
});

test("macInboxImage sends the bytes as octet-stream to the session's inbox; a refusal is a ListenerError", async () => {
  const NAME = "img-1.png";
  const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0, 255, 10]);
  let got: { path: string; type: string | null; bytes: Uint8Array } | undefined;
  const srv = Bun.serve({
    port: 0,
    fetch: async (req) => {
      const path = new URL(req.url).pathname;
      got = { path, type: req.headers.get("content-type"), bytes: new Uint8Array(await req.arrayBuffer()) };
      return path.endsWith("/bad.png") ? Response.json({ error: "too large", code: "too-large" }, { status: 413 })
        : Response.json({ path: "/mac/sessions/dev-mac-notes/inbox/" + NAME }, { status: 201 });
    },
  });
  const c = createListenerClient(`http://127.0.0.1:${srv.port}`, "t");
  expect(await c.macInboxImage("dev-mac-notes", NAME, PNG)).toEqual({ path: "/mac/sessions/dev-mac-notes/inbox/" + NAME });
  expect(got).toEqual({ path: `/sessions/dev-mac-notes/inbox/${NAME}`, type: "application/octet-stream", bytes: PNG });
  await expect(c.macInboxImage("dev-mac-notes", "bad.png", PNG)).rejects.toMatchObject({ status: 413, code: "too-large", message: "too large" });
  srv.stop(true);
});

test("macPane and macTranscript return the JSON body as is", async () => {
  const pane = { pid: 7, start: "s", agents: ["claude"] };
  const chunk = { id: null };
  const f = macFake((_r, path) => Response.json(path.endsWith("/pane") ? pane : chunk));
  const c = createListenerClient(f.url, "t");
  const req = { agent: "claude" as const, conversationId: "c1", cursor: { sid: null, offset: 0, ino: 0, headLen: 0, headHash: "" }, budget: 100, lineCap: 10 };
  expect(await c.macPane("dev-mac-notes")).toEqual(pane);
  expect(await c.macTranscript(req)).toEqual(chunk);
  f.srv.stop(true);
  expect(f.seen.map((s) => [s.method, s.path, s.auth])).toEqual([
    ["GET", "/sessions/dev-mac-notes/pane", "Bearer t"], ["POST", "/transcripts/read", "Bearer t"]]);
  expect(f.seen[1].body).toEqual(req);
});

test("macConversationCheck posts the check and returns the answer as is", async () => {
  const answers = [{ found: true }, { found: false, reason: "the Claude conversation c1 is not on the Mac" }];
  const f = macFake(() => Response.json(answers.shift()));
  const c = createListenerClient(f.url, "t");
  const claude = { agent: "claude" as const, conversationId: "c1" };
  const codex = { agent: "codex" as const, accountId: "acc1", conversationId: "c2" };
  expect(await c.macConversationCheck(claude)).toEqual({ found: true });
  expect(await c.macConversationCheck(codex)).toEqual({ found: false, reason: "the Claude conversation c1 is not on the Mac" });
  f.srv.stop(true);
  expect(f.seen).toEqual([
    { method: "POST", path: "/conversations/check", auth: "Bearer t", body: claude },
    { method: "POST", path: "/conversations/check", auth: "Bearer t", body: codex },
  ]);
  const refusing = macFake(() => Response.json({ error: "conversationId must be a UUID", code: "bad-request" }, { status: 400 }));
  await expect(createListenerClient(refusing.url, "t").macConversationCheck(claude)).rejects.toMatchObject({ status: 400, code: "bad-request" });
  refusing.srv.stop(true);
});

test("an unconfigured client refuses the four mirror and image calls with a permanent error", async () => {
  const c = createListenerClient(undefined, undefined);
  const calls = [
    c.macPane("dev-mac-notes"), c.macTranscript({} as never), c.macType("dev-mac-notes", TYPE_REQ),
    c.macInboxImage("dev-mac-notes", "a.png", new Uint8Array(1)), c.macAgentImage("dev-mac-notes", "/w/a.png"),
  ];
  for (const p of calls) await expect(p).rejects.toMatchObject({ message: expect.stringContaining("not configured"), status: 400 });
});

const SWITCH_REQ = { accountId: "acc2", env: { OTEL_METRICS_EXPORTER: "otlp" }, claude: { mcpConfig: "{\"mcpServers\":{}}", denyTools: [] } };

test("macSwitchAccount posts once with the bearer token; a 409 becomes ListenerError with its code and the session's account", async () => {
  let n = 0;
  const f = macFake(() => ++n === 1
    ? Response.json({ outcome: "restarted", conversationId: "c1" })
    : Response.json({ error: "Claude is busy; switch when it is idle", code: "agent-busy", accountId: "acc1" }, { status: 409 }));
  const c = createListenerClient(f.url, "t");
  // The listener's switch may take ~125 s: the call must wait longer than that and must not be retried.
  const timeouts: number[] = [];
  const realTimeout = AbortSignal.timeout;
  AbortSignal.timeout = (ms: number) => { timeouts.push(ms); return realTimeout.call(AbortSignal, ms); };
  try {
    expect(await c.macSwitchAccount("dev-mac-notes", SWITCH_REQ)).toEqual({ outcome: "restarted", conversationId: "c1" });
    const err = await c.macSwitchAccount("dev-mac-notes", SWITCH_REQ).catch((e) => e);
    expect(err).toBeInstanceOf(ListenerError);
    expect(err).toMatchObject({ status: 409, code: "agent-busy", message: "Claude is busy; switch when it is idle", accountId: "acc1" });
  } finally { AbortSignal.timeout = realTimeout; }
  f.srv.stop(true);
  expect(timeouts).toEqual([150_000, 150_000]);
  expect(f.seen.map((s) => [s.method, s.path, s.auth])).toEqual([
    ["POST", "/sessions/dev-mac-notes/switch-account", "Bearer t"], ["POST", "/sessions/dev-mac-notes/switch-account", "Bearer t"]]);
  expect(f.seen[0].body).toEqual(SWITCH_REQ);
});

test("macAgentImage asks for the path with the token and answers the bytes and type; a refusal is a ListenerError", async () => {
  const seen: string[] = [];
  const fake = macFake((req) => {
    const u = new URL(req.url);
    seen.push(`${req.method} ${u.pathname}?${u.search.slice(1)} ${req.headers.get("authorization")}`);
    if (u.searchParams.get("path") === "/etc/hosts") return Response.json({ error: "outside", code: "outside-session" }, { status: 403 });
    return new Response(new Uint8Array([1, 2]), { headers: { "content-type": "image/png" } });
  });
  const c = createListenerClient(fake.url, "t");
  expect(await c.macAgentImage("dev-mac-notes", "/w/my shot.png")).toEqual({ type: "image/png", bytes: new Uint8Array([1, 2]) });
  expect(seen).toEqual(["GET /sessions/dev-mac-notes/image?path=%2Fw%2Fmy+shot.png Bearer t"]);
  await expect(c.macAgentImage("dev-mac-notes", "/etc/hosts")).rejects.toMatchObject({ status: 403, code: "outside-session" });
  fake.srv.stop(true);
});
