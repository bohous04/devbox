import { afterEach, expect, spyOn, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Database } from "bun:sqlite";
import type { MacConversationFound, MacEndResult, MacStartRequest, MacStartResult } from "../../shared/macHost";
import { createApp } from "../src/api";
import { DEFAULT_CONFIG } from "../src/config";
import { activeLeases, getMacSessionSecret, getSession, insertLease, insertSession, listEvents, openDb, setMacSessionSecret, type SessionRow } from "../src/db";
import { endedImagesDir, getEnded, listEnded, recordEnded } from "../src/endedSessions";
import type { EndedSession } from "../../shared/ended";
import { endsInFlight } from "../src/endsInFlight";
import { ListenerError, type ListenerClient } from "../src/listener";
import { MacHost, MacOfflineError, type MacOps } from "../src/macHost";
import { SessionManager } from "../src/sessions";
import { fakeDeps } from "./helpers/apiHarness";
import { cleanupMacs, MAC, setupMac, type MacPane } from "./helpers/fakeMac";
import { png } from "./helpers/images";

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
  endError: unknown = null; offline: Error | null = null; keptWorktree: string | null = null; head: string | null = null;
  /** Runs when the Mac is asked to end, before it answers (the agent may still write until the kill). */
  onEnd: (() => void) | null = null;
  /** `log`: every end is also recorded here as ["end", id], next to the mirror's own Mac calls. */
  constructor(private readonly log: unknown[][] = []) {}
  requireReady() { throw new Error("requireReady is for a start only"); }
  requireOnline() { if (this.offline) throw this.offline; }
  ensureRepo(): Promise<{ path: string; cloned: boolean }> { throw new Error("not used"); }
  lease(): { accountId: string; label: string } { throw new Error("not used"); }
  startRequest(): MacStartRequest { throw new Error("not used"); }
  start(): Promise<MacStartResult> { throw new Error("not used"); }
  async end(id: string, o: { force: boolean; keepWorktree: boolean }): Promise<MacEndResult> {
    this.ended.push([id, o]);
    this.log.push(["end", id]);
    this.onEnd?.();
    if (this.endError) throw this.endError;
    return { keptWorktree: this.keptWorktree, head: this.head };
  }
  /** What the pre-end status check finds (null: git could not read it). */
  changed: string[] | null = [];
  changesAsked = 0;
  async changes() { this.changesAsked++; return this.changed; }
  conversation(): Promise<MacConversationFound> { throw new Error("not used"); }
}

// Fake `docker` in PATH that logs its argv, so the tests never touch the host's real docker. It answers like a
// docker without the container, which removeContainer tolerates.
const savedPath = process.env.PATH;
const tmpDirs: string[] = [];
afterEach(() => {
  cleanupMacs();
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

function setup(mac: MacOps = new FakeOps(), extra: Partial<ConstructorParameters<typeof SessionManager>[0]> = {}) {
  const root = mkdtempSync(join(tmpdir(), "devd-mac-end-"));
  tmpDirs.push(root);
  const db = openDb(":memory:");
  for (const r of [MAC_ROW, VPS_ROW]) insertSession(db, r);
  setMacSessionSecret(db, MAC_ROW.id, "a".repeat(64));
  insertLease(db, { account_id: "acc1", client: "mac", session_id: MAC_ROW.id, label: "mac/notes", created_at: Date.now(), released_at: null });
  const mgr = new SessionManager({ db, cfg: structuredClone(DEFAULT_CONFIG), root, image: "alpine:3", extraMounts: [], cmd: ["sleep", "infinity"],
    controlRoot: join(root, "ctl"), mac, ...extra });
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

test("a kept worktree that another ended row lists is listed by the new row and cleared from the old in one step", async () => {
  fakeDocker();
  const ops = new FakeOps();
  ops.keptWorktree = MAC_ROW.local_worktree!;
  const listed: EndedSession[] = [];
  const notes: string[] = [];
  const { db, mgr } = setup(ops, { onEnded: (e) => listed.push(e), notify: (_t, m) => notes.push(m) });
  recordEnded(db, { ...MAC_ROW, id: "dev-mac-notes-old" }, null, 1, { id: "dev-mac-notes-old-e1", keptWorktree: MAC_ROW.local_worktree! });
  // The clearing write fails: the new row must not stay listed next to the old one on the same worktree.
  db.run(`CREATE TRIGGER fail_clear BEFORE UPDATE OF kept_worktree ON ended_sessions BEGIN SELECT RAISE(ABORT, 'disk I/O error'); END`);
  const logged = spyOn(console, "error").mockImplementation(() => {});
  try { await mgr.end(MAC_ROW.id, "keep", { keepWorktree: true }); }
  finally { logged.mockRestore(); }
  expect(db.query(`SELECT id FROM ended_sessions WHERE kept_worktree=?`).all(MAC_ROW.local_worktree!)).toEqual([{ id: "dev-mac-notes-old-e1" }]);
  expect(db.query(`SELECT id FROM ended_sessions WHERE session_id=?`).all(MAC_ROW.id)).toEqual([]);
  expect(listed).toEqual([]);
  expect(notes).toEqual([`${MAC_ROW.id} ended, but its transcript could not be listed in the inbox (disk I/O error)`]);
  // Without the failure both writes land, and both rows are announced.
  db.run(`DROP TRIGGER fail_clear`);
  insertSession(db, MAC_ROW);
  await mgr.end(MAC_ROW.id, "keep", { keepWorktree: true });
  expect(db.query(`SELECT session_id FROM ended_sessions WHERE kept_worktree=?`).all(MAC_ROW.local_worktree!)).toEqual([{ session_id: MAC_ROW.id }]);
  expect(listed.map((e) => [e.sessionId, e.keptWorktree])).toEqual([[MAC_ROW.id, MAC_ROW.local_worktree], ["dev-mac-notes-old", null]]);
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

test("a dirty worktree refuses a non-forced end with its files before any transcript is read; clean, forced and kept ends go on", async () => {
  fakeDocker();
  const ops = new FakeOps();
  ops.changed = ["?? a.txt"];
  const reads: string[] = [];
  const { db, mgr } = setup(ops, { finalizeTranscript: async (s) => { reads.push(s.id); return { truncated: false }; } });
  await expect(mgr.end(MAC_ROW.id)).rejects.toMatchObject({ status: 409, code: "uncommitted", files: ["?? a.txt"] });
  expect(reads).toEqual([]);
  expect(ops.ended).toEqual([]);
  expect(getSession(db, MAC_ROW.id)!.status).toBe("running");
  ops.changed = ["?? a.txt"];
  await mgr.end(MAC_ROW.id, "keep", { force: true, keepWorktree: false });
  expect(ops.changesAsked).toBe(1);
  expect(reads).toEqual([MAC_ROW.id]);
  expect(ops.ended).toHaveLength(1);
});

test("a plain end goes on to the listener when the status is unknown (worktree folder gone) or the session has no record", async () => {
  for (const answer of [null, new ListenerError(404, "no session dev-mac-notes on the Mac", "no-session")]) {
    fakeDocker();
    const ops = new FakeOps();
    ops.changed = answer instanceof Error ? null : answer;
    if (answer instanceof Error) ops.changes = async () => { throw answer; };
    const reads: string[] = [];
    const { db, mgr } = setup(ops, { finalizeTranscript: async (s) => { reads.push(s.id); return { truncated: false }; } });
    await mgr.end(MAC_ROW.id);
    expect(reads).toEqual([MAC_ROW.id]);
    expect(ops.ended).toEqual([[MAC_ROW.id, { force: false, keepWorktree: false }]]);
    expect(getSession(db, MAC_ROW.id)).toBeNull();
  }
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
  const host = macHostWith(db0, { macChanges: async () => [], macEnd: async (id, o) => { calls.push([id, o]); return { keptWorktree: null, head: null }; } }, false);
  const { db, mgr } = setup(host);
  await mgr.end(MAC_ROW.id);
  expect(calls).toEqual([[MAC_ROW.id, { force: false, keepWorktree: false }]]);
  expect(getSession(db, MAC_ROW.id)).toBeNull();
});

test("a listener that does not answer is the Mac offline: the end is refused and the row stays", async () => {
  fakeDocker();
  const host = macHostWith(openDb(":memory:"), { macChanges: async () => [], macEnd: async () => { throw new TypeError("fetch failed"); } }, true);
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
    return { keptWorktree: null, head: null };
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
  const { db, end } = apiSetup(async (id, o) => { calls.push([id, o]); return { keptWorktree: null, head: null }; });
  const r = await end({ force: "yes" });
  expect(r.status).toBe(400);
  expect(await r.json()).toEqual({ error: "force must be a boolean" });
  expect(calls).toEqual([]);
  expect(getSession(db, MAC_ROW.id)!.status).toBe("running");
});

test("POST /api/sessions/:id/end while the Mac is offline answers 503 mac-offline with the reason and the row stays", async () => {
  const calls: unknown[] = [];
  const { db, end } = apiSetup(async (id, o) => { calls.push([id, o]); return { keptWorktree: null, head: null }; }, { offline: true });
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
  const { db, end } = apiSetup(async (id, o) => { calls.push([id, o]); return { keptWorktree: null, head: null }; }, { remoteAddr: "172.18.0.5" });
  const r = await end({ force: true });
  expect(r.status).toBe(403);
  expect(await r.json()).toEqual({ error: "a Mac session's forced end comes only from the dashboard or a trusted device, not from a container" });
  expect(calls).toEqual([]);
  expect(getSession(db, MAC_ROW.id)!.status).toBe("running");
});

test("POST /api/sessions/:id/end with force on a Mac row from a trusted device ends it", async () => {
  fakeDocker();
  const calls: unknown[] = [];
  const { db, end } = apiSetup(async (id, o) => { calls.push([id, o]); return { keptWorktree: null, head: null }; }, { remoteAddr: "100.64.1.2" });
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

// End keeps a Mac session's transcript: a SessionManager whose finalize steps call a real TranscriptMirror over a
// FakeMac (the listener's own MacMirror over tmp directories), as index.ts wires them for every tmux row.
const FIXTURE = join(import.meta.dir, "../../shared/fixtures/mirror/claude-transcript.jsonl");
const fixtureLines = () => readFileSync(FIXTURE, "utf8").split("\n").filter((l) => l.trim() !== "");
const SID = "11111111-2222-4333-8444-555555555555";
const SID2 = "22222222-3333-4444-8555-666666666666";
const assistantLine = (uuid: string, text: string) => JSON.stringify({ type: "assistant", uuid, message: { content: [{ type: "text", text }] } });
/** What the Mac pane probe says when the agent exited and the pane's shell runs alone. */
const NO_AGENT = { pane: { pid: 10, inMode: false, title: "" }, procs: [[10, 1, "zsh", "Mon Dec 14 22:00:00 2026"]], claude: {}, codex: {} };

function endSetup(pane: MacPane) {
  fakeDocker();
  let mgr: SessionManager | null = null;
  const t = setupMac(pane, { isEnding: (id) => mgr!.isEnding(id) });
  const ops = new FakeOps(t.mac.calls);
  mgr = new SessionManager({ db: t.db, cfg: structuredClone(DEFAULT_CONFIG), root: t.root, image: "alpine:3", extraMounts: [], cmd: ["sleep", "infinity"],
    controlRoot: join(t.root, "ctl"), mac: ops,
    finalizeTranscript: (s) => t.mirror.finalRefresh(s.id), finalizeTail: (s) => t.mirror.finalTail(s.id), releaseThread: (id) => t.mirror.release(id) });
  /** The Mac calls in order: pane, transcript (the mirror's reads) and end. */
  const order = () => t.mac.calls.map((c) => c[0]);
  return Object.assign(t, { mgr, ops, order });
}

test("ending a running Mac session reads its transcript to the end and lists it complete", async () => {
  const t = endSetup({ sid: SID, status: "idle" });
  t.write(SID, fixtureLines());
  await t.mgr.end(MAC.id);
  expect(listEnded(t.db)[0]).toMatchObject({ sessionId: MAC.id, host: "mac", transcript: "complete", topic: "List the files in the repository", threadNote: null });
  const order = t.order();
  // live read (pane, then transcript), end on the Mac, tail read
  expect(order.indexOf("pane")).toBeLessThan(order.indexOf("transcript"));
  expect(order.indexOf("transcript")).toBeLessThan(order.indexOf("end"));
  expect(order.lastIndexOf("transcript")).toBeGreaterThan(order.indexOf("end"));
  expect(getSession(t.db, MAC.id)).toBeNull();
  expect(t.docker).toEqual([]);
});

test("lines written between the live read and the kill are in the kept transcript", async () => {
  const t = endSetup({ sid: SID, status: "idle" });
  t.write(SID, fixtureLines());
  t.ops.onEnd = () => t.write(SID, [assistantLine("z1", "Last words.")]);
  await t.mgr.end(MAC.id);
  expect(listEnded(t.db)[0]).toMatchObject({ transcript: "complete", lastText: "Last words." });
});

test("a refused end archives nothing and the Chat view keeps working", async () => {
  const t = endSetup({ sid: SID, status: "idle" });
  t.write(SID, fixtureLines());
  t.ops.endError = new ListenerError(409, "uncommitted changes", "uncommitted", ["?? a.txt"]);
  await expect(t.mgr.end(MAC.id)).rejects.toMatchObject({ code: "uncommitted" });
  expect(listEnded(t.db)).toEqual([]);
  expect(getSession(t.db, MAC.id)!.status).toBe("running");
  expect(existsSync(join(t.root, "_mirrors", `${MAC.id}.sqlite`))).toBe(true);
  t.write(SID, [assistantLine("z2", "Still here.")]);
  await t.mirror.refresh(MAC.id);
  expect(t.mirror.info(MAC.id).state).toBe("live");
  expect(t.mirror.store(MAC.id).lastMessageText()).toBe("Still here.");
});

test("a session whose agent exited and whose Chat was never opened keeps the conversation its hooks named", async () => {
  const t = endSetup({});
  t.mac.locate = () => NO_AGENT;
  t.hook(SID);
  t.write(SID, fixtureLines());
  await t.mgr.end(MAC.id);
  expect(listEnded(t.db)[0]).toMatchObject({ transcript: "complete", topic: "List the files in the repository", threadNote: null });
});

test("a stopped Mac row ends with the conversation its last read pinned, read to its end", async () => {
  const t = endSetup({ sid: SID, status: "idle" });
  t.write(SID, fixtureLines());
  await t.mirror.refresh(MAC.id);
  t.db.query(`UPDATE sessions SET status='stopped' WHERE id=?`).run(MAC.id);
  t.write(SID, [assistantLine("z3", "Written after the last read.")]);
  const panes = t.order().filter((c) => c === "pane").length;
  await t.mgr.end(MAC.id);
  // A stopped row's pane is not asked; the conversation is the one the cursor holds.
  expect(t.order().filter((c) => c === "pane").length).toBe(panes);
  expect(listEnded(t.db)[0]).toMatchObject({ transcript: "complete", topic: "List the files in the repository", lastText: "Written after the last read." });
});

test("with no read and no hook the session is listed without a transcript and says why", async () => {
  const t = endSetup({});
  t.mac.locate = () => NO_AGENT;
  // A conversation in Claude's folder for the worktree: worktree names are reused, so it may be an earlier session's.
  t.write(SID, fixtureLines());
  await t.mgr.end(MAC.id);
  expect(listEnded(t.db)[0]).toMatchObject({ transcript: "missing", threadNote: "No read of the session's terminal and no hook named its conversation, so none was picked." });
  expect(t.mac.calls.filter((c) => c[0] === "transcript")).toEqual([]); // the project folder is never listed for candidates
});

test("a prompt hook of an earlier session with the same id names nothing, though its conversation is in the reused folder", async () => {
  const t = endSetup({});
  t.mac.locate = () => NO_AGENT;
  const started = t.startedNow();
  t.hook(SID, "user_prompt_submit", started - 60_000);
  t.write(SID, fixtureLines());
  await t.mgr.end(MAC.id);
  expect(listEnded(t.db)[0]).toMatchObject({ transcript: "missing", threadNote: "No read of the session's terminal and no hook named its conversation, so none was picked." });
  expect(t.mac.calls.filter((c) => c[0] === "transcript")).toEqual([]);
});

test("a prompt hook of an earlier session with the same id does not cut the pinned transcript short", async () => {
  const t = endSetup({ sid: SID, status: "idle" });
  const started = t.startedNow();
  t.write(SID, fixtureLines());
  t.write(SID2, fixtureLines().slice(0, 3));
  t.hook(SID2, "user_prompt_submit", started - 60_000);
  await t.mirror.refresh(MAC.id);
  t.mac.locate = () => NO_AGENT;
  await t.mgr.end(MAC.id);
  expect(listEnded(t.db)[0]).toMatchObject({ transcript: "complete", threadNote: null, topic: "List the files in the repository" });
});

test("a hook-named conversation with no transcript on the Mac is said, and the transcript is not complete", async () => {
  const t = endSetup({});
  t.mac.locate = () => NO_AGENT;
  t.hook(SID);
  await t.mgr.end(MAC.id);
  expect(listEnded(t.db)[0]).toMatchObject({ transcript: "truncated", threadNote: `No transcript of the conversation the session's hooks named (${SID}) was found on the Mac.` });
});

test("a newer prompt in another conversation than the pinned one cuts the transcript short and says so", async () => {
  const t = endSetup({ sid: SID, status: "idle" });
  t.write(SID, fixtureLines());
  await t.mirror.refresh(MAC.id);
  // A /clear nobody watched, then the agent exited: the last read's pin is no longer where the session ended.
  t.write(SID2, fixtureLines().slice(0, 3));
  t.hook(SID2);
  t.mac.locate = () => NO_AGENT;
  t.write(SID, [assistantLine("z4", "Tail of the pinned one.")]);
  await t.mgr.end(MAC.id);
  expect(listEnded(t.db)[0]).toMatchObject({ transcript: "truncated", lastText: "Tail of the pinned one.",
    threadNote: `The session's newest prompt was in Claude conversation (${SID2}), not the one the last read of its terminal named (${SID}); the transcript is that one.` });
});

test("a hook naming the pinned conversation keeps the transcript complete", async () => {
  const t = endSetup({ sid: SID, status: "idle" });
  t.write(SID, fixtureLines());
  t.hook(SID);
  await t.mgr.end(MAC.id);
  expect(listEnded(t.db)[0]).toMatchObject({ transcript: "complete", threadNote: null });
});

test("a final read that cannot reach the Mac's pane lists the transcript cut short", async () => {
  const t = endSetup({ sid: SID, status: "idle" });
  t.write(SID, fixtureLines());
  await t.mirror.refresh(MAC.id);
  t.mac.locate = () => { throw new Error("probe timed out"); };
  await t.mgr.end(MAC.id);
  expect(listEnded(t.db)[0]).toMatchObject({ transcript: "truncated", topic: "List the files in the repository" });
});

test("composer images go next to the archived transcript", async () => {
  const t = endSetup({ sid: SID, status: "idle" });
  t.write(SID, fixtureLines());
  const name = "0b1c2d3e-0000-4000-8000-000000000009.png";
  mkdirSync(join(t.root, "_inbox", MAC.id), { recursive: true });
  writeFileSync(join(t.root, "_inbox", MAC.id, name), png(1, 1));
  await t.mgr.end(MAC.id);
  const row = getEnded(t.db, listEnded(t.db)[0]!.id)!;
  expect(existsSync(join(endedImagesDir(row), name))).toBe(true);
  expect(existsSync(join(t.root, "_inbox", MAC.id))).toBe(false);
});

test("ending a Mac session kills its ssh-agent and removes the control dir", async () => {
  fakeDocker();
  const killed: string[] = [];
  const { mgr, root } = setup(new FakeOps(), { killSshAgent: async (id: string) => {
    killed.push(id);
    // The dir is still there when the agent is killed: its socket lives in it.
    expect(existsSync(join(root, "ctl", id))).toBe(true);
  } });
  mkdirSync(join(root, "ctl", MAC_ROW.id), { recursive: true });
  writeFileSync(join(root, "ctl", MAC_ROW.id, "ssh-agent.sock"), "");
  await mgr.end(MAC_ROW.id);
  expect(killed).toEqual([MAC_ROW.id]);
  expect(existsSync(join(root, "ctl", MAC_ROW.id))).toBe(false);
});

test("the ended Mac row records the commit its branch ended on", async () => {
  fakeDocker();
  const ops = new FakeOps();
  ops.head = "a".repeat(40);
  const { db, mgr } = setup(ops);
  await mgr.end(MAC_ROW.id);
  expect(getEnded(db, listEnded(db)[0]!.id)!.branch_head).toBe("a".repeat(40));
  expect(listEvents(db, { session: MAC_ROW.id, type: "end" })[0]!.data).toBe(JSON.stringify({ host: "mac", force: false }));
});

test("a Mac end whose branch is gone records head null and says nothing about the listener", async () => {
  fakeDocker();
  const { db, mgr } = setup(new FakeOps());
  await mgr.end(MAC_ROW.id);
  expect(getEnded(db, listEnded(db)[0]!.id)!.branch_head).toBeNull();
  expect(listEvents(db, { session: MAC_ROW.id, type: "end" })[0]!.data).toBe(JSON.stringify({ host: "mac", force: false }));
});

test("an older listener's end answer without head is recorded as unknown and the end event says the listener did not report it", async () => {
  fakeDocker();
  const host = macHostWith(openDb(":memory:"), { macChanges: async () => [], macEnd: async () => ({ keptWorktree: null }) as MacEndResult }, false);
  const { db, mgr } = setup(host);
  await mgr.end(MAC_ROW.id);
  expect(getEnded(db, listEnded(db)[0]!.id)!.branch_head).toBeNull();
  expect(listEvents(db, { session: MAC_ROW.id, type: "end" })[0]!.data).toBe(JSON.stringify({ host: "mac", force: false, branchHead: "the listener did not report it" }));
});

test("an end answer with a head that is not a commit id is recorded as unknown, loudly", async () => {
  fakeDocker();
  const errors: unknown[][] = [];
  const spy = spyOn(console, "error").mockImplementation((...a: unknown[]) => { errors.push(a); });
  try {
    const host = macHostWith(openDb(":memory:"), { macChanges: async () => [], macEnd: async () => ({ keptWorktree: null, head: "refs/heads/x" }) }, false);
    const { db, mgr } = setup(host);
    await mgr.end(MAC_ROW.id);
    expect(getEnded(db, listEnded(db)[0]!.id)!.branch_head).toBeNull();
    expect(listEvents(db, { session: MAC_ROW.id, type: "end" })[0]!.data).toBe(JSON.stringify({ host: "mac", force: false, branchHead: "the listener reported an invalid commit" }));
    expect(errors.some((a) => String(a[0]).includes("invalid branch head"))).toBe(true);
  } finally { spy.mockRestore(); }
});
