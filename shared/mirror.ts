import type { AgentCommand } from "./commands";
import type { ThreadSnapshot } from "./thread";

/** Why a message cannot go into the tmux pane right now (`POST /api/sessions/:id/mirror/messages` answers 409 with it,
 *  and `MirrorInfo.sendBlock` names it ahead of time when devd already knows). Clients show it as the composer's lock
 *  reason, next to Open terminal. */
export type MirrorSendError =
  | "agent-not-running" | "agent-waiting-in-terminal" | "codex-send-unsupported" | "terminal-has-draft" | "terminal-not-ready" | "terminal-scrolled"
  | "conversation-unknown" | "unsupported-agent" | "pane-changed" | "not-submitted";

/** The goal a terminal's Claude works toward (`/goal`): it keeps going until the condition holds. */
export interface MirrorGoal {
  condition: string;
  /** When it was set (ms). */
  since: number;
}

/** What the mirror of a tmux session's `main` pane knows (devd/src/transcriptMirror.ts).
 *  - `live`: the pane runs Claude Code or Codex and its transcript (Codex: rollout) is being read;
 *  - `agent-exited`: the pane is there, but no agent runs in it (a shell);
 *  - `no-pane`: no `main` pane (stopped container, killed tmux session);
 *  - `unresolved`: Claude or Codex runs, but devd could not tell which conversation it is on (Codex: until a hook
 *    event of it names one), or could not read it (a Mac session's transcript the listener did not give; the lock
 *    says why);
 *  - `unsupported`: another agent (Grok, Antigravity, …): no mirror yet. */
export interface MirrorInfo {
  state: "live" | "agent-exited" | "no-pane" | "unresolved" | "unsupported";
  /** The pane agent's label ("Claude Code", "Codex"); null when none runs. */
  agent: string | null;
  /** Claude's session id or the Codex thread id the mirror reads; null when none. */
  conversationId: string | null;
  /** Claude: what it reports in its session file. Codex: `waiting` from its hook events, else `busy` while the
   *  rollout's turn runs. null when unknown. */
  activity: "idle" | "busy" | "waiting" | null;
  /** The agent waits for an answer only the terminal can give (a permission prompt, a question). */
  terminalPrompt: { text: string } | null;
  /** Why sending would be refused now; null = devd knows no reason (the send itself still checks the screen). */
  sendBlock: { code: MirrorSendError; message: string } | null;
  /** Messages typed while the agent worked that are not in the conversation yet, oldest first: Claude's queue as its
   *  transcript records it, then what devd typed that the transcript has not shown yet. Empty unless `live`. */
  queued: string[];
  /** The `/` commands a message to a live Claude may start with: Claude Code's own and the skills its transcript lists.
   *  null for any other pane (Codex takes no command from the chat). */
  commands: AgentCommand[] | null;
  /** A live Claude's goal still to be met; null when it has none, and for any other pane. */
  goal: MirrorGoal | null;
}

/** `GET /api/sessions/:id/mirror`. The snapshot has the chat thread's shape, so clients render it unchanged. */
export interface MirrorResponse {
  snapshot: ThreadSnapshot;
  mirror: MirrorInfo;
}
