import { afterEach, expect, test } from "bun:test";
import { appendFileSync, closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hono } from "hono";
import type { MirrorResponse } from "../../shared/mirror";
import type { ThreadItem } from "../../shared/thread";
import type { ExecResult } from "../src/ccUpkeep";
import { AGENT_RUNTIMES } from "../src/agents";
import { insertNotifyLog, insertSession, openDb, type SessionRow } from "../src/db";
import { CODEX_CHUNK_BYTES, mapCodexLines, MIRROR_CODEX_READ, newCodexMapState } from "../src/codexMirror";
import { EventBus } from "../src/eventBus";
import { registerMirrorRoutes } from "../src/mirrorApi";
import { stageThreadImage } from "../src/threadImages";
import { ThreadStore } from "../src/threadStore";
import { png } from "./helpers/images";
import { MAX_AGENT_IMAGE_BYTES } from "../../shared/macHost";
import {
  ANSWER_MESSAGES, answerPlan, CLAUDE_BUILTIN_COMMANDS, CLAUDE_MENU_COMMANDS, CODEX_TICK_CHUNKS, mapClaudeLines, MIRROR_ANSWER, MIRROR_IMAGE, MIRROR_LOCATE, MIRROR_SEND, MirrorSendRefused, parseLocate,
  queuedTexts, readChunk, SEEN_TIMEOUT_MS, TranscriptMirror, type MapState,
} from "../src/transcriptMirror";

const FIXTURE = join(import.meta.dir, "../../shared/fixtures/mirror/claude-transcript.jsonl");
const fixtureLines = () => readFileSync(FIXTURE, "utf8").split("\n").filter((l) => l.trim() !== "");
const SID = "11111111-2222-4333-8444-555555555555";
const SID2 = "22222222-3333-4444-8555-666666666666";

const cleanups: (() => void)[] = [];
afterEach(() => { while (cleanups.length) cleanups.pop()!(); });
const tmp = (prefix: string) => {
  const d = mkdtempSync(join(tmpdir(), prefix));
  cleanups.push(() => rmSync(d, { recursive: true, force: true }));
  return d;
};

/** Maps `lines` (in chunks of `size` lines) into a fresh store; returns the shown items in a compact form. */
function render(lines: string[], size = lines.length) {
  const store = ThreadStore.open(tmp("mirror-map-"), "dev-x", { dir: "_mirrors" });
  cleanups.push(() => store.close());
  const st: MapState = { openRun: null, lastRun: null };
  let seq = 0;
  const seen: string[] = [];
  for (let i = 0; i < lines.length; i += size) {
    const m = mapClaudeLines(lines.slice(i, i + size), st, 0);
    seen.push(...m.seen);
    store.applyBatch(m.events.map((e) => ({ seq: ++seq, ts: e.ts, event: e.event })), JSON.stringify(st));
  }
  return { snapshot: store.snapshot(), seen, st };
}

/** Maps Codex rollout lines (in chunks of `size`) into a fresh store; returns its snapshot. */
function renderCodex(lines: string[], size = lines.length) {
  const store = ThreadStore.open(tmp("mirror-codex-map-"), "dev-x", { dir: "_mirrors" });
  cleanups.push(() => store.close());
  const st = newCodexMapState();
  let seq = 0;
  const seen: string[] = [];
  for (let i = 0; i < lines.length; i += size) {
    const m = mapCodexLines(lines.slice(i, i + size), st, "01aaaaaa-0000-7000-8000-000000000001", 0);
    seen.push(...m.seen);
    store.applyBatch(m.events.map((e) => ({ seq: ++seq, ts: e.ts, event: e.event })), JSON.stringify(st));
  }
  return Object.assign(store.snapshot(), { seen });
}

const brief = (i: ThreadItem) =>
  i.kind === "tool" ? `tool ${i.tool} ${i.status}${i.isError ? " error" : ""}: ${i.output ?? ""}` : `${i.kind}: ${i.text}`;

test("the fixture maps onto user, assistant, tool and notice items; thinking, sidechain, meta and noise are dropped", () => {
  const { snapshot, seen } = render(fixtureLines());
  expect(snapshot.items.map(brief)).toEqual([
    "notice: Ran /model",
    "notice: Set model to test",
    "user: List the files in the repository",
    "assistant: I'll list them.",
    "tool Bash done: README.md\nsrc",
    "tool Read done error: File does not exist.",
    "assistant: There are two entries: README.md and src.",
    "user: Also count them",
    "assistant: Two.",
    "user: What is in this screenshot?\n[image]",
    "tool AskUserQuestion done error: The user doesn't want to proceed with this tool use.",
    "request: Which file?",
    "notice: Conversation compacted",
    "assistant: The background task finished.",
  ]);
  expect(snapshot.runs.map((r) => [r.origin, r.status])).toEqual([
    ["user", "completed"], ["user", "completed"], ["user", "interrupted"], ["agent", "completed"],
  ]);
  // Every run has its end seq, which the changes card anchors on.
  expect(snapshot.runs.every((r) => r.endedSeq !== null)).toBe(true);
  expect(snapshot.items.find((i) => i.tool === "Bash")!.input).toEqual({ command: "ls", description: "List files" });
  expect(seen).toEqual(["List the files in the repository", "Also count them", "Also count them", "What is in this screenshot?"]);
  expect(JSON.stringify(snapshot)).not.toContain("private reasoning");
  expect(JSON.stringify(snapshot)).not.toContain("subagent text");
  expect(JSON.stringify(snapshot)).not.toContain("Summary:");
});

const askLine = (uuid: string, id: string, questions: unknown[]) =>
  JSON.stringify({ type: "assistant", uuid, timestamp: "2026-12-19T12:00:01.000Z", message: { content: [{ type: "tool_use", id, name: "AskUserQuestion", input: { questions } }] } });
const askResult = (uuid: string, id: string, text: string, extra: Record<string, unknown> = {}) =>
  JSON.stringify({ type: "user", uuid, timestamp: "2026-12-19T12:00:09.000Z", message: { content: [{ type: "tool_result", tool_use_id: id, content: text, ...extra }] } });
const QUESTIONS = [
  { question: "Pick a fruit?", header: "Fruit", options: [{ label: "Apple", description: "A crisp apple" }, { label: "Pear" }], multiSelect: false },
  { question: "Pick snacks?", header: "Snacks", options: [{ label: "Chips" }, { label: "Nuts" }], multiSelect: true },
];

test("AskUserQuestion opens one request per question, which its result answers", () => {
  const user = JSON.stringify({ type: "user", uuid: "u1", timestamp: "2026-12-19T12:00:00.000Z", message: { content: "ask me" } });
  const open = render([user, askLine("a1", "toolu_q", QUESTIONS)]).snapshot;
  expect(open.pending.map((p) => [p.requestId, p.kind, p.prompt, p.options, p.multiSelect ?? null])).toEqual([
    ["toolu_q:0", "question", "Pick a fruit?", [{ label: "Apple", description: "A crisp apple" }, { label: "Pear" }], false],
    ["toolu_q:1", "question", "Pick snacks?", [{ label: "Chips" }, { label: "Nuts" }], true],
  ]);
  // The same call seen again opens nothing new, and a later result without the answers keeps the first ones.
  const answered = render([user, askLine("a1", "toolu_q", QUESTIONS), askLine("a1", "toolu_q", QUESTIONS),
    askResult("u2", "toolu_q", 'The user answered: "Pick a fruit?"="Mango", "Pick snacks?"="Chips, Nuts". Read the answers carefully.'),
    askResult("u3", "toolu_q", "The user answered."),
  ]);
  expect(answered.snapshot.pending).toEqual([]);
  expect(answered.snapshot.items.filter((i) => i.kind === "request").map((i) => [i.itemId, i.status, i.output])).toEqual([
    ["toolu_q:0", "answered", "Mango"], ["toolu_q:1", "answered", "Chips, Nuts"],
  ]);
  expect(answered.st.questions ?? {}).toEqual({});
});

test("the answers come from toolUseResult when Claude records them there", () => {
  const line = JSON.stringify({ type: "user", uuid: "u2", timestamp: "2026-12-19T12:00:09.000Z", toolUseResult: { answers: { "Pick a fruit?": "Pear", "Pick snacks?": "Nuts" } },
    message: { content: [{ type: "tool_result", tool_use_id: "toolu_q", content: "Your questions have been answered." }] } });
  const { snapshot } = render([askLine("a1", "toolu_q", QUESTIONS), line]);
  expect(snapshot.items.filter((i) => i.kind === "request").map((i) => i.output)).toEqual(["Pear", "Nuts"]);
});

test("a question rejected in the terminal (Esc) expires; a call without questions opens nothing", () => {
  const rejected = render([askLine("a1", "toolu_q", QUESTIONS), askResult("u2", "toolu_q", "The user doesn't want to proceed with this tool use.", { is_error: true })]).snapshot;
  expect(rejected.items.filter((i) => i.kind === "request").map((i) => i.status)).toEqual(["expired", "expired"]);
  expect(render([askLine("a1", "toolu_e", [])]).snapshot.pending).toEqual([]);
  expect(render([askLine("a1", "toolu_e", [{ header: "no question" }])]).snapshot.pending).toEqual([]);
});

test("Claude Code's recap (away_summary) is a recap notice; an empty one adds nothing", () => {
  const sys = (uuid: string, content: string) =>
    JSON.stringify({ type: "system", subtype: "away_summary", content, uuid, timestamp: "2026-12-11T00:16:00.000Z", isMeta: false });
  const user = JSON.stringify({ type: "user", uuid: "u1", timestamp: "2026-12-11T00:15:00.000Z", message: { role: "user", content: "watch it" } });
  const { snapshot } = render([user, sys("s1", " Goal: green CI. PR #12 is pushed. \n"), sys("s2", "  ")]);
  expect(snapshot.items.map((i) => [i.kind, i.text, i.tone ?? null])).toEqual([
    ["user", "watch it", null],
    ["notice", "Goal: green CI. PR #12 is pushed.", "recap"],
  ]);
});

test("a goal follows Claude's goal_status entries: set, kept by a check that fails, over once met, given up or cleared", () => {
  const SET = "2026-12-20T01:52:32.000Z";
  const set = goalStatus("g1", { met: false, sentinel: true, condition: "green CI" }, SET);
  const check = goalStatus("g2", { met: false, condition: "green CI", reason: "CI still runs." }, "2026-12-20T02:10:00.000Z");
  const notices = (lines: string[]) => { const r = render(lines); return { goal: r.st.goal, items: r.snapshot.items.map(brief) }; };
  const running = { condition: "green CI", since: Date.parse(SET) };
  expect(notices([set])).toEqual({ goal: running, items: [] });
  expect(notices([set, check])).toEqual({ goal: running, items: [] });
  expect(notices([set, check, goalStatus("g3", { met: true, condition: "green CI", reason: "CI is green.", iterations: 2, durationMs: 9000, tokens: 1200 })]))
    .toEqual({ goal: null, items: ["notice: Goal achieved"] });
  expect(notices([set, goalStatus("g3", { met: false, failed: true, condition: "green CI", reason: " The repository has no CI. " })]))
    .toEqual({ goal: null, items: ["notice: Goal given up: The repository has no CI."] });
  // /goal clear: Claude's own sentinel, which the command's "Ran /goal" already tells.
  expect(notices([set, goalStatus("g3", { met: true, sentinel: true, condition: "green CI" })])).toEqual({ goal: null, items: [] });
  // Claude repeats the set entry after a compaction: the time goes on. Set again once it was cleared, or with another
  // condition, it starts anew. A cursor saved before goals were read learns of one from its next check.
  const again = "2026-12-20T03:00:00.000Z";
  const repeated = goalStatus("g4", { met: false, sentinel: true, condition: "green CI" }, again);
  expect(notices([set, repeated]).goal).toEqual(running);
  expect(notices([set, goalStatus("g3", { met: true, sentinel: true, condition: "green CI" }), repeated]).goal).toEqual({ condition: "green CI", since: Date.parse(again) });
  expect(notices([set, goalStatus("g4", { met: false, sentinel: true, condition: "a release" }, again)]).goal).toEqual({ condition: "a release", since: Date.parse(again) });
  expect(notices([check]).goal).toEqual({ condition: "green CI", since: Date.parse("2026-12-20T02:10:00.000Z") });
  // A check still under way when the goal was cleared does not bring it back.
  expect(notices([set, goalStatus("g3", { met: true, sentinel: true, condition: "green CI" }), check]).goal).toBeNull();
  expect(notices([goalStatus("g1", { met: false, sentinel: true, condition: "" })]).goal).toBeUndefined();
});

test("a command leaves \"Ran /name\" and its one-line answer, recorded as a user entry or as a local_command one; a longer answer is the terminal's", () => {
  const ran = (name: string, args = "") => `<command-name>/${name}</command-name>\n            <command-message>${name}</command-message>\n            <command-args>${args}</command-args>`;
  const out = (text: string) => `<local-command-stdout>${text}</local-command-stdout>`;
  const local = (uuid: string, content: string) => JSON.stringify({ type: "system", subtype: "local_command", content, level: "info", isMeta: false, uuid });
  const user = (uuid: string, content: string, more: Record<string, unknown> = {}) => JSON.stringify({ type: "user", uuid, message: { role: "user", content }, ...more });
  const { snapshot } = render([
    local("c1", ran("rename", "pane test")), local("c2", out("Session renamed to: pane test")),
    local("c3", ran("context")), local("c4", out(" \u001b[1mContext Usage\u001b[22m\n\u001b[38;5;244m⛁ ⛁ \u001b[39m  Haiku 5.5\n")),
    user("c5", ran("effort", "medium")), user("c6", out("\u001b[1mSet effort level to medium\u001b[22m")),
    user("c7", ran("goal", "green CI")), user("c8", out("Goal set: green CI\nand a second line")),
    user("c9", out("")), local("c10", out(`${"x".repeat(400)}`)),
    // No answer, as Claude writes it; and a link in one.
    local("c12", out("(no content)")), local("c13", out("See \u001b]8;;https://example.com\u0007the docs\u001b]8;;\u0007")),
    // A skill names its message first.
    user("c11", "<command-message>doctor</command-message>\n<command-name>/doctor</command-name>\n<command-args>now</command-args>", { origin: { kind: "human" } }),
  ]);
  expect(snapshot.items.map(brief)).toEqual([
    "notice: Ran /rename", "notice: Session renamed to: pane test", "notice: Ran /context",
    "notice: Ran /effort", "notice: Set effort level to medium", "notice: Ran /goal",
    `notice: ${"x".repeat(299)}…`, "notice: See the docs", "notice: Ran /doctor",
  ]);
});

test("reading the fixture line by line gives the same thread as reading it at once", () => {
  const whole = render(fixtureLines()).snapshot;
  const parts = render(fixtureLines(), 1).snapshot;
  expect(parts.items.map(brief)).toEqual(whole.items.map(brief));
  expect(parts.runs.map((r) => r.status)).toEqual(whole.runs.map((r) => r.status));
});

test("a long tool input is clipped and a long result is cut to its byte budget", () => {
  const big = "x".repeat(50_000);
  const lines = [
    JSON.stringify({ type: "user", uuid: "u1", timestamp: "2026-01-01T00:00:00Z", message: { content: "go" } }),
    JSON.stringify({ type: "assistant", uuid: "a1", message: { content: [{ type: "tool_use", id: "t1", name: "Write", input: { content: big } }] } }),
    JSON.stringify({ type: "user", uuid: "u2", message: { content: [{ type: "tool_result", tool_use_id: "t1", content: big }] } }),
  ];
  const tool = render(lines).snapshot.items.find((i) => i.kind === "tool")!;
  expect(((tool.input as { content: string }).content).length).toBe(4_001);
  expect(tool.output!.endsWith("… (output clipped)")).toBe(true);
  expect(tool.output!.length).toBeLessThan(16 * 1024 + 30);
});

test("readChunk returns complete lines only, reads a line longer than the budget whole, and skips one over the cap, off the event loop", async () => {
  const dir = tmp("mirror-chunk-");
  const file = join(dir, "t.jsonl");
  writeFileSync(file, `{"a":1}\n${"y".repeat(30)}\n{"b":2}\n{"partial"`);
  const fd = openSync(file, "r");
  cleanups.push(() => closeSync(fd));
  const size = Buffer.byteLength(readFileSync(file));
  // An async read (the thread pool's), so a long transcript read before an end does not block devd's event loop.
  const pending = readChunk(fd, 0, size, 10, 100);
  expect(pending).toBeInstanceOf(Promise);
  await pending;
  const first = await readChunk(fd, 0, size, 10, 100);
  expect(first.lines).toEqual(['{"a":1}']);
  const second = await readChunk(fd, first.next, size, 10, 100);
  expect(second.lines).toEqual(["y".repeat(30)]);
  const rest = await readChunk(fd, second.next, size, 1000, 100);
  expect(rest.lines).toEqual(['{"b":2}']);
  expect(await readChunk(fd, rest.next, size, 1000, 100)).toEqual({ lines: [], next: rest.next, skipped: 0 });
  const over = await readChunk(fd, second.next - 31, size, 10, 20);
  expect(over).toEqual({ lines: [], next: second.next, skipped: 1 });
});

const locateOut = (o: { pane?: { pid: number; inMode: boolean; title?: string } | null; procs?: ([number, number, string] | [number, number, string, string])[]; claude?: Record<string, { sid: unknown; status: unknown }>; codex?: Record<string, unknown> }) =>
  JSON.stringify({ pane: o.pane === undefined ? { pid: 10, inMode: false } : o.pane, procs: (o.procs ?? []).map((p) => p.length === 3 ? [...p, "777"] : p), claude: o.claude ?? {}, codex: o.codex ?? {} });

test("parseLocate finds the pane's nearest agent and trusts only a well-formed session id", () => {
  const procs: [number, number, string][] = [[10, 1, "bash"], [20, 10, "claude"], [30, 20, "claude"], [40, 1, "claude"]];
  expect(parseLocate(locateOut({ procs, claude: { "20": { sid: SID, status: "busy" } } })))
    .toEqual({ kind: "claude", pid: 20, start: "777", inMode: false, sid: SID, status: "busy" });
  expect(parseLocate(locateOut({ procs, claude: { "20": { sid: "../../etc/passwd", status: "weird" } } })))
    .toEqual({ kind: "claude", pid: 20, start: "777", inMode: false, sid: null, status: null });
  const codexAt = (home: string) => parseLocate(locateOut({ procs: [[10, 1, "bash"], [11, 10, "codex", "5"]], codex: { "11": { home, open: [SID, "../x"] } } }));
  expect(codexAt("/home/dev/.codex")).toEqual({ kind: "codex", pid: 11, start: "5", inMode: false, home: "/home/dev/.codex", open: [SID], titleThread: null });
  expect(codexAt(`/home/dev/.codex-accounts/${SID2}`)).toMatchObject({ home: `/home/dev/.codex-accounts/${SID2}` });
  // Only the default home or an account profile's: a CODEX_HOME the agent chose itself is not read.
  for (const foreign of ["/tmp/codex", "/home/dev/.codex-accounts/default", `/home/dev/.codex-accounts/${SID2}/..`, "/home/dev/.codex/", "relative"]) {
    expect(codexAt(foreign)).toMatchObject({ kind: "codex", home: null });
  }
  expect(parseLocate(locateOut({ procs: [[10, 1, "bash"], [11, 10, "grok"]] }))).toEqual({ kind: "other", runtime: "grok", inMode: false });
  // The thread id agent-launch has Codex put in the terminal title (truncated by Codex to 29 characters and "...").
  const codexTitled = (title: string) => parseLocate(locateOut({ pane: { pid: 10, inMode: false, title }, procs: [[10, 1, "bash"], [11, 10, "codex", "5"]], codex: { "11": { home: "/home/dev/.codex", open: [] } } }));
  expect(codexTitled("⠋ work | 01a20f04-879d-7191-83d5-8dd05...")).toMatchObject({ titleThread: "01a20f04-879d-7191-83d5-8dd05" });
  expect(codexTitled(`work | ${SID}`)).toMatchObject({ titleThread: SID });
  // No id, too short a prefix to tell threads apart, or two ids (a project name that looks like one): unknown.
  for (const title of ["work", "work | 01a20f04-879d-7191...", `${SID} | 01a20f04-879d-7191-83d5-8dd05...`, "work | 01A20F04-879D-7191-83D5-8DD05..."]) {
    expect(codexTitled(title)).toMatchObject({ titleThread: null });
  }
  expect(parseLocate(locateOut({ procs: [[10, 1, "bash"]] }))).toEqual({ kind: "no-agent", inMode: false });
  expect(parseLocate(locateOut({ pane: null }))).toEqual({ kind: "no-pane" });
  expect(parseLocate("not json")).toBeNull();
});

const TMUX: SessionRow = {
  id: "dev-a-tmux", folder: "acme", project: "a", repo: "tmux", container: "dev-a-tmux",
  port_base: 40200, status: "running", solo: 0, created_at: 0, last_active_at: 0, important: 0, agent: "claude", runtime: "tmux",
};
const CHAT: SessionRow = { ...TMUX, id: "dev-a-chat", container: "dev-a-chat", repo: "chat", port_base: 40300, runtime: "chat" };

/** Codex: `codexHome` is the local directory standing in for the reported CODEX_HOME (`home`, default /home/dev/.codex;
 *  the read script runs for real against it), `homes` maps further reported homes; `codexOpen`: the threads whose
 *  rollouts the codex process has open; `pid`/`start`: the agent process (20, "777"). */
interface Pane {
  sid: string | null; status?: string; agent?: string; inMode?: boolean; sendResult?: string; sendErr?: string; answerResult?: string; noPane?: boolean;
  /** The locate exec itself fails (a timeout, docker gone). */
  locateFails?: boolean;
  /** The container is stopped (the backup stopped it): every exec fails with exit 1, docker reports it exited. */
  stopped?: boolean;
  codexHome?: string; home?: string; homes?: Record<string, string>; codexOpen?: string[]; pid?: number; start?: string;
  /** The pane's terminal title (Codex: carries the thread id when agent-launch started it). */
  title?: string;
  /** Holds every pane read until it settles: a slow `docker exec`. */
  gate?: Promise<void>;
}

function setup(pane: Pane, isEnding: (id: string) => boolean = () => false, o: { finalReadMs?: number } = {}) {
  const root = tmp("mirror-root-");
  const projects = join(root, "_claude-projects", TMUX.id);
  mkdirSync(projects, { recursive: true });
  const db = openDb(":memory:");
  insertSession(db, TMUX);
  insertSession(db, CHAT);
  const calls: { cmd: string[]; stdin?: string }[] = [];
  const logs: string[] = [];
  let now = 1_000_000;
  // The container's /workspace; the image script runs for real against it (and the local /tmp).
  const workspace = realpathSync(tmp("mirror-ws-"));
  const exec = async (_c: string, cmd: string[], _t: number, stdin?: string): Promise<ExecResult> => {
    calls.push({ cmd, stdin });
    const ok = (stdout: string): ExecResult => ({ code: 0, stdout, stderr: "", timedOut: false });
    if (cmd[3] === MIRROR_LOCATE) {
      await pane.gate;
      if (pane.stopped) return { code: 1, stdout: "", stderr: "Error response from daemon: container abc is not running", timedOut: false };
      if (pane.locateFails) return { code: 1, stdout: "", stderr: "context deadline exceeded", timedOut: true };
      if (pane.noPane) return ok(locateOut({ pane: null }));
      const agent = pane.agent ?? "claude";
      const pid = pane.pid ?? 20;
      return ok(locateOut({ pane: { pid: 10, inMode: pane.inMode ?? false, title: pane.title ?? "" }, procs: agent === "none" ? [[10, 1, "bash"]] : [[10, 1, "bash"], [pid, 10, agent, pane.start ?? "777"]],
        claude: agent === "claude" ? { [pid]: { sid: pane.sid, status: pane.status ?? "idle" } } : {},
        codex: agent === "codex" ? { [pid]: { home: pane.home ?? "/home/dev/.codex", open: pane.codexOpen ?? [] } } : {} }));
    }
    if (cmd[3] === MIRROR_CODEX_READ) {
      const homes: Record<string, string> = { "/home/dev/.codex": pane.codexHome ?? "/nonexistent", ...pane.homes };
      const r = Bun.spawnSync(["python3", ...cmd.slice(1, 4), homes[cmd[4]!] ?? cmd[4]!, ...cmd.slice(5)]);
      return { code: r.exitCode ?? 1, stdout: r.stdout.toString(), stderr: r.stderr.toString(), timedOut: false };
    }
    if (cmd[3] === MIRROR_IMAGE) {
      const local = (p: string) => (p === "/workspace" || p.startsWith("/workspace/") ? workspace + p.slice("/workspace".length) : p);
      const r = Bun.spawnSync(["python3", ...cmd.slice(1, 4), ...cmd.slice(4).map(local)]);
      return { code: r.exitCode ?? 1, stdout: r.stdout.toString(), stderr: r.stderr.toString(), timedOut: false };
    }
    if (cmd[3] === MIRROR_SEND) return { ...ok(pane.sendResult ?? '{"ok": true}'), stderr: pane.sendErr ?? "" };
    if (cmd[3] === MIRROR_ANSWER) return ok(pane.answerResult ?? '{"ok": true}');
    throw new Error(`unexpected exec ${cmd.join(" ")}`);
  };
  const bus = new EventBus();
  const containerState = async () => (pane.stopped ? "exited" as const : "running" as const);
  const mirror = new TranscriptMirror({ db, root, bus, exec, containerState, isEnding, live: () => null, now: () => now, log: (m) => logs.push(m), ...o });
  cleanups.push(() => { mirror.release(TMUX.id); mirror.release(CHAT.id); });
  const write = (sid: string, lines: string[]) => appendFileSync(join(projects, `${sid}.jsonl`), lines.map((l) => `${l}\n`).join(""));
  /** A hook event of the session naming agent thread `thread` (what Codex's hooks record). */
  const hook = (thread: string, event = "user_prompt_submit") => insertNotifyLog(db, { ts: now, session_id: TMUX.id, event, decision: "sent", reason: null, inflight: 0, teammates: 0, agent_session_id: thread, detail: null });
  const t = { pane, mirror, calls, logs, bus, projects, write, root, hook, workspace, advance: (ms: number) => { now += ms; },
    /** devd restarts: a new mirror over the same root and database. */
    restart: () => {
      t.mirror.release(TMUX.id);
      t.mirror = new TranscriptMirror({ db, root, bus, exec, containerState, isEnding, live: () => null, now: () => now, log: (m) => logs.push(m) });
      const next = t.mirror;
      cleanups.push(() => next.release(TMUX.id));
    } };
  return t;
}

const items = (m: TranscriptMirror) => m.store(TMUX.id).snapshot().items.map(brief);

test("the mirror backfills the transcript, then reads only what was appended", async () => {
  const t = setup({ sid: SID });
  const lines = fixtureLines();
  t.write(SID, lines.slice(0, 10));
  await t.mirror.refresh(TMUX.id);
  expect(items(t.mirror)).toContain("user: List the files in the repository");
  const before = t.mirror.store(TMUX.id).lastSeq();
  await t.mirror.refresh(TMUX.id);
  expect(t.mirror.store(TMUX.id).lastSeq()).toBe(before); // nothing new, nothing applied
  t.write(SID, lines.slice(10));
  await t.mirror.refresh(TMUX.id);
  expect(items(t.mirror)).toEqual(render(lines).snapshot.items.map(brief));
  expect(t.mirror.info(TMUX.id)).toMatchObject({ state: "live", conversationId: SID, activity: "idle", sendBlock: null });
});

test("a new conversation (/clear) adds a notice and continues in the same mirror", async () => {
  const pane: Pane = { sid: SID, status: "busy" };
  const t = setup(pane);
  t.write(SID, fixtureLines().slice(0, 7));
  await t.mirror.refresh(TMUX.id);
  pane.sid = SID2;
  t.write(SID2, [JSON.stringify({ type: "user", uuid: "n1", origin: { kind: "human" }, message: { content: "Fresh start" } })]);
  await t.mirror.refresh(TMUX.id);
  const shown = items(t.mirror);
  expect(shown.slice(-2)).toEqual(["notice: New conversation", "user: Fresh start"]);
  // The old conversation's open run was closed, not left running.
  expect(t.mirror.store(TMUX.id).snapshot().runs.filter((r) => r.status === "running")).toHaveLength(1);
});

test("an idle agent closes a turn whose end entry never came; a busy one keeps it running", async () => {
  const pane: Pane = { sid: SID, status: "busy" };
  const t = setup(pane);
  t.write(SID, [JSON.stringify({ type: "user", uuid: "u1", origin: { kind: "human" }, message: { content: "Work" } })]);
  await t.mirror.refresh(TMUX.id);
  expect(t.mirror.store(TMUX.id).snapshot().runs.map((r) => r.status)).toEqual(["running"]);
  pane.status = "idle";
  await t.mirror.refresh(TMUX.id);
  expect(t.mirror.store(TMUX.id).snapshot().runs.map((r) => r.status)).toEqual(["completed"]);
});

test("a refresh still running when the session is released does not reopen the store", async () => {
  const t = setup({ sid: SID });
  t.write(SID, fixtureLines());
  const pending = t.mirror.refresh(TMUX.id);
  t.mirror.release(TMUX.id);
  await pending;
  expect(existsSync(join(t.root, "_mirrors", `${TMUX.id}.sqlite`))).toBe(false);
});

// end() (sessions.ts) keeps the mirror as the ended session's transcript: one last read while the session is ending.
test("finalRefresh reads the transcript of an ending session that plain refreshes skip, and release leaves the store for the archive", async () => {
  let ending = false;
  const t = setup({ sid: SID }, () => ending);
  const lines = fixtureLines();
  t.write(SID, lines.slice(0, 10));
  await t.mirror.refresh(TMUX.id);
  t.write(SID, lines.slice(10));
  ending = true;
  await t.mirror.refresh(TMUX.id);
  expect(await t.mirror.finalRefresh(TMUX.id)).toEqual({ truncated: false });
  t.mirror.release(TMUX.id);
  expect(existsSync(join(t.root, "_mirrors", `${TMUX.id}.sqlite`))).toBe(true);
  const store = ThreadStore.open(t.root, TMUX.id, { dir: "_mirrors" });
  cleanups.push(() => store.close());
  expect(store.snapshot().items.map(brief)).toEqual(render(lines).snapshot.items.map(brief));
  // After the final read the session is ending again for everyone else.
  expect(t.mirror.session(TMUX.id)).toEqual({ error: "session-ending" });
});

// 2026-11-24: ended tmux Claude sessions were listed with no thread and no transcript, although their conversation was
// archived: the last read ran after the backup had stopped the container and found no pane. end() now reads live
// before the backup (finalRefresh) and once more after it stopped the container (finalTail), without a pane.
const NOTE = "The session holds 2 Claude conversations and no read of its terminal named the one it ended on, so none was picked.";
const native = (t: ReturnType<typeof setup>) => {
  t.mirror.release(TMUX.id);
  const store = ThreadStore.open(t.root, TMUX.id, { dir: "_mirrors" });
  cleanups.push(() => store.close());
  return { items: store.snapshot().items.map(brief), native: store.snapshot({ limit: 0 }).native };
};

test("the read after the stop reads the conversation the live read pinned to its end, with no pane and no note", async () => {
  const pane: Pane = { sid: SID };
  const t = setup(pane, () => true);
  const lines = fixtureLines();
  t.write(SID, lines.slice(0, 5));
  t.write(SID2, lines.slice(0, 3)); // another conversation in the same session (an earlier one, a /clear)
  expect(await t.mirror.finalRefresh(TMUX.id)).toEqual({ truncated: false });
  // The agent keeps writing until the backup stops the container.
  t.write(SID, lines.slice(5));
  pane.noPane = true;
  expect(await t.mirror.finalTail(TMUX.id)).toEqual({ truncated: false });
  const r = native(t);
  expect(r.items).toEqual(render(lines).snapshot.items.map(brief));
  expect(r.native).toMatchObject({ harness: "claude", nativeThreadId: SID });
});

test("a retried end (devd restarted after the live read) keeps the pinned conversation", async () => {
  const pane: Pane = { sid: SID };
  let ending = false;
  const t = setup(pane, () => ending);
  t.write(SID, fixtureLines().slice(0, 5));
  await t.mirror.refresh(TMUX.id);
  t.write(SID2, fixtureLines().slice(0, 3));
  t.write(SID, fixtureLines().slice(5));
  t.restart();
  ending = true;
  pane.noPane = true; // the stopped container: a plain no-pane answer
  expect(await t.mirror.finalRefresh(TMUX.id)).toEqual({ truncated: false });
  expect(await t.mirror.finalTail(TMUX.id)).toEqual({ truncated: false });
  expect(native(t)).toEqual({ items: render(fixtureLines()).snapshot.items.map(brief), native: expect.objectContaining({ nativeThreadId: SID }) });
});

test("without a pinned conversation the read after the stop takes the session's only one", async () => {
  const t = setup({ sid: null, noPane: true }, () => true);
  t.write(SID, fixtureLines());
  expect(await t.mirror.finalRefresh(TMUX.id)).toEqual({ truncated: false });
  expect(await t.mirror.finalTail(TMUX.id)).toEqual({ truncated: false });
  expect(native(t)).toEqual({ items: render(fixtureLines()).snapshot.items.map(brief), native: expect.objectContaining({ nativeThreadId: SID }) });
});

test("without a pinned conversation it does not pick one of several: it says so, and that is not a cut-short transcript", async () => {
  const t = setup({ sid: null, noPane: true }, () => true);
  t.write(SID, fixtureLines());
  t.write(SID2, fixtureLines().slice(0, 3));
  await t.mirror.finalRefresh(TMUX.id);
  expect(await t.mirror.finalTail(TMUX.id)).toEqual({ truncated: false, threadNote: NOTE });
  t.mirror.release(TMUX.id);
  expect(existsSync(join(t.root, "_mirrors", `${TMUX.id}.sqlite`))).toBe(false);
});

test("a final live read that cannot reach the pane is cut short and infers nothing; the read after the stop stays cut short", async () => {
  const pane: Pane = { sid: SID };
  let ending = false;
  const t = setup(pane, () => ending);
  t.write(SID, fixtureLines());
  await t.mirror.refresh(TMUX.id);
  ending = true;
  pane.locateFails = true;
  expect(await t.mirror.finalRefresh(TMUX.id)).toEqual({ truncated: true });
  expect(await t.mirror.finalTail(TMUX.id)).toEqual({ truncated: true });
  expect(t.logs).toContain(`mirror ${TMUX.id}: the final read could not reach the pane`);
});

// Review of #149 (A): after a restart the row still says running, but the backup has stopped the container, so the
// final live read's exec fails. That is certainly no pane, not an unknown one: the read after the stop is complete.
test("a final live read into a container the backup stopped is not cut short; the read after the stop completes it", async () => {
  const pane: Pane = { sid: SID };
  let ending = false;
  const t = setup(pane, () => ending);
  t.write(SID, fixtureLines().slice(0, 5));
  await t.mirror.refresh(TMUX.id);
  t.write(SID, fixtureLines().slice(5));
  t.restart();
  ending = true;
  pane.stopped = true;
  expect(await t.mirror.finalRefresh(TMUX.id)).toEqual({ truncated: false });
  expect(await t.mirror.finalTail(TMUX.id)).toEqual({ truncated: false });
  expect(native(t).items).toEqual(render(fixtureLines()).snapshot.items.map(brief));
});

// (B): a newer conversation than the pinned one (a /clear nobody watched) means the pinned one may not be where the
// session ended: not complete, and said so.
test("a conversation newer than the pinned one makes the read after the stop cut short, with a note", async () => {
  const pane: Pane = { sid: SID };
  const t = setup(pane, () => true);
  t.write(SID, fixtureLines());
  await t.mirror.finalRefresh(TMUX.id);
  t.write(SID2, fixtureLines().slice(0, 3));
  const later = new Date(Date.now() + 60_000);
  utimesSync(join(t.projects, `${SID2}.jsonl`), later, later);
  pane.stopped = true;
  expect(await t.mirror.finalTail(TMUX.id)).toEqual({ truncated: true,
    threadNote: `The session's newest Claude conversation (${SID2}) is not the one the last read of its terminal named (${SID}); the transcript is that one.` });
});

// (D): the pinned conversation is not in the projects dir (a Codex thread in the pane of a Claude session): the read
// after the stop has nothing to add, so the live read's result stands.
test("the read after the stop leaves the live result when the pinned conversation's file is not there", async () => {
  const pane: Pane = { sid: SID };
  const t = setup(pane, () => true);
  t.write(SID, fixtureLines());
  await t.mirror.finalRefresh(TMUX.id);
  rmSync(join(t.projects, `${SID}.jsonl`));
  expect(await t.mirror.finalTail(TMUX.id)).toBeNull();
});

// Review of #157: finalTail never throws (end() runs it between the backup and docker rm) and leaves no state behind:
// the session is ending again for everyone else, whichever way it returned.
test("finalTail never throws and leaves no state behind, also when it has nothing to add", async () => {
  const pane: Pane = { sid: SID };
  const t = setup(pane, () => true);
  t.write(SID, fixtureLines());
  await t.mirror.finalRefresh(TMUX.id);
  // Nothing to add (the pinned file is gone): no finalizing left over.
  rmSync(join(t.projects, `${SID}.jsonl`));
  expect(await t.mirror.finalTail(TMUX.id)).toBeNull();
  expect(t.mirror.session(TMUX.id)).toEqual({ error: "session-ending" });
  // The projects dir cannot be listed (here a file in its place): cut short, not a throw.
  rmSync(t.projects, { recursive: true });
  writeFileSync(t.projects, "");
  expect(await t.mirror.finalTail(TMUX.id)).toEqual({ truncated: true });
  expect(t.mirror.session(TMUX.id)).toEqual({ error: "session-ending" });
  expect(t.logs.some((l) => l.startsWith(`mirror ${TMUX.id}: the read after the stop failed`))).toBe(true);
});

test("finalTail leaves an agent other than Claude to its live read", async () => {
  const t = setup({ sid: null, agent: "codex" }, () => true);
  t.write(SID, fixtureLines());
  const db = (t.mirror as unknown as { d: { db: ReturnType<typeof openDb> } }).d.db;
  db.query(`UPDATE sessions SET agent='codex' WHERE id=?`).run(TMUX.id);
  expect(await t.mirror.finalTail(TMUX.id)).toBeNull();
});

test("a rewritten transcript is read again from the start with a notice", async () => {
  const t = setup({ sid: SID });
  t.write(SID, fixtureLines());
  await t.mirror.refresh(TMUX.id);
  writeFileSync(join(t.projects, `${SID}.jsonl`), `${JSON.stringify({ type: "user", uuid: "r1", message: { content: "Rewritten prompt here" } })}\n`);
  await t.mirror.refresh(TMUX.id);
  expect(items(t.mirror).slice(-2)).toEqual(["notice: The transcript was rewritten; it is read again from the start", "user: Rewritten prompt here"]);
  // The new head is the reference from now on: the next read is not another rewrite.
  const seq = t.mirror.store(TMUX.id).lastSeq();
  await t.mirror.refresh(TMUX.id);
  expect(t.mirror.store(TMUX.id).lastSeq()).toBe(seq);
});

test("re-reading a replaced transcript does not duplicate its notices", async () => {
  const t = setup({ sid: SID });
  t.write(SID, fixtureLines());
  await t.mirror.refresh(TMUX.id);
  // The replacement starts differently, so the head hash detects it on every filesystem: a Linux filesystem reuses
  // the freed inode number, so the same bytes at the same inode would be (rightly) no rewrite at all.
  rmSync(join(t.projects, `${SID}.jsonl`));
  t.write(SID, [JSON.stringify({ type: "file-history-snapshot", messageId: "m-replaced", snapshot: {} }), ...fixtureLines()]);
  await t.mirror.refresh(TMUX.id);
  const shown = items(t.mirror);
  expect(shown.filter((i) => i === "notice: Ran /model")).toHaveLength(1);
  expect(shown.filter((i) => i === "notice: Conversation compacted")).toHaveLength(1);
  expect(shown.filter((i) => i.startsWith("notice: The transcript was rewritten"))).toHaveLength(1);
  expect(shown.filter((i) => i === "user: List the files in the repository")).toHaveLength(1);
});

test("a transcript the agent replaced with a symlink is not followed", async () => {
  const t = setup({ sid: SID });
  const secret = join(t.root, "secret.txt");
  writeFileSync(secret, `${JSON.stringify({ type: "user", uuid: "s1", message: { content: "host secret" } })}\n`);
  symlinkSync(secret, join(t.projects, `${SID}.jsonl`));
  await t.mirror.refresh(TMUX.id);
  expect(items(t.mirror)).toEqual([]);
  expect(t.logs.join("\n")).not.toContain("host secret");
});

test("the info names an exited agent, another agent and a waiting agent", async () => {
  const pane: Pane = { sid: SID, agent: "none" };
  const t = setup(pane);
  await t.mirror.refresh(TMUX.id);
  expect(t.mirror.info(TMUX.id)).toMatchObject({ state: "agent-exited", sendBlock: { code: "agent-not-running" } });
  pane.agent = "grok";
  await t.mirror.refresh(TMUX.id);
  expect(t.mirror.info(TMUX.id)).toMatchObject({ state: "unsupported", agent: "Grok Build", sendBlock: { code: "unsupported-agent", message: "Chat view isn't supported for Grok Build yet." } });
  pane.agent = "claude";
  pane.status = "waiting";
  await t.mirror.refresh(TMUX.id);
  expect(t.mirror.info(TMUX.id)).toMatchObject({ state: "live", activity: "waiting", terminalPrompt: { text: expect.any(String) }, sendBlock: { code: "agent-waiting-in-terminal" } });
});

const refusal = async (p: Promise<unknown>) => { try { await p; } catch (e) { return e instanceof MirrorSendRefused ? e.code : `other: ${(e as Error).message}`; } return "sent"; };
const typed = (t: ReturnType<typeof setup>) => t.calls.filter((c) => c.cmd[3] === MIRROR_SEND);

test("send refuses commands, control characters, an exited, waiting or unknown agent without typing", async () => {
  for (const [pane, text, want] of [
    [{ sid: SID }, "/exit\nand more", "bad-request"],
    [{ sid: SID }, " /exit", "bad-request"],
    [{ sid: SID }, "/tmp/x.log fails", "bad-request"],
    [{ sid: SID }, "  !rm -rf x", "bad-request"],
    [{ sid: SID }, "# remember", "bad-request"],
    [{ sid: SID }, "fine first line\n/exit", "bad-request"],
    [{ sid: SID }, "notes\n   # heading", "bad-request"],
    [{ sid: SID }, "notes\n  !ls", "bad-request"],
    [{ sid: SID, agent: "none" }, "hi", "agent-not-running"],
    [{ sid: SID, noPane: true }, "hi", "agent-not-running"],
    [{ sid: SID, status: "waiting" }, "hi", "agent-waiting-in-terminal"],
    [{ sid: SID, inMode: true }, "hi", "terminal-scrolled"],
    [{ sid: null }, "hi", "conversation-unknown"],
    [{ sid: SID }, "hi\x1b[201~\r!rm -rf x\r", "bad-request"],
    [{ sid: SID, agent: "grok" }, "hi", "unsupported-agent"],
    [{ sid: null, agent: "codex" }, "hi", "codex-send-unsupported"],
  ] as [Pane, string, string][]) {
    const t = setup(pane);
    expect(await refusal(t.mirror.send(TMUX.id, text))).toBe(want);
    expect(typed(t)).toEqual([]);
  }
});

test("send types the text through the send script's stdin and maps its refusals", async () => {
  const pane: Pane = { sid: SID };
  const t = setup(pane);
  expect(await refusal(t.mirror.send(TMUX.id, "line one\r\nline 'two' / not a command"))).toBe("sent");
  expect(typed(t)).toHaveLength(1);
  expect(typed(t)[0]!.stdin).toBe("line one\nline 'two' / not a command");
  expect(typed(t)[0]!.cmd.slice(0, 3)).toEqual(["python3", "-I", "-c"]);
  expect(typed(t)[0]!.cmd.slice(4)).toEqual(["main", "20", AGENT_RUNTIMES.join(","), "777", "claude", ""]);
  expect(await refusal(t.mirror.send(TMUX.id, "\n  \nafter blank lines"))).toBe("sent");
  expect(typed(t)[1]!.stdin).toBe("after blank lines");
  pane.sendResult = '{"error": "pane-changed"}';
  expect(await refusal(t.mirror.send(TMUX.id, "again"))).toBe("pane-changed");
  pane.sendResult = '{"error": "terminal-has-draft"}';
  expect(await refusal(t.mirror.send(TMUX.id, "again"))).toBe("terminal-has-draft");
  pane.sendResult = '{"error": "not-submitted"}';
  pane.sendErr = "no Enter after the paste: the screen reads unknown\n";
  expect(await refusal(t.mirror.send(TMUX.id, "again"))).toBe("not-submitted");
  expect(t.logs.at(-1)).toBe(`mirror ${TMUX.id}: send stopped (not-submitted): no Enter after the paste: the screen reads unknown`);
  pane.sendResult = "garbage";
  expect(await refusal(t.mirror.send(TMUX.id, "again"))).toBe("pane-changed");
});

test("a `/` command alone goes to Claude, is not waited for, and the info offers Claude's commands with the listed skills", async () => {
  const t = setup({ sid: SID });
  t.write(SID, [
    JSON.stringify({ type: "user", uuid: "u1", origin: { kind: "human" }, message: { content: "start" } }),
    JSON.stringify({ type: "attachment", uuid: "s1", attachment: { type: "skill_listing", isInitial: true, names: ["plane-task", "bad name", "superpowers:brainstorming"],
      content: "- plane-task: Bracket a coding session around a Plane task.\n- other: not listed by name\n- superpowers:brainstorming: Use it first: before building." } }),
    JSON.stringify({ type: "attachment", uuid: "s2", attachment: { type: "skill_listing", isInitial: false, names: ["ship"], content: "- ship: Ship it." } }),
  ]);
  await t.mirror.refresh(TMUX.id);
  const commands = t.mirror.info(TMUX.id).commands!;
  expect(commands.slice(0, CLAUDE_BUILTIN_COMMANDS.length)).toEqual(CLAUDE_MENU_COMMANDS);
  expect(commands.slice(CLAUDE_BUILTIN_COMMANDS.length)).toEqual([
    { name: "plane-task", description: "Bracket a coding session around a Plane task." },
    { name: "superpowers:brainstorming", description: "Use it first: before building." }, { name: "ship", description: "Ship it." },
  ]);
  // Enter would run the suggestion Claude highlights for a partial or unknown name: only the menu's names go.
  for (const other of ["/cont", "/exit", "/notaskill"]) expect(await refusal(t.mirror.send(TMUX.id, other))).toBe("bad-request");
  expect(typed(t)).toHaveLength(0);
  expect(await refusal(t.mirror.send(TMUX.id, "/compact keep the plan"))).toBe("sent");
  expect(await refusal(t.mirror.send(TMUX.id, "/superpowers:brainstorming"))).toBe("sent");
  expect(typed(t).map((c) => c.stdin)).toEqual(["/compact keep the plan", "/superpowers:brainstorming"]);
  expect(t.mirror.info(TMUX.id).queued).toEqual([]);
  t.advance(SEEN_TIMEOUT_MS);
  await t.mirror.refresh(TMUX.id);
  expect(t.mirror.store(TMUX.id).snapshot().items.filter((i) => i.tone === "warn")).toHaveLength(0);
});

const goalStatus = (uuid: string, a: Record<string, unknown>, timestamp = "2026-12-20T01:52:32.000Z") =>
  JSON.stringify({ type: "attachment", uuid, timestamp, attachment: { type: "goal_status", ...a } });

test("a command takes its arguments over several lines, and says when only the terminal shows its answer; the info tells Claude's goal", async () => {
  const pane: Pane = { sid: SID };
  const t = setup(pane);
  t.write(SID, [JSON.stringify({ type: "user", uuid: "u1", origin: { kind: "human" }, message: { content: "start" } }),
    goalStatus("g1", { met: false, sentinel: true, condition: "green CI" })]);
  await t.mirror.refresh(TMUX.id);
  expect(t.mirror.info(TMUX.id).goal).toEqual({ condition: "green CI", since: Date.parse("2026-12-20T01:52:32.000Z") });
  // /clear: the new conversation has no transcript before its first prompt, and no goal.
  pane.sid = SID2;
  await t.mirror.refresh(TMUX.id);
  expect([t.mirror.info(TMUX.id).conversationId, t.mirror.info(TMUX.id).goal]).toEqual([SID2, null]);
  pane.sid = SID;
  await t.mirror.refresh(TMUX.id);
  expect(t.mirror.info(TMUX.id).goal).toEqual({ condition: "green CI", since: Date.parse("2026-12-20T01:52:32.000Z") });
  t.write(SID, [goalStatus("g2", { met: true, condition: "green CI", reason: "CI is green.", iterations: 3, durationMs: 9000, tokens: 1200 })]);
  await t.mirror.refresh(TMUX.id);
  expect(t.mirror.info(TMUX.id).goal).toBeNull();
  // The name, one space, the arguments: the send script pastes the two apart.
  expect(await t.mirror.send(TMUX.id, "/goal\n  ship it\nand verify")).toEqual({ terminal: false });
  expect(typed(t).at(-1)!.stdin).toBe("/goal ship it\nand verify");
  // Bare, /goal opens a panel in the terminal; /status always does.
  expect(await t.mirror.send(TMUX.id, "/goal ")).toEqual({ terminal: true });
  expect(typed(t).at(-1)!.stdin).toBe("/goal");
  expect(await t.mirror.send(TMUX.id, "/status")).toEqual({ terminal: true });
  expect(await t.mirror.send(TMUX.id, "hello")).toEqual({ terminal: false });
  // A later line of the arguments that would run on its own without bracketed paste: refused like a message's.
  const before = typed(t).length;
  for (const bad of ["/goal ship it\n!rm -rf x", "/goal ship it\n  /clear", "/goal\n# note"]) expect(await refusal(t.mirror.send(TMUX.id, bad))).toBe("bad-request");
  expect(typed(t)).toHaveLength(before);
  const a = app(t);
  const post = (text: string) => a.request(`/api/sessions/${TMUX.id}/mirror/messages`, { method: "POST", body: JSON.stringify({ text }), headers: { "content-type": "application/json" } });
  const panel = await post("/usage");
  expect([panel.status, await panel.json()]).toEqual([202, { sent: true, terminal: true }]);
  const plain = await post("/plan");
  expect([plain.status, await plain.json()]).toEqual([202, { sent: true }]);
});

test("a message sent while the agent works is not overdue until it is free again; then it gets the usual time", async () => {
  const pane: Pane = { sid: SID, status: "busy" };
  const t = setup(pane);
  t.write(SID, [JSON.stringify({ type: "user", uuid: "u1", origin: { kind: "human" }, message: { content: "start" } })]);
  await t.mirror.refresh(TMUX.id);
  await t.mirror.send(TMUX.id, "after this turn");
  const warns = () => t.mirror.store(TMUX.id).snapshot().items.filter((i) => i.tone === "warn");
  t.advance(SEEN_TIMEOUT_MS * 3);
  await t.mirror.refresh(TMUX.id);
  expect([warns().length, t.mirror.info(TMUX.id).queued]).toEqual([0, ["after this turn"]]);
  pane.status = "idle";
  await t.mirror.refresh(TMUX.id);
  expect(warns()).toHaveLength(0);
  t.advance(SEEN_TIMEOUT_MS);
  await t.mirror.refresh(TMUX.id);
  expect(warns()).toHaveLength(1);
});

test("a sent message that never shows up gets a warn notice; one that shows up does not", async () => {
  const t = setup({ sid: SID });
  t.write(SID, ["{}"]);
  await t.mirror.send(TMUX.id, "Seen message");
  await t.mirror.send(TMUX.id, "Lost message");
  t.write(SID, [JSON.stringify({ type: "user", uuid: "q1", origin: { kind: "human" }, message: { content: "Seen message" } })]);
  t.advance(SEEN_TIMEOUT_MS);
  await t.mirror.refresh(TMUX.id);
  const warns = t.mirror.store(TMUX.id).snapshot().items.filter((i) => i.tone === "warn");
  expect(warns).toHaveLength(1);
});

test("answerPlan: the option picked, text for Type something, ticks for a multi-select one, the review after the last of several", () => {
  const single = { prompt: "Pick a fruit?", options: [{ label: "Apple" }, { label: "Pear" }], multiSelect: false };
  const multi = { prompt: "Pick snacks?", options: [{ label: "Chips" }, { label: "Nuts, salted" }, { label: "Candy" }], multiSelect: true };
  expect(answerPlan(single, "Pear", { index: 0, count: 1 })).toEqual({ question: "Pick a fruit?", labels: ["Apple", "Pear"], multi: false, picks: [2], text: null, review: false });
  expect(answerPlan(single, "Mango", { index: 0, count: 2 })).toMatchObject({ picks: [], text: "Mango", review: false });
  expect(answerPlan(single, "Apple", { index: 1, count: 2 })).toMatchObject({ picks: [1], text: null, review: true });
  // A label holding ", " is still one label; a pick sent twice is ticked once.
  expect(answerPlan(multi, "Candy, Nuts, salted, Candy", { index: 0, count: 1 })).toMatchObject({ multi: true, picks: [3, 2], text: null, review: true });
  expect(answerPlan(multi, "Chips", { index: 0, count: 2 })).toMatchObject({ picks: [1], review: false });
  expect(answerPlan(multi, "Pretzels", { index: 0, count: 1 })).toBe("answer-unsupported");
  expect(answerPlan(single, "two\nlines", { index: 0, count: 1 })).toBe("bad-request");
  expect(answerPlan({ prompt: "Free?", options: [], multiSelect: false }, "x", { index: 0, count: 1 })).toBe("answer-unsupported");
});

const askedOnScreen = (t: ReturnType<typeof setup>) => {
  t.write(SID, [
    JSON.stringify({ type: "user", uuid: "u1", origin: { kind: "human" }, message: { content: "ask me" } }),
    askLine("a1", "toolu_q", QUESTIONS),
  ]);
};
const answers = (t: ReturnType<typeof setup>) => t.calls.filter((c) => c.cmd[3] === MIRROR_ANSWER);

test("answer types each question's keys in order through the answer script, and refuses what it cannot answer", async () => {
  const pane: Pane = { sid: SID, status: "waiting" };
  const t = setup(pane);
  askedOnScreen(t);
  await t.mirror.refresh(TMUX.id);
  expect(t.mirror.info(TMUX.id).sendBlock).toEqual({ code: "agent-waiting-in-terminal", message: expect.stringContaining("question above") });
  expect(await refusal(t.mirror.answer(TMUX.id, "toolu_x:0", "Chips"))).toBe("request-not-open");
  expect(await refusal(t.mirror.answer(TMUX.id, "toolu_q:0", "Mango"))).toBe("sent");
  expect(answers(t)).toHaveLength(1);
  expect(answers(t)[0]!.cmd.slice(0, 3)).toEqual(["python3", "-I", "-c"]);
  expect(answers(t)[0]!.cmd.slice(4)).toEqual(["main", "20", AGENT_RUNTIMES.join(","), "777", "claude", ""]);
  expect(JSON.parse(answers(t)[0]!.stdin!)).toEqual({ question: "Pick a fruit?", labels: ["Apple", "Pear"], multi: false, picks: [], text: "Mango", review: false });
  // Typed, but the terminal has not finished the call yet: the question stays open and is not typed twice.
  expect(await refusal(t.mirror.answer(TMUX.id, "toolu_q:0", "Pear"))).toBe("request-not-open");
  expect(await refusal(t.mirror.answer(TMUX.id, "toolu_q:1", "Pretzels"))).toBe("answer-unsupported");
  pane.answerResult = '{"error": "question-not-shown"}';
  expect(await refusal(t.mirror.answer(TMUX.id, "toolu_q:1", "Chips"))).toBe("question-not-shown");
  pane.answerResult = "garbage";
  expect(await refusal(t.mirror.answer(TMUX.id, "toolu_q:1", "Chips"))).toBe("pane-changed");
  pane.answerResult = undefined;
  expect(await refusal(t.mirror.answer(TMUX.id, "toolu_q:1", "Chips, Nuts"))).toBe("sent");
  expect(JSON.parse(answers(t).at(-1)!.stdin!)).toMatchObject({ picks: [1, 2], text: null, review: true });
  t.write(SID, [askResult("u2", "toolu_q", 'The user answered: "Pick a fruit?"="Mango", "Pick snacks?"="Chips, Nuts".')]);
  await t.mirror.refresh(TMUX.id);
  expect(t.mirror.store(TMUX.id).snapshot().pending).toEqual([]);
});

test("the terminal keeps a call's order: a later question goes once the screen shows it, one repeating an earlier one's text waits", async () => {
  // The first question was answered in the terminal (or before devd restarted): the chat answers the second; the
  // script refuses it if the screen still asks the first.
  const t = setup({ sid: SID, status: "waiting" });
  askedOnScreen(t);
  await t.mirror.refresh(TMUX.id);
  expect(await refusal(t.mirror.answer(TMUX.id, "toolu_q:1", "Chips"))).toBe("sent");
  expect(JSON.parse(answers(t)[0]!.stdin!)).toMatchObject({ question: "Pick snacks?", picks: [1], review: true });
  // Two questions with the same text: the screen cannot tell them apart, so they go in order.
  const twice = setup({ sid: SID, status: "waiting" });
  twice.write(SID, [
    JSON.stringify({ type: "user", uuid: "u1", origin: { kind: "human" }, message: { content: "ask me" } }),
    askLine("a1", "toolu_t", [QUESTIONS[0], QUESTIONS[0]]),
  ]);
  await twice.mirror.refresh(TMUX.id);
  expect(await refusal(twice.mirror.answer(TMUX.id, "toolu_t:1", "Pear"))).toBe("answer-out-of-order");
  expect(await refusal(twice.mirror.answer(TMUX.id, "toolu_t:0", "Pear"))).toBe("sent");
  expect(await refusal(twice.mirror.answer(TMUX.id, "toolu_t:1", "Apple"))).toBe("sent");
  expect(answers(twice).map((c) => JSON.parse(c.stdin!).review)).toEqual([false, true]);
});

test("a rewritten transcript leaves a question the terminal still asks open, and its result answers it", async () => {
  const t = setup({ sid: SID, status: "waiting" });
  askedOnScreen(t);
  await t.mirror.refresh(TMUX.id);
  rmSync(join(t.projects, `${SID}.jsonl`));
  t.write(SID, [
    JSON.stringify({ type: "file-history-snapshot", messageId: "m-replaced", snapshot: {} }),
    JSON.stringify({ type: "user", uuid: "u1", origin: { kind: "human" }, message: { content: "ask me" } }),
    askLine("a1", "toolu_q", QUESTIONS),
  ]);
  await t.mirror.refresh(TMUX.id);
  expect(t.mirror.store(TMUX.id).snapshot().pending.map((p) => p.requestId)).toEqual(["toolu_q:0", "toolu_q:1"]);
  t.write(SID, [askResult("u2", "toolu_q", 'The user answered: "Pick a fruit?"="Pear", "Pick snacks?"="Nuts".')]);
  await t.mirror.refresh(TMUX.id);
  const snap = t.mirror.store(TMUX.id).snapshot();
  expect(snap.pending).toEqual([]);
  expect(snap.items.filter((i) => i.kind === "request").map((i) => i.status)).toEqual(["answered", "answered"]);
});

test("a question still open when Claude is idle, or in a conversation the pane left, expires", async () => {
  const pane: Pane = { sid: SID, status: "waiting" };
  const t = setup(pane);
  askedOnScreen(t);
  await t.mirror.refresh(TMUX.id);
  expect(t.mirror.store(TMUX.id).snapshot().pending).toHaveLength(2);
  pane.status = "idle";
  await t.mirror.refresh(TMUX.id);
  const snap = t.mirror.store(TMUX.id).snapshot();
  expect(snap.pending).toEqual([]);
  expect(snap.items.filter((i) => i.kind === "request").map((i) => i.status)).toEqual(["expired", "expired"]);

  const u = setup({ sid: SID, status: "waiting" });
  askedOnScreen(u);
  await u.mirror.refresh(TMUX.id);
  u.pane.sid = SID2;
  u.write(SID2, [JSON.stringify({ type: "user", uuid: "n1", origin: { kind: "human" }, message: { content: "Fresh start" } })]);
  await u.mirror.refresh(TMUX.id);
  expect(u.mirror.store(TMUX.id).snapshot().pending).toEqual([]);
});

test("answer refuses without typing when the agent stopped asking, exited or is another one", async () => {
  for (const [pane, want] of [
    // Idle: the question expired.
    [{ sid: SID, status: "idle" }, "request-not-open"],
    [{ sid: SID, status: "busy" }, "question-not-shown"],
    [{ sid: SID, agent: "none" }, "agent-not-running"],
    [{ sid: SID, agent: "grok" }, "answer-unsupported"],
  ] as [Pane, string][]) {
    const t = setup({ sid: SID, status: "waiting" });
    askedOnScreen(t);
    await t.mirror.refresh(TMUX.id);
    Object.assign(t.pane, pane);
    expect(await refusal(t.mirror.answer(TMUX.id, "toolu_q:0", "Apple"))).toBe(want);
    expect(answers(t)).toEqual([]);
  }
});

test("routes: an answer to the mirror's question is 202, a bad body 400, a refusal 409 with its message", async () => {
  const t = setup({ sid: SID, status: "waiting" });
  askedOnScreen(t);
  await t.mirror.refresh(TMUX.id);
  const a = app(t);
  const post = (id: string, body: unknown) => a.request(`/api/sessions/${TMUX.id}/mirror/requests/${id}`, { method: "POST", body: JSON.stringify(body), headers: { "content-type": "application/json" } });
  expect((await post("toolu_q:0", { answer: "" })).status).toBe(400);
  expect((await post("toolu_q:0", { text: "Apple" })).status).toBe(400);
  const gone = await post("toolu_x:0", { answer: "Chips" });
  expect(gone.status).toBe(409);
  expect(await gone.json()).toEqual({ error: "request-not-open", message: ANSWER_MESSAGES["request-not-open"] });
  expect((await post("toolu_q:0", { answer: "Apple" })).status).toBe(202);
});

test("a pasted message shows without Claude's pasted_content tags, and confirms the message devd sent", () => {
  const sent = "look at this\n\nAttached image: /inbox/s/a.png";
  const { snapshot, seen } = render([JSON.stringify({ type: "user", uuid: "u1", origin: { kind: "human" },
    message: { content: `\n\n<pasted_content id="027a">\n${sent}\n</pasted_content id="027a">\n` } })]);
  expect(snapshot.items.map(brief)).toEqual([`user: ${sent}`]);
  expect(seen).toEqual([sent]);
});

test("Claude's queue follows its queue operations; a message taken into the running turn is a user message of its own run", () => {
  const q = (operation: string, content?: string) => JSON.stringify({ type: "queue-operation", operation, timestamp: "2026-12-19T14:16:23.270Z",
    sessionId: SID, ...(content === undefined ? {} : { content }) });
  const absorbed = (uuid: string, prompt: string, extra: Record<string, unknown> = {}) => JSON.stringify({ type: "attachment", uuid, isSidechain: false,
    timestamp: "2026-12-19T14:16:23.133Z", attachment: { type: "queued_command", prompt, commandMode: "prompt", origin: { kind: "human" }, ...extra } });
  const lines = [
    JSON.stringify({ type: "user", uuid: "u1", timestamp: "2026-12-19T14:16:00.000Z", message: { content: "start" } }),
    JSON.stringify({ type: "assistant", uuid: "a1", message: { content: [{ type: "tool_use", id: "t1", name: "Bash", input: {} }] } }),
    q("enqueue", "first while busy"),
    q("enqueue", "<task-notification>\n<task-id>x</task-id>"),
    q("enqueue", "second while busy"),
  ];
  const before = render(lines);
  // Claude's own notification is not the user's message.
  expect(queuedTexts(before.st)).toEqual(["first while busy", "second while busy"]);
  expect(before.seen).toContain("first while busy");

  const after = render([...lines,
    q("remove", "first while busy"),
    absorbed("m1", "first while busy"),
    absorbed("m2", "<task-notification>x", { commandMode: "task-notification" }),
    JSON.stringify({ type: "assistant", uuid: "a2", message: { content: [{ type: "text", text: "Got it." }] } }),
    q("dequeue"),
    q("dequeue"),
  ]);
  expect(queuedTexts(after.st)).toEqual([]);
  expect(after.snapshot.items.map(brief)).toEqual(["user: start", "tool Bash done: ", "user: first while busy", "assistant: Got it."]);
  // The message started a run of its own, which the answer belongs to.
  expect(after.snapshot.runs.map((r) => r.origin)).toEqual(["user", "user"]);
  expect(after.snapshot.items.at(-1)!.runId).toBe("mirror:m1");
});

test("the info's queued lists a sent message until the transcript shows it, then Claude's queue until the turn takes it", async () => {
  const pane: Pane = { sid: SID, status: "busy" };
  const t = setup(pane);
  t.write(SID, [JSON.stringify({ type: "user", uuid: "u1", origin: { kind: "human" }, message: { content: "start" } })]);
  await t.mirror.refresh(TMUX.id);
  expect(t.mirror.info(TMUX.id).queued).toEqual([]);
  await t.mirror.send(TMUX.id, "while busy");
  expect(t.mirror.info(TMUX.id).queued).toEqual(["while busy"]);
  t.write(SID, [JSON.stringify({ type: "queue-operation", operation: "enqueue", content: "while busy" })]);
  await t.mirror.refresh(TMUX.id);
  expect(t.mirror.info(TMUX.id).queued).toEqual(["while busy"]);
  t.write(SID, [JSON.stringify({ type: "queue-operation", operation: "dequeue" }),
    JSON.stringify({ type: "user", uuid: "u2", origin: { kind: "human" }, message: { content: "while busy" } })]);
  await t.mirror.refresh(TMUX.id);
  expect(t.mirror.info(TMUX.id).queued).toEqual([]);
  expect(t.mirror.store(TMUX.id).snapshot().items.filter((i) => i.tone === "warn")).toHaveLength(0);
  // An entry whose dequeue the transcript never recorded: shown while Claude works, gone once it is idle.
  t.write(SID, [JSON.stringify({ type: "queue-operation", operation: "enqueue", content: "stuck" })]);
  await t.mirror.refresh(TMUX.id);
  expect(t.mirror.info(TMUX.id).queued).toEqual(["stuck"]);
  pane.status = "idle";
  await t.mirror.refresh(TMUX.id);
  expect(t.mirror.info(TMUX.id).queued).toEqual([]);
});

test("Claude takes the user's message off its queue ahead of an older notification; a recorded message leaves the queue; other agents' messages are not the user's", () => {
  const q = (operation: string, content?: string) => JSON.stringify({ type: "queue-operation", operation, ...(content === undefined ? {} : { content }) });
  const { st } = render([
    q("enqueue", "<task-notification>\n<task-id>x</task-id>"),
    q("enqueue", "refresh the screenshots"),
    q("enqueue", '<agent-message from="a">hi</agent-message>'),
    q("enqueue", "<cross-session-message from=\"b\">yo</cross-session-message>"),
    q("enqueue", "later"),
    q("dequeue"),
    q("enqueue", "recorded without a dequeue"),
    JSON.stringify({ type: "user", uuid: "u1", origin: { kind: "human" }, message: { content: "recorded without a dequeue" } }),
  ]);
  expect(queuedTexts(st)).toEqual(["later"]);
});

test("a message taken into the running turn with a pasted image shows its text and the image", () => {
  const { snapshot, seen } = render([JSON.stringify({ type: "attachment", uuid: "m1",
    attachment: { type: "queued_command", commandMode: "prompt", origin: { kind: "human" },
      prompt: [{ type: "text", text: "[Image #1] what is this" }, { type: "image", source: { type: "base64", data: "x" } }] } })]);
  expect(snapshot.items.map(brief)).toEqual(["user: [Image #1] what is this\n[image]"]);
  expect(seen).toEqual(["[Image #1] what is this"]);
});

function app(t: ReturnType<typeof setup>) {
  const a = new Hono();
  registerMirrorRoutes(a, t.mirror, { root: t.root });
  return a;
}

test("routes: an image uploaded for the session is served by its name; any other name is 404", async () => {
  const t = setup({ sid: SID });
  const name = stageThreadImage(t.root, TMUX.id, png(4, 4)).split("/").pop()!;
  const got = await app(t).request(`/api/sessions/${TMUX.id}/mirror/attachments/${name}`);
  expect([got.status, got.headers.get("content-type")]).toEqual([200, "image/png"]);
  expect(new Uint8Array(await got.arrayBuffer())).toEqual(png(4, 4));
  for (const other of ["nope.png", "..%2F..%2Fdevd.sqlite", (name[0] === "a" ? "b" : "a") + name.slice(1)]) {
    expect((await app(t).request(`/api/sessions/${TMUX.id}/mirror/attachments/${other}`)).status).toBe(404);
  }
  expect((await app(t).request(`/api/sessions/${CHAT.id}/mirror/attachments/${name}`)).status).toBe(409);
});

test("routes: an image the agent names is read in its container from the session's folders, by its bytes", async () => {
  const t = setup({ sid: SID });
  mkdirSync(join(t.workspace, "shots"));
  writeFileSync(join(t.workspace, "shots", "a.png"), png(4, 4));
  writeFileSync(join(t.workspace, "notes.png"), "not an image");
  // Outside the workspace, /inbox and /tmp on Linux and macOS alike (a tmp directory would be under /tmp on Linux).
  symlinkSync("/etc/hosts", join(t.workspace, "link.png"));
  const get = (path: string) => app(t).request(`/api/sessions/${TMUX.id}/mirror/files?${new URLSearchParams({ path })}`);
  const got = await get("/workspace/shots/a.png");
  expect([got.status, got.headers.get("content-type"), got.headers.get("cache-control")]).toEqual([200, "image/png", "private, max-age=30"]);
  expect(new Uint8Array(await got.arrayBuffer())).toEqual(png(4, 4));
  expect((await get("/workspace/notes.png")).status).toBe(415);
  expect((await get("/workspace/missing.png")).status).toBe(404);
  // A symlink the agent planted is followed to where it points, which is outside the session's folders.
  expect((await get("/workspace/link.png")).status).toBe(403);
  expect((await get("/etc/hosts")).status).toBe(403);
  expect((await get("relative.png")).status).toBe(400);
  mkdirSync(join(t.workspace, "dir.png"));
  expect((await get("/workspace/dir.png")).status).toBe(404);
  writeFileSync(join(t.workspace, "huge.png"), new Uint8Array(MAX_AGENT_IMAGE_BYTES + 1));
  expect((await get("/workspace/huge.png")).status).toBe(413);
  expect((await app(t).request(`/api/sessions/${CHAT.id}/mirror/files?path=/workspace/shots/a.png`)).status).toBe(409);
});

test("routes: 404 unknown, 409 for a chat session, the snapshot with its info, 400 for a command, 409 with the lock reason", async () => {
  const t = setup({ sid: SID, agent: "none" });
  t.write(SID, fixtureLines());
  const a = app(t);
  expect((await a.request("/api/sessions/nope/mirror")).status).toBe(404);
  const chat = await a.request(`/api/sessions/${CHAT.id}/mirror`);
  expect([chat.status, await chat.json()]).toEqual([409, { error: "not-a-tmux-session" }]);
  const got = await a.request(`/api/sessions/${TMUX.id}/mirror`);
  expect(got.status).toBe(200);
  const body = await got.json() as MirrorResponse;
  expect(body.mirror.state).toBe("agent-exited");
  const post = (text: unknown) => a.request(`/api/sessions/${TMUX.id}/mirror/messages`, { method: "POST", body: JSON.stringify({ text }), headers: { "content-type": "application/json" } });
  const cmd = await post("!ls");
  expect(cmd.status).toBe(400);
  expect(((await cmd.json()) as { error: string }).error).toContain("in the terminal");
  // A command alone gets past the text check: the pane refuses it here.
  expect((await post("/clear")).status).toBe(409);
  const locked = await post("hi");
  expect([locked.status, ((await locked.json()) as { error: string }).error]).toEqual([409, "agent-not-running"]);
  expect((await post(5)).status).toBe(400);
});

test("routes: a session that starts ending between the check and opening the store answers 409, not 500", async () => {
  // The first isEnding (the route's check) says no, every later one yes: the store refuses to open.
  let calls = 0;
  const t = setup({ sid: SID }, () => calls++ > 0);
  const res = await app(t).request(`/api/sessions/${TMUX.id}/mirror/stream`);
  expect([res.status, await res.json()]).toEqual([409, { error: "session-ending" }]);
  expect(existsSync(join(t.root, "_mirrors", `${TMUX.id}.sqlite`))).toBe(false);
});

test("routes: the stream replays the snapshot, then sends live events and the info; watching stops with the stream", async () => {
  const t = setup({ sid: SID });
  t.write(SID, fixtureLines().slice(0, 7));
  await t.mirror.refresh(TMUX.id);
  const ctrl = new AbortController();
  const res = await app(t).request(`/api/sessions/${TMUX.id}/mirror/stream?afterSeq=0`, { signal: ctrl.signal });
  const reader = res.body!.getReader();
  const dec = new TextDecoder();
  let text = "";
  const until = async (needle: string) => {
    while (!text.includes(needle)) text += dec.decode((await reader.read()).value);
  };
  await until("event: mirror");
  expect(text).toContain("event: thread-snapshot");
  t.write(SID, fixtureLines().slice(7));
  await t.mirror.refresh(TMUX.id);
  await until("There are two entries");
  expect(text).toContain("event: thread\n");
  // Releasing the session (stop/end) closes the stream, so the client reconnects.
  t.mirror.release(TMUX.id);
  for (;;) { if ((await reader.read()).done) break; }
  ctrl.abort();
});

test("routes: once the mirror has read the pane, GET answers the stored tail at once; the stream brings what the read found", async () => {
  const pane: Pane = { sid: SID };
  const t = setup(pane);
  t.write(SID, fixtureLines().slice(0, 7));
  await t.mirror.refresh(TMUX.id);
  const stored = t.mirror.store(TMUX.id).snapshot();
  t.write(SID, fixtureLines().slice(7));
  let open!: () => void;
  pane.gate = new Promise((r) => { open = r; });
  const a = app(t);
  const late = Symbol("late");
  const got = await Promise.race([a.request(`/api/sessions/${TMUX.id}/mirror?limit=2`), Bun.sleep(1_000).then(() => late)]);
  if (got === late) throw new Error("GET waited for the pane read");
  const body = await (got as Response).json() as MirrorResponse;
  expect(body.snapshot.lastSeq).toBe(stored.lastSeq);
  expect(body.snapshot.items.map(brief)).toEqual(stored.items.slice(-2).map(brief));
  expect(body.snapshot.topic).toBe("List the files in the repository");
  expect(body.mirror.state).toBe("live");
  // The client streams from the seq it got; the read GET started (still held) delivers the rest.
  const ctrl = new AbortController();
  const res = await a.request(`/api/sessions/${TMUX.id}/mirror/stream?afterSeq=${body.snapshot.lastSeq}`, { signal: ctrl.signal });
  const reader = res.body!.getReader();
  const dec = new TextDecoder();
  let text = "";
  await (async () => { while (!text.includes("event: mirror")) text += dec.decode((await reader.read()).value); })();
  expect(text).not.toContain("There are two entries");
  open();
  while (!text.includes("There are two entries")) text += dec.decode((await reader.read()).value);
  ctrl.abort();
});

test("routes: a mirror that never read its pane (devd just started) still reads it before the first GET answers", async () => {
  const t = setup({ sid: SID });
  t.write(SID, fixtureLines());
  const body = await (await app(t).request(`/api/sessions/${TMUX.id}/mirror?limit=1`)).json() as MirrorResponse;
  // Not the default "no-pane" info a store read alone would give.
  expect(body.mirror).toMatchObject({ state: "live", conversationId: SID });
  expect(body.snapshot.items).toHaveLength(1);
  expect(body.snapshot.lastSeq).toBeGreaterThan(1);
});

test("applyBatch saves the cursor with the events", () => {
  const store = ThreadStore.open(tmp("mirror-batch-"), "dev-x", { dir: "_mirrors" });
  cleanups.push(() => store.close());
  expect(store.mirrorCursor()).toBeNull();
  store.applyBatch([{ seq: 1, ts: 1, event: { type: "bridge.notice", text: "n" } }], '{"offset":5}');
  expect(store.mirrorCursor()).toBe('{"offset":5}');
  expect(store.lastSeq()).toBe(1);
});

// The in-container scripts run against a fake /proc and a fake tmux: the harness redirects "/proc" paths and puts a
// tmux stub first on PATH that records its arguments and the pasted bytes.
const HARNESS = String.raw`
import builtins, os, sys
fake = os.environ["FAKE_PROC"]
real_open, real_listdir = builtins.open, os.listdir
fix = lambda p: fake + p[5:] if isinstance(p, str) and p.startswith("/proc") else p
builtins.open = lambda p, *a, **k: real_open(fix(p), *a, **k)
os.listdir = lambda p=".": real_listdir(fix(p))
real_readlink = os.readlink
os.readlink = lambda p: real_readlink(fix(p))
script = sys.argv[1]
sys.argv = ["-c"] + sys.argv[2:]
exec(compile(script, "<mirror>", "exec"), {"__name__": "__main__"})
`;

const RULE = "─".repeat(40);
const READY = `⏺ done\n${RULE}\n\x1b[39m❯\u00a0\x1b[2mTry "create a util"\x1b[0m\n${RULE}\n  Opus [high]\n`;

/** `onLoad`/`onPaste`: shell run by the fake tmux on load-buffer/paste-buffer (`$PROC` is the fake /proc). */
// capture-pane shows `screen`, after a paste `screenAfterPaste`, after Enter `screenAfterEnter` (default: the empty prompt).
function fakeContainer(opts: { status: string; agent?: string; procStart?: string; inMode?: boolean; screen?: string; screenAfterPaste?: string; screenAfterEnter?: string; onLoad?: string; onPaste?: string; title?: string; screensAfterKeys?: string[] }) {
  const dir = tmp("mirror-py-");
  const proc = join(dir, "proc");
  const home = join(dir, "home");
  mkdirSync(join(home, ".claude", "sessions"), { recursive: true });
  const stat = (pid: number, comm: string, ppid: number, start: string) => `${pid} (${comm}) S ${ppid} ${Array(17).fill("0").join(" ")} ${start} 0 0\n`;
  for (const [pid, comm, ppid] of [[10, "bash", 1], [20, opts.agent ?? "claude", 10], [30, "node", 20]] as [number, string, number][]) {
    mkdirSync(join(proc, String(pid)), { recursive: true });
    writeFileSync(join(proc, String(pid), "stat"), stat(pid, comm, ppid, "777"));
    writeFileSync(join(proc, String(pid), "environ"), `HOME=${home}\0PATH=/usr/bin\0`);
  }
  writeFileSync(join(home, ".claude", "sessions", "20.json"), JSON.stringify({ pid: 20, procStart: opts.procStart ?? "777", sessionId: SID, status: opts.status }));
  const bin = join(dir, "bin");
  mkdirSync(bin);
  const log = join(dir, "tmux.log");
  writeFileSync(join(dir, "screen"), opts.screen ?? READY);
  writeFileSync(join(dir, "screen-after"), opts.screenAfterPaste ?? `${RULE}\n❯ pasted\n${RULE}\n`);
  writeFileSync(join(dir, "screen-enter"), opts.screenAfterEnter ?? opts.screen ?? READY);
  // With screensAfterKeys, the n-th send-keys shows its n-th screen instead (the last one stays).
  (opts.screensAfterKeys ?? []).forEach((sc, i) => writeFileSync(join(dir, `screen-key-${i + 1}`), sc));
  const keyCount = join(dir, "keys");
  // display-message prints the pane's title from this file, so a test can change it mid-send (onLoad, onPaste).
  writeFileSync(join(dir, "title"), opts.title ?? "dev");
  // capture-pane shows `screen` until a paste, then `screen-after`.
  writeFileSync(join(bin, "tmux"), `#!/bin/sh\necho "$@" >> '${log}'\ncase "$1" in\n  display-message) printf '10\\t${opts.inMode ? 1 : 0}\\t%s\\n' "$(cat '${join(dir, "title")}')" ;;\n  load-buffer) cat > '${join(dir, "pasted")}'; l=$(( $(cat '${join(dir, "loads")}' 2>/dev/null || echo 0) + 1 )); echo $l > '${join(dir, "loads")}'; cp '${join(dir, "pasted")}' '${dir}/pasted-'$l; PROC='${proc}'; ${opts.onLoad ?? ":"} ;;\n  paste-buffer) cp '${join(dir, "screen-after")}' '${join(dir, "screen")}'; PROC='${proc}'; ${opts.onPaste ?? ":"} ;;\n  send-keys) n=$(( $(cat '${keyCount}' 2>/dev/null || echo 0) + 1 )); echo $n > '${keyCount}'; if [ -f '${dir}/screen-key-'$n ]; then cp '${dir}/screen-key-'$n '${join(dir, "screen")}'; elif [ ${opts.screensAfterKeys ? 1 : 0} = 0 ]; then cp '${join(dir, "screen-enter")}' '${join(dir, "screen")}'; fi ;;\n  capture-pane) cat '${join(dir, "screen")}' ;;\nesac\n`, { mode: 0o755 });
  const run = (script: string, args: string[], stdin = "") => {
    const r = Bun.spawnSync(["python3", "-I", "-c", HARNESS, script, ...args], {
      stdin: Buffer.from(stdin), env: { FAKE_PROC: proc, PATH: `${bin}:/usr/bin:/bin` },
    });
    return { code: r.exitCode, out: r.stdout.toString(), err: r.stderr.toString() };
  };
  /** Every buffer loaded, in order. */
  const pastes = () => Array.from({ length: Number(readFileSync(join(dir, "loads"), "utf8")) }, (_, i) => readFileSync(join(dir, `pasted-${i + 1}`), "utf8"));
  return { run, tmuxLog: () => (readFileSync(log, "utf8")), pasted: () => readFileSync(join(dir, "pasted"), "utf8"), pastes, dir };
}

test.skipIf(!Bun.which("python3"))("MIRROR_LOCATE reports the pane, the process table and the verified claude session", () => {
  const c = fakeContainer({ status: "busy" });
  const r = c.run(MIRROR_LOCATE, ["main"]);
  expect(r.code).toBe(0);
  expect(parseLocate(r.out)).toEqual({ kind: "claude", pid: 20, start: "777", inMode: false, sid: SID, status: "busy" });
  expect(c.tmuxLog()).toContain("display-message -p -t =main:");
  // A session file of another process with the same pid (another container) is not trusted.
  const other = fakeContainer({ status: "busy", procStart: "999" });
  expect(parseLocate(other.run(MIRROR_LOCATE, ["main"]).out)).toMatchObject({ kind: "claude", sid: null });
});

test.skipIf(!Bun.which("python3"))("MIRROR_SEND pastes stdin bracketed and presses Enter, or refuses after re-checking", () => {
  const c = fakeContainer({ status: "idle" });
  const r = c.run(MIRROR_SEND, ["main", "20", "claude,codex", "777", "claude", ""], "two\nlines $(nope) 'q'");
  expect([r.code, r.out.trim()]).toEqual([0, '{"ok": true}']);
  expect(c.pasted()).toBe("two\nlines $(nope) 'q'");
  // After Enter only the screen is read again (the prompt emptied): nothing more is typed.
  const log = c.tmuxLog();
  expect(log).toMatch(/paste-buffer -p -d -b devd-mirror-[0-9a-f]+ -t =main:/);
  expect(log.trim().split("\n").filter((l) => !l.startsWith("capture-pane")).at(-1)).toBe("send-keys -t =main: Enter");
  expect(c.run(MIRROR_SEND, ["main", "21", "claude", "777", "claude", ""], "x").out.trim()).toBe('{"error": "pane-changed"}');
  // The same pid, but another process (it started at another time): refused too.
  expect(c.run(MIRROR_SEND, ["main", "20", "claude", "778", "claude", ""], "x").out.trim()).toBe('{"error": "pane-changed"}');
  expect(fakeContainer({ status: "waiting" }).run(MIRROR_SEND, ["main", "20", "claude", "777", "claude", ""], "x").out.trim()).toBe('{"error": "agent-waiting-in-terminal"}');
  const scrolled = fakeContainer({ status: "idle", inMode: true });
  expect(scrolled.run(MIRROR_SEND, ["main", "20", "claude", "777", "claude", ""], "x").out.trim()).toBe('{"error": "terminal-scrolled"}');
  expect(scrolled.tmuxLog()).not.toContain("paste-buffer");
});

test.skipIf(!Bun.which("python3"))("MIRROR_SEND pastes a Claude command's name apart from its arguments", () => {
  const args = ["main", "20", "claude,codex", "777", "claude", ""];
  // Claude folds a long or multi-line paste into "[Pasted text #1]": pasted after the name, it is the command's argument.
  const goal = fakeContainer({ status: "idle" });
  expect(goal.run(MIRROR_SEND, args, "/goal ship it\nand verify").out.trim()).toBe('{"ok": true}');
  expect(goal.pastes()).toEqual(["/goal ", "ship it\nand verify"]);
  expect(goal.tmuxLog().trim().split("\n").filter((l) => /^(paste-buffer|send-keys)/.test(l)).map((l) => l.split(" ")[0])).toEqual(["paste-buffer", "paste-buffer", "send-keys"]);
  // The agent exits after the name went in: the arguments are not pasted, and no Enter.
  const gone = fakeContainer({ status: "idle", onPaste: 'rm -rf "$PROC/20" "$PROC/30"' });
  expect(gone.run(MIRROR_SEND, args, "/goal ship it").out.trim()).toBe('{"error": "pane-changed"}');
  expect(gone.tmuxLog()).not.toContain("send-keys");
  expect(gone.tmuxLog().match(/^paste-buffer/gm)).toHaveLength(1);
});

test.skipIf(!Bun.which("python3"))("MIRROR_SEND pastes a command's arguments only into the prompt that holds its name; Codex gets the line whole", () => {
  const args = ["main", "20", "claude,codex", "777", "claude", ""];
  // A dialog opens once the name is in: it does not get the arguments.
  const asked = fakeContainer({ status: "idle", screenAfterPaste: "Do you want to proceed?\n❯ 1. Yes\n  2. No\nEnter to confirm · Esc to cancel\n" });
  expect(asked.run(MIRROR_SEND, args, "/goal ship it").out.trim()).toBe('{"error": "not-submitted"}');
  expect(asked.pastes()).toEqual(["/goal ", "ship it"]);
  expect(asked.tmuxLog().match(/^paste-buffer/gm)).toHaveLength(1);
  expect(asked.tmuxLog()).not.toContain("send-keys");
  const codex = fakeContainer({ status: "idle", agent: "codex", title: CODEX_TITLE, screen: CODEX_READY, screenAfterPaste: "\x1b[1m›\x1b[0m x\n\n  gpt-5.4 default\n", screenAfterEnter: CODEX_READY });
  expect(codex.run(MIRROR_SEND, ["main", "20", "claude,codex", "777", "codex", "01aaaaaa-0000-7000-8000-000000000001"], "/goal ship it").out.trim()).toBe('{"ok": true}');
  expect(codex.pastes()).toEqual(["/goal ship it"]);
});

test.skipIf(!Bun.which("python3"))("MIRROR_SEND pastes a bare command, a message and a path whole", () => {
  for (const whole of ["/status", "a message /goal x", "/tmp/x.log fails", "/goal\nx"]) {
    const c = fakeContainer({ status: "idle" });
    expect(c.run(MIRROR_SEND, ["main", "20", "claude,codex", "777", "claude", ""], whole).out.trim()).toBe('{"ok": true}');
    expect(c.pastes()).toEqual([whole]);
  }
});

test.skipIf(!Bun.which("python3"))("MIRROR_SEND reads the screen: a draft, a dialog or an unknown screen is never typed into", () => {
  const send = (screen: string) => {
    const c = fakeContainer({ status: "idle", screen });
    return { out: c.run(MIRROR_SEND, ["main", "20", "claude", "777", "claude", ""], "x").out.trim(), log: c.tmuxLog() };
  };
  for (const [screen, want] of [
    [`${RULE}\n\x1b[39m❯ \n${RULE}\n`, '{"ok": true}'],
    // A conversation with a name (/rename) carries it at the end of the rule above the prompt.
    [`${RULE} two words ─\n\x1b[39m❯ \n${RULE}\n`, '{"ok": true}'],
    [`${RULE} two words ─\n❯ hello draft\n${RULE}\n`, '{"error": "terminal-has-draft"}'],
    [`${RULE}\n❯ hello draft\n${RULE}\n`, '{"error": "terminal-has-draft"}'],
    [`${RULE}\n❯ \n  second line\n${RULE}\n`, '{"error": "terminal-has-draft"}'],
    [`${RULE}\n Which file?\n❯ 1. A\n  2. B\nEnter to select · ↑/↓ to navigate · Esc to cancel\n`, '{"error": "agent-waiting-in-terminal"}'],
    // Claude Code 2.1.353 writes the footer in lower case.
    [`${RULE}\n Which file?\n❯ 1. A\n  2. B\n↑/↓ to navigate · ←/→ to switch · enter to select · esc to cancel\n`, '{"error": "agent-waiting-in-terminal"}'],
    ["dev@box:/workspace$ ", '{"error": "terminal-not-ready"}'],
    [`${RULE}\n❯ unterminated box`, '{"error": "terminal-not-ready"}'],
  ] as [string, string][]) {
    const r = send(screen);
    expect(r.out).toBe(want);
    if (want !== '{"ok": true}') expect(r.log).not.toContain("paste-buffer");
  }
  // A dialog that opens while the paste lands: Enter is not pressed.
  const late = fakeContainer({ status: "idle", screenAfterPaste: "Enter to confirm · Esc to cancel\n" });
  const lateRun = late.run(MIRROR_SEND, ["main", "20", "claude", "777", "claude", ""], "x");
  expect(lateRun.out.trim()).toBe('{"error": "not-submitted"}');
  expect(lateRun.err.trim()).toBe("no Enter after the paste: the screen reads dialog"); // for devd's log
  expect(late.tmuxLog()).not.toContain("send-keys");
  // Enter taken by something else (an @-file suggestion completing the path): the prompt still holds the text, so
  // the message was not submitted, and devd says so instead of "sent" (review H1).
  const kept = fakeContainer({ status: "idle", screenAfterPaste: `${RULE}\n❯ see @src/ap\n${RULE}\n  src/app.ts\n`,
    screenAfterEnter: `${RULE}\n❯ see @src/app.ts \n${RULE}\n` });
  const keptRun = kept.run(MIRROR_SEND, ["main", "20", "claude", "777", "claude", ""], "x");
  expect(keptRun.out.trim()).toBe('{"error": "not-submitted"}');
  expect(keptRun.err.trim()).toBe("the prompt still held the text 3 s after Enter");
  expect(kept.tmuxLog().trim().split("\n").filter((l) => !l.startsWith("capture-pane")).at(-1)).toBe("send-keys -t =main: Enter");
}, 20_000); // nine sends, each sleeping 0.3 s before Enter; one waits out the submit check

test.skipIf(!Bun.which("python3"))("MIRROR_SEND: an agent that exits during the send gets no paste or no Enter, so nothing reaches the shell", () => {
  // Exits while the buffer loads: the check before the paste stops it, and the buffer is dropped.
  const atLoad = fakeContainer({ status: "idle", onLoad: 'rm -rf "$PROC/20" "$PROC/30"' });
  expect(atLoad.run(MIRROR_SEND, ["main", "20", "claude", "777", "claude", ""], "x").out.trim()).toBe('{"error": "pane-changed"}');
  expect(atLoad.tmuxLog()).not.toContain("paste-buffer");
  expect(atLoad.tmuxLog()).toContain("delete-buffer");
  // Exits while the paste lands (the shell got the bracketed paste, which it does not run): no Enter, no other key.
  const atPaste = fakeContainer({ status: "idle", onPaste: 'rm -rf "$PROC/20" "$PROC/30"', screenAfterPaste: "dev@box:/workspace$ x" });
  expect(atPaste.run(MIRROR_SEND, ["main", "20", "claude", "777", "claude", ""], "x").out.trim()).toBe('{"error": "not-submitted"}');
  expect(atPaste.tmuxLog()).not.toContain("send-keys");
});

// Claude Code 2.1.325's AskUserQuestion dialog, as the pane shows it (blank rows below: the pane is taller).
const askScreen = (body: string) => `❯ ask me\n${RULE}\n←  ☐ Fruit  ☐ Snacks  ✔ Submit  →\n\n${body}\n${RULE}\n  4. Chat about this\n`
  + "Enter to select · Tab/Arrow keys to navigate · Esc to cancel\n" + "\n".repeat(12);
const FRUIT = (cursor: number, other = "Type something.") => askScreen(["Pick a fruit?", "", ...["1. Apple", "     A crisp apple", "2. Pear", `3. ${other}`]
  .map((l) => (/^\d/.test(l) ? (l.startsWith(`${cursor}.`) ? `❯ ${l}` : `  ${l}`) : l))].join("\n"));
const SNACKS = askScreen("Pick snacks?\n\n❯ 1. [ ] Chips\n  2. [ ] Nuts\n  3. [ ] Type something\n     Submit");
const PLAN = (o: Record<string, unknown>) => JSON.stringify({ question: "Pick a fruit?", labels: ["Apple", "Pear"], multi: false, picks: [], text: null, review: false, ...o });
const ARGS = ["main", "20", "claude,codex", "777", "claude", ""];
const keysSent = (c: ReturnType<typeof fakeContainer>) => c.tmuxLog().split("\n").filter((l) => l.startsWith("send-keys")).map((l) => l.replace("send-keys -t =main: ", ""));

test.skipIf(!Bun.which("python3"))("MIRROR_ANSWER picks the option, or types text once the cursor sits on Type something, and stops when the dialog left", () => {
  const picked = fakeContainer({ status: "waiting", screen: FRUIT(1), screensAfterKeys: [SNACKS] });
  expect(picked.run(MIRROR_ANSWER, ARGS, PLAN({ picks: [2] })).out.trim()).toBe('{"ok": true}');
  expect(keysSent(picked)).toEqual(["2"]);
  const typed = fakeContainer({ status: "waiting", screen: FRUIT(1), screensAfterKeys: [FRUIT(3), FRUIT(3, "-N 3 cats"), SNACKS] });
  expect(typed.run(MIRROR_ANSWER, ARGS, PLAN({ text: "-N 3 cats" })).out.trim()).toBe('{"ok": true}');
  expect(keysSent(typed)).toEqual(["3", "-l -- -N 3 cats", "Enter"]);
  // Answered in the terminal right after the digit: the text and Enter would go into Claude's prompt, so they don't.
  const gone = fakeContainer({ status: "waiting", screen: FRUIT(1), screensAfterKeys: [`⏺ ok\n${RULE}\n❯ \n${RULE}\n`] });
  expect(gone.run(MIRROR_ANSWER, ARGS, PLAN({ text: "Mango" })).out.trim()).toBe('{"error": "not-submitted"}');
  expect(keysSent(gone)).toEqual(["3"]);
  // Another question on screen, or the agent not waiting: nothing typed.
  expect(fakeContainer({ status: "waiting", screen: SNACKS }).run(MIRROR_ANSWER, ARGS, PLAN({ picks: [1] })).out.trim()).toBe('{"error": "question-not-shown"}');
  const busy = fakeContainer({ status: "busy", screen: FRUIT(1) });
  expect(busy.run(MIRROR_ANSWER, ARGS, PLAN({ picks: [1] })).out.trim()).toBe('{"error": "question-not-shown"}');
  expect(keysSent(busy)).toEqual([]);
}, 20_000);

// Claude Code 2.1.353's AskUserQuestion dialog, as the pane showed it: one rule, an "Ask" header (the tab bar with
// several questions), the question (behind a "│" bar when it is long), the options, a blank row and the footer.
const ask353 = (head: string, body: string[], footer = "↑/↓ to navigate · enter to select · esc to cancel") =>
  `❯ ask me\n${RULE}\n  ${head}\n\n${body.join("\n")}\n\n  ${footer}\n` + "\n".repeat(12);
const GONE = `⏺ ok\n${RULE}\n❯ \n${RULE}\n`;
const GIT_Q = "Pod jakou identitou mám commitnout tuto změnu do repozitáře? Git tu nemá nastavené jméno ani e-mail.";
const GIT_LABELS = ["Ada <ada@example.com>", "Bob <bob@example.com>", "Eve <eve@example.com>"];
const GIT = (cursor: number, other = "Type something else") => ask353("Ask · Git autor", [`  │ ${GIT_Q}`,
  ...[...GIT_LABELS, other].flatMap((l, i) => [`  ${cursor === i + 1 ? "❯" : " "} ${i + 1}. ${l}`, ...(i < 3 ? ["       Kdo to je"] : [])])],
  cursor === 4 ? "↑/↓ to navigate · enter to submit · esc to cancel" : undefined);
const GIT_PLAN = (o: Record<string, unknown>) => JSON.stringify({ question: GIT_Q, labels: GIT_LABELS, multi: false, picks: [], text: null, review: false, ...o });
const TABS = "↑/↓ to navigate · ←/→ to switch · enter to select · esc to cancel";
const LOKI = (first = "Zjisti sám") => ask353("Ask  Kód projektu ✔   Loki   Submit", ["  Na jaké adrese běží Loki?", `  ❯ 1. ${first}`, "       Najdu v kódu",
  "    2. Stejný jako 1.0", "       Stačí povolit IP", "    3. Type something else"], TABS);
const LOKI_PLAN = (o: Record<string, unknown>) => JSON.stringify({ question: "Na jaké adrese běží Loki?", labels: ["Zjisti sám", "Stejný jako 1.0"], multi: false, picks: [], text: null, review: false, ...o });
const REVIEW353 = (rows: string[]) => ask353("Ask  Kód projektu ✔   Loki ✔   Submit", [...rows, "", "  ❯ 1. Submit answers", "    2. Cancel"], TABS);
const PARTS = (ticks: string, cursor: "1" | "end", end = "Submit", head = "Ask · Části") => ask353(head, ["  Které části mám do přehledu zahrnout?",
  ...["Databáze", "Logy", "Kód", "Type something else"].flatMap((l, i) => [`  ${cursor === "1" && i === 0 ? "❯" : " "} ${i + 1}. [${ticks[i]}] ${l}`, ...(i < 3 ? ["           K čemu"] : [])]),
  `  ${cursor === "end" ? "❯" : " "}    ${end}`], cursor === "end" ? "↑/↓ to navigate · enter to confirm · esc to cancel" : "↑/↓ to navigate · space to toggle · esc to cancel");
const PARTS_PLAN = JSON.stringify({ question: "Které části mám do přehledu zahrnout?", labels: ["Databáze", "Logy", "Kód"], multi: true, picks: [1, 3], text: null, review: true });

test.skipIf(!Bun.which("python3"))("MIRROR_ANSWER on Claude Code 2.1.353: picks the option or types the text into its redrawn dialog", () => {
  const picked = fakeContainer({ status: "waiting", screen: GIT(1), screensAfterKeys: [GONE] });
  expect(picked.run(MIRROR_ANSWER, ARGS, GIT_PLAN({ picks: [1] })).out.trim()).toBe('{"ok": true}');
  expect(keysSent(picked)).toEqual(["1"]);
  const typed = fakeContainer({ status: "waiting", screen: GIT(1), screensAfterKeys: [GIT(4), GIT(4, "vlastni odpoved"), GONE] });
  expect(typed.run(MIRROR_ANSWER, ARGS, GIT_PLAN({ text: "vlastni odpoved" })).out.trim()).toBe('{"ok": true}');
  expect(keysSent(typed)).toEqual(["4", "-l -- vlastni odpoved", "Enter"]);
  // A long question wraps behind its bar; with several questions the header is the tab bar and a digit moves on.
  const wrapped = ask353("Ask  Kód projektu   Loki   Submit", ["  │ Kód projektu je pro mě zatím nedostupný. Produkční DB mám (read-only, živá", "  │ data z dneška). Jak mám ke kódu",
    "  │ přistoupit?", "  ❯ 1. Zpřístupním repo a přidám aktuální origin do git proxy, ať si ho", "       můžeš naklonovat (Doporučeno)", "       Do git proxy přidáš aktuální origin.",
    "    2. Jen DB + Loki", "       Kód vynechám.", "    3. Type something else"], TABS);
  const first = fakeContainer({ status: "waiting", screen: wrapped, screensAfterKeys: [LOKI()] });
  expect(first.run(MIRROR_ANSWER, ARGS, JSON.stringify({ question: "Kód projektu je pro mě zatím nedostupný. Produkční DB mám (read-only, živá data z dneška). Jak mám ke kódu přistoupit?",
    labels: ["Zpřístupním repo a přidám aktuální origin do git proxy, ať si ho můžeš naklonovat (Doporučeno)", "Jen DB + Loki"], multi: false, picks: [2], text: null, review: false })).out.trim()).toBe('{"ok": true}');
  expect(keysSent(first)).toEqual(["2"]);
  // Another question on screen, or this one already answered (its option carries a tick): nothing typed.
  for (const screen of [LOKI(), GIT(1).replace("1. Ada <ada@example.com>", "1. Ada <ada@example.com> ✔")]) {
    const not = fakeContainer({ status: "waiting", screen });
    expect(not.run(MIRROR_ANSWER, ARGS, GIT_PLAN({ picks: [1] })).out.trim()).toBe('{"error": "question-not-shown"}');
    expect(keysSent(not)).toEqual([]);
  }
}, 20_000);

test.skipIf(!Bun.which("python3"))("MIRROR_ANSWER on Claude Code 2.1.353: confirms the review that lists the answer, and a lone multi-select question's Submit row", () => {
  // The last of several questions ends on the review ("header:  answer" rows, a long answer wrapped under its start).
  const rows = ["  Kód projektu:  moje dlouha vlastni odpoved ktera se asi zalomi na dalsi", "                 radek protoze je fakt dlouha", "  Loki:          Stejný jako 1.0"];
  const last = fakeContainer({ status: "waiting", screen: LOKI(), screensAfterKeys: [REVIEW353(rows), GONE] });
  expect(last.run(MIRROR_ANSWER, ARGS, LOKI_PLAN({ picks: [2], review: true })).out.trim()).toBe('{"ok": true}');
  expect(keysSent(last)).toEqual(["2", "1"]);
  const other = fakeContainer({ status: "waiting", screen: LOKI(), screensAfterKeys: [REVIEW353([rows[0]!, rows[1]!, "  Loki:          Zjisti sám"])] });
  expect(other.run(MIRROR_ANSWER, ARGS, LOKI_PLAN({ picks: [2], review: true })).out.trim()).toBe('{"error": "not-submitted"}');
  expect(keysSent(other)).toEqual(["2"]);
  const text = fakeContainer({ status: "waiting", screen: LOKI(), screensAfterKeys: [LOKI().replace("  ❯ 1.", "    1.").replace("    3. Type something else", "  ❯ 3. Type something else"),
    LOKI().replace("  ❯ 1.", "    1.").replace("    3. Type something else", "  ❯ 3. na adrese loki.example"), REVIEW353([rows[0]!, rows[1]!, "  Loki:          na adrese loki.example"]), GONE] });
  expect(text.run(MIRROR_ANSWER, ARGS, LOKI_PLAN({ text: "na adrese loki.example", review: true })).out.trim()).toBe('{"ok": true}');
  expect(keysSent(text)).toEqual(["3", "-l -- na adrese loki.example", "Enter", "1"]);
  // A multi-select question asked alone: → goes to its "Submit" row, Enter submits, and no review follows.
  const alone = fakeContainer({ status: "waiting", screen: PARTS("    ", "1"), screensAfterKeys: [PARTS("✔   ", "1"), PARTS("✔ ✔ ", "1"), PARTS("✔ ✔ ", "end"), GONE] });
  expect(alone.run(MIRROR_ANSWER, ARGS, PARTS_PLAN).out.trim()).toBe('{"ok": true}');
  expect(keysSent(alone)).toEqual(["1", "3", "Right", "Enter"]);
  // As the last of several it has a "Next" row, and → goes to the review.
  const tabs = "Ask  Kód ✔   Části   Submit";
  const many = fakeContainer({ status: "waiting", screen: PARTS("    ", "1", "Next", tabs), screensAfterKeys: [PARTS("✔   ", "1", "Next", tabs), PARTS("✔ ✔ ", "1", "Next", tabs),
    REVIEW353(["  Kód:    Jen DB", "  Části:  Databáze, Kód"]), GONE] });
  expect(many.run(MIRROR_ANSWER, ARGS, PARTS_PLAN).out.trim()).toBe('{"ok": true}');
  expect(keysSent(many)).toEqual(["1", "3", "Right", "1"]);
  // Already ticked there: nothing typed.
  const pre = fakeContainer({ status: "waiting", screen: PARTS(" ✔  ", "1") });
  expect(pre.run(MIRROR_ANSWER, ARGS, PARTS_PLAN).out.trim()).toBe('{"error": "question-not-shown"}');
  expect(keysSent(pre)).toEqual([]);
}, 40_000);

test.skipIf(!Bun.which("python3"))("MIRROR_ANSWER on Claude Code 2.1.353: no confirming key onto a screen that changed under it", () => {
  // The review's last row is this question's: the same answer on another question's row does not confirm it.
  const elsewhere = fakeContainer({ status: "waiting", screen: LOKI(), screensAfterKeys: [REVIEW353(["  Kód projektu:  Stejný jako 1.0", "  Loki:          Zjisti sám"])] });
  expect(elsewhere.run(MIRROR_ANSWER, ARGS, LOKI_PLAN({ picks: [2], review: true })).out.trim()).toBe('{"error": "not-submitted"}');
  expect(keysSent(elsewhere)).toEqual(["2"]);
  // A tick changed in the terminal before → reached "Submit": no Enter.
  const changed = fakeContainer({ status: "waiting", screen: PARTS("    ", "1"), screensAfterKeys: [PARTS("✔   ", "1"), PARTS("✔ ✔ ", "1"), PARTS("✔✔✔ ", "end")] });
  expect(changed.run(MIRROR_ANSWER, ARGS, PARTS_PLAN).out.trim()).toBe('{"error": "not-submitted"}');
  expect(keysSent(changed)).toEqual(["1", "3", "Right"]);
  // → that did not move the cursor: no Enter either.
  const stuck = fakeContainer({ status: "waiting", screen: PARTS("    ", "1"), screensAfterKeys: [PARTS("✔   ", "1"), PARTS("✔ ✔ ", "1")] });
  expect(stuck.run(MIRROR_ANSWER, ARGS, PARTS_PLAN).out.trim()).toBe('{"error": "not-submitted"}');
  expect(keysSent(stuck)).toEqual(["1", "3", "Right"]);
  // The cursor already on "Type something else": a digit would be typed into it.
  const onOther = fakeContainer({ status: "waiting", screen: GIT(4) });
  expect(onOther.run(MIRROR_ANSWER, ARGS, GIT_PLAN({ picks: [2] })).out.trim()).toBe('{"error": "question-not-shown"}');
  expect(keysSent(onOther)).toEqual([]);
}, 40_000);

// Codex 0.172's composer, as `tmux capture-pane -e` shows it (verified against the real TUI in tmux): a bold `›`, then
// the dim placeholder when empty. Past prompts in the history carry a dim bold `›` on a background; a selection
// popup's row a reverse one; popups end with an "enter select · esc back" hint.
const CODEX_READY = `\x1b[1;2m\x1b[38;2;238;238;238m› \x1b[0m\x1b[48;2;68;68;68mearlier prompt\x1b[39m\n• reply\n\n\x1b[1m›\x1b[0m \x1b[2mAsk Codex to do anything\x1b[0m\n\n  gpt-5.4 default · /workspace\n  \x1b[1m←\x1b[0m for agents · \x1b[1m?\x1b[0m for shortcuts\n`;
const CODEX_TITLE = "work | 01aaaaaa-0000-7000-8000-00000...";

test.skipIf(!Bun.which("python3"))("MIRROR_SEND into Codex: only its empty composer, and only while the title still names the expected thread", () => {
  const TID = "01aaaaaa-0000-7000-8000-000000000001";
  const codex = (o: Partial<Parameters<typeof fakeContainer>[0]> = {}) => fakeContainer({ status: "idle", agent: "codex", title: CODEX_TITLE, screen: CODEX_READY,
    screenAfterPaste: "\x1b[1m›\x1b[0m x\n\n  gpt-5.4 default\n", screenAfterEnter: CODEX_READY, ...o });
  const send = (c: ReturnType<typeof fakeContainer>, thread = TID) => c.run(MIRROR_SEND, ["main", "20", "claude,codex", "777", "codex", thread], "x").out.trim();
  const ok = codex();
  expect(send(ok)).toBe('{"ok": true}');
  expect(ok.tmuxLog().trim().split("\n").filter((l) => !l.startsWith("capture-pane")).at(-1)).toBe("send-keys -t =main: Tab");
  // The title names another thread (/new, /resume), none (started by hand), or the chat expects another one.
  for (const c of [codex({ title: "work | 01bbbbbb-0000-7000-8000-00000..." }), codex({ title: "work" })]) {
    expect(send(c)).toBe('{"error": "conversation-unknown"}');
    expect(c.tmuxLog()).not.toContain("paste-buffer");
  }
  expect(send(codex(), "01aaaaaa-0000-7000-8000-100000000001")).toBe('{"error": "conversation-unknown"}');
  for (const [screen, want] of [
    ["\x1b[1m›\x1b[0m half typed\n\n  gpt-5.4 default\n", '{"error": "terminal-has-draft"}'],
    // A popup over the composer: its selected row is not the composer, and its hint says it waits.
    ["  Select Model and Effort\n\x1b[1;7m›  1. GPT-6.2-Sol\x1b[0m\n  2. GPT-6.2-Astra\n  \x1b[1menter\x1b[0;2m select · \x1b[0;1mesc\x1b[0;2m back\n", '{"error": "agent-waiting-in-terminal"}'],
    // Only the history's prompt is on screen, or an empty composer line without its placeholder: not the composer.
    ["\x1b[1;2m› \x1b[0mearlier prompt\n• working\n", '{"error": "terminal-not-ready"}'],
    ["\x1b[1m›\x1b[0m \n  second line\n", '{"error": "terminal-not-ready"}'],
    // Claude's prompt is not Codex's.
    [READY, '{"error": "terminal-not-ready"}'],
  ] as [string, string][]) {
    const c = codex({ screen });
    expect(send(c)).toBe(want);
    expect(c.tmuxLog()).not.toContain("paste-buffer");
  }
  // /new while the paste lands: the text sits in the new conversation's composer, Enter is not pressed.
  const late = codex({ onPaste: `printf 'work | 01bbbbbb-0000-7000-8000-00000...' > "$PROC/../title"` });
  expect(send(late)).toBe('{"error": "not-submitted"}');
  expect(late.tmuxLog()).not.toContain("send-keys");
}, 20_000);

// Codex 0.172's mention popup, as it opens right above the composer on a pasted `@…` (captured in tmux): Enter there
// inserts the selection instead of submitting (review H1).
const CODEX_MENTION = "  Files, directories, plugins, skills and tasks\n  READ\n\x1b[7m›\x1b[0m README.md\n  docs/READING.md\n\n"
  + "  \x1b[1menter/tab\x1b[0;2m insert · \x1b[0;1mesc\x1b[0;2m close · \x1b[0;1m↑/↓\x1b[0;2m select · \x1b[0;1m←/→\x1b[0;2m filter\x1b[0m\n\n"
  + "\x1b[1m›\x1b[0m look at @READ\n\n  gpt-5.4 default · /workspace\n";

test.skipIf(!Bun.which("python3"))("MIRROR_SEND into Codex submits only a plain draft, and says so when the composer still holds it after", () => {
  const TID = "01aaaaaa-0000-7000-8000-000000000001";
  const codex = (o: Partial<Parameters<typeof fakeContainer>[0]> = {}) => fakeContainer({ status: "idle", agent: "codex", title: CODEX_TITLE, screen: CODEX_READY,
    screenAfterPaste: "\x1b[1m›\x1b[0m x\n\n  gpt-5.4 default\n", screenAfterEnter: CODEX_READY, ...o });
  const send = (c: ReturnType<typeof fakeContainer>) => c.run(MIRROR_SEND, ["main", "20", "claude,codex", "777", "codex", TID], "x").out.trim();
  // A mention or skill popup that opened on the pasted text: no Enter.
  for (const popup of [CODEX_MENTION, "\x1b[7m›\x1b[0m deploy\n  \x1b[1menter\x1b[0;2m insert · \x1b[0;1mesc\x1b[0;2m close\x1b[0m\n\x1b[1m›\x1b[0m run $dep\n\n  gpt-5.4 default\n"]) {
    const c = codex({ screenAfterPaste: popup });
    expect(send(c)).toBe('{"error": "not-submitted"}');
    expect(c.tmuxLog()).not.toContain("send-keys");
  }
  // Enter pressed, but the composer still holds the text after it: not submitted.
  const kept = codex({ screenAfterEnter: "\x1b[1m›\x1b[0m x\n\n  gpt-5.4 default\n" });
  expect(send(kept)).toBe('{"error": "not-submitted"}');
  expect(kept.tmuxLog()).toContain("send-keys -t =main: Tab");
  // Codex gets Tab, not Enter: idle it submits; while a turn runs it queues the message as the next turn (Enter would
  // steer the running turn instead), and the composer empties either way (review L5b, verified on 0.172).
  const queued = codex({ screenAfterEnter: `• Working (3s • esc to interrupt)\n• Queued follow-up inputs\n  ↳ x\n\n${CODEX_READY}` });
  expect(send(queued)).toBe('{"ok": true}');
  expect(queued.tmuxLog()).toContain("send-keys -t =main: Tab");
  expect(queued.tmuxLog()).not.toContain("send-keys -t =main: Enter");
  // Ordinary chat text above the composer that reads like a popup's hint is not a dialog (review L4).
  const chatty = codex({ screen: `• Press enter to select a file, or esc to cancel; type yes to confirm.\n\n${CODEX_READY}` });
  expect(send(chatty)).toBe('{"ok": true}');
  // Nor is the status line below the composer, which names the thread after its first prompt (review L4b).
  const named = codex({ screen: CODEX_READY.replace("  gpt-5.4 default · /workspace\n",
    "  \x1b[38;2;246;226;183mgpt-5.4 default\x1b[39m · \x1b[38;2;171;223;167m/workspace\x1b[39m · \x1b[38;2;148;226;213mwrite a form to submit orders\x1b[39m\n") });
  expect(send(named)).toBe('{"ok": true}');
}, 20_000);

// ── Codex ──────────────────────────────────────────────────────────────────────────

const CODEX_FIXTURE = join(import.meta.dir, "../../shared/fixtures/mirror/codex-rollout.jsonl");
const TID = "01aaaaaa-0000-7000-8000-000000000001";
const TID2 = "01aaaaaa-0000-7000-8000-000000000002";

/** A CODEX_HOME with `sessions/YYYY/MM/DD`, as Codex lays it out. */
function codexHome() {
  // Real path: the read script walks from / without following symlinks (macOS's tmpdir is below one).
  const home = realpathSync(tmp("mirror-codex-home-"));
  const day = join(home, "sessions", "2026", "01", "01");
  mkdirSync(day, { recursive: true });
  const file = (thread: string) => join(day, `rollout-2026-01-01T00-00-00-${thread}.jsonl`);
  const write = (thread: string, lines: string[]) => appendFileSync(file(thread), lines.map((l) => `${l}\n`).join(""));
  return { home, file, write };
}
const codexLines = () => readFileSync(CODEX_FIXTURE, "utf8").split("\n").filter((l) => l.trim() !== "");
const ev = (payload: Record<string, unknown>) => JSON.stringify({ timestamp: "2026-01-01T00:01:00Z", type: "event_msg", payload });
const userMsg = (id: string, text: string) => ev({ type: "item_completed", item: { type: "UserMessage", id, content: [{ type: "text", text }] } });

const TID3 = "01aaaaaa-0000-7000-8000-000000000003";
const ACCOUNT_HOME = `/home/dev/.codex-accounts/${SID2}`;

test.skipIf(!Bun.which("python3"))("a Codex pane: the hook-named thread's rollout is mirrored, appended lines follow, and the chat never types into it", async () => {
  const c = codexHome();
  const pane: Pane = { sid: null, agent: "codex", codexHome: c.home };
  const t = setup(pane);
  const lines = codexLines();
  c.write(TID, lines.slice(0, 12));
  c.write(TID2, [userMsg("o1", "Another codex's conversation")]);
  t.hook(TID);
  t.hook(SID2); // a Claude id in the same session's log
  t.hook(TID2); // another codex of the session (another window): newest, but not this pane's
  await t.mirror.refresh(TMUX.id);
  // The pane's codex has no rollout open yet (a fresh Codex, before its first prompt): no older thread stands in.
  expect(t.mirror.info(TMUX.id)).toMatchObject({ state: "unresolved", agent: "Codex", sendBlock: { code: "codex-send-unsupported" } });
  expect(await refusal(t.mirror.send(TMUX.id, "hi"))).toBe("codex-send-unsupported");
  // Its first prompt opens the rollout; that prompt's hook (TID's) is older than TID2's, which is not this pane's.
  pane.codexOpen = [TID];
  t.hook(TID);
  await t.mirror.refresh(TMUX.id);
  expect(items(t.mirror)).toEqual(["user: List the files", "assistant: I'll list them.", "tool exec done: README.md\nsrc"]);
  expect(t.mirror.info(TMUX.id)).toMatchObject({ state: "live", agent: "Codex", conversationId: TID, activity: "busy", sendBlock: { code: "codex-send-unsupported" } });
  c.write(TID, lines.slice(12));
  await t.mirror.refresh(TMUX.id);
  expect(items(t.mirror)).toEqual(renderCodex(lines).items.map(brief));
  // Idle and resolved: still locked, with the reason the composer shows next to Open terminal.
  // This codex shows no thread id in its title (started by hand, or before agent-launch set it up).
  const lock = { code: "codex-send-unsupported", message: "This Codex doesn't show its conversation in the terminal title, so devd can't tell where a message would land. Restart it from devbox to send from chat, or reply in the terminal." };
  expect(t.mirror.info(TMUX.id)).toMatchObject({ state: "live", activity: "idle", sendBlock: lock });
  // The account whose home holds the thread: continuing the session once it ends copies it from there (DEVBOX-100).
  expect(t.mirror.store(TMUX.id).snapshot().native).toMatchObject({ harness: "codex", nativeThreadId: TID, account: "default" });
  const res = await app(t).request(`/api/sessions/${TMUX.id}/mirror/messages`, { method: "POST", body: JSON.stringify({ text: "next" }), headers: { "content-type": "application/json" } });
  expect([res.status, await res.json()]).toEqual([409, { error: lock.code, message: lock.message }]);
  expect(typed(t)).toEqual([]);
});

test.skipIf(!Bun.which("python3"))("a Codex pane whose title names the mirrored thread takes a message; another thread there locks the chat", async () => {
  const c = codexHome();
  c.write(TID, [userMsg("u1", "First conversation")]);
  const pane: Pane = { sid: null, agent: "codex", codexHome: c.home, codexOpen: [TID], title: "⠋ work | 01aaaaaa-0000-7000-8000-00000..." };
  const t = setup(pane);
  t.hook(TID);
  await t.mirror.refresh(TMUX.id);
  expect(t.mirror.info(TMUX.id)).toMatchObject({ state: "live", conversationId: TID, sendBlock: null });
  expect(await refusal(t.mirror.send(TMUX.id, "next step"))).toBe("sent");
  // The send script gets the thread to find in the title once more, right before it types.
  expect(typed(t)[0]!.cmd.slice(4)).toEqual(["main", "20", AGENT_RUNTIMES.join(","), "777", "codex", TID]);
  expect(typed(t)[0]!.stdin).toBe("next step");
  // /new or /resume: the title names the new thread at once, before its rollout or hook exist.
  pane.title = "work | 01bbbbbb-0000-7000-8000-00000...";
  await t.mirror.refresh(TMUX.id); // the read the send started, from before the switch
  await t.mirror.refresh(TMUX.id);
  const moved = { code: "conversation-unknown", message: "The terminal is on another Codex conversation than this chat shows (after /new or /resume). Send its first prompt in the terminal and the chat follows, or use the terminal." };
  expect(t.mirror.info(TMUX.id)).toMatchObject({ state: "live", conversationId: TID, sendBlock: moved });
  expect(await refusal(t.mirror.send(TMUX.id, "next step"))).toBe("conversation-unknown");
  pane.title = "work | 01aaaaaa-0000-7000-8000-00000...";
  pane.inMode = true;
  await t.mirror.refresh(TMUX.id);
  expect(t.mirror.info(TMUX.id)).toMatchObject({ sendBlock: { code: "terminal-scrolled" } });
  expect(typed(t)).toHaveLength(1);
});

test.skipIf(!Bun.which("python3"))("a Codex foreign CODEX_HOME or a symlinked sessions directory is never read", async () => {
  const c = codexHome();
  c.write(TID, [userMsg("u1", "Hidden")]);
  const pane: Pane = { sid: null, agent: "codex", codexHome: c.home, codexOpen: [TID], home: "/tmp/elsewhere" };
  const t = setup(pane);
  t.hook(TID);
  await t.mirror.refresh(TMUX.id);
  expect(t.mirror.info(TMUX.id)).toMatchObject({ state: "unresolved" });
  expect(t.calls.filter((x) => x.cmd[3] === MIRROR_CODEX_READ)).toEqual([]);
  // The allowed home, but its sessions/2026 is a symlink to a directory holding the rollout.
  const other = codexHome();
  other.write(TID, [userMsg("u1", "Hidden")]);
  rmSync(join(c.home, "sessions", "2026"), { recursive: true });
  symlinkSync(join(other.home, "sessions", "2026"), join(c.home, "sessions", "2026"));
  pane.home = undefined;
  await t.mirror.refresh(TMUX.id);
  expect(t.mirror.info(TMUX.id)).toMatchObject({ state: "unresolved" });
  expect(items(t.mirror)).toEqual([]);
});

test.skipIf(!Bun.which("python3"))("Codex /new: before its first prompt the old conversation stays; a rollout opened ahead of its hook is unknown until the hook", async () => {
  const c = codexHome();
  const pane: Pane = { sid: null, agent: "codex", codexHome: c.home, codexOpen: [TID] };
  const t = setup(pane);
  c.write(TID, [ev({ type: "task_started", turn_id: "a1" }), userMsg("u1", "First conversation")]);
  t.hook(TID);
  await t.mirror.refresh(TMUX.id);
  // /new without a prompt yet: no new rollout exists, Codex keeps the old one open.
  await t.mirror.refresh(TMUX.id);
  expect(t.mirror.info(TMUX.id)).toMatchObject({ state: "live", conversationId: TID });
  // The first prompt: the new rollout opens before its hook event is logged.
  c.write(TID2, [ev({ type: "task_started", turn_id: "b1" }), userMsg("u2", "Second conversation"), ev({ type: "task_complete", turn_id: "b1" })]);
  pane.codexOpen = [TID, TID2];
  await t.mirror.refresh(TMUX.id);
  expect(t.mirror.info(TMUX.id)).toMatchObject({ state: "unresolved", sendBlock: { code: "codex-send-unsupported" } });
  t.hook(TID2);
  await t.mirror.refresh(TMUX.id);
  expect(items(t.mirror)).toEqual(["user: First conversation", "notice: New conversation", "user: Second conversation"]);
  // The first conversation's turn, left running, was closed.
  expect(t.mirror.store(TMUX.id).snapshot().runs.map((r) => r.status)).toEqual(["completed", "completed"]);
  expect(t.mirror.info(TMUX.id)).toMatchObject({ conversationId: TID2, activity: "idle" });
});

test.skipIf(!Bun.which("python3"))("Codex /resume of an older thread while another has the newer hook is unknown until a hook names it", async () => {
  const c = codexHome();
  const pane: Pane = { sid: null, agent: "codex", codexHome: c.home, codexOpen: [TID2] };
  const t = setup(pane);
  c.write(TID, [userMsg("x1", "Resumed thread")]);
  c.write(TID2, [userMsg("y1", "Current thread")]);
  t.hook(TID);
  t.hook(TID2);
  await t.mirror.refresh(TMUX.id);
  expect(t.mirror.info(TMUX.id)).toMatchObject({ conversationId: TID2 });
  // /resume X: its rollout opens, Y's stays open and still has the newest hook.
  pane.codexOpen = [TID, TID2];
  await t.mirror.refresh(TMUX.id);
  expect(t.mirror.info(TMUX.id)).toMatchObject({ state: "unresolved" });
  t.hook(TID);
  await t.mirror.refresh(TMUX.id);
  expect(t.mirror.info(TMUX.id)).toMatchObject({ state: "live", conversationId: TID });
  expect(items(t.mirror)).toEqual(["user: Current thread", "notice: New conversation", "user: Resumed thread"]);
});

test.skipIf(!Bun.which("python3"))("a Codex fd listing that misses the current rollout never falls back to an older thread", async () => {
  const c = codexHome();
  const pane: Pane = { sid: null, agent: "codex", codexHome: c.home, codexOpen: [TID2] };
  const t = setup(pane);
  c.write(TID, [userMsg("x1", "Older thread")]);
  c.write(TID2, [userMsg("y1", "Current thread")]);
  t.hook(TID);
  t.hook(TID2);
  await t.mirror.refresh(TMUX.id);
  expect(t.mirror.info(TMUX.id)).toMatchObject({ conversationId: TID2 });
  // The listing misses the current rollout: once nothing is left, once only an older thread's.
  for (const open of [[], [TID]]) {
    pane.codexOpen = open;
    await t.mirror.refresh(TMUX.id);
    expect(t.mirror.info(TMUX.id)).toMatchObject({ state: "unresolved" });
  }
  // Back in the listing: known before, so it resolves at once.
  pane.codexOpen = [TID, TID2];
  await t.mirror.refresh(TMUX.id);
  expect(t.mirror.info(TMUX.id)).toMatchObject({ state: "live", conversationId: TID2 });
  expect(items(t.mirror)).toEqual(["user: Current thread"]);
  expect(typed(t)).toEqual([]);
});

test.skipIf(!Bun.which("python3"))("Codex: a first look at a process with several rollouts open, or a late hook of the old thread, never picks one", async () => {
  const c = codexHome();
  c.write(TID, [userMsg("x1", "Resumed thread")]);
  c.write(TID2, [userMsg("y1", "Previous thread")]);
  // `/resume X` happened while nobody watched: the first look sees X and Y open, Y with the newest hook.
  const pane: Pane = { sid: null, agent: "codex", codexHome: c.home, codexOpen: [TID, TID2] };
  const t = setup(pane);
  t.hook(TID);
  t.hook(TID2);
  await t.mirror.refresh(TMUX.id);
  expect(t.mirror.info(TMUX.id)).toMatchObject({ state: "unresolved" });
  // Y's Stop hook arrives late (it may take minutes): not a prompt, so still unknown.
  t.hook(TID2, "stop");
  await t.mirror.refresh(TMUX.id);
  expect(t.mirror.info(TMUX.id)).toMatchObject({ state: "unresolved" });
  // The user prompts in X.
  t.hook(TID);
  await t.mirror.refresh(TMUX.id);
  expect(t.mirror.info(TMUX.id)).toMatchObject({ state: "live", conversationId: TID });
  expect(items(t.mirror)).toEqual(["user: Resumed thread"]);
  // devd restarts: the same process is no first look, so it stays resolved.
  t.restart();
  await t.mirror.refresh(TMUX.id);
  expect(t.mirror.info(TMUX.id)).toMatchObject({ state: "live", conversationId: TID });
});

test.skipIf(!Bun.which("python3"))("a rewritten Codex rollout is read again from the start; one moved to another account's home reads on", async () => {
  const c = codexHome();
  const pane: Pane = { sid: null, agent: "codex", codexHome: c.home, codexOpen: [TID] };
  const t = setup(pane);
  c.write(TID, [ev({ type: "task_started", turn_id: "a1" }), userMsg("u1", "Before"), ev({ type: "task_complete", turn_id: "a1" })]);
  t.hook(TID);
  await t.mirror.refresh(TMUX.id);
  writeFileSync(c.file(TID), `${ev({ type: "task_started", turn_id: "z1" })}\n${userMsg("u9", "After")}\n`);
  await t.mirror.refresh(TMUX.id);
  expect(items(t.mirror)).toEqual(["user: Before", "notice: The transcript was rewritten; it is read again from the start", "user: After"]);
  // An account switch: the thread's rollout copied to the account's home (another inode, the same head).
  const account = codexHome();
  account.write(TID, [readFileSync(c.file(TID), "utf8").trimEnd(), userMsg("u10", "On the other account")]);
  Object.assign(pane, { home: ACCOUNT_HOME, homes: { [ACCOUNT_HOME]: account.home }, pid: 30 });
  await t.mirror.refresh(TMUX.id);
  expect(items(t.mirror)).toEqual(["user: Before", "notice: The transcript was rewritten; it is read again from the start", "user: After", "user: On the other account"]);
  // The same conversation, now in the other account's home: that is where continue finds it.
  expect(t.mirror.store(TMUX.id).snapshot().native).toMatchObject({ nativeThreadId: TID, account: SID2 });
  // A rollout replaced by a symlink is not read; the cursor stays.
  const cursor = t.mirror.store(TMUX.id).mirrorCursor();
  rmSync(account.file(TID));
  symlinkSync("/etc/hosts", account.file(TID));
  await t.mirror.refresh(TMUX.id);
  expect(t.logs.some((l) => l.includes("could not be read"))).toBe(true);
  expect(t.mirror.store(TMUX.id).mirrorCursor()).toBe(cursor);
});

test.skipIf(!Bun.which("python3"))("a Codex turn left open by a process that died ends when another process (pid and start) takes the thread", async () => {
  const c = codexHome();
  const pane: Pane = { sid: null, agent: "codex", codexHome: c.home, codexOpen: [TID] };
  const t = setup(pane);
  c.write(TID, [ev({ type: "task_started", turn_id: "a1" }), userMsg("u1", "Killed mid-turn")]);
  t.hook(TID);
  await t.mirror.refresh(TMUX.id);
  expect(t.mirror.info(TMUX.id)).toMatchObject({ activity: "busy" });
  pane.start = "888"; // `codex resume` of the same thread in a new process that got the same pid
  t.hook(TID);
  await t.mirror.refresh(TMUX.id);
  expect(t.mirror.info(TMUX.id)).toMatchObject({ activity: "idle" });
  expect(t.mirror.store(TMUX.id).snapshot().runs.map((r) => r.status)).toEqual(["interrupted"]);
});

test.skipIf(!Bun.which("python3"))("a long Codex backlog is read a few chunks per refresh", async () => {
  const c = codexHome();
  const t = setup({ sid: null, agent: "codex", codexHome: c.home, codexOpen: [TID] });
  const filler = JSON.stringify({ type: "response_item", payload: { type: "reasoning", summary: [], encrypted_content: "r".repeat(100_000) } });
  c.write(TID, [userMsg("u1", "Start"), ...Array(Math.ceil((CODEX_TICK_CHUNKS + 1) * CODEX_CHUNK_BYTES / filler.length)).fill(filler), userMsg("u2", "End")]);
  t.hook(TID);
  await t.mirror.refresh(TMUX.id);
  expect(t.calls.filter((x) => x.cmd[3] === MIRROR_CODEX_READ)).toHaveLength(CODEX_TICK_CHUNKS);
  expect(t.mirror.info(TMUX.id)).toMatchObject({ state: "live", conversationId: TID });
  expect(items(t.mirror).at(-1)).toBe("user: Start");
  await t.mirror.refresh(TMUX.id);
  expect(items(t.mirror).at(-1)).toBe("user: End");
}, 20_000);

// The last read before an end has no next refresh: it reads a backlog to its end, within a time cap.
test.skipIf(!Bun.which("python3"))("the last read before an end reads a long Codex backlog to its end, or says it is cut short", async () => {
  for (const [finalReadMs, truncated, last] of [[60_000, false, "user: End"], [0, true, "user: Start"]] as const) {
    const c = codexHome();
    const t = setup({ sid: null, agent: "codex", codexHome: c.home, codexOpen: [TID] }, () => true, { finalReadMs });
    const filler = JSON.stringify({ type: "response_item", payload: { type: "reasoning", summary: [], encrypted_content: "r".repeat(100_000) } });
    c.write(TID, [userMsg("u1", "Start"), ...Array(Math.ceil((CODEX_TICK_CHUNKS + 1) * CODEX_CHUNK_BYTES / filler.length)).fill(filler), userMsg("u2", "End")]);
    t.hook(TID);
    expect(await t.mirror.finalRefresh(TMUX.id)).toEqual({ truncated });
    const reads = t.calls.filter((x) => x.cmd[3] === MIRROR_CODEX_READ).length;
    if (truncated) expect(reads).toBe(1); else expect(reads).toBeGreaterThan(CODEX_TICK_CHUNKS);
    t.mirror.release(TMUX.id);
    const store = ThreadStore.open(t.root, TMUX.id, { dir: "_mirrors" });
    cleanups.push(() => store.close());
    expect(store.snapshot().items.map((i) => `${i.kind}: ${i.text}`).at(-1)).toBe(last);
    expect(t.logs.some((l) => l.includes("cut short"))).toBe(truncated);
  }
}, 30_000);

test.skipIf(!Bun.which("python3"))("MIRROR_LOCATE reports a codex process's CODEX_HOME, start and the main rollouts it has open", () => {
  const c = fakeContainer({ status: "idle", agent: "codex" });
  const fds = join(c.dir, "proc", "20", "fd");
  mkdirSync(fds);
  const rollouts = join(c.dir, "rollouts");
  mkdirSync(rollouts);
  const meta = (source: unknown) => `${JSON.stringify({ type: "session_meta", payload: { id: "x", source } })}\n`;
  for (const [fd, thread, content] of [["7", TID, meta("cli")], ["8", TID2, meta({ subagent: { thread_spawn: { parent_thread_id: TID } } })], ["9", TID3, "not json\n"], ["11", "01aaaaaa-0000-7000-8000-000000000004", `${"[".repeat(100_000)}\n`]] as const) {
    const file = join(rollouts, `rollout-2026-01-01T00-00-00-${thread}.jsonl`);
    writeFileSync(file, content);
    symlinkSync(file, join(fds, fd));
  }
  symlinkSync("/dev/null", join(fds, "10"));
  const raw = JSON.parse(c.run(MIRROR_LOCATE, ["main"]).out) as { codex: Record<string, { home: string; open: string[] }> };
  // A subagent's rollout and one whose session_meta cannot be read (even one nested too deep to parse) are not candidates.
  expect(raw.codex["20"]).toEqual({ home: join(c.dir, "home", ".codex"), open: [TID] });
});

test("the Codex fixture maps onto user, assistant, tool and notice items, a steer into a run of its own; reasoning and model input are dropped", () => {
  const snap = renderCodex(codexLines());
  expect(snap.items.map(brief)).toEqual([
    "user: List the files",
    "assistant: I'll list them.",
    "tool exec done: README.md\nsrc",
    "user: Also count them",
    "tool view_image done: Viewed\n[image]",
    "assistant: Two entries.",
    "user: What is in this screenshot?\n[image]",
    "notice: Conversation compacted",
    "assistant: The background task finished.",
    "user: Use the other model",
    "notice: The model is not available.",
  ]);
  expect(snap.runs.map((r) => [r.origin, r.status])).toEqual([
    ["user", "completed"], ["user", "completed"], ["user", "interrupted"], ["agent", "completed"], ["user", "failed"],
  ]);
  expect(snap.items.find((i) => i.tool === "view_image")!.input).toEqual({ path: "a.png" });
  expect(snap.seen).toEqual(["List the files", "Also count them", "What is in this screenshot?", "Use the other model"]);
  const json = JSON.stringify(snap);
  for (const hidden of ["private reasoning", "developer instructions", "environment_context", "Summary: earlier work", "base instructions"]) expect(json).not.toContain(hidden);
  // Line by line gives the same thread.
  const parts = renderCodex(codexLines(), 1);
  expect(parts.items.map(brief)).toEqual(snap.items.map(brief));
  expect(parts.runs.map((r) => r.status)).toEqual(snap.runs.map((r) => r.status));
});

test("older Codex rollouts: a user_message event is the prompt, and a failed turn without a run is a notice", () => {
  const snap = renderCodex([
    ev({ type: "task_started", turn_id: "o1" }),
    ev({ type: "user_message", message: "Old style", images: ["data:x"] }),
    JSON.stringify({ type: "response_item", payload: { type: "function_call", call_id: "c1", name: "shell", arguments: "not json" } }),
    JSON.stringify({ type: "response_item", payload: { type: "function_call_output", call_id: "c1", output: { content: "out", success: false } } }),
    ev({ type: "task_complete", turn_id: "o1" }),
    ev({ type: "task_started", turn_id: "o2" }),
    ev({ type: "task_complete", turn_id: "o2", error: { message: "Quota exceeded." } }),
  ]);
  expect(snap.items.map(brief)).toEqual(["user: Old style\n[image]", "tool shell done error: out", "notice: Quota exceeded."]);
  expect(snap.items.find((i) => i.kind === "tool")!.input).toBe("not json");
  expect(snap.seen).toEqual(["Old style"]);
});

test.skipIf(!Bun.which("python3"))("MIRROR_CODEX_READ reads the thread's rollout in complete lines within its budget", () => {
  const c = codexHome();
  const read = (thread: string, cur: object, budget = 1000, cap = 100) => {
    const r = Bun.spawnSync(["python3", "-I", "-c", MIRROR_CODEX_READ, c.home, thread, JSON.stringify(cur), String(budget), String(cap)]);
    return JSON.parse(r.stdout.toString()) as { id: string | null; next: number; size: number; skipped: number; rewritten: boolean; lines: string[]; headLen: number; headHash: string; ino: number };
  };
  expect(read(TID, {}).id).toBeNull();
  const bigOutput = JSON.stringify({ type: "response_item", payload: { type: "function_call_output", call_id: "call-9", output: "o".repeat(150) } });
  writeFileSync(c.file(TID2), `{"a":1}\n${"y".repeat(150)}\n${bigOutput}\n{"b":2}\n{"partial"`);
  const first = read(TID2, {}, 5);
  // A budget smaller than one line still returns that line.
  expect([first.id, first.lines, first.skipped]).toEqual([TID2, ['{"a":1}'], 0]);
  const cur = { sid: TID2, offset: first.next, ino: first.ino, headLen: first.headLen, headHash: first.headHash, home: c.home };
  const rest = read(TID2, cur);
  // Lines over the cap are skipped unread: in their place a placeholder, or a stub output ending the tool.
  expect([rest.skipped, rest.rewritten]).toEqual([2, false]);
  expect(rest.lines.map((l) => JSON.parse(l))).toEqual([
    {}, { type: "response_item", payload: { type: "function_call_output", call_id: "call-9", output: "(output too large to show)" } }, { b: 2 },
  ]);
  // The unfinished last line stays for the next read.
  expect(rest.next).toBe(rest.size - '{"partial"'.length);
  // Another thread starts from 0; a changed head is a rewrite; another inode in another home is not.
  expect(read(TID2, { ...cur, sid: TID }).lines[0]).toBe('{"a":1}');
  expect(read(TID2, { ...cur, ino: 1, home: "/elsewhere" }).rewritten).toBe(false);
  expect(read(TID2, { ...cur, ino: 1 }).rewritten).toBe(true);
  writeFileSync(c.file(TID2), `{"c":3}\n${"z".repeat(40)}\n`);
  const again = read(TID2, { ...cur, offset: 8 });
  expect([again.rewritten, again.lines[0]]).toEqual([true, '{"c":3}']);
  // Two rollouts of one thread: no thread.
  mkdirSync(join(c.home, "sessions", "2026", "01", "02"));
  writeFileSync(join(c.home, "sessions", "2026", "01", "02", `rollout-2026-01-02T00-00-00-${TID2}.jsonl`), "{}\n");
  expect(read(TID2, {}).id).toBeNull();
  // A home reached through a symlink is not read at all.
  const link = join(realpathSync(tmp("mirror-codex-link-")), "home");
  symlinkSync(c.home, link);
  const viaLink = Bun.spawnSync(["python3", "-I", "-c", MIRROR_CODEX_READ, link, TID2, "{}", "1000", "100"]);
  expect([viaLink.exitCode, viaLink.stdout.toString()]).toEqual([1, ""]);
});

test.skipIf(!Bun.which("python3"))("MIRROR_CODEX_READ stubs a tool call over the line cap, so its tool starts", () => {
  const c = codexHome();
  const call = JSON.stringify({ type: "response_item", payload: { type: "custom_tool_call", call_id: "call-7", name: "apply_patch", input: "p".repeat(300) } });
  writeFileSync(c.file(TID), `${call}\n`);
  const r = Bun.spawnSync(["python3", "-I", "-c", MIRROR_CODEX_READ, c.home, TID, "{}", "1000", "100"]);
  const lines = (JSON.parse(r.stdout.toString()) as { lines: string[] }).lines;
  const mapped = mapCodexLines(lines, newCodexMapState(), TID, 0).events.map((e) => e.event);
  expect(mapped).toContainEqual(expect.objectContaining({ type: "tool.started", itemId: "call-7", tool: "apply_patch", input: "(input too large to show)" }));
  // A function_call writes its call_id after the arguments; a nested item inside another line is no tool.
  const fn = JSON.stringify({ timestamp: "t", type: "response_item", payload: { type: "function_call", name: "shell", arguments: "a".repeat(300), call_id: "call-8" } });
  const nested = JSON.stringify({ type: "compacted", payload: { replacement_history: [{ type: "response_item", payload: { type: "function_call", call_id: "call-x", name: "n" } }], pad: "q".repeat(300) } });
  writeFileSync(c.file(TID), `${fn}\n${nested}\n`);
  const r2 = Bun.spawnSync(["python3", "-I", "-c", MIRROR_CODEX_READ, c.home, TID, "{}", "1000", "100"]);
  const events = mapCodexLines((JSON.parse(r2.stdout.toString()) as { lines: string[] }).lines, newCodexMapState(), TID, 0).events.map((e) => e.event);
  expect(events.filter((e) => e.type === "tool.started")).toEqual([expect.objectContaining({ itemId: "call-8", tool: "shell" })]);
});

test("a Codex prompt carried by both user_message and UserMessage shows once; a repeated prompt in one type shows twice", () => {
  const snap = renderCodex([
    ev({ type: "task_started", turn_id: "d1" }),
    ev({ type: "user_message", message: "Same prompt" }),
    userMsg("u1", "Same prompt"),
    ev({ type: "task_complete", turn_id: "d1" }),
    ev({ type: "task_started", turn_id: "d2" }),
    userMsg("u2", "Again"),
    userMsg("u3", "Again"),
    ev({ type: "task_complete", turn_id: "d2" }),
  ]);
  expect(snap.items.map(brief)).toEqual(["user: Same prompt", "user: Again", "user: Again"]);
  expect(snap.seen).toEqual(["Same prompt", "Again", "Again"]);
});
