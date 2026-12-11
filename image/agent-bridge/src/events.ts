export interface TokenUsage {
  input: number;
  output: number;
  cacheCreation: number;
  cacheRead: number;
}

/** Claude's running usage totals at the last result; a resumed query continues from them. */
export interface UsageBaseline {
  usage: TokenUsage;
  costUsd: number;
}

/** What a harness adapter can do; reported with `thread.native` and stored by devd with the native thread. */
export interface Capabilities {
  resume: boolean;
  injectItems: boolean;
  liveModelSwitch: boolean;
  questions: boolean;
  images: boolean;
  backgroundVisibility: boolean;
}

/** `critic`: devd's automatic follow-up when its critic blocked the previous run (a `startTurn` with that origin). */
export type RunOrigin = "user" | "agent" | "continuation" | "critic";
export type RequestKind = "question" | "plan" | "approval";

export interface BackgroundWork {
  id: string;
  kind: "subagent" | "workflow" | "monitor" | "wakeup" | "declared-wait" | "command";
  label: string;
  holding: boolean;
  until?: number;
}

/** A slash command the agent runs when a message starts with `/name` (bridge 1.9.0). `description` and `hint` (what
 *  goes after the name) only when the agent gives them. */
export interface AgentCommand {
  name: string;
  description?: string;
  hint?: string;
}

export type BridgeEvent =
  // harness: "claude", "codex" or an ACP agent's id (ACP_AGENTS).
  | { type: "thread.native"; harness: "claude" | "codex" | (string & {}); nativeThreadId: string; account: string | null; model: string | null; caps?: Capabilities }
  // `origin` (bridge 1.3.0+) only for a critic follow-up; absent = the user's message.
  | { type: "run.queued"; runId: string; text: string; attachments: string[]; origin?: "critic" }
  | { type: "run.started"; runId: string; origin: RunOrigin; nativeThreadId: string | null; model: string | null }
  | { type: "message.delta"; runId: string; itemId: string; text: string }
  // attachments (bridge 1.4.0+): the user's images (paths under /inbox), only on a user message that has them.
  | { type: "message.final"; runId: string; itemId: string; role: "assistant" | "user"; text: string; attachments?: string[] }
  | { type: "tool.started"; runId: string; itemId: string; tool: string; input: unknown }
  | { type: "tool.finished"; runId: string; itemId: string; isError: boolean; output: string }
  | { type: "request.opened"; runId: string; requestId: string; kind: RequestKind; prompt: string; options?: { label: string; description?: string }[]; multiSelect?: boolean }
  | { type: "request.resolved"; requestId: string; answer: string | null; by: "user" | "expired" }
  | { type: "background.changed"; work: BackgroundWork[] }
  // usage is null when the harness reported no usage for this run.
  | { type: "run.completed"; runId: string; nativeThreadId: string; usage: TokenUsage | null; costUsd: number | null }
  | { type: "run.interrupted"; runId: string }
  // reason: the harness was rate-limited (an ACP agent's rate-limit error code; since bridge 1.12.0 also Claude's
  // usage-limit result and Codex's usageLimitExceeded); absent for any other failure.
  | { type: "run.failed"; runId: string; error: string; reason?: "rate-limited" }
  // awaitingTarget: restarted after a switch whose secret env was not persisted; no harness until devd re-sends
  // switchTarget. notice (bridge 1.5.0+): something the user must know about this start (state.json was rebuilt from
  // the log), shown in the thread.
  | { type: "bridge.started"; version: string; resumed: boolean; awaitingTarget?: boolean; notice?: string }
  // (bridge 1.5.0+) Something the user must know that is not about a run, shown in the thread as a notice: e.g. devd
  // asked for events the log no longer holds. tone "recap": Claude Code's recap of the session (its away summary),
  // which only devd's terminal mirror sends (transcriptMirror.ts); the bridge sends none.
  | { type: "bridge.notice"; text: string; tone?: "recap" }
  // (bridge 1.7.0) Reasoning effort of the current harness and model (effort.ts EffortState).
  // `unchecked` (1.8.0): levels taken before the model is known, checked against its list on the next message.
  | { type: "effort.state"; model: string | null; supported: string[] | null; effective: string | null; chosen: string | null; unchecked?: string[] }
  // (bridge 1.9.0) The current harness's slash commands, replacing any earlier list; sent after its thread.native. A
  // harness that runs none (Codex) sends no list.
  | { type: "commands.changed"; commands: AgentCommand[] }
  // (bridge 1.11.0) The target of devd's switch `switchId` is open (or its thread could not be resumed and a fresh one
  // is awaited: the bridge is on it all the same). Logged also by a bridge restarted mid-switch, so devd confirms a
  // switch whose answer it never got.
  | { type: "target.applied"; switchId: string; harness: "claude" | "codex" | (string & {}); account: string | null; model: string | null };

export interface LoggedEvent {
  seq: number;
  ts: number;
  event: BridgeEvent;
}
