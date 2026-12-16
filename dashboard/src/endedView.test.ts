import { expect, test } from "bun:test";
import type { EndedSession } from "../../shared/ended";
import type { InboxItem } from "../../shared/thread";
import {
  canContinue, continueAgentOptions, continueInFlight, endedMetaTail, continueLabel, continueOnce, endedAttachmentUrl, endedHref, endedSecondLine, endedTitle, openRequestLabel,
  keptWorktreeNote, settledShelf, transcriptNote, upsertEnded,
} from "./endedView";

const ended = (id: string, endedAt: number, over: Partial<EndedSession> = {}): EndedSession => ({
  id, sessionId: "dev-acme-app", runtime: "chat", title: "acme/app", folder: "acme", project: "acme", repo: "app", agent: "claude",
  branch: null, topic: null, lastText: null, endedAt, continueMode: "handoff", transcript: "complete", ...over,
});
const settled = (sessionId: string, since: number): InboxItem => ({
  sessionId, runtime: "chat", title: sessionId, project: "acme", repo: "app", agent: "claude",
  attention: { section: "settled", reason: null, since }, lastText: null,
});

test("upsertEnded adds or replaces by id, and a removal drops the row", () => {
  const a = ended("a", 1);
  expect(upsertEnded([], a)).toEqual([a]);
  expect(upsertEnded([a], { ...a, title: "x" })).toEqual([{ ...a, title: "x" }]);
  expect(upsertEnded([a, ended("b", 2)], { id: "a", removed: true }).map((e) => e.id)).toEqual(["b"]);
});

test("the Settled shelf mixes settled sessions and ended transcripts, newest first", () => {
  const rows = settledShelf([settled("s-old", 1), settled("s-new", 30)], [ended("e-mid", 20), ended("e-new", 40)]);
  expect(rows.map((r) => (r.kind === "session" ? r.item.sessionId : r.ended.id))).toEqual(["e-new", "s-new", "e-mid", "s-old"]);
});

test("the button says what continue will do", () => {
  expect(continueLabel("resume")).toBe("Continue in a new session (resume)");
  expect(continueLabel("handoff")).toBe("Start a new session with this chat (handoff)");
  // A mode from a later devd promises neither.
  expect(continueLabel("fork")).toBe("Start a new session");
});

test("an ended row's tail names the agent while agents are mixed, and says tmux", () => {
  expect(endedMetaTail(ended("e", 1), false)).toEqual([]);
  expect(endedMetaTail(ended("e", 1, { runtime: "tmux" }), true)).toEqual(["Claude", "tmux"]);
});

test("an open request in a transcript will never be answered; a transcript that is not whole says so", () => {
  expect(openRequestLabel(true)).toBe("No answer, session ended");
  expect(openRequestLabel(false)).toBe("waiting for an answer");
  expect(transcriptNote("complete")).toBeNull();
  expect(transcriptNote("truncated")).toContain("may be missing");
  expect(transcriptNote("missing")).toBe("This session ended without a transcript.");
  expect(keptWorktreeNote({ keptWorktree: "/srv/_sessions/dev-a-b" })).toBe("Uncommitted work from this session was kept on disk at /srv/_sessions/dev-a-b. Continuing starts a new worktree without it.");
  expect(keptWorktreeNote({ keptWorktree: "/srv/_sessions/dev-a-b", keptWorktreeRemoved: true })).toBe("Uncommitted work from this session was kept at /srv/_sessions/dev-a-b, since removed.");
  expect(keptWorktreeNote({ keptWorktree: null })).toBeNull();
  expect(keptWorktreeNote({})).toBeNull();
  expect(canContinue(ended("e", 1, { transcript: "missing" }))).toBe(false);
  expect(canContinue(ended("e", 1, { transcript: "missing", continueMode: "resume" }))).toBe(true);
});

test("Continue in… offers the other agents, the ones the runtime cannot run disabled with devd's reason", () => {
  const chat = continueAgentOptions(ended("e", 1));
  expect(chat.map((o) => o.value)).toEqual(["claude-gemini", "claude-openrouter", "codex", "grok", "antigravity", "vibe"]);
  expect(chat.filter((o) => o.disabled !== null).map((o) => [o.value, o.disabled])).toEqual([["antigravity", "Antigravity is not available in chat sessions yet"]]);
  expect(chat.find((o) => o.value === "codex")).toEqual({ value: "codex", label: "Codex", detail: null, current: false, disabled: null, warning: null });
  const tmux = continueAgentOptions(ended("e", 1, { runtime: "tmux", agent: "codex" }));
  expect(tmux.map((o) => o.value)).toEqual(["claude", "claude-gemini", "claude-openrouter", "grok", "antigravity", "vibe"]);
  expect(tmux.filter((o) => o.disabled !== null).map((o) => [o.value, o.disabled])).toEqual([["vibe", "Mistral Vibe runs only in chat sessions"]]);
  // An agent this dashboard does not know leaves every known one to pick.
  expect(continueAgentOptions(ended("e", 1, { agent: "later-agent" })).length).toBe(7);
  // Another agent always gets the handoff, which needs the transcript.
  expect(continueAgentOptions(ended("e", 1, { transcript: "missing", continueMode: "resume" }))).toEqual([]);
});

test("a second continue of the same transcript joins the one in flight", async () => {
  let calls = 0;
  let finish!: () => void;
  const start = (id: string) => { calls++; return new Promise<{ mode: "handoff"; sessionId: string; runtime: "chat"; reason: null; agent: string }>((r) => { finish = () => r({ mode: "handoff", sessionId: `${id}-new`, runtime: "chat", reason: null, agent: "claude" }); }); };
  const a = continueOnce("e1", start);
  const b = continueOnce("e1", start);
  expect(calls).toBe(1);
  expect(continueInFlight("e1")).toBe(true);
  finish();
  expect((await a).sessionId).toBe("e1-new");
  expect(await b).toBe(await a);
  expect(continueInFlight("e1")).toBe(false);
});

test("an ended row is titled like a session row and says where it ran", () => {
  expect(endedTitle(ended("e", 1, { title: "Login fix" }))).toBe("Login fix");
  expect(endedTitle(ended("e", 1, { topic: "Fix the login form" }))).toBe("Fix the login form");
  expect(endedSecondLine(ended("e", 1, { branch: "feat/x" }))).toBe("app · feat/x");
  expect(endedHref(ended("dev-a b-1", 1))).toBe("/ended/dev-a%20b-1");
});

test("a transcript's images come from the ended session's archive", () => {
  expect(endedAttachmentUrl("dev-a-1", "/inbox/dev-a/0b4e.png")).toBe("/api/ended/dev-a-1/attachments/0b4e.png");
});

test("Continue in… on a Mac transcript offers Codex and disables the agents the Mac cannot run", () => {
  const opts = continueAgentOptions(ended("e", 1, { runtime: "tmux", host: "mac" }));
  expect(opts.find((o) => o.value === "codex")!.disabled).toBeNull();
  expect(opts.filter((o) => o.value !== "codex").every((o) => o.disabled === "Mac sessions run Claude or Codex")).toBe(true);
  // The Mac decides before the runtime does.
  expect(continueAgentOptions(ended("e", 1, { runtime: "chat", host: "mac" }))).toEqual(opts);
  // A Mac Codex transcript offers Claude.
  expect(continueAgentOptions(ended("e", 1, { runtime: "tmux", host: "mac", agent: "codex" })).find((o) => o.value === "claude")!.disabled).toBeNull();
});

test("a Mac transcript's kept worktree is picked up by continue; the VPS note is unchanged", () => {
  expect(keptWorktreeNote({ keptWorktree: "/work/notes-mac-1", keptWorktreeRemoved: false, host: "mac" }))
    .toBe("Uncommitted work from this session was kept on the Mac at /work/notes-mac-1. Continuing picks it up there.");
  expect(keptWorktreeNote({ keptWorktree: "/work/notes-mac-1", keptWorktreeRemoved: true, host: "mac" }))
    .toBe("Uncommitted work from this session was kept at /work/notes-mac-1, since removed.");
  expect(keptWorktreeNote({ keptWorktree: "/w/x", keptWorktreeRemoved: false, host: "vps" }))
    .toBe("Uncommitted work from this session was kept on disk at /w/x. Continuing starts a new worktree without it.");
});
