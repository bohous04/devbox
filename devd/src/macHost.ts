import type { Database } from "bun:sqlite";
import type { MacAgent, MacEndResult, MacProject, MacProjectsList, MacStartRequest, MacStartResult } from "../../shared/macHost";
import { macClaudeMcpConfig, macCodexMcpOverrides } from "./claudeSetup";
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
  startRequest(x: { id: string; project: string; repo: string; repoPath: string; worktreeName: string; branch: string; agent: MacAgent; accountId: string; accountLabel: string; secret: string; prompt?: string }): MacStartRequest;
  start(req: MacStartRequest): Promise<MacStartResult>;
  end(id: string, o: { force: boolean; keepWorktree: boolean }): Promise<MacEndResult>;
  changes(id: string): Promise<string[] | null>;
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

export class MacHost implements MacOps {
  /** null = not known yet: nothing has asked the listener. */
  protected health: Health | null = null;

  constructor(private readonly d: MacHostDeps) {}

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
    const env = {
      CLAUDE_CODE_ENABLE_TELEMETRY: "1",
      OTEL_METRICS_EXPORTER: "otlp",
      OTEL_EXPORTER_OTLP_PROTOCOL: "http/json",
      OTEL_EXPORTER_OTLP_ENDPOINT: devdUrl,
      OTEL_METRIC_EXPORT_INTERVAL: "10000",
      OTEL_RESOURCE_ATTRIBUTES: macOtelResourceAttributes(x.id, x.project, x.repo, x.accountLabel),
    };
    const servers = this.d.mcpServers();
    let agentConfig: Pick<MacStartRequest, "claude" | "codex">;
    if (x.agent === "claude") agentConfig = { claude: { mcpConfig: macClaudeMcpConfig(servers) } };
    else {
      const { overrides, skipped } = macCodexMcpOverrides(servers);
      if (skipped.length) this.d.log?.(x.id, "mac-mcp-skipped", { names: skipped });
      agentConfig = { codex: { configOverrides: overrides } };
    }
    return {
      id: x.id, repoPath: x.repoPath, worktreeName: x.worktreeName, branch: x.branch, agent: x.agent,
      accountId: x.accountId, secret: x.secret, devdUrl, env, ...agentConfig,
      ...(x.prompt !== undefined ? { prompt: x.prompt } : {}),
    };
  }

  ensureRepo(repo: string, cloneUrl: string): Promise<{ path: string; cloned: boolean }> {
    return this.call(() => this.d.listener.macClone(repo, cloneUrl));
  }

  start(req: MacStartRequest): Promise<MacStartResult> { return this.call(() => this.d.listener.macStart(req)); }

  end(id: string, o: { force: boolean; keepWorktree: boolean }): Promise<MacEndResult> { return this.call(() => this.d.listener.macEnd(id, o)); }

  changes(id: string): Promise<string[] | null> { return this.call(() => this.d.listener.macChanges(id)); }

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
