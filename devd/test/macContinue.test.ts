import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HANDOFF_PATH_TOKEN } from "../../shared/macHost";
import type { EndedSession } from "../../shared/ended";
import type { BridgeEvent } from "../../shared/thread";
import { DEFAULT_CONFIG } from "../src/config";
import { activeLeases, getSession, insertSession, listEvents, openDb, type SessionRow } from "../src/db";
import { getEnded, handoffPrompt, recordEnded, type EndedRow } from "../src/endedSessions";
import { ListenerError } from "../src/listener";
import { ContinueRefused } from "../src/macContinue";
import { MacUnavailableError } from "../src/macHost";
import { SessionManager } from "../src/sessions";
import { archivedStore } from "./helpers/endedStore";
import { FAKE_WORKTREE_ROOT, FakeOps } from "./helpers/macOps";

const tmpDirs: string[] = [];
afterEach(() => { while (tmpDirs.length) rmSync(tmpDirs.pop()!, { recursive: true, force: true }); });

const SID = "0b1c2d3e-0000-4000-8000-0000000000aa";
const TID = "019b2c3d-0000-7000-8000-0000000000bb";
const ENDED = { branch: "session/notes-mac-1", branchHead: "a".repeat(40) };
const KEPT = `${FAKE_WORKTREE_ROOT}/notes-mac-1`;
const MAC_ROW: SessionRow = {
  id: "dev-mac-notes", folder: "mac", project: "mac", repo: "notes", container: "", port_base: -1, status: "running", solo: 0,
  created_at: 0, last_active_at: 0, important: 0, agent: "claude", runtime: "tmux", host: "mac",
  local_path: "/Users/o/My-Repositories/notes", branch: ENDED.branch,
};

const convo = (harness: "claude" | "codex", thread: string, account: string | null): BridgeEvent[] => [
  { type: "thread.native", harness, nativeThreadId: thread, account, model: null },
  { type: "run.started", runId: "r1", origin: "user", nativeThreadId: null, model: null },
  { type: "message.final", runId: "r1", itemId: "u1", role: "user", text: "Fix the note sync" },
  { type: "message.final", runId: "r1", itemId: "a1", role: "assistant", text: "Synced; the conflict check now runs first." },
  { type: "run.completed", runId: "r1", nativeThreadId: thread, usage: null, costUsd: null },
];

/** A SessionManager on FakeOps and an ended Mac session as endMacLocked records it: its mirror store archived. */
function setup(o: { agent?: "claude" | "codex"; account?: string | null; keptWorktree?: string | null } = {}) {
  const root = mkdtempSync(join(tmpdir(), "devd-mac-continue-"));
  tmpDirs.push(root);
  const db = openDb(":memory:");
  const ops = new FakeOps(db);
  const listed: EndedSession[] = [];
  const mgr = new SessionManager({ db, cfg: structuredClone(DEFAULT_CONFIG), root, image: "alpine:3", controlRoot: join(root, "ctl"), mac: ops,
    onEnded: (e) => listed.push(e) });
  const agent = o.agent ?? "claude";
  const dir = join(root, "_chat-archive", "dev-mac-notes-20261215-100000");
  archivedStore(dir, "dev-mac-notes.mirror.sqlite", agent === "claude" ? convo("claude", SID, null) : convo("codex", TID, o.account ?? "acc1"));
  const e = recordEnded(db, { ...MAC_ROW, agent }, dir, 1_000, { keptWorktree: o.keptWorktree ?? null, branchHead: ENDED.branchHead })!;
  return { db, ops, mgr, listed, row: getEnded(db, e.id)!, dir, root };
}

const unreleased = (db: ReturnType<typeof openDb>) => db.query(`SELECT id FROM account_leases WHERE released_at IS NULL`).all();
const events = (db: ReturnType<typeof openDb>, id: string, type: string) => listEvents(db, { session: id, type }).map((e) => JSON.parse(e.data!));

test("a Claude session ended on the Mac continues on its branch with --resume of its conversation", async () => {
  const { db, ops, mgr, row } = setup();
  ops.found = { found: true };
  const r = await mgr.openMac({ source: { kind: "ended", row }, agent: "claude" });
  expect(r.continued).toEqual({ mode: "resume", reason: null, source: "branch" });
  expect(ops.started[0]!.continue).toEqual({ branch: ENDED.branch, head: ENDED.branchHead, adoptWorktree: false, resume: SID });
  expect(ops.started[0]!.prompt).toBeUndefined();
  expect(ops.started[0]).toMatchObject({ repoPath: "/Users/o/My-Repositories/notes", agent: "claude" });
  expect(ops.asked).toEqual([{ agent: "claude", conversationId: SID }]);
  expect(ops.ensured).toEqual([]);
  expect(getSession(db, r.session.id)!.branch).toBe(ENDED.branch); // the branch the listener used
  expect(getSession(db, r.session.id)).toMatchObject({ host: "mac", folder: "mac", project: "mac", repo: "notes", local_path: "/Users/o/My-Repositories/notes",
    local_worktree: KEPT });
  expect(events(db, r.session.id, "continue")).toEqual([{ from: row.id, mode: "resume", reason: null, source: "branch" }]);
});

test("a conversation the Mac no longer has hands off with the listener's reason", async () => {
  const { ops, mgr, row } = setup();
  ops.found = { found: false, reason: `the Claude conversation ${SID} is not on the Mac` };
  const r = await mgr.openMac({ source: { kind: "ended", row }, agent: "claude" });
  expect(r.continued).toEqual({ mode: "handoff", reason: `the Claude conversation ${SID} is not on the Mac`, source: "branch" });
  expect(ops.started[0]!.continue!.handoff).toContain("## User");
  expect(ops.started[0]!.continue!.resume).toBeUndefined();
  expect(ops.started[0]!.prompt).toBe(handoffPrompt(row, `the Claude conversation ${SID} is not on the Mac`, "claude", HANDOFF_PATH_TOKEN));
});

test("another agent hands off without a reason and the Mac is not asked about the conversation", async () => {
  const { ops, mgr, row } = setup();
  const r = await mgr.openMac({ source: { kind: "ended", row }, agent: "codex" });
  expect(r.continued).toEqual({ mode: "handoff", reason: null, source: "branch" });
  expect(ops.asked).toEqual([]);
  expect(ops.started[0]).toMatchObject({ agent: "codex", prompt: handoffPrompt(row, null, "codex", HANDOFF_PATH_TOKEN) });
  expect(ops.started[0]!.prompt).toContain("It ran on Claude Code, not on you");
  expect(ops.leased).toEqual([["codex", r.session.id, "mac/notes", "mac", "notes"]]);
});

test("a Codex conversation in another account than the one leased hands off and names both", async () => {
  const { ops, mgr, row } = setup({ agent: "codex", account: "acc1" });
  ops.account = { accountId: "acc2", label: "c@x.cz" };
  const r = await mgr.openMac({ source: { kind: "ended", row }, agent: "codex" });
  expect(r.continued).toEqual({ mode: "handoff", reason: "the Codex conversation is in account acc1, and this session got acc2", source: "branch" });
  expect(ops.asked).toEqual([]);
  expect(ops.started[0]!.prompt).toStartWith("(The earlier conversation could not be resumed: the Codex conversation is in account acc1, and this session got acc2.");
});

test("a Codex conversation in the leased account is looked up there and resumed", async () => {
  const { ops, mgr, row } = setup({ agent: "codex", account: "acc1" });
  const r = await mgr.openMac({ source: { kind: "ended", row }, agent: "codex" });
  expect(r.continued).toEqual({ mode: "resume", reason: null, source: "branch" });
  expect(ops.asked).toEqual([{ agent: "codex", accountId: "acc1", conversationId: TID }]);
  expect(ops.started[0]!.continue).toEqual({ branch: ENDED.branch, head: ENDED.branchHead, adoptWorktree: false, resume: TID });
});

test("an ended row without a recorded commit is refused and nothing is leased or started", async () => {
  const { db, ops, mgr, row } = setup();
  const refused = mgr.openMac({ source: { kind: "ended", row: { ...row, branch_head: null } }, agent: "claude" });
  await expect(refused).rejects.toBeInstanceOf(ContinueRefused);
  await expect(refused).rejects.toThrow("devd has no record of the commit this session's branch ended on: it ended before devd recorded it, "
    + "the branch was already gone, or the Mac listener did not report it (update the listener). Its branch cannot be found safely; start a new session instead");
  await expect(mgr.openMac({ source: { kind: "ended", row: { ...row, local_path: null } }, agent: "claude" }))
    .rejects.toThrow(new ContinueRefused("this session's folder on the Mac was not recorded, so there is no repo to continue it in; start a new session instead"));
  await expect(mgr.openMac({ source: { kind: "ended", row: { ...row, branch: "main" } }, agent: "claude" }))
    .rejects.toThrow(new ContinueRefused("this session's branch main is not a session branch (session/...), so it is not continued on; start a new session instead"));
  expect(ops.started).toEqual([]);
  expect(ops.asked).toEqual([]);
  expect(activeLeases(db, Date.now(), 1e9)).toEqual([]);
  expect(unreleased(db)).toEqual([]);
  expect(getSession(db, "dev-mac-notes")).toBeNull();
});

test("nothing to hand off is refused with the reason it could not resume", async () => {
  const { db, ops, mgr, row, dir } = setup();
  rmSync(join(dir, "dev-mac-notes.mirror.sqlite"));
  ops.found = { found: false, reason: `the Claude conversation ${SID} is not on the Mac` };
  await expect(mgr.openMac({ source: { kind: "ended", row }, agent: "claude" })).rejects.toThrow(new ContinueRefused(
    `there is nothing to hand off: the transcript of ${row.id} is missing: ${join(dir, "dev-mac-notes.mirror.sqlite")}, and the Claude conversation ${SID} is not on the Mac`));
  expect(ops.started).toEqual([]);
  expect(unreleased(db)).toEqual([]);
  expect(getSession(db, "dev-mac-notes")).toBeNull();
});

test("a malformed conversation check is refused, never read as found or as a handoff", async () => {
  const { db, ops, mgr, row } = setup();
  ops.found = { found: false } as never;
  await expect(mgr.openMac({ source: { kind: "ended", row }, agent: "claude" }))
    .rejects.toThrow('the Mac listener answered the conversation check with {"found":false}, which is neither found nor a reason');
  expect(ops.started).toEqual([]);
  expect(unreleased(db)).toEqual([]);
});

test("a listener without the conversation check (a bare 404) refuses as one to update; a 404 with a code passes through", async () => {
  const { db, ops, mgr, row } = setup();
  ops.conversationError = new ListenerError(404, "listener returned 404");
  await expect(mgr.openMac({ source: { kind: "ended", row }, agent: "claude" }))
    .rejects.toThrow(new MacUnavailableError("the Mac listener predates continuing a session; update it"));
  expect(ops.started).toEqual([]);
  expect(unreleased(db)).toEqual([]);
  expect(getSession(db, "dev-mac-notes")).toBeNull();
  ops.conversationError = new ListenerError(404, "no such account", "no-account");
  await expect(mgr.openMac({ source: { kind: "ended", row }, agent: "claude" })).rejects.toBe(ops.conversationError);
});

test("a kept worktree is taken over and the ended row stops listing it", async () => {
  const { db, ops, mgr, listed, row } = setup({ keptWorktree: KEPT });
  const r = await mgr.openMac({ source: { kind: "ended", row }, agent: "claude" });
  // The kept worktree still holds the ended session's number, so the new session gets the next one.
  expect(r.session.id).toBe("dev-mac-notes-2");
  expect(ops.started[0]).toMatchObject({ worktreeName: "notes-mac-2", branch: "session/notes-mac-2" });
  expect(ops.started[0]!.continue).toMatchObject({ branch: ENDED.branch, adoptWorktree: true });
  expect(r.continued).toEqual({ mode: "resume", reason: null, source: "kept-worktree" });
  expect(getSession(db, r.session.id)).toMatchObject({ branch: ENDED.branch, local_worktree: KEPT });
  expect(getEnded(db, row.id)!.kept_worktree).toBeNull();
  expect(listed).toEqual([expect.objectContaining({ id: row.id, keptWorktree: null })]);
  // A kept worktree of another name is not this branch's: it is left where it is.
  const other = setup({ keptWorktree: `${FAKE_WORKTREE_ROOT}/notes-other` });
  await other.mgr.openMac({ source: { kind: "ended", row: other.row }, agent: "claude" });
  expect(other.ops.started[0]!.continue!.adoptWorktree).toBe(false);
  expect(getEnded(other.db, other.row.id)!.kept_worktree).toBe(`${FAKE_WORKTREE_ROOT}/notes-other`);
  expect(other.listed).toEqual([]);
});

test("a kept worktree a live session already took over is refused before anything is leased", async () => {
  const { db, ops, mgr, row } = setup({ keptWorktree: KEPT });
  insertSession(db, { ...MAC_ROW, id: "dev-mac-notes-2", branch: ENDED.branch, local_worktree: KEPT });
  await expect(mgr.openMac({ source: { kind: "ended", row }, agent: "claude" })).rejects.toThrow(new ContinueRefused(
    `the kept worktree ${KEPT} is already taken over by session dev-mac-notes-2`));
  expect(ops.leased).toEqual([]);
  expect(ops.started).toEqual([]);
});

test("a failed continue releases the lease, removes the row and leaves the ended row as it was", async () => {
  const { db, ops, mgr, row } = setup({ keptWorktree: KEPT });
  ops.startError = new ListenerError(409, `${ENDED.branch} is gone and no ended/${ENDED.branch}-* copy is at aaaaaaa, the commit the session ended on; nothing to continue on`, "branch-gone");
  await expect(mgr.openMac({ source: { kind: "ended", row }, agent: "claude" })).rejects.toBe(ops.startError);
  expect(unreleased(db)).toEqual([]);
  expect(getSession(db, "dev-mac-notes-2")).toBeNull();
  expect(getEnded(db, row.id)).toEqual(row);
  // A refusal means the listener rolled back its own side: nothing to end there.
  expect(ops.ended).toEqual([]);
});

test("a continue that adopted the kept worktree and got no answer ends on the Mac keeping that worktree", async () => {
  const { db, ops, mgr, row } = setup({ keptWorktree: KEPT });
  ops.startError = new TypeError("fetch failed");
  await expect(mgr.openMac({ source: { kind: "ended", row }, agent: "claude" })).rejects.toBe(ops.startError);
  expect(ops.ended).toEqual([["dev-mac-notes-2", { force: true, keepWorktree: true }]]);
  expect(getEnded(db, row.id)!.kept_worktree).toBe(KEPT);
  expect(getSession(db, "dev-mac-notes-2")).toBeNull();
  // Without a kept worktree the forced end removes what the start made, as for any start.
  const plain = setup();
  plain.ops.startError = new TypeError("fetch failed");
  await expect(plain.mgr.openMac({ source: { kind: "ended", row: plain.row }, agent: "claude" })).rejects.toBe(plain.ops.startError);
  expect(plain.ops.ended).toEqual([["dev-mac-notes", { force: true, keepWorktree: false }]]);
});

test("an adopting continue whose answer and cleanup are both lost leaves a row that still guards the kept worktree", async () => {
  const { db, ops, mgr, row } = setup({ keptWorktree: KEPT });
  ops.startError = new TypeError("fetch failed");
  ops.endError = new TypeError("fetch failed");
  await expect(mgr.openMac({ source: { kind: "ended", row }, agent: "claude" })).rejects.toThrow(/session dev-mac-notes-2 is kept/);
  expect(getSession(db, "dev-mac-notes-2")).toMatchObject({ status: "stopped", local_worktree: KEPT, branch: ENDED.branch });
  // A second continue of the same ended session does not take the worktree over again.
  ops.startError = undefined; ops.endError = undefined;
  await expect(mgr.openMac({ source: { kind: "ended", row: getEnded(db, row.id)! }, agent: "claude" })).rejects.toThrow(new ContinueRefused(
    `the kept worktree ${KEPT} is already taken over by session dev-mac-notes-2`));
  expect(ops.started).toHaveLength(1);
  // Ending that row, even forced, keeps the worktree: the ended session still lists it as its work.
  ops.ended = [];
  await mgr.end("dev-mac-notes-2", "keep", { force: true });
  expect(ops.ended).toEqual([["dev-mac-notes-2", { force: true, keepWorktree: true }]]);
  expect(getEnded(db, row.id)!.kept_worktree).toBe(KEPT);
});

test("an end of a Mac session whose worktree no ended session lists as kept removes it as asked", async () => {
  const { db, ops, mgr, row } = setup({ keptWorktree: KEPT });
  const r = await mgr.openMac({ source: { kind: "ended", row }, agent: "claude" });
  // The adoption is confirmed: the ended row lists no worktree, so the adopted session ends like any other.
  expect(getEnded(db, row.id)!.kept_worktree).toBeNull();
  await mgr.end(r.session.id, "keep", { force: true });
  expect(ops.ended).toEqual([[r.session.id, { force: true, keepWorktree: false }]]);
});

test("a listener that predates continue started a fresh session: it is ended there and the continue refused", async () => {
  const { db, ops, mgr, row } = setup();
  ops.startAnswer = (req) => ({ worktree: `${FAKE_WORKTREE_ROOT}/${req.worktreeName}`, branch: req.branch, base: "origin/main", archivedBranch: null, tmux: req.id });
  await expect(mgr.openMac({ source: { kind: "ended", row }, agent: "claude" }))
    .rejects.toThrow(new MacUnavailableError("the Mac listener predates continuing a session; update it"));
  expect(ops.ended).toEqual([["dev-mac-notes", { force: true, keepWorktree: false }]]);
  expect(getSession(db, "dev-mac-notes")).toBeNull();
  expect(unreleased(db)).toEqual([]);
  expect(listEvents(db, { session: "dev-mac-notes", type: "continue" })).toEqual([]);
});

test("a continue on a set-aside copy runs on the new session's own branch and logs the branch it set aside", async () => {
  const { db, ops, mgr, row } = setup();
  const archived = "ended/session/notes-mac-1-20261215-093000";
  ops.startAnswer = (req) => ({ worktree: `${FAKE_WORKTREE_ROOT}/${req.worktreeName}`, branch: req.branch, base: req.continue!.head, archivedBranch: archived,
    tmux: req.id, continued: "set-aside-copy" });
  const r = await mgr.openMac({ source: { kind: "ended", row }, agent: "claude" });
  expect(r.continued).toEqual({ mode: "resume", reason: null, source: "set-aside-copy" });
  expect(getSession(db, r.session.id)!.branch).toBe("session/notes-mac-1");
  expect(events(db, r.session.id, "branch-archived")).toEqual([{ from: "session/notes-mac-1", to: archived }]);
  expect(events(db, r.session.id, "continue")).toEqual([{ from: row.id, mode: "resume", reason: null, source: "set-aside-copy" }]);
});

test("a handoff whose quoted text carries the transcript token still continues, and the listener sees the token once", async () => {
  const { ops, mgr, row } = setup();
  ops.found = { found: false, reason: "gone" };
  await mgr.openMac({ source: { kind: "ended", row: { ...row, last_text: `the prompt names ${HANDOFF_PATH_TOKEN} once` } }, agent: "claude" });
  expect(ops.started[0]!.prompt!.split(HANDOFF_PATH_TOKEN)).toHaveLength(2);
  expect(ops.started[0]!.prompt).toContain("Its last message was: the prompt names { {ended-transcript} } once");
});

test("an ended row of the VPS is not continued on the Mac", async () => {
  const { ops, mgr, row } = setup();
  const vps: EndedRow = { ...row, host: "vps", local_path: null };
  await expect(mgr.openMac({ source: { kind: "ended", row: vps }, agent: "claude" })).rejects.toThrow(`${row.id} did not run on the Mac`);
  expect(ops.leased).toEqual([]);
});

test("an end that keeps a worktree another ended row lists leaves only the newest row listing it", async () => {
  const { db, ops, mgr, listed, row, root } = setup({ keptWorktree: KEPT });
  // The listener answers the worktree it kept, as the real one does.
  ops.endAnswer = (id, o) => ({ keptWorktree: o.keepWorktree ? getSession(db, id)!.local_worktree! : null, head: "b".repeat(40) });
  ops.startError = new TypeError("fetch failed");
  ops.endError = new TypeError("fetch failed");
  await expect(mgr.openMac({ source: { kind: "ended", row }, agent: "claude" })).rejects.toThrow(/session dev-mac-notes-2 is kept/);
  ops.startError = undefined; ops.endError = undefined;
  // The lost session ran on in the kept worktree: its own conversation is what the folder holds now.
  const SID2 = "0b1c2d3e-0000-4000-8000-0000000000cc";
  archivedStore(join(root, "_mirrors"), "dev-mac-notes-2.sqlite", convo("claude", SID2, null));
  await mgr.end("dev-mac-notes-2", "keep", { force: true });
  expect(ops.ended.at(-1)).toEqual(["dev-mac-notes-2", { force: true, keepWorktree: true }]);
  const listing = () => db.query(`SELECT id, session_id FROM ended_sessions WHERE kept_worktree=?`).all(KEPT);
  const newest = db.query(`SELECT * FROM ended_sessions WHERE session_id='dev-mac-notes-2'`).get() as EndedRow;
  expect(listing()).toEqual([{ id: newest.id, session_id: "dev-mac-notes-2" }]);
  expect(newest).toMatchObject({ branch: ENDED.branch, branch_head: "b".repeat(40), native_thread: SID2 });
  expect(listed).toContainEqual(expect.objectContaining({ id: row.id, keptWorktree: null }));
  // Continuing the newest row takes the worktree over; the next end of that session is not forced to keep it.
  const c = await mgr.openMac({ source: { kind: "ended", row: newest }, agent: "claude" });
  expect(c.continued).toEqual({ mode: "resume", reason: null, source: "kept-worktree" });
  expect(ops.started.at(-1)!.continue).toMatchObject({ branch: ENDED.branch, head: "b".repeat(40), adoptWorktree: true, resume: SID2 });
  expect(listing()).toEqual([]);
  ops.ended = [];
  await mgr.end(c.session.id, "keep", { force: true });
  expect(ops.ended).toEqual([[c.session.id, { force: true, keepWorktree: false }]]);
});

test("a continued local session in its old worktree name does not block the next local start", async () => {
  const { db, ops, mgr, row, root } = setup();
  // Two ended local sessions; the second (notes-mac-2) is continued first and gets the free base id.
  const dir2 = join(root, "_chat-archive", "dev-mac-notes-2-20261215-110000");
  archivedStore(dir2, "dev-mac-notes-2.mirror.sqlite", convo("claude", SID, null));
  const e2 = recordEnded(db, { ...MAC_ROW, id: "dev-mac-notes-2", branch: "session/notes-mac-2" }, dir2, 2_000, { branchHead: "b".repeat(40) })!;
  const c = await mgr.openMac({ source: { kind: "ended", row: getEnded(db, e2.id)! }, agent: "claude" });
  expect(getSession(db, c.session.id)).toMatchObject({ id: "dev-mac-notes", local_worktree: `${FAKE_WORKTREE_ROOT}/notes-mac-2` });
  // Number 2 would be notes-mac-2, which the continued session holds: the start takes number 3.
  const r = await mgr.openMac({ source: { kind: "local", path: row.local_path! }, agent: "claude" });
  expect(r.session.id).toBe("dev-mac-notes-3");
  expect(ops.started.at(-1)).toMatchObject({ worktreeName: "notes-mac-3", branch: "session/notes-mac-3" });
});
