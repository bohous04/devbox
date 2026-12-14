import type { AgentName, TreeProject } from "./api";
import type { MacProjectsList } from "../../shared/macHost";

// The "New session" cascade (mirrors cli/src/picker.ts, without recents — the dashboard has none).
export const SOLO = "claudeSolo";

// Mirrors devd/src/agents.ts (the dashboard is deliberately separated from devd sources, see
// SessionLive in api.ts) — only the fields the dashboard needs: label for the select,
// short for the badge/heading, yolo for the option caption, runtime for chat (the harness the
// chat bridge runs, and so the models a chat session offers), proxy (usesProxy in devd/src/agents.ts —
// proxy profiles go through CLIProxyAPI/OpenRouter), acp/acpLive/chatOnly for the runtime
// blocks (an ACP agent runs in chat only once it passed its live check; a chat-only one has no tmux launcher).
// The order is the UI order,
// same as AGENT_IDS in devd (default first, then proxy variants, then standalone CLIs).
// Parity with devd is guarded by a test in newSession.test.ts that compares both tables directly —
// a silent drift could not be detected otherwise, because production code must not import
// devd here (the dashboard is a vite bundle for the browser, devd is a server).
export interface AgentProfile {
  label: string; short: string; yolo: boolean; proxy: boolean; runtime: "claude" | "codex" | "grok" | "agy" | "vibe";
  acp?: "grok" | "antigravity" | "vibe"; acpLive?: true; chatOnly?: true;
}

export const AGENT_PROFILES: Record<AgentName, AgentProfile> = {
  claude:        { label: "Claude Code",        short: "Claude",      yolo: true, proxy: false, runtime: "claude" },
  "claude-gemini": { label: "Claude Code + Gemini", short: "Claude+Gemini", yolo: true, proxy: true, runtime: "claude" },
  "claude-openrouter": { label: "Claude Code + OpenRouter", short: "Claude+OR", yolo: true, proxy: true, runtime: "claude" },
  codex:         { label: "Codex",              short: "Codex",       yolo: true, proxy: false, runtime: "codex" },
  grok:          { label: "Grok Build",         short: "Grok",        yolo: true, proxy: false, runtime: "grok", acp: "grok", acpLive: true },
  antigravity:   { label: "Antigravity",        short: "Antigravity", yolo: true, proxy: false, runtime: "agy", acp: "antigravity" },
  vibe:          { label: "Mistral Vibe",       short: "Vibe",        yolo: true, proxy: false, runtime: "vibe", acp: "vibe", acpLive: true, chatOnly: true },
};

export const AGENT_IDS = Object.keys(AGENT_PROFILES) as AgentName[];

// Mirrors chatRuntimeBlock from devd/src/agents.ts: the chat bridge runs the Claude and Codex harnesses (the proxy
// profiles run Claude Code) and the ACP agents that passed their live check (devd refuses anything else with this
// same message).
export function chatRuntimeBlock(agent: AgentName): string | null {
  const { runtime, label, acp, acpLive } = AGENT_PROFILES[agent];
  const harness = runtime === "claude" || runtime === "codex" ? runtime : acp;
  if (harness === undefined || (acp !== undefined && !acpLive)) return `${label} is not available in chat sessions yet`;
  return null;
}

// Mirrors tmuxRuntimeBlock from devd/src/agents.ts: a chat-only profile has no tmux launcher.
export function tmuxRuntimeBlock(agent: AgentName): string | null {
  const { chatOnly, label } = AGENT_PROFILES[agent];
  return chatOnly ? `${label} runs only in chat sessions` : null;
}

/** The runtime the form starts a session in: the wanted one, unless it is blocked for this agent and the other
 *  is not — then the other, with the notice shown under the toggle (mirrors runtimeForOmitted in devd/src/agents.ts,
 *  which does the same for a request that names no runtime). */
export function runtimeChoice(wanted: "tmux" | "chat", chatBlock: string | null, tmuxBlock: string | null): { runtime: "tmux" | "chat"; notice: string | null } {
  const other = wanted === "chat" ? "tmux" : "chat";
  const blocked = wanted === "chat" ? chatBlock : tmuxBlock;
  const otherBlocked = wanted === "chat" ? tmuxBlock : chatBlock;
  if (blocked === null || otherBlocked !== null) return { runtime: wanted, notice: null };
  return { runtime: other, notice: `${blocked}, so this session runs in ${other}` };
}

/** The form's runtime once the configured default arrives: a runtime the user picked meanwhile stays (S6-R18). */
export function runtimeAfterDefault(picked: "tmux" | "chat" | null, def: "tmux" | "chat"): "tmux" | "chat" {
  return picked ?? def;
}

/** The repo's running sessions of the other runtime than the form's: the form names its runtime, so devd would not
 *  join them, and starting would put a second container next to a live session — the form offers to open them. */
export function runningInOtherRuntime<T extends { runtime?: "tmux" | "chat"; status: "running" | "stopped" }>(repoSessions: T[], runtime: "tmux" | "chat"): T[] {
  return repoSessions.filter((s) => s.status === "running" && (s.runtime ?? "tmux") !== runtime);
}

/** Normalizes text to a profile — mirrors `agentNameFor` from devd/src/agents.ts
 *  (it cannot be imported here — this is a vite bundle for the browser). `agent` comes
 *  from the API as a plain string; the fallback to claude is the same as in devd and
 *  agent-launch.sh — an unknown profile must not bring down the UI. */
export function agentNameFor(agent: string | null | undefined): AgentName {
  return agent !== null && agent !== undefined && Object.hasOwn(AGENT_PROFILES, agent)
    ? (agent as AgentName)
    : "claude";
}

/** Profile for a value that is really just text. `AGENT_PROFILES[s.agent]`
 *  is a trap: an unknown value returns `undefined` and reading `.short` on it crashes the render
 *  of the whole sessions page — so always go through agentNameFor. */
export function profileFor(agent: string | null | undefined): AgentProfile {
  return AGENT_PROFILES[agentNameFor(agent)];
}

// Default agent for a repo = the remembered choice from the tree (repo_prefs), otherwise claude.
// claudeSolo is not a real repo; its memory hangs on the project as soloAgent.
export function defaultAgentFor(tree: TreeProject[], folder: string, project: string, repo: string): AgentName {
  const proj = tree.find((p) => p.folder === folder && p.project === project);
  if (!proj) return "claude";
  if (repo === SOLO) return proj.soloAgent ?? "claude";
  return proj.repos.find((r) => r.name === repo)?.agent ?? "claude";
}

export function folderChoices(tree: TreeProject[]): string[] {
  return [...new Set(tree.map((p) => p.folder))].sort();
}

export function projectChoices(tree: TreeProject[], folder: string): string[] {
  return tree.filter((p) => p.folder === folder).map((p) => p.project).sort();
}

// Flat folders (repos directly under the folder) are folded in the tree into one project
// named like the folder (project === folder). Such a folder — and in general any folder
// with a single project — makes the middle "Project" step pure friction (on mobile
// it looks like "the folder has no subfolders → nothing to pick"). We auto-select it.
export function soleProject(tree: TreeProject[], folder: string): string | null {
  const ps = projectChoices(tree, folder);
  return ps.length === 1 ? ps[0] : null;
}

// `bare` = the repo is in the new layout, so every session on it gets its own worktree
// and branch. In the old layout a second session shares files and branch with the first — "New
// session" must say so, not do it silently.
export interface RepoChoice { value: string; label: string; cloned: boolean; bare?: boolean; cloneUrl?: string }

export function repoChoices(tree: TreeProject[], folder: string, project: string): RepoChoice[] {
  const proj = tree.find((p) => p.folder === folder && p.project === project);
  const repos = (proj?.repos ?? [])
    .map((r) => ({ value: r.name, label: r.cloned ? `${r.name} (cloned)` : r.name, cloned: r.cloned, bare: r.bare, cloneUrl: r.cloneUrl }))
    .sort((a, b) => a.value.localeCompare(b.value));
  return [...repos, { value: SOLO, label: SOLO, cloned: false }];
}

/** Sessions that exist on this repo. Sorted by id, so the first in the list
 *  is the one without the ordinal suffix.
 *
 *  Status is deliberately NOT filtered: a stopped session still occupies its id, ports
 *  and worktree, and "Open" starts it back up, so for the question "should I offer a new one?"
 *  it counts the same as a running one. Hence `sessionsFor`, not `runningSessionsFor` —
 *  the name would lie. */
export function sessionsFor<T extends { project: string; repo: string; id: string }>(
  sessions: T[], project: string, repo: string,
): T[] {
  return sessions.filter((s) => s.project === project && s.repo === repo)
    .sort((a, b) => a.id.localeCompare(b.id));
}

/** What the New session page's send does. Typed text with an existing session of the repo is asked about ("ask"),
 *  never sent to one side by itself; an empty box opens that session; otherwise a new one starts. */
export type SendPlan = "open" | "ask" | "new";
export function sendPlan(prompt: string, reusable: unknown | null): SendPlan {
  if (reusable === null) return "new";
  return prompt === "" ? "open" : "ask";
}

/** The Continue choice's line when typed text meets an existing session: whether the message goes there, and that an
 *  effort chosen on this page does not (devd takes it on a new session only; it is set in that thread instead). */
export function continueDetail(takesPrompt: boolean, effortChosen: boolean): string {
  const message = takesPrompt ? "Your message goes to that session."
    : "Opens it without your message: its agent is already running, so the message would not reach it.";
  return effortChosen ? `${message} Effort applies to a new session only — set it in the thread.` : message;
}

/** Whether continuing `s` can take the typed message: a running terminal's agent has already read its prompt file
 *  (devd refuses one there). */
export function continueTakesPrompt(s: { status: "running" | "stopped" }, runtime: "tmux" | "chat"): boolean {
  return !(runtime === "tmux" && s.status === "running");
}

/** Where a new session runs: the VPS container, or the owner's Mac (a tmux session in a worktree there). */
export type Where = "vps" | "mac";

/** Mirrors devd's openOnMac: the Mac runs these two agents only. */
export const MAC_AGENTS: AgentName[] = ["claude", "codex"];

export function macAgentBlock(agent: AgentName): string | null {
  return MAC_AGENTS.includes(agent) ? null : "Mac sessions run Claude or Codex";
}

/** The agent a Mac start uses for `wanted`, and the line saying why it differs (never a silent substitution). */
export function macAgentFor(wanted: AgentName): { agent: AgentName; notice: string | null } {
  if (macAgentBlock(wanted) === null) return { agent: wanted, notice: null };
  return { agent: "claude", notice: `${profileFor(wanted).short} can't run on the Mac — picked ${AGENT_PROFILES.claude.label}.` };
}

/** What a Mac session starts from: a devbox project (cloned on the Mac on first use) or a folder already there. The
 *  dashboard always sends the tree's `cloneUrl`; devd resolves it from the VPS clone only for clients that omit it. */
export type MacSource =
  | { kind: "devbox"; folder: string; project: string; repo: string; cloneUrl?: string }
  | { kind: "local"; path: string };

export type MacStartBody =
  & ({ localPath: string } | { folder: string; project: string; repo: string; cloneUrl?: string })
  & { host: "mac"; agent: AgentName; runtime: "tmux"; fresh: true; prompt?: string; requestId?: string };

/** The POST /api/sessions body of a Mac start. devd takes exactly one source (localPath, or folder/project/repo), and a
 *  Mac start is always a new tmux session, hence `fresh` and `runtime`. */
export function macStartBody(src: MacSource, agent: AgentName, prompt: string, requestId?: string): MacStartBody {
  const source = src.kind === "local"
    ? { localPath: src.path }
    : { folder: src.folder, project: src.project, repo: src.repo, ...(src.cloneUrl ? { cloneUrl: src.cloneUrl } : {}) };
  return { host: "mac", ...source, agent, runtime: "tmux", fresh: true, ...(prompt ? { prompt } : {}), ...(requestId ? { requestId } : {}) };
}

/** The "On this Mac" list's rows; a folder without an origin says so, since only a devbox project can be pushed. */
export function macSourceChoices(list: MacProjectsList): { key: string; label: string; detail: string }[] {
  return list.projects.map((p) => ({ key: p.path, label: p.name, detail: `${p.path} · ${p.origin ?? "no remote"}` }));
}
