import { afterEach, beforeEach, expect, test } from "bun:test";
import { appendFileSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { MacTranscriptCursor, MacTypeRequest } from "../../shared/macHost";
import { MAC_MIRROR_LOCATE, MAC_MIRROR_READY, MAC_MIRROR_SEND, MIRROR_CODEX_READ } from "../../shared/mirrorProbes";
import { LINE_CAP } from "../../shared/transcriptChunk";
import { loadListenerConfig, type MacConfig } from "../src/config";
import { realRunner, type Runner } from "../src/git";
import { MacMirror } from "../src/macMirror";
import type { MacSessionInfo } from "../src/macSessions";

const SID = "5f0c2a8e-1b7d-4c3e-9a01-2b3c4d5e6f70";
const SID2 = "5f0c2a8e-1b7d-4c3e-9a01-2b3c4d5e6f71";
const TID = "01aaaaaa-0000-7000-8000-000000000001";
const ZERO: MacTranscriptCursor = { sid: null, offset: 0, ino: 0, headLen: 0, headHash: "" };
const LOCATED = '{"pane": null, "procs": [], "claude": {}, "codex": {}}';

let tmp: string, cfg: MacConfig, mirror: MacMirror;
let calls: string[][], callOpts: (Parameters<Runner>[1])[], reply: { code: number; stdout: string; stderr: string }, switchingId: string | null;

const SESSIONS: Record<string, MacSessionInfo> = {
  "dev-mac-notes": { repoPath: "/r/notes", worktree: "/w/notes", branch: "session/notes-1", agent: "claude", accountId: "acc1" },
  "dev-mac-codex": { repoPath: "/r/notes", worktree: "/w/codex", branch: "session/codex-1", agent: "codex", accountId: "acc2" },
};

const run: Runner = async (cmd, o) => { calls.push(cmd); callOpts.push(o); return reply; };

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "mac-mirror-"));
  cfg = loadListenerConfig({ DEVBOX_LISTENER_TOKEN: "t" }, "/nonexistent", tmp).mac;
  calls = []; callOpts = []; reply = { code: 0, stdout: LOCATED, stderr: "" }; switchingId = null;
  mirror = new MacMirror({ cfg, run, session: (id) => SESSIONS[id] ?? null, switching: (id) => id === switchingId });
});
afterEach(() => rmSync(tmp, { recursive: true, force: true }));

test("pane runs the Mac locate with the session's tmux name and its account's probe config", async () => {
  expect(await mirror.pane("dev-mac-notes")).toEqual({ pane: null, procs: [], claude: {}, codex: {} });
  expect(calls[0]).toEqual([cfg.pythonBin, "-I", "-c", MAC_MIRROR_LOCATE, "dev-mac-notes"]);
  expect(JSON.parse(callOpts[0]!.env!.DEVBOX_MIRROR!)).toEqual({ tmux: [cfg.tmuxBin, "-u", "-L", "devbox"], ps: "/bin/ps", lsof: "/usr/sbin/lsof",
    claudeConfig: join(cfg.claudePoolDir, "acc1"), codexHome: null, account: "acc1" });
  expect(callOpts[0]!.timeoutMs).toBe(10_000);

  await mirror.pane("dev-mac-codex");
  expect(JSON.parse(callOpts[1]!.env!.DEVBOX_MIRROR!)).toMatchObject({ claudeConfig: null, codexHome: join(cfg.codexPoolDir, "acc2"), account: "acc2" });
});

test("pane of a session the Mac does not know is 404 no-session; a failed or unparsable probe is 502 probe-failed", async () => {
  await expect(mirror.pane("dev-gone")).rejects.toMatchObject({ status: 404, code: "no-session" });
  expect(calls).toEqual([]);
  // ps failing inside the probe raises: the probe's own reason reaches the caller.
  reply = { code: 1, stdout: "", stderr: "Traceback (most recent call last):\nsubprocess.CalledProcessError: Command '['/bin/ps']' returned non-zero exit status 1.\n" };
  const failed = mirror.pane("dev-mac-notes");
  await expect(failed).rejects.toMatchObject({ status: 502, code: "probe-failed" });
  await expect(failed).rejects.toThrow(/CalledProcessError/);
  reply = { code: 0, stdout: "not json", stderr: "" };
  await expect(mirror.pane("dev-mac-notes")).rejects.toMatchObject({ status: 502, code: "probe-failed" });
  reply = { code: 143, stdout: "", stderr: "timed out after 10 s" };
  await expect(mirror.pane("dev-mac-notes")).rejects.toThrow(/timed out after 10 s/);
});

const OK_TYPE: MacTypeRequest = { pid: 20, start: "Mon Dec 14 22:08:57 2026", agents: ["claude", "codex"], kind: "claude", thread: "", text: "hi" };

test("type passes the expected process on argv and the text on stdin, and hands back the script's answer", async () => {
  reply = { code: 0, stdout: '{"ok": true}', stderr: "" };
  const req: MacTypeRequest = { pid: 20, start: "Mon Dec 14 22:08:57 2026", agents: ["claude", "codex"], kind: "claude", thread: "", text: "hi\nthere" };
  expect(await mirror.type("dev-mac-notes", req)).toEqual({ ok: true });
  expect(calls[0]).toEqual([cfg.pythonBin, "-I", "-c", MAC_MIRROR_SEND, "dev-mac-notes", "20", "claude,codex", "Mon Dec 14 22:08:57 2026", "claude", ""]);
  expect(callOpts[0]).toMatchObject({ stdin: "hi\nthere", timeoutMs: 15_000 });
  expect(JSON.parse(callOpts[0]!.env!.DEVBOX_MIRROR!)).toMatchObject({ claudeConfig: join(cfg.claudePoolDir, "acc1"), account: "acc1" });

  reply = { code: 0, stdout: '{"error": "terminal-has-draft"}', stderr: "" };
  expect(await mirror.type("dev-mac-notes", req)).toEqual({ error: "terminal-has-draft" });

  reply = { code: 0, stdout: '{"ok": true}', stderr: "" };
  await mirror.type("dev-mac-codex", { ...req, kind: "codex", thread: TID });
  expect(calls[2]!.slice(-2)).toEqual(["codex", TID]);
});

test("a type while the session switches its Claude account is refused before the probe runs (switch-in-progress)", async () => {
  switchingId = "dev-mac-notes";
  await expect(mirror.type("dev-mac-notes", OK_TYPE)).rejects.toMatchObject({ status: 409, code: "switch-in-progress" });
  expect(calls).toEqual([]);
  reply = { code: 0, stdout: '{"ok": true}', stderr: "" };
  expect(await mirror.type("dev-mac-codex", { ...OK_TYPE, kind: "codex", thread: TID })).toEqual({ ok: true });
});

test("paneReady runs the ready probe with the send's argv and no text, and hands back its answer", async () => {
  const { text: _, ...ready } = OK_TYPE;
  reply = { code: 0, stdout: '{"ok": true}', stderr: "" };
  expect(await mirror.paneReady("dev-mac-notes", ready)).toEqual({ ok: true });
  expect(calls[0]).toEqual([cfg.pythonBin, "-I", "-c", MAC_MIRROR_READY, "dev-mac-notes", "20", "claude,codex", "Mon Dec 14 22:08:57 2026", "claude", ""]);
  expect(callOpts[0]).toMatchObject({ timeoutMs: 10_000 });
  expect(callOpts[0]!.stdin).toBeUndefined();
  reply = { code: 0, stdout: '{"error": "terminal-has-draft"}', stderr: "" };
  expect(await mirror.paneReady("dev-mac-notes", ready)).toEqual({ error: "terminal-has-draft" });
  reply = { code: 0, stdout: "{}", stderr: "" };
  await expect(mirror.paneReady("dev-mac-notes", ready)).rejects.toMatchObject({ status: 502, code: "probe-failed" });
  await expect(mirror.paneReady("dev-gone", ready)).rejects.toMatchObject({ status: 404, code: "no-session" });
});

test("a type whose script dies or times out is 502 probe-failed: what reached the terminal is unknown", async () => {
  reply = { code: 1, stdout: "", stderr: "Traceback (most recent call last):\nsubprocess.CalledProcessError: Command '['/bin/ps']' returned non-zero exit status 1.\n" };
  const died = mirror.type("dev-mac-notes", OK_TYPE);
  await expect(died).rejects.toMatchObject({ status: 502, code: "probe-failed" });
  await expect(died).rejects.toThrow(/CalledProcessError/);
  reply = { code: 143, stdout: "", stderr: "timed out after 15 s" };
  const timedOut = mirror.type("dev-mac-notes", OK_TYPE);
  await expect(timedOut).rejects.toMatchObject({ status: 502, code: "probe-failed" });
  await expect(timedOut).rejects.toThrow(/timed out after 15 s/);
  // Exit 0 with something that is neither answer is no answer either.
  for (const stdout of ["", '{"ok": false}', '{"error": 3}']) {
    reply = { code: 0, stdout, stderr: "" };
    await expect(mirror.type("dev-mac-notes", OK_TYPE)).rejects.toMatchObject({ status: 502, code: "probe-failed" });
  }
  await expect(mirror.type("dev-gone", OK_TYPE)).rejects.toMatchObject({ status: 404, code: "no-session" });
});

test("type refuses a malformed request before running anything", async () => {
  for (const bad of [{ pid: 0 }, { pid: 1.5 }, { kind: "grok" }, { thread: "x" }, { kind: "codex", thread: "" }, { text: "" }, { agents: ["a b"] }, { agents: [] },
    { start: "" }, { text: "x".repeat(100_001) }]) {
    await expect(mirror.type("dev-mac-notes", { ...OK_TYPE, ...bad } as never)).rejects.toMatchObject({ status: 400, code: "bad-request" });
  }
  await expect(mirror.type("dev-mac-notes", null as never)).rejects.toMatchObject({ status: 400, code: "bad-request" });
  expect(calls).toEqual([]);
});

test("realRunner hands stdin to the command", async () => {
  expect(await realRunner(["cat"], { stdin: "hi\nthere" })).toMatchObject({ code: 0, stdout: "hi\nthere" });
});

const claudeFile = (folder: string, sid: string, content: string) => {
  const dir = join(cfg.claudeProjectsDir, folder);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${sid}.jsonl`), content);
  return join(dir, `${sid}.jsonl`);
};
const L = (n: number) => JSON.stringify({ type: "user", n, pad: "x".repeat(100) });
const claudeRead = (cursor: MacTranscriptCursor, budget = 1_000_000, lineCap = 1000, conversationId = SID) =>
  mirror.transcript({ agent: "claude", conversationId, cursor, budget, lineCap });
type Read = { id: string; ino: number; size: number; headLen: number; headHash: string; next: number; lines: string[]; rewritten: boolean };
const cursorOf = (a: Read): MacTranscriptCursor => ({ sid: a.id, offset: a.next, ino: a.ino, headLen: a.headLen, headHash: a.headHash });

test("a Claude transcript is found by its conversation id under the shared projects dir and read from the cursor in complete lines", async () => {
  const file = claudeFile("-any-folder", SID, `${L(1)}\n${L(2)}\n${L(3)}\n{"partial`);
  const size = statSync(file).size;
  const a = await claudeRead(ZERO) as Read;
  expect(a).toMatchObject({ id: SID, lines: [L(1), L(2), L(3)], rewritten: false, skipped: 0, headLen: Math.min(256, size), size, ino: statSync(file).ino });
  expect(a.next).toBe(size - '{"partial'.length);
  expect(await claudeRead(cursorOf(a))).toMatchObject({ lines: [] });
  appendFileSync(file, `}\n${L(5)}\n`);
  const b = await claudeRead(cursorOf(a)) as Read;
  expect(b).toMatchObject({ lines: ['{"partial}', L(5)], rewritten: false });
  // A cursor of another conversation reads this one from the start.
  expect((await claudeRead({ ...cursorOf(b), sid: SID2 }) as Read).lines).toHaveLength(5);
  // The budget and the line cap reach the chunk read: a line longer than the budget is read whole up to the cap,
  // and skipped over it.
  expect(await claudeRead(ZERO, 50, 1000)).toMatchObject({ lines: [L(1)], skipped: 0, next: L(1).length + 1 });
  expect(await claudeRead(ZERO, 50, 60)).toMatchObject({ lines: [], skipped: 1, next: L(1).length + 1 });
  expect(calls).toEqual([]);
});

test("a transcript that shrank or whose head changed is read again from the start", async () => {
  const file = claudeFile("-any-folder", SID, `${L(1)}\n${L(2)}\n${L(3)}\n`);
  const a = await claudeRead(ZERO) as Read;
  writeFileSync(file, `${L(7)}\n`);
  expect(await claudeRead(cursorOf(a))).toMatchObject({ rewritten: true, lines: [L(7)], next: L(7).length + 1 });
  // Same size and inode, another head.
  writeFileSync(file, `${L(4)}\n${L(2)}\n${L(3)}\n${L(9)}\n`);
  const b = await claudeRead(ZERO) as Read;
  writeFileSync(file, `${L(5)}\n${L(2)}\n${L(3)}\n${L(9)}\n`);
  expect(await claudeRead(cursorOf(b))).toMatchObject({ rewritten: true, lines: [L(5), L(2), L(3), L(9)] });
  // Another inode, same content: written next to it and renamed over it, so the old inode cannot be reused.
  writeFileSync(file, `${L(4)}\n${L(2)}\n${L(3)}\n${L(9)}\n`);
  writeFileSync(`${file}.new`, `${L(4)}\n${L(2)}\n${L(3)}\n${L(9)}\n`);
  renameSync(`${file}.new`, file);
  expect(await claudeRead(cursorOf(b))).toMatchObject({ rewritten: true, lines: [L(4), L(2), L(3), L(9)] });
});

test("no transcript yet is {id:null}; the same conversation id in two project folders is refused", async () => {
  // No Claude session has started on this Mac yet: the projects dir itself is missing.
  expect(await claudeRead(ZERO)).toEqual({ id: null });
  claudeFile("-a", SID, `${L(1)}\n`);
  expect(await mirror.transcript({ agent: "claude", conversationId: SID2, cursor: ZERO, budget: 1000, lineCap: 100 })).toEqual({ id: null });
  claudeFile("-b", SID, `${L(1)}\n`);
  await expect(mirror.transcript({ agent: "claude", conversationId: SID, cursor: ZERO, budget: 1000, lineCap: 100 })).rejects.toMatchObject({ status: 409, code: "transcript-ambiguous" });
});

test("a symlinked transcript or project folder is never read; a conversation id that is not a UUID is 400", async () => {
  const elsewhere = join(tmp, "elsewhere");
  mkdirSync(elsewhere);
  writeFileSync(join(elsewhere, `${SID}.jsonl`), `${L(1)}\n`);
  mkdirSync(cfg.claudeProjectsDir, { recursive: true });
  symlinkSync(elsewhere, join(cfg.claudeProjectsDir, "-linked-folder"));
  expect(await claudeRead(ZERO)).toEqual({ id: null });
  mkdirSync(join(cfg.claudeProjectsDir, "-real"));
  symlinkSync(join(elsewhere, `${SID}.jsonl`), join(cfg.claudeProjectsDir, "-real", `${SID}.jsonl`));
  expect(await claudeRead(ZERO)).toEqual({ id: null });
  await expect(claudeRead(ZERO, 1000, 100, "../x")).rejects.toMatchObject({ status: 400, code: "bad-request" });
});

test("a transcript read refuses a malformed request before touching anything", async () => {
  const ok = { agent: "claude", conversationId: SID, cursor: ZERO, budget: 1000, lineCap: 100 };
  for (const bad of [{ agent: "grok" }, { conversationId: SID.toUpperCase() }, { budget: 0 }, { budget: 1.5 }, { lineCap: -1 }, { lineCap: LINE_CAP + 1 },
    { cursor: null }, { cursor: { ...ZERO, offset: -1 } }, { cursor: { ...ZERO, sid: 3 } }, { cursor: { ...ZERO, headHash: null } }, { cursor: { ...ZERO, home: "../x" } },
    { agent: "codex" }, { agent: "codex", accountId: ".." }]) {
    await expect(mirror.transcript({ ...ok, ...bad } as never)).rejects.toMatchObject({ status: 400, code: "bad-request" });
  }
  await expect(mirror.transcript(null as never)).rejects.toMatchObject({ status: 400, code: "bad-request" });
  expect(calls).toEqual([]);
});

test("a Codex read that refuses the file, dies or times out is 502 probe-failed, never a chunk", async () => {
  mkdirSync(join(cfg.codexPoolDir, "acc1"), { recursive: true });
  const read = () => mirror.transcript({ agent: "codex", accountId: "acc1", conversationId: TID, cursor: ZERO, budget: 1000, lineCap: 100 });
  reply = { code: 0, stdout: '{"error": "not-a-file"}', stderr: "" };
  const refused = read();
  await expect(refused).rejects.toMatchObject({ status: 502, code: "probe-failed" });
  await expect(refused).rejects.toThrow(/not-a-file/);
  reply = { code: 1, stdout: "", stderr: "OSError: the home is not a real directory\n" };
  await expect(read()).rejects.toThrow(/the home is not a real directory/);
  reply = { code: 143, stdout: "", stderr: "timed out after 10 s" };
  await expect(read()).rejects.toMatchObject({ status: 502, code: "probe-failed" });
  expect(callOpts.map((o) => o!.timeoutMs)).toEqual([10_000, 10_000, 10_000]);
});

test.skipIf(!Bun.which("python3"))("a Codex rollout is read by MIRROR_CODEX_READ in the account's home; an account without a profile is 404 no-profile", async () => {
  const r1 = JSON.stringify({ type: "session_meta", payload: { id: TID } }), r2 = JSON.stringify({ type: "event_msg", payload: { type: "task_started" } });
  const day = join(cfg.codexPoolDir, "acc1", "sessions", "2026", "12", "14");
  mkdirSync(day, { recursive: true });
  writeFileSync(join(day, `rollout-x-${TID}.jsonl`), `${r1}\n${r2}\n`);
  mkdirSync(join(cfg.codexPoolDir, "acc2"));
  const real = (cmd: string[], o?: Parameters<Runner>[1]) => { calls.push(cmd); callOpts.push(o); return realRunner(["python3", ...cmd.slice(1)], o); };
  const codex = new MacMirror({ cfg, run: real, session: () => null, switching: () => false });

  const a = await codex.transcript({ agent: "codex", accountId: "acc1", conversationId: TID, cursor: ZERO, budget: 1_000_000, lineCap: 1000 }) as Read;
  expect(a).toMatchObject({ id: TID, lines: [r1, r2], rewritten: false });
  const home = realpathSync(join(cfg.codexPoolDir, "acc1"));
  expect(calls[0]).toEqual([cfg.pythonBin, "-I", "-c", MIRROR_CODEX_READ, home, TID, JSON.stringify(ZERO), "1000000", "1000"]);

  // The cursor's home is an account id; the script compares it with the home it reads, so it gets that home's realpath.
  await codex.transcript({ agent: "codex", accountId: "acc1", conversationId: TID, cursor: { ...cursorOf(a), home: "acc2" }, budget: 1000, lineCap: 100 });
  expect(JSON.parse(calls[1]![6]!).home).toBe(realpathSync(join(cfg.codexPoolDir, "acc2")));

  await expect(codex.transcript({ agent: "codex", accountId: "acc9", conversationId: TID, cursor: ZERO, budget: 1000, lineCap: 100 }))
    .rejects.toMatchObject({ status: 404, code: "no-profile" });
  await expect(codex.transcript({ agent: "codex", accountId: "acc1", conversationId: TID, cursor: { ...ZERO, home: "acc9" }, budget: 1000, lineCap: 100 }))
    .rejects.toMatchObject({ status: 404, code: "no-profile" });
  expect(calls).toHaveLength(2);
});
