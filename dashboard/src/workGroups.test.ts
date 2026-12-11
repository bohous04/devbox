import { expect, test } from "bun:test";
import type { RunRow, ThreadItem } from "../../shared/thread";
import cases from "../../shared/fixtures/housekeeping-notices.json";
import { type ThreadRow, opensTurn, rowKey, runningTool, shortDuration, threadRows, toolLabel, toolsLabel, workLabel, workSummary } from "./workGroups";

let seq = 0;
const item = (runId: string | null, kind: ThreadItem["kind"], extra: Partial<ThreadItem> = {}): ThreadItem =>
  ({ seq: ++seq, runId, itemId: `i${seq}`, kind, text: kind === "tool" ? "" : `${kind} ${seq}`, status: "done", ts: seq, ...extra });
const run = (runId: string, status: RunRow["status"], startedAt: number | null = 1_000, endedAt: number | null = 135_000): RunRow =>
  ({ runId, origin: "user", status, harness: "claude", nativeThreadId: null, model: null, queuedAt: null, startedAt, endedAt, endedSeq: null, usage: null, error: null });
const shape = (rows: ReturnType<typeof threadRows>) =>
  rows.map((r) => (r.type === "item" ? r.item.kind : `${r.type}[${r.items.map((i) => i.kind).join(",")}]`));

test("threadRows: a finished run folds its tools and interim prose; the answer, user message and notices stay", () => {
  const items = [
    item("a", "user"), item("a", "assistant"), item("a", "tool"), item(null, "notice"), item("a", "tool"),
    item("a", "assistant"), item("a", "tool"), item("a", "assistant"),
  ];
  const rows = threadRows(items, [run("a", "completed")]);
  expect(shape(rows)).toEqual(["user", "work[assistant,tool,tool,assistant,tool]", "notice", "assistant"]);
  expect(rows[3]).toEqual({ type: "item", item: items[7], answer: true });
  expect(rows[1]).toMatchObject({ status: "completed", durationMs: 134_000 });
});

test("threadRows: a running run, a run without tools and requests do not fold", () => {
  const items = [
    item("a", "user"), item("a", "tool"), item("a", "assistant"),
    item("b", "user"), item("b", "assistant"), item("b", "assistant"),
    item("c", "user"), item("c", "tool"), item("c", "request"), item("c", "assistant"),
  ];
  const rows = threadRows(items, [run("a", "running", 1, null), run("b", "completed"), run("c", "completed")]);
  expect(shape(rows)).toEqual(["user", "tools[tool]", "assistant", "user", "assistant", "assistant", "user", "work[tool]", "request", "assistant"]);
  // Only a finished run's last message is its answer.
  expect(rows.map((r) => r.type === "item" && r.answer === true)).toEqual([false, false, false, false, false, true, false, false, false, true]);
});

test("threadRows: a running run folds each stretch of tool calls; its prose, requests and notices stay apart", () => {
  const items = [
    item("a", "user"), item("a", "tool"), item("a", "tool"), item("a", "tool"), item("a", "assistant"),
    item("a", "tool"), item("a", "request"), item("a", "tool"), item(null, "notice"), item("a", "tool", { status: "streaming" }),
  ];
  const rows = threadRows(items, [run("a", "running", 1, null)]);
  expect(shape(rows)).toEqual(["user", "tools[tool,tool,tool]", "assistant", "tools[tool]", "request", "tools[tool]", "notice", "tools[tool]"]);
  // Keyed by its first call: a call added at its end keeps the fold (and whether it is open).
  expect(rows[1]).toMatchObject({ type: "tools", key: `tools:${rowKey(items[1]!)}` });
  const more = threadRows([...items.slice(0, 4), item("a", "tool")], [run("a", "running", 1, null)]);
  expect(more[1]).toMatchObject({ type: "tools", key: `tools:${rowKey(items[1]!)}` });
  expect(more[1]?.type === "tools" && more[1].items).toHaveLength(4);
});

test("toolsLabel", () => {
  expect(toolsLabel(1)).toBe("Used 1 tool");
  expect(toolsLabel(15)).toBe("Used 15 tools");
});

test("threadRows: a run with tools and no answer folds everything; unknown duration is null", () => {
  const rows = threadRows([item("a", "user"), item("a", "tool")], [run("a", "interrupted", null, null)]);
  expect(shape(rows)).toEqual(["user", "work[tool]"]);
  expect(rows[1]).toMatchObject({ status: "interrupted", durationMs: null });
});

test("workLabel and shortDuration", () => {
  expect(shortDuration(44_600)).toBe("45s");
  expect(shortDuration(134_000)).toBe("2m 14s");
  expect(shortDuration(3_900_000)).toBe("1h 5m");
  expect(workLabel("completed", 134_000)).toBe("Worked for 2m 14s");
  expect(workLabel("interrupted", 5_000)).toBe("Stopped after 5s");
  expect(workLabel("failed", null)).toBe("Failed");
});

test("runningTool: the call a fold is on now, in the present tense; none when nothing runs", () => {
  const done = item("a", "tool", { tool: "Read", input: { file_path: "/w/a.md" } });
  expect(runningTool([done])).toBeNull();
  expect(runningTool([done, item("a", "tool", { tool: "Bash", input: { command: "bun test\nmore" }, status: "streaming" })]))
    .toEqual({ kind: "command", verb: "Running", target: "bun test", code: true });
  expect(runningTool([item("a", "tool", { tool: "Grep", input: { pattern: "TODO" }, status: "streaming" })])).toMatchObject({ verb: "Searching for", target: "TODO" });
  expect(runningTool([item("a", "tool", { tool: "Edit", input: { file_path: "/w/q.ts" }, status: "streaming" })])).toMatchObject({ verb: "Editing", target: "q.ts" });
  // An MCP tool has no tense: it keeps its own name, without its raw input.
  expect(runningTool([item("a", "tool", { tool: "mcp__docs__search", input: { q: "x" }, status: "streaming" })])).toMatchObject({ verb: "docs · search", target: "" });
  // Two at once (parallel calls): the later one.
  expect(runningTool([item("a", "tool", { tool: "Read", input: { file_path: "/w/a.md" }, status: "streaming" }),
    item("a", "tool", { tool: "Bash", input: { command: "ls" }, status: "streaming" })])).toMatchObject({ verb: "Running", target: "ls" });
});

test("runningTool: every verb toolLabel knows has a present tense", () => {
  const tools = ["Bash", "BashOutput", "command", "execute", "Read", "read", "Edit", "MultiEdit", "NotebookEdit", "Write", "fileChange",
    "edit", "delete", "move", "Grep", "Glob", "search", "WebFetch", "fetch", "WebSearch", "Task", "Agent", "TodoWrite", "update_plan"];
  for (const tool of tools) {
    const past = toolLabel(tool, {}).verb;
    expect({ tool, verb: runningTool([item("a", "tool", { tool, input: {}, status: "streaming" })])?.verb }).not.toEqual({ tool, verb: past });
  }
});

test("toolLabel: Claude, Codex, ACP and MCP tools", () => {
  expect(toolLabel("Bash", { command: "bun test\necho done", description: "x" })).toEqual({ kind: "command", verb: "Ran", target: "bun test", code: true });
  expect(toolLabel("Edit", { file_path: "/w/src/queue.ts" })).toEqual({ kind: "edit", verb: "Edited", target: "queue.ts", code: false });
  expect(toolLabel("Read", { file_path: "/w/a.md" })).toMatchObject({ verb: "Read", target: "a.md" });
  expect(toolLabel("Grep", { pattern: "TODO" })).toMatchObject({ kind: "search", target: "TODO", code: true });
  expect(toolLabel("WebFetch", { url: "https://example.com/x" })).toMatchObject({ verb: "Fetched", target: "example.com" });
  expect(toolLabel("command", "ls -la")).toMatchObject({ kind: "command", target: "ls -la" });
  expect(toolLabel("fileChange", [{ path: "a/b.ts" }, { path: "c.ts" }])).toMatchObject({ kind: "edit", target: "2 files" });
  expect(toolLabel("execute", { title: "npm test", rawInput: {} })).toMatchObject({ kind: "command", target: "npm test" });
  expect(toolLabel("mcp__plane__list_projects", { limit: 5 })).toEqual({ kind: "other", verb: "plane · list_projects", target: '{"limit":5}', code: true });
  expect(toolLabel(undefined, undefined)).toEqual({ kind: "other", verb: "(unknown)", target: "", code: true });
  // Codex's plan updates, as the bridge reports them.
  expect(toolLabel("update_plan", { explanation: null, plan: [] })).toEqual({ kind: "other", verb: "Updated the plan", target: "", code: false });
});

test("workSummary counts tool kinds", () => {
  const items = [
    item("a", "tool", { tool: "Bash", input: { command: "a" } }), item("a", "tool", { tool: "Bash", input: { command: "b" }, isError: true }),
    item("a", "tool", { tool: "Edit", input: { file_path: "x" } }), item("a", "assistant"), item("a", "tool", { tool: "TodoWrite", input: {} }),
  ];
  expect(workSummary(items)).toBe("2 commands · 1 edit · 1 other tool");
});

test("threadRows: bridge housekeeping (restarts, an older bridge) stays out of the thread; other notices stay", () => {
  // shared/fixtures/housekeeping-notices.json: the Apple apps hide the same lines (ThreadStoreTests).
  const notices = [...cases.hidden, ...cases.shown].map((text) => item(null, "notice", { text }));
  const shown = threadRows(notices, []).map((r) => (r.type === "item" ? r.item.text : ""));
  expect(shown).toEqual(cases.shown);
});

test("opensTurn: a prompt after another row, not the first and not right after a notice", () => {
  const it = (seq: number, kind: ThreadItem["kind"]): ThreadRow => ({ type: "item", item: { seq, runId: null, itemId: String(seq), kind, text: "", status: "done", ts: seq } as ThreadItem });
  const rows = [it(1, "user"), it(2, "assistant"), it(3, "user"), it(4, "notice"), it(5, "user")];
  expect(rows.map((_, i) => opensTurn(rows, i))).toEqual([false, false, true, false, false]);
});

test("threadRows: a run only partly loaded folds its tools by stretch, not whole; the others still fold", () => {
  const items = [item("a", "tool"), item("a", "tool"), item("a", "assistant"), item("b", "user"), item("b", "tool"), item("b", "assistant")];
  const rows = threadRows(items, [run("a", "completed"), run("b", "completed")], "a");
  expect(shape(rows)).toEqual(["tools[tool,tool]", "assistant", "user", "work[tool]", "assistant"]);
});
