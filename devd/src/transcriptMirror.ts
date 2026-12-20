// The Chat view of a tmux session: its `main` pane's Claude Code transcript or Codex rollout (codexMirror.ts), mapped
// onto the chat thread's item model, and a composer that types into the pane.
//
// Where the transcript is: a VPS session container mounts devd's `<root>/_claude-projects/<session id>` as
// `/home/dev/.claude/projects/-workspace` (sessions.ts), and every account profile's `projects` resolves into it, so
// devd reads `<sid>.jsonl` from that host directory. Which `<sid>`: Claude keeps `<config dir>/sessions/<pid>.json`
// with the conversation the process is on right now (it follows /resume and /clear — /clear verified on 2.1.325) and
// its own status (idle/busy/waiting); `procStart` rules out a file of another process with the same pid (the
// directory is shared by all containers). One `docker exec` per poll reads that, plus the pane's process tree.
//
// A Mac session (host "mac") runs in a tmux pane on the owner's Mac: the listener runs the pane probe and reads the
// transcript there (MacMirrorOps), devd names only the session, account and conversation.
//
// The mapped events go into a ThreadStore of its own (`_mirrors/<id>.sqlite`), so the snapshot, paging and SSE replay
// work exactly like a chat thread's. Polling runs only while a client watches (SSE) and on the session's hook events.
// Transcript content never goes to logs.
import { closeSync, constants as C, existsSync, fstatSync, lstatSync, openSync, readdirSync } from "node:fs";
import { join } from "node:path";
import type { AgentCommand } from "../../shared/commands";
import { MAX_AGENT_IMAGE_BYTES, sniffImage, THREAD_IMAGE_TYPES, type MacTranscriptRequest, type MacTypeRequest, type MacTypeResult } from "../../shared/macHost";
import type { MirrorGoal, MirrorInfo, MirrorSendError } from "../../shared/mirror";
import { MIRROR_ANSWER, MIRROR_LOCATE, MIRROR_SEND } from "../../shared/mirrorProbes";
import { codexTitleThread, locateFrom as locateAmong, type PaneAgent } from "../../shared/paneAgent";
import type { BridgeEvent, LoggedEvent, PendingRequest } from "../../shared/thread";
import { CHUNK_BYTES, HEAD_BYTES, headHash, LINE_CAP, readChunk, rewritten, type Chunk } from "../../shared/transcriptChunk";
import { AGENT_RUNTIMES, AGENTS } from "./agents";
import { CODEX_PROFILE_ROOT } from "./codexAccountProfiles";
import { CODEX_CHUNK_BYTES, CODEX_LINE_CAP, codexReadFrom, mapCodexLines, MIRROR_CODEX_READ, newCodexMapState, parseCodexRead, type CodexMapState, type CodexRead } from "./codexMirror";
import type { AgentLiveSnapshot } from "./agentEvents";
import type { ExecResult } from "./ccUpkeep";
import { getSession, type SessionRow } from "./db";
import type { EventBus } from "./eventBus";
import { ListenerError } from "./listener";
import { isMacSession } from "./macGate";
import { MacUnavailableError } from "./macHost";
import { sessionWorkdir } from "./tree";
import { withDir } from "./noFollowFs";
import { storedRuntime } from "./sessions";
import { ThreadStore } from "./threadStore";

/** The pane the Chat view mirrors: the one the session page's Terminal tab opens. */
export const MIRROR_PANE = "main";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
export const POLL_MS = 2_000;
/** A sent message that has not shown up in the transcript by then gets a warn notice. */
export const SEEN_TIMEOUT_MS = 15_000;
const OUTPUT_CHARS = 16 * 1024;
const INPUT_STRING_CHARS = 4_000;
export const MAX_MESSAGE_CHARS = 100_000;

// The in-container probes live in shared/ with the Mac ones the listener runs.
export { MIRROR_ANSWER, MIRROR_LOCATE, MIRROR_SEND };
// The pane probe's parser lives in shared/, where the Mac listener's account switch reads the probe with it too.
export { codexTitleThread, type PaneAgent };
// The chunk read lives in shared/, where the listener reads a Mac session's transcript with it too.
export { CHUNK_BYTES, LINE_CAP, readChunk, type Chunk };

/** null when the output is not what MIRROR_LOCATE prints. */
export function parseLocate(stdout: string): PaneAgent | null {
  let raw: unknown;
  try { raw = JSON.parse(stdout); } catch { return null; }
  return locateFrom(raw, codexHomeAllowed);
}

/** On the Mac a Codex pane's `home` is its account id (the listener's probe names the session's account). */
const MAC_ACCOUNT_ID = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

/** null when `raw` is not what MIRROR_LOCATE (or MAC_MIRROR_LOCATE) prints. A Codex `home` that `homeOk` refuses is
 *  never read (null). Every devd agent runtime counts as the pane's agent. */
export function locateFrom(raw: unknown, homeOk: (home: string) => boolean): PaneAgent | null {
  return locateAmong(raw, homeOk, AGENT_RUNTIMES);
}

/** The Codex account (as `co` names it) whose home `home` is; `home` is one codexHomeAllowed accepts. */
function codexAccountOf(home: string): string {
  return home === "/home/dev/.codex" ? "default" : home.slice(CODEX_PROFILE_ROOT.length + 1);
}

/** The homes a session's codex may read from: the default one or an account profile's (the rule
 *  codexSessionAccounts' accountFromEnvironment applies). Any other CODEX_HOME is the agent's own choice and not read. */
export function codexHomeAllowed(home: string): boolean {
  if (home === "/home/dev/.codex") return true;
  return home.startsWith(`${CODEX_PROFILE_ROOT}/`) && UUID.test(home.slice(CODEX_PROFILE_ROOT.length + 1));
}

const runtimeLabel = (runtime: string): string => Object.values(AGENTS).find((a) => a.runtime === runtime)?.label ?? runtime;

// ── Mapping Claude's transcript onto thread events ───────────────────────────────────

export interface MapState {
  /** The run (one per prompt) still in progress; null between turns. */
  openRun: string | null;
  /** The newest run, for tool results arriving after their run was closed. */
  lastRun: string | null;
  /** AskUserQuestion calls whose result has not come yet: tool use id → its questions, in order. Each question is an
   *  open request `<tool use id>:<index>` (the agent bridge's ids for the same tool), answered from the chat
   *  (TranscriptMirror.answer) or in the terminal. Absent in a cursor saved before it. */
  questions?: Record<string, string[]>;
  /** Claude's message queue as its `queue-operation` entries leave it, oldest first: what was typed while it worked
   *  and is not in the conversation yet (null: an entry without content). Missing in cursors saved before it. */
  queue?: (string | null)[];
  /** The skills Claude listed to itself (`skill_listing` attachments), for the composer's `/` menu. Missing in cursors
   *  saved before it. */
  skills?: AgentCommand[];
  /** The goal Claude works toward (`/goal`), as its `goal_status` attachments leave it; null once met, given up or
   *  cleared. Missing in cursors saved before it: a goal set earlier shows from Claude's next check of it. */
  goal?: MirrorGoal | null;
}

/** One of Claude Code's own commands. `terminal`: what it answers shows only in the terminal (a panel, a chart) —
 *  "always", or "bare" when it is sent without arguments; the chat then opens the terminal (send()'s answer). */
export interface BuiltinCommand extends AgentCommand { terminal?: "always" | "bare" }

/** Claude Code's own commands for the `/` menu of a terminal's Claude (2.1.x): a fixed list, as the transcript names
 *  only skills. Each was run on a live pane (2.1.325): what it does with and without arguments decides `terminal`.
 *  send() takes no other name (see there). */
export const CLAUDE_BUILTIN_COMMANDS: BuiltinCommand[] = [
  { name: "clear", description: "Clear the conversation and start a new one" },
  { name: "compact", description: "Clear the conversation but keep a summary in context", hint: "[instructions]" },
  { name: "goal", description: "Keep working until a condition is met", hint: "<condition> | clear", terminal: "bare" },
  { name: "plan", description: "Turn plan mode on" },
  { name: "effort", description: "Set the effort level", hint: "<low|medium|high|xhigh|max>", terminal: "bare" },
  { name: "rename", description: "Rename the conversation", hint: "[name]" },
  { name: "model", description: "Set the model", hint: "<model>", terminal: "bare" },
  { name: "recap", description: "Recap the session in one line" },
  { name: "init", description: "Write a CLAUDE.md for the codebase" },
  { name: "review", description: "Review a pull request" },
  { name: "security-review", description: "Security review of the pending changes" },
  ...([
    ["context", "Show the context usage"],
    ["status", "Show the version, model, account and connections"],
    ["usage", "Show the plan usage and the session's cost"],
    ["mcp", "Manage the MCP servers"],
    ["config", "Open the settings"],
    ["memory", "Edit the CLAUDE.md files and the memory settings"],
    ["permissions", "Manage the tool permission rules"],
    ["tasks", "Show what runs in the background"],
    ["resume", "Resume another conversation"],
    ["export", "Export the conversation"],
    ["help", "Show the help"],
  ] as const).map(([name, description]): BuiltinCommand => ({ name, description: `${description} (opens the terminal)`, terminal: "always" })),
];

/** The same as the `/` menu gets them (MirrorInfo.commands). */
export const CLAUDE_MENU_COMMANDS: AgentCommand[] = CLAUDE_BUILTIN_COMMANDS.map(({ terminal: _, ...c }) => c);

/** The skills of a `skill_listing` attachment: its `names`, each described by its "- name: description" line. */
function listedSkills(a: { names?: unknown; content?: unknown }): AgentCommand[] {
  const described = new Map<string, string>();
  for (const line of typeof a.content === "string" ? a.content.split("\n") : []) {
    const m = /^- (\S+?): (.+)$/.exec(line);
    if (m) described.set(m[1]!, m[2]!.length > 160 ? `${m[2]!.slice(0, 159)}…` : m[2]!);
  }
  return (Array.isArray(a.names) ? a.names : []).filter((n): n is string => typeof n === "string" && /^[^\s/]\S*$/.test(n))
    .map((name) => (described.has(name) ? { name, description: described.get(name)! } : { name }));
}

/** Entries kept in MapState.queue: an operation the mapper misses must not grow it without end. */
const QUEUE_CAP = 50;

/** A queued entry Claude made itself: a notification, another agent's or session's message (`<agent-message …>`,
 *  `<cross-session-message …>`), a hook's output. All of them start with a tag; what the user types does not. */
const QUEUED_BOOKKEEPING = /^<[a-z][\w-]*[\s>]/;

/** The queue's messages a client shows as queued: what the user typed, not Claude's own notifications. */
export function queuedTexts(st: MapState): string[] {
  return (st.queue ?? []).filter((t): t is string => t !== null && t.trim() !== "" && !QUEUED_BOOKKEEPING.test(t));
}

/** A message Claude recorded in the conversation is out of its queue, whatever the queue operations said (a missed
 *  or reordered one must not leave it shown as queued). */
function dropQueued(st: MapState, text: string) {
  const i = (st.queue ?? []).indexOf(text);
  if (i >= 0) st.queue!.splice(i, 1);
}

/** A user entry's text and how many images it holds (`content`: a string or Claude's content blocks). */
function userContent(content: unknown): { text: string; images: number; blocks: Block[] } {
  const blocks: Block[] = typeof content === "string" ? [{ type: "text", text: content }] : Array.isArray(content) ? content : [];
  const texts = blocks.filter((b) => b?.type === "text" && typeof b.text === "string").map((b) => b.text as string);
  return { text: unwrapPasted(texts.join("\n")), images: blocks.filter((b) => b?.type === "image").length, blocks };
}

/** A user message as the thread shows it: its text, then a line per image. */
function shownUser(text: string, images: number): string {
  return images > 0 ? [text, ...Array(images).fill("[image]")].filter(Boolean).join("\n") : text;
}

export interface Mapped {
  events: { ts: number; event: BridgeEvent }[];
  /** User prompts and queued messages this chunk recorded, for confirming sent messages. */
  seen: string[];
}

/** Content Claude wraps in these tags is its own bookkeeping, not something the user typed (older versions mark
 *  prompts only this way; newer ones also set `origin.kind`). */
const BOOKKEEPING = /^<(command-message|command-args|local-command-stdout|local-command-stderr|local-command-caveat|bash-input|bash-stdout|bash-stderr|task-notification|system-reminder|user-prompt-submit-hook)>/;
// A skill's entry names its message first.
const COMMAND = /^(?:<command-message>[^<]*<\/command-message>\s*)?<command-name>\s*([^<\s]{1,80})\s*<\/command-name>/;
const COMMAND_OUTPUT = /^<local-command-stdout>([\s\S]*?)<\/local-command-stdout>\s*$/;
// Colors and the like (CSI), and a link's wrapping (OSC).
const ANSI = /\u001b\[[0-9;?]*[ -/]*[@-~]|\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/g;
/** Characters of a command's answer or of the reason a goal was given up that a notice shows. */
const NOTICE_CHARS = 300;

const clipNotice = (text: string) => (text.length > NOTICE_CHARS ? `${text.slice(0, NOTICE_CHARS - 1)}…` : text);

/** What a command's entry shows (Claude records one as a user entry or as a `local_command` system entry, by the
 *  command): "Ran /name" for the command, and what it answered when that is one line ("Session renamed to: x"). A
 *  longer answer (/context's chart, a goal's whole condition) is the terminal's, and null; so is none, which Claude
 *  writes as "(no content)". undefined: no command's entry. */
function commandNotice(text: string): string | null | undefined {
  const command = COMMAND.exec(text);
  if (command) return `Ran ${command[1]}`;
  const output = COMMAND_OUTPUT.exec(text);
  if (!output) return undefined;
  const answer = output[1]!.replace(ANSI, "").trim();
  return answer === "" || answer === "(no content)" || answer.includes("\n") ? null : clipNotice(answer);
}
const INTERRUPTED = /^\[Request interrupted by user/;
const PASTED = /<pasted_content id="[^"\n]*">\n?|\n?<\/pasted_content id="[^"\n]*">/g;

/** What the user typed: Claude records a pasted text (devd's send pastes) inside `<pasted_content id="…">` tags,
 *  which are its own and no part of the message. */
export function unwrapPasted(text: string): string {
  return text.includes("<pasted_content id=") ? text.replace(PASTED, "").trim() : text;
}

type Block = { type?: unknown; text?: unknown; id?: unknown; name?: unknown; input?: unknown; tool_use_id?: unknown; content?: unknown; is_error?: unknown };

export function clipInput(v: unknown, depth = 0): unknown {
  if (typeof v === "string") return v.length > INPUT_STRING_CHARS ? `${v.slice(0, INPUT_STRING_CHARS)}…` : v;
  if (depth > 6 || v === null || typeof v !== "object") return v;
  if (Array.isArray(v)) return v.map((x) => clipInput(x, depth + 1));
  return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, clipInput(x, depth + 1)]));
}

export function clipOutput(text: string): string {
  return text.length > OUTPUT_CHARS ? `${text.slice(0, OUTPUT_CHARS)}\n… (output clipped)` : text;
}

interface Question { question: string; options?: { label: string; description?: string }[]; multiSelect?: boolean }

/** The questions of an AskUserQuestion call's input; null when it has none or one without its text. */
function askedQuestions(input: unknown): Question[] | null {
  const qs = (input as { questions?: unknown } | null)?.questions;
  if (!Array.isArray(qs) || qs.length === 0) return null;
  const out: Question[] = [];
  for (const q of qs as Record<string, unknown>[]) {
    if (typeof q?.question !== "string" || q.question === "") return null;
    const options = Array.isArray(q.options)
      ? (q.options as Record<string, unknown>[]).filter((o) => typeof o?.label === "string")
        .map((o) => ({ label: o.label as string, ...(typeof o.description === "string" ? { description: o.description } : {}) }))
      : undefined;
    out.push({ question: q.question, ...(options ? { options } : {}), ...(typeof q.multiSelect === "boolean" ? { multiSelect: q.multiSelect } : {}) });
  }
  return out;
}

/** The answer to `question` in an AskUserQuestion result: Claude Code records them in the entry's `toolUseResult`
 *  (not every write of it has them), and says them in the result text as `"<question>"="<answer>"`. null when neither. */
function answerFrom(entry: Record<string, unknown>, text: string, question: string): string | null {
  const recorded = (entry.toolUseResult as { answers?: Record<string, unknown> } | null | undefined)?.answers?.[question];
  if (typeof recorded === "string") return recorded;
  for (const m of text.matchAll(/"((?:[^"\\]|\\.)*)"="((?:[^"\\]|\\.)*)"/g)) if (m[1] === question) return m[2]!;
  return null;
}

function resultText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.map((b: Block) => (b?.type === "text" && typeof b.text === "string" ? b.text : b?.type === "image" ? "[image]" : "")).filter(Boolean).join("\n");
}

/** Maps transcript lines (one JSON entry each) to thread events. Pure: `st` is updated in place and saved with the
 *  cursor. Thinking, subagent (sidechain) and meta entries are dropped, as is every entry type it does not know. */
export function mapClaudeLines(lines: string[], st: MapState, now: number): Mapped {
  const events: Mapped["events"] = [];
  const seen: string[] = [];
  for (const line of lines) {
    let j: Record<string, unknown>;
    try { j = JSON.parse(line); } catch { continue; }
    if (typeof j !== "object" || j === null || j.isSidechain === true) continue;
    const parsed = typeof j.timestamp === "string" ? Date.parse(j.timestamp) : NaN;
    const ts = Number.isFinite(parsed) ? parsed : now;
    const uuid = typeof j.uuid === "string" ? j.uuid : null;
    const push = (event: BridgeEvent) => events.push({ ts, event });
    const endRun = () => {
      if (st.openRun === null) return;
      push({ type: "run.completed", runId: st.openRun, nativeThreadId: typeof j.sessionId === "string" ? j.sessionId : "", usage: null, costUsd: null });
      st.openRun = null;
    };
    const startRun = (runId: string, origin: "user" | "agent") => {
      endRun();
      push({ type: "run.started", runId, origin, nativeThreadId: null, model: null });
      st.openRun = runId;
      st.lastRun = runId;
    };
    const message = j.message as { content?: unknown } | undefined;

    if (j.type === "queue-operation") {
      const q = (st.queue ??= []);
      const content = typeof j.content === "string" ? unwrapPasted(j.content) : null;
      if (j.operation === "enqueue") {
        q.push(content);
        if (q.length > QUEUE_CAP) q.shift();
        if (content !== null) seen.push(content);
      } else if (j.operation === "dequeue") {
        // Claude takes the user's messages ahead of its own notifications, whichever came first.
        const i = q.findIndex((t) => t !== null && !QUEUED_BOOKKEEPING.test(t));
        q.splice(i >= 0 ? i : 0, 1);
      }
      else if (j.operation === "remove") {
        const i = content === null ? 0 : q.indexOf(content);
        if (i >= 0) q.splice(i, 1);
      }
      continue;
    }
    if (j.type === "attachment" && (j.attachment as { type?: unknown } | undefined)?.type === "skill_listing") {
      const a = j.attachment as { isInitial?: unknown; names?: unknown; content?: unknown };
      const listed = listedSkills(a);
      // The first listing is the whole set; later ones add what changed.
      const kept = a.isInitial === true ? [] : (st.skills ?? []).filter((s) => !listed.some((l) => l.name === s.name));
      st.skills = [...kept, ...listed];
      continue;
    }
    // `/goal`: set and cleared by a `sentinel` entry (cleared: `met`), then one per check Claude makes before stopping.
    // Claude repeats the set entry after a compaction: the same condition keeps when it was set. A check sets a goal
    // only for a cursor that never read one (MapState.goal): one still under way when the goal was cleared would bring
    // it back.
    if (j.type === "attachment" && (j.attachment as { type?: unknown } | undefined)?.type === "goal_status") {
      const g = j.attachment as { met?: unknown; failed?: unknown; sentinel?: unknown; condition?: unknown; reason?: unknown };
      if (g.met === true || g.failed === true) {
        const reason = typeof g.reason === "string" && g.reason.trim() !== "" ? `: ${g.reason.trim()}` : "";
        if (g.sentinel !== true) push({ type: "bridge.notice", text: g.failed === true ? clipNotice(`Goal given up${reason}`) : "Goal achieved" });
        st.goal = null;
      } else if (typeof g.condition === "string" && g.condition !== "" && (g.sentinel === true || st.goal === undefined)) {
        if (st.goal?.condition !== g.condition) st.goal = { condition: g.condition, since: ts };
      }
      continue;
    }
    // A message typed while Claude worked and taken into the running turn ("absorbed mid-turn"): the user's prompt,
    // which a run holds one of, so what follows it is a run of its own (codexMirror's steer). With a pasted image its
    // prompt is content blocks, as a user entry's.
    if (j.type === "attachment" && uuid !== null) {
      const a = j.attachment as { type?: unknown; prompt?: unknown; commandMode?: unknown; origin?: { kind?: unknown } } | undefined;
      if (a?.type !== "queued_command" || a.commandMode !== "prompt") continue;
      if (a.origin !== undefined && a.origin?.kind !== "human") continue;
      const { text, images } = userContent(a.prompt);
      if ((text.trim() === "" && images === 0) || BOOKKEEPING.test(text)) continue;
      const runId = `mirror:${uuid}`;
      startRun(runId, "user");
      push({ type: "message.final", runId, itemId: `user:${uuid}`, role: "user", text: shownUser(text, images) });
      dropQueued(st, text);
      seen.push(text);
      continue;
    }
    if (j.type === "system") {
      if (j.subtype === "compact_boundary") push({ type: "bridge.notice", text: "Conversation compacted" });
      else if (j.subtype === "away_summary" && typeof j.content === "string" && j.content.trim() !== "") {
        push({ type: "bridge.notice", text: j.content.trim(), tone: "recap" });
      }
      else if (j.subtype === "local_command" && typeof j.content === "string") {
        const notice = commandNotice(j.content);
        if (notice) push({ type: "bridge.notice", text: notice });
      }
      else if (j.subtype === "stop_hook_summary" || j.subtype === "turn_duration") endRun();
      continue;
    }
    if (j.type === "user" && uuid !== null && message) {
      if (j.isMeta === true || j.isCompactSummary === true) continue;
      const { text, images, blocks } = userContent(message.content);
      let hadResult = false;
      for (const b of blocks) {
        if (b?.type !== "tool_result" || typeof b.tool_use_id !== "string") continue;
        hadResult = true;
        const runId = st.openRun ?? st.lastRun;
        if (runId !== null) push({ type: "tool.finished", runId, itemId: b.tool_use_id, isError: b.is_error === true, output: clipOutput(resultText(b.content)) });
        const asked = st.questions?.[b.tool_use_id];
        if (asked) {
          // Rejected (Esc in the terminal, or the turn interrupted): nothing was answered.
          const text = resultText(b.content);
          asked.forEach((q, i) => push({ type: "request.resolved", requestId: `${b.tool_use_id}:${i}`,
            answer: b.is_error === true ? null : answerFrom(j, text, q), by: b.is_error === true ? "expired" : "user" }));
          delete st.questions![b.tool_use_id];
        }
      }
      if (hadResult) continue;
      if (INTERRUPTED.test(text)) {
        if (st.openRun !== null) push({ type: "run.interrupted", runId: st.openRun });
        st.openRun = null;
        continue;
      }
      const origin = j.origin as { kind?: unknown } | undefined;
      if (origin !== undefined && origin?.kind !== "human") continue;
      const notice = commandNotice(text);
      if (notice) push({ type: "bridge.notice", text: notice });
      if (notice !== undefined || BOOKKEEPING.test(text)) continue;
      if (text.trim() === "" && images === 0) continue;
      const runId = `mirror:${uuid}`;
      startRun(runId, "user");
      push({ type: "message.final", runId, itemId: `user:${uuid}`, role: "user", text: shownUser(text, images) });
      dropQueued(st, text);
      seen.push(text);
      continue;
    }
    if (j.type === "assistant" && uuid !== null && message && Array.isArray(message.content)) {
      (message.content as Block[]).forEach((b, i) => {
        if (b?.type === "text" && typeof b.text === "string" && b.text.trim() !== "") {
          if (st.openRun === null) startRun(`mirror:${uuid}`, "agent");
          push({ type: "message.final", runId: st.openRun!, itemId: `${uuid}:${i}`, role: "assistant", text: b.text });
        } else if (b?.type === "tool_use" && typeof b.id === "string" && typeof b.name === "string") {
          if (st.openRun === null) startRun(`mirror:${uuid}`, "agent");
          push({ type: "tool.started", runId: st.openRun!, itemId: b.id, tool: b.name, input: clipInput(b.input ?? null) });
          const asked = b.name === "AskUserQuestion" && !st.questions?.[b.id] ? askedQuestions(b.input) : null;
          if (asked) {
            asked.forEach((q, i) => push({ type: "request.opened", runId: st.openRun!, requestId: `${b.id}:${i}`, kind: "question", prompt: q.question,
              ...(q.options ? { options: q.options } : {}), ...(q.multiSelect !== undefined ? { multiSelect: q.multiSelect } : {}) }));
            st.questions = { ...st.questions, [b.id]: asked.map((q) => q.question) };
          }
        }
      });
    }
  }
  return { events, seen };
}

// ── The mirror ───────────────────────────────────────────────────────────────────────

export interface Cursor {
  /** Claude's session id, or the Codex thread id. */
  sid: string | null;
  ino: number;
  offset: number;
  headLen: number;
  headHash: string;
  map: MapState | CodexMapState;
  /** Codex: the process that read last (`pid:start`). A turn its predecessor left open (killed mid-turn) never ends
   *  otherwise. */
  proc?: string;
  /** Codex: the home read from (another home is another file of the same thread, so a new inode is no rewrite there). */
  home?: string;
  /** Codex: the account announced in thread.native (the home's), so a session ending holds where its thread is. */
  account?: string;
  /** Codex: codexThread's watch, kept so a devd restart does not take a process it saw before for a first look. */
  watch?: CodexWatch;
}

/** Why an answer to a mirrored question cannot go into the terminal (answer()), besides a MirrorSendError. */
export type MirrorAnswerError = "request-not-open" | "answer-out-of-order" | "answer-unsupported" | "question-not-shown";

/** `status`: the HTTP status the route answers with (409 for a MirrorSendError or a MirrorAnswerError). */
export class MirrorSendRefused extends Error {
  constructor(readonly code: MirrorSendError | MirrorAnswerError | "bad-request" | "unknown-session" | "not-a-tmux-session" | "session-ending", message: string,
    readonly status: 400 | 404 | 409 = code === "bad-request" ? 400 : code === "unknown-session" ? 404 : 409) { super(message); }
}

/** Why an image the agent names cannot be shown (TranscriptMirror.agentImage). */
export class AgentImageError extends Error {
  constructor(readonly status: 400 | 403 | 404 | 413 | 415 | 502, message: string) { super(message); }
}

/** Reads an image the agent names, inside its container: `argv` the path, the byte cap, then the folders it may be in
 *  (resolved, as the path, through any symlink the agent planted). Prints {"data": base64} or {"error": code}; the
 *  bytes' type is devd's check. */
export const MIRROR_IMAGE = String.raw`# MIRROR_IMAGE
import base64, json, os, signal, stat, sys
signal.alarm(8)
path, cap, roots = sys.argv[1], int(sys.argv[2]), sys.argv[3:]
def done(o):
    sys.stdout.write(json.dumps(o))
    sys.exit(0)
inside = lambda p: any(p.startswith(os.path.realpath(r).rstrip("/") + "/") for r in roots)
real = os.path.realpath(path)
if not inside(real):
    done({"error": "outside-session"})
try:
    fd = os.open(real, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
except (FileNotFoundError, NotADirectoryError):
    done({"error": "not-found"})
# A folder on the way swapped for a symlink after the check: what was opened is checked again (Linux's /proc).
if os.path.isdir("/proc/self/fd") and not inside(os.path.realpath("/proc/self/fd/%d" % fd)):
    done({"error": "outside-session"})
st = os.fstat(fd)
if not stat.S_ISREG(st.st_mode):
    done({"error": "not-found"})
if st.st_size > cap:
    done({"error": "too-large"})
data = b""
while len(data) <= cap:
    chunk = os.read(fd, 1 << 20)
    if not chunk:
        break
    data += chunk
if len(data) > cap:
    done({"error": "too-large"})
done({"data": base64.b64encode(data).decode("ascii")})
`;

export const SEND_MESSAGES: Record<MirrorSendError, string> = {
  "agent-not-running": "No agent runs in the terminal; it may have exited. Open the terminal to start it again.",
  "agent-waiting-in-terminal": "The agent is waiting for an answer in the terminal. Answer it there.",
  "terminal-has-draft": "Text is already typed into the terminal's prompt. Send or clear it in the terminal first.",
  "terminal-not-ready": "The terminal is not showing the agent's prompt. Check the terminal.",
  "terminal-scrolled": "The terminal is scrolled back. Return it to the bottom first.",
  "conversation-unknown": "devd could not tell which conversation the agent is on. Use the terminal.",
  "codex-send-unsupported": "This Codex doesn't show its conversation in the terminal title, so devd can't tell where a message would land. Restart it from devbox to send from chat, or reply in the terminal.",
  "unsupported-agent": "Chat view isn't supported for this agent yet.",
  "pane-changed": "The terminal changed while the message was being sent; nothing was typed. Check the terminal.",
  // MIRROR_SEND pasted the text, then did not press Enter, or pressed it and the prompt still holds the text.
  "not-submitted": "The message was typed into the terminal but not submitted (the terminal changed, or a popup or suggestion took the Enter); it may still be in the terminal's prompt. Check the terminal.",
};

export const ANSWER_MESSAGES: Partial<Record<MirrorSendError | MirrorAnswerError, string>> = {
  "request-not-open": "This question is no longer open, or its answer is already on its way to the terminal.",
  "question-not-shown": "The terminal isn't showing this question as asked (answered there already, or an option is ticked). Check the terminal.",
  "not-submitted": "The answer was typed into the terminal, but the question did not move on. Check the terminal.",
};

/** An answer that may have been typed into the pane, or may not. */
const ANSWER_UNKNOWN = "devd could not confirm the answer reached the terminal. Check the terminal before answering again.";

/** What answer()'s script (MIRROR_ANSWER) picks in the dialog for one question. */
export interface AnswerPlan {
  question: string;
  labels: string[];
  multi: boolean;
  /** The options picked (ticked, for a multi-select question), numbered from 1 as the dialog numbers them. */
  picks: number[];
  /** Typed into "Type something" instead of picking; null when an option is picked. */
  text: string | null;
  /** After this answer Claude shows its review of the answers: the script confirms it. (Claude Code 2.1.353 shows none
   *  for a multi-select question asked alone; the script submits that one from its own "Submit" row.) */
  review: boolean;
}

/** The longest answer typed into the dialog: one tmux argument, typed key by key while the script's alarm runs. */
export const MAX_ANSWER_CHARS = 2_000;

/** The picks a multi-select answer names ("A, B", as the chat sends them), or null when a part is no option. A label
 *  may itself hold ", ": the longest label that fits wins. */
function picks(answer: string, labels: string[]): number[] | null {
  const parts = answer.split(", ");
  const out: number[] = [];
  for (let i = 0; i < parts.length;) {
    let j = parts.length;
    while (j > i && !labels.includes(parts.slice(i, j).join(", "))) j--;
    if (j === i) return null;
    const n = labels.indexOf(parts.slice(i, j).join(", "));
    if (!out.includes(n)) out.push(n);
    i = j;
  }
  return out;
}

/** The keys that answer question `at.index` of `at.count` in Claude Code's AskUserQuestion dialog (MIRROR_ANSWER
 *  says how the dialog takes them), or why it cannot be answered from the chat. */
export function answerPlan(req: Pick<PendingRequest, "prompt" | "options" | "multiSelect">, answer: string, at: { index: number; count: number }): AnswerPlan | "bad-request" | "answer-unsupported" {
  if (/[\u0000-\u001f\u007f-\u009f]/.test(answer)) return "bad-request";
  const labels = (req.options ?? []).map((o) => o.label);
  // Options are numbered 1-9 in the dialog, "Type something." right after the last.
  if (labels.length === 0 || labels.length > 8) return "answer-unsupported";
  const multi = req.multiSelect === true;
  const last = at.index === at.count - 1;
  const base = { question: req.prompt, labels, multi };
  if (multi) {
    const picked = picks(answer, labels);
    if (picked === null) return "answer-unsupported";
    return { ...base, picks: picked.map((n) => n + 1), text: null, review: last };
  }
  const n = labels.indexOf(answer);
  return { ...base, picks: n >= 0 ? [n + 1] : [], text: n >= 0 ? null : answer, review: last && at.count > 1 };
}

/** A send that may have typed into the pane, or may not: said so, and never retried. */
const SEND_UNKNOWN = "devd could not confirm the message reached the terminal. Check the terminal before sending again.";

/** The lock while the title names another Codex thread than the one mirrored. */
const CODEX_MOVED = "The terminal is on another Codex conversation than this chat shows (after /new or /resume). Send its first prompt in the terminal and the chat follows, or use the terminal.";

/** What the mirror asks of the owner's Mac for a Mac session (MacHost): each call refuses with its reason. */
export interface MacMirrorOps {
  /** Throws MacOfflineError / MacUnavailableError. */
  requireOnline(): void;
  /** MAC_MIRROR_LOCATE's output for the session's pane. */
  pane(id: string): Promise<unknown>;
  /** A MacTranscriptChunk, unchecked. */
  transcript(req: MacTranscriptRequest): Promise<unknown>;
  type(id: string, req: MacTypeRequest): Promise<MacTypeResult>;
  /** An image from the session's folders on the Mac (the listener's MacSessionHost.agentImage); throws ListenerError. */
  agentImage(id: string, path: string): Promise<{ type: string; bytes: Uint8Array }>;
}

export interface MirrorDeps {
  db: Parameters<typeof getSession>[0];
  root: string;
  bus: EventBus;
  isEnding: (id: string) => boolean;
  /** docker exec into the session's container; `stdin` is piped to the command. */
  exec: (container: string, cmd: string[], timeoutMs: number, stdin?: string) => Promise<ExecResult>;
  /** docker's view of the container (docker.ts containerState): tells a stopped container from a failed exec. */
  containerState: (container: string) => Promise<"running" | "exited" | "missing">;
  /** The session's hook-derived state (AgentEventHub.liveSnapshot): the reason a waiting agent gives. */
  live: (id: string) => AgentLiveSnapshot | null;
  now?: () => number;
  log?: (msg: string) => void;
  /** How long the last read before an end may take (FINAL_READ_MS); tests shorten it. */
  finalReadMs?: number;
  /** BACKGROUND_READ_MS and BACKLOG_READ_MS, for tests. */
  backgroundReadMs?: number;
  /** Mac sessions' pane and transcript; unset while Mac sessions are not configured. */
  mac?: MacMirrorOps;
}

/** The last read before an end reads a Codex backlog to its end, not CODEX_TICK_CHUNKS of it, but for at most this
 *  long: end() waits for it with the session locked. */
export const FINAL_READ_MS = 60_000;

interface Pending { text: string; at: number }

/** The Codex conversation the pane is on (null: none known yet), and whether a turn of it runs (as far as the read has
 *  got: a backlog takes several refreshes). */
interface CodexState { thread: string | null; busy: boolean }

/** codexThread's view of the pane's codex process (`pid:start`): the rollouts seen open, and the newest hook row at the
 *  time one opened that was not the choice (null: no wait). */
interface CodexWatch { proc: string; known: string[]; waitAfter: number | null }

/** Chunks of a Codex backlog read per refresh. */
export const CODEX_TICK_CHUNKS = 4;

/** A Mac session nobody watches is read this long after a hook event of it. Its transcript comes through the listener
 *  a few chunks per read, so one left unread until the chat opens takes minutes to get through (a night's work:
 *  hundreds of MB), with the chat replaying it meanwhile. */
export const BACKGROUND_READ_MS = 10_000;

/** A Mac session's read that stopped short of the transcript's end is followed by the next this soon, watched or not:
 *  a backlog is read to its end once anything started on it, also after the chat that did closes. */
export const BACKLOG_READ_MS = 250;

/** Questions still open in a conversation Claude no longer asks in (it is idle, or the mirror left it): expired, so
 *  the chat stops offering an answer nothing would take. */
function expireQuestions(map: MapState | CodexMapState, pre: BridgeEvent[]): void {
  const questions = "questions" in map ? map.questions : undefined;
  if (!questions) return;
  for (const [call, asked] of Object.entries(questions)) {
    asked.forEach((_, i) => pre.push({ type: "request.resolved", requestId: `${call}:${i}`, answer: null, by: "expired" }));
  }
  delete (map as MapState).questions;
}

/** Starting over (another conversation, a rewritten file): a run left open there is over. */
function closeOpenRun(cur: Cursor, pre: BridgeEvent[]): void {
  expireQuestions(cur.map, pre);
  if (cur.map.openRun !== null) pre.push({ type: "run.completed", runId: cur.map.openRun, nativeThreadId: cur.sid ?? "", usage: null, costUsd: null });
}

/** A Claude transcript read again from its start (another inode, shorter, another head). Its open questions stay
 *  open: the same conversation still asks them, and the re-read meets their calls again (re-announcing them would be
 *  dropped as such); Claude going idle expires them if their calls are gone. */
function restartClaude(cur: Cursor, pre: BridgeEvent[]): Cursor {
  const questions = (cur.map as MapState).questions;
  if (cur.map.openRun !== null) pre.push({ type: "run.completed", runId: cur.map.openRun, nativeThreadId: cur.sid ?? "", usage: null, costUsd: null });
  pre.push({ type: "bridge.notice", text: "The transcript was rewritten; it is read again from the start" });
  return { ...cur, offset: 0, headLen: 0, headHash: "", map: { openRun: null, lastRun: null, ...(questions ? { questions } : {}) } };
}

export class TranscriptMirror {
  private stores = new Map<string, ThreadStore>();
  private watchers = new Map<string, { count: number; timer: ReturnType<typeof setInterval> }>();
  /** The read due for a Mac session without a watcher's tick: after a hook event, or to go on with a backlog. */
  private background = new Map<string, ReturnType<typeof setTimeout>>();
  /** Sessions whose refresh stopped short of the transcript's end (chunkLimit). */
  private behind = new Set<string>();
  private running = new Map<string, Promise<void>>();
  private infos = new Map<string, MirrorInfo>();
  private pending = new Map<string, Pending[]>();
  /** Claude's queue as the transcript last left it (queuedTexts): what it holds until the turn takes it. */
  private queues = new Map<string, string[]>();
  /** The skills Claude listed in the transcript (MapState.skills), for MirrorInfo.commands. */
  private skills = new Map<string, AgentCommand[]>();
  /** The goal Claude works toward (MapState.goal), for MirrorInfo.goal. */
  private goals = new Map<string, MirrorGoal>();
  private sending = new Set<string>();
  /** Per session, the questions (request ids) answer() typed whose call the transcript has not finished yet. */
  private answered = new Map<string, Set<string>>();
  /** Bumped by release: a refresh that started before it stops at its next step instead of reopening the store. */
  private generation = new Map<string, number>();
  private timers = new Map<string, Set<ReturnType<typeof setTimeout>>>();
  /** What the last refresh found in the pane: what a send checks before typing (only into Claude). */
  private panes = new Map<string, PaneAgent | null>();
  /** Per session, for the pane's codex process (`pid:start`): the rollouts it was seen with open, and the newest hook
   *  row at the time an unchosen one newly opened (see codexThread). */
  private codexWatch = new Map<string, CodexWatch>();
  /** Sessions whose last read before the end runs now (finalRefresh): for it alone they are not ending yet. */
  private finalizing = new Set<string>();
  /** Sessions whose last read stopped short (the time cap, a read that failed): their transcript is not complete. */
  private cutShort = new Set<string>();
  /** Sessions whose final live read could not reach the pane (finalRefresh), for the read after the stop (finalTail). */
  private finalLocateFailed = new Set<string>();
  /** Mac sessions whose pane the last refresh could not read: why (the Mac offline, a refused probe), which the
   *  composer's lock shows. */
  private macPaneFailed = new Map<string, string>();

  constructor(private d: MirrorDeps) {}

  private mac(): MacMirrorOps {
    if (!this.d.mac) throw new MacUnavailableError("Mac sessions are not configured: set DEVD_MAC_URL");
    return this.d.mac;
  }

  private ending(id: string): boolean { return this.d.isEnding(id) && !this.finalizing.has(id); }

  private now() { return this.d.now?.() ?? Date.now(); }
  private log(msg: string) { (this.d.log ?? ((m) => console.error(m)))(msg); }

  /** The tmux session the mirror may serve, or why not. */
  session(id: string): { s: SessionRow } | { error: "unknown-session" | "not-a-tmux-session" | "session-ending" } {
    const s = getSession(this.d.db, id);
    if (!s) return { error: "unknown-session" };
    if (storedRuntime(s) !== "tmux") return { error: "not-a-tmux-session" };
    if (this.ending(id)) return { error: "session-ending" };
    return { s };
  }

  private gen(id: string): number { return this.generation.get(id) ?? 0; }

  store(id: string): ThreadStore {
    const open = this.stores.get(id);
    if (open) return open;
    if (this.ending(id)) throw new Error(`session ${id} is ending`);
    const store = ThreadStore.open(this.d.root, id, { dir: "_mirrors", onNotice: (item) => this.d.bus.publish(`mirror:${id}`, { notice: item }) });
    this.stores.set(id, store);
    return store;
  }

  info(id: string): MirrorInfo {
    return this.infos.get(id) ?? { state: "no-pane", agent: null, conversationId: null, activity: null, terminalPrompt: null, sendBlock: null, queued: [], commands: null, goal: null };
  }

  /** A read of the pane got as far as its info since devd started (or since release): `info` is what it found. */
  hasRead(id: string): boolean { return this.infos.has(id); }

  /** A client watches the mirror (its SSE stream): poll while anyone does. Returns the unwatch function. */
  watch(id: string): () => void {
    let w = this.watchers.get(id);
    if (w) w.count++;
    else { w = { count: 1, timer: setInterval(() => { void this.refresh(id); }, POLL_MS) }; this.watchers.set(id, w); }
    const mine = w;
    let done = false;
    return () => {
      if (done) return;
      done = true;
      // A release dropped this entry; a later watcher's entry is not ours to count down.
      if (this.watchers.get(id) !== mine) return;
      if (--mine.count === 0) { clearInterval(mine.timer); this.watchers.delete(id); }
    };
  }

  /** The mirror's live events: LoggedEvent, `{notice}` (a devd notice) and `{mirror}` (a changed MirrorInfo). */
  subscribe(id: string, cb: (data: unknown) => void): () => void {
    // `{released: true}` asks open streams to close (release), so their clients reconnect to a polled mirror.
    return this.d.bus.subscribe([`mirror:${id}`], (_topic, data) => cb(data));
  }

  /** A hook event of the session arrived: read now when someone watches. A Mac session is read without a watcher
   *  too (BACKGROUND_READ_MS). A container's transcript is devd's own file, read whole when the chat opens. */
  poke(id: string): void {
    if (this.watchers.has(id)) { void this.refresh(id); return; }
    if (!this.background.has(id) && this.onMac(id)) this.readLater(id, this.d.backgroundReadMs ?? BACKGROUND_READ_MS);
  }

  private onMac(id: string): boolean {
    const s = getSession(this.d.db, id);
    return s !== null && isMacSession(s);
  }

  private readLater(id: string, ms: number): void {
    clearTimeout(this.background.get(id));
    this.background.set(id, setTimeout(() => {
      this.background.delete(id);
      void this.refresh(id);
    }, ms));
  }

  /** Reads the pane and its transcript once; concurrent calls share the run in progress. Never throws. */
  refresh(id: string): Promise<void> {
    const cur = this.running.get(id);
    if (cur) return cur;
    this.behind.delete(id);
    const run = this.tick(id).catch((e) => this.log(`mirror ${id}: refresh failed: ${(e as Error).message}`))
      .finally(() => {
        this.running.delete(id);
        if (this.behind.has(id) && this.onMac(id)) this.readLater(id, Math.min(BACKLOG_READ_MS, this.d.backgroundReadMs ?? BACKLOG_READ_MS));
      });
    this.running.set(id, run);
    return run;
  }

  /** The last read of an ending session, while its container still runs: end() (sessions.ts) archives the store as
   *  the ended session's transcript. Waits for a refresh in progress (it stops at its next step: the session is
   *  ending), then reads to the end of the transcript, within FINAL_READ_MS. `truncated`: it did not get there (the
   *  cap, a failed read), logged. Never throws. */
  async finalRefresh(id: string): Promise<{ truncated: boolean }> {
    await this.running.get(id);
    this.finalizing.add(id);
    this.cutShort.delete(id);
    this.finalLocateFailed.delete(id);
    const run = this.tick(id).catch((e) => {
      this.cutShort.add(id);
      this.log(`mirror ${id}: final refresh failed, the transcript ends where the last read got to: ${(e as Error).message}`);
    }).finally(() => { this.finalizing.delete(id); this.running.delete(id); });
    this.running.set(id, run);
    await run;
    const truncated = this.cutShort.delete(id);
    return { truncated };
  }

  /** The read after the backup stopped the container (end() calls it after finalRefresh): Claude kept writing until
   *  then, and the backup may wait many minutes for its turn. Reads the host copy of the conversation to its end,
   *  without a pane. Which conversation: the one the store's cursor holds, which the last live read pinned (also
   *  before a restart: the cursor is in the store). Without one, the session's own projects dir decides, but only
   *  when it holds exactly one conversation; with several none is picked and `threadNote` says so. `truncated`: the
   *  read failed, or the final live read could not reach the pane, so the agent may have moved to another
   *  conversation since the cursor's. null for an agent other than Claude: its live read was the last. Never throws.
   *  A Mac session: the read after the Mac ended it (macTail). */
  async finalTail(id: string): Promise<{ truncated: boolean; threadNote?: string } | null> {
    const s = getSession(this.d.db, id);
    if (!s || (s.agent ?? "claude") !== "claude") { this.finalLocateFailed.delete(id); return null; }
    await this.running.get(id);
    this.finalizing.add(id);
    this.cutShort.delete(id);
    const unsure = this.finalLocateFailed.delete(id);
    let threadNote: string | undefined;
    let nothingToAdd = false;
    const run = (async () => {
      if (isMacSession(s)) { threadNote = await this.macTail(s, unsure); return; }
      // A pinned conversation whose file is not in the projects dir (a Codex thread in a Claude session's pane):
      // nothing to add here, the live read's result stands.
      const pinned = this.pinned(id);
      if (pinned !== null && !this.conversations(id).some((c) => c.sid === pinned)) { nothingToAdd = true; return; }
      threadNote = await this.readPaneless(id, unsure);
    })().catch((e) => {
      this.cutShort.add(id);
      this.log(`mirror ${id}: the read after the stop failed, the transcript ends where the last read got to: ${(e as Error).message}`);
    }).finally(() => { this.finalizing.delete(id); this.running.delete(id); });
    this.running.set(id, run);
    await run;
    const truncated = this.cutShort.delete(id);
    if (nothingToAdd) return null;
    return threadNote === undefined ? { truncated } : { truncated, threadNote };
  }

  /** The conversation the store's cursor holds: the one the last live read named. */
  private pinned(id: string): string | null {
    const stored = this.stores.has(id) || existsSync(join(this.d.root, "_mirrors", `${id}.sqlite`));
    const saved = stored ? this.store(id).mirrorCursor() : null;
    return saved ? (JSON.parse(saved) as Cursor).sid : null;
  }

  /** The Claude conversations in the session's projects dir (regular files only), newest first. */
  private conversations(id: string): { sid: string; mtime: number }[] {
    try {
      return withDir(this.d.root, ["_claude-projects", id], false, (dir) => readdirSync(dir.path, { withFileTypes: true })
        .filter((e) => e.isFile() && e.name.endsWith(".jsonl") && UUID.test(e.name.slice(0, -6)))
        .map((e) => ({ sid: e.name.slice(0, -6), mtime: lstatSync(join(dir.path, e.name)).mtimeMs })))
        .sort((a, b) => b.mtime - a.mtime);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw e;
    }
  }

  private async readPaneless(id: string, unsure: boolean): Promise<string | undefined> {
    const gen = this.gen(id);
    const current = () => gen === this.gen(id) && !this.ending(id);
    const pinned = this.pinned(id);
    const all = this.conversations(id);
    if (pinned !== null) {
      if (unsure) this.cutShort.add(id);
      await this.read(id, pinned, true, current);
      // A newer conversation than the pinned one (a /clear nobody watched): the session may have ended there.
      const newest = all[0];
      if (newest && newest.sid !== pinned && newest.mtime > (all.find((c) => c.sid === pinned)?.mtime ?? 0)) {
        this.cutShort.add(id);
        return `The session's newest Claude conversation (${newest.sid}) is not the one the last read of its terminal named (${pinned}); the transcript is that one.`;
      }
      return undefined;
    }
    if (all.length === 0) return undefined;
    if (all.length === 1) { await this.read(id, all[0]!.sid, true, current); return undefined; }
    return `The session holds ${all.length} Claude conversations and no read of its terminal named the one it ended on, so none was picked.`;
  }

  /** finalTail of a Mac session: the cursor's conversation, or without one the conversation the session's newest prompt
   *  hook named, read to its end through the listener. Hooks decide only here, with no pane left to ask: a hook names a
   *  conversation, not what the pane runs now (a /clear or /resume before the next prompt). Claude's folder for the
   *  worktree is never listed for candidates: worktree names are reused, so it can hold an earlier session's
   *  conversations. Returns the thread note. */
  private async macTail(s: SessionRow, unsure: boolean): Promise<string | undefined> {
    const id = s.id;
    const gen = this.gen(id);
    const current = () => gen === this.gen(id) && !this.ending(id);
    const pinned = this.pinned(id);
    const hook = this.hookConversation(s);
    const sid = pinned ?? hook;
    if (unsure) this.cutShort.add(id);
    if (sid === null) return "No read of the session's terminal and no hook named its conversation, so none was picked.";
    const missing = await this.readRemote(id, sid, true, current) === "no-file";
    if (pinned === null) {
      if (!missing) return undefined;
      this.cutShort.add(id);
      return `No transcript of the conversation the session's hooks named (${sid}) was found on the Mac.`;
    }
    // A prompt in another conversation than the pinned one (a /clear or /resume nobody watched): the session may have
    // ended there. A pinned conversation with no file yet adds nothing, as on the VPS.
    if (hook !== null && hook !== pinned) {
      this.cutShort.add(id);
      return `The session's newest prompt was in Claude conversation (${hook}), not the one the last read of its terminal named (${pinned}); the transcript is that one.`;
    }
    return undefined;
  }

  /** The conversation the session's newest prompt hook named; null when none did. Only rows from this session's life
   *  count: ids are reused (nextSessionId), and so is the worktree and Claude's folder for it, so an earlier session's
   *  prompt would name its own conversation, whose file is still there. */
  private hookConversation(s: SessionRow): string | null {
    const rows = this.d.db.query(`SELECT agent_session_id AS sid FROM notify_log
      WHERE session_id = ? AND ts >= ? AND event = 'user_prompt_submit' AND agent_session_id IS NOT NULL
      ORDER BY id DESC LIMIT 20`).all(s.id, s.created_at) as { sid: string }[];
    return rows.find((r) => UUID.test(r.sid))?.sid ?? null;
  }

  /** Session stopped or ended: closes the store. An ended session's store stays on disk for end() to archive. */
  release(id: string): void {
    this.generation.set(id, this.gen(id) + 1);
    const w = this.watchers.get(id);
    if (w) { clearInterval(w.timer); this.watchers.delete(id); }
    for (const t of this.timers.get(id) ?? []) clearTimeout(t);
    this.timers.delete(id);
    clearTimeout(this.background.get(id));
    this.background.delete(id);
    this.behind.delete(id);
    this.d.bus.publish(`mirror:${id}`, { released: true });
    this.stores.get(id)?.close();
    this.stores.delete(id);
    this.infos.delete(id);
    this.panes.delete(id);
    this.codexWatch.delete(id);
    this.macPaneFailed.delete(id);
    this.pending.delete(id);
    this.answered.delete(id);
    this.queues.delete(id);
    this.skills.delete(id);
    this.goals.delete(id);
  }

  private async locate(s: SessionRow): Promise<PaneAgent | null> {
    if (isMacSession(s)) return this.locateMac(s.id);
    const r = await this.d.exec(s.container, ["python3", "-I", "-c", MIRROR_LOCATE, MIRROR_PANE], 10_000);
    if (r.code !== 0 || r.timedOut) return null;
    return parseLocate(r.stdout);
  }

  /** null when the Mac's pane could not be read; the reason is kept for the info. */
  private async locateMac(id: string): Promise<PaneAgent | null> {
    let pane: PaneAgent | null;
    try { pane = locateFrom(await this.mac().pane(id), (home) => MAC_ACCOUNT_ID.test(home)); }
    catch (e) {
      this.macPaneFailed.set(id, (e as Error).message);
      return null;
    }
    if (pane === null) this.macPaneFailed.set(id, "the Mac's pane probe gave an unreadable answer");
    else this.macPaneFailed.delete(id);
    return pane;
  }

  private setInfo(id: string, base: Omit<MirrorInfo, "queued" | "commands" | "goal">) {
    // Only Claude takes a command from the chat (send()), and only its transcript tells a goal.
    const claude = base.state === "live" && base.agent === runtimeLabel("claude");
    const info: MirrorInfo = { ...base, queued: this.queued(id, base), commands: claude ? this.commandsFor(id) : null, goal: claude ? this.goals.get(id) ?? null : null };
    if (JSON.stringify(this.infos.get(id)) === JSON.stringify(info)) return;
    this.infos.set(id, info);
    this.d.bus.publish(`mirror:${id}`, { mirror: info });
  }

  /** The `/` commands a live Claude takes from the chat: its own and the skills its transcript lists. */
  private commandsFor(id: string): AgentCommand[] {
    return [...CLAUDE_MENU_COMMANDS, ...(this.skills.get(id) ?? [])];
  }

  /** MirrorInfo.queued: Claude's queue, then what devd typed that the transcript has not recorded yet. Only while an
   *  agent is live: a queue left behind by an agent that exited is nobody's. An idle Claude has taken everything it
   *  queued, so the transcript's queue is not shown then (an operation the mapper missed leaves no stale entry). */
  private queued(id: string, info: Pick<MirrorInfo, "state" | "activity">): string[] {
    if (info.state !== "live") return [];
    const queue = info.activity === "idle" ? [] : this.queues.get(id) ?? [];
    const typed = (this.pending.get(id) ?? []).map((p) => p.text).filter((t) => !queue.includes(t));
    return [...queue, ...typed];
  }

  /** The queue or the sent messages changed: the info says so now, not at the next refresh. */
  private requeue(id: string) {
    const info = this.infos.get(id);
    if (info) this.setInfo(id, info);
  }

  /** What a read left in the cursor's map that the info shows: Claude's queue, its skills and its goal. */
  private setFromMap(id: string, map: MapState) {
    const q = queuedTexts(map);
    const was = this.queues.get(id) ?? [];
    const skills = map.skills ?? [];
    const goal = map.goal ?? null;
    const queueChanged = q.length !== was.length || q.some((t, i) => t !== was[i]);
    const skillsChanged = JSON.stringify(skills) !== JSON.stringify(this.skills.get(id) ?? []);
    const goalChanged = JSON.stringify(goal) !== JSON.stringify(this.goals.get(id) ?? null);
    if (!queueChanged && !skillsChanged && !goalChanged) return;
    if (q.length) this.queues.set(id, q); else this.queues.delete(id);
    if (skills.length) this.skills.set(id, skills); else this.skills.delete(id);
    if (goal) this.goals.set(id, goal); else this.goals.delete(id);
    this.requeue(id);
  }

  /** A conversation without a transcript yet (a new one, after /clear): the goal of the one before it does not stand
   *  over it. Its skills do: the `/` menu keeps them until the new transcript lists its own. */
  private noGoal(id: string) {
    if (this.goals.delete(id)) this.requeue(id);
  }

  /** `codex`: what reading the rollout found (null: it could not be read). */
  private infoFor(id: string, pane: PaneAgent | null, codex: CodexState | null = null): Omit<MirrorInfo, "queued" | "commands" | "goal"> {
    const base = { conversationId: null, activity: null, terminalPrompt: null } as const;
    const block = (code: MirrorSendError, message = SEND_MESSAGES[code]) => ({ code, message });
    if (pane === null || pane.kind === "no-pane") {
      const failed = pane === null ? this.macPaneFailed.get(id) : undefined;
      return { ...base, state: "no-pane", agent: null, sendBlock: block("agent-not-running", failed ?? "The terminal is not running.") };
    }
    if (pane.kind === "no-agent") return { ...base, state: "agent-exited", agent: null, sendBlock: block("agent-not-running") };
    if (pane.kind === "other") {
      const label = runtimeLabel(pane.runtime);
      return { ...base, state: "unsupported", agent: label, sendBlock: block("unsupported-agent", `Chat view isn't supported for ${label} yet.`) };
    }
    if (pane.kind === "codex") {
      const agent = AGENTS.codex.label;
      // Which conversation Codex's TUI is on changes with /new and /resume, which neither its rollouts nor its hooks
      // show until the next prompt: only its title does (codexTitleThread). Without the id there, a message typed in
      // from here could land in another conversation than the one shown.
      if (pane.titleThread === null) {
        const sendBlock = block("codex-send-unsupported");
        if (codex?.thread == null) return { ...base, state: "unresolved", agent, sendBlock };
        return { ...this.codexLive(id, codex.thread, codex.busy), agent, sendBlock };
      }
      if (codex?.thread == null) return { ...base, state: "unresolved", agent, sendBlock: block("conversation-unknown") };
      const info = this.codexLive(id, codex.thread, codex.busy);
      const sendBlock = !codex.thread.startsWith(pane.titleThread) ? block("conversation-unknown", CODEX_MOVED)
        : info.activity === "waiting" ? block("agent-waiting-in-terminal") : pane.inMode ? block("terminal-scrolled") : null;
      return { ...info, agent, sendBlock };
    }
    const agent = AGENTS.claude.label;
    if (pane.sid === null) return { ...base, state: "unresolved", agent, sendBlock: block("conversation-unknown") };
    const waiting = pane.status === "waiting";
    const live = waiting ? this.d.live(id) : null;
    // A question the mirror opened is answered from its card in the chat (answer()), not only in the terminal.
    const row = waiting ? getSession(this.d.db, id) : null;
    const asks = row !== null && !isMacSession(row) && this.stores.get(id)?.snapshot({ limit: 0 }).pending.some((p) => p.kind === "question") === true;
    return {
      state: "live", agent, conversationId: pane.sid, activity: pane.status,
      terminalPrompt: waiting ? { text: live?.status === "waiting" && live.reason ? live.reason : "The agent is waiting for an answer in the terminal." } : null,
      sendBlock: waiting ? block("agent-waiting-in-terminal", asks ? "The agent is waiting for an answer: pick it in its question above, or in the terminal." : undefined)
        : pane.inMode ? block("terminal-scrolled") : null,
    };
  }

  /** A Codex pane's info apart from the agent and the send lock. Codex reports no status of its own: waiting comes
   *  from its hook events, a running turn from the rollout. */
  private codexLive(id: string, thread: string, busy: boolean): Omit<MirrorInfo, "agent" | "sendBlock" | "queued" | "commands" | "goal"> {
    const live = this.d.live(id);
    const waiting = live?.status === "waiting";
    return {
      state: "live", conversationId: thread, activity: waiting ? "waiting" : busy ? "busy" : "idle",
      terminalPrompt: waiting ? { text: live.reason || "The agent is waiting for an answer in the terminal." } : null,
    };
  }

  private async tick(id: string): Promise<void> {
    const r = this.session(id);
    if ("error" in r) return;
    const { s } = r;
    const gen = this.gen(id);
    const current = () => gen === this.gen(id) && !this.ending(id);
    const reachable = s.status === "running";
    // A stopped Mac row is not asked: a reason from before does not describe it.
    if (!reachable) this.macPaneFailed.delete(id);
    const pane = reachable ? await this.locate(s) : null;
    if (!current()) return;
    // A final read that could not ask the pane (a failed or timed-out exec) is no proof the pane is gone: what it shows
    // is unknown, so the transcript is not complete and the read after the stop does not trust the cursor either.
    // A container docker reports exited (the backup stopped it; the row says running until the end is done) certainly
    // has no pane: nothing is unknown there. A Mac session has no container: a Mac that did not answer is unknown.
    if (reachable && pane === null && this.finalizing.has(id) && (isMacSession(s) || await this.d.containerState(s.container) !== "exited")) {
      this.cutShort.add(id);
      this.finalLocateFailed.add(id);
      this.log(`mirror ${id}: the final read could not reach the pane`);
    }
    // The pane is known to a send only together with the info from the same refresh: one that fails partway (a read
    // that throws) leaves neither, so a send never pairs a fresh pane with an older info.
    this.panes.delete(id);
    if (pane?.kind === "codex") {
      const codex = await this.readCodex(id, s, pane, current);
      if (!current()) return;
      this.setInfo(id, this.infoFor(id, pane, codex));
      this.panes.set(id, pane);
    } else {
      const info = this.infoFor(id, pane);
      const conv = pane?.kind === "claude" && pane.sid !== null ? { sid: pane.sid, idle: pane.status === "idle" } : null;
      if (isMacSession(s)) {
        // The info follows the Mac's read, so a transcript the Mac keeps failing to give never shows as live, not
        // even between refreshes.
        if (conv) {
          await this.readRemote(id, conv.sid, conv.idle, current).catch((e) => {
            if (current()) {
              // The pane's activity and a prompt waiting in it are still known; only the conversation is not.
              this.setInfo(id, { ...info, state: "unresolved", conversationId: null,
                sendBlock: { code: "conversation-unknown", message: `devd could not read the conversation from the Mac: ${(e as Error).message}. Use the terminal.` } });
            }
            throw e;
          });
        }
        if (!current()) return;
        this.setInfo(id, info);
      } else {
        this.setInfo(id, info);
        if (conv) await this.read(id, conv.sid, conv.idle, current);
        // The read may have opened or ended a question, which the lock's message names.
        if (conv && current()) this.setInfo(id, this.infoFor(id, pane));
      }
      if (!current()) return;
      this.panes.set(id, pane);
    }
    if (!current()) return;
    this.checkPending(id);
  }

  /** The Codex threads this session's hook events named, newest first, with the id of each one's newest hook row and
   *  newest prompt row (codexHarvester attributes usage the same way); `last`: the newest hook row of any thread. The
   *  pane's thread falls out of the limit only after 100 other threads (Claude's included) had hooks in this session
   *  since its last one; hooks carry no pid to key by. notify_log keeps 14 days, so a thread with no hook for that long
   *  is unknown until its next prompt. Rows from before the session started are an earlier session's with the same id
   *  (ids are reused), never this one's. */
  private codexHooks(s: SessionRow): { threads: { thread: string; hook: number; prompt: number }[]; last: number } {
    const rows = this.d.db.query(`SELECT agent_session_id AS thread, MAX(id) AS hook,
      COALESCE(MAX(CASE WHEN event = 'user_prompt_submit' THEN id END), 0) AS prompt
      FROM notify_log WHERE session_id = ? AND ts >= ? AND agent_session_id IS NOT NULL
      GROUP BY agent_session_id ORDER BY hook DESC LIMIT 100`).all(s.id, s.created_at) as { thread: string; hook: number; prompt: number }[];
    return { threads: rows.filter((r) => UUID.test(r.thread)), last: rows[0]?.hook ?? 0 };
  }

  /** The conversation the pane's codex is on: the newest hook-named thread whose rollout the process has open
   *  (codexMirror.ts), with two guards against showing another conversation as this one. A thread whose newest hook is
   *  older than the cursor's thread's is never fallen back to (the cursor's rollout missing from a flaky fd listing, a
   *  `codex resume` of an older thread before its first prompt). And while the process has a rollout open besides the
   *  choice that devd did not see open before (`/resume X`, `/new` at its first prompt), or on the first look at a
   *  process with several open (devd did not see which came last), the conversation is unknown until a prompt is
   *  submitted in the chosen thread after that: only a prompt starts a turn there, a late hook of an older turn (Stop
   *  runs up to 300 s) does not.
   *
   *  Not detectable: `/new` before its first prompt. No rollout exists yet, so the old conversation shows until then. */
  private codexThread(s: SessionRow, pane: Extract<PaneAgent, { kind: "codex" }>, cursor: Cursor): string | null {
    const id = s.id;
    const { threads, last } = this.codexHooks(s);
    const proc = `${pane.pid}:${pane.start}`;
    let watch = this.codexWatch.get(id) ?? cursor.watch;
    const chosen = threads.find((t) => pane.open.includes(t.thread));
    if (watch?.proc !== proc) watch = { proc, known: [], waitAfter: null };
    else watch = { ...watch, known: [...watch.known] };
    this.codexWatch.set(id, watch);
    if (pane.open.some((t) => !watch.known.includes(t) && t !== chosen?.thread)) watch.waitAfter = Math.max(watch.waitAfter ?? 0, last);
    for (const t of pane.open) if (!watch.known.includes(t)) watch.known.push(t);
    if (!chosen) return null;
    const cursorHook = threads.find((t) => t.thread === cursor.sid)?.hook ?? 0;
    if (chosen.hook < cursorHook) return null;
    if (watch.waitAfter !== null) {
      if (chosen.prompt <= watch.waitAfter) return null;
      watch.waitAfter = null;
    }
    return chosen.thread;
  }

  /** Reads the pane's Codex rollout from where the cursor stopped, inside the container (the account volume is not
   *  devd's to read) or through the listener for a Mac session, at most CODEX_TICK_CHUNKS chunks per refresh. null when
   *  it could not be read. On the Mac `pane.home` is the account id. */
  private async readCodex(id: string, s: SessionRow, pane: Extract<PaneAgent, { kind: "codex" }>, current: () => boolean): Promise<CodexState | null> {
    const store = this.store(id);
    const saved = store.mirrorCursor();
    let cur: Cursor = saved ? JSON.parse(saved) as Cursor : { sid: null, ino: 0, offset: 0, headLen: 0, headHash: "", map: newCodexMapState() };
    const thread = pane.home === null ? null : this.codexThread(s, pane, cur);
    const watch = this.codexWatch.get(id);
    if (watch && JSON.stringify(watch) !== JSON.stringify(cur.watch)) {
      cur = { ...cur, watch };
      store.applyBatch([], JSON.stringify(cur));
    }
    if (pane.home === null || thread === null) return { thread: null, busy: false };
    const proc = `${pane.pid}:${pane.start}`;
    const mac = isMacSession(s);
    const { final, more } = this.chunkLimit(id);
    for (let chunk = 1; ; chunk++) {
      let out: CodexRead | null;
      if (mac) {
        const got = await this.macCodexChunk(id, store, pane.home, thread, cur, current);
        if (!current()) return null;
        ({ out, cur } = got);
        if (out === null) {
          if (final) this.cutShort.add(id);
          return null;
        }
      } else {
        const r = await this.d.exec(s.container, ["python3", "-I", "-c", MIRROR_CODEX_READ, pane.home, thread,
          JSON.stringify({ sid: cur.sid, offset: cur.offset, ino: cur.ino, headLen: cur.headLen, headHash: cur.headHash, home: cur.home }),
          String(CODEX_CHUNK_BYTES), String(CODEX_LINE_CAP)], 10_000);
        if (!current()) return null;
        out = r.code === 0 && !r.timedOut ? parseCodexRead(r.stdout) : null;
        if (out === null) {
          this.log(`mirror ${id}: the Codex rollout could not be read`);
          if (final) this.cutShort.add(id);
          return null;
        }
      }
      if (out.id === null) return { thread: null, busy: false };
      const pre: BridgeEvent[] = [];
      const from = cur.sid === out.id && !out.rewritten ? cur.offset : 0;
      const account = mac ? pane.home : codexAccountOf(pane.home);
      if (cur.sid !== out.id) {
        if (cur.sid !== null) { closeOpenRun(cur, pre); pre.push({ type: "bridge.notice", text: "New conversation" }); }
        pre.push({ type: "thread.native", harness: "codex", nativeThreadId: out.id, account, model: null });
        cur = { ...cur, sid: out.id, map: newCodexMapState(), account };
      } else {
        if (out.rewritten) {
          closeOpenRun(cur, pre);
          pre.push({ type: "bridge.notice", text: "The transcript was rewritten; it is read again from the start" });
          cur = { ...cur, map: newCodexMapState() };
        }
        // The same thread in another account's home (an account switch), or a mirror that announced it before the
        // account was recorded: the account is announced again, as continue copies the thread from there.
        if (cur.account !== account) {
          pre.push({ type: "thread.native", harness: "codex", nativeThreadId: out.id, account, model: null });
          cur = { ...cur, account };
        }
      }
      const map = cur.map as CodexMapState;
      // Another codex process now writes the thread (resumed after its predecessor died): that one's turn is over.
      if (cur.proc !== undefined && cur.proc !== proc && map.turn !== null) {
        if (map.openRun !== null) pre.push({ type: "run.interrupted", runId: map.openRun });
        map.openRun = null;
        map.turn = null;
      }
      if (out.skipped > 0) this.log(`mirror ${id}: skipped ${out.skipped} rollout line(s) over ${CODEX_LINE_CAP} bytes`);
      const mapped = mapCodexLines(out.lines, map, out.id, this.now());
      const advanced = out.next !== from;
      const moved = cur.proc !== proc || cur.home !== pane.home;
      cur = { ...cur, ino: out.ino, offset: out.next, headLen: out.headLen, headHash: out.headHash, home: pane.home, proc };
      this.markSeen(id, mapped.seen);
      if (advanced || pre.length || moved) this.commit(id, store, pre, mapped.events, cur);
      const done = !advanced || out.next >= out.size;
      if (done || !more(chunk, out)) return { thread: out.id, busy: map.turn !== null };
      if (!current()) return null;
    }
  }

  /** One chunk of a Mac session's Codex rollout through the listener; `out` null: it could not be read (logged with
   *  why). The listener refuses a cursor whose home is an account no longer on the Mac (removed from the pool): the
   *  cursor then forgets that home, which reads on as from another home (an account switch), once. */
  private async macCodexChunk(id: string, store: ThreadStore, account: string, thread: string, cur: Cursor, current: () => boolean): Promise<{ out: CodexRead | null; cur: Cursor }> {
    for (;;) {
      const cursor = { sid: cur.sid, offset: cur.offset, ino: cur.ino, headLen: cur.headLen, headHash: cur.headHash, ...(cur.home === undefined ? {} : { home: cur.home }) };
      let answer: unknown;
      try {
        answer = await this.mac().transcript({ agent: "codex", accountId: account, conversationId: thread, cursor, budget: CODEX_CHUNK_BYTES, lineCap: CODEX_LINE_CAP });
      } catch (e) {
        // Released or ended while it asked: the store is closed (the caller stops on current() too).
        if (!current()) return { out: null, cur };
        if (e instanceof ListenerError && e.code === "no-profile" && cur.home !== undefined && cur.home !== account) {
          this.log(`mirror ${id}: ${e.message}; the rollout is read on from account ${account}`);
          const { home: _gone, ...rest } = cur;
          cur = rest;
          store.applyBatch([], JSON.stringify(cur));
          continue;
        }
        this.log(`mirror ${id}: the Codex rollout could not be read: ${(e as Error).message}`);
        return { out: null, cur };
      }
      const out = codexReadFrom(answer);
      if (out === null) this.log(`mirror ${id}: the Codex rollout could not be read: the listener's answer is not a rollout chunk`);
      return { out, cur };
    }
  }

  /** A Mac session's `<sid>.jsonl` through the listener, from where the cursor stopped: the same events as read(),
   *  at most CODEX_TICK_CHUNKS chunks per refresh (each one a request to the Mac), and to the end on the last read
   *  before an end, within finalReadMs. A chunk that cannot be read throws. "no-file": the Mac has no `<sid>.jsonl`. */
  private async readRemote(id: string, sid: string, idle: boolean, current: () => boolean): Promise<"no-file" | undefined> {
    const mac = this.mac();
    const store = this.store(id);
    let { cur, pre } = this.claudeCursor(store, sid);
    const { more } = this.chunkLimit(id);
    for (let chunk = 1; ; chunk++) {
      const answer = await mac.transcript({ agent: "claude", conversationId: sid,
        cursor: { sid: cur.sid, offset: cur.offset, ino: cur.ino, headLen: cur.headLen, headHash: cur.headHash }, budget: CODEX_CHUNK_BYTES, lineCap: LINE_CAP });
      // Released or ended while it read: the store is closed.
      if (!current()) return;
      const out = codexReadFrom(answer);
      if (out === null) throw new Error("the listener's answer is not a transcript chunk");
      // Claude writes the file with the first prompt: a new conversation has none yet.
      if (out.id === null) { if (pre.length) this.commit(id, store, pre, [], cur); this.noGoal(id); return "no-file"; }
      if (out.id !== sid) throw new Error(`the listener answered conversation ${out.id} for ${sid}`);
      if (out.rewritten) cur = restartClaude(cur, pre);
      if (out.skipped > 0) this.log(`mirror ${id}: skipped ${out.skipped} transcript line(s) over ${LINE_CAP} bytes`);
      const mapped = mapClaudeLines(out.lines, cur.map, this.now());
      const advanced = out.next !== cur.offset;
      cur = { ...cur, ino: out.ino, offset: out.next, headLen: out.headLen, headHash: out.headHash };
      // The info drops a message from `queued` before the thread shows it: a client never has it twice.
      this.setFromMap(id, cur.map);
      this.markSeen(id, mapped.seen);
      if (advanced || pre.length) this.commit(id, store, pre.splice(0), mapped.events, cur);
      const atEnd = out.next >= out.size;
      if (!advanced || atEnd) {
        if (idle && atEnd) this.closeIdleRun(id, store, cur, sid);
        return;
      }
      if (!more(chunk, out)) return;
    }
  }

  /** Reads `<sid>.jsonl` from where the cursor stopped, never following a symlink the agent may have planted. */
  private async read(id: string, sid: string, idle: boolean, current: () => boolean): Promise<void> {
    const store = this.store(id);
    let { cur, pre } = this.claudeCursor(store, sid);
    let fd: number;
    try {
      fd = withDir(this.d.root, ["_claude-projects", id], false, (dir) => openSync(join(dir.path, `${sid}.jsonl`), C.O_RDONLY | C.O_NOFOLLOW | C.O_NONBLOCK));
    } catch (e) {
      // Claude writes the file with the first prompt: a new conversation has none yet.
      if ((e as NodeJS.ErrnoException).code === "ENOENT") { if (pre.length) this.commit(id, store, pre, [], cur); this.noGoal(id); return; }
      throw e;
    }
    try {
      const st = fstatSync(fd);
      if (!st.isFile()) throw new Error("the transcript is not a regular file");
      if (rewritten(st, cur, fd)) cur = restartClaude(cur, pre);
      cur.ino = st.ino;
      if (cur.headLen < HEAD_BYTES && st.size > cur.headLen) {
        cur.headLen = Math.min(HEAD_BYTES, st.size);
        cur.headHash = headHash(fd, cur.headLen);
      }
      for (;;) {
        const chunk = await readChunk(fd, cur.offset, st.size);
        // Released or ended while it read: the store is closed.
        if (!current()) return;
        if (chunk.skipped > 0) this.log(`mirror ${id}: skipped ${chunk.skipped} transcript line(s) over ${LINE_CAP} bytes`);
        const mapped = mapClaudeLines(chunk.lines, cur.map, this.now());
        const advanced = chunk.next !== cur.offset;
        cur.offset = chunk.next;
        // The info drops a message from `queued` before the thread shows it: a client never has it twice.
        this.setFromMap(id, cur.map);
        this.markSeen(id, mapped.seen);
        if (advanced || pre.length) this.commit(id, store, pre.splice(0), mapped.events, cur);
        if (!advanced || cur.offset >= st.size) {
          if (idle && cur.offset >= st.size) this.closeIdleRun(id, store, cur, sid);
          break;
        }
        // A backlog of several chunks: let the event loop breathe between them.
        await new Promise((res) => setImmediate(res));
        if (!current()) return;
      }
    } finally { closeSync(fd); }
  }

  /** The store's cursor for Claude conversation `sid`, and the events that start it when the conversation is another
   *  one than the cursor's (a /clear or /resume): a fresh cursor at the file's start. */
  private claudeCursor(store: ThreadStore, sid: string): { cur: Cursor; pre: BridgeEvent[] } {
    const saved = store.mirrorCursor();
    let cur: Cursor = saved ? JSON.parse(saved) as Cursor : { sid: null, ino: 0, offset: 0, headLen: 0, headHash: "", map: { openRun: null, lastRun: null } };
    const pre: BridgeEvent[] = [];
    if (cur.sid !== sid) {
      if (cur.sid !== null) { closeOpenRun(cur, pre); pre.push({ type: "bridge.notice", text: "New conversation" }); }
      pre.push({ type: "thread.native", harness: "claude", nativeThreadId: sid, account: null, model: null });
      cur = { sid, ino: 0, offset: 0, headLen: 0, headHash: "", map: { openRun: null, lastRun: null } };
    }
    return { cur, pre };
  }

  /** Claude says it is idle and everything written is read: a turn whose end entry never came is over, and a question
   *  whose result never came is no longer asked. */
  private closeIdleRun(id: string, store: ThreadStore, cur: Cursor, sid: string): void {
    const done: BridgeEvent[] = [];
    expireQuestions(cur.map, done);
    if (cur.map.openRun !== null) done.push({ type: "run.completed", runId: cur.map.openRun, nativeThreadId: sid, usage: null, costUsd: null });
    if (done.length === 0) return;
    cur.map.openRun = null;
    this.commit(id, store, done, [], cur);
  }

  /** How far one read of a backlog goes. `more(chunk, at)` after chunk number `chunk` stopped at `at` short of the
   *  file's end: a refresh reads CODEX_TICK_CHUNKS chunks (the rest on the next one, so a refresh stays a bounded
   *  read); the last read before an end (`final`) reads on, but stops at finalReadMs and marks the transcript cut short. */
  private chunkLimit(id: string): { final: boolean; more: (chunk: number, at: { next: number; size: number }) => boolean } {
    const final = this.finalizing.has(id);
    const deadline = Date.now() + (this.d.finalReadMs ?? FINAL_READ_MS);
    const more = (chunk: number, at: { next: number; size: number }): boolean => {
      if (!final) {
        if (chunk < CODEX_TICK_CHUNKS) return true;
        this.behind.add(id);
        return false;
      }
      if (Date.now() < deadline) return true;
      this.cutShort.add(id);
      this.log(`mirror ${id}: the last read stopped after ${chunk} chunks (${at.next} of ${at.size} bytes): the transcript is cut short`);
      return false;
    };
    return { final, more };
  }

  private commit(id: string, store: ThreadStore, pre: BridgeEvent[], mapped: Mapped["events"], cur: Cursor) {
    let seq = store.lastSeq();
    const now = this.now();
    const logged: LoggedEvent[] = [
      ...pre.map((event): LoggedEvent => ({ seq: ++seq, ts: now, event })),
      // A re-read (rewritten transcript, a conversation resumed again) maps the same entries again: their items
      // and runs dedupe by id in the store, a notice has none, so it is matched by text and entry time.
      ...mapped.filter((e) => e.event.type !== "bridge.notice" || !store.hasNotice(e.event.text, e.ts))
        .map((e): LoggedEvent => ({ seq: ++seq, ts: e.ts, event: e.event })),
    ];
    store.applyBatch(logged, JSON.stringify(cur));
    for (const e of logged) this.d.bus.publish(`mirror:${id}`, e);
  }

  private markSeen(id: string, seen: string[]) {
    const list = this.pending.get(id);
    if (!list || seen.length === 0) return;
    const norm = (t: string) => t.replace(/\r\n?/g, "\n").trim();
    const got = new Set(seen.map(norm));
    const left = list.filter((p) => !got.has(norm(p.text)));
    if (left.length === list.length) return;
    if (left.length) this.pending.set(id, left); else this.pending.delete(id);
    this.requeue(id);
  }

  private checkPending(id: string) {
    const list = this.pending.get(id);
    if (!list) return;
    const now = this.now();
    // A message typed while the agent works waits in its queue (Codex records a Tab-queued one only when its turn
    // ends): its time to show up counts from when the agent is free again. Any agent: a lost message warns once the
    // agent reports idle (not while its activity reads busy, even a stale busy).
    if (this.infos.get(id)?.activity === "busy") {
      for (const p of list) p.at = now;
      return;
    }
    const late = list.filter((p) => now - p.at >= SEEN_TIMEOUT_MS);
    if (late.length === 0) return;
    const left = list.filter((p) => now - p.at < SEEN_TIMEOUT_MS);
    if (left.length) this.pending.set(id, left); else this.pending.delete(id);
    this.requeue(id);
    const store = this.store(id);
    late.forEach(() => store.addNotice("A sent message has not shown up in the conversation yet. Check the terminal.", now, "warn"));
  }

  /** Types `text` into the pane's agent prompt and submits it, or refuses with the reason. Never types into anything
   *  but a verified, ready Claude prompt or Codex composer (and Codex only while its title names the mirrored thread).
   *  `terminal`: it was a command whose answer shows only in the terminal (BuiltinCommand.terminal). */
  async send(id: string, text: string): Promise<{ terminal: boolean }> {
    // Leading blank lines would leave an agent's prompt looking empty after the paste, so Enter would not be pressed.
    text = text.replace(/\r\n/g, "\n").replace(/^(?:[ \t]*\n)+/, "");
    if (text.trim() === "") throw new MirrorSendRefused("bad-request", "text must be a non-empty string");
    if (text.length > MAX_MESSAGE_CHARS) throw new MirrorSendRefused("bad-request", `text is longer than ${MAX_MESSAGE_CHARS} characters`);
    // An escape could end the bracketed paste early and turn the rest into keystrokes (`\e[201~` then `!cmd`).
    if (/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/.test(text)) {
      throw new MirrorSendRefused("bad-request", "The message contains invisible control characters (from a paste?); remove them and send again.");
    }
    // A message starting with a `/` command goes to Claude as that command, the rest (further lines too) as its
    // arguments (checked below, with the pane). Any other line starting with `/`, `!` (a shell command) or `#` (memory)
    // stays the terminal's: without bracketed paste it would run on its own. A path (`/tmp/x.log fails`) is no command:
    // a name has no `/` in it.
    const command = /^\/([\w:-]+)(?:\s|$)/.exec(text);
    if (text.split("\n").slice(command ? 1 : 0).some((line) => /^[/!#]/.test(line.trimStart()))) {
      throw new MirrorSendRefused("bad-request", "Only a message that starts with a `/` command can hold one; type `!` and `#` lines, or a command among other lines, in the terminal.");
    }
    // One space after the name: the send script pastes the name up to it and the arguments apart (PY_SEND_TAIL).
    const args = command ? text.slice(command[0].length).trim() : "";
    if (command) text = args === "" ? `/${command[1]}` : `/${command[1]} ${args}`;
    const r = this.session(id);
    if ("error" in r) throw new MirrorSendRefused(r.error, r.error);
    const { s } = r;
    // A stopped row answers agent-not-running even when the Mac sleeps: waking it would not help.
    if (s.status !== "running") throw new MirrorSendRefused("agent-not-running", "The session is not running.");
    // Before the pane is read: a Mac known offline (or not configured) answers why with its own 503, nothing typed.
    if (isMacSession(s)) this.mac().requireOnline();
    if (this.sending.has(id)) throw new MirrorSendRefused("pane-changed", "Another message is being sent to this terminal.");
    this.sending.add(id);
    try {
      // A fresh look at the pane and the conversation.
      await this.refresh(id);
      const pane = this.panes.get(id);
      if (pane === undefined) throw new MirrorSendRefused("terminal-not-ready", "devd could not check the terminal just now. Try again, or use the terminal.");
      const info = this.info(id);
      if ((pane?.kind !== "claude" && pane?.kind !== "codex") || info.sendBlock || (pane.kind === "codex" && info.conversationId === null)) {
        const b = info.sendBlock ?? { code: "agent-not-running" as const, message: SEND_MESSAGES["agent-not-running"] };
        throw new MirrorSendRefused(b.code, b.message);
      }
      if (command && pane.kind !== "claude") throw new MirrorSendRefused("bad-request", "Commands can be sent from the chat only to Claude; type it in the terminal.");
      // Enter runs the suggestion Claude highlights, so a partial or unknown name (`/cont`) would run another command
      // (/context): only a name of the menu goes, which Claude highlights itself.
      const name = command ? command[1]! : null;
      if (name !== null && !this.commandsFor(id).some((c) => c.name === name)) {
        throw new MirrorSendRefused("bad-request", `/${name} is not one of the commands the chat offers; type it in the terminal.`);
      }
      const thread = pane.kind === "codex" ? info.conversationId! : "";
      let out: { ok?: unknown; error?: unknown } | null = null;
      if (isMacSession(s)) {
        out = await this.typeOnMac(id, { pid: pane.pid, start: pane.start, agents: AGENT_RUNTIMES, kind: pane.kind, thread, text });
      }
      else {
        const sent = await this.d.exec(s.container, ["python3", "-I", "-c", MIRROR_SEND, MIRROR_PANE, String(pane.pid), AGENT_RUNTIMES.join(","), pane.start, pane.kind, thread], 15_000, text);
        try { out = JSON.parse(sent.stdout); } catch { out = null; }
        if (sent.code !== 0 || sent.timedOut || out === null) {
          // Unknown whether anything was typed: say so, never retry.
          throw new MirrorSendRefused("pane-changed", SEND_UNKNOWN);
        }
        // What the script saw when it stopped (never the message): the client only gets the refusal's code.
        if (out.ok !== true && sent.stderr.trim()) this.log(`mirror ${id}: send stopped (${String(out.error)}): ${sent.stderr.trim().slice(0, 300)}`);
      }
      if (out.ok !== true) {
        const code = typeof out.error === "string" && out.error in SEND_MESSAGES ? out.error as MirrorSendError : "pane-changed";
        throw new MirrorSendRefused(code, SEND_MESSAGES[code]);
      }
      // A command shows in the conversation as "Ran /name", not as the message: there is nothing to wait for.
      if (!command) {
        const list = this.pending.get(id) ?? [];
        list.push({ text, at: this.now() });
        this.pending.set(id, list);
        this.requeue(id);
      }
    } finally {
      this.sending.delete(id);
    }
    void this.refresh(id);
    // The warn notice needs a poll after the timeout even when nobody watches any more.
    const timer = setTimeout(() => { this.timers.get(id)?.delete(timer); void this.refresh(id); }, SEEN_TIMEOUT_MS + 500);
    timer.unref?.();
    const set = this.timers.get(id) ?? new Set();
    set.add(timer);
    this.timers.set(id, set);
    const shows = command ? CLAUDE_BUILTIN_COMMANDS.find((c) => c.name === command[1])?.terminal : undefined;
    return { terminal: shows === "always" || (shows === "bare" && args === "") };
  }

  /** An image the session's agent names by path (a SendUserFile file, a path in its answer), for the chat's preview.
   *  Read where the agent runs and only from the session's own folders: in its container the workspace, /inbox and
   *  /tmp (its scratchpad); on the Mac what the listener allows (MacSessionHost.agentImage). Only a png, jpeg, webp or
   *  gif by its bytes, at most MAX_AGENT_IMAGE_BYTES. */
  async agentImage(id: string, path: string): Promise<{ type: string; bytes: Uint8Array }> {
    if (!path.startsWith("/") || path.includes("\0") || path.length > 4096) throw new AgentImageError(400, "path must be an absolute path");
    const r = this.session(id);
    if ("error" in r) throw new MirrorSendRefused(r.error, r.error);
    const { s } = r;
    let bytes: Uint8Array;
    if (isMacSession(s)) {
      const mac = this.mac();
      mac.requireOnline();
      try { bytes = (await mac.agentImage(id, path)).bytes; }
      catch (e) {
        // The listener's refusals keep their status; any other answer of it (an fs error, not configured) is a 502.
        // An offline Mac (MacOfflineError) stays a 503 of its own.
        if (!(e instanceof ListenerError)) throw e;
        const s = e.status;
        throw new AgentImageError(s === 400 || s === 403 || s === 404 || s === 413 || s === 415 ? s : 502, e.message);
      }
    } else {
      const out = await this.d.exec(s.container, ["python3", "-I", "-c", MIRROR_IMAGE, path, String(MAX_AGENT_IMAGE_BYTES),
        "/workspace", sessionWorkdir(this.d.root, s), "/inbox", "/tmp"], 10_000);
      let answer: { data?: unknown; error?: unknown } | null = null;
      try { answer = out.code === 0 ? JSON.parse(out.stdout) : null; } catch { answer = null; }
      if (answer === null || (typeof answer.data !== "string" && typeof answer.error !== "string")) {
        throw new AgentImageError(502, `the container could not read ${path}${out.timedOut ? " (timed out)" : ""}`);
      }
      if (answer.error === "outside-session") throw new AgentImageError(403, `${path} is not in the session's workspace, inbox or /tmp`);
      if (answer.error === "not-found") throw new AgentImageError(404, `${path} is not a file in the container`);
      if (answer.error === "too-large") throw new AgentImageError(413, `${path} is over ${MAX_AGENT_IMAGE_BYTES} bytes`);
      if (typeof answer.data !== "string") throw new AgentImageError(502, `the container answered ${String(answer.error)} for ${path}`);
      bytes = new Uint8Array(Buffer.from(answer.data, "base64"));
    }
    const ext = sniffImage(bytes);
    if (!ext) throw new AgentImageError(415, `${path} is not a png, jpeg, webp or gif`);
    return { type: THREAD_IMAGE_TYPES[ext], bytes };
  }

  /** Answers an AskUserQuestion question the mirror opened (mapClaudeLines) by typing into Claude's dialog in the pane,
   *  or refuses with the reason. A call's questions go in order, as the dialog asks them; each is typed once, and stays
   *  open until the transcript has the call's result. Only into a verified VPS pane whose Claude waits with exactly
   *  that question on screen (MIRROR_ANSWER). */
  async answer(id: string, requestId: string, answer: string): Promise<void> {
    if (answer === "") throw new MirrorSendRefused("bad-request", "answer must be a non-empty string");
    if (answer.length > MAX_ANSWER_CHARS) throw new MirrorSendRefused("bad-request", `The answer is longer than ${MAX_ANSWER_CHARS} characters. Answer in the terminal.`);
    const r = this.session(id);
    if ("error" in r) throw new MirrorSendRefused(r.error, r.error);
    const { s } = r;
    if (s.status !== "running") throw new MirrorSendRefused("agent-not-running", "The session is not running.");
    if (isMacSession(s)) {
      throw new MirrorSendRefused("answer-unsupported", "Answering from the chat works for sessions on the VPS for now. Answer in the terminal.");
    }
    if (this.sending.has(id)) throw new MirrorSendRefused("pane-changed", "Something else is being typed into this terminal. Try again in a moment.");
    this.sending.add(id);
    try {
      await this.refresh(id);
      const open = this.store(id).snapshot({ limit: 0 }).pending;
      const typed = this.answered.get(id) ?? new Set<string>();
      // Typed answers whose call has ended are done with.
      for (const t of typed) if (!open.some((p) => p.requestId === t)) typed.delete(t);
      this.answered.set(id, typed);
      const req = open.find((p) => p.requestId === requestId && p.kind === "question");
      const sep = requestId.lastIndexOf(":");
      if (!req || sep < 0 || typed.has(requestId)) throw new MirrorSendRefused("request-not-open", ANSWER_MESSAGES["request-not-open"]!);
      const call = requestId.slice(0, sep + 1);
      const index = (p: PendingRequest) => Number(p.requestId.slice(call.length));
      const asked = open.filter((p) => p.requestId.startsWith(call) && /^\d+$/.test(p.requestId.slice(call.length))).sort((a, b) => index(a) - index(b));
      // The script answers only the question the dialog shows, so the order is the terminal's to keep (an earlier one
      // may have been answered there). Two questions with the same text the screen cannot tell apart: those go in order.
      const next = asked.find((p) => !typed.has(p.requestId) && p.prompt === req.prompt);
      if (next !== req) {
        throw new MirrorSendRefused("answer-out-of-order", `The terminal asks these questions in order: answer the first “${req.prompt}” first.`);
      }
      const plan = answerPlan(req, answer, { index: asked.indexOf(req), count: asked.length });
      if (plan === "bad-request") throw new MirrorSendRefused("bad-request", "The answer has to be one line without control characters. Answer in the terminal for anything else.");
      if (plan === "answer-unsupported") {
        throw new MirrorSendRefused("answer-unsupported", req.multiSelect
          ? "The terminal takes only the listed options for this question. Pick from them, or answer in the terminal."
          : "This question can't be answered from the chat. Answer it in the terminal.");
      }
      const pane = this.panes.get(id);
      if (pane === undefined) throw new MirrorSendRefused("terminal-not-ready", "devd could not check the terminal just now. Try again, or use the terminal.");
      if (pane === null || pane.kind === "no-pane" || pane.kind === "no-agent") throw new MirrorSendRefused("agent-not-running", SEND_MESSAGES["agent-not-running"]);
      if (pane.kind !== "claude") throw new MirrorSendRefused("answer-unsupported", "Only Claude Code's questions can be answered from the chat. Answer in the terminal.");
      if (this.info(id).activity !== "waiting") throw new MirrorSendRefused("question-not-shown", ANSWER_MESSAGES["question-not-shown"]!);
      const out = await this.d.exec(s.container, ["python3", "-I", "-c", MIRROR_ANSWER, MIRROR_PANE, String(pane.pid), AGENT_RUNTIMES.join(","), pane.start, "claude", ""], 15_000, JSON.stringify(plan));
      let got: { ok?: unknown; error?: unknown } | null = null;
      try { got = JSON.parse(out.stdout); } catch { got = null; }
      if (out.code !== 0 || out.timedOut || got === null || typeof got !== "object") throw new MirrorSendRefused("pane-changed", ANSWER_UNKNOWN);
      if (got.ok !== true) {
        const code = typeof got.error === "string" && (got.error in ANSWER_MESSAGES || got.error in SEND_MESSAGES) ? got.error as MirrorSendError | MirrorAnswerError : "pane-changed";
        throw new MirrorSendRefused(code, ANSWER_MESSAGES[code] ?? SEND_MESSAGES[code as MirrorSendError] ?? ANSWER_UNKNOWN);
      }
      typed.add(requestId);
    } finally {
      this.sending.delete(id);
    }
    void this.refresh(id);
  }

  /** The listener's answer, or the refusal when it gave none. Every failure but the listener's `no-session` leaves it
   *  unknown whether the text was typed: no answer in time, the Mac gone (MacHost does not tell a request never sent
   *  from one whose answer was lost), the pane probe after the paste failing (a 502). That is said as such and never
   *  retried: a retry could submit the message twice. */
  private async typeOnMac(id: string, req: MacTypeRequest): Promise<{ ok?: unknown; error?: unknown }> {
    let out: unknown;
    // Checked here, outside the try and right before the request: a Mac that went offline since send() looked, or is
    // not configured, refuses with its own 503 because nothing was sent. MacHost.type() checks again synchronously, so
    // an offline/unavailable error from the call below can only be one raised after the request went out: unknown.
    this.mac().requireOnline();
    try { out = await this.mac().type(id, req); }
    catch (e) {
      if (e instanceof ListenerError && e.code === "no-session") throw new MirrorSendRefused("agent-not-running", SEND_MESSAGES["agent-not-running"]);
      this.log(`mirror ${id}: a message sent to the Mac pane has an unknown outcome: ${(e as Error).message}`);
      throw new MirrorSendRefused("pane-changed", SEND_UNKNOWN);
    }
    const r = out as { ok?: unknown; error?: unknown } | null;
    if (typeof r !== "object" || r === null || (r.ok !== true && typeof r.error !== "string")) {
      this.log(`mirror ${id}: a message sent to the Mac pane has an unknown outcome: the listener's answer is neither ok nor a refusal`);
      throw new MirrorSendRefused("pane-changed", SEND_UNKNOWN);
    }
    return r;
  }
}
