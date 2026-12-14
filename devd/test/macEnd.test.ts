import { afterEach, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Database } from "bun:sqlite";
import type { MacEndResult, MacStartRequest, MacStartResult } from "../../shared/macHost";
import { createApp } from "../src/api";
import { DEFAULT_CONFIG } from "../src/config";
import { activeLeases, getMacSessionSecret, getSession, insertLease, insertSession, listEvents, openDb, setMacSessionSecret, type SessionRow } from "../src/db";
import { listEnded } from "../src/endedSessions";
import { endsInFlight } from "../src/endsInFlight";
import { ListenerError, type ListenerClient } from "../src/listener";
import { MacHost, MacOfflineError, type MacOps } from "../src/macHost";
import { SessionManager } from "../src/sessions";
import { fakeDeps } from "./helpers/apiHarness";

const MAC_ROW: SessionRow = {
  id: "dev-mac-notes", folder: "mac", project: "mac", repo: "notes", container: "", port_base: -1, status: "running", solo: 0,
  created_at: 0, last_active_at: 0, important: 0, agent: "claude", host: "mac", runtime: "tmux", local_path: "/Users/o/My-Repositories/notes",
  branch: "session/notes-1", local_worktree: "/Users/o/My-Repositories/.devbox-worktrees/notes-1",
};
const VPS_ROW: SessionRow = {
  id: "dev-acme-web", folder: "acme", project: "portal", repo: "web", container: "devd-test-mac-end-no-such-container", port_base: 40100,
  status: "running", solo: 0, created_at: 0, last_active_at: 0, important: 0, agent: "claude",
};

/** A MacOps that records end/changes; start-side methods are never reached here. */
class FakeOps implements MacOps {
  ended: [string, { force: boolean; keepWorktree: boolean }][] = [];
  endError: unknown = null; offline: Error | null = null; keptWorktree: string | null = null;
  requireReady() { throw new Error("requireReady is for a start only"); }
  requireOnline() { if (this.offline) throw this.offline; }
  ensureRepo(): Promise<{ path: string; cloned: boolean }> { throw new Error("not used"); }
  lease(): { accountId: string; label: string } { throw new Error("not used"); }
  startRequest(): MacStartRequest { throw new Error("not used"); }
  start(): Promise<MacStartResult> { throw new Error("not used"); }
  async end(id: string, o: { force: boolean; keepWorktree: boolean }): Promise<MacEndResult> {
    this.ended.push([id, o]);
    if (this.endError) throw this.endError;
    return { keptWorktree: this.keptWorktree };
  }
  async changes() { return []; }
}

// Fake `docker` in PATH that logs its argv, so the tests never touch the host's real docker. It answers like a
// docker without the container, which removeContainer tolerates.
const savedPath = process.env.PATH;
const tmpDirs: string[] = [];
afterEach(() => {
  process.env.PATH = savedPath;
  while (tmpDirs.length) rmSync(tmpDirs.pop()!, { recursive: true, force: true });
});
function fakeDocker(): () => string[] {
  const dir = mkdtempSync(join(tmpdir(), "fake-docker-"));
  tmpDirs.push(dir);
  const log = join(dir, "log");
  writeFileSync(log, "");
  writeFileSync(join(dir, "docker"), `#!/bin/sh\necho "$*" >> "${log}"\necho "Error: No such container: x" >&2\nexit 1\n`);
  chmodSync(join(dir, "docker"), 0o755);
  process.env.PATH = `${dir}:${savedPath}`;
  return () => readFileSync(log, "utf8").trim().split("\n").filter(Boolean);
}

function setup(mac: MacOps = new FakeOps()) {
  const root = mkdtempSync(join(tmpdir(), "devd-mac-end-"));
  tmpDirs.push(root);
  const db = openDb(":memory:");
  for (const r of [MAC_ROW, VPS_ROW]) insertSession(db, r);
  setMacSessionSecret(db, MAC_ROW.id, "a".repeat(64));
  insertLease(db, { account_id: "acc1", client: "mac", session_id: MAC_ROW.id, label: "mac/notes", created_at: Date.now(), released_at: null });
  const mgr = new SessionManager({ db, cfg: structuredClone(DEFAULT_CONFIG), root, image: "alpine:3", extraMounts: [], cmd: ["sleep", "infinity"],
    controlRoot: join(root, "ctl"), mac });
  return { db, mgr, root };
}

const activeLeasesFor = (db: Database, id: string) => activeLeases(db, Date.now(), 3600_000).filter((l) => l.session_id === id);
// activeLeases joins the session row, so a deleted row hides an unreleased lease: read released_at directly too.
const unreleased = (db: Database, id: string) => db.query(`SELECT id FROM account_leases WHERE session_id=? AND released_at IS NULL`).all(id);

test("ending a clean Mac session ends it on the Mac, releases the lease, keeps the transcript record and deletes the row and secret", async () => {
  const dockerCalls = fakeDocker();
  const ops = new FakeOps();
  const { db, mgr } = setup(ops);
  expect(activeLeasesFor(db, MAC_ROW.id)).toHaveLength(1);
  await mgr.end(MAC_ROW.id);
  expect(ops.ended).toEqual([[MAC_ROW.id, { force: false, keepWorktree: false }]]);
  expect(getSession(db, MAC_ROW.id)).toBeNull();
  expect(getMacSessionSecret(db, MAC_ROW.id)).toBeNull();
  expect(listEnded(db)[0]).toMatchObject({ sessionId: MAC_ROW.id, host: "mac", transcript: "missing", keptWorktree: null, localPath: MAC_ROW.local_path });
  expect(activeLeasesFor(db, MAC_ROW.id)).toEqual([]);
  expect(unreleased(db, MAC_ROW.id)).toEqual([]);
  expect(listEvents(db, { session: MAC_ROW.id, type: "end" })[0]!.data).toBe(JSON.stringify({ host: "mac", force: false }));
  expect(endsInFlight(db)).toEqual([]);
  expect(dockerCalls()).toEqual([]);   // no removeContainer, Borg, dind or fetch-back
});

test("a Mac end that keeps its worktree records where it stayed", async () => {
  fakeDocker();
  const ops = new FakeOps();
  ops.keptWorktree = MAC_ROW.local_worktree!;
  const { db, mgr } = setup(ops);
  await mgr.end(MAC_ROW.id, "keep", { keepWorktree: true });
  expect(ops.ended).toEqual([[MAC_ROW.id, { force: false, keepWorktree: true }]]);
  expect(listEnded(db)[0]).toMatchObject({ sessionId: MAC_ROW.id, keptWorktree: MAC_ROW.local_worktree });
});

test("uncommitted changes refuse the end and keep everything; force ends it", async () => {
  const dockerCalls = fakeDocker();
  const ops = new FakeOps();
  const { db, mgr } = setup(ops);
  ops.endError = new ListenerError(409, "uncommitted changes", "uncommitted", ["?? a.txt"]);
  await expect(mgr.end(MAC_ROW.id)).rejects.toMatchObject({ status: 409, code: "uncommitted", files: ["?? a.txt"] });
  expect(getSession(db, MAC_ROW.id)!.status).toBe("running");
  expect(getMacSessionSecret(db, MAC_ROW.id)).toBe("a".repeat(64));
  expect(activeLeasesFor(db, MAC_ROW.id)).toHaveLength(1);
  expect(listEnded(db)).toEqual([]);
  expect(endsInFlight(db)).toEqual([]);
  ops.endError = null;
  await mgr.end(MAC_ROW.id, "keep", { force: true });
  expect(ops.ended.at(-1)).toEqual([MAC_ROW.id, { force: true, keepWorktree: false }]);
  expect(getSession(db, MAC_ROW.id)).toBeNull();
  expect(listEvents(db, { session: MAC_ROW.id, type: "end" })[0]!.data).toBe(JSON.stringify({ host: "mac", force: true }));
  expect(dockerCalls()).toEqual([]);
});

test("ending while the Mac is offline is refused with the reason and the row stays", async () => {
  const dockerCalls = fakeDocker();
  const ops = new FakeOps();
  ops.offline = new MacOfflineError("connect ECONNREFUSED");
  const { db, mgr } = setup(ops);
  await expect(mgr.end(MAC_ROW.id)).rejects.toThrow("the Mac is offline: connect ECONNREFUSED");
  expect(ops.ended).toEqual([]);
  expect(getSession(db, MAC_ROW.id)!.status).toBe("running");
  expect(getMacSessionSecret(db, MAC_ROW.id)).toBe("a".repeat(64));
  expect(activeLeasesFor(db, MAC_ROW.id)).toHaveLength(1);
  expect(dockerCalls()).toEqual([]);   // the failure path reads no container for a Mac row
});

function macHostWith(db: Database, listener: Partial<ListenerClient>, vaultReady: boolean) {
  return new MacHost({ db, listener: listener as ListenerClient, devdUrl: "http://100.64.0.1:4300", listenerConfigured: () => true,
    vaultReady: () => vaultReady, mcpServers: () => ({}), claudeLease: () => ({ accountId: "acc1", label: "a@x.cz" }),
    codexSelect: () => ({ accountId: "cx1", label: "c@x.cz" }) });
}

test("ending a Mac session with the vault locked succeeds (a devd restart locks it, the end does not need it)", async () => {
  fakeDocker();
  const calls: unknown[] = [];
  const db0 = openDb(":memory:");
  const host = macHostWith(db0, { macEnd: async (id, o) => { calls.push([id, o]); return { keptWorktree: null }; } }, false);
  const { db, mgr } = setup(host);
  await mgr.end(MAC_ROW.id);
  expect(calls).toEqual([[MAC_ROW.id, { force: false, keepWorktree: false }]]);
  expect(getSession(db, MAC_ROW.id)).toBeNull();
});

test("a listener that does not answer is the Mac offline: the end is refused and the row stays", async () => {
  fakeDocker();
  const host = macHostWith(openDb(":memory:"), { macEnd: async () => { throw new TypeError("fetch failed"); } }, true);
  const { db, mgr } = setup(host);
  await expect(mgr.end(MAC_ROW.id)).rejects.toBeInstanceOf(MacOfflineError);
  expect(getSession(db, MAC_ROW.id)!.status).toBe("running");
});

test("a Mac row without a Mac host refuses the end and stays", async () => {
  fakeDocker();
  const root = mkdtempSync(join(tmpdir(), "devd-mac-end-"));
  tmpDirs.push(root);
  const db = openDb(":memory:");
  insertSession(db, MAC_ROW);
  const mgr = new SessionManager({ db, cfg: structuredClone(DEFAULT_CONFIG), root, image: "alpine:3", controlRoot: join(root, "ctl") });
  await expect(mgr.end(MAC_ROW.id)).rejects.toThrow("Mac sessions are not configured: set DEVD_MAC_URL");
  expect(getSession(db, MAC_ROW.id)!.status).toBe("running");
});

test("ending a VPS session is unchanged (endLocked path): docker removes its container, the Mac is never asked", async () => {
  const dockerCalls = fakeDocker();
  const ops = new FakeOps();
  const { db, mgr } = setup(ops);
  await mgr.end(VPS_ROW.id, "keep", { force: true });
  expect(ops.ended).toEqual([]);
  expect(dockerCalls()).toContain(`rm -f ${VPS_ROW.id}`);
  expect(getSession(db, VPS_ROW.id)).toBeNull();
  expect(listEvents(db, { session: VPS_ROW.id, type: "end" })[0]!.data).toBe(JSON.stringify({}));
  expect(getSession(db, MAC_ROW.id)!.status).toBe("running");
});

function apiSetup(macEnd: ListenerClient["macEnd"], opts: { offline?: boolean; remoteAddr?: string } = {}) {
  const base = fakeDeps(opts.remoteAddr ? { remoteAddr: () => opts.remoteAddr } : {});
  tmpDirs.push(base.root, base.dashboardDir!);
  insertSession(base.db, MAC_ROW);
  const listener = { ...base.listener, macEnd };
  const mac = macHostWith(base.db, listener, true);
  if (opts.offline) (mac as unknown as { health: unknown }).health = { online: false, reason: "no answer for 45 s" };
  const mgr = new SessionManager({ db: base.db, cfg: structuredClone(DEFAULT_CONFIG), root: base.root, image: "alpine:3", controlRoot: join(base.root, "ctl"), mac });
  const app = createApp({ ...base, mgr, listener, mac });
  const end = (body?: unknown) => app.request(`/api/sessions/${MAC_ROW.id}/end`,
    { method: "POST", ...(body === undefined ? {} : { body: JSON.stringify(body), headers: { "content-type": "application/json" } }) });
  return { db: base.db, end };
}

test("POST /api/sessions/:id/end of a dirty Mac session answers 409 uncommitted with the files; force ends it", async () => {
  fakeDocker();
  const calls: unknown[] = [];
  const { db, end } = apiSetup(async (id, o) => {
    calls.push([id, o]);
    if (!o.force) throw new ListenerError(409, "uncommitted changes", "uncommitted", ["?? a.txt"]);
    return { keptWorktree: null };
  });
  const r = await end();
  expect(r.status).toBe(409);
  expect(await r.json()).toEqual({ error: "dev-mac-notes has uncommitted changes", code: "uncommitted", files: ["?? a.txt"], message: "?? a.txt" });
  expect(getSession(db, MAC_ROW.id)!.status).toBe("running");
  const forced = await end({ force: true });
  expect(forced.status).toBe(204);
  expect(calls).toEqual([[MAC_ROW.id, { force: false, keepWorktree: false }], [MAC_ROW.id, { force: true, keepWorktree: false }]]);
  expect(getSession(db, MAC_ROW.id)).toBeNull();
});

test("POST /api/sessions/:id/end with a non-boolean force is refused before anything ends", async () => {
  const calls: unknown[] = [];
  const { db, end } = apiSetup(async (id, o) => { calls.push([id, o]); return { keptWorktree: null }; });
  const r = await end({ force: "yes" });
  expect(r.status).toBe(400);
  expect(await r.json()).toEqual({ error: "force must be a boolean" });
  expect(calls).toEqual([]);
  expect(getSession(db, MAC_ROW.id)!.status).toBe("running");
});

test("POST /api/sessions/:id/end while the Mac is offline answers 503 mac-offline with the reason and the row stays", async () => {
  const calls: unknown[] = [];
  const { db, end } = apiSetup(async (id, o) => { calls.push([id, o]); return { keptWorktree: null }; }, { offline: true });
  const r = await end();
  expect(r.status).toBe(503);
  expect(await r.json()).toEqual({ error: "the Mac is offline: no answer for 45 s", code: "mac-offline" });
  expect(calls).toEqual([]);
  expect(getSession(db, MAC_ROW.id)!.status).toBe("running");
});

test("POST /api/sessions/:id/end passes another listener refusal through with its status and code", async () => {
  const { end } = apiSetup(async () => { throw new ListenerError(409, "git status failed", "status-unknown"); });
  const r = await end();
  expect(r.status).toBe(409);
  expect(await r.json()).toEqual({ error: "git status failed", code: "status-unknown" });
});

test("POST /api/sessions/:id/end with force on a Mac row from a container is refused 403 and nothing ends", async () => {
  const calls: unknown[] = [];
  const { db, end } = apiSetup(async (id, o) => { calls.push([id, o]); return { keptWorktree: null }; }, { remoteAddr: "172.18.0.5" });
  const r = await end({ force: true });
  expect(r.status).toBe(403);
  expect(await r.json()).toEqual({ error: "a Mac session's forced end comes only from the dashboard or a trusted device, not from a container" });
  expect(calls).toEqual([]);
  expect(getSession(db, MAC_ROW.id)!.status).toBe("running");
});

test("POST /api/sessions/:id/end with force on a Mac row from a trusted device ends it", async () => {
  fakeDocker();
  const calls: unknown[] = [];
  const { db, end } = apiSetup(async (id, o) => { calls.push([id, o]); return { keptWorktree: null }; }, { remoteAddr: "100.64.1.2" });
  const r = await end({ force: true });
  expect(r.status).toBe(204);
  expect(calls).toEqual([[MAC_ROW.id, { force: true, keepWorktree: false }]]);
  expect(getSession(db, MAC_ROW.id)).toBeNull();
});

test("POST /api/sessions/:id/end with force on a VPS row from a container is unchanged", async () => {
  const dockerCalls = fakeDocker();
  const base = fakeDeps({ remoteAddr: () => "172.18.0.5" });
  tmpDirs.push(base.root, base.dashboardDir!);
  insertSession(base.db, VPS_ROW);
  const mgr = new SessionManager({ db: base.db, cfg: structuredClone(DEFAULT_CONFIG), root: base.root, image: "alpine:3", controlRoot: join(base.root, "ctl") });
  const app = createApp({ ...base, mgr });
  const r = await app.request(`/api/sessions/${VPS_ROW.id}/end`, { method: "POST", body: JSON.stringify({ force: true }), headers: { "content-type": "application/json" } });
  expect(r.status).toBe(204);
  expect(dockerCalls()).toContain(`rm -f ${VPS_ROW.id}`);
  expect(getSession(base.db, VPS_ROW.id)).toBeNull();
});
