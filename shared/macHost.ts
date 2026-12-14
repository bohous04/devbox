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
