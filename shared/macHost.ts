// Wire types between devd and the Mac listener for local-Mac sessions.
export interface MacProject { name: string; path: string; origin: string | null }
export interface MacProjectsList { roots: string[]; projects: MacProject[]; skipped: { path: string; reason: string }[] }
/** `accountId`: a switch-account error only, the account the session's record names when the error is answered (absent
 *  when the listener has no record of the session). */
export interface MacListenerError { error: string; code: string; files?: string[]; accountId?: string }

export type MacAgent = "claude" | "codex";
export interface MacStartRequest {
  id: string; repoPath: string; worktreeName: string; branch: string; agent: MacAgent;
  accountId: string; secret: string; devdUrl: string;
  env: Record<string, string>;                 // OTEL_* and friends from devd
  claude?: { mcpConfig: string; denyTools: string[] }; // JSON for --mcp-config (argv, no disk); tools denied in settings
  codex?: { configOverrides: string[] };       // each passed as `-c <value>`
  prompt?: string;
  continue?: MacStartContinue;
}
/** In a handoff prompt: the listener puts the path of the ended transcript it wrote there. */
export const HANDOFF_PATH_TOKEN = "{{ended-transcript}}";
/** A start that continues an ended session on its branch, at the commit it ended on. */
export interface MacStartContinue {
  branch: string;         // the ended session's branch (session/<name>)
  head: string;           // the 40- or 64-hex commit it ended on (MacEndResult.head)
  adoptWorktree: boolean; // the ended session kept its worktree <worktreeRoot>/<name>: take it over in place
  resume?: string;        // conversation id: claude --resume <id> / codex resume <id>
  handoff?: string;       // the ended transcript as Markdown (at most 16 MiB); written to <sessionDir>/ended-transcript.md
}
/** `base`: on a continue, the commit continued on. `continued`: a continue only, what it continued in: the kept worktree
 *  in place, the ended branch in a new worktree of its old name, or a set-aside copy at that commit on the request's
 *  own branch and worktree. */
export interface MacStartResult {
  worktree: string; branch: string; base: string; archivedBranch: string | null; tmux: string;
  continued?: "kept-worktree" | "branch" | "set-aside-copy";
}
// head: the branch's commit before the end; null when the branch is gone or the listener had no session recorded.
export interface MacEndResult { keptWorktree: string | null; head: string | null }
export interface MacSessionsList { sessions: { id: string; tmux: string }[] }
/** A Claude session's switch to another pool account: devd's env and Claude flags for that account, as a start sends them. */
export interface MacSwitchRequest { accountId: string; env: Record<string, string>; claude: { mcpConfig: string; denyTools: string[] } }
/** `conversationId`: the conversation Claude runs on, the same before and after. */
export interface MacSwitchResult { outcome: "restarted" | "already-on-account"; conversationId: string }
/** Whether the Mac still has a conversation to resume; Codex's is looked up in the named account's home only. */
export type MacConversationCheck = { agent: "claude"; conversationId: string } | { agent: "codex"; accountId: string; conversationId: string };
export type MacConversationFound = { found: true } | { found: false; reason: string };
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

/** Where a composer image lands in a Mac session's inbox: the absolute path on the Mac. */
export interface MacInboxResult { path: string }

// One home for what devd's chat-image staging and the listener's inbox both enforce, so a new image type
// cannot make every Mac upload a 400.
/** Images a chat message may carry, by the extension they are stored under, with their media type. */
export const THREAD_IMAGE_TYPES = { png: "image/png", jpg: "image/jpeg", webp: "image/webp", gif: "image/gif" } as const;
/** Per image, whoever uploads it (the dashboard sends at most 4 MB and 2048 px; Claude takes up to 5 MB and 8000 px). */
export const MAX_THREAD_IMAGE_BYTES = 5 * 1024 * 1024;
/** An image the agent names by path (a SendUserFile file, a path in its answer) that the chat previews: read where
 *  the agent runs, from its session's own folders (devd for a container, the listener for a Mac session). */
export const MAX_AGENT_IMAGE_BYTES = 10 * 1024 * 1024;

const startsWith = (b: Uint8Array, sig: number[], at = 0) => b.length >= at + sig.length && sig.every((x, i) => b[at + i] === x);
const ascii = (s: string) => [...s].map((c) => c.charCodeAt(0));

/** The image type by the file's own bytes (not its name or the request's claim); null for anything else. */
export function sniffImage(b: Uint8Array): keyof typeof THREAD_IMAGE_TYPES | null {
  if (startsWith(b, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return "png";
  if (startsWith(b, [0xff, 0xd8, 0xff])) return "jpg";
  if (startsWith(b, ascii("GIF87a")) || startsWith(b, ascii("GIF89a"))) return "gif";
  if (startsWith(b, ascii("RIFF")) && startsWith(b, ascii("WEBP"), 8)) return "webp";
  return null;
}

/** A stored chat image's name: `<uuid>.<ext>`; group 1 is the extension. */
export const THREAD_IMAGE_NAME = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.(png|jpg|webp|gif)$/;
