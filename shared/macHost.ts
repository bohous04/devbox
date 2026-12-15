// Wire types between devd and the Mac listener for local-Mac sessions.
export interface MacProject { name: string; path: string; origin: string | null }
export interface MacProjectsList { roots: string[]; projects: MacProject[]; skipped: { path: string; reason: string }[] }
export interface MacListenerError { error: string; code: string; files?: string[] }

export type MacAgent = "claude" | "codex";
export interface MacStartRequest {
  id: string; repoPath: string; worktreeName: string; branch: string; agent: MacAgent;
  accountId: string; secret: string; devdUrl: string;
  env: Record<string, string>;                 // OTEL_* and friends from devd
  claude?: { mcpConfig: string; denyTools: string[] }; // JSON for --mcp-config (argv, no disk); tools denied in settings
  codex?: { configOverrides: string[] };       // each passed as `-c <value>`
  prompt?: string;
}
export interface MacStartResult { worktree: string; branch: string; base: string; archivedBranch: string | null; tmux: string }
export interface MacEndResult { keptWorktree: string | null }
export interface MacSessionsList { sessions: { id: string; tmux: string }[] }
export const macTmuxName = (id: string) => id; // session ids already start with "dev-" (nextSessionId)

// The Chat view of a Mac session: devd names the session, account and conversation, the listener finds the files.
/** Where devd's mirror stopped reading. `home`: Codex, the account id of the home it read from. */
export interface MacTranscriptCursor { sid: string | null; offset: number; ino: number; headLen: number; headHash: string; home?: string }
export type MacTranscriptRequest =
  | { agent: "claude"; conversationId: string; cursor: MacTranscriptCursor; budget: number; lineCap: number }
  | { agent: "codex"; accountId: string; conversationId: string; cursor: MacTranscriptCursor; budget: number; lineCap: number };
/** The fields MIRROR_CODEX_READ prints (CodexRead in devd/src/codexMirror.ts); `{id: null}`: no transcript of it yet. */
export type MacTranscriptChunk = { id: null }
  | { id: string; ino: number; size: number; headLen: number; headHash: string; next: number; skipped: number; rewritten: boolean; lines: string[] };
/** The pane's agent process devd expects (pid and ps start), and the conversation a Codex title must name. */
export interface MacTypeRequest { pid: number; start: string; agents: string[]; kind: "claude" | "codex"; thread: string; text: string }
export type MacTypeResult = { ok: true } | { error: string };
