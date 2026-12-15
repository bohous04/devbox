import { afterEach, expect, test } from "bun:test";
import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { MacAgent, MacConversationFound, MacEndResult, MacStartRequest, MacStartResult } from "../../shared/macHost";
import { createApp } from "../src/api";
import { DEFAULT_CONFIG } from "../src/config";
import { getSession, setRepoAgent } from "../src/db";
import { sh } from "../src/git";
import { ListenerError, type ListenerClient } from "../src/listener";
import { MacHost, MacOfflineError, type MacOps } from "../src/macHost";
import { SessionManager } from "../src/sessions";
import { fakeDeps } from "./helpers/apiHarness";

const P = "/Users/o/My-Repositories/notes";
const tmpDirs: string[] = [];
afterEach(() => { while (tmpDirs.length) rmSync(tmpDirs.pop()!, { recursive: true, force: true }); });

class FakeOps implements MacOps {
  started: MacStartRequest[] = []; ensured: [string, string][] = [];
  notReady?: Error; startError?: unknown; endError?: unknown; startGate?: Promise<void>;
  requireReady() { if (this.notReady) throw this.notReady; }
  requireOnline() {}
  async ensureRepo(repo: string, cloneUrl: string) { this.ensured.push([repo, cloneUrl]); return { path: `/Users/o/My-Repositories/${repo}`, cloned: true }; }
  lease(agent: MacAgent) { return agent === "claude" ? { accountId: "acc1", label: "a@x.cz" } : { accountId: "cx1", label: "c@x.cz" }; }
  startRequest(x: Parameters<MacOps["startRequest"]>[0]): MacStartRequest {
    return { id: x.id, repoPath: x.repoPath, worktreeName: x.worktreeName, branch: x.branch, agent: x.agent, accountId: x.accountId,
      secret: x.secret, devdUrl: "http://100.64.0.1:4300", env: {}, ...(x.prompt !== undefined ? { prompt: x.prompt } : {}) };
  }
  async start(req: MacStartRequest): Promise<MacStartResult> {
    this.started.push(req);
    await this.startGate;
    if (this.startError) throw this.startError;
    return { worktree: `/Users/o/My-Repositories/.devbox-worktrees/${req.worktreeName}`, branch: req.branch, base: "origin/main", archivedBranch: null, tmux: req.id };
  }
  async end(): Promise<MacEndResult> { if (this.endError) throw this.endError; return { keptWorktree: null, head: null }; }
  async changes() { return []; }
  conversation(): Promise<MacConversationFound> { throw new Error("not used"); }
}

function setup(o: { remoteAddr?: string; listener?: Partial<ListenerClient>; mac?: boolean } = {}) {
  const ops = new FakeOps();
  const base = fakeDeps();
  tmpDirs.push(base.root, base.dashboardDir!);
  const listener = { ...base.listener, ...o.listener };
  const mgr = new SessionManager({ db: base.db, cfg: structuredClone(DEFAULT_CONFIG), root: base.root, image: "alpine:3", controlRoot: join(base.root, "ctl"), mac: ops });
  const deps = { ...base, mgr, listener, remoteAddr: () => o.remoteAddr ?? "127.0.0.1",
    ...(o.mac === false ? {} : { mac: new MacHost({ db: base.db, listener, devdUrl: "http://100.64.0.1:4300", listenerConfigured: () => true, vaultReady: () => true,
      mcpServers: () => ({}), claudeLease: () => ({ accountId: "acc1", label: "a@x.cz" }), codexSelect: () => ({ accountId: "cx1", label: "c@x.cz" }) }) }) };
  const app = createApp(deps);
  const call = (method: string, path: string, body?: unknown) =>
    app.request(path, { method, ...(body === undefined ? {} : { body: JSON.stringify(body), headers: { "content-type": "application/json" } }) });
  return { deps, ops, mgr, call, post: (body: unknown) => call("POST", "/api/sessions", body) };
}

test("a Mac start from a container address is refused 403 and the listener is never called", async () => {
  const { ops, post } = setup({ remoteAddr: "172.18.0.5" });
  const r = await post({ host: "mac", localPath: P, agent: "claude" });
  expect(r.status).toBe(403);
  expect(ops.started).toEqual([]);
});

test("POST /api/sessions host=mac validates agent, runtime, solo, sessionId, effort and source", async () => {
  const { ops, post, deps } = setup();
  const refused = async (body: Record<string, unknown>, error: string | RegExp) => {
    const r = await post({ host: "mac", ...body });
    expect(r.status).toBe(400);
    expect(((await r.json()) as { error: string }).error).toMatch(error);
  };
  await refused({ localPath: P, agent: "grok" }, "Mac sessions run Claude or Codex");
  await refused({ localPath: P, agent: "nonsense" }, "Mac sessions run Claude or Codex");
  // The repo's remembered agent counts when the request names none.
  setRepoAgent(deps.db, "mac", "mac", "notes", "grok", 1);
  await refused({ localPath: P }, "Mac sessions run Claude or Codex");
  await refused({ localPath: P, agent: "claude", runtime: "chat" }, "Mac sessions run in tmux");
  await refused({ localPath: P, agent: "claude", folder: "a", project: "b", repo: "c" }, "exactly one source");
  await refused({ localPath: P, agent: "claude", cloneUrl: "https://g/x.git" }, "exactly one source");
  await refused({ agent: "claude" }, "exactly one source");
  await refused({ localPath: "relative/x", agent: "claude" }, "localPath must be an absolute path");
  await refused({ localPath: "/Users/o/../etc", agent: "claude" }, "localPath must be an absolute path");
  await refused({ localPath: "/", agent: "claude" }, "localPath must be an absolute path");
  await refused({ localPath: 5, agent: "claude" }, "localPath must be an absolute path");
  await refused({ localPath: "/Users/o/My-Repositories/my.app", agent: "claude" }, 'the folder name "my.app" cannot be part of a session id');
  await refused({ localPath: "/Users/o/My-Repositories/my app", agent: "claude" }, 'the folder name "my app" cannot be part of a session id');
  await refused({ localPath: P, agent: "claude", solo: true }, "solo");
  await refused({ localPath: P, agent: "claude", sessionId: "dev-mac-notes" }, "sessionId");
  await refused({ localPath: P, agent: "claude", fresh: false }, "always a new session");
  await refused({ localPath: P, agent: "claude", effort: "high", prompt: "do the thing", runtime: "tmux" }, "effort");
  await refused({ localPath: P, agent: "claude", prompt: "logout" }, "more than one word");
  await refused({ folder: "lnrt", project: "lnrt", repo: "../x", agent: "claude", cloneUrl: "https://g/x.git" }, "invalid folder/project/repo");
  await refused({ folder: "lnrt", project: "lnrt", repo: "web", agent: "claude", cloneUrl: "file:///etc" }, "invalid cloneUrl");
  // A host other than vps or mac is refused as before.
  const other = await post({ host: "cloud", folder: "lnrt", project: "lnrt", repo: "web" });
  expect(other.status).toBe(400);
  expect(ops.started).toEqual([]);
});

test("POST /api/sessions host=mac answers 201 with the session; offline → 503 mac-offline", async () => {
  const { ops, post, deps } = setup();
  const r = await post({ host: "mac", localPath: P, agent: "claude", prompt: "fix the failing test", runtime: "tmux", fresh: true, requestId: "req-1" });
  expect(r.status).toBe(201);
  const body = (await r.json()) as { session: { id: string; host: string }; created: boolean; phases: { step: string }[] };
  expect(body).toMatchObject({ created: true, session: { id: "dev-mac-notes", host: "mac" } });
  expect(body.phases.map((p) => p.step)).toEqual(["worktree"]);
  expect(ops.started[0]).toMatchObject({ id: "dev-mac-notes", agent: "claude", prompt: "fix the failing test", repoPath: P });
  expect(getSession(deps.db, "dev-mac-notes")).toMatchObject({ host: "mac", local_path: P });

  ops.notReady = new MacOfflineError("connect ECONNREFUSED 100.64.0.2:7777");
  const off = await post({ host: "mac", localPath: P, agent: "claude" });
  expect(off.status).toBe(503);
  expect(await off.json()).toEqual({ error: "the Mac is offline: connect ECONNREFUSED 100.64.0.2:7777", code: "mac-offline" });
});

test("POST /api/sessions host=mac maps the listener's refusal, a missing pool account and an unknown outcome", async () => {
  const { ops, post } = setup();
  ops.startError = new ListenerError(409, "account acc1 is not logged in on this Mac", "profile-missing");
  const refused = await post({ host: "mac", localPath: P, agent: "claude" });
  expect(refused.status).toBe(409);
  expect(await refused.json()).toEqual({ error: "account acc1 is not logged in on this Mac", code: "profile-missing" });

  ops.startError = new ListenerError(409, "uncommitted changes", "uncommitted", ["a.ts"]);
  expect(await (await post({ host: "mac", localPath: P, agent: "claude" })).json()).toEqual({ error: "uncommitted changes", code: "uncommitted", files: ["a.ts"] });

  ops.startError = new MacOfflineError("The operation timed out.");
  const lost = await post({ host: "mac", localPath: P, agent: "claude" });
  expect(lost.status).toBe(503);
  expect(await lost.json()).toEqual({ error: "the Mac is offline: The operation timed out.", code: "mac-offline" });

  // Any other error with a status (Codex AccountError) keeps it.
  ops.startError = undefined;
  ops.lease = () => { throw Object.assign(new Error("No enabled Codex account is available in this session."), { status: 409 }); };
  const noCodex = await post({ host: "mac", localPath: P, agent: "codex" });
  expect(noCodex.status).toBe(409);
  expect(((await noCodex.json()) as { error: string }).error).toBe("No enabled Codex account is available in this session.");
});

test("a start that got no answer and whose cleanup got none either keeps the row stopped and answers 503 mac-offline", async () => {
  const { ops, post, deps } = setup();
  ops.startError = new MacOfflineError("The operation timed out.");
  ops.endError = new MacOfflineError("fetch failed");
  const r = await post({ host: "mac", localPath: P, agent: "claude" });
  expect(r.status).toBe(503);
  expect(await r.json()).toEqual({ code: "mac-offline",
    error: "the Mac is offline: The operation timed out.; the Mac side could not be cleaned up (the Mac is offline: fetch failed), so session dev-mac-notes is kept — end it to clean up" });
  expect(getSession(deps.db, "dev-mac-notes")!.status).toBe("stopped");
});

test("a second Mac open of the same repo while one runs is refused 409 as busy", async () => {
  const { ops, post } = setup();
  let release!: () => void;
  ops.startGate = new Promise((r) => { release = r; });
  const first = post({ host: "mac", localPath: P, agent: "claude" });
  await Bun.sleep(0);
  expect(ops.started).toHaveLength(1);
  const second = await post({ host: "mac", localPath: P, agent: "claude" });
  expect(second.status).toBe(409);
  expect(await second.json()).toEqual({ error: "operation already running: open", inProgress: "open" });
  release();
  expect((await first).status).toBe(201);
  expect(ops.started).toHaveLength(1);
});

test("an error status outside 400-599 is not passed through", async () => {
  const { ops, post } = setup();
  ops.lease = () => { throw Object.assign(new Error("odd"), { status: 200, code: "x" }); };
  const r = await post({ host: "mac", localPath: P, agent: "claude" });
  expect(r.status).toBe(500);
  expect(await r.json()).toEqual({ error: "odd" });
});

test("a devbox source without cloneUrl takes the VPS clone's origin; without either it is refused", async () => {
  const { ops, post, deps } = setup();
  const bare = join(deps.root, "lnrt", "web.git");
  mkdirSync(bare, { recursive: true });
  expect((await sh(bare, "git", "init", "-q", "--bare", bare)).code).toBe(0);
  expect((await sh(bare, "git", "-C", bare, "config", "remote.origin.url", "https://g/web.git")).code).toBe(0);
  const r = await post({ host: "mac", folder: "lnrt", project: "lnrt", repo: "web", agent: "claude" });
  expect(r.status).toBe(201);
  expect(ops.ensured).toEqual([["web", "https://g/web.git"]]);

  // An explicit cloneUrl wins and needs no VPS clone.
  expect((await post({ host: "mac", folder: "lnrt", project: "lnrt", repo: "api", agent: "claude", cloneUrl: "https://g/api.git" })).status).toBe(201);
  expect(ops.ensured.at(-1)).toEqual(["api", "https://g/api.git"]);

  const none = await post({ host: "mac", folder: "lnrt", project: "lnrt", repo: "nowhere", agent: "claude" });
  expect(none.status).toBe(400);
  expect(await none.json()).toEqual({ error: "no clone URL for lnrt/nowhere" });

  // A VPS clone without an origin has no URL either.
  const local = join(deps.root, "lnrt", "local.git");
  mkdirSync(local, { recursive: true });
  expect((await sh(local, "git", "init", "-q", "--bare", local)).code).toBe(0);
  expect(await (await post({ host: "mac", folder: "lnrt", project: "lnrt", repo: "local", agent: "claude" })).json()).toEqual({ error: "no clone URL for lnrt/local" });
  expect(ops.ensured).toHaveLength(2);
});

test("a VPS clone's origin that is no clone URL (a container can write that config) is refused before the Mac clones it", async () => {
  const { ops, post, deps } = setup();
  const bare = join(deps.root, "lnrt", "web.git");
  mkdirSync(bare, { recursive: true });
  expect((await sh(bare, "git", "init", "-q", "--bare", bare)).code).toBe(0);
  expect((await sh(bare, "git", "-C", bare, "config", "remote.origin.url", "ext::sh -c touch% /tmp/pwned")).code).toBe(0);
  const r = await post({ host: "mac", folder: "lnrt", project: "lnrt", repo: "web", agent: "claude" });
  expect(r.status).toBe(400);
  expect(await r.json()).toEqual({ error: "the VPS clone of lnrt/web has an origin that is not a clone URL (http(s)://, ssh:// or git@): ext::sh -c touch% /tmp/pwned" });
  expect(ops.ensured).toEqual([]);
});

test("a VPS POST /api/sessions is unchanged (host omitted or vps)", async () => {
  const { mgr, post } = setup();
  const opened: unknown[] = [], macOpened: unknown[] = [];
  const fakeSession = { id: "dev-lnrt-web", folder: "lnrt", project: "lnrt", repo: "web", container: "dev-lnrt-web", port_base: 40100, status: "running",
    solo: 0, created_at: 0, last_active_at: 0, important: 0, runtime: "tmux" };
  (mgr as unknown as { open: (t: unknown) => Promise<unknown> }).open = async (t) => { opened.push(t); return { session: fakeSession, pull: { status: "clean" }, created: true }; };
  (mgr as unknown as { openMac: (t: unknown) => Promise<unknown> }).openMac = async (t) => { macOpened.push(t); throw new Error("must not be called"); };
  for (const host of [undefined, "vps"]) {
    const r = await post({ ...(host ? { host } : {}), folder: "lnrt", project: "lnrt", repo: "web", runtime: "tmux", fresh: true });
    expect(r.status).toBe(201);
  }
  expect(opened).toHaveLength(2);
  expect(opened[1]).toMatchObject({ folder: "lnrt", project: "lnrt", repo: "web", runtime: "tmux", fresh: true });
  expect(macOpened).toEqual([]);
});

test("GET /api/mac/projects proxies the listener; POST creates; both need a trusted address", async () => {
  const list = { roots: ["/Users/o/My-Repositories"], projects: [{ name: "notes", path: P, origin: null }], skipped: [{ path: "/Users/o/My-Repositories/x", reason: "not a git repository" }] };
  const created: string[] = [];
  const { call } = setup({ listener: { macProjects: async () => list, macCreateProject: async (name) => { created.push(name); return { name, path: `/Users/o/My-Repositories/${name}`, origin: null }; } } });
  const got = await call("GET", "/api/mac/projects");
  expect(got.status).toBe(200);
  expect(await got.json()).toEqual(list);
  const made = await call("POST", "/api/mac/projects", { name: "male-ja" });
  expect(made.status).toBe(201);
  expect(await made.json()).toEqual({ name: "male-ja", path: "/Users/o/My-Repositories/male-ja", origin: null });
  expect(created).toEqual(["male-ja"]);
  expect((await call("POST", "/api/mac/projects", { name: 5 })).status).toBe(400);
  expect((await call("POST", "/api/mac/projects", null)).status).toBe(400);
  expect(created).toEqual(["male-ja"]);

  const untrusted = setup({ remoteAddr: "172.18.0.5", listener: { macProjects: async () => { throw new Error("must not be called"); }, macCreateProject: async () => { throw new Error("must not be called"); } } });
  expect((await untrusted.call("GET", "/api/mac/projects")).status).toBe(403);
  expect((await untrusted.call("POST", "/api/mac/projects", { name: "x" })).status).toBe(403);
});

test("the projects proxy maps the listener's refusal, an offline Mac and a missing Mac host", async () => {
  const refusing = setup({ listener: { macCreateProject: async () => { throw new ListenerError(409, "notes already exists", "exists"); },
    macProjects: async () => { throw new TypeError("fetch failed"); } } });
  const exists = await refusing.call("POST", "/api/mac/projects", { name: "notes" });
  expect(exists.status).toBe(409);
  expect(await exists.json()).toEqual({ error: "notes already exists", code: "exists" });
  const off = await refusing.call("GET", "/api/mac/projects");
  expect(off.status).toBe(503);
  expect(await off.json()).toEqual({ error: "the Mac is offline: fetch failed", code: "mac-offline" });

  const none = setup({ mac: false });
  const r = await none.call("GET", "/api/mac/projects");
  expect(r.status).toBe(503);
  expect(await r.json()).toEqual({ error: "Mac sessions are not configured: set DEVD_MAC_URL", code: "mac-unavailable" });
});
