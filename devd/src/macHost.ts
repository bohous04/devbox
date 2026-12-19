import type { Database } from "bun:sqlite";
import { macTmuxName, type MacAgent, type MacConversationCheck, type MacConversationFound, type MacEndResult, type MacInboxResult, type MacProject, type MacProjectsList, type MacStartContinue, type MacStartRequest, type MacStartResult, type MacSwitchRequest, type MacSwitchResult, type MacTranscriptRequest, type MacTypeRequest, type MacTypeResult } from "../../shared/macHost";
import { listSessions, updateSession, type SessionRow } from "./db";
import { isPlaneServer, macClaudeMcpConfig, macCodexMcpOverrides, macMcpServers, PLANE_DELETE_TOOLS } from "./claudeSetup";
import { ListenerError, type ListenerClient } from "./listener";
import { macOtelResourceAttributes } from "./sessions";

/** The listener did not answer (network failure, timeout): the Mac is asleep, off the tailnet or the listener is down. */
export class MacOfflineError extends Error {
  readonly code = "mac-offline";
  constructor(reason: string) {
    super(`the Mac is offline: ${reason}`);
    this.name = "MacOfflineError";
  }
}

/** Mac sessions cannot start here: not configured, the vault is locked, or no pool account to run on. */
export class MacUnavailableError extends Error {
  readonly code = "mac-unavailable";
  constructor(message: string) {
    super(message);
    this.name = "MacUnavailableError";
  }
}

/** What SessionManager needs of the Mac. Every method refuses with its reason; none falls back to anything. */
export interface MacOps {
  /** Before a start: configured, vault unlocked (the MCP servers live there), Mac not known offline. */
  requireReady(): void;
  /** Before end, changes and the terminal: the vault is not needed, and a devd restart locks it. */
  requireOnline(): void;
  ensureRepo(repo: string, cloneUrl: string): Promise<{ path: string; cloned: boolean }>;
  lease(agent: MacAgent, sessionId: string, label: string, project: string, repo: string): { accountId: string; label: string };
  startRequest(x: { id: string; project: string; repo: string; repoPath: string; worktreeName: string; branch: string; agent: MacAgent; accountId: string; accountLabel: string; secret: string; prompt?: string; continue?: MacStartContinue }): MacStartRequest;
  start(req: MacStartRequest): Promise<MacStartResult>;
  end(id: string, o: { force: boolean; keepWorktree: boolean }): Promise<MacEndResult>;
  changes(id: string): Promise<string[] | null>;
  /** Before a continue resumes: whether the Mac still has the ended session's conversation. */
  conversation(req: MacConversationCheck): Promise<MacConversationFound>;
}

export interface MacHostDeps {
  db: Database; listener: ListenerClient;
  /** How agents on the Mac reach devd (hooks, OTEL): DEVD_MAC_URL. Unset = Mac sessions are off. */
  devdUrl: string | undefined;
  listenerConfigured: () => boolean;
  vaultReady: () => boolean;
  mcpServers: () => Record<string, unknown>;
  /** The pool's choice for this session; `project`/`repo` are the open's own, so a pinned project is honoured. */
  claudeLease: (sessionId: string, label: string, project: string, repo: string) => { accountId: string | null; label: string | null };
  /** Throws (with a status) when no Codex account can take the session. */
  codexSelect: () => { accountId: string; label: string };
  log?: (sessionId: string, type: string, data: unknown) => void;
}

type Health = { online: true } | { online: false; reason: string };

/** Brings the Mac rows in line with the tmux sessions the listener reports: a running row without its tmux session
 *  becomes stopped, a stopped row with one becomes running (this is also how a devd restart re-adopts them).
 *  Rows under an open/end (`busy`), and rows created at or after `startedAt`, are left alone: `present` was listed
 *  before such an open finished, so it cannot know the row. Returns the changed ids. */
export function reconcileMacRows(
  db: Database, present: ReadonlySet<string>, busy: (id: string) => boolean,
  log: (id: string, type: string) => void, startedAt = Infinity,
): string[] {
  const changed: string[] = [];
  for (const s of listSessions(db)) {
    if (s.host !== "mac" || busy(s.id) || s.created_at >= startedAt) continue;
    const live = present.has(macTmuxName(s.id));
    if (s.status === "running" && !live) { updateSession(db, s.id, { status: "stopped" }); log(s.id, "mac-tmux-gone"); changed.push(s.id); }
    else if (s.status === "stopped" && live) { updateSession(db, s.id, { status: "running" }); log(s.id, "mac-readopted"); changed.push(s.id); }
  }
  return changed;
}

export class MacHost implements MacOps {
  /** null = not known yet: nothing has asked the listener. */
  protected health: Health | null = null;

  /** Called with the Mac row ids whose state (row status, hostOffline) just changed. */
  onChange?: (ids: string[]) => void;

  constructor(private readonly d: MacHostDeps) {}

  hostOffline(): boolean { return this.online() === false; }

  /** Asks the listener for its tmux sessions: a failure marks the Mac offline with the reason, an answer marks it
   *  online and reconciles the Mac rows. A no-op while Mac sessions are not configured. */
  async poll(busy: (id: string) => boolean): Promise<void> {
    if (!this.d.devdUrl || !this.d.listenerConfigured()) return;
    const startedAt = Date.now();
    const macIds = () => listSessions(this.d.db).filter((s) => s.host === "mac").map((s) => s.id);
    const busyAtStart = new Set(macIds().filter(busy));
    const wasOffline = this.hostOffline();
    let list;
    try { list = await this.d.listener.macSessions(); }
    catch (e) {
      this.health = { online: false, reason: e instanceof Error ? e.message : String(e) };
      if (!wasOffline) this.onChange?.(macIds());
      return;
    }
    this.health = { online: true };
    const changed = reconcileMacRows(
      this.d.db, new Set(list.sessions.map((x) => x.tmux)), (id) => busyAtStart.has(id) || busy(id),
      (id, type) => this.d.log?.(id, type, {}), startedAt,
    );
    const ids = wasOffline ? macIds() : changed;
    if (ids.length) this.onChange?.(ids);
  }

  online(): boolean | null { return this.health ? this.health.online : null; }
  offlineReason(): string | null { return this.health && !this.health.online ? this.health.reason : null; }

  private devdUrl(): string {
    if (!this.d.devdUrl) throw new MacUnavailableError("Mac sessions are not configured: set DEVD_MAC_URL");
    return this.d.devdUrl;
  }

  private requireConfigured(): void {
    this.devdUrl();
    if (!this.d.listenerConfigured()) throw new MacUnavailableError("the listener is not configured (DEVD_LISTENER_URL / listenerToken)");
  }

  private requireNotOffline(): void {
    if (this.health && !this.health.online) throw new MacOfflineError(this.health.reason);
  }

  requireReady(): void {
    this.requireConfigured();
    if (!this.d.vaultReady()) throw new MacUnavailableError("the vault is locked: unlock it first");
    this.requireNotOffline();
  }

  requireOnline(): void {
    this.requireConfigured();
    this.requireNotOffline();
  }

  lease(agent: MacAgent, sessionId: string, label: string, project: string, repo: string): { accountId: string; label: string } {
    if (agent === "codex") return this.d.codexSelect();
    const r = this.d.claudeLease(sessionId, label, project, repo);
    // Starting without a pool account would run on whatever the Mac's default login is: the wrong account, silently.
    if (r.accountId === null || r.label === null) throw new MacUnavailableError("no Claude pool account is available for a Mac session");
    return { accountId: r.accountId, label: r.label };
  }

  startRequest(x: Parameters<MacOps["startRequest"]>[0]): MacStartRequest {
    const devdUrl = this.devdUrl();
    const env = this.agentEnv(devdUrl, x.id, x.project, x.repo, x.accountLabel);
    const servers = this.macServers(x.id);
    let agentConfig: Pick<MacStartRequest, "claude" | "codex">;
    if (x.agent === "claude") agentConfig = { claude: this.claudeConfig(servers) };
    else {
      const { overrides, skipped } = macCodexMcpOverrides(servers);
      if (skipped.length) this.d.log?.(x.id, "mac-mcp-skipped", { names: skipped });
      agentConfig = { codex: { configOverrides: overrides } };
    }
    return {
      id: x.id, repoPath: x.repoPath, worktreeName: x.worktreeName, branch: x.branch, agent: x.agent,
      accountId: x.accountId, secret: x.secret, devdUrl, env, ...agentConfig,
      ...(x.prompt !== undefined ? { prompt: x.prompt } : {}),
      ...(x.continue !== undefined ? { continue: x.continue } : {}),
    };
  }

  private agentEnv(devdUrl: string, id: string, project: string, repo: string, accountLabel: string): Record<string, string> {
    return {
      CLAUDE_CODE_ENABLE_TELEMETRY: "1",
      OTEL_METRICS_EXPORTER: "otlp",
      OTEL_EXPORTER_OTLP_PROTOCOL: "http/json",
      OTEL_EXPORTER_OTLP_ENDPOINT: devdUrl,
      OTEL_METRIC_EXPORT_INTERVAL: "10000",
      OTEL_RESOURCE_ATTRIBUTES: macOtelResourceAttributes(id, project, repo, accountLabel),
    };
  }

  /** The vault's servers a Mac session can start; the container-only ones are logged on the session, not dropped silently. */
  private macServers(id: string): Record<string, unknown> {
    const { servers, containerOnly } = macMcpServers(this.d.mcpServers());
    if (containerOnly.length) this.d.log?.(id, "mac-mcp-container-only", { names: containerOnly });
    return servers;
  }

  private claudeConfig(servers: Record<string, unknown>): { mcpConfig: string; denyTools: string[] } {
    const mcpConfig = macClaudeMcpConfig(servers);
    // The VPS blocks these with deny rules in the shared Claude settings, which a Mac session does not read.
    const denyTools = Object.entries(servers)
      .filter(([, def]) => isPlaneServer((def as { args?: unknown }).args))
      .flatMap(([name]) => PLANE_DELETE_TOOLS.map((t) => `mcp__${name}__${t}`));
    return { mcpConfig, denyTools };
  }

  /** The relaunched Claude gets what a start on `accountId` would send, so the MCP servers come from the vault. */
  async switchAccount(s: SessionRow, accountId: string, accountLabel: string): Promise<MacSwitchResult> {
    this.requireReady();
    const req: MacSwitchRequest = {
      accountId, env: this.agentEnv(this.devdUrl(), s.id, s.project, s.repo, accountLabel), claude: this.claudeConfig(this.macServers(s.id)),
    };
    return this.call(() => this.d.listener.macSwitchAccount(s.id, req));
  }

  ensureRepo(repo: string, cloneUrl: string): Promise<{ path: string; cloned: boolean }> {
    return this.call(() => this.d.listener.macClone(repo, cloneUrl));
  }

  start(req: MacStartRequest): Promise<MacStartResult> { return this.call(() => this.d.listener.macStart(req)); }

  end(id: string, o: { force: boolean; keepWorktree: boolean }): Promise<MacEndResult> { return this.call(() => this.d.listener.macEnd(id, o)); }

  changes(id: string): Promise<string[] | null> { return this.call(() => this.d.listener.macChanges(id)); }

  conversation(req: MacConversationCheck): Promise<MacConversationFound> { return this.call(() => this.d.listener.macConversationCheck(req)); }

  /** The chat mirror's and the composer's calls: refused with the reason while the Mac is known offline, before any request. */
  async pane(id: string): Promise<unknown> { this.requireOnline(); return this.call(() => this.d.listener.macPane(id)); }

  async transcript(req: MacTranscriptRequest): Promise<unknown> { this.requireOnline(); return this.call(() => this.d.listener.macTranscript(req)); }

  async type(id: string, req: MacTypeRequest): Promise<MacTypeResult> { this.requireOnline(); return this.call(() => this.d.listener.macType(id, req)); }

  async agentImage(id: string, path: string): Promise<{ type: string; bytes: Uint8Array }> {
    this.requireOnline();
    return this.call(() => this.d.listener.macAgentImage(id, path));
  }

  async inboxImage(id: string, name: string, bytes: Uint8Array): Promise<MacInboxResult> {
    this.requireOnline();
    return this.call(() => this.d.listener.macInboxImage(id, name, bytes));
  }

  projects(): Promise<MacProjectsList> { return this.call(() => this.d.listener.macProjects()); }

  createProject(name: string): Promise<MacProject> { return this.call(() => this.d.listener.macCreateProject(name)); }

  /** The listener's own refusal passes through as itself. Its "not configured" error carries a status but is no
   *  answer from the Mac; an error without a status means no answer came at all (fetch failure, timeout). */
  private async call<T>(f: () => Promise<T>): Promise<T> {
    try { return await f(); }
    catch (e) {
      if (e instanceof ListenerError) throw e;
      const message = e instanceof Error ? e.message : String(e);
      if (typeof (e as { status?: unknown } | null)?.status === "number") throw new MacUnavailableError(message);
      throw new MacOfflineError(message);
    }
  }
}
