// The Codex half of the tmux mirror (transcriptMirror.ts): reading a Codex rollout and mapping it onto thread events.
//
// Where the rollout is: `$CODEX_HOME/sessions/YYYY/MM/DD/rollout-<time>-<thread id>.jsonl` on the account's codex
// volume, which only the container mounts, so the read runs inside it (MIRROR_CODEX_READ). Which thread: Codex's hook
// events carry it (`notify_log.agent_session_id`, as codexHarvester attributes usage), and the pane's codex process
// keeps the rollouts of its conversations open (verified on 0.166.0, also the one left by `/new`): the newest hook-named
// thread whose rollout the pane's process has open is the conversation the pane is on (TranscriptMirror.codexThread
// adds the guards). That rules out another codex in the session (another window, `codex exec`) and a fresh codex before
// its first prompt, whose rollout does not exist yet. A `/new` conversation shows up with its first prompt's hook event.
// The running rollout stays plain `.jsonl`.
//
// Subagents (verified on 0.166.0): a spawned agent runs in the same process, with a rollout of its own that the process
// keeps open and whose session_meta has `source.subagent`. codexHarvester notes that a subagent sends no hook events
// (verified 2026-08-25), not re-checked on 0.166.0; the locate probe drops subagent rollouts from the open ones, so a
// subagent's thread can never be the choice either way.
//
// The rollout's shape (verified on codex-cli 0.166.0): `{timestamp, type, payload}` lines. A turn runs from
// `event_msg task_started` to `task_complete` (or `turn_aborted`); what the user typed is `event_msg item_completed`
// with a `UserMessage` item (older versions: `event_msg user_message`), a second one inside a running turn is a steer.
// `response_item` carries the model's side: `message` (role assistant; the user/developer ones are model input with
// injected context), `function_call`/`custom_tool_call` and their `*_output`, `reasoning` (dropped).
import type { MacTranscriptChunk } from "../../shared/macHost";
import type { BridgeEvent } from "../../shared/thread";
import { clipInput, clipOutput, type MapState, type Mapped } from "./transcriptMirror";

/** Lines read per exec: one exec returns at most about this many bytes of rollout (plus one line up to the cap). */
export const CODEX_CHUNK_BYTES = 1024 * 1024;
/** A rollout line longer than this is skipped unread (it all goes through docker exec within the script's alarm). */
export const CODEX_LINE_CAP = 4 * 1024 * 1024;

// The rollout read lives in shared/, where the listener runs it on the Mac too.
export { MIRROR_CODEX_READ } from "../../shared/mirrorProbes";

// The listener answers a Mac session's read with the same object, so the type has one home.
export type CodexRead = MacTranscriptChunk;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** null when the output is not what MIRROR_CODEX_READ prints (or it refused the file). */
export function parseCodexRead(stdout: string): CodexRead | null {
  let o: unknown;
  try { o = JSON.parse(stdout); } catch { return null; }
  return codexReadFrom(o);
}

/** null when `raw` is not what MIRROR_CODEX_READ prints: the listener's answer for a Mac session goes through it too,
 *  since the listener checks no more than its `id`. */
export function codexReadFrom(raw: unknown): CodexRead | null {
  if (typeof raw !== "object" || raw === null) return null;
  const o = raw as Record<string, unknown>;
  if (o.id === null) return { id: null };
  const num = (k: string) => typeof o[k] === "number" && Number.isSafeInteger(o[k]) && (o[k] as number) >= 0;
  if (typeof o.id !== "string" || !UUID.test(o.id) || !["ino", "size", "headLen", "next", "skipped"].every(num)
    || typeof o.headHash !== "string" || typeof o.rewritten !== "boolean" || !Array.isArray(o.lines) || !o.lines.every((l) => typeof l === "string")) return null;
  return o as CodexRead;
}

export interface CodexMapState extends MapState {
  /** The turn `task_started` opened; null between turns. */
  turn: string | null;
  /** Lines mapped so far: the id of an entry that has none of its own. */
  line: number;
  /** The last user message's text and which entry type carried it, for dropping the same prompt in the other type. */
  lastUser?: { legacy: boolean; text: string } | null;
}

export const newCodexMapState = (): CodexMapState => ({ openRun: null, lastRun: null, turn: null, line: 0 });

type Part = { type?: unknown; text?: unknown };

/** A tool's output: a string, or content parts (`input_text`, `input_image`). */
function outputText(output: unknown): string {
  if (typeof output === "string") return output;
  const parts = Array.isArray(output) ? output : (output as { content?: unknown } | null)?.content;
  if (typeof parts === "string") return parts;
  if (!Array.isArray(parts)) return "";
  return (parts as Part[]).map((p) => (typeof p?.text === "string" ? p.text : p?.type === "input_image" ? "[image]" : "")).filter(Boolean).join("\n");
}

/** What the user typed: its text parts, and how many images. */
function userInput(parts: unknown): { text: string; images: number } {
  if (!Array.isArray(parts)) return { text: "", images: 0 };
  const texts = (parts as Part[]).filter((p) => p?.type === "text" && typeof p.text === "string").map((p) => p.text as string);
  return { text: texts.join("\n"), images: (parts as Part[]).filter((p) => p?.type === "image" || p?.type === "local_image").length };
}

/** Maps rollout lines (one JSON entry each) of thread `thread` to thread events. Pure: `st` is updated in place and
 *  saved with the cursor. Reasoning, model input and every entry type it does not know are dropped. */
export function mapCodexLines(lines: string[], st: CodexMapState, thread: string, now: number): Mapped {
  const events: Mapped["events"] = [];
  const seen: string[] = [];
  for (const line of lines) {
    const n = ++st.line;
    let j: { timestamp?: unknown; type?: unknown; payload?: Record<string, unknown> };
    try { j = JSON.parse(line); } catch { continue; }
    if (typeof j !== "object" || j === null) continue;
    const parsed = typeof j.timestamp === "string" ? Date.parse(j.timestamp) : NaN;
    const ts = Number.isFinite(parsed) ? parsed : now;
    const push = (event: BridgeEvent) => events.push({ ts, event });
    const p = typeof j.payload === "object" && j.payload !== null ? j.payload : {};
    const lineId = `${thread}:${n}`;
    const endRun = (end: "completed" | "interrupted" | { error: string } = "completed") => {
      if (st.openRun === null) return;
      if (end === "completed") push({ type: "run.completed", runId: st.openRun, nativeThreadId: thread, usage: null, costUsd: null });
      else if (end === "interrupted") push({ type: "run.interrupted", runId: st.openRun });
      else push({ type: "run.failed", runId: st.openRun, error: end.error });
      st.openRun = null;
    };
    /** The turn's run, started by whatever it shows first: the user's message or the agent's own. */
    const run = (origin: "user" | "agent", runId = `mirror:${st.turn ?? lineId}`): string => {
      if (st.openRun !== null) return st.openRun;
      push({ type: "run.started", runId, origin, nativeThreadId: null, model: null });
      st.openRun = runId;
      st.lastRun = runId;
      return runId;
    };

    if (j.type === "compacted") { push({ type: "bridge.notice", text: "Conversation compacted" }); continue; }
    if (j.type === "event_msg") {
      if (p.type === "task_started") {
        endRun();
        st.turn = typeof p.turn_id === "string" && p.turn_id !== "" ? p.turn_id : lineId;
      } else if (p.type === "task_complete") {
        const error = (p.error as { message?: unknown } | null | undefined)?.message;
        if (typeof error === "string") {
          // The store shows a failed run as its error; a turn that failed before showing anything has no run.
          if (st.openRun === null) push({ type: "bridge.notice", text: error });
          endRun({ error });
        } else endRun();
        st.turn = null;
      } else if (p.type === "turn_aborted") {
        endRun("interrupted");
        st.turn = null;
      } else {
        const item = p.type === "item_completed" ? p.item as { type?: unknown; id?: unknown; content?: unknown } | undefined : undefined;
        const legacy = p.type === "user_message" && typeof p.message === "string";
        if (item?.type !== "UserMessage" && !legacy) continue;
        const input = legacy ? { text: p.message as string, images: Array.isArray(p.images) ? p.images.length : 0 } : userInput(item!.content);
        if (input.text.trim() === "" && input.images === 0) continue;
        // No 0.154–0.166 rollout seen writes both `user_message` and `UserMessage`, but a version that does would
        // otherwise show each prompt twice: the same text right after itself in the other type is one prompt.
        const last = st.lastUser;
        st.lastUser = { legacy, text: input.text };
        if (last && last.legacy !== legacy && last.text === input.text) continue;
        const text = [input.text, ...Array(input.images).fill("[image]")].filter(Boolean).join("\n");
        const key = typeof item?.id === "string" ? item.id : lineId;
        // A message sent into a running turn (a steer): a run holds one prompt, so what follows is a run of its own.
        const steer = st.openRun !== null;
        endRun();
        push({ type: "message.final", runId: run("user", steer ? `mirror:${st.turn ?? lineId}:${key}` : undefined), itemId: `user:${key}`, role: "user", text });
        seen.push(input.text);
      }
      continue;
    }
    if (j.type !== "response_item") continue;
    const id = typeof p.id === "string" && p.id !== "" ? p.id : lineId;
    if (p.type === "message" && p.role === "assistant" && Array.isArray(p.content)) {
      const text = (p.content as Part[]).filter((x) => x?.type === "output_text" && typeof x.text === "string").map((x) => x.text as string).join("\n");
      if (text.trim() !== "") push({ type: "message.final", runId: run("agent"), itemId: id, role: "assistant", text });
    } else if ((p.type === "function_call" || p.type === "custom_tool_call") && typeof p.call_id === "string" && typeof p.name === "string") {
      let input: unknown = p.type === "function_call" ? p.arguments : p.input;
      if (p.type === "function_call" && typeof input === "string") { try { input = JSON.parse(input); } catch { /* shown as the raw string */ } }
      push({ type: "tool.started", runId: run("agent"), itemId: p.call_id, tool: p.name, input: clipInput(input ?? null) });
    } else if (p.type === "local_shell_call" && typeof p.call_id === "string") {
      push({ type: "tool.started", runId: run("agent"), itemId: p.call_id, tool: "shell", input: clipInput(p.action ?? null) });
    } else if ((p.type === "function_call_output" || p.type === "custom_tool_call_output") && typeof p.call_id === "string") {
      const runId = st.openRun ?? st.lastRun;
      const failed = (p.output as { success?: unknown } | null)?.success === false;
      if (runId !== null) push({ type: "tool.finished", runId, itemId: p.call_id, isError: failed, output: clipOutput(outputText(p.output)) });
    }
  }
  return { events, seen };
}
