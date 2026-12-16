import { afterEach, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { leaseAccount } from "../src/accountLease";
import { PLANE_DELETE_TOOLS } from "../src/claudeSetup";
import { ACCOUNT_POOL_DEFAULTS, DEFAULT_CONFIG } from "../src/config";
import { activeLeases, getMacSessionSecret, getRepoAgent, getSession, insertAccount, insertSession, listEvents, openDb, upsertAccountUsage, type SessionRow } from "../src/db";
import type { Database } from "bun:sqlite";
import { ListenerError, type ListenerClient } from "../src/listener";
import { MacHost, MacOfflineError, MacUnavailableError, type MacHostDeps } from "../src/macHost";
import { SessionManager, type MacOpenRequest } from "../src/sessions";
import { macListenerStub } from "./helpers/apiHarness";
import { FakeOps } from "./helpers/macOps";

const tmpDirs: string[] = [];
afterEach(() => { while (tmpDirs.length) rmSync(tmpDirs.pop()!, { recursive: true, force: true }); });

function setup() {
  const root = mkdtempSync(join(tmpdir(), "devd-mac-open-"));
  tmpDirs.push(root);
  const db = openDb(":memory:");
  const ops = new FakeOps(db);
  const mgr = new SessionManager({ db, cfg: structuredClone(DEFAULT_CONFIG), root, image: "alpine:3", controlRoot: join(root, "ctl"), mac: ops });
  return { db, ops, mgr, controlRoot: join(root, "ctl") };
}

const req: MacOpenRequest = { source: { kind: "devbox", folder: "lnrt", project: "lnrt", repo: "web", cloneUrl: "https://g/web.git" }, agent: "claude" };
const activeLeasesFor = (db: Database, id: string) => activeLeases(db, Date.now(), 3600_000).filter((l) => l.session_id === id);
// activeLeases joins the session row, so a deleted row hides an unreleased lease: read released_at directly too.
const unreleased = (db: Database, id: string) => db.query(`SELECT id FROM account_leases WHERE session_id=? AND released_at IS NULL`).all(id);

test("openMac reserves the id, leases with the session id, inserts a container-less row and records the worktree", async () => {
  const { db, ops, mgr } = setup();
  const r = await mgr.openMac(req);
  expect(r.created).toBe(true);
  expect(r.session.id).toBe("dev-lnrt-web");
  expect(getSession(db, "dev-lnrt-web")).toMatchObject({ host: "mac", container: "", port_base: -1, runtime: "tmux", agent: "claude", status: "running",
    branch: "session/web-1", local_path: "/Users/o/My-Repositories/web", local_worktree: "/Users/o/My-Repositories/.devbox-worktrees/web-1" });
  expect(ops.ensured).toEqual([["web", "https://g/web.git"]]);
  expect(ops.leased).toEqual([["claude", "dev-lnrt-web", "lnrt/web", "lnrt", "web"]]);
  expect(getMacSessionSecret(db, "dev-lnrt-web")).toMatch(/^[0-9a-f]{64}$/);
  expect(ops.started[0]).toMatchObject({ id: "dev-lnrt-web", repoPath: "/Users/o/My-Repositories/web", worktreeName: "web-1", branch: "session/web-1",
    secret: getMacSessionSecret(db, "dev-lnrt-web")! });
  expect(getRepoAgent(db, "lnrt", "lnrt", "web")).toBe("claude");
  expect(listEvents(db, { session: "dev-lnrt-web", type: "open" })[0]!.data).toBe(JSON.stringify({ host: "mac", base: "origin/main", worktree: "/Users/o/My-Repositories/.devbox-worktrees/web-1" }));
  // A second session of the repo gets the next number, its own branch, worktree, port_base and secret.
  const second = await mgr.openMac({ ...req, agent: "codex" });
  expect(getSession(db, second.session.id)).toMatchObject({ id: "dev-lnrt-web-2", branch: "session/web-2", port_base: -2, agent: "codex",
    local_worktree: "/Users/o/My-Repositories/.devbox-worktrees/web-2" });
  expect(getMacSessionSecret(db, "dev-lnrt-web-2")).not.toBe(getMacSessionSecret(db, "dev-lnrt-web"));
});

test("a local project gets folder/project mac and its folder name as repo, and is never cloned", async () => {
  const { db, ops, mgr } = setup();
  await mgr.openMac({ source: { kind: "local", path: "/Users/o/My-Repositories/male-ja" }, agent: "codex", prompt: "fix the build" });
  expect(getSession(db, "dev-mac-male-ja")).toMatchObject({ folder: "mac", project: "mac", repo: "male-ja", local_path: "/Users/o/My-Repositories/male-ja", agent: "codex" });
  expect(ops.ensured).toEqual([]);
  expect(ops.leased).toEqual([["codex", "dev-mac-male-ja", "mac/male-ja", "mac", "male-ja"]]);
  expect(ops.started[0]).toMatchObject({ repoPath: "/Users/o/My-Repositories/male-ja", worktreeName: "male-ja-mac-1", branch: "session/male-ja-mac-1", prompt: "fix the build" });
});

test("a worktree name another Mac row holds is bumped with the project", async () => {
  const { db, ops, mgr } = setup();
  const other: SessionRow = { id: "dev-mac-web", folder: "mac", project: "mac", repo: "web", container: "", port_base: -1, status: "running", solo: 0,
    created_at: 0, last_active_at: 0, important: 0, agent: "claude", host: "mac", local_path: "/Users/o/My-Repositories/web", branch: "session/web-1",
    local_worktree: "/Users/o/My-Repositories/.devbox-worktrees/web-1" };
  insertSession(db, other);
  await mgr.openMac(req);
  expect(ops.started[0]).toMatchObject({ id: "dev-lnrt-web", worktreeName: "web-lnrt-1", branch: "session/web-lnrt-1" });
  expect(getSession(db, "dev-lnrt-web")).toMatchObject({ port_base: -2, branch: "session/web-lnrt-1" });
});

test("two projects over the same Mac folder, live together, get distinct worktrees and branches", async () => {
  const { db, ops, mgr } = setup();
  await mgr.openMac(req);
  await mgr.openMac({ source: { kind: "local", path: "/Users/o/My-Repositories/web" }, agent: "claude" });
  expect(ops.started.map((r) => [r.id, r.repoPath, r.worktreeName, r.branch])).toEqual([
    ["dev-lnrt-web", "/Users/o/My-Repositories/web", "web-1", "session/web-1"],
    ["dev-mac-web", "/Users/o/My-Repositories/web", "web-mac-1", "session/web-mac-1"],
  ]);
  expect(getSession(db, "dev-mac-web")!.branch).toBe("session/web-mac-1");
});

test("a worktree an ended Mac session of another project kept is taken; an id whose both names are taken is skipped", async () => {
  const { db, ops, mgr } = setup();
  const kept = (id: string, sessionId: string, path: string) => db.query(`INSERT INTO ended_sessions
    (id, session_id, folder, project, repo, agent, runtime, title, ended_at, archive_dir, store_file, host, kept_worktree)
    VALUES (?, ?, 'mac', 'mac', 'web', 'claude', 'tmux', 't', 1, '/a', '/s', 'mac', ?)`).run(id, sessionId, path);
  kept("e1", "dev-mac-web", "/Users/o/My-Repositories/.devbox-worktrees/web-1");
  await mgr.openMac(req);
  expect(ops.started[0]).toMatchObject({ id: "dev-lnrt-web", worktreeName: "web-lnrt-1", branch: "session/web-lnrt-1" });
  kept("e2", "dev-mac-web-2", "/Users/o/My-Repositories/.devbox-worktrees/web-2");
  kept("e3", "dev-other-web-2", "/Users/o/My-Repositories/.devbox-worktrees/web-lnrt-2");
  // No start could use number 2 (every later one would be refused on it), so the next number is taken.
  expect((await mgr.openMac(req)).session.id).toBe("dev-lnrt-web-3");
  expect(ops.started[1]).toMatchObject({ worktreeName: "web-3", branch: "session/web-3" });
  expect(getSession(db, "dev-lnrt-web-2")).toBeNull();
});

test("openMac without a Mac host refuses as unavailable", async () => {
  const root = mkdtempSync(join(tmpdir(), "devd-mac-open-"));
  tmpDirs.push(root);
  const mgr = new SessionManager({ db: openDb(":memory:"), cfg: structuredClone(DEFAULT_CONFIG), root, image: "alpine:3", controlRoot: join(root, "ctl") });
  await expect(mgr.openMac(req)).rejects.toThrow(new MacUnavailableError("Mac sessions are not configured: set DEVD_MAC_URL"));
});

test("an id whose ended Mac session kept its worktree is skipped (its worktree and branch are still on the Mac)", async () => {
  const { db, ops, mgr } = setup();
  const ended = (id: string, sessionId: string, host: string, kept: string | null) => db.query(`INSERT INTO ended_sessions
    (id, session_id, folder, project, repo, agent, runtime, title, ended_at, archive_dir, store_file, host, kept_worktree)
    VALUES (?, ?, 'lnrt', 'lnrt', 'web', 'claude', 'tmux', 't', 1, '/a', '/s', ?, ?)`).run(id, sessionId, host, kept);
  ended("e1", "dev-lnrt-web", "mac", "/Users/o/My-Repositories/.devbox-worktrees/web-1");
  // Neither an ended Mac session that took its worktree with it nor an ended VPS session blocks a number.
  ended("e2", "dev-lnrt-web-2", "mac", null);
  ended("e3", "dev-lnrt-web-3", "vps", "/srv/dev/_sessions/dev-lnrt-web-3");
  expect((await mgr.openMac(req)).session.id).toBe("dev-lnrt-web-2");
  expect(ops.started[0]).toMatchObject({ worktreeName: "web-2", branch: "session/web-2" });
  expect((await mgr.openMac(req)).session.id).toBe("dev-lnrt-web-3");
});

test("a refusal from the listener rolls back row, secret and lease and returns its reason", async () => {
  const { db, ops, mgr } = setup();
  ops.startError = new ListenerError(409, "account acc9 is not logged in on this Mac: run claude login", "profile-missing");
  const err = await mgr.openMac(req).catch((e: unknown) => e);
  expect(err).toBe(ops.startError);
  expect((err as Error).message).toContain("account acc9 is not logged in on this Mac");
  expect(getSession(db, "dev-lnrt-web")).toBeNull();
  expect(getMacSessionSecret(db, "dev-lnrt-web")).toBeNull();
  expect(activeLeasesFor(db, "dev-lnrt-web")).toEqual([]);
  expect(unreleased(db, "dev-lnrt-web")).toEqual([]);
  // The listener rolled back itself, so devd does not end anything there.
  expect(ops.ended).toEqual([]);
  // The id is free again.
  ops.startError = undefined;
  expect((await mgr.openMac(req)).session.id).toBe("dev-lnrt-web");
});

test("a start whose outcome is unknown ends it on the Mac first, and keeps the row stopped when that fails too", async () => {
  const { db, ops, mgr } = setup();
  ops.startError = new DOMException("timed out", "TimeoutError");
  await expect(mgr.openMac(req)).rejects.toThrow(/timed out/);
  expect(ops.ended).toEqual([["dev-lnrt-web", { force: true, keepWorktree: false }]]);
  expect(getSession(db, "dev-lnrt-web")).toBeNull();
  expect(unreleased(db, "dev-lnrt-web")).toEqual([]);
  ops.endError = new Error("unreachable");
  const err = (await mgr.openMac(req).then(() => null, (e: unknown) => e)) as Error;
  expect(err.message).toBe("timed out; the Mac side could not be cleaned up (unreachable), so session dev-lnrt-web is kept — end it to clean up");
  expect(err).toMatchObject({ status: 503, code: "mac-offline" });
  expect(getSession(db, "dev-lnrt-web")!.status).toBe("stopped");
  // Kept with its secret, so an end can still reach the Mac side; the lease goes now.
  expect(getMacSessionSecret(db, "dev-lnrt-web")).toMatch(/^[0-9a-f]{64}$/);
  expect(unreleased(db, "dev-lnrt-web")).toEqual([]);
  expect(mgr.busy("dev-lnrt-web")).toBe(false);
});

test("not ready (offline, vault locked, no DEVD_MAC_URL) refuses before any id or lease", async () => {
  for (const notReady of [new MacOfflineError("connect ECONNREFUSED 100.64.0.2:7777"), new MacUnavailableError("the vault is locked: unlock it first"),
    new MacUnavailableError("Mac sessions are not configured: set DEVD_MAC_URL")]) {
    const { db, ops, mgr } = setup();
    ops.notReady = notReady;
    await expect(mgr.openMac(req)).rejects.toBe(notReady);
    expect(ops.ensured).toEqual([]);
    expect(ops.leased).toEqual([]);
    expect(ops.started).toEqual([]);
    expect(getSession(db, "dev-lnrt-web")).toBeNull();
    expect(mgr.openProgressFor({ folder: "lnrt", project: "lnrt", repo: "web" })).toBeNull();
  }
});

test("a failed clone leaves no row and no lease", async () => {
  const { db, ops, mgr } = setup();
  ops.ensureRepo = async () => { throw new ListenerError(502, "git clone failed: repository not found", "clone-failed"); };
  await expect(mgr.openMac(req)).rejects.toThrow("git clone failed");
  expect(ops.leased).toEqual([]);
  expect(getSession(db, "dev-lnrt-web")).toBeNull();
});

test("a start request that cannot be built releases the lease and inserts nothing", async () => {
  const { db, ops, mgr } = setup();
  ops.startRequest = () => { throw new Error("MCP server bad is not an object, so Claude cannot start with it"); };
  await expect(mgr.openMac(req)).rejects.toThrow("MCP server bad");
  expect(ops.leased).toHaveLength(1);
  expect(unreleased(db, "dev-lnrt-web")).toEqual([]);
  expect(getSession(db, "dev-lnrt-web")).toBeNull();
  expect(ops.started).toEqual([]);
  expect(ops.ended).toEqual([]);
});

test("clone progress is reported as the clone step, then worktree while the Mac starts the session", async () => {
  const { ops, mgr } = setup();
  let releaseClone!: () => void, releaseStart!: () => void;
  ops.ensureGate = new Promise((r) => { releaseClone = r; });
  ops.startGate = new Promise((r) => { releaseStart = r; });
  const key = { folder: "lnrt", project: "lnrt", repo: "web" };
  const opening = mgr.openMac({ ...req, requestId: "req-1" });
  await Bun.sleep(0);
  expect(mgr.openProgressFor(key)).toMatchObject({ step: "clone", requestId: "req-1" });
  // The id is reserved while the clone runs: a VPS open of the same repo is refused, not raced.
  expect(mgr.busy("dev-lnrt-web")).toBe(true);
  releaseClone();
  await Bun.sleep(0);
  const mid = mgr.openProgressFor(key)!;
  expect(mid.step).toBe("worktree");
  expect(mid.phases!.map((p) => p.step)).toEqual(["clone", "worktree"]);
  releaseStart();
  const r = await opening;
  expect(r.phases!.map((p) => p.step)).toEqual(["clone", "worktree"]);
  expect(r.phases!.every((p) => p.endedAt !== undefined)).toBe(true);
  expect(mgr.openProgressFor(key)).toBeNull();
  expect(mgr.busy("dev-lnrt-web")).toBe(false);
});

// MacHost: readiness, lease and the start request.

function hostDeps(over: Partial<MacHostDeps> = {}): MacHostDeps & { calls: unknown[][] } {
  const calls: unknown[][] = [];
  const listener: ListenerClient = {
    open: async () => {}, openUrl: async () => {}, notify: () => {}, proxyBridge: async () => {},
    clipboard: async () => ({ status: 204, contentType: null, body: new Uint8Array() }),
    dbRequest: async () => {}, sshApproval: async () => {},
    ...macListenerStub,
  };
  return {
    calls,
    db: openDb(":memory:"), listener, devdUrl: "http://100.64.0.1:4300", listenerConfigured: () => true, vaultReady: () => true,
    mcpServers: () => ({}),
    claudeLease: (...a) => { calls.push(["claudeLease", ...a]); return { accountId: "acc1", label: "a@x.cz (Org, s.r.o.)" }; },
    codexSelect: () => { calls.push(["codexSelect"]); return { accountId: "cx1", label: "c@x.cz" }; },
    log: (...a) => calls.push(["log", ...a]),
    ...over,
  };
}

/** The offline state is set by the listener poll (a later task); tests set it directly. */
class TestHost extends MacHost {
  goOffline(reason: string) { this.health = { online: false, reason }; }
}

test("requireReady checks configuration, listener, vault and the Mac, in that order; requireOnline skips the vault", () => {
  const msg = (f: () => void) => { try { f(); return null; } catch (e) { return [(e as Error).constructor.name, (e as Error).message, (e as { code?: string }).code]; } };
  expect(msg(() => new MacHost(hostDeps({ devdUrl: undefined, listenerConfigured: () => false })).requireReady()))
    .toEqual(["MacUnavailableError", "Mac sessions are not configured: set DEVD_MAC_URL", "mac-unavailable"]);
  expect(msg(() => new MacHost(hostDeps({ listenerConfigured: () => false, vaultReady: () => false })).requireReady()))
    .toEqual(["MacUnavailableError", "the listener is not configured (DEVD_LISTENER_URL / listenerToken)", "mac-unavailable"]);
  const locked = new TestHost(hostDeps({ vaultReady: () => false }));
  expect(msg(() => locked.requireReady())).toEqual(["MacUnavailableError", "the vault is locked: unlock it first", "mac-unavailable"]);
  // End, changes and the terminal need no vault: a devd restart locks it.
  expect(msg(() => locked.requireOnline())).toBeNull();
  const host = new TestHost(hostDeps());
  expect(host.online()).toBeNull();
  expect(msg(() => host.requireReady())).toBeNull();
  host.goOffline("connect ECONNREFUSED 100.64.0.2:7777");
  expect(host.online()).toBe(false);
  expect(host.offlineReason()).toBe("connect ECONNREFUSED 100.64.0.2:7777");
  expect(msg(() => host.requireReady())).toEqual(["MacOfflineError", "the Mac is offline: connect ECONNREFUSED 100.64.0.2:7777", "mac-offline"]);
  expect(msg(() => host.requireOnline())).toEqual(["MacOfflineError", "the Mac is offline: connect ECONNREFUSED 100.64.0.2:7777", "mac-offline"]);
  expect(msg(() => new MacHost(hostDeps({ devdUrl: undefined })).requireOnline())).toEqual(["MacUnavailableError", "Mac sessions are not configured: set DEVD_MAC_URL", "mac-unavailable"]);
});

test("no Claude account in the pool refuses instead of starting on the default login", () => {
  const host = new MacHost(hostDeps({ claudeLease: () => ({ accountId: null, label: null }) }));
  expect(() => host.lease("claude", "dev-lnrt-web", "lnrt/web", "lnrt", "web")).toThrow(new MacUnavailableError("no Claude pool account is available for a Mac session"));
});

test("a Claude lease passes the open's own project and repo, so a project pinned to acc2 runs on acc2", () => {
  const db = openDb(":memory:");
  insertAccount(db, { id: "acc1", label: "a@x.cz", disabled: 0, quarantined_at: null, added_at: 1 });
  insertAccount(db, { id: "acc2", label: "b@x.cz", disabled: 0, quarantined_at: null, added_at: 2 });
  for (const [id, five] of [["acc1", 20], ["acc2", 70]] as const) {
    upsertAccountUsage(db, { account_id: id, five_hour_pct: five, five_hour_resets_at: Date.now() + 3600_000, seven_day_pct: 10,
      seven_day_resets_at: Date.now() + 36_000_000, limits_json: "[]", fetched_at: Date.now(), error: null });
  }
  const settings = { ...ACCOUNT_POOL_DEFAULTS, projectAccounts: { shop: "acc2" } };
  const host = new MacHost(hostDeps({ db,
    claudeLease: (sessionId, label, project, repo) => leaseAccount(db, settings, { client: "mac", sessionId, label, project, repo }, Date.now()) }));
  expect(host.lease("claude", "dev-shop-app", "shop/app", "shop", "app")).toEqual({ accountId: "acc2", label: "b@x.cz" });
  expect(host.lease("claude", "dev-mac-notes", "mac/notes", "mac", "notes")).toEqual({ accountId: "acc1", label: "a@x.cz" });
});

test("a Codex session takes the account CodexAccounts selects, and its refusal passes through with its status", () => {
  const d = hostDeps();
  expect(new MacHost(d).lease("codex", "dev-mac-notes", "mac/notes", "mac", "notes")).toEqual({ accountId: "cx1", label: "c@x.cz" });
  expect(d.calls).toEqual([["codexSelect"]]);
  const refusal = Object.assign(new Error("No enabled Codex account is available in this session."), { status: 409 });
  expect(() => new MacHost(hostDeps({ codexSelect: () => { throw refusal; } })).lease("codex", "dev-mac-notes", "mac/notes", "mac", "notes")).toThrow(refusal);
});

const startArgs = { id: "dev-mac-notes", project: "mac", repo: "notes", repoPath: "/Users/o/My-Repositories/notes", worktreeName: "notes-1",
  branch: "session/notes-1", accountId: "acc1", accountLabel: "a@x.cz (Org, s.r.o.)", secret: "ab".repeat(32) };

test("the start request carries devd's OTEL env and the vault's MCP servers for Claude", () => {
  const host = new MacHost(hostDeps({ mcpServers: () => ({ plane: { command: "uvx", args: ["plane-mcp-server@1"], startup_timeout_sec: 30 } }) }));
  expect(host.startRequest({ ...startArgs, agent: "claude", prompt: "fix the build" })).toEqual({
    id: "dev-mac-notes", repoPath: "/Users/o/My-Repositories/notes", worktreeName: "notes-1", branch: "session/notes-1", agent: "claude",
    accountId: "acc1", secret: "ab".repeat(32), devdUrl: "http://100.64.0.1:4300", prompt: "fix the build",
    env: {
      CLAUDE_CODE_ENABLE_TELEMETRY: "1", OTEL_METRICS_EXPORTER: "otlp", OTEL_EXPORTER_OTLP_PROTOCOL: "http/json",
      OTEL_EXPORTER_OTLP_ENDPOINT: "http://100.64.0.1:4300", OTEL_METRIC_EXPORT_INTERVAL: "10000",
      OTEL_RESOURCE_ATTRIBUTES: "devbox.session.id=dev-mac-notes,project=mac,repo=notes,devbox.host=mac,devbox.account=a@x.cz (Org  s.r.o.)",
    },
    claude: {
      mcpConfig: JSON.stringify({ mcpServers: { plane: { command: "uvx", args: ["plane-mcp-server@1"] } } }),
      denyTools: PLANE_DELETE_TOOLS.map((t) => `mcp__plane__${t}`),
    },
  });
});

test("a Claude start request denies the Plane delete tools of every Plane server in the session's set, and nothing else", () => {
  const host = new MacHost(hostDeps({ mcpServers: () => ({
    lnrt: { command: "uv", args: ["run", "--with", "plane-mcp-server", "shim.py"] }, ctx: { url: "https://c7" }, phd: { command: "uvx", args: ["plane-mcp-server"] },
  }) }));
  const deny = host.startRequest({ ...startArgs, agent: "claude" }).claude!.denyTools;
  expect(deny).toHaveLength(2 * PLANE_DELETE_TOOLS.length);
  expect(deny).toContain("mcp__lnrt__delete_work_item");
  expect(deny).toContain("mcp__phd__delete_project");
  expect(deny.some((t) => t.startsWith("mcp__ctx__"))).toBe(false);
  expect(new MacHost(hostDeps()).startRequest({ ...startArgs, agent: "claude" }).claude!.denyTools).toEqual([]);
});

test("a Codex start request carries -c overrides and logs the servers Codex cannot take", () => {
  const d = hostDeps({ mcpServers: () => ({ ctx: { url: "https://c7" }, bad: 5 }) });
  const r = new MacHost(d).startRequest({ ...startArgs, agent: "codex" });
  expect(r.codex).toEqual({ configOverrides: ['mcp_servers.ctx={url="https://c7"}'] });
  expect(r.claude).toBeUndefined();
  expect(r.prompt).toBeUndefined();
  expect(d.calls).toEqual([["log", "dev-mac-notes", "mac-mcp-skipped", { names: ["bad"] }]]);
});

test("a Claude and a Codex start leave out vault servers that run from a container path and log them", () => {
  const servers = () => ({
    "team-docs": { command: "node", args: ["/opt/devbox-tools/docs-mcp/server.mjs"] },
    xcode: { command: "/opt/mac-mcp-bridge/bridge.py", args: ["/opt/mac-mcp/xcode/registration.json"] },
    ctx: { url: "https://c7" },
  });
  const log = ["log", "dev-mac-notes", "mac-mcp-container-only", { names: ["team-docs", "xcode"] }];
  const claude = hostDeps({ mcpServers: servers });
  expect(new MacHost(claude).startRequest({ ...startArgs, agent: "claude" }).claude!.mcpConfig).toBe(JSON.stringify({ mcpServers: { ctx: { url: "https://c7" } } }));
  expect(claude.calls).toEqual([log]);
  const codex = hostDeps({ mcpServers: () => ({ ...servers(), bad: 5 }) });
  expect(new MacHost(codex).startRequest({ ...startArgs, agent: "codex" }).codex).toEqual({ configOverrides: ['mcp_servers.ctx={url="https://c7"}'] });
  expect(codex.calls).toEqual([log, ["log", "dev-mac-notes", "mac-mcp-skipped", { names: ["bad"] }]]);
});

test("a listener call that never got an answer is mac-offline; a listener refusal passes through as itself", async () => {
  const req = new MacHost(hostDeps()).startRequest({ ...startArgs, agent: "claude" });
  const timeout = new DOMException("The operation timed out.", "TimeoutError");
  const offline = new MacHost(hostDeps({ listener: { ...hostDeps().listener, macStart: async () => { throw timeout; }, macClone: async () => { throw new TypeError("fetch failed"); },
    macEnd: async () => { throw new TypeError("Unable to connect. Is the computer able to access the url?"); }, macChanges: async () => { throw timeout; } } }));
  const start = (await offline.start(req).then(() => null, (e: unknown) => e)) as MacOfflineError;
  expect(start).toBeInstanceOf(MacOfflineError);
  expect(start.message).toBe("the Mac is offline: The operation timed out.");
  await expect(offline.ensureRepo("web", "https://g/web.git")).rejects.toThrow(new MacOfflineError("fetch failed"));
  await expect(offline.end("dev-mac-notes", { force: false, keepWorktree: false })).rejects.toBeInstanceOf(MacOfflineError);
  await expect(offline.changes("dev-mac-notes")).rejects.toBeInstanceOf(MacOfflineError);
  const refusal = new ListenerError(400, "session id dev-mac-my.app must not contain '.'", "bad-request");
  const refusing = new MacHost(hostDeps({ listener: { ...hostDeps().listener, macStart: async () => { throw refusal; } } }));
  await expect(refusing.start(req)).rejects.toBe(refusal);
  // The listener's unconfigured error (a permanent error with a status, not an HTTP answer) is "not configured", not offline.
  const unconfigured = Object.assign(new Error("listener is not configured (DEVD_LISTENER_URL / secrets.listenerToken)"), { status: 400 });
  const bare = new MacHost(hostDeps({ listener: { ...hostDeps().listener, macProjects: async () => { throw unconfigured; } } }));
  await expect(bare.projects()).rejects.toThrow(new MacUnavailableError("listener is not configured (DEVD_LISTENER_URL / secrets.listenerToken)"));
});

test("a continue's start request carries the continue as given; the conversation check asks the listener", async () => {
  const cont = { branch: "session/notes-1", head: "a".repeat(40), adoptWorktree: false, resume: "0b1c2d3e-0000-4000-8000-0000000000aa" };
  expect(new MacHost(hostDeps()).startRequest({ ...startArgs, agent: "claude", continue: cont }).continue).toEqual(cont);
  expect(new MacHost(hostDeps()).startRequest({ ...startArgs, agent: "claude" }).continue).toBeUndefined();
  const asked: unknown[] = [];
  const host = new MacHost(hostDeps({ listener: { ...hostDeps().listener, macConversationCheck: async (r) => { asked.push(r); return { found: true }; } } }));
  expect(await host.conversation({ agent: "claude", conversationId: "c1" })).toEqual({ found: true });
  expect(asked).toEqual([{ agent: "claude", conversationId: "c1" }]);
  const offline = new MacHost(hostDeps({ listener: { ...hostDeps().listener, macConversationCheck: async () => { throw new TypeError("fetch failed"); } } }));
  await expect(offline.conversation({ agent: "claude", conversationId: "c1" })).rejects.toThrow(new MacOfflineError("fetch failed"));
});

test("ensureRepo, start, end and changes call the listener with the arguments as given", async () => {
  const seen: unknown[][] = [];
  const base = hostDeps().listener;
  const host = new MacHost(hostDeps({ listener: { ...base,
    macClone: async (repo, url) => { seen.push(["clone", repo, url]); return { path: `/Users/o/My-Repositories/${repo}`, cloned: false }; },
    macStart: async (r) => { seen.push(["start", r.id]); return base.macStart(r); },
    macEnd: async (id, o) => { seen.push(["end", id, o]); return { keptWorktree: "/k", head: null }; },
    macChanges: async (id) => { seen.push(["changes", id]); return ["a.ts"]; },
    macProjects: async () => { seen.push(["projects"]); return { roots: ["/r"], projects: [], skipped: [] }; },
    macCreateProject: async (name) => { seen.push(["create", name]); return { name, path: `/r/${name}`, origin: null }; } } }));
  expect(await host.ensureRepo("web", "https://g/web.git")).toEqual({ path: "/Users/o/My-Repositories/web", cloned: false });
  expect((await host.start(host.startRequest({ ...startArgs, agent: "claude" }))).tmux).toBe("dev-mac-notes");
  expect(await host.end("dev-mac-notes", { force: true, keepWorktree: false })).toEqual({ keptWorktree: "/k", head: null });
  expect(await host.changes("dev-mac-notes")).toEqual(["a.ts"]);
  expect(await host.projects()).toEqual({ roots: ["/r"], projects: [], skipped: [] });
  expect(await host.createProject("notes")).toEqual({ name: "notes", path: "/r/notes", origin: null });
  expect(seen).toEqual([["clone", "web", "https://g/web.git"], ["start", "dev-mac-notes"], ["end", "dev-mac-notes", { force: true, keepWorktree: false }],
    ["changes", "dev-mac-notes"], ["projects"], ["create", "notes"]]);
});

test("a Mac open makes the session's control dir for its ssh-agent, writable by the agent's uid", async () => {
  const { mgr, controlRoot } = setup();
  await mgr.openMac(req);
  expect(statSync(join(controlRoot, "dev-lnrt-web")).mode & 0o777).toBe(0o777);
});

test("a Mac start the listener refused leaves no control dir", async () => {
  const { ops, mgr, controlRoot } = setup();
  ops.startError = new ListenerError(409, "account acc9 is not logged in on this Mac: run claude login", "profile-missing");
  await expect(mgr.openMac(req)).rejects.toBe(ops.startError);
  expect(existsSync(join(controlRoot, "dev-lnrt-web"))).toBe(false);
});

test("a start whose outcome is unknown removes the control dir once the Mac is cleaned up, and keeps it with the kept row", async () => {
  const { ops, mgr, controlRoot } = setup();
  ops.startError = new DOMException("timed out", "TimeoutError");
  await expect(mgr.openMac(req)).rejects.toThrow(/timed out/);
  expect(existsSync(join(controlRoot, "dev-lnrt-web"))).toBe(false);
  ops.endError = new Error("unreachable");
  await expect(mgr.openMac(req)).rejects.toThrow(/is kept/);
  expect(existsSync(join(controlRoot, "dev-lnrt-web"))).toBe(true);
});

test("a control dir devd cannot make is a plain local error: no row, lease released, the Mac is never asked", async () => {
  const { db, ops, mgr, controlRoot } = setup();
  // A file where the control root should be: mkdir of the session's dir fails.
  writeFileSync(controlRoot, "");
  const err = (await mgr.openMac(req).then(() => null, (e: unknown) => e)) as Error;
  expect(err.message).not.toMatch(/Mac/);
  expect(ops.started).toEqual([]);
  expect(ops.ended).toEqual([]);
  expect(getSession(db, "dev-lnrt-web")).toBeNull();
  expect(unreleased(db, "dev-lnrt-web")).toEqual([]);
  chmodSync(controlRoot, 0o600);
});

test("a database write that throws after the lease and control dir release both, delete the row and rethrow the original error", async () => {
  const { db, ops, mgr, controlRoot } = setup();
  // The secret write is the second one of the block: the row is already inserted when it fails.
  db.run(`CREATE TRIGGER fail_secret BEFORE INSERT ON mac_session_secrets BEGIN SELECT RAISE(ABORT, 'secret write failed'); END`);
  await expect(mgr.openMac(req)).rejects.toThrow(/secret write failed/);
  expect(ops.started).toEqual([]);
  expect(ops.ended).toEqual([]);
  expect(getSession(db, "dev-lnrt-web")).toBeNull();
  expect(unreleased(db, "dev-lnrt-web")).toEqual([]);
  expect(existsSync(join(controlRoot, "dev-lnrt-web"))).toBe(false);
});
