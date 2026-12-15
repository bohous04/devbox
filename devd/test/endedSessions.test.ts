import { afterEach, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb, type SessionRow } from "../src/db";
import {
  clearEndedKeptWorktree, continueMode, continuePlan, ENDED_RETENTION_MS, getEnded, HANDOFF_TRANSCRIPT, handoffPrompt, handoffTranscript, hideEnded, listEnded,
  openTranscript, purgeEnded, recordEnded, renderTranscript, TranscriptGone,
} from "../src/endedSessions";
import { archivedStore } from "./helpers/endedStore";
import { HANDOFF_PATH_TOKEN } from "../../shared/macHost";
import type { BridgeEvent } from "../../shared/thread";

const cleanups: (() => void)[] = [];
afterEach(() => { while (cleanups.length) cleanups.pop()!(); });

const S: SessionRow = {
  id: "dev-acme-app", folder: "acme", project: "acme", repo: "app", container: "dev-acme-app", port_base: 40100,
  status: "running", solo: 0, created_at: 0, last_active_at: 0, important: 0, agent: "claude", runtime: "chat", branch: "feat/x",
};

function tmp() {
  const root = mkdtempSync(join(tmpdir(), "ended-"));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

const CONVO: BridgeEvent[] = [
  { type: "thread.native", harness: "claude", nativeThreadId: "0b1c2d3e-0000-4000-8000-000000000001", account: null, model: null },
  { type: "run.started", runId: "r1", origin: "user", nativeThreadId: null, model: null },
  { type: "message.final", runId: "r1", itemId: "u1", role: "user", text: "Fix the login form validation" },
  { type: "message.final", runId: "r1", itemId: "a1", role: "assistant", text: "Fixed it; the email check now trims spaces." },
  { type: "run.completed", runId: "r1", nativeThreadId: "0b1c2d3e-0000-4000-8000-000000000001", usage: null, costUsd: null },
];

test("recordEnded keeps a chat session's archived thread as an ended transcript", () => {
  const root = tmp();
  const db = openDb(":memory:");
  const dir = join(root, "_chat-archive", "dev-acme-app-20261120-101500");
  archivedStore(dir, "dev-acme-app.sqlite", CONVO);
  const e = recordEnded(db, { ...S, name: "Login fix" }, dir, 5_000)!;
  expect(e).toEqual({
    id: "dev-acme-app-20261120-101500", sessionId: "dev-acme-app", runtime: "chat", title: "Login fix",
    folder: "acme", project: "acme", repo: "app", agent: "claude", branch: "feat/x",
    topic: "Fix the login form validation", lastText: "Fixed it; the email check now trims spaces.", endedAt: 5_000, continueMode: "handoff",
    transcript: "complete", keptWorktree: null, keptWorktreeRemoved: false, threadNote: null, host: "vps", localPath: null,
  });
  expect(listEnded(db)).toEqual([e]);
  expect(getEnded(db, e.id)?.native_thread).toBe("0b1c2d3e-0000-4000-8000-000000000001");
});

test("recordEnded takes a tmux session's mirror store, says when it was cut short, and lists a tmux session without one as missing", () => {
  const root = tmp();
  const db = openDb(":memory:");
  const dir = join(root, "_chat-archive", "dev-acme-app-20261120-101500");
  archivedStore(dir, "dev-acme-app.mirror.sqlite", CONVO);
  expect(recordEnded(db, { ...S, runtime: "tmux" }, dir, 5_000, { truncated: true })).toMatchObject({ runtime: "tmux", transcript: "truncated" });
  // A chat that never opened a store is no ended session worth listing.
  const empty = join(root, "_chat-archive", "dev-acme-other-20261120-101500");
  mkdirSync(empty, { recursive: true });
  writeFileSync(join(empty, "abc.jsonl"), "{}\n");
  expect(recordEnded(db, { ...S, id: "dev-acme-other" }, empty, 5_000)).toBeNull();
  // A tmux session whose Chat view was never read: its owner still sees it ended, without a transcript.
  const never = recordEnded(db, { ...S, id: "dev-acme-tui", runtime: "tmux" }, null, 6_000, { id: "dev-acme-tui-20261120-101600" })!;
  expect(never).toMatchObject({ id: "dev-acme-tui-20261120-101600", transcript: "missing", topic: null, continueMode: "handoff" });
  expect(() => openTranscript(getEnded(db, never.id)!)).toThrow(TranscriptGone);
  expect(listEnded(db).map((e) => e.id)).toEqual(["dev-acme-tui-20261120-101600", "dev-acme-app-20261120-101500"]);
});

// The last read could not tell which of several Claude conversations the session ended on (TranscriptMirror
// readWithoutPane): the row says so, records no thread (a continue would otherwise resume a guess), and a continue
// that finds nothing to hand off repeats why.
test("a thread note is kept in the row and explains a handoff and a missing transcript", async () => {
  const root = tmp();
  const db = openDb(":memory:");
  const note = "The session holds 2 Claude conversations and the one it ended on could not be read from its terminal, so none was picked.";
  const dir = join(root, "_chat-archive", "dev-acme-app-20261120-101500");
  // A store an earlier read filled without ever naming the conversation (no thread.native).
  archivedStore(dir, "dev-acme-app.mirror.sqlite", CONVO.slice(1));
  writeFileSync(join(dir, "0b1c2d3e-0000-4000-8000-000000000001.jsonl"), "{}\n");
  const kept = recordEnded(db, { ...S, runtime: "tmux" }, dir, 5_000, { threadNote: note })!;
  expect(kept).toMatchObject({ transcript: "complete", continueMode: "handoff", threadNote: note });
  expect(getEnded(db, kept.id)).toMatchObject({ native_thread: null, native_harness: null, thread_note: note });
  expect(await continuePlan(getEnded(db, kept.id)!, null)).toEqual({ mode: "handoff", reason: note });
  const none = recordEnded(db, { ...S, id: "dev-acme-tui", runtime: "tmux" }, null, 6_000, { id: "dev-acme-tui-20261120-101600", threadNote: note })!;
  expect(none).toMatchObject({ transcript: "missing", threadNote: note });
  expect(() => openTranscript(getEnded(db, none.id)!)).toThrow(`dev-acme-tui-20261120-101600 ended without a transcript: ${note}`);
  // Without a note the field is null.
  expect(recordEnded(db, { ...S, id: "dev-acme-x", runtime: "tmux" }, null, 7_000, { id: "dev-acme-x-1" })).toMatchObject({ threadNote: null });
});

test("an archived store is read read-only: no WAL switch, no write, after end() sealed it once", () => {
  const root = tmp();
  const db = openDb(":memory:");
  const dir = join(root, "_chat-archive", "dev-acme-app-20261120-101500");
  archivedStore(dir, "dev-acme-app.sqlite", CONVO);
  recordEnded(db, S, dir, 5_000);
  const file = join(dir, "dev-acme-app.sqlite");
  const before = statSync(file).mtimeMs;
  chmodSync(file, 0o444);
  const store = openTranscript(getEnded(db, "dev-acme-app-20261120-101500")!);
  expect(store.snapshot().items.length).toBe(2);
  store.close();
  expect(existsSync(`${file}-wal`)).toBe(false);
  expect(statSync(file).mtimeMs).toBe(before);
});

test("listEnded is newest first and leaves hidden transcripts out; hideEnded says whether it found one", () => {
  const root = tmp();
  const db = openDb(":memory:");
  for (const [stamp, at] of [["20261120-101500", 1_000], ["20261121-101500", 2_000]] as const) {
    const dir = join(root, "_chat-archive", `dev-acme-app-${stamp}`);
    archivedStore(dir, "dev-acme-app.sqlite", CONVO);
    recordEnded(db, S, dir, at);
  }
  expect(listEnded(db).map((e) => e.endedAt)).toEqual([2_000, 1_000]);
  expect(hideEnded(db, "dev-acme-app-20261121-101500", 3_000)).toBe(true);
  expect(hideEnded(db, "nope", 3_000)).toBe(false);
  expect(listEnded(db).map((e) => e.endedAt)).toEqual([1_000]);
});

test("openTranscript serves the archived store's snapshot, the same shape as a live thread", () => {
  const root = tmp();
  const db = openDb(":memory:");
  const dir = join(root, "_chat-archive", "dev-acme-app-20261120-101500");
  archivedStore(dir, "dev-acme-app.sqlite", CONVO);
  const e = recordEnded(db, S, dir, 5_000)!;
  const store = openTranscript(getEnded(db, e.id)!);
  const snap = store.snapshot();
  store.close();
  expect(snap.items.map((i) => [i.kind, i.text])).toEqual([["user", "Fix the login form validation"], ["assistant", "Fixed it; the email check now trims spaces."]]);
  expect(snap.runs.map((r) => r.status)).toEqual(["completed"]);
});

test("purge takes only what keeping transcripts added: the row, a mirror store, the images; the chat archive stays forever", () => {
  const root = tmp();
  const db = openDb(":memory:");
  const chat = join(root, "_chat-archive", "dev-acme-app-20261001-101500");
  archivedStore(chat, "dev-acme-app.sqlite", CONVO);
  writeFileSync(join(chat, "abc.jsonl"), "{}\n");
  mkdirSync(join(chat, "images"));
  writeFileSync(join(chat, "images", "x.png"), "png");
  const tui = join(root, "_chat-archive", "dev-acme-tui-20261001-101500");
  archivedStore(tui, "dev-acme-tui.mirror.sqlite", CONVO);
  const fresh = join(root, "_chat-archive", "dev-acme-app-20261120-101500");
  archivedStore(fresh, "dev-acme-app.sqlite", CONVO);
  recordEnded(db, S, chat, 1_000);
  recordEnded(db, { ...S, id: "dev-acme-tui", runtime: "tmux" }, tui, 1_000);
  recordEnded(db, S, fresh, 1_000 + ENDED_RETENTION_MS);
  const logs: string[] = [];
  expect(purgeEnded(db, 1_001 + ENDED_RETENTION_MS, (m) => logs.push(m)).sort()).toEqual(["dev-acme-app-20261001-101500", "dev-acme-tui-20261001-101500"]);
  // The chat archive as it was kept before this feature: the thread store and the Claude jsonl.
  expect(existsSync(join(chat, "dev-acme-app.sqlite"))).toBe(true);
  expect(existsSync(join(chat, "abc.jsonl"))).toBe(true);
  // The images end() used to delete: kept for the transcript, purged with it.
  expect(existsSync(join(chat, "images"))).toBe(false);
  // The mirror copy only this feature made.
  expect(existsSync(join(tui, "dev-acme-tui.mirror.sqlite"))).toBe(false);
  expect(getEnded(db, "dev-acme-app-20261001-101500")).toBeNull();
  expect(getEnded(db, "dev-acme-app-20261120-101500")).not.toBeNull();
  expect(logs).toEqual([]);
});

test("a purge that cannot remove a mirror store logs it and keeps the row for the next run", () => {
  const root = tmp();
  const db = openDb(":memory:");
  const dir = join(root, "_chat-archive", "dev-acme-tui-20261001-101500");
  archivedStore(dir, "dev-acme-tui.mirror.sqlite", CONVO);
  recordEnded(db, { ...S, id: "dev-acme-tui", runtime: "tmux" }, dir, 1_000);
  const logs: string[] = [];
  const failing = () => { throw new Error("EACCES"); };
  expect(purgeEnded(db, 2_000 + ENDED_RETENTION_MS, (m) => logs.push(m), failing)).toEqual([]);
  expect(logs.length).toBe(1);
  expect(logs[0]).toContain("dev-acme-tui-20261001-101500");
  expect(getEnded(db, "dev-acme-tui-20261001-101500")).not.toBeNull();
});

test("the handoff renders the whole transcript for the new session alone, and the prompt points at its own copy", () => {
  const root = tmp();
  const db = openDb(":memory:");
  const dir = join(root, "_chat-archive", "dev-acme-app-20261120-101500");
  archivedStore(dir, "dev-acme-app.sqlite", CONVO);
  const row = getEnded(db, recordEnded(db, { ...S, name: "Login fix" }, dir, 5_000)!.id)!;
  const md = handoffTranscript(row);
  expect(md).toContain("Fix the login form validation");
  expect(md).toContain("the email check now trims spaces");
  // Nothing lands in the shared /inbox every container mounts.
  expect(existsSync(join(root, "_inbox"))).toBe(false);
  expect(HANDOFF_TRANSCRIPT).toBe("/run/devd/ended-transcript.md");
  const prompt = handoffPrompt(row);
  expect(prompt).toContain(HANDOFF_TRANSCRIPT);
  expect(prompt).toContain("Login fix");
  expect(prompt).toContain("Fix the login form validation");
  // A terminal session's first prompt must be more than one word, and every prompt stays under the first-prompt cap.
  expect(/\s/.test(prompt)).toBe(true);
  expect(handoffPrompt(row, "the image is old")).toStartWith("(The earlier conversation could not be resumed: the image is old.");
});

test("renderTranscript puts each message under who said it and names tool calls", () => {
  const md = renderTranscript({ title: "T", project: "acme", repo: "app" }, {
    items: [
      { seq: 1, runId: "r", itemId: "u", kind: "user", text: "hello there", ts: 0, attachments: ["/inbox/dev-acme-app/a.png"] },
      { seq: 2, runId: "r", itemId: "t", kind: "tool", text: "", ts: 0, tool: "Bash", input: { command: "ls -la" } },
      { seq: 3, runId: "r", itemId: "a", kind: "assistant", text: "done", ts: 0 },
    ],
  });
  expect(md).toContain("## User\n\nhello there");
  expect(md).toContain("a.png");
  expect(md).toContain("`Bash`: ls -la");
  expect(md).toContain("## Assistant\n\ndone");
});

const THREAD = "0b1c2d3e-0000-4000-8000-000000000001";

test("continue resumes a Claude conversation whose jsonl the archive kept, and hands off otherwise, saying why", async () => {
  const root = tmp();
  const db = openDb(":memory:");
  const dir = join(root, "_chat-archive", "dev-acme-app-20261120-101500");
  archivedStore(dir, "dev-acme-app.sqlite", CONVO);
  const row = getEnded(db, recordEnded(db, S, dir, 5_000)!.id)!;
  // No jsonl in the archive: nothing to resume.
  expect(continueMode(row)).toBe("handoff");
  expect(await continuePlan(row, null)).toEqual({ mode: "handoff", reason: expect.stringContaining("not in the archive") });
  writeFileSync(join(dir, `${THREAD}.jsonl`), '{"type":"user"}\n');
  expect(continueMode(row)).toBe("resume");
  expect(await continuePlan(row, null)).toEqual({ mode: "resume", seed: { harness: "claude", thread: THREAD, jsonl: Buffer.from('{"type":"user"}\n') } });
  // An image that cannot resume yet: handoff, and the reason says so.
  expect(await continuePlan(row, "the session image predates resume")).toEqual({ mode: "handoff", reason: "the session image predates resume" });
  // Another agent now, or a Codex thread of a Claude profile: resume is not wired for it, which is no failure to report.
  expect(continueMode({ ...row, agent: "codex" })).toBe("handoff");
  expect(await continuePlan({ ...row, native_harness: "codex" }, null)).toEqual({ mode: "handoff", reason: null });
  expect(await continuePlan({ ...row, native_thread: null }, null)).toEqual({ mode: "handoff", reason: null });
});

const CODEX_THREAD = "01a1f354-0000-7000-8000-000000000001";

test("continue resumes a Codex chat thread from the shared Codex home, and hands off where that is not where it lives", async () => {
  const root = tmp();
  const db = openDb(":memory:");
  const dir = join(root, "_chat-archive", "dev-acme-app-20261120-101500");
  archivedStore(dir, "dev-acme-app.sqlite", [{ type: "thread.native", harness: "codex", nativeThreadId: CODEX_THREAD, account: null, model: null }, ...CONVO.slice(1)]);
  const row = getEnded(db, recordEnded(db, { ...S, agent: "codex" }, dir, 5_000)!.id)!;
  // The rollout stays in the codex-v2-shared volume every chat session mounts: nothing to copy, so no archive check.
  expect(continueMode(row)).toBe("resume");
  expect(await continuePlan(row, null)).toEqual({ mode: "resume", seed: { harness: "codex", thread: CODEX_THREAD } });
  expect(await continuePlan(row, "the session image predates resume")).toEqual({ mode: "handoff", reason: "the session image predates resume" });
  // A tmux Codex conversation lives in its account's own home: without the account the mirror read it from, the
  // conversation cannot be found to copy (DEVBOX-100).
  expect(continueMode({ ...row, runtime: "tmux" })).toBe("handoff");
  expect(await continuePlan({ ...row, runtime: "tmux" }, null)).toEqual({ mode: "handoff",
    reason: "the ended session did not record which Codex account held its conversation" });
  // A Claude profile that switched to Codex starts the new session on Claude, which cannot open the Codex thread.
  expect(await continuePlan({ ...row, agent: "claude" }, null)).toEqual({ mode: "handoff", reason: null });
  expect(await continuePlan({ ...row, native_thread: "../secret" }, null)).toEqual({ mode: "handoff", reason: null });
});

const ACCOUNT = "0c0c0c0c-0000-4000-8000-00000000000a";

test("continue resumes a tmux Codex conversation from the account its mirror read it in (DEVBOX-100)", async () => {
  const root = tmp();
  const db = openDb(":memory:");
  const dir = join(root, "_chat-archive", "dev-acme-app-20261120-101500");
  archivedStore(dir, "dev-acme-app.mirror.sqlite", [{ type: "thread.native", harness: "codex", nativeThreadId: CODEX_THREAD, account: ACCOUNT, model: null }, ...CONVO.slice(1)]);
  const row = getEnded(db, recordEnded(db, { ...S, agent: "codex", runtime: "tmux" }, dir, 5_000)!.id)!;
  expect(row.native_account).toBe(ACCOUNT);
  expect(continueMode(row)).toBe("resume");
  // `account`: where the conversation is now; continue copies it to the account the new session gets (api.ts).
  expect(await continuePlan(row, null)).toEqual({ mode: "resume", seed: { harness: "codex", thread: CODEX_THREAD, account: ACCOUNT } });
  expect(await continuePlan({ ...row, native_account: "default" }, null)).toEqual({ mode: "resume", seed: { harness: "codex", thread: CODEX_THREAD, account: "default" } });
  expect(await continuePlan(row, "the session image predates resume")).toEqual({ mode: "handoff", reason: "the session image predates resume" });
  // Only an account id ever names a home.
  for (const bad of ["../codex", "default/..", "", "0C0C0C0C-0000-4000-8000-00000000000A"]) {
    expect(await continuePlan({ ...row, native_account: bad }, null)).toEqual({ mode: "handoff",
      reason: "the ended session did not record which Codex account held its conversation" });
  }
});

test("continue never reads a planted link as the conversation, and never a thread id that is a path", async () => {
  const root = tmp();
  const db = openDb(":memory:");
  const dir = join(root, "_chat-archive", "dev-acme-app-20261120-101500");
  archivedStore(dir, "dev-acme-app.sqlite", CONVO);
  const row = getEnded(db, recordEnded(db, S, dir, 5_000)!.id)!;
  const secret = join(root, "secret");
  writeFileSync(secret, "host secret");
  symlinkSync(secret, join(dir, `${THREAD}.jsonl`));
  expect(continueMode(row)).toBe("handoff");
  expect(await continuePlan(row, null)).toMatchObject({ mode: "handoff", reason: expect.stringContaining("could not be read") });
  expect(await continuePlan({ ...row, native_thread: "../secret" }, null)).toEqual({ mode: "handoff", reason: null });
});

test("continuing in another agent hands off: the conversation is not that agent's to resume, and nothing failed", async () => {
  const root = tmp();
  const db = openDb(":memory:");
  const dir = join(root, "_chat-archive", "dev-acme-app-20261120-101500");
  archivedStore(dir, "dev-acme-app.sqlite", CONVO);
  writeFileSync(join(dir, `${THREAD}.jsonl`), '{"type":"user"}\n');
  const row = getEnded(db, recordEnded(db, S, dir, 5_000)!.id)!;
  // Its own agent, named or not, still resumes; any other one hands off without a reason, also where the image could not resume.
  const resume = { mode: "resume", seed: { harness: "claude", thread: THREAD, jsonl: Buffer.from('{"type":"user"}\n') } } as const;
  expect(await continuePlan(row, null)).toEqual(resume);
  expect(await continuePlan(row, null, "claude")).toEqual(resume);
  expect(await continuePlan(row, null, "codex")).toEqual({ mode: "handoff", reason: null });
  expect(await continuePlan(row, "the session image predates resume", "claude-gemini")).toEqual({ mode: "handoff", reason: null });
});

test("a handoff to another agent says whose the transcript's assistant messages are", () => {
  const root = tmp();
  const db = openDb(":memory:");
  const dir = join(root, "_chat-archive", "dev-acme-app-20261120-101500");
  archivedStore(dir, "dev-acme-app.sqlite", CONVO);
  const row = getEnded(db, recordEnded(db, S, dir, 5_000)!.id)!;
  expect(handoffPrompt(row)).not.toContain("It ran on");
  expect(handoffPrompt(row, null, "claude")).toBe(handoffPrompt(row));
  const other = handoffPrompt(row, null, "codex");
  expect(other).toContain("It ran on Claude Code, not on you: its assistant messages are Claude Code's.");
  expect(other).toContain(HANDOFF_TRANSCRIPT);
  // An agent devd no longer knows is named as stored.
  expect(handoffPrompt({ ...row, agent: "gone-agent" }, null, "codex")).toContain("It ran on gone-agent, not on you");
});

test("recordEnded keeps host and local path of a Mac session; a VPS one says vps", () => {
  const db = openDb(":memory:");
  const MAC: SessionRow = {
    id: "dev-mac-notes", folder: "mac", project: "mac", repo: "notes", container: "", port_base: -1, status: "running", solo: 0,
    created_at: 0, last_active_at: 0, important: 0, agent: "claude", runtime: "tmux", host: "mac",
    local_path: "/Users/o/My-Repositories/notes", branch: "session/notes-1",
  };
  const e = recordEnded(db, MAC, null, 1000, { id: "dev-mac-notes-20261214-120000" })!;
  expect(e).toMatchObject({ host: "mac", localPath: "/Users/o/My-Repositories/notes", transcript: "missing" });
  expect(getEnded(db, "dev-mac-notes-20261214-120000")).toMatchObject({ host: "mac", local_path: "/Users/o/My-Repositories/notes" });
  const v = recordEnded(db, { ...S, runtime: "tmux" }, null, 1000, { id: "dev-acme-app-x" })!;
  expect(v).toMatchObject({ host: "vps", localPath: null });
});

test("a Mac session's kept worktree is on the Mac, so the VPS never reports it removed", () => {
  const db = openDb(":memory:");
  db.query(`INSERT INTO ended_sessions (id, session_id, folder, project, repo, agent, runtime, title, ended_at, archive_dir, store_file, host, kept_worktree)
    VALUES ('e1', 'dev-mac-notes', 'mac', 'mac', 'notes', 'claude', 'tmux', 't', 1, '/a', '/s', 'mac', '/Users/o/My-Repositories/.devbox-worktrees/notes-mac-1')`).run();
  expect(listEnded(db)[0]).toMatchObject({ keptWorktree: "/Users/o/My-Repositories/.devbox-worktrees/notes-mac-1", keptWorktreeRemoved: false });
});

test("a VPS ended row has branch_head null; an older db gains the column", () => {
  const db = openDb(":memory:");
  const e = recordEnded(db, { ...S, runtime: "tmux" }, null, 1000, { id: "dev-acme-app-x" })!;
  expect(getEnded(db, e.id)!.branch_head).toBeNull();
  const m = recordEnded(db, { ...S, id: "dev-mac-notes", runtime: "tmux", host: "mac" }, null, 1000, { id: "dev-mac-notes-x", branchHead: "b".repeat(40) })!;
  expect(getEnded(db, m.id)!.branch_head).toBe("b".repeat(40));

  const dir = tmp();
  const file = join(dir, "old.sqlite");
  const old = openDb(file);
  old.run("ALTER TABLE ended_sessions DROP COLUMN branch_head");
  expect((old.query("PRAGMA table_info(ended_sessions)").all() as { name: string }[]).some((c) => c.name === "branch_head")).toBe(false);
  old.close();
  const upgraded = openDb(file);
  expect((upgraded.query("PRAGMA table_info(ended_sessions)").all() as { name: string }[]).some((c) => c.name === "branch_head")).toBe(true);
  upgraded.close();
});

const MAC_SID = "0b1c2d3e-0000-4000-8000-0000000000aa";
const MAC_TID = "019b2c3d-0000-7000-8000-0000000000bb";

test("a Mac Claude row is resumable as far as devd can tell, without an archive jsonl; a Mac Codex row needs its account", () => {
  const db = openDb(":memory:");
  recordEnded(db, { ...S, id: "dev-mac-notes", runtime: "tmux", host: "mac", local_path: "/Users/o/My-Repositories/notes" }, null, 1000, { id: "dev-mac-notes-x" });
  const macRow = getEnded(db, "dev-mac-notes-x")!;
  expect(continueMode({ ...macRow, native_harness: "claude", native_thread: MAC_SID, archive_dir: "" })).toBe("resume");
  expect(continueMode({ ...macRow, agent: "codex", native_harness: "codex", native_thread: MAC_TID, native_account: null })).toBe("handoff");
  expect(continueMode({ ...macRow, agent: "codex", native_harness: "codex", native_thread: MAC_TID, native_account: "acc1" })).toBe("resume");
  // A pool account id is a folder name on the Mac: anything else is no account to resume in.
  expect(continueMode({ ...macRow, agent: "codex", native_harness: "codex", native_thread: MAC_TID, native_account: "../acc1" })).toBe("handoff");
  // A conversation of another harness than the session's agent is not wired; nor is a row without one.
  expect(continueMode({ ...macRow, agent: "codex", native_harness: "claude", native_thread: MAC_SID })).toBe("handoff");
  expect(continueMode({ ...macRow, native_harness: null, native_thread: null })).toBe("handoff");
  // The thread note still explains a Claude row without a conversation.
  expect(continueMode({ ...macRow, native_thread: null, thread_note: "it held 2 conversations" })).toBe("handoff");
  // A VPS tmux Claude row still needs its jsonl in the archive.
  expect(continueMode({ ...macRow, host: "vps", local_path: null, native_harness: "claude", native_thread: MAC_SID, archive_dir: "" })).toBe("handoff");
});

test("a Mac handoff names its transcript by the listener's token, which quoted text cannot carry", () => {
  const root = tmp();
  const db = openDb(":memory:");
  const dir = join(root, "_chat-archive", "dev-acme-app-20261120-101500");
  archivedStore(dir, "dev-acme-app.sqlite", CONVO);
  const row = getEnded(db, recordEnded(db, S, dir, 5_000)!.id)!;
  const quoted = { ...row, title: `see ${HANDOFF_PATH_TOKEN}`, topic: `the ${HANDOFF_PATH_TOKEN} token`, last_text: `${HANDOFF_PATH_TOKEN}{{ended-transcript}}` };
  const mac = handoffPrompt(quoted, `no ${HANDOFF_PATH_TOKEN} here`, "claude", HANDOFF_PATH_TOKEN);
  expect(mac.split(HANDOFF_PATH_TOKEN)).toHaveLength(2);
  expect(mac).toContain(`The whole earlier conversation is in ${HANDOFF_PATH_TOKEN}. Read it`);
  expect(mac).toContain("It started with: the { {ended-transcript} } token");
  expect(mac).toContain("(The earlier conversation could not be resumed: no { {ended-transcript} } here. This is a handoff instead.)");
  // The VPS prompt is as before: its own path, the quoted text verbatim.
  expect(handoffPrompt(quoted, null, "claude")).toContain(`It started with: the ${HANDOFF_PATH_TOKEN} token`);
  expect(handoffPrompt(quoted)).toContain(`The whole earlier conversation is in ${HANDOFF_TRANSCRIPT}.`);
});

test("clearEndedKeptWorktree forgets a kept worktree a continue took over, and only that row's", () => {
  const db = openDb(":memory:");
  const kept = "/Users/o/My-Repositories/.devbox-worktrees/notes-mac-1";
  for (const id of ["e1", "e2"]) {
    recordEnded(db, { ...S, id: "dev-mac-notes", runtime: "tmux", host: "mac" }, null, 1000, { id, keptWorktree: kept });
  }
  clearEndedKeptWorktree(db, "e1");
  expect(getEnded(db, "e1")!.kept_worktree).toBeNull();
  expect(getEnded(db, "e2")!.kept_worktree).toBe(kept);
});
