import type { AgentUpkeepResult, AgentUpkeepStatus, UpkeepProvider } from "../../shared/agentUpkeep";
import { createCodexResetReader } from "./codexResets";
import { buildWeeklyUsage, weeklyUsageRange } from "./weeklyUsage";
import { compare, parseItems } from "./approveTogether";
import { includesMerge, type DeployMerge } from "./deployMerge";
import { createRules, RULE_LIMITS, RULE_OP, type Build } from "./rules";
import { deploymentMoved, deploymentOf, safeOperationError, sentDeployment } from "./operationExec";
import { RemoteRestoreError } from "../../infra/codex-remote/restoreSession";
import { Hono, type Context } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import { OpRateLimited } from "./opRateLimit";
import { describeChecks, parseProof, ProofError, type Checks, type PictureStore, type Proof } from "./deployProof";
import type { DeployWatch } from "./deployWatch";
import { upgradeWebSocket } from "hono/bun";
import type { ServerWebSocket } from "bun";
import { dashboardOrigins, originGuard, stateChangingGetGuard } from "./originGuard";
import { shareHostFromEnv } from "./shareListener";
import { compress } from "hono/compress";
import { StaticFiles } from "./static";
import type { Vault } from "./vault";
import { OPERATIONS, validateParams } from "./operations";
import type { DbTargets } from "./dbTargets";
import { createDbRequest, getDbRequest, listDbRequests, narrowDbRequest, SCOPE_RANK, serverReady, setDbRequestStatus } from "./dbRequests";
import { createWriteSetup, SetupConflict } from "./writeSetup";
import { addGrant, grantAccess, reloadCatalog } from "./prodDb";
import { createDbOnboarding, type OnboardingHost } from "./dbOnboarding";
import { applicationLogs, autoDeploys, discoverDatabaseTargets, listCoolifyDatabases, type CoolifyInstance } from "./coolify";
import { registerAssistant, type AssistantConfig } from "./assistant";
import { registerPhones } from "./phoneKeys";
import { createCoolifyRequests, isCoolifyOp, readCoolify } from "./coolifyRequests";
import { addDatabase, type Engine } from "./prodDb";
import { getOperation, listOperations, proposeOperation, setOperationStatus, type OpRow } from "./operationStore";
import type { Database } from "bun:sqlite";
import { registerMirrorRoutes } from "./mirrorApi";
import { macHookRefusal, SESSION_SECRET_HEADER } from "./macSecret";
import type { TranscriptMirror } from "./transcriptMirror";
import { createBridge, terminalGuard, terminalTarget, type Bridge, type SpawnPty } from "./terminal";
import { execInContainer } from "./docker";
import { createReadStream, existsSync, mkdtempSync, openSync, rmSync, statSync, writeFileSync } from "node:fs";
import { Readable } from "node:stream";
import { liveActivitiesRoutes, type LiveActivities } from "./liveActivities";
import { USER_FIRST_PROMPT_TAG } from "./bridgeLink";
import { CLAUDE_EFFORT_LEVELS } from "../../shared/effort";
import { AGENT_EVENTS, type AgentEvent, type AgentEventHub, type BackgroundShell, type HookMeta, type NotifyFn } from "./agentEvents";
import { AGENT_IDS, AGENTS, chatRuntimeBlock, runtimeForOmitted, specFor, tmuxRuntimeBlock, type Upstream } from "./agents";
import { isProxyProfile, proxyProfileEnv } from "../../image/agent-bridge/src/proxyProfile";
import { buildProjectLeaderboard, buildRange, buildSessionUsage, buildTotals, buildWorkHours, predictDisk, PROMPT_CHARS, PROMPT_WAIT } from "./aggregate";
import { buildAccountViews } from "./accounts";
import { leaseAccount } from "./accountLease";
import type { SwitchAccountResult } from "./accountSwitch";
import type { SwitchAgentResult } from "./agentSwitch";
import type { VacateResult } from "./accountRemoval";
import { isValidAccountId, profileIdentity, profileVolume, provisionProfile, removeProfile, writeProfileCredentials, type ProfileDeps, type ProfileRemoval } from "./accountProfiles";
import { credentialsInputError, normalizeCredentialsInput, parseTierWeight, withTierLabel } from "./accountTokens";
import type { CloneQueue } from "./clone";
import { resolveDefaultRuntime, validateConfig, type AccountPoolSettings, type DevConfig } from "./config";
import { AccountLogin } from "./accountLogin";
import { proxyContextRows } from "./proxyContext";
import type { ConfigRepo } from "./configrepo";
import { countEvents, diskHistoryEnds, distinctEventTypes, getHarvestState, getRepoAgent, getSession, insertMetrics, insertNotifyLog, isAgentName, lastMetricTs, listCriticReviews, listEvents, listNotifyLog, listRepoAgents, listSessions, logEvent, resetStats, sanitizeSessionName, setCritic, setHarvestState, setImportant, setNotifyMuted, setNotifyVerdict, setSessionName, deleteSchedule, getSchedule, insertSchedule, listSchedules, updateSchedule, deleteAccount, getAccount, insertAccount, isLeaseClient, setAccountDisabled, setAccountLabel, setAccountOrgId, setAccountQuarantined, setAccountWeight, ackPushAlert, upsertPushDevice, type AgentName, type LeaseClient, type NotifyDecision, type NotifyVerdict, type ScheduleRow, type SessionRow, type SessionRuntime } from "./db";
import { validCron } from "./cron";
import { memoAsync, type Snapshot } from "./cache";
import { GithubError, listOwners, listRepos, listSharedRepos, validOwner, type GithubOwner, type GithubRepo } from "./github";
import { GiteaAuthError, GiteaError, GiteaUnknownInstanceError, type GiteaApi } from "./gitea";
import { tmpdir } from "node:os";
import { basename, isAbsolute, join, posix } from "node:path";
import { readUpload, UploadError } from "./uploads";
import { InboxNameError, stageFile, stageShared } from "./inbox";
import { registerThreadRoutes, type ThreadApiDeps } from "./threadApi";
import { registerEndedRoutes } from "./endedApi";
import { continueMode, continuePlan, endedHost, getEnded, handoffPrompt, handoffTranscript, TranscriptGone } from "./endedSessions";
import { ContinueRefused } from "./macContinue";
import type { ContinueResult } from "../../shared/ended";
import { stageThreadImage, ThreadImageError, unstageThreadImage } from "./threadImages";
import type { SshKeyRef } from "./op";
import { resolveSshTarget, type SshServer } from "./sshServers";
import { createScopeGrant, keyCovered, listScopeGrants, liveScopeGrant, revokeScopeGrant, scopeIssue, scopeLabel } from "./sshScopeGrants";
import { dbEntry, roUrl, entitledDbs, type Catalog, type Access, type DbEntry, type ServerRef } from "./prodDb";
import { createProposal, listProposals, getProposal, setStatus, type WriteStatus, type WriteScope } from "./prodWrites";
import { ListenerError, type ListenerClient } from "./listener";
import { MacOfflineError, MacUnavailableError, type MacHost } from "./macHost";
import { sh } from "./git";
import { isMacSession, MacSessionError, macRefusal, vpsOnly } from "./macGate";
import { bearerMatches, MAX_RELAYS_PER_SESSION, relayAgent } from "./sshRelay";
import { agentContextTokens, ExternalStartError, FirstPromptRefused, MAX_FIRST_PROMPT_BYTES, resolveAgent, RestartError, SessionBusyError, sessionGit, storedRuntime, type MacOpenRequest, type SessionManager } from "./sessions";
import { localEnvProfiles } from "./localEnv";
import { parseOtlpMetrics, pointsToRows } from "./metrics";
import { classifyClaudeState } from "./stats";
import { isValidTmuxName, killSessionCmd, labelSetCmd, parseProbe, probeCmd, type TmuxSession } from "./tmux";
import { barePath, sessionWorkdir, workspacePath, type TreeProject } from "./tree";
import { ChangesError, collectChanges, collectFileDiff } from "./sessionChanges";
import { FILE_LISTING_TTL_MS, listRepoFiles, matchFiles, MAX_FILE_RESULTS } from "./sessionFiles";
import type { ChangesErrorBody } from "../../shared/changes";
import { COMMIT, VERSION } from "./version";
import type { SelfUpdateStatus } from "./selfUpdate";
import type { Decision } from "./criticGate";
import {
  authStatus, codexLoginStart, codexLoginStatus, codexLogout, CLIPROXY_CALLBACK_PORT,
  grokLoginStart, grokLoginStatus, proxyLoginStart, proxyLoginStatus, isProxyProvider,
  agyLoginStart, agyLoginCode, agyLoginStatus, agyLogout, isValidAgyCode,
  claudeLoginStart, claudeLoginCode, claudeLoginStatus, isValidClaudeCode,
  type CodexAuthDeps,
} from "./agentAuth";
import type { CodexView } from "./codexPoller";
import type { GrokView } from "./grokPoller";
import type { GrokSidMap } from "./grokHarvester";
import type { AgySidMap } from "./antigravityHarvester";
import type { CcStatus, UpkeepResult } from "./ccUpkeep";
import { isRangeKey } from "./beszel";
import type { Hardware } from "./hardware";
import type { SshAgents } from "./sshAgent";
import {
  activateApproval, parseGrantDuration, createApproval, decideApproval, getApproval, grantsSince,
  listApprovals, listGrants, liveGrant, liveKeyGrant, pendingSshLabel, revokeGrant, APPROVAL_TTL_MS,
} from "./sshApprovals";
import { pushApps } from "./apns";
import { isApprovalAllowed, isTailnet, isMacAddress, macAddresses, type MacAddresses } from "./network";
import { createShare, extendShare, isShared, lastShareId, listActiveShares, listShareHistory, liveShareId, revokeShare, SHARE_MAX_MINUTES } from "./shares";
import { containerIdentity as defaultContainerIdentity, type ContainerIdentity, SHARED_DENIED, SharedSessions, sharedContainerGuard } from "./containerIdentity";
import { dockerContainerId, isTainted, markTainted, sessionsWithTaint, stopDindSidecar } from "./shareTaint";
import { createRateLimiter } from "./rateLimit";
import { isOrcaSession, ORCA_MYSQL_HOST, ORCA_PG_HOST, orcaCaller, orcaGuard, orcaKeyAllowed, orcaAccessKey, orcaSession, type OrcaProject } from "./orcaGate";
import type { PushResult, UnpushedReport } from "./unpushed";
import { codexAccountsRoutes, type CodexAccounts } from "./codexAccounts";
import { CodexSessionAccountError, type CodexSessionAccounts } from "./codexSessionAccounts";

/** Steps restricting a session when a share is created. */
export interface ShareLockdown {
  /** Docker id of the session container (null = does not exist). */
  containerId(container: string): Promise<string | null>;
  /** Stops the session's dind sidecar; failure = exception (the share is then not created). */
  stopDind(session: string): Promise<void>;
  /** Recomputes network rules for restricted containers (shareFirewall.ts); failure = exception. */
  syncFirewall?(): Promise<void>;
}

const endSyncWaitMs = () => Number(process.env.DEVD_END_SYNC_WAIT_MS ?? 20_000);

/** A user's first prompt (POST /api/sessions) that never reached the agent: said in the thread, the event log and a
 *  notification. Also used after a devd restart (index.ts onRestoredTurnDone). */
export function reportFirstPromptFailed(d: { db: Database; threads?: (id: string) => { addNotice: (text: string, at: number, tone?: "warn") => void }; notify: NotifyFn }, s: Pick<SessionRow, "id" | "project" | "repo">, err: Error): void {
  try {
    logEvent(d.db, s.id, "first_prompt_failed", { error: err.message });
    d.threads?.(s.id).addNotice(`Your first message was not delivered (${err.message}). Send it again.`, Date.now(), "warn");
    d.notify(`${s.project}/${s.repo}`, `First message to ${s.id} was not delivered: ${err.message}`, { session: { id: s.id, project: s.project, repo: s.repo, runtime: "chat" } });
  } catch (e) { console.error(`reporting the failed first message of ${s.id} failed:`, e); }
}

/** The user's first prompts devd deleted at boot (prunePendingFirstTurns: their session was not running) are reported
 *  like any undelivered one. Scheduled runs' rows stay silent, as before; a session that is gone has no one to tell. */
export function reportPrunedFirstPrompts(d: Parameters<typeof reportFirstPromptFailed>[0], pruned: { sessionId: string; tag: string | null }[]): void {
  for (const p of pruned) {
    if (p.tag !== USER_FIRST_PROMPT_TAG) continue;
    const s = getSession(d.db, p.sessionId);
    if (s) reportFirstPromptFailed(d, s, new Error("devd restarted while the session was not running"));
  }
}

export interface ApiDeps { mgr: SessionManager; db: Database; cfg: DevConfig; root: string; tree: () => Promise<TreeProject[]>; listener: ListenerClient; notify: NotifyFn; stats: () => unknown; resources?: () => unknown; cloneQueue: CloneQueue; configRepo: ConfigRepo; dashboardDir?: string; previewHost?: string; backup: { build: () => Promise<string>; restore: (tarPath: string) => Promise<void> }; github?: { owners: () => GithubOwner[] | Promise<GithubOwner[]>; repos: (owner: string) => GithubRepo[] | Promise<GithubRepo[]>; sharedRepos?: () => GithubRepo[] | Promise<GithubRepo[]> }; gitea?: GiteaApi; opToken?: string; vault?: Vault; gitProxy?: Hono; prodCatalogPath?: string; prodAccessPath?: string; sshKeyTitles?: () => Promise<string[]>; coolifyInstances?: () => Record<string, CoolifyInstance>; execOperation?: (op: string, params: Record<string, string>) => Promise<string>; dbTargets?: DbTargets; dbProxyHost?: string; agentEvents?: AgentEventHub; spawnPty?: SpawnPty; macPty?: (sessionId: string) => SpawnPty; scheduler?: { fireNow: (id: string) => Promise<boolean> }; prodCatalog?: Catalog; prodDbAccess?: Record<string, Access>; readProdSecret?: (opItem: string) => string | Promise<string>; execProdWrite?: (opts: { entry: DbEntry; server: ServerRef; sql: string; preview: boolean; scope?: WriteScope }) => Promise<{ rows: number; note: string }>; tmuxProbe?: (containers: string[], now?: number) => Promise<Record<string, TmuxSession[]>>; onConfigWritten?: () => void;
  liveActivities?: LiveActivities;
  /** Sessions on the owner's Mac (macHost.ts); absent = Mac sessions are not set up here. */
  mac?: MacHost;
  /** Dashboard origins allowed to mutate the API from a browser; default see originGuard.ts (+ DEVD_DASHBOARD_ORIGINS). */
  dashboardOrigins?: string[];
  /** Container IP → session for restricting a shared session (containerIdentity.ts);
   *  the default is the process instance filled by index.ts. Tests supply their own. */
  containerIdentity?: ContainerIdentity;
  /** Session containers have their own dind daemon (DEVD_DIND=1). Without it the session has
   *  the host docker.sock and IP-based container restriction can be bypassed — sharing is then refused (409). */
  dind?: boolean;
  /** What must happen before a share link is created (final review C2/C4/I5). Default =
   *  real docker; tests supply a stub. */
  shareLockdown?: ShareLockdown;
  /** Is the share listener (:4302) running? false = bind failed, sharing is disabled (503). Default: yes. */
  shareAvailable?: () => boolean;
  dbOnboardingHost?: OnboardingHost;
  /** Defaults to automatic verified host setup; false retains manual operation approval. */
  dbOnboardingAutoApprove?: boolean;
  /** Poll interval for approved operations waiting on the vault/SQL (default 2 s; tests shorten it). */
  operationPollMs?: number;
  onboardingPollMs?: number;
  dbProxyReady?: () => boolean;
  mysqlProxyHost?: string;
  mysqlProxyReady?: () => boolean;
  discoverDbTargets?: typeof discoverDatabaseTargets;
  applicationLogs?: typeof applicationLogs;
  /** How devd reaches Coolify for the Orca projects' MCP server; tests replace it. */
  coolifyFetch?: (req: Request) => Promise<Response>;
  /** Proof of a deployment (deployProof.ts) and the watch after it (deployWatch.ts), only for Orca projects. */
  pictures?: PictureStore;
  inspectDeployment?: (p: { instance: string; application: string; commit: string }, o: { returns: boolean; claimed?: boolean; sql?: boolean; merge?: boolean }) => Promise<{ checks: Checks; settled: boolean; newest?: string }>;
  deployWatch?: DeployWatch;
  deployMerge?: DeployMerge;
  probeAddress?: (address: string) => Promise<boolean>;
  probePauseMs?: number;
  /** Whether Coolify would bring up the version that ran last (deployProof.ts). Without it no rule covers a restart. */
  sameCode?: (p: { instance: string; application: string }) => Promise<boolean>;
  /** Whether a night shift runs in the Orca project; then it may only read. */
  orcaNight?: (name: string) => boolean;
  ruleDelay?: () => number;
  ruleHour?: () => number;
  /** How the build that a restart started ended. Without it the application counts as busy after a restart. */
  buildOf?: (p: { instance: string; result: string | null }) => Promise<Build>;
  /** The owner's assistant in Orca (assistant.ts); undefined = its routes do not exist. */
  assistant?: AssistantConfig & { run: Parameters<typeof registerAssistant>[1]["run"] };
  prepareDeployment?: (params: Record<string, string>) => Promise<{ project: string; application: string; app?: string; instance?: string; commit?: string; previousCommit?: string; changes: string[] }>;
  /** OpenRouter API key. Deliberately only `hasKey`, not `getKey`: the HTTP layer sees this
   *  object, and whatever can be read from here sooner or later gets returned to someone in a response. */
  openrouter?: { hasKey: () => boolean; setKey: (key: string) => void };
  /** Catalog window of the OpenRouter model for /api/proxy-context. Optional (tests,
   *  older wiring): without it the openrouter row reports as "unknown". */
  orCtxLookup?: (model: string) => Promise<number | null>;
  /** Upstream keys for /api/local-env (dev local on the mac). Optional: without them
   *  all profiles report as not ready. */
  upstreamKeys?: (u: Upstream) => string | null;
  /** Where devd forwards /api/cliproxy/* — from the HOST's point of view, not the container's (hence
   *  not settings.cliproxyUrl, which carries host.docker.internal). In tests a fake server. */
  cliproxyLocalUrl?: string;
  tmuxExec?: (container: string, cmd: string) => Promise<{ code: number; stdout: string }>;
  // Critic gate (criticGate). Optional: without it devd behaves as before.
  critic?: { onPrompt: (s: SessionRow, task: string) => void; onStop: (s: SessionRow) => Promise<Decision> };
  // Sign-in of critic providers (Codex/Claude) via ephemeral containers. Optional.
  codexAuth?: CodexAuthDeps;
  /** Last measured Codex quota. `undefined` = devd without Codex; the route then returns
   *  `codex: null` and the page does not render the section. The route DOES NOT POLL — measuring belongs to the timer. */
  codexUsage?: { view: () => CodexView | null };
  codexAccounts?: CodexAccounts;
  codexSessionAccounts?: Pick<CodexSessionAccounts, "view" | "switch">;
  /** How long a switch POST waits before answering 202 and finishing in the background. */
  codexSwitchWaitMs?: number;
  /** Last measured Grok quota — same contract as codexUsage. */
  grokUsage?: { view: () => GrokView | null };
  // ccUpkeep status and manual trigger for the dashboard. `run` returns null when the job is already running.
  agentUpkeep?: { status: (provider: UpkeepProvider) => Promise<AgentUpkeepStatus>; run: (provider: UpkeepProvider, only?: string[]) => Promise<AgentUpkeepResult | null> };
  ccUpkeep?: { status: () => Promise<CcStatus>; run: (only?: string[]) => Promise<UpkeepResult | null> };
  // Chat sessions (threadApi.ts): bridge links, per-session thread stores, the SSE bus and the inbox.
  // Optional like the other feature deps: without them the thread, inbox and stream routes answer 503.
  /** `hasFirstTurn`: POST /api/sessions never replaces a first message already waiting (BridgeLinks). */
  links?: ThreadApiDeps["links"] & { hasFirstTurn: (sessionId: string) => boolean };
  threads?: ThreadApiDeps["threads"];
  bus?: ThreadApiDeps["bus"];
  inbox?: ThreadApiDeps["inbox"];
  untilReset?: ThreadApiDeps["untilReset"];
  worktree?: ThreadApiDeps["worktree"];
  bridgeVersion?: ThreadApiDeps["bridgeVersion"];
  switcher?: ThreadApiDeps["switcher"];
  /** The Chat view of tmux sessions (transcriptMirror.ts); without it its routes are not registered. */
  mirror?: TranscriptMirror;
  // "Update now": status of the server checkout vs origin/main and a manual start of devbox-update.service
  // (the nightly unit). `run` returns null when an update is already running.
  selfUpdate?: { status: () => Promise<SelfUpdateStatus>; run: () => Promise<{ ok: true } | null> };
  // Hardware tab: Beszel + host probe + borg + Uptime Kuma. Optional — without secrets
  // the page reports itself as not configured instead of devd crashing.
  hardware?: Hardware;
  // Pool of Anthropic accounts. Optional: without it the /api/accounts endpoints return 503 and
  // the shims (mac and container) silently fall back to the default profile.
  // `leaseMaxAgeMs` and `settings` are FUNCTIONS, not values — they are read from config on
  // EVERY request (same convention as `freshCfg()` elsewhere in this file),
  // so a change of `autoStopHours`/`thresholdPct` from the dashboard applies immediately, not after a
  // devd restart. `d.cfg` is the startup SNAPSHOT (see the constructor in index.ts) —
  // the lease handler therefore has to use `settings()`, not `d.cfg.settings` (review
  // round 4, I5).
  // `switchAccount` is `dev switch`: all logic (decision, panel restart,
  // DB write) lives in accountSwitch.ts, just like `ccUpkeep.run` below delegates
  // to ccUpkeep.ts — the handler is only thin routing to an HTTP status.
  accounts?: {
    profiles: ProfileDeps; leaseMaxAgeMs: () => number;
    settings: () => AccountPoolSettings;
    switchAccount: (sessionId: string, accountId?: string) => Promise<SwitchAccountResult>;
    // Forced re-measurement of one account (POST /api/accounts/:id/refresh). Coalescing
    // concurrent calls and re-entrance against the regular poller is handled by index.ts —
    // the handler just waits for the result.
    refresh: (id: string) => Promise<void>;
    /** Moves every running session off the account (accountRemoval.ts), before its profile is wiped. */
    vacate: (id: string) => Promise<VacateResult>;
  };
  /** Live swap of the agent (harness) of a running session — logic in agentSwitch.ts,
   *  the handler only validates input and maps the status to an HTTP code (like switchAccount).
   *  index.ts always wires it; optionality is a convention of test fixtures
   *  (partial ApiDeps), same as tmuxExec — without wiring the route returns 503. */
  switchAgent?: (sessionId: string, agent: AgentName) => Promise<SwitchAgentResult>;
  sshAgents?: SshAgents;
  /** false = break-glass (DEVD_SSH_APPROVAL=off): the key is issued without asking. */
  sshApprovalEnabled?: boolean;
  /** List of SSH-key items from 1Password, injected (not a direct `listSshKeys` call),
   *  so tests do not have to shell out to the real `op` binary. POST /api/ssh-approvals
   *  uses it to verify `title` before creating the approval row — without that the agent
   *  could make up any name and the approver would see it as a fact verified by devd.
   *  Not configured/throws (1Password unavailable) → fail-closed, no
   *  row, no prompt. In index.ts it is wired behind `memoAsyncStrict` (60 s TTL) —
   *  `op item list` runs via `run()` (see proc.ts), so the cache bounds the call cost;
   *  the call count is bounded by `approvalLimiter`/`keyListLimiter` in createApp. */
  sshKeyLister?: () => Promise<SshKeyRef[]>;
  /** Servers attached to SSH keys from config (see sshServers.ts). A FUNCTION, not a value — read
   *  fresh on every request (index.ts: `freshCfg().sshServers`), so a new server
   *  from the dashboard applies immediately. Not wired = no servers. */
  sshServers?: () => SshServer[];
  /** What an Orca project may ask for, read fresh on every request; undefined = not a project, or the file is
   *  unreadable (index.ts), and then it gets nothing. */
  orcaProject?: (name: string) => OrcaProject | undefined;
  /** How long a one-time SSH approval of an Orca project stays usable (tests shorten it). */
  orcaOneTimeKeyMs?: number;
  /** Source address of the request, injected (not a direct `getConnInfo(c)` call in the
   *  handler) — tests call the app via `app.request(...)`, where `c.env` does not carry a
   *  real Bun server and `getConnInfo` would crash on it (verified by a smoke test).
   *  In production a thin wrapper over `getConnInfo` from `hono/bun` (see index.ts); tests
   *  supply a fake. `undefined` when the address cannot be determined → `approvalGate` below
   *  behaves fail-closed. */
  remoteAddr?: (c: Context) => string | undefined;
  /** `DEVD_APPROVAL_ALLOW` — escape hatch for `approvalGate` (see there and network.ts):
   *  extra CIDRs/addresses added to the default loopback+tailnet list. Optional,
   *  empty array = no extension. */
  sshApprovalAllowExtra?: readonly string[];
  /** The Mac's own addresses (network.ts `macAddresses`), from which a Mac session's requests are never
   *  approvable (`macSelfApproval` below). Absent = refused as when DEVD_LISTENER_URL is not set. */
  macAddresses?: MacAddresses;
  /** secrets.listenerToken, late-bound: it arrives with the vault unlock. The listener presents it to open a Mac
   *  session's ssh-agent relay, the same token devd presents to the listener. */
  listenerToken?: () => string | undefined;
  /** Scan of unpushed commits across the whole workspace (unpushed.ts), built in the background
   *  (`backgroundSnapshot` in index.ts) — a scan can take minutes and the API must never wait for
   *  one. `?fresh=1` starts a rescan (Rescan button). Optional: route tests
   *  do not wire it and the route then returns 503. */
  unpushed?: {
    /** The last report without waiting for a scan (cache.ts backgroundSnapshot); `refresh` starts a rescan. */
    peek: () => Snapshot<UnpushedReport>; refresh: () => void;
    /** Branch push / PR creation (unpushed.ts `unpushedOps`). `push` returns the git result
     *  (502 in the route), but input rejection (foreign path, unknown branch) THROWS → 400. */
    push?: (path: string, branch: string) => Promise<PushResult>;
    createPr?: (p: { path: string; branch: string; title: string; body: string }) => Promise<{ url: string; number: number | null }>;
  };
}

const validSeg = (s: string) => /^[A-Za-z0-9._-]+$/.test(s) && s !== "." && s !== "..";
const validCloneUrl = (s: string) => /^(https?:\/\/|ssh:\/\/|git@)/.test(s);

// Concurrent operation on the same session (see SessionManager.locked): 409 with what is running.
// The dashboard and `dev` show the message via their usual error path (ApiError /
// `err.error`), just like today's "switch for this session is already running".
const busy = (c: { json: (b: unknown, s: 409) => Response }, e: unknown) =>
  e instanceof SessionBusyError ? c.json({ error: `operation already running: ${e.op}`, inProgress: e.op }, 409)
  : e instanceof MacSessionError ? c.json({ error: e.message, code: e.code }, 409) : null;

// A container-only route on a Mac row (no container) answers 409 mac-session; null = the row may pass.
const macOnly = (c: { json: (b: unknown, s: 409) => Response }, s: Parameters<typeof macRefusal>[0], what: string) => {
  const r = macRefusal(s, what);
  return r ? c.json({ error: r, code: "mac-session" }, 409) : null;
};

const MAC_SELF_APPROVAL = "a Mac session's request cannot be approved from the Mac itself: answer the Mac dialog, or approve on the iPhone or in the dashboard";

// A Mac start or project call that failed, answered with the status that says why: the Mac did not answer or Mac sessions
// cannot run here (503), the listener's own refusal (its status, code and files), a busy id, then any error carrying
// a status (a Codex AccountError). What is left is devd's own failure.
const macFailure = (c: Context, e: unknown) => {
  if (e instanceof MacOfflineError || e instanceof MacUnavailableError) return c.json({ error: e.message, code: e.code }, 503);
  if (e instanceof ListenerError) {
    return c.json({ error: e.message, ...(e.code ? { code: e.code } : {}), ...(e.files ? { files: e.files } : {}) }, e.status as ContentfulStatusCode);
  }
  const b = busy(c, e); if (b) return b;
  const { status, code } = (e ?? {}) as { status?: unknown; code?: unknown };
  const message = e instanceof Error ? e.message : String(e);
  if (typeof status !== "number" || status < 400 || status > 599) return c.json({ error: message }, 500);
  return c.json({ error: message, ...(typeof code === "string" ? { code } : {}) }, status as ContentfulStatusCode);
};

type SessionsBody = { folder?: string; project?: string; repo?: string; cloneUrl?: string; solo?: boolean; agent?: string; fresh?: boolean; host?: string; sessionId?: string; runtime?: unknown; prompt?: unknown; effort?: unknown; requestId?: unknown; localPath?: unknown };

const macHostOf = (d: ApiDeps): MacHost => {
  if (!d.mac) throw new MacUnavailableError("Mac sessions are not configured: set DEVD_MAC_URL");
  return d.mac;
};

/** The VPS clone's origin of a devbox repo, so a Mac clone needs no URL from the client; null when there is no clone
 *  or it has no origin. */
async function vpsOriginUrl(root: string, folder: string, project: string, repo: string): Promise<string | null> {
  for (const dir of [barePath(root, folder, project, repo), workspacePath(root, folder, project, repo)]) {
    if (!existsSync(dir)) continue;
    const r = await sh(dir, "git", "-C", dir, "-c", `safe.directory=${dir}`, "config", "--get", "remote.origin.url");
    // 1 = the key is missing; anything else is a broken or refused repo, reported as itself.
    if (r.code !== 0 && r.code !== 1) throw new Error(`reading the remote of ${dir} failed: ${r.stderr.trim()}`);
    return r.stdout.trim() || null;
  }
  return null;
}

// Long routes (backup, restore, open with clone, manual upkeep) can take minutes.
// Bun closes an idle connection after `idleTimeout` (max 255 s), so for them the
// timer is disabled per request: under Bun.serve `c.env` is the real server
// (see getConnInfo above); in tests via app.request() it carries only what the test passes.
const noIdleTimeout = (c: { env: unknown; req: { raw: Request } }) => {
  const srv = c.env as { timeout?: (req: Request, seconds: number) => void } | undefined;
  try { srv?.timeout?.(c.req.raw, 0); } catch { /* no Bun server (tests) */ }
};
const giteaStatus = (e: unknown): 400 | 404 | 500 | 502 => {
  if (e instanceof GiteaUnknownInstanceError) return 404;
  if (e instanceof GiteaAuthError) return 400;
  if (e instanceof GiteaError) return 502;
  return 500;
};

// Optional fields from devd-hook.sh; unknown ones are ignored, the prompt is not copied into the log in full.
function hookMeta(b: Record<string, unknown>): HookMeta {
  const s = (k: string) => (typeof b[k] === "string" && b[k] !== "" ? (b[k] as string) : undefined);
  // backgroundTasks must stay undefined (not 0) for anything that is not a valid non-negative
  // integer — a forged value must not replace "we don't know" with "nothing is running" and
  // let a notification through in the middle of work (see agentEvents.ts, stop branch).
  const bg = b.backgroundTasks;
  const backgroundTasks = typeof bg === "number" && Number.isFinite(bg) && bg >= 0 ? bg : undefined;
  // Not an array = unknown (undefined); entries without a string id and command are dropped.
  const shells = b.backgroundShells;
  const backgroundShells = Array.isArray(shells)
    ? shells.filter((x): x is BackgroundShell => typeof x?.id === "string" && x.id !== "" && typeof x.command === "string")
      .map(({ id, command }) => ({ id, command }))
    : undefined;
  return {
    notificationType: s("notificationType"), agentSessionId: s("agentSessionId"), agentType: s("agentType"),
    taskId: s("taskId"), taskSubject: s("taskSubject"), teammateName: s("teammateName"), teamName: s("teamName"),
    prompt: s("prompt"), toolName: s("toolName"), toolCallId: s("toolCallId"), promptId: s("promptId"), question: s("question"), backgroundTasks,
    backgroundShells,
  };
}

/** Validation shared by schedule create/update: the runtime, the agent, and that a chat schedule's agent can run in chat. */
function scheduleRuntimeError(db: Database, folder: string, project: string, repo: string, runtime: unknown, agent: unknown): string | null {
  if (runtime !== undefined && runtime !== "tmux" && runtime !== "chat") return "invalid runtime (tmux|chat)";
  if (agent !== undefined && agent !== null && !isAgentName(agent)) return `invalid agent (${AGENT_IDS.join("|")})`;
  if (runtime !== "chat") return null;
  const effective = resolveAgent((agent ?? undefined) as AgentName | undefined, getRepoAgent(db, folder, project, repo));
  return chatRuntimeBlock(effective);
}

export function createApp(d: ApiDeps): Hono {
  // Live Activity: an unapproved SSH key = the session is waiting. State is read from the DB (newest
  // open request), so deciding one request does not clear the wait for another.
  const syncSshWaiting = (session: string | null | undefined) => {
    if (!session || !d.agentEvents || isOrcaSession(session)) return; // no session row, no card to update
    d.agentEvents.setSshWaiting(session, pendingSshLabel(d.db, session));
    d.liveActivities?.request();
    d.inbox?.changedSafe(session);
  };
  const app = new Hono();
  // Only /api/*: static files are served by StaticFiles with precomputed gzip (see static.ts),
  // double compression would be pure extra overhead. This is about responses like
  // /api/notify-log (74 kB) or /api/events (34 kB), which used to go out uncompressed.
  // MUST come before the first /api route: Hono applies middleware only to routes registered
  // after it. /api/usage used to sit above it and Overview thus pulled 1.45 MB
  // of raw JSON every minute (gzip ~100 kB).
  app.use("/api/*", compress());
  // CSRF from previews (p0…p9.<DEVD_PREVIEW_DOMAIN>): foreign Origin on mutations and WS → 403, body from a browser
  // only JSON (415). Raw file uploads, backup restore and CLIProxyAPI passthrough are exempt
  // from the media-type check only; their Origin is still checked.
  // Like compress, MUST come before the first /api route.
  const allowedOrigins = d.dashboardOrigins ?? dashboardOrigins();
  app.use("/api/*", originGuard(allowedOrigins,
    (path) => path === "/api/restore" || path.startsWith("/api/cliproxy/") || /^\/api\/sessions\/[A-Za-z0-9._-]+\/inbox$/.test(path)));
  // OTel (/v1/metrics): exporters send no Origin, they pass; forged metrics from a preview do not.
  // The body type is not checked — OTLP may also be protobuf.
  app.use("/v1/*", originGuard(allowedOrigins, () => true));
  // The container of a shared session may only reach an allowlist of routes behind its session
  // (identity = source IP, see containerIdentity.ts). "*" and BEFORE the git proxy and all routes —
  // Hono applies middleware only to routes registered after it.
  const identity = d.containerIdentity ?? defaultContainerIdentity;
  const sharedSessions = new SharedSessions(d.db, Date.now, identity);
  // A shared-inbox file may not take a session's id: `_inbox/<id>` is that session's chat images.
  const isSessionId = (name: string) => getSession(d.db, name) !== null;
  const orcaProject = (c: Context): OrcaProject | undefined => { const name = orcaCaller(c); return name === null ? undefined : d.orcaProject?.(name); };
  app.use("*", orcaGuard({ db: d.db, project: (name) => d.orcaProject?.(name), night: d.orcaNight }));
  app.use("*", sharedContainerGuard({ db: d.db, remoteAddr: d.remoteAddr, identity, shared: sharedSessions, approvalAllowExtra: d.sshApprovalAllowExtra }));
  /** The owner's devices (dashboard, phone, Mac app), never a container: the one trust boundary of everything that acts on
   *  the owner's Mac (start, projects, terminal, forced end), since a Mac session runs with the owner's accounts and disk. */
  const macTrusted = (c: Context) => isApprovalAllowed(d.remoteAddr?.(c), d.sshApprovalAllowExtra ?? []);
  /** `srv` of a Mac session runs on the Mac and calls devd for the session's credentials: only from the owner's devices,
   *  and only with the session's own secret, which is what binds the request to that session (the header alone is claimed
   *  by whoever sends it). VPS rows and unknown ids pass: their containers have no secret. */
  const macSrvRefusal = (c: Context, row: SessionRow | null): Response | null => {
    if (!row || !isMacSession(row)) return null;
    if (!macTrusted(c)) return c.json({ error: "a Mac session's srv requests come only from the Mac" }, 403);
    const refusal = macHookRefusal(d.db, row, c.req.header(SESSION_SECRET_HEADER));
    return refusal ? c.json({ error: refusal }, 403) : null;
  };
  /** Shared or tainted (shareTaint.ts) session — same restrictions. */
  const restricted = (sessionId: string) => sharedSessions.current().has(sessionId);
  /** Approval prompts (SSH key, prod-db, production SQL) from a shared/tainted session
   *  carry a label — the owner must know the request may have come from the terminal guest,
   *  not their agent (final review I4). */
  const SHARED_LABEL = "from a shared session";
  const fromShared = (sessionId: string | null | undefined) => !!sessionId && restricted(sessionId);
  const sharedTitle = (title: string, sessionId: string | null | undefined) =>
    fromShared(sessionId) ? `${title} (${SHARED_LABEL})` : isOrcaSession(sessionId) ? `${title} (${sessionId})` : title;
  const lockdown: ShareLockdown = d.shareLockdown ?? {
    containerId: (container) => dockerContainerId(container),
    stopDind: (session) => stopDindSidecar(session),
  };
  const readCodexResets = createCodexResetReader();
  app.get("/api/codex-resets", async (c) => c.json(await readCodexResets()));
  app.get("/api/usage", (c) => {
    const now = Date.now();
    const range = weeklyUsageRange({days:c.req.query("days"),from:c.req.query("from"),to:c.req.query("to")},now);
    if (!range) return c.json({error:"Invalid range; select at most 90 days."},400);
    return c.json(buildWeeklyUsage(d.db,range.from,range.to,now));
  });
  app.route("/api/live-activities", liveActivitiesRoutes(d.db, d.liveActivities));
  if (d.mirror) registerMirrorRoutes(app, d.mirror, { macTrusted, root: d.root });
  if (d.bus) registerEndedRoutes(app, { db: d.db, bus: d.bus, macTrusted });
  registerThreadRoutes(app, d.links && d.threads && d.bus && d.inbox && d.bridgeVersion
    ? { db: d.db, root: d.root, mgr: d.mgr, links: d.links, threads: d.threads, bus: d.bus, inbox: d.inbox, bridgeVersion: d.bridgeVersion, switcher: d.switcher, untilReset: d.untilReset, worktree: d.worktree, macTrusted } : null);

  // The git proxy MUST be registered first: further down the file is a catch-all that
  // serves the dashboard SPA, and Hono matches in registration order — otherwise requests
  // to /git/* would get HTML instead of git (verified live 2026-08-22).
  if (d.gitProxy) app.route("/", d.gitProxy);

  app.get("/api/health", (c) => c.json({ ok: true, version: VERSION, commit: COMMIT }));
  app.route("/api/codex-accounts", codexAccountsRoutes(d.codexAccounts));
  // Cloudflare cuts a response after 100 s, but handing off a conversation with
  // hundreds of agents takes minutes. A slow switch answers 202 and finishes in
  // the background; the next GET reports `switching` and then, once, `lastSwitch`.
  const codexSwitches = new Map<string, { running: boolean; status: 200 | 400 | 404 | 409 | 502; body: unknown }>();
  const codexSwitchFailed = "Could not check or switch this session's Codex account. Refresh the accounts and try again.";
  app.on(["GET", "POST"], "/api/sessions/:id/codex-account", async (c) => {
    c.header("Cache-Control", "no-store");
    const mac = macOnly(c, getSession(d.db, c.req.param("id")), "Codex account switching"); if (mac) return mac;
    const service = d.codexSessionAccounts;
    if (!service) return c.json({ error: "Codex account switching is not configured." }, 503);
    const id = c.req.param("id");
    try {
      if (c.req.method === "GET") {
        const view = await service.view(id);
        const job = codexSwitches.get(id);
        if (job?.running) return c.json({ ...view, switching: true });
        if (job) codexSwitches.delete(id);
        return c.json(job ? { ...view, lastSwitch: job.status === 200 ? job.body : { ok: false, ...(job.body as object) } } : view);
      }
      if (codexSwitches.get(id)?.running) return c.json({ error: "This session is busy with another lifecycle operation. Try again shortly." }, 409);
      noIdleTimeout(c); // Multiple exact conversation handoffs may take minutes.
      const body = await c.req.json().catch(() => null);
      const job: { running: boolean; status: 200 | 400 | 404 | 409 | 502; body: unknown } = { running: true, status: 200, body: null };
      codexSwitches.set(id, job);
      const work = service.switch(id, body?.accountId).then(
        (result) => { job.body = result; },
        (err) => {
          job.status = err instanceof CodexSessionAccountError ? err.status : 502;
          job.body = { error: err instanceof CodexSessionAccountError ? err.message : codexSwitchFailed };
        },
      ).finally(() => {
        job.running = false;
        // A result nobody comes back for (tab closed, session ended) expires instead of living forever.
        setTimeout(() => { if (codexSwitches.get(id) === job) codexSwitches.delete(id); }, 3_600_000).unref?.();
      });
      let timer: ReturnType<typeof setTimeout> | undefined;
      const finished = await Promise.race([work.then(() => true),
        new Promise<false>((resolve) => { timer = setTimeout(() => resolve(false), d.codexSwitchWaitMs ?? 60_000); })]);
      clearTimeout(timer);
      if (!finished) return c.json({ running: true }, 202);
      codexSwitches.delete(id);
      return c.json(job.body as object, job.status);
    } catch (err) {
      if (err instanceof CodexSessionAccountError) return c.json({ error: err.message }, err.status);
      return c.json({ error: codexSwitchFailed }, 502);
    }
  });

  // Vault. The passphrase is never logged or stored — it goes straight into vault.unlock.
  // When `d.vault` is missing (older deploy without a vault), we pretend it is unlocked, so
  // the code deploy itself does not change the behavior of the running devd.
  app.get("/api/vault", (c) => c.json({ locked: d.vault ? d.vault.isLocked() : false }));

  // Broker of named operations: the agent sends a PROPOSAL with parameters, never a credential.
  // Whether separate approval is needed is set by the catalog; credentials are read only at execution.
  /** The owner's phone and other devices, but not the Mac: agents of Mac sessions call from its address. */
  const ownersDevice = (c: Context): boolean => orcaCaller(c) === null && isTailnet(d.remoteAddr?.(c)) && macAddrs.ok && !isMacAddress(d.remoteAddr?.(c), macAddrs.addrs);
  const withWatch = (c: Context, row: OpRow) => {
    const watch = row.op === "deploy" ? d.deployWatch?.get(row.id) : undefined, merge = row.op === "deploy" ? d.deployMerge?.get(row.id) : undefined, about = rules.about(row.id), rule = ownersDevice(c) ? about : undefined;
    // Until its first change a rule can still hand it back, and then it was pending all the time.
    return { ...row, ...(about?.state === "waiting" && row.status === "running" ? { status: "pending" as const } : {}), ...(watch ? { watch } : {}), ...(merge ? { merge } : {}), ...(rule ? { rule } : {}) };
  };
  const askOwner = (row: OpRow) => {
    const p = JSON.parse(row.params) as Record<string, string>, target = { target: { kind: "operations" as const, id: String(row.id) }, blocked: true };
    if (isCoolifyOp(row.op)) d.notify(sharedTitle(row.op === "coolify-secrets" ? "Coolify secrets requested" : "Coolify change awaiting approval", row.session_id), `#${row.id}: ${p.app} on ${p.instance}`, target);
    else d.notify(sharedTitle("Deployment awaiting approval", row.session_id), `#${row.id}: ${p.app ?? `${p.instance}/${p.application}`}${p.commit ? ` at ${p.commit.slice(0, 12)}` : ""}`, target);
  };
  app.post("/api/operations", async (c) => {
    const denied = sessionGate(c); if (denied) return denied;
    const body = (await c.req.json().catch(() => ({}))) as { op?: string; params?: Record<string, unknown>; proof?: unknown };
    const v = validateParams(body.op ?? "", body.params ?? {});
    if (!v.ok) return c.json({ error: v.error }, 400);
    const session = c.req.header("x-devbox-session")?.trim() || null;
    const orcaName = orcaCaller(c);
    if (body.proof !== undefined) {
      if (orcaName === null || body.op !== "deploy" || !d.pictures) return c.json({ error: "a proof belongs to a deployment of an Orca project" }, 400);
      try { v.params.proof = JSON.stringify(parseProof(body.proof, v.params.commit, (id) => d.pictures!.has(orcaName, id))); }
      catch (e) { if (e instanceof ProofError) return c.json({ error: e.message, code: "proof_invalid" }, 400); throw e; }
    }
    // Sessions of the devbox deploy without an approval, so nothing of theirs may reach a main branch this way.
    if (v.params.merge && (orcaName === null || !v.params.commit || !d.deployMerge)) return c.json({ error: "a merge belongs to a deployment of one exact commit of an Orca project" }, 400);
    const intent = JSON.stringify(v.params);
    const earlier = listOperations(d.db, { limit: 500 }).find((row) => {
      if (row.session_id !== session || row.op !== body.op) return false;
      const params = JSON.parse(row.params);
      return v.params.idempotencyKey ? params.idempotencyKey === v.params.idempotencyKey : params.intent === intent;
    });
    if (earlier) {
      if (JSON.parse(earlier.params).intent !== intent) return c.json({ error: "Idempotency key belongs to a different operation scope.", code: "idempotency_conflict" }, 409);
      return c.json(withWatch(c, earlier));
    }
    const orca = orcaProject(c);
    if (orcaCaller(c) !== null && (body.op !== "deploy" || !orca?.apps.includes(`${v.params.instance}/${v.params.application}`))) {
      return c.json({ error: "this project may deploy only its own Coolify applications (instance + application)", code: "application_not_allowed" }, 403);
    }
    if (body.op === "deploy") {
      if (v.params.afterWrite) {
        const w = getProposal(d.db, Number(v.params.afterWrite));
        if (!w || w.session_id !== session) return c.json({ error: "afterWrite must reference this session's exact SQL proposal" }, 400);
      }
      if (d.prepareDeployment) {
        try {
          const p = await d.prepareDeployment(v.params);
          for (const [k, value] of Object.entries(p)) if (typeof value === "string") v.params[k] = value;
          v.params.changes = JSON.stringify(isOrcaSession(session) ? [`Requested by Orca project ${session}.`, ...p.changes] : p.changes);
          if (orcaName !== null && v.params.commit && d.inspectDeployment) {
            const target = `${v.params.instance}/${v.params.application}`, proof = v.params.proof ? JSON.parse(v.params.proof) as Proof : undefined;
            // After an approved SQL the previous code may no longer fit the database.
            const { checks } = await d.inspectDeployment(v.params as { instance: string; application: string; commit: string }, { returns: orca?.returns?.includes(target) === true, claimed: proof?.database, sql: !!v.params.afterWrite, merge: !!v.params.merge });
            v.params.checks = JSON.stringify(checks);
            v.params.changes = JSON.stringify([...JSON.parse(v.params.changes) as string[], ...describeChecks(checks, v.params.commit)]);
          }
        } catch (e) { const detail = safeOperationError(e); return c.json({ ...detail, error: detail.message }, 409); }
      } else if (v.params.application || v.params.commit || !v.params.project) return c.json({ error: "deployment preflight unavailable" }, 503);
    }
    v.params.intent = intent;
    const id = proposeOperation(d.db, { session, op: body.op!, params: v.params });
    logEvent(d.db, session, "operation_proposed", { op: body.op, id });
    if (isOrcaSession(session)) {
      const row = getOperation(d.db, id)!;
      askOwner(row);
    } else if (!OPERATIONS[body.op!]!.needsApproval &&
        d.db.query("UPDATE operations SET status='approved',decided_at=? WHERE id=? AND status='pending'").run(Date.now(), id).changes) {
      logEvent(d.db, session, "operation_approved", { id, op: body.op, automatic: true });
      await executeQueuedOperation(id);
    }
    return c.json(getOperation(d.db, id));
  });

  app.get("/api/operations", (c) => {
    const denied = sessionGate(c); if (denied) return denied;
    return c.json(listOperations(d.db).map((r) => withWatch(c, r)).filter((r) => isApprovalAllowed(d.remoteAddr?.(c), d.sshApprovalAllowExtra ?? []) || r.session_id === c.req.header("x-devbox-session")));
  });
  app.get("/api/operations/:id", (c) => {
    const denied = sessionGate(c); if (denied) return denied;
    const row = getOperation(d.db, Number(c.req.param("id")));
    if (!row) return c.json({ error: "unknown operation" }, 404);
    if (!isApprovalAllowed(d.remoteAddr?.(c), d.sshApprovalAllowExtra ?? []) && row.session_id !== c.req.header("x-devbox-session")) return c.json({ error: "operation belongs to another session" }, 403);
    return c.json(withWatch(c, row));
  });

  // Pictures of a proof: uploaded one by one before the request, readable only on the owner's devices.
  app.post("/api/deploy-proofs/pictures", async (c) => {
    const project = orcaCaller(c);
    if (project === null || !d.pictures) return c.json({ error: "only Orca projects upload pictures of a proof" }, 403);
    try { return c.json({ id: d.pictures.save(project, new Uint8Array(await c.req.arrayBuffer())) }); }
    catch (e) { if (e instanceof ProofError) return c.json({ error: e.message, code: "proof_invalid" }, 400); throw e; }
  });
  app.get("/api/deploy-proofs/pictures/:project/:id", (c) => {
    const denied = approvalGate(c); if (denied) return denied;
    const p = d.pictures?.read(c.req.param("project"), c.req.param("id"));
    if (!p) return c.json({ error: "unknown picture" }, 404);
    return c.body(p.bytes, 200, { "content-type": p.type, "x-content-type-options": "nosniff", "content-security-policy": "default-src 'none'; sandbox", "cache-control": "private, max-age=86400" });
  });

  const onboarding = createDbOnboarding({
    db: d.db, catalog: d.prodCatalog, catalogPath: d.prodCatalogPath,
    access: d.prodDbAccess, accessPath: d.prodAccessPath, host: d.dbOnboardingHost,
    proxyReady: (engine) => !!d.dbTargets && (engine === "mariadb" ? !!d.mysqlProxyHost && (d.mysqlProxyReady?.() ?? false) : !!d.dbProxyHost && (d.dbProxyReady?.() ?? true)), notify: d.notify,
    // Onboarding can only install isolated tunnels and scoped roles after full
    // preflight. Concrete DML/DDL stays in the separate human approval queue.
    autoApprove: d.dbOnboardingAutoApprove ?? true,
    needsHuman: (row) => isOrcaSession(row.session_id),
    serverForRequest: row => {
      const project = row.session_id ? getSession(d.db, row.session_id)?.project : undefined;
      return project && d.prodCatalog?.servers[project] ? project : undefined;
    },
    discover: async (row) => {
      if (!d.prodCatalog) return { candidates: [], blocks: [{ code: "catalog_unconfigured", category: "configuration" as const, message: "Server catalog is unavailable.", action: "Configure the host database catalog." }] };
      try {
        const project = row.session_id ? getSession(d.db, row.session_id)?.project : undefined;
        const server = project && d.prodCatalog.servers[project] ? project : undefined;
        const result = await (d.discoverDbTargets ?? discoverDatabaseTargets)({ catalog: d.prodCatalog, instances: d.coolifyInstances?.() ?? {}, wanted: row.wanted, project: row.project ?? undefined, server });
        const matches = result.candidates.filter(c => c.matched);
        // A read-only Coolify token redacts Compose and env values. Only inspect
        // one already mapped target, using the host's existing SSH broker.
        if (matches.length === 1 && !matches[0]!.db && matches[0]!.server && matches[0]!.environment
          && matches[0]!.status.startsWith("running") && d.dbOnboardingHost?.inspectCandidate) {
          const candidate = matches[0]!;
          try {
            const observed = await d.dbOnboardingHost.inspectCandidate(candidate);
            if (/^[a-z_][a-z0-9_]{0,62}$/.test(observed.db)) { candidate.db = observed.db; candidate.verified = true; }
          } catch {
            result.blocks.push({ code: "target_inspection_unavailable", category: "connection", message: "The database name could not be verified on its mapped host.", action: "Restore host SSH/1Password access; discovery will retry automatically.", candidateId: candidate.id, instance: candidate.instance });
          }
        }
        return result;
      }
      catch { return { candidates: [], blocks: [{ code: "discovery_unavailable", category: "connection" as const, message: "Coolify discovery is unavailable.", action: "Unlock the vault and check the Coolify connection." }] }; }
    },
  });
  // Mac sessions get srv but no production database: no DB proxy reaches the Mac, and no request,
  // URL or SQL proposal may be recorded for one.
  const macProdDb = (c: Context) => macOnly(c, getSession(d.db, c.req.header("x-devbox-session")?.trim() ?? ""), "Production database access");
  // Existing agent identity and human approval boundaries are reused throughout.
  const requestGate = (c: Context, id: number) => {
    const denied = sessionGate(c); if (denied) return denied;
    if (isApprovalAllowed(d.remoteAddr?.(c), d.sshApprovalAllowExtra ?? [])) return null;
    const row = getDbRequest(d.db, id);
    return row?.session_id === c.req.header("x-devbox-session") ? null : c.json({ error: "request belongs to another session" }, 403);
  };
  const prepareInBackground = (id: number, session: string | null) => {
    if (!(d.dbOnboardingAutoApprove ?? true) || !d.dbOnboardingHost || !d.prodCatalog) return;
    void onboarding.prepare(id).catch(() => logEvent(d.db, session, "db_onboarding_prepare_failed", { requestId: id }));
  };
  /** An undecided access request that a waiting write of the same project and database includes: the owner decides about the write. */
  const coveredBy = (r: { session_id: string | null; wanted: string; status: string }): number | null => r.status !== "pending" || !isOrcaSession(r.session_id) ? null
    : (d.db.query("SELECT MIN(id) AS id FROM prod_writes WHERE session_id=? AND db=? AND status='blocked' AND (setup_approved_at IS NULL OR setup_operation IS NOT NULL)").get(r.session_id, r.wanted) as { id: number | null }).id;
  const requestView = (id: number) => { const r = onboarding.view(id); return r && { ...r, coveredBy: coveredBy(r) }; };
  /** `forWrite`: only a waiting write needs it. For an Orca project the owner then decides about that write, not about the access. */
  const requestAccess = (session: string | null, name: string, why: string, scope: "read" | "dml" | "migration" = "read", forWrite = false) => {
    const orca = isOrcaSession(session), quiet = orca && forWrite;
    const before = d.db.query("SELECT id,requested_scope FROM db_requests WHERE session_id IS ? AND wanted=? ORDER BY id DESC LIMIT 1").get(session, name) as { id: number; requested_scope: string } | null;
    const id = createDbRequest(d.db, { session, project: session ? prodDbKey(session) : null, wanted: name, why, scope,
      // A devbox session ends, an Orca project stays: a refusal holds for a day, and access taken back can be asked for again.
      ...(orca ? { supersede: true, outdated: (p) => p.status === "rejected" ? (p.decided_at ?? 0) + 24 * 60 * 60_000 <= Date.now()
        : p.status === "approved" && !entitledDbs(d.prodDbAccess ?? {}, prodDbKey(session!), scope === "read" ? "read" : "write").includes(name) } : {}) });
    if (before?.id !== id) {
      logEvent(d.db, session, "db_request", { id, wanted: name });
    }
    if (orca && !forWrite) {
      const row = getDbRequest(d.db, id)!;
      if (row.status === "pending" && (!row.own_scope || SCOPE_RANK[row.own_scope] < SCOPE_RANK[scope])) d.db.query("UPDATE db_requests SET own_scope=?,own_why=? WHERE id=?").run(scope, why, id);
    }
    if (before?.id !== id && !quiet) {
      d.notify(sharedTitle("Database access requested", session), `#${id}: ${name} — ${why.slice(0, 100)}`, { target: { kind: "prodWrites" }, blocked: true });
      void d.listener.dbRequest({ id, wanted: name, why, project: session ? prodDbKey(session) : null, session, ...(fromShared(session) ? { shared: true } : {}) }, () => { try { onboarding.reject(id); } catch {} });
    }
    const result = onboarding.view(id)!;
    const widened = before?.id === id && before.requested_scope !== result.requested_scope;
    if (result.state === "pending" || orca && widened) prepareInBackground(id, session);
    if (widened) logEvent(d.db, session, "db_request_scope_changed", { id, from: before.requested_scope, to: result.requested_scope });
    if (widened && !quiet) {
      d.notify(sharedTitle("Database access scope updated", session), `#${id}: ${name} — ${result.requested_scope}. Review the updated setup plan.`, { target: { kind: "prodWrites" }, blocked: true });
    }
    return result;
  };
  const requestUnknown = (c: Context, name: string, why: string, scope: "read" | "dml" | "migration" = "read") =>
    requestAccess(c.req.header("x-devbox-session")?.trim() || null, name, why, scope);
  app.post("/api/prod-db/requests", async (c) => {
    const denied = sessionGate(c); if (denied) return denied;
    const mac = macProdDb(c); if (mac) return mac;
    const b = await c.req.json().catch(() => ({}));
    if (typeof b.wanted !== "string" || !/^[a-z_][a-z0-9_]{0,62}$/.test(b.wanted.trim())) return c.json({ error: "wanted must be a database identifier" }, 400);
    if (typeof b.why !== "string" || !b.why.trim()) return c.json({ error: "why is required" }, 400);
    if (b.scope !== undefined && !["read", "dml", "migration"].includes(b.scope)) return c.json({ error: "scope must be read, dml or migration" }, 400);
    return c.json(requestUnknown(c, b.wanted.trim(), b.why.trim(), b.scope ?? "read"));
  });
  app.get("/api/prod-db/requests", (c) => {
    const denied = sessionGate(c); if (denied) return denied;
    const all = isApprovalAllowed(d.remoteAddr?.(c), d.sshApprovalAllowExtra ?? []);
    return c.json(onboarding.list().filter((r) => all || r.session_id === c.req.header("x-devbox-session")).map((r) => ({ ...r, coveredBy: coveredBy(r) })));
  });
  app.get("/api/prod-db/requests/:id", (c) => {
    const id = Number(c.req.param("id")), denied = requestGate(c, id); if (denied) return denied;
    const row = requestView(id); return row ? c.json(row) : c.json({ error: "unknown request" }, 404);
  });
  app.get("/api/prod-db/requests/:id/discovery", async (c) => {
    const id = Number(c.req.param("id")), denied = requestGate(c, id); if (denied) return denied;
    const row = getDbRequest(d.db, id); if (!row) return c.json({ error: "unknown request" }, 404);
    return c.json(await onboarding.discover(row));
  });
  app.post("/api/prod-db/requests/:id/prepare", async (c) => {
    const id = Number(c.req.param("id")), denied = requestGate(c, id); if (denied) return denied;
    if (!getDbRequest(d.db, id)) return c.json({ error: "unknown request" }, 404);
    // Choosing another target or account name is the owner's decision, made in the dashboard.
    return c.json(await onboarding.prepare(id, orcaCaller(c) !== null ? {} : await c.req.json().catch(() => ({}))));
  });
  app.post("/api/prod-db/requests/:id/resume", async (c) => {
    const id = Number(c.req.param("id")), denied = requestGate(c, id); if (denied) return denied;
    const row = onboarding.view(id);
    if (!row?.operationId || !["approved", "failed"].includes(getOperation(d.db, row.operationId)?.status ?? "")) return c.json({ error: "this setup has no reusable approval" }, 409);
    void onboarding.resume(id);
    return c.json(onboarding.view(id), 202);
  });
  for (const legacy of ["command", "confirm"]) app.post(`/api/prod-db/requests/:id/${legacy}`, (c) => c.json({
    error: "Manual setup attestation is retired. Prepare and approve a verified host operation.", code: "use_prepared_operation", nextAction: `/api/prod-db/requests/${c.req.param("id")}/prepare`,
  }, 410));
  app.post("/api/prod-db/requests/:id/reject", (c) => {
    const denied = approvalGate(c); if (denied) return denied;
    const id = Number(c.req.param("id"));
    try { onboarding.reject(id); return c.body(null, 204); }
    catch (e) {
      const approved = getOperation(d.db, onboarding.view(id)?.operationId ?? 0)?.status === "approved";
      return c.json({ error: (e as Error).message, ...(approved ? { code: "setup_approved" } : {}) }, 409);
    }
  });
  app.get("/api/coolify/instances", (c) => {
    const denied = sessionGate(c); if (denied) return denied;
    const locked = vaultGate(c); if (locked) return locked;
    const names = Object.keys(d.coolifyInstances?.() ?? {}).sort();
    return c.json({ instances: orcaCaller(c) === null ? names : names.filter((n) => orcaProject(c)?.coolify?.includes(n)) });
  });
  // Coolify for Orca projects (infra/orca/coolify-mcp): reading without secrets, and changes that wait for the owner.
  // A rule had not changed anything yet when devd stopped, so it can decide again.
  d.db.query("UPDATE operations SET status='pending' WHERE status='running' AND id IN (SELECT operation_id FROM rule_uses WHERE state='waiting')").run();
  const coolify = createCoolifyRequests({
    db: d.db, instances: () => d.coolifyInstances?.() ?? {}, fetch: d.coolifyFetch,
    allowed: (session, instance) => isOrcaSession(session) && !!d.orcaProject?.(session.replace(/^orca-/, ""))?.coolify?.includes(instance),
  });
  /** Before the vault and the instance, so a refusal does not depend on either. */
  const coolifyGate = (c: Context, instance: string): Response | null =>
    orcaCaller(c) !== null && orcaProject(c)?.coolify?.includes(instance) ? vaultGate(c)
      : c.json({ error: "this project may not use this Coolify instance; the owner allows it with `orca-project allow NAME coolify INSTANCE` on the host", code: "instance_not_allowed" }, 403);
  const coolifyError = (c: Context, e: unknown) => {
    const detail = safeOperationError(e);
    return c.json({ ...detail, error: detail.message }, detail.code === "coolify_request_invalid" ? 400 : detail.code === "coolify_not_found" ? 404 : detail.category === "decision" ? 409 : 502);
  };
  app.get("/api/coolify/:instance/resources/:kind/:uuid?/:part?", async (c) => {
    const { instance, kind, uuid, part } = c.req.param() as { instance: string; kind: string; uuid?: string; part?: string };
    const denied = coolifyGate(c, instance); if (denied) return denied;
    const inst = d.coolifyInstances?.()[instance];
    if (!inst) return c.json({ error: "unknown Coolify instance", code: "missing_configuration" }, 404);
    try { return c.json(await readCoolify(inst, kind, uuid, part, d.coolifyFetch)); }
    catch (e) { return coolifyError(c, e); }
  });
  app.post("/api/coolify/:instance/requests", async (c) => {
    const instance = c.req.param("instance"), denied = coolifyGate(c, instance); if (denied) return denied;
    const session = orcaSession(orcaCaller(c)!);
    try {
      const { row, created } = await coolify.propose(session, instance, await c.req.json().catch(() => null));
      if (created) {
        logEvent(d.db, session, "operation_proposed", { op: row.op, id: row.id });
        if (!rules.take(row)) askOwner(row);
      }
      return c.json(withWatch(c, row));
    } catch (e) { return coolifyError(c, e); }
  });
  app.post("/api/coolify/requests/:id/secrets", async (c) => {
    if (orcaCaller(c) === null) return c.json({ error: "only the Orca project that asked can read the values" }, 403);
    const locked = vaultGate(c); if (locked) return locked;
    const session = orcaSession(orcaCaller(c)!), id = Number(c.req.param("id"));
    try {
      const result = await coolify.collect(session, id);
      if (!result) return c.json({ error: "nothing to read: the request is not yours, not approved, already read, or the time is up" }, 404);
      logEvent(d.db, session, "coolify_secrets_read", { id, count: result.count });
      c.header("cache-control", "no-store");
      return c.json({ values: result.values });
    } catch (e) { return coolifyError(c, e); }
  });
  // For the host before a night shift (infra/orca/night-shift.ts): what the area could do past the guard above.
  app.get("/api/orca-night/:name", async (c) => {
    const denied = approvalGate(c); if (denied) return denied;
    const locked = vaultGate(c); if (locked) return locked;
    const session = orcaSession(c.req.param("name"));
    try { return c.json({ ssh: listGrants(d.db).some((g) => g.session_id === session), autoDeploys: await autoDeploys(d.coolifyInstances?.() ?? {}, d.coolifyFetch) }); }
    catch (e) { return coolifyError(c, e); }
  });
  app.get("/api/coolify/:instance/databases", async (c) => {
    const denied = sessionGate(c); if (denied) return denied;
    const locked = vaultGate(c); if (locked) return locked;
    const inst = d.coolifyInstances?.()[c.req.param("instance").trim()];
    if (!inst) return c.json({ error: "unknown Coolify instance", code: "missing_configuration" }, 404);
    try { return c.json({ databases: await listCoolifyDatabases(inst) }); }
    catch { return c.json({ error: "Coolify database discovery failed; check connectivity and API permissions.", code: "coolify_unavailable" }, 502); }
  });
  app.get("/api/coolify/:instance/applications/:uuid/logs", async (c) => {
    const denied = sessionGate(c); if (denied) return denied;
    const instance = c.req.param("instance"), uuid = c.req.param("uuid");
    // Before the vault and the instance, so a refusal does not depend on either.
    if (orcaCaller(c) !== null && !orcaProject(c)?.logs?.includes(`${instance}/${uuid}`)) {
      return c.json({ error: "this project may not read the logs of this application; the owner allows it with `orca-project allow` on the host", code: "application_not_allowed" }, 403);
    }
    if (!/^[A-Za-z0-9]+$/.test(uuid)) return c.json({ error: "bad application uuid" }, 400);
    const lines = Number(c.req.query("lines") ?? 200);
    if (!Number.isInteger(lines) || lines < 1 || lines > 2000) return c.json({ error: "lines must be 1 to 2000" }, 400);
    const locked = vaultGate(c); if (locked) return locked;
    const inst = d.coolifyInstances?.()[instance];
    if (!inst) return c.json({ error: "unknown Coolify instance", code: "missing_configuration" }, 404);
    const deployment = c.req.query("deployment") === "1";
    try {
      const result = await (d.applicationLogs ?? applicationLogs)(inst, uuid, { lines, deployment });
      logEvent(d.db, c.req.header("x-devbox-session")?.trim() || null, "application_logs_read", { instance, application: uuid, deployment });
      return c.json(result);
    } catch (e) { const detail = safeOperationError(e); return c.json({ ...detail, error: detail.message }, 502); }
  });
  // Rechecks read-only prerequisites and continues the same approved plan after a
  // temporary outage/manual 1Password step, even when the dashboard is closed.
  // With a locked vault every check fails and only uses up the pause before the next one, so a setup
  // interrupted by a restart would continue long after the vault was unlocked.
  const onboardingTimer = setInterval(() => { if (!d.vault?.isLocked()) void onboarding.tick().catch(() => {}); }, d.onboardingPollMs ?? 15_000);
  onboardingTimer.unref();

  /** The owner approved what `checks` said; when that no longer holds, nothing is deployed. Returns what to watch afterwards. */
  const readyToDeploy = async (row: OpRow, params: Record<string, string>) => {
    if (row.op !== "deploy" || !params.checks) return null;
    if (!d.inspectDeployment) throw deploymentMoved("devd cannot check the deployment again.");
    const shown = JSON.parse(params.checks) as Checks, target = { instance: params.instance!, application: params.application!, commit: params.commit! };
    // Only what runs and what is being deployed can change; the comparison of two fixed commits cannot.
    const returns = "minutes" in shown.returns, project = row.session_id!.replace(/^orca-/, ""), rights = d.orcaProject?.(project), key = `${target.instance}/${target.application}`;
    if (!rights?.apps.includes(key)) throw deploymentMoved("The project may no longer deploy this application.");
    if (returns && !rights.returns?.includes(key)) throw deploymentMoved("The automatic return shown to the owner was turned off.");
    const merge = shown.merge && "repo" in shown.merge ? shown.merge : undefined;
    const { checks, settled, newest } = await d.inspectDeployment(target, { returns, merge: !!merge });
    if (!settled) throw deploymentMoved("Another deployment of this application is in progress.");
    if (checks.running !== shown.running) throw deploymentMoved("Another version runs now than when the owner was asked.");
    // The owner approved both halves; when the second one is no longer possible, the first one does not start either.
    if (merge && (!d.deployMerge || JSON.stringify(checks.merge) !== JSON.stringify(merge))) throw deploymentMoved("The merge is no longer what the owner was shown: the main branch moved, another application deploys from it, or devd cannot check it.");
    if (!shown.address || !returns && !merge && (shown.returns as { no: string }).no === "not_enabled") return null;
    if (!d.deployWatch || !d.probeAddress) throw deploymentMoved("The promised check after the deployment is not available.");
    if (checks.address !== shown.address) throw deploymentMoved("The application's address has changed.");
    // One lost answer must not cost the owner the return they are approving.
    let answered = false;
    for (let i = 0; i < 3 && !answered; i++) { if (i) await Bun.sleep(d.probePauseMs ?? 3000); answered = await d.probeAddress(shown.address); }
    return { operation_id: row.id, project, before: newest ?? null, instance: target.instance, application: target.application, app: params.app ?? target.application, commit_sha: target.commit, previous_sha: returns ? shown.running! : "", address: shown.address, answered, merge };
  };
  /** Runs an approved operation. With `begin` a pending restart, for a rule (rules.ts): then the answer false means that nothing was
   *  changed and it is pending again, and no reason is kept, because the agent that asked could read it. */
  const executeQueuedOperation = async (id: number, begin?: () => void): Promise<boolean> => {
    const from = begin ? "pending" : "approved", row = getOperation(d.db, id); if (!row || row.status !== from || begin && row.op !== RULE_OP || !d.execOperation || d.vault?.isLocked()) return false;
    const params = JSON.parse(row.params) as Record<string, string>;
    if (params.afterWrite) {
      const write = getProposal(d.db, Number(params.afterWrite));
      if (!write || write.status !== "executed") {
        if (!write || ["failed", "rejected"].includes(write.status)) setOperationStatus(d.db, id, "failed", { error: `Dependent SQL proposal #${params.afterWrite} ${write?.status ?? "is missing"}; deployment was not started.` });
        return false;
      }
    }
    if (!d.db.query("UPDATE operations SET status='running' WHERE id=? AND status=?").run(id, from).changes) return false;
    let begun = !begin;
    try {
      const watch = await readyToDeploy(row, params);
      if (watch) d.deployWatch!.prepare(watch, watch.answered);
      if (watch?.merge) d.deployMerge!.prepare({ operation_id: id, project: watch.project, target: `${watch.instance}/${watch.application}`, app: watch.app, commit_sha: watch.commit_sha, plan: watch.merge });
      const start = begin && (() => { begin(); d.db.query("UPDATE operations SET decided_at=? WHERE id=?").run(Date.now(), id); logEvent(d.db, row.session_id, "operation_approved", { id, op: row.op }); begun = true; });
      let result: string;
      try {
        result = isCoolifyOp(row.op) ? await coolify.execute(row, start) : await d.execOperation(row.op, params);
        if (watch) d.deployWatch!.settle(id, { deployment: deploymentOf(result) });
      } catch (e) {
        if (watch) d.deployWatch!.settle(id, sentDeployment(e));
        throw e;
      }
      setOperationStatus(d.db, id, "executed", { result });
      logEvent(d.db, row.session_id, "operation_executed", { id, op: row.op, afterWrite: params.afterWrite });
    } catch (e) {
      if (!begun) { d.db.query("UPDATE operations SET status='pending' WHERE id=? AND status='running'").run(id); return false; }
      const detail = safeOperationError(e);
      setOperationStatus(d.db, id, "failed", { error: detail.message, errorDetails: detail });
      logEvent(d.db, row.session_id, "operation_failed", { id, ...detail });
    }
    return true;
  };
  const rules = createRules({
    db: d.db, watch: (id) => d.deployWatch?.get(id), locked: () => d.vault?.isLocked() ?? false, run: executeQueuedOperation, ask: askOwner, delay: d.ruleDelay, hour: d.ruleHour,
    build: async (row) => { if (!d.buildOf) throw new Error("devd cannot read builds"); return d.buildOf({ instance: (JSON.parse(row.params) as { instance: string }).instance, result: row.result }); },
    tell: (row) => {
      d.notify("Approved by your rule", `#${row.id}: ${(JSON.parse(row.params) as { app?: string }).app ?? row.op} (${row.session_id})`, { target: { kind: "operations", id: String(row.id) }, quiet: true });
    },
    failed: (row) => d.notify("A rule stopped working", `#${row.id}: ${row.error ?? "failed"} The rule is suspended.`, { target: { kind: "operations", id: String(row.id) }, phoneOnly: true }),
    ready: async (row) => {
      const p = JSON.parse(row.params) as Record<string, string>;
      return await d.sameCode?.({ instance: p.instance!, application: p.resource! }) ? undefined : "other_code";
    },
  });
  const ownerGate = (c: Context): Response | null => {
    const denied = approvalGate(c); if (denied) return denied;
    return ownersDevice(c) ? null : c.json({ error: "rules are managed only from the owner's phone" }, 403);
  };
  app.get("/api/rules", (c) => ownerGate(c) ?? c.json({ rules: rules.list(), suggestions: rules.suggestions(), limits: RULE_LIMITS }));
  app.post("/api/rules", async (c) => {
    const denied = ownerGate(c); if (denied) return denied;
    // An address is not the owner: only the key behind Face ID makes a rule, over everything that the rule will cover.
    const s = await signed(c, "confirm_key"); if (s instanceof Response) return s;
    const id = rules.create(s.body, s.phone);
    if (id === undefined) return c.json({ error: "this suggestion no longer stands" }, 409);
    // Not an event: containers can read those.
    console.log(`rule #${id} made from ${s.phone}: ${s.body.op} of ${s.body.app} (${s.body.instance}/${s.body.resource}) for ${s.body.session}, ${s.body.days} days`);
    d.notify("A rule was made", `${s.body.app} (${s.body.session}), ${s.body.days} days, from ${s.phone}. If it was not you, revoke it in the Hub.`, { phoneOnly: true, needsOwner: true });
    return c.json({ id });
  });
  app.post("/api/rules/suggestions/:key/dismiss", (c) => ownerGate(c) ?? (rules.dismiss(c.req.param("key")) ? c.body(null, 204) : c.json({ error: "unknown suggestion" }, 404)));
  app.post("/api/rules/:id/revoke", (c) => ownerGate(c) ?? (rules.revoke(Number(c.req.param("id"))) ? c.body(null, 204) : c.json({ error: "unknown rule" }, 404)));
  d.db.query("UPDATE operations SET status='failed',error='Host restarted during execution; verify external result before creating another operation.' WHERE status='running'").run();
  // The result of SQL that was running is unknown, so what the owner approved after it asks them again (as writeSetup.ts giveBack).
  d.db.query(`UPDATE prod_writes SET setup_operation=NULL, setup_plan=NULL, setup_approved_at=NULL, asked=NULL WHERE status='blocked' AND setup_approved_at IS NOT NULL
    AND EXISTS (SELECT 1 FROM prod_writes i WHERE i.status='approved' AND i.session_id IS prod_writes.session_id AND i.db=prod_writes.db)`).run();
  const interrupted = d.db.query("UPDATE prod_writes SET status='failed',error='Host restarted during SQL execution; transaction result must be verified before any new proposal.' WHERE status='approved' RETURNING id,session_id,db").all() as { id: number; session_id: string | null; db: string }[];
  const operationTimer = setInterval(() => {
    // A synchronous throw in setInterval is an uncaught exception (crashes the process);
    // a closed DB (end of the app's lifetime, typically in tests) stops the timer.
    try {
      coolify.sweep(); // also with a locked vault: waiting requests hold values in memory
      rules.tick().catch(() => {}); // also with a locked vault: then it asks the owner
      syncWrites(); // also with a locked vault: an approval can run out
      if (d.vault?.isLocked()) return;
      for (const op of listOperations(d.db, { status: "approved" })) if (op.op !== "db-onboard") void executeQueuedOperation(op.id);
    } catch (e) {
      if (e instanceof RangeError && /closed database/.test(e.message)) clearInterval(operationTimer);
      else console.error("operations tick failed:", e);
    }
  }, d.operationPollMs ?? 2000);
  operationTimer.unref();
  app.post("/api/operations/:id/approve", async (c) => {
    const denied = approvalGate(c); if (denied) return denied;
    // Vault gate FIRST: execution touches credentials, so locked = 423,
    // not a crash somewhere inside the operation.
    const locked = vaultGate(c); if (locked) return locked;
    const id = Number(c.req.param("id"));
    const row = getOperation(d.db, id);
    const self = macSelfApproval(c, row?.session_id); if (self) return self;
    if (!row) return c.json({ error: "unknown proposal" }, 404);
    if (row.op === "db-onboard") {
      try { return c.json(onboarding.approve(id), 202); }
      catch (e) { return c.json({ error: (e as Error).message }, 409); }
    }
    if (!d.execOperation) return c.json({ error: "broker is not configured" }, 503);
    // An address says only which machine asks, and agents run on some of them. What moves a main branch needs the key of the phone.
    if (row.op === "deploy" && includesMerge(row.params)) return c.json({ error: "this request also merges into the main branch, so it can be approved only in the Hub app on the owner's phone", code: "signature_required" }, 403);
    // The state guards against double approval and approval of an already rejected proposal.
    if (row.status !== "pending") return c.json({ error: `proposal is in state ${row.status}` }, 409);
    if (!d.db.query("UPDATE operations SET status='approved',decided_at=? WHERE id=? AND status='pending'").run(Date.now(), id).changes) return c.json({ error: "operation already decided" }, 409);
    logEvent(d.db, row.session_id, "operation_approved", { id, op: row.op });
    await executeQueuedOperation(id);
    const current = getOperation(d.db, id)!;
    return c.json(current, current.status === "approved" ? 202 : current.status === "failed" ? 502 : 200);
  });

  // Several at once. The signature covers exactly what the phone showed (approveTogether.ts); one that fails says so by name.
  app.post("/api/operations/approve-together", async (c) => {
    const denied = approvalGate(c); if (denied) return denied;
    const locked = vaultGate(c); if (locked) return locked;
    const s = await signed(c, "confirm_key"); if (s instanceof Response) return s;
    const items = parseItems(s.body);
    if (!items) return c.json({ error: "expected a list of 1 to 20 different requests" }, 400);
    if (!d.execOperation) return c.json({ error: "broker is not configured" }, 503);
    const now = Date.now(), decided = d.db.transaction(() => compare(items, (id) => getOperation(d.db, id)).map((x) => {
      if (!x.no) d.db.query("UPDATE operations SET status='approved',decided_at=? WHERE id=? AND status='pending'").run(now, x.item.id);
      return x;
    }))();
    const approved = decided.filter((x) => !x.no);
    for (const { row } of approved) logEvent(d.db, row!.session_id, "operation_approved", { id: row!.id, op: row!.op });
    console.log(`approved together from ${s.phone}: ${approved.map((x) => `#${x.item.id}`).join(", ") || "nothing"}`);
    // Each on its own: one that throws must not hide the others.
    await Promise.allSettled(approved.map((x) => executeQueuedOperation(x.item.id)));
    return c.json({ items: decided.map((x) => {
      const row = getOperation(d.db, x.item.id), p = row ? JSON.parse(row.params) as Record<string, string> : {};
      return { id: x.item.id, ...(row ? { name: p.app ?? `${p.instance}/${p.application ?? p.resource}` } : {}), ...(x.no ? { no: x.no } : { status: row!.status, ...(row!.error ? { error: row!.error } : {}) }) };
    }) });
  });

  app.post("/api/operations/:id/reject", (c) => {
    const denied = approvalGate(c); if (denied) return denied;
    const id = Number(c.req.param("id"));
    const row = getOperation(d.db, id);
    if (!row) return c.json({ error: "unknown proposal" }, 404);
    if (row.status !== "pending") return c.json({ error: `proposal is in state ${row.status}` }, 409);
    if (row.op === "db-onboard") onboarding.reject(Number(JSON.parse(row.params).requestId));
    else setOperationStatus(d.db, id, "rejected");
    coolify.forget(id);
    return c.body(null, 204);
  });

  app.post("/api/vault/unlock", async (c) => {
    if (!d.vault) return c.json({ error: "vault is not configured" }, 503);
    const body = (await c.req.json().catch(() => ({}))) as { passphrase?: string };
    if (typeof body.passphrase !== "string" || !body.passphrase) return c.json({ error: "passphrase is required" }, 400);
    // We do not distinguish the error (wrong phrase vs. broken file) — there is no point advising
    // someone guessing the phrase. The detail goes to the server log, not the response.
    try { d.vault.unlock(body.passphrase); return c.json({ locked: false }); }
    catch (e) { console.error("vault unlock failed:", (e as Error).message); return c.json({ error: "wrong passphrase" }, 401); }
  });

  app.post("/api/vault/lock", (c) => { d.vault?.lock(); return c.body(null, 204); });

  /** Gate for routes touching credentials. Returns a Response when locked, otherwise null.
   *  Called as the FIRST thing in the route — before config checks, otherwise a locked
   *  vault with unconfigured 1P would return 503 and the lock would never show. */
  const vaultGate = (c: Context): Response | null =>
    d.vault?.isLocked() ? c.json({ error: "vault is locked — unlock it in the dashboard" }, 423) : null;

  /** Network gate for HUMAN decisions on SSH keys (approve/deny, grant revoke)
   *  and for cross-session listing (GET of approvals/grants lists) — without it an agent
   *  in a container could approve its own request and see `why`/`cwd`/`target`
   *  of other sessions (see devd network model, docs/mac.md). `srv` inside the
   *  container only calls create/poll/activate (POST /api/ssh-approvals, GET
   *  /api/ssh-approvals/:id, POST /:id/activate) — those DO NOT have this gate, otherwise
   *  the whole approval flow would break (poll waits for the human's answer, activate takes
   *  the socket for a request the container itself created).
   *
   *  Called BEFORE `vaultGate`, not after it: `vaultGate` reveals the vault state
   *  (423 vs. another code) to a caller we have not yet verified is allowed
   *  here at all — perimeter first (where the request came from), then business state
   *  (vault) for whoever passed the perimeter.
   *
   *  Unknown/unrecognized address → fail-closed (403); the log line carries either the address
   *  or that it was determined as "unknown" — that is the only way to tell from the production
   *  log a misconfigured source (typically the dashboard's cloudflared tunnel,
   *  see DEVD_APPROVAL_ALLOW in docs/mac.md) from a real attempt from outside. */
  const approvalGate = (c: Context): Response | null => {
    const addr = d.remoteAddr?.(c);
    if (isApprovalAllowed(addr, d.sshApprovalAllowExtra ?? [])) return null;
    console.warn(`SSH approval: denied (${c.req.method} ${c.req.path}) — address ${addr ?? "unknown"} is not in the allowlist`);
    return c.json({ error: "this network address has no access to SSH approvals" }, 403);
  };

  const vault = d.vault;
  const signed = registerPhones(app, { db: d.db, notify: d.notify, approvalGate, chat: d.assistant?.chat, passphrase: vault?.verify ? (p) => vault.verify!(p) : undefined });
  if (d.assistant) registerAssistant(app, { db: d.db, config: d.assistant, run: d.assistant.run, project: (name) => d.orcaProject?.(name), notify: d.notify, signed });

  const macAddrs = d.macAddresses ?? macAddresses(undefined, undefined);
  /** An agent in a Mac session runs on the Mac, whose tailnet address passes `approvalGate`: without this
   *  it could approve its own srv request, operation or production SQL. A human answers it in the Mac
   *  dialog (the listener's callback, not an approve route), on the iPhone or in the dashboard. Called
   *  after `approvalGate`/`vaultGate`, with the session of a row found by a pure lookup: a refused call must
   *  change nothing. Not knowing the Mac's address refuses every address (fail closed). */
  const macSelfApproval = (c: Context, sessionId: string | null | undefined): Response | null => {
    if (!sessionId) return null;
    // A request can outlive its session: the id then belongs to whatever host the session that ended was on.
    const row = getSession(d.db, sessionId);
    if (!(row ? isMacSession(row) : endedHost(d.db, sessionId) === "mac")) return null;
    if (!macAddrs.ok) return c.json({ error: macAddrs.reason, code: "mac-address-unknown" }, 403);
    const addr = d.remoteAddr?.(c);
    if (!isMacAddress(addr, macAddrs.addrs)) return null;
    console.warn(`Mac session approval: denied (${c.req.method} ${c.req.path}) — address ${addr} is the Mac's own`);
    return c.json({ error: MAC_SELF_APPROVAL, code: "mac-self-approval" }, 403);
  };

  // --- Limits and caller identity for the SSH gate ---------------------------------
  // EVERY container on the host can reach the SSH gate routes: devd listens on 0.0.0.0
  // and ufw allows 4300/tcp from all docker bridge networks (see configure_ufw in setup.sh). So it is not
  // only devbox sessions, but everything else running on the host — Coolify
  // apps, gh-runner, databases. The routes are NOT reachable from the internet.
  //
  // `approvalGate` (address allowlist) cannot be applied to them: `image/srv` calls them precisely
  // from a container, so the gate would lock out its own clients. The spec intends this
  // (2026-09-02-ssh-key-approval-design.md: "Remains: GET /api/op/ssh-keys"). Instead
  // two weaker but compatible restrictions apply: you must prove an existing
  // session (sessionGate) and must not hammer (the limiters below).

  /** How many approval prompts one caller may trigger. Eight per ten minutes is
   *  an order of magnitude above normal traffic (`srv` is called a few times per hour) and far below
   *  the point where a human could be clicked into consent. */
  const approvalLimiter = createRateLimiter(8, 10 * 60_000);
  /** Key listing is cheap (in production behind `memoAsyncStrict`); this limit is against
   *  enumeration and watching for changes, not against call cost — hence it is looser. */
  const keyListLimiter = createRateLimiter(30, 10 * 60_000);

  /** Limit key: the session, and when the caller did not send one, their address. Falling back to a
   *  constant (not to "no limit") keeps the gate fail-closed even for a caller we know
   *  nothing about — several such callers then share one window, which is intended. */
  const limitKey = (c: Context): string =>
    c.req.header("x-devbox-session") || d.remoteAddr?.(c) || "unknown";

  const limitGate = (c: Context, limiter: { take: (k: string) => { ok: boolean; retryAfterSec: number } }): Response | null => {
    const { ok, retryAfterSec } = limiter.take(limitKey(c));
    if (ok) return null;
    console.warn(`SSH gate: rate limit exhausted (${c.req.method} ${c.req.path}) — ${limitKey(c)}, next in ${retryAfterSec}s`);
    return c.json({ error: `too many requests — try again in ${retryAfterSec} s` }, 429, { "retry-after": String(retryAfterSec) });
  };

  /** The caller is either the approving human (mac/phone/dashboard — address from the allowlist),
   *  or a running devbox session. A foreign container on one of the docker bridges is neither.
   *
   *  The session is verified against the DB, not just for non-emptiness: without that a
   *  made-up header would suffice. It is a weak identity (a running session's id is not a secret and
   *  a container can read it from docker.sock), so it does not form a boundary — it only
   *  narrows the circle from "anything on the host" to "devbox", which for a key-name listing is the
   *  difference that matters. */
  const sessionGate = (c: Context): Response | null => {
    if (orcaCaller(c) !== null) return null; // identified by its socket, orcaGuard has checked the header
    if (isApprovalAllowed(d.remoteAddr?.(c), d.sshApprovalAllowExtra ?? [])) return null;
    const session = c.req.header("x-devbox-session") ?? "";
    if (session && getSession(d.db, session)) return null;
    console.warn(`SSH gate: denied (${c.req.method} ${c.req.path}) — caller is neither a session nor an approving address`);
    return c.json({ error: "this request must come from a running devbox session" }, 403);
  };

  /** The prod-db catalog key is `<project>-<repo>` (same semantics as
   *  `SessionManager.prodMounts`) — built from the session row's columns, not from
   *  parsing its id, because after Task 3 the id may carry a sequence suffix.
   *  When the row does not exist (empty header, deleted session, foreign value),
   *  it falls back to today's derivation from the string, so behavior does not change where
   *  it passes today without a DB row. */
  const prodDbKey = (session: string): string => {
    if (isOrcaSession(session)) return orcaAccessKey(session);
    const row = getSession(d.db, session);
    if (row) return `${row.project}-${row.repo}`;
    return session.startsWith("dev-") ? session.slice(4) : session;
  };

  const writeGate = (c: Context, id: number) => {
    const denied = sessionGate(c); if (denied) return denied;
    const w = getProposal(d.db, id);
    return isApprovalAllowed(d.remoteAddr?.(c), d.sshApprovalAllowExtra ?? []) || w?.session_id === c.req.header("x-devbox-session") ? null : c.json({ error: "write belongs to another session" }, 403);
  };
  const blockedWrite = (w: ReturnType<typeof getProposal>) => {
    if (!w) return "unknown write";
    const entry = d.prodCatalog && dbEntry(d.prodCatalog, w.db);
    if (!entry) return "database_unknown";
    if (!entry.rwUser || !entry.rwOpItem) return "write_access_not_configured";
    if (w.scope === "migration" && (!entry.migrationUser || !entry.migrationOpItem)) return "migration_access_not_configured";
    if (!entitledDbs(d.prodDbAccess ?? {}, prodDbKey(w.session_id ?? ""), "write").includes(w.db)) return "write_access_not_granted";
    return null;
  };
  const notifyWriteReady = (w: NonNullable<ReturnType<typeof getProposal>>) => {
    d.notify(sharedTitle("Production SQL awaiting approval", w.session_id), `#${w.id}: ${w.db} — ${w.scope}. Review the exact SQL in Operations.`, { target: { kind: "prodWrites", id: String(w.id) }, blocked: true });
  };
  const newestRequest = (w: { session_id: string | null; db: string }) =>
    (d.db.query("SELECT id FROM db_requests WHERE session_id IS ? AND wanted=? ORDER BY id DESC LIMIT 1").get(w.session_id, w.db) as { id: number } | null)?.id;
  /** Runs an approved write. The claim makes it start at most once; a restart meanwhile marks it as failed (above). */
  const runWrite = async (id: number, from: "pending" | "blocked"): Promise<{ status: 200 | 409 | 502; body: object }> => {
    if (!d.db.query("UPDATE prod_writes SET status='approved',decided_at=? WHERE id=? AND status=?").run(Date.now(), id, from).changes) return { status: 409, body: { error: "write already decided" } };
    const w = getProposal(d.db, id)!;
    try {
      const entry = dbEntry(d.prodCatalog!, w.db)!;
      const res = await d.execProdWrite!({ entry, server: d.prodCatalog!.servers[entry.server], sql: w.sql, preview: false, scope: w.scope });
      setStatus(d.db, id, "executed", { result: res.note }); logEvent(d.db, w.session_id, "prod_write_executed", { id, scope: w.scope });
      return { status: 200, body: res };
    } catch (e) {
      const message = /^(ddl_permission_denied|write_permission_denied|database_write_failed|migration_credentials_missing|write_credentials_missing)/.test((e as Error).message)
        ? (e as Error).message : "write_execution_failed: inspect host diagnostics; do not retry through SSH";
      d.db.transaction(() => { setStatus(d.db, id, "failed", { error: message }); setups.giveBack(w); })();
      logEvent(d.db, w.session_id, "prod_write_failed", { id, scope: w.scope });
      return { status: 502, body: { error: message, id } };
    }
  };
  const tellWrite = (w: { id: number; session_id: string | null }, title: string, message: string) =>
    d.notify(sharedTitle(title, w.session_id), message, { target: { kind: "prodWrites", id: String(w.id) }, blocked: true });
  for (const w of interrupted) tellWrite(w, "Result of approved SQL is unknown", `#${w.id}: ${w.db} — devd restarted while the SQL was running. Check the data; it is not run again.`);
  const setups = createWriteSetup({
    db: d.db, catalog: d.prodCatalog, onboarding, requestOf: newestRequest, blocked: blockedWrite, notify: tellWrite,
    projectExists: (session) => isOrcaSession(session) && !!d.orcaProject?.(session!.replace(/^orca-/, "")),
    locked: () => d.vault?.isLocked() ?? false,
    run: async (id) => {
      const w = getProposal(d.db, id)!, { status, body } = await runWrite(id, "blocked");
      // Nobody waits for this answer on the phone any more.
      if (status === 502) tellWrite(w, "Approved SQL failed", `#${id}: ${w.db} — ${(body as { error: string }).error}`);
    },
  });
  /** Moves waiting writes of Orca projects on without anybody polling them, and asks the owner once when one can be approved. */
  const syncWrites = () => {
    if (d.execProdWrite) setups.tick();
    for (const { id } of d.db.query("SELECT id FROM prod_writes WHERE status='blocked' AND setup_approved_at IS NULL AND session_id LIKE 'orca-%'").all() as { id: number }[]) {
      const request = newestRequest(getProposal(d.db, id)!);
      if (request !== undefined && getDbRequest(d.db, request)?.status === "rejected") continue; // the owner's refusal stands
      const w = writeView(id)!;
      if (w.status !== "blocked") continue;
      const problem = w.access?.state === "blocked" ? w.access.blocks.find((b) => b.code !== "scope_changed") : undefined;
      const asked = w.setup ? "ready" : problem ? "blocked" : null;
      if (!asked || w.asked === asked || w.asked === "ready") continue;
      d.db.query("UPDATE prod_writes SET asked=? WHERE id=?").run(asked, id);
      if (w.setup) notifyWriteReady(w); else tellWrite(w, "Production SQL cannot be approved yet", `#${id}: ${w.db} — ${problem!.message} ${problem!.action}`);
    }
  };
  /** After a refusal: the access that only this write needed is not asked for any more. */
  const releaseAccess = (w: NonNullable<ReturnType<typeof getProposal>>) => {
    const id = isOrcaSession(w.session_id) ? newestRequest(w) : undefined, r = id === undefined ? undefined : getDbRequest(d.db, id);
    if (!r || r.status !== "pending") return;
    const left = d.db.query("SELECT id,scope FROM prod_writes WHERE session_id=? AND db=? AND status='blocked' AND setup_approved_at IS NULL").all(w.session_id, w.db) as { id: number; scope: WriteScope }[];
    const needs = [...(r.own_scope ? [{ scope: r.own_scope, why: r.own_why ?? r.why }] : []), ...left.map((x) => ({ scope: x.scope, why: `Needed for SQL proposal #${x.id}` }))]
      .sort((a, b) => SCOPE_RANK[b.scope] - SCOPE_RANK[a.scope]);
    if (!needs.length) {
      try { onboarding.reject(r.id); } catch { return; } // already approved and running
      d.db.query("UPDATE db_requests SET decided_at=0 WHERE id=?").run(r.id); // 0: the refusal was about the SQL, access may be asked again at once
    } else if (!["approved", "failed"].includes(getOperation(d.db, onboarding.view(r.id)?.operationId ?? 0)?.status ?? "") && narrowDbRequest(d.db, r.id, needs[0]!.scope, needs[0]!.why)) {
      prepareInBackground(r.id, w.session_id);
    }
  };
  const writeView = (id: number) => {
    let w = getProposal(d.db, id); if (!w) return null;
    // Approved together with its setup: only the runner moves it on.
    if (w.status === "blocked" && w.setup_approved_at) {
      const target = setups.target(w);
      if (!w.setup_operation) return { ...w, code: "waiting_for_earlier_write", requestId: null, setup: null, target, access: null,
        nextAction: "Approved. Runs by itself after the SQL that was approved earlier for this database; poll this write ID." };
      const request = newestRequest(w), access = request === undefined ? undefined : onboarding.view(request);
      return { ...w, target, code: "access_setup_running", requestId: request ?? null, setup: setups.view(w),
        access: access ? { state: access.state, engine: access.plan?.entry.engine ?? null, blocks: access.blocks, nextAction: access.nextAction } : null,
        nextAction: d.vault?.isLocked() ? "Approved. Continues after the owner unlocks the vault; poll this write ID." : "Approved. The access is being set up, then this exact SQL runs; poll this write ID." };
    }
    const reason = blockedWrite(w);
    if (w.status === "blocked" && !reason) { setStatus(d.db, id, "pending"); w = getProposal(d.db, id)!; notifyWriteReady(w); }
    const writeSession = w.session_id, writeDb = w.db;
    let request = listDbRequests(d.db).find((r) => r.session_id === writeSession && r.wanted === writeDb);
    if (reason && ["pending", "blocked"].includes(w.status)) {
      if (w.status === "pending") { setStatus(d.db, id, "blocked"); w = getProposal(d.db, id)!; }
      // A prior immutable read setup may have completed while this SQL waited.
      // Polling the durable write creates/reuses its scoped access extension;
      // it never changes the previous plan or grants SQL approval.
      request = requestAccess(w.session_id, w.db, isOrcaSession(w.session_id) ? `Needed for SQL proposal #${w.id}` : `Prepare ${w.scope} proposal #${w.id}; SQL approval remains separate`, w.scope, true);
    }
    const setup = isOrcaSession(w.session_id) ? setups.view(w) : null;
    const access = request ? onboarding.view(request.id) : undefined;
    const waiting = ["pending", "blocked"].includes(w.status);
    return { ...w, code: waiting ? reason : null, requestId: request?.id ?? null, setup, target: setups.target(w),
      access: access ? { state: access.state, engine: access.plan?.entry.engine ?? null,
        blocks: access.blocks, nextAction: access.nextAction } : null,
      nextAction: setup ? "The owner approves this exact SQL together with the access setup in the Hub app; poll this write ID." : reason && waiting ? access?.nextAction ?? "Prepare database access in Operations, then poll this same write ID."
        : w.status === "pending" ? "Approve this exact SQL and scope in Operations." : "Poll this write ID for its execution result." };
  };
  app.get("/api/prod-db/catalog", (c) => {
    const denied = sessionGate(c); if (denied) return denied;
    const own = orcaCaller(c) === null ? null : entitledDbs(d.prodDbAccess ?? {}, prodDbKey(c.req.header("x-devbox-session")!), "read");
    return c.json({ databases: (d.prodCatalog?.databases ?? []).filter((e) => !own || own.includes(e.name)).map(({ name, server, engine }) => ({ name, server, engine })) });
  });
  app.get("/api/prod-db/:name/url", async (c) => {
    const denied = sessionGate(c); if (denied) return denied;
    const mac = macProdDb(c); if (mac) return mac;
    const session = c.req.header("x-devbox-session")?.trim() ?? "", project = prodDbKey(session), name = c.req.param("name").trim();
    if (!/^[a-z_][a-z0-9_]{0,62}$/.test(name)) return c.json({ error: "invalid database identifier" }, 400);
    if (!d.prodCatalog) return c.json({ error: "host database catalog is not configured", code: "catalog_unconfigured" }, 503);
    const entry = dbEntry(d.prodCatalog, name);
    // Only an explicit db-request prompts the owner of an Orca project, with the agent's reason.
    if (orcaCaller(c) !== null && !entitledDbs(d.prodDbAccess ?? {}, project, "read").includes(name)) {
      return c.json({ error: "This project has no approved read access.", code: "read_access_not_granted", nextAction: `db-request ${name} --why "<purpose>"` }, 403);
    }
    if (!entry) {
      const request = requestUnknown(c, name, "Agent needs a database not yet in the catalog");
      return c.json({ error: `Unknown database '${name}'; I requested access (request #${request.id}).`, code: "database_unknown", requestId: request.id, request, nextAction: `db-request status ${request.id}` }, 404);
    }
    if (!entitledDbs(d.prodDbAccess ?? {}, project, "read").includes(name)) {
      const request = requestUnknown(c, name, "Request read access to an existing catalog database");
      return c.json({ error: "This project has no approved read access.", code: "read_access_not_granted", requestId: request.id, request, nextAction: `db-request prepare ${request.id}` }, 403);
    }
    const locked = vaultGate(c); if (locked) return locked;
    const proxyHost = entry.engine === "mariadb" ? d.mysqlProxyHost : d.dbProxyHost;
    const proxyReady = entry.engine === "mariadb" ? d.mysqlProxyReady?.() ?? false : d.dbProxyReady?.() ?? true;
    if (!d.dbTargets || !proxyHost || !proxyReady) return c.json({ error: "Host DB proxy is unavailable; real credentials cannot be sent to a session.", code: "proxy_unavailable" }, 503);
    const cred = d.dbTargets.issue(session, name);
    logEvent(d.db, session || null, "prod_db_access", { db: name });
    const host = orcaCaller(c) === null ? proxyHost : entry.engine === "mariadb" ? ORCA_MYSQL_HOST : ORCA_PG_HOST;
    const auth = `${cred.user}:${cred.password}@${host}/${entry.db}`;
    return c.text(entry.engine === "postgres" ? `postgresql://${auth}?sslmode=disable` : `mysql://${auth}`);
  });
  app.post("/api/prod-db/:name/write", async (c) => {
    const denied = sessionGate(c); if (denied) return denied;
    const mac = macProdDb(c); if (mac) return mac;
    const session = c.req.header("x-devbox-session")?.trim() || null, name = c.req.param("name").trim();
    const body = await c.req.json().catch(() => ({}));
    if (!/^[a-z_][a-z0-9_]{0,62}$/.test(name)) return c.json({ error: "invalid database identifier" }, 400);
    if (typeof body.sql !== "string" || !body.sql.trim() || body.sql.length > 1_000_000) return c.json({ error: "SQL is required (up to 1 MB)" }, 400);
    if (body.scope && body.scope !== "dml" && body.scope !== "migration") return c.json({ error: "scope must be dml or migration" }, 400);
    if (body.idempotencyKey !== undefined && (typeof body.idempotencyKey !== "string" || !/^[A-Za-z0-9._:-]{1,128}$/.test(body.idempotencyKey))) return c.json({ error: "invalid idempotency key" }, 400);
    const scope: WriteScope = body.scope ?? "dml";
    // No production SQL is executed while access is being prepared. Preserve the
    // exact proposal now so the waiting agent can continue with the same ID.
    const previousId = (d.db.query("SELECT COALESCE(MAX(id),0) AS id FROM prod_writes").get() as { id: number }).id;
    let id: number;
    try { id = createProposal(d.db, { session, db: name, sql: body.sql, scope, idempotencyKey: body.idempotencyKey,
      exception: typeof body.exception === "string" ? body.exception.trim().slice(0, 2000) : undefined }); }
    catch (e) { return c.json({ error: (e as Error).message }, 409); }
    const w = getProposal(d.db, id)!;
    if (w.status === "pending" && blockedWrite(w)) {
      setStatus(d.db, id, "blocked");
    }
    if (id > previousId) {
      logEvent(d.db, session, "prod_write_proposed", { id, db: name, scope });
      if (w.status === "pending" && !blockedWrite(w)) notifyWriteReady(w);
    }
    return c.json(writeView(id), w.status === "blocked" || blockedWrite(w) ? 202 : 200);
  });
  app.get("/api/prod-db/write-count", (c) => {
    const denied = sessionGate(c); if (denied) return denied;
    const all = isApprovalAllowed(d.remoteAddr?.(c), d.sshApprovalAllowExtra ?? []);
    const row = d.db.query(`SELECT COUNT(*) AS count FROM prod_writes WHERE status IN ('blocked','pending','approved')${all ? "" : " AND session_id=?"}`).get(...(all ? [] : [c.req.header("x-devbox-session") ?? ""])) as { count: number };
    return c.json({ count: row.count });
  });
  app.get("/api/prod-db/writes", (c) => {
    const denied = sessionGate(c); if (denied) return denied;
    const all = isApprovalAllowed(d.remoteAddr?.(c), d.sshApprovalAllowExtra ?? []);
    return c.json(listProposals(d.db).filter((w) => all || w.session_id === c.req.header("x-devbox-session")).map((w) => writeView(w.id)).filter((w) => !c.req.query("status") || w?.status === c.req.query("status")));
  });
  app.get("/api/prod-db/writes/:id", (c) => {
    const id = Number(c.req.param("id")), denied = writeGate(c, id); if (denied) return denied;
    const w = writeView(id); return w ? c.json(w) : c.json({ error: "unknown write" }, 404);
  });
  app.post("/api/prod-db/writes/:id/reject", (c) => {
    const denied = approvalGate(c); if (denied) return denied;
    const id = Number(c.req.param("id")), w = getProposal(d.db, id);
    if (!w || !["pending", "blocked"].includes(w.status)) return c.json({ error: "write is not awaiting a decision" }, 409);
    setStatus(d.db, id, "rejected"); logEvent(d.db, w.session_id, "prod_write_rejected", { id });
    releaseAccess(w);
    return c.json({ ok: true });
  });
  app.get("/api/prod-db/writes/:id/preview", (c) => {
    const denied = approvalGate(c); if (denied) return denied;
    const w = getProposal(d.db, Number(c.req.param("id")));
    if (!w) return c.json({ error: "unknown write" }, 404);
    // ROLLBACK cannot undo sequence changes or external function effects. Preview is
    // a review of the exact proposal, never speculative SQL execution on production.
    return c.json({ rows: 0, note: "SQL has not run. Review the exact statement, target and scope before approval.", sql: w.sql, scope: w.scope, database: w.db, exception: w.exception });
  });
  app.post("/api/prod-db/writes/:id/approve", async (c) => {
    const denied = approvalGate(c); if (denied) return denied;
    const locked = vaultGate(c); if (locked) return locked;
    // getProposal, not writeView: writeView can flip blocked/pending and notify, and a refused call must change nothing.
    const self = macSelfApproval(c, getProposal(d.db, Number(c.req.param("id")))?.session_id); if (self) return self;
    const id = Number(c.req.param("id")), w = writeView(id);
    if (w?.setup?.state === "offered") {
      if (!d.execProdWrite || !d.prodCatalog) return c.json({ error: "write executor unavailable" }, 503);
      const shown = await c.req.json().catch(() => null) as { setup?: unknown; sql?: unknown } | null;
      try { setups.approve(id, { setup: shown?.setup, sql: shown?.sql }); }
      catch (e) { if (!(e instanceof SetupConflict)) throw e; return c.json({ error: e.message, code: "setup_changed", write: writeView(id) }, 409); }
      return c.json(writeView(id), 202);
    }
    if (!w || w.status !== "pending") return c.json({ error: "write is not ready for approval", write: w }, 409);
    const reason = blockedWrite(w); if (reason) return c.json({ error: reason, write: w }, 409);
    if (!d.execProdWrite || !d.prodCatalog) return c.json({ error: "write executor unavailable" }, 503);
    if (isOrcaSession(w.session_id) && setups.earlier(w)) {
      // A caller that does not know the queue would read any success as "the SQL ran".
      const { wait } = await c.req.json().catch(() => ({})) as { wait?: unknown };
      if (wait !== true) return c.json({ error: "SQL approved earlier for this database is not over yet; approve this one after it", code: "earlier_write", write: w }, 409);
      if (!setups.enqueue(w)) return c.json({ error: "write already decided" }, 409);
      logEvent(d.db, w.session_id, "prod_write_approved", { id, db: w.db, scope: w.scope, exception: w.exception, queued: true });
      return c.json(writeView(id), 202);
    }
    logEvent(d.db, w.session_id, "prod_write_approved", { id, db: w.db, scope: w.scope, exception: w.exception });
    const done = await runWrite(id, "pending");
    return c.json(done.body, done.status);
  });

  // To each repo we attach the remembered agent choice (repo_prefs). The merge IS HERE,
  // not in buildTree — the tree is cached and this information changes independently of it.
  app.get("/api/tree", async (c) => {
    const tree = await d.tree();
    const key = (f: string, p: string, r: string) => `${f}/${p}/${r}`;
    const prefs = new Map(listRepoAgents(d.db).map((x) => [key(x.folder, x.project, x.repo), x.agent]));
    return c.json(tree.map((p) => ({
      ...p,
      soloAgent: prefs.get(key(p.folder, p.project, "claudeSolo")) ?? null,
      repos: p.repos.map((r) => ({ ...r, agent: prefs.get(key(p.folder, p.project, r.name)) ?? null })),
    })));
  });

  // `?tmux=1` = additionally the list of tmux sessions in the container (name + label + Claude title).
  // Without the parameter the response is bit-for-bit as before — the dashboard polls often and a fan-out
  // through docker would make it pay needlessly.
  app.get("/api/sessions", async (c) => {
    const n = d.cfg.settings.portsPerSession;
    const now = Date.now();
    // Taint (shareTaint.ts) is computed from the docker id in the container map — after a rebuild the
    // map must be fresh, otherwise the session would look restricted until the next event.
    const taints = sessionsWithTaint(d.db);
    if (taints.size) await identity.refreshIfStale().catch(() => {});
    const shared = sharedSessions.active();
    const rows = listSessions(d.db).map((s) => ({
      ...s,
      ending: d.mgr.isEnding(s.id),
      // The container was shared and has not been rebuilt yet → still restricted (UI offers a rebuild).
      tainted: taints.has(s.id) && isTainted(d.db, s.id, identity.containerIdFor(s.id)),
      // A live share link — its notifications are off meanwhile (notify.ts mutedReason).
      shared: shared.has(s.id),
      // A Mac row has no container and no port block (port_base -1).
      ports: s.host === "mac" ? [] : Array.from({ length: n }, (_, i) => ({ host: s.port_base + i, container: 3000 + i })),
      // Live agent state from metrics — so the manager CLI does not show an autonomously working
      // session (long subagent, no prompt) as "active X min ago". See stats.ts.
      claudeState: classifyClaudeState(lastMetricTs(d.db, s.id), s.last_active_at, now),
    }));
    if (c.req.query("tmux") !== "1" || !d.tmuxProbe) return c.json(rows);
    const byContainer = await d.tmuxProbe(vpsOnly(rows).filter((s) => s.status === "running").map((s) => s.container));
    return c.json(rows.map((s) => ({ ...s, tmux: byContainer[s.container] ?? [] })));
  });

  // Progress of a running POST /api/sessions for the same repo (clone, worktree, pull, container) —
  // the CLI polls it until open finishes. `null` = nothing running (or already finished).
  app.get("/api/open-progress", (c) => {
    const folder = c.req.query("folder") ?? "", project = c.req.query("project") ?? "", repo = c.req.query("repo") ?? "";
    if (!validSeg(folder) || !validSeg(project) || !validSeg(repo)) return c.json({ error: "invalid folder/project/repo" }, 400);
    return c.json({ progress: d.mgr.openProgressFor({ folder, project, repo }) });
  });

  // Link the bridge of an opened chat session now instead of at the next 5 s link sync in index.ts. The session
  // did open, so a failure here is logged, not answered: that sync retries. devd's prompt for the agent (a pull
  // conflict) reaches a chat session as its first message, as the prompt file does for tmux.
  // `prompt`: the request's first prompt for a chat session; devd's own (a pull conflict) goes first, in the same turn.
  // Its outcome is not lost: a refusal or timeout lands in the thread, the event log and a notification.
  const linkOpenedChat = (r: { session: SessionRow; claudePrompt?: string }, prompt?: string, effort: string | null = null) => {
    const s = r.session;
    const onDone = prompt === undefined ? undefined : (err: Error | null) => { if (err) reportFirstPromptFailed(d, s, err); };
    try {
      if (storedRuntime(s) === "chat" && s.status === "running") d.links?.ensure(s.id);
      // The user's prompt is queued even when the session is not running yet: the persisted first turn goes out once
      // its bridge connects. devd's own conflict message keeps its old rule (a running session only).
      if (storedRuntime(s) === "chat" && (s.status === "running" || prompt !== undefined)) {
        const first = r.claudePrompt !== undefined && prompt !== undefined ? `${r.claudePrompt}\n\n${prompt}` : r.claudePrompt ?? prompt;
        // Tagged only when it carries the user's prompt, so a devd restart still reports its outcome (index.ts).
        if (first !== undefined) d.links?.startTurnWhenConnected(s.id, first, onDone, prompt !== undefined ? USER_FIRST_PROMPT_TAG : null, effort);
      }
    }
    catch (e) { console.error(`bridge link of opened session ${s.id} failed:`, e); onDone?.(e as Error); }
    d.inbox?.changedSafe(s.id);
  };
  // POST /api/sessions with host "mac": always a new session on the owner's Mac (SessionManager.openMac). Only the
  // owner's devices may start one: it runs an agent on the owner's machine with the owner's accounts.
  const openOnMac = async (c: Context, body: SessionsBody, prompt: string | undefined, requestId: string | undefined) => {
    if (!macTrusted(c)) return c.json({ error: "a Mac session can only be started from the dashboard or a trusted device, not from a container" }, 403);
    if (body.solo) return c.json({ error: "solo sessions do not run on the Mac" }, 400);
    if (body.sessionId !== undefined) return c.json({ error: "a Mac session is not reopened by sessionId: every Mac start is a new session" }, 400);
    if (body.fresh !== undefined && body.fresh !== true) return c.json({ error: "a Mac start is always a new session, so fresh cannot be false" }, 400);
    if (body.effort !== undefined && body.effort !== null) return c.json({ error: "effort is set only for a chat session, and Mac sessions run in tmux" }, 400);
    if (body.runtime !== undefined && body.runtime !== "tmux") return c.json({ error: "Mac sessions run in tmux" }, 400);
    const repoGiven = body.folder !== undefined || body.project !== undefined || body.repo !== undefined || body.cloneUrl !== undefined;
    if ((body.localPath !== undefined) === repoGiven) return c.json({ error: "a Mac session takes exactly one source: localPath, or folder/project/repo" }, 400);
    let source: MacOpenRequest["source"];
    let key: { folder: string; project: string; repo: string };
    if (body.localPath !== undefined) {
      const p = body.localPath;
      if (typeof p !== "string" || !isAbsolute(p) || posix.normalize(p) !== p || basename(p) === "") return c.json({ error: "localPath must be an absolute path to a folder on the Mac" }, 400);
      // The folder name becomes the session id, which the Mac listener (and tmux) take only in this form.
      if (!/^[A-Za-z0-9_-]+$/.test(basename(p))) return c.json({ error: `the folder name "${basename(p)}" cannot be part of a session id: letters, digits, _ and - only` }, 400);
      source = { kind: "local", path: p };
      key = { folder: "mac", project: "mac", repo: basename(p) };
    } else {
      const { folder, project, repo, cloneUrl } = body;
      if (!folder || !project || !repo) return c.json({ error: "folder, project and repo are required" }, 400);
      if (!validSeg(folder) || !validSeg(project) || !validSeg(repo)) return c.json({ error: "invalid folder/project/repo" }, 400);
      if (cloneUrl !== undefined && (typeof cloneUrl !== "string" || !validCloneUrl(cloneUrl))) return c.json({ error: "invalid cloneUrl" }, 400);
      // A repo already cloned on the VPS needs no URL from the client (preflight ruling 10): its origin is the URL.
      let url: string | null;
      try { url = cloneUrl ?? await vpsOriginUrl(d.root, folder, project, repo); }
      catch (e) { return macFailure(c, e); }
      if (!url) return c.json({ error: `no clone URL for ${project}/${repo}` }, 400);
      // Containers can write the VPS clone's git config, and this URL becomes a `git clone` on the owner's Mac.
      if (!validCloneUrl(url)) return c.json({ error: `the VPS clone of ${project}/${repo} has an origin that is not a clone URL (http(s)://, ssh:// or git@): ${url}` }, 400);
      source = { kind: "devbox", folder, project, repo, cloneUrl: url };
      key = { folder, project, repo };
    }
    if (body.agent !== undefined && body.agent !== "claude" && body.agent !== "codex") return c.json({ error: "Mac sessions run Claude or Codex" }, 400);
    const agent = body.agent ?? resolveAgent(undefined, getRepoAgent(d.db, key.folder, key.project, key.repo));
    if (agent !== "claude" && agent !== "codex") return c.json({ error: `Mac sessions run Claude or Codex, and ${key.project}/${key.repo} remembers ${agent}: pick one` }, 400);
    if (prompt !== undefined && !/\s/.test(prompt)) return c.json({ error: "a terminal session's first prompt must be more than one word (the agent CLI would run a single word as its subcommand)" }, 400);
    try {
      const r = await d.mgr.openMac({ source, agent, ...(prompt !== undefined ? { prompt } : {}), ...(requestId !== undefined ? { requestId } : {}) });
      d.inbox?.changedSafe(r.session.id);
      return c.json(r, 201);
    } catch (e) { return macFailure(c, e); }
  };
  app.post("/api/sessions", async (c) => {
    noIdleTimeout(c);
    const body = (await c.req.json().catch(() => null)) as SessionsBody | null;
    if (!body) return c.json({ error: "invalid JSON body" }, 400);
    // The caller's id for this open, echoed in its /api/open-progress entries (the Mac sheet shows only its own).
    // `null` is absent, as for prompt.
    if (body.requestId !== undefined && body.requestId !== null && (typeof body.requestId !== "string" || !/^[A-Za-z0-9-]{1,64}$/.test(body.requestId)))
      return c.json({ error: "requestId must be 1-64 letters, digits or dashes" }, 400);
    const requestId = typeof body.requestId === "string" ? body.requestId : undefined;
    // The optional first prompt (the dashboard's New session page). Text only, refused explicitly rather than cut or
    // dropped; a chat session gets it as its first turn (linkOpenedChat), a tmux one through the prompt file.
    // `null` is absent, as before the field existed. Control characters are refused, not stripped: what reaches the
    // agent is exactly what was typed.
    let prompt: string | undefined;
    if (body.prompt !== undefined && body.prompt !== null) {
      if (typeof body.prompt !== "string") return c.json({ error: "prompt must be a string" }, 400);
      // eslint-disable-next-line no-control-regex -- the point of the check
      if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/.test(body.prompt)) return c.json({ error: "prompt must not contain control characters (other than tab and newlines)" }, 400);
      const trimmed = body.prompt.trim();
      if (Buffer.byteLength(trimmed, "utf8") > MAX_FIRST_PROMPT_BYTES) return c.json({ error: `prompt is larger than ${MAX_FIRST_PROMPT_BYTES} bytes` }, 413);
      if (trimmed !== "") prompt = trimmed;
    }
    if (body.host === "mac") return openOnMac(c, body, prompt, requestId);
    if (prompt !== undefined) {
      // An agent in a container must not open sessions with instructions of its own: only the owner's devices may.
      if (!isApprovalAllowed(d.remoteAddr?.(c), d.sshApprovalAllowExtra ?? [])) return c.json({ error: "a first prompt can only come from the dashboard or a trusted device, not from a container" }, 403);
      if (body.solo) return c.json({ error: "claudeSolo sessions do not take a first prompt" }, 400);
      if (body.runtime !== "tmux" && body.runtime !== "chat") return c.json({ error: "a prompt needs an explicit runtime (tmux|chat)" }, 400);
      // agent-launch passes the file as the agent CLI's last argument after `--` (so a leading '-' is text), but Claude
      // Code still runs a single word after `--` as its subcommand (`logout`, `update`, `mcp`, …). A multi-word prompt
      // is one argv word and never matches a subcommand name.
      if (body.runtime === "tmux" && !/\s/.test(prompt)) return c.json({ error: "a terminal session's first prompt must be more than one word (the agent CLI would run a single word as its subcommand)" }, 400);
    }
    if (body.agent !== undefined && !isAgentName(body.agent))
      return c.json({ error: `invalid agent (${AGENT_IDS.join("|")})` }, 400);
    const agent = body.agent as AgentName | undefined;
    // The optional effort (/new): Claude's levels only, set right before the first message (startTurnWhenConnected),
    // which the model's own list checks on that message. `null` is absent.
    let effort: string | null = null;
    if (body.effort !== undefined && body.effort !== null) {
      if (typeof body.effort !== "string" || !CLAUDE_EFFORT_LEVELS.includes(body.effort)) return c.json({ error: `effort must be null or one of ${CLAUDE_EFFORT_LEVELS.join(", ")}` }, 400);
      // Joining or continuing a session would change an existing thread's effort from here.
      if (body.fresh !== true) return c.json({ error: "effort is set on a new session only: an existing session's effort is set in its thread" }, 400);
      if (prompt === undefined) return c.json({ error: "effort is set with the first message: send one with it" }, 400);
      if (body.runtime !== "chat") return c.json({ error: "effort is set only for a chat session" }, 400);
      const remembered = body.folder && body.project && body.repo ? getRepoAgent(d.db, body.folder, body.project, body.repo) : null;
      if (resolveAgent(agent, remembered) !== "claude") return c.json({ error: "effort on a new session is offered for Claude only: set it in the thread" }, 400);
      effort = body.effort;
    }
    // agy takes the prompt as the value of `-i`, and its flag parser reads a value starting with '-' as flags
    // (`agy -i --version` → "flags provided but not defined"); the other CLIs get it after `--`.
    if (prompt !== undefined && body.runtime === "tmux" && prompt.startsWith("-") && body.folder && body.project && body.repo
      && resolveAgent(agent, getRepoAgent(d.db, body.folder, body.project, body.repo)) === "antigravity")
      return c.json({ error: "an Antigravity terminal session's first prompt cannot start with '-' (agy would read it as a flag)" }, 400);
    if (body.host !== undefined && body.host !== "vps") return c.json({ error: "invalid host (vps|mac)" }, 400);
    if (body.runtime !== undefined && body.runtime !== "tmux" && body.runtime !== "chat") return c.json({ error: "invalid runtime (tmux|chat)" }, 400);
    const runtime = body.runtime as SessionRuntime | undefined;
    if (runtime === "chat") {
      if (body.solo) return c.json({ error: "chat runtime does not support solo sessions" }, 400);
      // The repo's remembered agent counts too (open resolves it when `agent` is missing).
      const remembered = body.folder && body.project && body.repo ? getRepoAgent(d.db, body.folder, body.project, body.repo) : null;
      const effective = resolveAgent(agent, remembered);
      const blocked = chatRuntimeBlock(effective);
      if (blocked) return c.json({ error: blocked }, 400);
    }
    try {
      if (body.solo) {
        if (!body.folder || !body.project) return c.json({ error: "folder and project are required" }, 400);
        if (!validSeg(body.folder) || !validSeg(body.project)) return c.json({ error: "invalid folder/project/repo" }, 400);
        const r = await d.mgr.openSolo(body.folder, body.project, agent);
        return c.json(r, 201);
      }
      if (!body.folder || !body.project || !body.repo) return c.json({ error: "folder, project and repo are required" }, 400);
      if (!validSeg(body.folder) || !validSeg(body.project) || !validSeg(body.repo)) return c.json({ error: "invalid folder/project/repo" }, 400);
      if (body.cloneUrl && !validCloneUrl(body.cloneUrl)) return c.json({ error: "invalid cloneUrl" }, 400);
      // `sessionId`: reopen a specific existing session of the repo.
      if (body.sessionId !== undefined) {
        if (typeof body.sessionId !== "string" || body.fresh) return c.json({ error: "sessionId must be a string and cannot be combined with fresh" }, 400);
        const s = getSession(d.db, body.sessionId);
        if (!s || s.folder !== body.folder || s.project !== body.project || s.repo !== body.repo) return c.json({ error: `unknown session ${body.sessionId} for this repo` }, 404);
        // The prompt goes the way the request's runtime says; a session of the other runtime would never get it.
        if (prompt !== undefined && storedRuntime(s) !== runtime) return c.json({ error: `${s.id} is a ${storedRuntime(s)} session; the prompt was sent for ${runtime}` }, 400);
        // The stored runtime wins over the body: a chat session never gets an agent chat cannot run.
        if (s.runtime === "chat") {
          const blocked = chatRuntimeBlock(resolveAgent(agent, getRepoAgent(d.db, body.folder, body.project, body.repo)));
          if (blocked) return c.json({ error: blocked }, 400);
        }
      }
      // A chat prompt travels only over the bridge link: without one it would be dropped, so it is refused first.
      if (runtime === "chat" && prompt !== undefined && !d.links) return c.json({ error: "chat sessions cannot take a first prompt here (no bridge link)" }, 503);
      if (runtime !== undefined || body.sessionId !== undefined) {
        const firstPrompt = runtime === "tmux" ? prompt : undefined;
        const r = await d.mgr.open({ folder: body.folder, project: body.project, repo: body.repo, cloneUrl: body.cloneUrl, agent, runtime, fresh: body.fresh, sessionId: body.sessionId, requestId, ...(firstPrompt !== undefined ? { firstPrompt } : {}) });
        // A joined chat session that is busy, or already has a first message waiting, keeps it: never overwritten.
        if (runtime === "chat" && prompt !== undefined && !r.created) {
          const busyRun = d.threads?.(r.session.id).snapshot({ limit: 0 }).runs.some((run) => run.status === "running" || run.status === "queued") ?? false;
          if (busyRun || d.links?.hasFirstTurn(r.session.id)) {
            linkOpenedChat(r);
            return c.json({ error: `${r.session.id} ${busyRun ? "has a run in progress" : "already has a first message waiting"}, so your message was not sent: open it and send it there, or create another session` }, 409);
          }
        }
        linkOpenedChat(r, runtime === "chat" ? prompt : undefined, effort);
        return c.json(r, r.created ? 201 : 200);
      }
      // No runtime named: an existing session of either runtime is joined (one the agent can run in, the
      // picked runtime first), and a new one gets the configured default — read per request, so the owner's
      // flip applies without a restart (S6-R2, S6-R5). A switch away from the default is announced (S6-R3).
      const effective = resolveAgent(agent, getRepoAgent(d.db, body.folder, body.project, body.repo));
      const picked = runtimeForOmitted(resolveDefaultRuntime(d.configRepo.read().settings), effective, "session");
      const other: SessionRuntime = picked.runtime === "chat" ? "tmux" : "chat";
      const otherBlocked = other === "chat" ? chatRuntimeBlock(effective) : tmuxRuntimeBlock(effective);
      const joinRuntimes = otherBlocked ? [picked.runtime] : [picked.runtime, other];
      const r = await d.mgr.open({ folder: body.folder, project: body.project, repo: body.repo, cloneUrl: body.cloneUrl, agent, runtime: picked.runtime, joinRuntimes, fresh: body.fresh, requestId });
      linkOpenedChat(r);
      return c.json(r.created && picked.notice ? { ...r, runtimeNotice: picked.notice } : r, r.created ? 201 : 200);
    } catch (e) {
      if (e instanceof FirstPromptRefused) return c.json({ error: e.message }, 409);
      return busy(c, e) ?? c.json({ error: (e as Error).message }, 400);
    }
  });

  // The project folders on the Mac (the Mac new-session sheet) and a new local project there. The owner's devices only:
  // the list shows the owner's disk and a create writes to it.
  app.get("/api/mac/projects", async (c) => {
    if (!macTrusted(c)) return c.json({ error: "Mac projects can only be listed from the dashboard or a trusted device" }, 403);
    try {
      const mac = macHostOf(d);
      mac.requireOnline();
      return c.json(await mac.projects());
    } catch (e) { return macFailure(c, e); }
  });
  app.post("/api/mac/projects", async (c) => {
    if (!macTrusted(c)) return c.json({ error: "Mac projects can only be created from the dashboard or a trusted device" }, 403);
    const body = (await c.req.json().catch(() => null)) as { name?: unknown } | null;
    if (typeof body?.name !== "string") return c.json({ error: "name must be a string" }, 400);
    try {
      const mac = macHostOf(d);
      mac.requireOnline();
      return c.json(await mac.createProject(body.name), 201);
    } catch (e) { return macFailure(c, e); }
  });

  /** Continues an ended session's work in a new session of the same repo and runtime (endedSessions.ts
   *  continuePlan), on the ended session's agent or the one the body names (`{ agent }`, shared/ended.ts
   *  ContinueRequest). The response says how: `resume` (the agent starts on the ended conversation) or `handoff` (the
   *  new session's first message points at the whole transcript), and `reason` why a resume became a handoff. An ended
   *  Mac session continues on the Mac (SessionManager.openMac, macContinue.ts), and the response also says where. */
  /** Ended sessions a continue is starting a session for. */
  const continuing = new Set<string>();
  app.post("/api/ended/:id/continue", async (c) => {
    noIdleTimeout(c);
    const row = getEnded(d.db, c.req.param("id"));
    if (!row) return c.json({ error: "unknown ended session" }, 404);
    // The new session starts with instructions, so the same rule as a first prompt (POST /api/sessions).
    if (!isApprovalAllowed(d.remoteAddr?.(c), d.sshApprovalAllowExtra ?? [])) return c.json({ error: "an ended session can only be continued from the dashboard or a trusted device, not from a container" }, 403);
    // Clients from before `agent` send no body; anything else must be a JSON object, so a mangled request for another
    // agent is refused instead of continuing on the ended session's own.
    const raw = await c.req.text();
    let body: unknown = {};
    if (raw.trim() !== "") {
      try { body = JSON.parse(raw); } catch { body = undefined; }
      if (typeof body !== "object" || body === null || Array.isArray(body)) return c.json({ error: "the body must be a JSON object ({ agent }) or empty" }, 400);
    }
    const requested = (body as { agent?: unknown }).agent;
    if (requested !== undefined && !isAgentName(requested)) return c.json({ error: `unknown agent ${String(requested)} (${AGENT_IDS.join("|")})` }, 400);
    const agent = requested ?? row.agent;
    if (!isAgentName(agent)) return c.json({ error: `the ended session's agent ${row.agent} is no longer known` }, 409);
    // An ended Mac session continues on the Mac, on its branch (macContinue.ts), never on the VPS.
    if (row.host === "mac") {
      if (agent !== "claude" && agent !== "codex") return c.json({ error: "Mac sessions run Claude or Codex" }, 409);
      if (continuing.has(row.id)) return c.json({ error: "this ended session is already being continued" }, 409);
      continuing.add(row.id);
      try {
        const r = await d.mgr.openMac({ source: { kind: "ended", row }, agent });
        d.inbox?.changedSafe(r.session.id);
        const how = r.continued!; // an ended source always answers it, or throws
        const out: ContinueResult = { mode: how.mode, sessionId: r.session.id, runtime: "tmux", reason: how.reason, agent, source: how.source, branch: r.session.branch! };
        return c.json(out, 201);
      } catch (e) {
        if (e instanceof ContinueRefused) return c.json({ error: e.message }, 409);
        return macFailure(c, e);
      } finally {
        continuing.delete(row.id);
      }
    }
    if (row.runtime === "chat") {
      const blocked = chatRuntimeBlock(agent);
      if (blocked) return c.json({ error: blocked }, 409);
      if (!d.links) return c.json({ error: "chat sessions cannot take a first message here (no bridge link)" }, 503);
    } else {
      const blocked = tmuxRuntimeBlock(agent);
      if (blocked) return c.json({ error: blocked }, 409);
    }
    // A proxy profile without its key or model starts an agent that fails on its first request: refused before the
    // session exists, with the reason the chat switch gives for it (chatSwitch.ts proxyTarget).
    if (agent !== row.agent && isProxyProfile(agent)) {
      try { proxyProfileEnv(agent, await d.mgr.proxyEnvFor(agent)); }
      catch (e) { return c.json({ error: `${AGENTS[agent].label} is not configured: ${(e as Error).message}` }, 409); }
    }
    // A second press while the first still starts its session would start another one.
    if (continuing.has(row.id)) return c.json({ error: "this ended session is already being continued" }, 409);
    continuing.add(row.id);
    try {
      // The image check only where a resume is in question: it asks docker.
      const resumable = agent === row.agent && continueMode(row) === "resume";
      let plan = await continuePlan(row, resumable ? await d.mgr.resumeImageBlock(row.runtime === "tmux" && row.agent === "codex" ? "tmux-codex" : "any") : null, agent);
      if (plan.mode === "resume" && plan.seed.harness === "codex") {
        if (plan.seed.account !== undefined) {
          // A tmux Codex conversation lives in its account's home: copied into the account the new session gets first.
          const copied = d.codexAccounts ? await d.codexAccounts.resumeCopy(plan.seed.account, plan.seed.thread) : { reason: "Codex accounts are not configured in devd" };
          plan = "reason" in copied ? { mode: "handoff", reason: copied.reason } : { mode: "resume", seed: { ...plan.seed, account: copied.account } };
        } else {
          // Before a resume is promised: a chat Codex conversation gone from the shared home hands off with the reason.
          const gone = d.codexAccounts ? await d.codexAccounts.sharedRolloutBlock(plan.seed.thread) : "Codex accounts are not configured in devd";
          if (gone !== null) plan = { mode: "handoff", reason: gone };
        }
      }
      let prompt: string | undefined, transcript: string | undefined;
      if (plan.mode === "handoff") {
        try { transcript = handoffTranscript(row); }
        catch (e) {
          if (e instanceof TranscriptGone) return c.json({ error: `there is nothing to hand off: ${e.message}${plan.reason ? `, and ${plan.reason}` : ""}` }, 409);
          return c.json({ error: `the transcript of ${row.id} could not be read: ${(e as Error).message}` }, 500);
        }
        prompt = handoffPrompt(row, plan.reason, agent);
      }
      const r = await d.mgr.open({
        folder: row.folder, project: row.project, repo: row.repo, agent, runtime: row.runtime, fresh: true,
        ...(plan.mode === "resume" ? { resume: plan.seed } : { handoff: transcript! }),
        ...(row.runtime === "tmux" && prompt !== undefined ? { firstPrompt: prompt } : {}),
      });
      linkOpenedChat(r, row.runtime === "chat" ? prompt : undefined);
      const out: ContinueResult = { mode: plan.mode, sessionId: r.session.id, runtime: row.runtime, reason: plan.mode === "handoff" ? plan.reason : null, agent };
      return c.json(out, 201);
    } catch (e) {
      if (e instanceof FirstPromptRefused) return c.json({ error: e.message }, 409);
      return busy(c, e) ?? c.json({ error: (e as Error).message }, 400);
    } finally {
      continuing.delete(row.id);
    }
  });

  app.post("/api/sessions/:id/resume-remote", async (c) => {
    noIdleTimeout(c);
    try { return c.json(await d.mgr.resumeRemote(c.req.param("id"))); }
    catch (e) {
      if (e instanceof RemoteRestoreError) return c.json({ error: e.message }, e.status);
      return busy(c, e) ?? c.json({ error: "Exact Remote session restore failed" }, 502);
    }
  });

  app.post("/api/sessions/:id/externally-started", async (c) => {
    try { return c.json({ session: await d.mgr.markExternallyStarted(c.req.param("id")) }); }
    catch (e) {
      if (e instanceof ExternalStartError) return c.json({ error: e.message }, e.kind === "unknown" ? 404 : 409);
      return busy(c, e) ?? c.json({ error: (e as Error).message }, 502);
    }
  });

  app.post("/api/sessions/:id/stop", async (c) => {
    try { await d.mgr.stop(c.req.param("id")); return c.body(null, 204); }
    catch (e) { return busy(c, e) ?? c.json({ error: (e as Error).message }, 404); }
  });

  // End may wait tens of minutes for the offsite backup (storageGuard.ts). The client must not
  // hang: after endSyncWaitMs() it gets 202 and End finishes in the background — it keeps holding the "end"
  // lock (second click = "end already running"), the result arrives as a notification.
  // `force` ends a Mac session whose worktree has uncommitted changes; without it they are a 409 "uncommitted" with
  // the files, for the clients to ask about.
  app.post("/api/sessions/:id/end", async (c) => {
    const id = c.req.param("id");
    const body = (await c.req.json().catch(() => ({}))) as { soloAction?: "keep" | "delete"; force?: unknown };
    if (body.force !== undefined && typeof body.force !== "boolean") return c.json({ error: "force must be a boolean" }, 400);
    // A forced end deletes uncommitted work on the owner's Mac.
    if (body.force === true && isMacSession(getSession(d.db, id)) && !macTrusted(c))
      return c.json({ error: "a Mac session's forced end comes only from the dashboard or a trusted device, not from a container" }, 403);
    const p = d.mgr.end(id, body.soloAction ?? "keep", { force: body.force ?? false });
    const first = await Promise.race([
      p.then(() => null, (e: unknown) => e as Error),
      Bun.sleep(endSyncWaitMs()).then(() => "pending" as const),
    ]);
    if (first === "pending") {
      p.then(() => d.notify("Session ended", `${id}: backup and cleanup finished.`),
        (e: Error) => { console.error(`background end ${id} failed:`, e); d.notify("Ending session failed", `${id}: ${e.message}`); });
      return c.json({ pending: true }, 202);
    }
    if (first instanceof ListenerError && first.status === 409 && first.code === "uncommitted" && first.files) {
      return c.json({ error: `${id} has uncommitted changes`, code: "uncommitted", files: first.files, message: first.files.join("\n") }, 409);
    }
    if (first instanceof ListenerError || first instanceof MacOfflineError || first instanceof MacUnavailableError) return macFailure(c, first);
    if (first) return busy(c, first) ?? c.json({ error: first.message }, 404);
    return c.body(null, 204);
  });

  // Marking a session as "important": its notifications (done/blocked/stuck) go out
  // as a loud persistent Pushover emergency (see index.ts notify + stuck check).
  app.post("/api/sessions/:id/important", async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as { important?: boolean };
    const s = getSession(d.db, c.req.param("id"));
    if (!s) return c.json({ error: "unknown session" }, 404);
    setImportant(d.db, s.id, body.important ? 1 : 0);
    return c.body(null, 204);
  });

  // Muting a session's notifications (index.ts notify, notify.ts mutedReason). Owner only: a session's container
  // could otherwise mute or unmute itself.
  app.post("/api/sessions/:id/notifications", async (c) => {
    const denied = approvalGate(c); if (denied) return denied;
    const body = (await c.req.json().catch(() => ({}))) as { muted?: unknown };
    if (typeof body.muted !== "boolean") return c.json({ error: "muted must be a boolean" }, 400);
    const s = getSession(d.db, c.req.param("id"));
    if (!s) return c.json({ error: "unknown session" }, 404);
    setNotifyMuted(d.db, s.id, body.muted ? 1 : 0);
    logEvent(d.db, s.id, body.muted ? "notifications_muted" : "notifications_unmuted", {});
    return c.body(null, 204);
  });

  // Renaming a session: optional nickname for display (otherwise project/repo).
  // Empty/whitespace → null (clears the nickname). The server sanitizes the input (sanitizeSessionName).
  app.post("/api/sessions/:id/name", async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as { name?: string };
    const s = getSession(d.db, c.req.param("id"));
    if (!s) return c.json({ error: "unknown session" }, 404);
    const name = sanitizeSessionName(body.name);
    setSessionName(d.db, s.id, name);
    logEvent(d.db, s.id, "rename", { name });
    // The inbox title is the nickname: its subscribers (the Mac sidebar) see the rename without a reload.
    d.inbox?.changedSafe(s.id);
    return c.body(null, 204);
  });

  // Critic toggle: an enabled session must not end a turn without review (criticGate).
  app.post("/api/sessions/:id/critic", async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as { critic?: boolean };
    const s = getSession(d.db, c.req.param("id"));
    if (!s) return c.json({ error: "unknown session" }, 404);
    // Turning the critic off stays allowed: only the review that needs the container is refused.
    const mac = body.critic ? macOnly(c, s, "Critic") : null; if (mac) return mac;
    setCritic(d.db, s.id, body.critic ? 1 : 0);
    logEvent(d.db, s.id, "critic_toggle", { critic: !!body.critic });
    return c.body(null, 204);
  });

  // Changed-files card in the chat thread: the worktree's changes against the upstream / default branch.
  // Same guards for the listing and the per-file diff; `read` gets the worktree and the git dirs it must resolve to.
  const sessionChanges = async <T,>(c: Context, what: string, read: (ws: string, expected: { gitDir: string; commonDir: string }, id: string) => Promise<T>) => {
    const s = getSession(d.db, c.req.param("id") ?? "");
    if (!s) return c.json({ error: "unknown session", code: "unknown_session" } satisfies ChangesErrorBody, 404);
    const mac = macOnly(c, s, what); if (mac) return mac;
    // safeGit would refuse anyway; this way the dashboard gets the same message as other routes.
    if (restricted(s.id)) return c.json({ error: SHARED_DENIED, code: "restricted" } satisfies ChangesErrorBody, 403);
    // The repo git must resolve to: the session's registration in the bare clone devd created
    // (git and reregisterWorktree name it after the worktree dir), else <ws>/.git.
    const ws = sessionWorkdir(d.root, s);
    const git = sessionGit(d.root, s);
    const bare = git ? git.own ?? git.main : null;
    const expected = bare ? { gitDir: join(bare, "worktrees", basename(ws)), commonDir: bare } : { gitDir: join(ws, ".git"), commonDir: join(ws, ".git") };
    try { return c.json(await read(ws, expected, s.id)); }
    catch (e) { if (e instanceof ChangesError) return c.json({ error: e.message, code: e.code } satisfies ChangesErrorBody, e.status); throw e; }
  };
  app.get("/api/sessions/:id/changes", (c) => sessionChanges(c, "Changed files", (ws, expected) => collectChanges(ws, expected)));
  app.get("/api/sessions/:id/changes/diff", (c) => {
    const path = c.req.query("path");
    if (!path) return c.json({ error: "path required", code: "invalid_path" } satisfies ChangesErrorBody, 400);
    return sessionChanges(c, "Changed files", (ws, expected) => collectFileDiff(ws, expected, path));
  });

  // The composer's @ file picker: one listing per session and worktree serves the keystrokes of the next 10 s, so a
  // file created meanwhile appears up to 10 s late.
  const fileListings = new Map<string, { at: number; listing: Promise<{ paths: string[]; capped: boolean }> }>();
  app.get("/api/sessions/:id/files", (c) => {
    const rawLimit = c.req.query("limit");
    const limit = rawLimit === undefined ? MAX_FILE_RESULTS : /^\d+$/.test(rawLimit) ? Number(rawLimit) : 0;
    if (limit < 1) return c.json({ error: "limit must be a positive integer", code: "invalid_limit" } satisfies ChangesErrorBody, 400);
    const q = c.req.query("q") ?? "";
    return sessionChanges(c, "File search", async (ws, expected, id) => {
      const key = `${id}\0${ws}`;
      const now = Date.now();
      for (const [k, v] of fileListings) if (now - v.at >= FILE_LISTING_TTL_MS) fileListings.delete(k);
      let entry = fileListings.get(key);
      if (entry === undefined) {
        entry = { at: now, listing: listRepoFiles(ws, expected) };
        fileListings.set(key, entry);
        // A refusal is not kept: the next keystroke asks git again.
        const mine = entry;
        mine.listing.catch(() => { if (fileListings.get(key) === mine) fileListings.delete(key); });
      }
      const { paths, capped } = await entry.listing;
      return { ...matchFiles(paths, q, Math.min(limit, MAX_FILE_RESULTS)), ...(capped ? { listingCapped: true as const } : {}) };
    });
  });

  app.get("/api/sessions/:id/reviews", (c) => {
    const limit = Number(c.req.query("limit")) || undefined;
    return c.json(listCriticReviews(d.db, c.req.param("id"), limit));
  });

  // Sharing a session terminal via a short-lived link. Admin only (approvalGate) — the share
  // listener (Task 4/5) never calls its own path, it targets shares.ts directly.
  // The token is returned ONLY here, once, in the URL; afterwards only its hash is kept in the DB and log.
  app.post("/api/sessions/:id/shares", async (c) => {
    const denied = approvalGate(c); if (denied) return denied;
    const body = (await c.req.json().catch(() => ({}))) as { minutes?: number };
    const minutes = body.minutes;
    if (typeof minutes !== "number" || !Number.isInteger(minutes) || minutes < 1 || minutes > SHARE_MAX_MINUTES) {
      return c.json({ error: `minutes must be an integer 1…${SHARE_MAX_MINUTES}` }, 400);
    }
    const s = getSession(d.db, c.req.param("id"));
    if (!s) return c.json({ error: "unknown session" }, 404);
    const mac = macOnly(c, s, "Sharing"); if (mac) return mac;
    if (s.status !== "running") return c.json({ error: "session is not running" }, 409);
    // Sharing restricts host git over the session's bare clone until a rebuild. For a session created
    // before DEVBOX-182 that is the repo's shared bare clone — it would block every new session of the repo.
    // A rebuild moves the session onto its own bare clone (sessions.ts adoptOlder); `rebuild` lets the
    // dashboard offer it.
    if (s.worktree && !s.bare) {
      return c.json({ error: "this session still works in the repo's shared git clone — sharing it would block every new session of the repo. Rebuild the session first: that moves it onto its own git clone, keeping its branch and uncommitted work.", rebuild: true }, 409);
    }
    if (!d.dind) return c.json({ error: "sharing requires DEVD_DIND=1 — without it the session has the host docker.sock" }, 409);
    if (d.shareAvailable && !d.shareAvailable()) return c.json({ error: "sharing is disabled — the share listener (port 4302) is not running, see the devd log" }, 503);
    // Restriction BEFORE the link (final review C2/C4): the guest must not get a terminal until
    // (1) the privileged dind sidecar is not running — from it they could reach host root, and
    // (2) the container is recorded as tainted — the restriction then survives link revocation
    // and devd restart and ends only with a container rebuild (new docker id).
    // All under the session lock (rereview N4): open/recover/recreate (ensureDind) run under
    // the same key, so between determining the docker id, the taint, stopping dind and creating
    // the link nobody can rebuild the container or start the sidecar again.
    try {
      return await d.mgr.withLock([s.id], "share", async () => {
        let containerId: string | null;
        try { containerId = await lockdown.containerId(s.container); }
        catch (e) { return c.json({ error: `could not determine the session container — sharing was not created: ${(e as Error).message}` }, 502); }
        if (!containerId) return c.json({ error: "session container does not exist — sharing was not created" }, 409);
        // Taint BEFORE stopping dind (rereview N4): ensureDind does not start the sidecar for a tainted
        // session, so after stopping nothing brings it back. A failure below leaves the taint —
        // fail-closed, the session stays restricted until a rebuild.
        markTainted(d.db, s.id, containerId);
        sharedSessions.invalidate(); // the container is restricted immediately, not after the cache expires
        try { await lockdown.stopDind(s.id); }
        catch (e) { return c.json({ error: `could not stop the session's docker (dind) sidecar — sharing was not created (the session stays restricted until you rebuild it): ${(e as Error).message}` }, 502); }
        identity.markChanged(); // the stopped sidecar's IP no longer belongs to the session
        if (lockdown.syncFirewall) {
          try { await lockdown.syncFirewall(); }
          catch (e) {
            logEvent(d.db, s.id, "terminal_share_firewall_failed", { message: (e as Error).message });
            return c.json({ error: `could not set up the firewall for the restricted container — sharing was not created (the session stays restricted until you rebuild it): ${(e as Error).message}` }, 502);
          }
        }
        const { id, token, expiresAt } = createShare(d.db, s.id, minutes);
        sharedSessions.invalidate();
        logEvent(d.db, s.id, "terminal_share_created", { id, minutes });
        return c.json({ id, url: `https://${shareHostFromEnv()}/s/${token}`, expiresAt }, 201);
      });
    } catch (e) {
      const b = busy(c, e); if (b) return b;
      throw e;
    }
  });

  // Cross-session listing — same reason as GET /api/ssh-approvals: without approvalGate
  // any container would see active shares of other sessions too.
  app.get("/api/shares", (c) => {
    const denied = approvalGate(c); if (denied) return denied;
    return c.json(listActiveShares(d.db));
  });

  // Every share, ended ones too (status live/revoked/expired) — the sharing overview's history.
  app.get("/api/shares/history", (c) => {
    const denied = approvalGate(c); if (denied) return denied;
    return c.json(listShareHistory(d.db));
  });

  // Extending a live share keeps its link: the new end is the old one plus `minutes`, at most SHARE_MAX_MINUTES from now.
  app.post("/api/shares/:id/extend", async (c) => {
    const denied = approvalGate(c); if (denied) return denied;
    const body = (await c.req.json().catch(() => ({}))) as { minutes?: number };
    const minutes = body.minutes;
    if (typeof minutes !== "number" || !Number.isInteger(minutes) || minutes < 1 || minutes > SHARE_MAX_MINUTES) {
      return c.json({ error: `minutes must be an integer 1…${SHARE_MAX_MINUTES}` }, 400);
    }
    const id = c.req.param("id");
    const extended = extendShare(d.db, id, minutes);
    if (!extended) return c.json({ error: "unknown, revoked or expired share" }, 404);
    sharedSessions.invalidate();
    logEvent(d.db, extended.sessionId, "terminal_share_extended", { id, minutes, expiresAt: extended.expiresAt });
    return c.json({ id, expiresAt: extended.expiresAt });
  });

  app.delete("/api/shares/:id", (c) => {
    const denied = approvalGate(c); if (denied) return denied;
    const id = c.req.param("id");
    const sessionId = revokeShare(d.db, id);
    if (!sessionId) return c.json({ error: "unknown or already revoked share" }, 404);
    logEvent(d.db, sessionId, "terminal_share_revoked", { id });
    return c.body(null, 204);
  });

  // Renaming ONE tmux session (Claude) inside the container: @devd_label. Empty → clear.
  app.post("/api/sessions/:id/tmux/:name/label", async (c) => {
    const name = c.req.param("name");
    if (!isValidTmuxName(name)) return c.json({ error: "invalid tmux session name" }, 400);
    const s = getSession(d.db, c.req.param("id"));
    const mac = macOnly(c, s, "Extra tmux windows"); if (mac) return mac;
    if (!s || s.status !== "running") return c.json({ error: "unknown or not running session" }, 404);
    if (!d.tmuxExec) return c.json({ error: "tmux exec unavailable" }, 503);
    const body = (await c.req.json().catch(() => ({}))) as { name?: string };
    const label = sanitizeSessionName(body.name);
    await d.tmuxExec(s.container, labelSetCmd(name, label));
    logEvent(d.db, s.id, "tmux_rename", { session: name, label });
    return c.body(null, 204);
  });

  // Ending ONE tmux session (Claude). Last session → ends the whole devd session.
  app.post("/api/sessions/:id/tmux/:name/kill", async (c) => {
    const name = c.req.param("name");
    if (!isValidTmuxName(name)) return c.json({ error: "invalid tmux session name" }, 400);
    const s = getSession(d.db, c.req.param("id"));
    const mac = macOnly(c, s, "Extra tmux windows"); if (mac) return mac;
    if (!s || s.status !== "running") return c.json({ error: "unknown or not running session" }, 404);
    if (!d.tmuxExec) return c.json({ error: "tmux exec unavailable" }, 503);
    await d.tmuxExec(s.container, killSessionCmd(name));
    const remaining = parseProbe((await d.tmuxExec(s.container, probeCmd())).stdout);
    if (remaining.length === 0) {
      // end() goes through the same lock as recreate/stop (SessionManager.locked) —
      // closing the last panel while a recreate is running on the session used to fall
      // into a bare 500 (api.ts has no app.onError). Same busy() as the other
      // five lifecycle routes, i.e. 409 with `inProgress`.
      try { await d.mgr.end(s.id, "keep"); }
      catch (e) { return busy(c, e) ?? c.json({ error: (e as Error).message }, 404); }
      logEvent(d.db, s.id, "tmux_kill", { session: name, ended: true });
      return c.json({ ended: true });
    }
    logEvent(d.db, s.id, "tmux_kill", { session: name, ended: false });
    return c.json({ ended: false });
  });

  // Sign-in of critic providers. codexAuth runs over the shared auth volumes via
  // ephemeral containers. Behind the same boundary (CF Access + tailnet) as the rest of the dashboard.
  const needAuth = () => d.codexAuth ?? null;
  // Review round 1, Minor: previously ALL auth endpoints (including proxy and Grok) reported 503
  // with a hardcoded "codex auth" regardless of which provider was missing — whoever debugs
  // a Grok-specific 503 sees a misleading "codex". `what` names the ACTUAL source
  // (one and the same `d.codexAuth`, just a different label depending on which endpoint family
  // calls it) — without the `what` parameter it would be purely cosmetic (still the same variable).
  const authMissing = (c: Context, what: string) => c.json({ error: `${what} is not configured` }, 503);
  app.get("/api/auth", async (c) => {
    const ca = needAuth(); if (!ca) return authMissing(c, "agent auth");
    try { return c.json(await authStatus(ca)); }
    catch (e) { return c.json({ error: (e as Error).message }, 502); }
  });
  app.post("/api/auth/codex/login/start", async (c) => {
    const ca = needAuth(); if (!ca) return authMissing(c, "codex auth");
    try { return c.json(await codexLoginStart(ca)); }
    catch (e) { return c.json({ error: (e as Error).message }, 502); }
  });
  app.get("/api/auth/codex/login/status", async (c) => {
    const ca = needAuth(); if (!ca) return authMissing(c, "codex auth");
    try { return c.json({ status: await codexLoginStatus(ca) }); }
    catch (e) { return c.json({ error: (e as Error).message }, 502); }
  });
  app.post("/api/auth/codex/logout", async (c) => {
    const ca = needAuth(); if (!ca) return authMissing(c, "codex auth");
    try { await codexLogout(ca); return c.body(null, 204); }
    catch (e) { return c.json({ error: (e as Error).message }, 502); }
  });

  // Proxy accounts (CLIProxyAPI): Codex and xAI/Grok subscriptions behind the shared proxy. `:provider`
  // is validated manually (Hono has no enum param), a bad value → 400 before docker
  // is touched at all.
  app.post("/api/auth/proxy/:provider/login/start", async (c) => {
    const provider = c.req.param("provider");
    if (!isProxyProvider(provider)) return c.json({ error: "unknown provider" }, 400);
    const ca = needAuth(); if (!ca) return authMissing(c, "proxy auth");
    try {
      const r = await proxyLoginStart(ca, provider);
      // The OAuth redirect goes to http://localhost:1455 — in the browser ON THE MAC. The bridge
      // (listener /proxy-bridge → relay below → login container) is built right at
      // login start, so the path is ready before the user finishes signing in.
      // Bridge failure does not block login: the `bridge` field just tells the dashboard to
      // suggest a manual SSH tunnel. The port is sent because the relay runs on THIS devd,
      // wherever it listens; the host takes the listener from the request's source address.
      let bridge: "ok" | "unavailable" = "unavailable";
      try {
        await d.listener.proxyBridge(900, Number(process.env.DEVD_PORT ?? "4300"));
        bridge = "ok";
      } catch { /* mac asleep / old listener without /proxy-bridge — instructions in the UI */ }
      return c.json({ ...r, bridge });
    }
    catch (e) { return c.json({ error: (e as Error).message }, 502); }
  });
  // Last hop of the OAuth callback: the listener on the mac forwards here what the browser sent
  // to localhost:1455, and from here it goes to the login container (CLIPROXY_CALLBACK_PORT is
  // published only on the host loopback). The target is hardwired; a path with a scheme or
  // protocol-relative (`//host`) is rejected, otherwise the relay would be an SSRF.
  // Changes state (completes the OAuth login) via GET — an `<img>` from a preview would otherwise perform login CSRF.
  app.get("/api/auth/proxy/relay", stateChangingGetGuard(allowedOrigins), async (c) => {
    const path = c.req.query("path") ?? "";
    if (!path.startsWith("/") || path.startsWith("//")) return c.json({ error: "path must start with a single slash" }, 400);
    try {
      const r = await fetch(`http://127.0.0.1:${CLIPROXY_CALLBACK_PORT}${path}`, { signal: AbortSignal.timeout(10_000) });
      return new Response(await r.arrayBuffer(), {
        status: r.status,
        headers: { "content-type": r.headers.get("content-type") ?? "text/plain; charset=utf-8" },
      });
    } catch (e) { return c.json({ error: `login container is not responding: ${(e as Error).message}` }, 502); }
  });
  app.get("/api/auth/proxy/:provider/login/status", async (c) => {
    const provider = c.req.param("provider");
    if (!isProxyProvider(provider)) return c.json({ error: "unknown provider" }, 400);
    const ca = needAuth(); if (!ca) return authMissing(c, "proxy auth");
    try { return c.json({ status: await proxyLoginStatus(ca, provider) }); }
    catch (e) { return c.json({ error: (e as Error).message }, 502); }
  });

  // Grok Build: own account (not proxy) via headless device-auth, with XAI_API_KEY as a
  // fallback path.
  app.post("/api/auth/grok/login/start", async (c) => {
    const ca = needAuth(); if (!ca) return authMissing(c, "grok auth");
    try { return c.json(await grokLoginStart(ca)); }
    catch (e) { return c.json({ error: (e as Error).message }, 502); }
  });
  app.get("/api/auth/grok/login/status", async (c) => {
    const ca = needAuth(); if (!ca) return authMissing(c, "grok auth");
    try { return c.json({ status: await grokLoginStatus(ca) }); }
    catch (e) { return c.json({ error: (e as Error).message }, 502); }
  });

  // Antigravity CLI (agy): Google OAuth with code paste. The code is validated HERE, before
  // docker is touched — it goes into the login container's terminal as keystrokes.
  app.post("/api/auth/antigravity/login/start", async (c) => {
    const ca = needAuth(); if (!ca) return authMissing(c, "antigravity auth");
    try { return c.json(await agyLoginStart(ca)); }
    catch (e) { return c.json({ error: (e as Error).message }, 502); }
  });
  app.post("/api/auth/antigravity/login/code", async (c) => {
    const body = (await c.req.json().catch(() => null)) as { code?: unknown } | null;
    if (!isValidAgyCode(body?.code)) return c.json({ error: "invalid authorization code" }, 400);
    const ca = needAuth(); if (!ca) return authMissing(c, "antigravity auth");
    try { await agyLoginCode(ca, body.code); return c.body(null, 204); }
    catch (e) { return c.json({ error: (e as Error).message }, 502); }
  });
  app.get("/api/auth/antigravity/login/status", async (c) => {
    const ca = needAuth(); if (!ca) return authMissing(c, "antigravity auth");
    try { return c.json({ status: await agyLoginStatus(ca) }); }
    catch (e) { return c.json({ error: (e as Error).message }, 502); }
  });
  app.post("/api/auth/antigravity/logout", async (c) => {
    const ca = needAuth(); if (!ca) return authMissing(c, "antigravity auth");
    try { await agyLogout(ca); return c.body(null, 204); }
    catch (e) { return c.json({ error: (e as Error).message }, 502); }
  });

  // Claude Code: `claude auth login` with code paste (browser-only operators, no Mac — see
  // claudeLoginStart). Operator addresses only: a session container could otherwise start a
  // login and finish it with its own code, replacing the credentials every session shares.
  const claudeLoginGate = (c: Context): Response | null => {
    const addr = d.remoteAddr?.(c);
    if (isApprovalAllowed(addr, d.sshApprovalAllowExtra ?? [])) return null;
    console.warn(`claude login: denied (${c.req.method} ${c.req.path}) — address ${addr ?? "unknown"} is not in the allowlist`);
    return c.json({ error: "this network address cannot sign in Claude" }, 403);
  };
  app.post("/api/auth/claude/login/start", async (c) => {
    const denied = claudeLoginGate(c); if (denied) return denied;
    const ca = needAuth(); if (!ca) return authMissing(c, "claude auth");
    try { return c.json(await claudeLoginStart(ca)); }
    catch (e) { return c.json({ error: (e as Error).message }, 502); }
  });
  app.post("/api/auth/claude/login/code", async (c) => {
    const denied = claudeLoginGate(c); if (denied) return denied;
    const body = (await c.req.json().catch(() => null)) as { code?: unknown } | null;
    if (!isValidClaudeCode(body?.code)) return c.json({ error: "invalid authorization code" }, 400);
    const ca = needAuth(); if (!ca) return authMissing(c, "claude auth");
    try { await claudeLoginCode(ca, body.code); return c.body(null, 204); }
    catch (e) { return c.json({ error: (e as Error).message }, 502); }
  });
  app.get("/api/auth/claude/login/status", async (c) => {
    const denied = claudeLoginGate(c); if (denied) return denied;
    const ca = needAuth(); if (!ca) return authMissing(c, "claude auth");
    try { return c.json({ status: await claudeLoginStatus(ca) }); }
    catch (e) { return c.json({ error: (e as Error).message }, 502); }
  });

  // Web terminal: WS bridge to a tmux session (target via ?tmux=, default main). Read-only until the client sends
  // {t:"unlock"}. Behind CF Access + Tailscale (same origin) — no new token.
  const terminalCounts = new Map<string, number>();
  const MAX_TERMINALS_PER_SESSION = 4;
  app.get("/api/sessions/:id/terminal", upgradeWebSocket((c) => {
    const id = c.req.param("id") ?? ""; // param typing does not propagate into the upgradeWebSocket callback
    const s = getSession(d.db, id);
    // Read here, not in onOpen: after the upgrade getConnInfo no longer knows the address (undefined there).
    const trusted = macTrusted(c);
    let bridge: Bridge | null = null;
    let counted = false;
    return {
      onOpen(_evt, ws) {
        const guard = terminalGuard(s);
        if (!guard.ok) { ws.close(guard.code, guard.reason); return; }
        const mac = isMacSession(s);
        if (mac) {
          if (!trusted) { ws.close(1008, "a Mac session's terminal opens only from the dashboard or a trusted device"); return; }
          // A Mac session has one tmux window; the terminal needs only the Mac to be reachable, not the vault.
          const tmux = c.req.query("tmux");
          if (tmux !== undefined && tmux !== "main") { ws.close(1008, "Extra tmux windows is not available for Mac sessions"); return; }
          if (!d.mac || !d.macPty) { ws.close(1011, "Mac sessions are not enabled"); return; }
          try { d.mac.requireOnline(); } catch (e) { ws.close(1011, (e as Error).message); return; }
        } else if (!d.spawnPty) { ws.close(1011, "terminal is not enabled"); return; }
        const n = terminalCounts.get(id) ?? 0;
        if (n >= MAX_TERMINALS_PER_SESSION) { ws.close(1013, "too many terminals"); return; }
        terminalCounts.set(id, n + 1); counted = true;
        const sink = { send: (data: string) => ws.send(data), close: () => ws.close() };
        if (mac) {
          try {
            bridge = createBridge({
              db: d.db, sessionId: s!.id, container: "", target: "main", spawn: d.macPty!(s!.id), cols: 80, rows: 24, sink,
              // Outside copy-mode the listener answers 500 tmux-failed ("not in a mode") — the common, harmless case.
              exitCopyMode: async (name) => {
                try { await d.listener.macCopyModeCancel(s!.id, name); }
                catch (e) { console.warn(`Mac terminal ${s!.id}: copy-mode cancel of ${name} failed: ${(e as Error).message}`); }
              },
            });
          } catch (e) { ws.close(1011, (e as Error).message); }
          return;
        }
        const target = terminalTarget(c.req.query("tmux"), isValidTmuxName);
        bridge = createBridge({
          db: d.db, sessionId: s!.id, container: s!.container, target, spawn: d.spawnPty!,
          cols: 80, rows: 24, sink,
          // The "↓" jump-to-bottom button: exits copy-mode of the grouped session (pty runs as the same user → same tmux socket).
          // `=` = exact name match, so a dead web-X-1 does not catch web-X-10 by prefix.
          exitCopyMode: async (name) => { await execInContainer(s!.container, ["tmux", "send-keys", "-t", `=${name}`, "-X", "cancel"]); },
        });
      },
      onMessage(evt) { if (typeof evt.data === "string") bridge?.onClientMessage(evt.data); },
      onClose() {
        bridge?.dispose();
        if (counted) { const n = (terminalCounts.get(id) ?? 1) - 1; if (n <= 0) terminalCounts.delete(id); else terminalCounts.set(id, n); }
      },
    };
  }));

  // ssh-agent relay of a Mac session: the listener carries agent-protocol bytes between the session's agent socket on the
  // Mac and its ssh-agent here, so the private key never leaves the VPS. Only the listener opens it.
  const relayCounts = new Map<string, number>();
  app.get("/api/sessions/:id/ssh-agent", upgradeWebSocket((c) => {
    const id = c.req.param("id") ?? ""; // param typing does not propagate into the upgradeWebSocket callback
    // Read here, not in onOpen: after the upgrade getConnInfo no longer knows the address (undefined there).
    const trusted = macTrusted(c);
    const token = d.listenerToken?.();
    const authed = bearerMatches(c.req.header("authorization"), token);
    let relay: ReturnType<typeof relayAgent> | null = null;
    let counted = false;
    return {
      onOpen(_evt, ws) {
        if (!trusted) { ws.close(1008, "the ssh-agent relay opens only from the dashboard's trusted devices, not from a container"); return; }
        if (!token) { ws.close(1011, "the listener token is unknown: unlock the vault"); return; }
        if (!authed) { ws.close(1008, "unauthorized"); return; }
        const row = getSession(d.db, id);
        if (!row || !isMacSession(row)) { ws.close(1008, `${id} is not a Mac session`); return; }
        if (row.status !== "running") { ws.close(1008, `${id} is not running`); return; }
        if (!d.sshAgents) { ws.close(1011, "ssh-agent broker is not configured"); return; }
        const n = relayCounts.get(id) ?? 0;
        if (n >= MAX_RELAYS_PER_SESSION) { ws.close(1013, "too many ssh-agent connections"); return; }
        relayCounts.set(id, n + 1); counted = true;
        console.log(`ssh-agent relay ${id}: opened`);
        // Hono's send discards Bun's result, which is how a dropped message shows; the raw socket returns it.
        const raw = ws.raw as ServerWebSocket;
        try {
          relay = relayAgent(id, d.sshAgents.sockPathFor(id), { send: (b) => raw.send(b), bufferedAmount: () => raw.getBufferedAmount(), close: (code, reason) => ws.close(code, reason) });
        } catch (e) {
          // Undo the count here: onClose still runs, but a dead relay must not hold a slot until then.
          relayCounts.set(id, n); if (n === 0) relayCounts.delete(id); counted = false;
          ws.close(1011, (e as Error).message);
        }
      },
      onMessage(evt, ws) {
        if (typeof evt.data === "string") { relay?.closed(); ws.close(1003, "binary frames only"); return; }
        relay?.message(new Uint8Array(evt.data as ArrayBuffer));
      },
      onClose(evt) {
        relay?.closed();
        if (!counted) return;
        const n = (relayCounts.get(id) ?? 1) - 1; if (n <= 0) relayCounts.delete(id); else relayCounts.set(id, n);
        console.log(`ssh-agent relay ${id}: closed (${evt.code}${evt.reason ? ` ${evt.reason}` : ""})`);
      },
    };
  }));

  // Browser uploads bypass the optional desktop listener. Only operator networks may
  // write the shared inbox (approvalGate is also the trusted-device gate of a Mac session's image); guest terminals and containers cannot upload via this API.
  app.post("/api/sessions/:id/inbox", async (c) => {
    const denied = approvalGate(c); if (denied) return denied;
    const session = getSession(d.db, c.req.param("id"));
    if (!session) return c.json({ error: "unknown session" }, 404);
    const forThread = c.req.query("for") === "thread";
    const onMac = isMacSession(session);
    if (!forThread) { const mac = macOnly(c, session, "File inbox"); if (mac) return mac; }
    if (session.status !== "running") return c.json({ error: "session is not running" }, 409);
    if (c.req.header("content-type") !== "application/octet-stream")
      return c.json({ error: "Content-Type must be application/octet-stream" }, 415);
    // A chat image (`?for=thread`): stored in the session's own dir under a uuid name, so a message can only carry
    // images uploaded for its session (threadApi checks it). A Mac session's image is also pushed to the Mac, and
    // the answer is the path there; devd's copy stays for the archived transcript.
    if (forThread && onMac) {
      let staged: string | null = null;
      try {
        const mac = macHostOf(d);
        mac.requireOnline();
        const bytes = await readUpload(c.req.raw);
        staged = stageThreadImage(d.root, session.id, bytes).split("/").pop()!;
        const { path } = await mac.inboxImage(session.id, staged, bytes);
        if (!path.startsWith("/") || !path.endsWith(`/inbox/${staged}`)) {
          unstageThreadImage(d.root, session.id, staged); staged = null;
          return c.json({ error: `the Mac answered an unexpected path: ${path}`, code: "bad-mac-path" }, 502);
        }
        logEvent(d.db, session.id, "file_inbox", { name: staged, size: bytes.length, source: "browser", thread: true, host: "mac" });
        return c.json({ path, size: bytes.length }, 201);
      } catch (e) {
        if (staged !== null) unstageThreadImage(d.root, session.id, staged);
        if (e instanceof UploadError || e instanceof ThreadImageError) return c.json({ error: e.message }, e.status);
        if (e instanceof ListenerError) {
          return c.json({ error: e.message, ...(e.code ? { code: e.code } : {}) }, (e.status < 500 ? e.status : 502) as ContentfulStatusCode);
        }
        return macFailure(c, e);
      }
    }
    if (forThread) {
      try {
        const bytes = await readUpload(c.req.raw);
        const path = stageThreadImage(d.root, session.id, bytes);
        logEvent(d.db, session.id, "file_inbox", { name: path.split("/").pop(), size: bytes.length, source: "browser", thread: true });
        return c.json({ path, size: bytes.length }, 201);
      } catch (e) {
        if (e instanceof UploadError || e instanceof ThreadImageError) return c.json({ error: e.message }, e.status);
        return c.json({ error: "Could not save the image" }, 400);
      }
    }
    const name = c.req.query("name");
    if (!name || name.length > 240) return c.json({ error: "A file name of at most 240 characters is required" }, 400);
    try {
      const bytes = await readUpload(c.req.raw);
      const path = stageShared(join(d.root, "_inbox"), name, bytes, isSessionId);
      logEvent(d.db, session.id, "file_inbox", { name: path.split("/").pop(), size: bytes.length, source: "browser", shared: true });
      return c.json({ path, size: bytes.length }, 201);
    } catch (e) {
      if (e instanceof UploadError) return c.json({ error: e.message }, e.status);
      if (e instanceof InboxNameError) return c.json({ error: e.message }, 400);
      return c.json({ error: "Could not save the file in the inbox" }, 400);
    }
  });

  app.post("/api/open", async (c) => {
    const body = (await c.req.json().catch(() => null)) as { sessionId?: string; path?: string } | null;
    if (typeof body?.sessionId !== "string" || typeof body.path !== "string") return c.json({ error: "sessionId and path required" }, 400);
    const p = body.path;
    const suffix = p === "/workspace" ? "" : p.startsWith("/workspace/") ? p.slice("/workspace".length) : null;
    if (suffix === null || suffix.split("/").some((seg) => seg === ".." || seg === ".")) return c.json({ error: "invalid path" }, 400);
    const s = getSession(d.db, body.sessionId);
    if (!s) return c.json({ error: `unknown session ${body.sessionId}` }, 404);
    const mac = macOnly(c, s, "Open in Finder"); if (mac) return mac;
    // The workspace of a shared/tainted session could have been written by the terminal guest — not to the mac with it.
    if (restricted(s.id)) return c.json({ error: SHARED_DENIED }, 403);
    const hostPath = sessionWorkdir(d.root, s) + suffix;
    try { await d.listener.open(hostPath); return c.body(null, 204); }
    catch (e) { return c.json({ error: (e as Error).message }, 502); }
  });

  // The container sends the CONTAINER port (3000+i), which it knows from /proc/net/tcp; base must
  // match the mapping in docker.ts (`-p bindIp:port_base+i:3000+i`).
  const CONTAINER_PORT_BASE = 3000;

  // Like /api/open, this endpoint trusts the sessionId in the body and is reachable
  // without authentication from the docker bridge (deliberately).
  app.post("/api/preview", async (c) => {
    const body = (await c.req.json().catch(() => null)) as { sessionId?: string; containerPort?: number; path?: string } | null;
    if (typeof body?.sessionId !== "string" || typeof body?.containerPort !== "number") return c.json({ error: "sessionId and containerPort required" }, 400);
    const s = getSession(d.db, body.sessionId);
    if (!s) return c.json({ error: `unknown session ${body.sessionId}` }, 404);
    const mac = macOnly(c, s, "Preview"); if (mac) return mac;
    const n = d.cfg.settings.portsPerSession;
    const containerPort = body.containerPort;
    if (!Number.isInteger(containerPort) || containerPort < CONTAINER_PORT_BASE || containerPort >= CONTAINER_PORT_BASE + n) {
      return c.json({ error: `containerPort mimo rozsah (${CONTAINER_PORT_BASE}–${CONTAINER_PORT_BASE + n - 1})` }, 403);
    }
    // An empty string (the shim always sends path, even without an explicit sub-path) is
    // equivalent to a missing path — both mean "no sub-path, root".
    let path = "";
    if (body.path) {
      if (typeof body.path !== "string" || !body.path.startsWith("/") || body.path.split("/").some((seg) => seg === "." || seg === "..")) {
        return c.json({ error: "invalid path" }, 400);
      }
      path = body.path;
    }
    if (!d.previewHost) return c.json({ error: "preview host is not configured (DEVD_BIND_IP)" }, 500);
    const hostPort = s.port_base + (containerPort - CONTAINER_PORT_BASE);
    const url = `http://${d.previewHost}:${hostPort}${path}`;
    // Shared session: the agent must not send the guest a Tailscale address (the guest cannot open it and it reveals
    // the tailnet) — it gets only the port; the guest opens the preview via the p<N> link on the share page.
    // For the owner the preview opens on the mac as always; listener failure does not matter here.
    // Shared and tainted session: the preview content is (or was) controlled by the terminal guest, so
    // it is NOT opened automatically on the owner's mac (final review I3) — the owner opens it themselves.
    if (restricted(s.id)) {
      return c.json({ publicPreview: isShared(d.db, s.id), port: containerPort }, 200);
    }
    try { await d.listener.openUrl(url); return c.json({ url }, 200); }
    catch (e) { return c.json({ error: (e as Error).message, url }, 502); }
  });

  app.post("/api/notify", async (c) => {
    const body = (await c.req.json().catch(() => null)) as { title?: string; message?: string } | null;
    if (typeof body?.title !== "string" || typeof body?.message !== "string") return c.json({ error: "title and message required" }, 400);
    d.notify(body.title, body.message);
    return c.body(null, 204);
  });

  // Claude hook events from containers (image/vendor/devd-hooks). No auth, like
  // /v1/metrics — reachable only from the docker bridge / tailnet.
  const chatHookLogged = new Set<string>();
  app.post("/api/agent-event", async (c) => {
    if (!d.agentEvents) return c.json({ error: "agent events are not enabled" }, 503);
    const body = (await c.req.json().catch(() => null)) as (Record<string, unknown> & { sessionId?: string; event?: string }) | null;
    if (!body || typeof body.sessionId !== "string") {
      return c.json({ error: "sessionId and a valid event are required" }, 400);
    }
    const refusal = macHookRefusal(d.db, getSession(d.db, body.sessionId), c.req.header(SESSION_SECRET_HEADER));
    if (refusal) return c.json({ error: refusal }, 403);
    // session_start is not a notification event (AGENT_EVENTS) — it serves ONLY attribution
    // of grok usage: sid from hook stdin → devbox session, read by grokHarvester.
    if (body.event === "session_start") {
      const s = getSession(d.db, body.sessionId);
      if (!s) return c.json({ error: `unknown session ${body.sessionId}` }, 404);
      const sid = typeof body.agentSessionId === "string" ? body.agentSessionId : null;
      if (sid && specFor(s.agent).runtime === "grok") {
        const map = getHarvestState<GrokSidMap>(d.db, "grok-sids") ?? {};
        // project/repo are stored IMMEDIATELY — grokHarvester can then use them even if
        // the session ends in the meantime and getSession stops seeing it (deleteSession).
        map[sid] = { session: s.id, project: s.project, repo: s.repo, ts: Date.now() };
        // The map must not grow forever: keep the ~200 newest.
        const entries = Object.entries(map).sort((a, b) => b[1].ts - a[1].ts).slice(0, 200);
        setHarvestState(d.db, "grok-sids", Object.fromEntries(entries));
      }
      // Antigravity: conversation → session for antigravityHarvester (the transcript lives on the
      // shared volume under conversationId). The hook sends the model at SessionStart and again
      // with every new prompt (agy-hook.sh: PreInvocation 0 → session_start) — the user
      // switches it between prompts with `/model` and the transcript does not carry the model per step. Hence
      // a `models` history (since when which), not just the last value: the harvester runs
      // every minute and steps before the switch must get the OLD model (and its price).
      if (sid && specFor(s.agent).runtime === "agy" && /^[0-9a-f-]+$/i.test(sid)) {
        const map = getHarvestState<AgySidMap>(d.db, "agy-sids") ?? {};
        const model = typeof body.agentModel === "string" && body.agentModel.length <= 120 ? body.agentModel : null;
        const now = Date.now();
        const prev = map[sid];
        const models = [...(prev?.models ?? (prev?.model ? [{ from: prev.ts, model: prev.model }] : []))];
        if (model && models.at(-1)?.model !== model) models.push({ from: now, model });
        map[sid] = { session: s.id, project: s.project, repo: s.repo, model: model ?? prev?.model ?? null, ts: now, models: models.slice(-50) };
        const entries = Object.entries(map).sort((a, b) => b[1].ts - a[1].ts).slice(0, 200);
        setHarvestState(d.db, "agy-sids", Object.fromEntries(entries));
      }
      return c.json({ ok: true });
    }
    if (!AGENT_EVENTS.includes(body.event as AgentEvent)) {
      return c.json({ error: "sessionId and a valid event are required" }, 400);
    }
    const s = getSession(d.db, body.sessionId);
    if (!s) return c.json({ error: `unknown session ${body.sessionId}` }, 404);
    // The hooks live in the shared config homes, so a chat session's headless agent fires them too. Its turns
    // reach the hub through the bridge (ChatHub); counting them here again would send early or double "done".
    if (storedRuntime(s) === "chat") {
      if (!chatHookLogged.has(s.id)) {
        chatHookLogged.add(s.id);
        console.warn(`agent-event: ignoring hook events of chat session ${s.id} (first: ${body.event})`);
      }
      return c.json({ ok: true, ignored: "chat-runtime" });
    }
    // Critic: prompt starts the turn (baseline + task), stop is the gate before "done".
    if (d.critic && body.event === "user_prompt_submit") {
      d.critic.onPrompt(s, typeof body.prompt === "string" ? body.prompt : "");
    }
    // Prompt statistics. ONLY the length and wait time go to the DB — the prompt text is
    // the user's work content and has no business in the database (and would bloat it).
    if (body.event === "user_prompt_submit" && typeof body.prompt === "string" && body.prompt.length > 0) {
      const now = Date.now();
      const lastStop = d.agentEvents.lastStopTs(s.id);
      const attrs = JSON.stringify({ project: s.project, repo: s.repo });
      const rows = [{ ts: now, session_id: s.id, name: PROMPT_CHARS, value: body.prompt.length, attrs }];
      // waitMs only when we know when the agent finished — after a devd restart the first prompt
      // of a session has no reference, and inventing one would skew the median. `>=` on purpose:
      // we reject only a negative value (clock skew); zero is legitimate.
      if (lastStop !== null && now >= lastStop) {
        rows.push({ ts: now, session_id: s.id, name: PROMPT_WAIT, value: now - lastStop, attrs });
      }
      insertMetrics(d.db, rows);
    }
    if (d.critic && body.event === "stop") {
      const decision = await d.critic.onStop(s);
      // Block = the turn continues. Stop is DELIBERATELY not passed to the hub, otherwise a
      // "finished" notification would be scheduled in the middle of a fix round.
      if (decision.block) {
        // Real counters from the hub, not a hardcoded 0 — the row serves diagnosis, a fabricated
        // value would defeat it (see notify_log spec §4).
        const counters = d.agentEvents.counters(s.id);
        insertNotifyLog(d.db, {
          ts: Date.now(), session_id: s.id, event: "stop", decision: "suppressed", reason: "critic-block",
          inflight: counters.inflight, teammates: counters.teammates,
          agent_session_id: hookMeta(body).agentSessionId ?? null, detail: null,
        });
        return c.json({ decision: "block", reason: decision.reason });
      }
    }
    d.agentEvents.handle(s, body.event as AgentEvent, hookMeta(body));
    d.mirror?.poke(s.id);
    d.liveActivities?.request();
    d.inbox?.changedSafe(s.id);
    return c.json({ ok: true });
  });

  // The apps this devd can push to. An app asks before it registers: an older devd has no such route
  // and would send to the token under the default app's topic.
  app.get("/api/push/apps", (c) => c.json({ apps: pushApps(d.cfg.settings.apns) }));

  // Registration of iOS (APNs) devices for emergency push notifications. No extra
  // auth — same exposure as /api/agent-event (behind CF/tailnet).
  app.post("/api/push/register", async (c) => {
    const body = (await c.req.json().catch(() => null)) as { token?: string; platform?: string; name?: string; bundleId?: unknown } | null;
    if (!body || !body.token || !body.platform) return c.json({ error: "token and platform are required" }, 400);
    // An APNs device token is a hex string. The token is then passed directly into curl argv
    // (see apnsCurlArgs) as part of the URL — validation here is defense in depth
    // next to `-g`/globoff in curl, not the only safeguard.
    if (!/^[0-9a-f]{8,}$/i.test(body.token)) return c.json({ error: "token must be a hex string" }, 400);
    const bundleId = body.bundleId ?? null;
    if (bundleId !== null && (typeof bundleId !== "string" || !pushApps(d.cfg.settings.apns).includes(bundleId))) return c.json({ error: "bundleId is not a configured app" }, 400);
    upsertPushDevice(d.db, { token: body.token, platform: body.platform, name: body.name ?? null, bundleId });
    return c.json({ ok: true });
  });

  // Acknowledgement of an emergency push notification from the phone — stops further alert re-sends.
  app.post("/api/push/ack", async (c) => {
    const body = (await c.req.json().catch(() => null)) as { alertId?: string } | null;
    if (!body || !body.alertId) return c.json({ error: "alertId is required" }, 400);
    const stopped = ackPushAlert(d.db, body.alertId, Date.now());
    return c.json({ ok: true, stopped });
  });

  // Notification debug log for the /notifications page: reading and manually flagging
  // a wrong decision (both sides — falsely sent and missing notifications).
  app.get("/api/notify-log", (c) => {
    const verdict = c.req.query("verdict");
    const allowed = ["false_positive", "missing", "ok", "flagged"];
    if (verdict !== undefined && !allowed.includes(verdict)) return c.json({ error: "invalid verdict" }, 400);
    // Server-side filter on decision: without it "only sent" would filter client-side over
    // the last 300 rows of ALL decisions, and on a live devbox the sent/sweep_done rows would
    // be buried under subagent_start/stop noise — the page would show empty even when sent exists.
    const decision = c.req.query("decision");
    const allowedDecision = ["armed", "sent", "deferred", "suppressed", "none"];
    if (decision !== undefined && !allowedDecision.includes(decision)) return c.json({ error: "invalid decision" }, 400);
    // A non-numeric ?limit= (e.g. "abc") would put NaN into SQL LIMIT and bun:sqlite would throw
    // "datatype mismatch" — the clamp in listNotifyLog does not save NaN (Math.min/max propagates it).
    const rawLimit = Number(c.req.query("limit") ?? 200);
    return c.json(listNotifyLog(d.db, {
      session: c.req.query("sessionId") || undefined,
      verdict: verdict as NotifyVerdict | "flagged" | undefined,
      decision: decision as NotifyDecision | undefined,
      limit: Number.isFinite(rawLimit) ? rawLimit : 200,
    }));
  });

  app.post("/api/notify-log/:id/verdict", async (c) => {
    const id = Number(c.req.param("id"));
    if (!Number.isInteger(id)) return c.json({ error: "invalid id" }, 400);
    const body = (await c.req.json().catch(() => null)) as { verdict?: unknown; note?: unknown } | null;
    const v = body?.verdict ?? null;
    if (v !== null && !["false_positive", "missing", "ok"].includes(v as string)) {
      return c.json({ error: "invalid verdict" }, 400);
    }
    const note = typeof body?.note === "string" ? body.note : null;
    return setNotifyVerdict(d.db, id, v as NotifyVerdict | null, note)
      ? c.json({ ok: true })
      : c.json({ error: `unknown row ${id}` }, 404);
  });

  app.post("/v1/metrics", async (c) => {
    try {
      const rows = pointsToRows(parseOtlpMetrics(await c.req.json()));
      if (rows.length) insertMetrics(d.db, rows);
      return c.json({ accepted: rows.length });
    } catch { return c.json({ accepted: 0 }); }
  });

  app.get("/api/stats/live", (c) => c.json(d.stats()));
  app.get("/api/stats/resources", (c) => d.resources ? c.json(d.resources()) : c.json({ error: "resource overview is not available" }, 503));
  app.get("/api/stats/totals", (c) => c.json(buildTotals(d.db, Date.now())));
  app.get("/api/stats/projects", (c) => c.json(buildProjectLeaderboard(d.db, Date.now())));
  app.get("/api/stats/sessions", (c) => c.json(buildSessionUsage(d.db, Date.now())));
  app.get("/api/stats/disk", (c) => {
    const live = d.stats() as { disk: { usedBytes: number; totalBytes: number } };
    return c.json(predictDisk(diskHistoryEnds(d.db), live.disk.totalBytes));
  });
  app.post("/api/stats/reset", (c) => { resetStats(d.db); return c.json({ ok: true }); });
  app.get("/api/stats/range", (c) => {
    const from = Number(c.req.query("from"));
    const to = Number(c.req.query("to"));
    if (!Number.isFinite(from) || !Number.isFinite(to) || from >= to) {
      return c.json({ error: "invalid range: expected from<to in epoch ms" }, 400);
    }
    // An unknown project is deliberately NOT a 400 — it returns zeros just like a range without data.
    // A link with ?project=... thus survives even project deletion (shows empty, does not crash).
    const project = c.req.query("project")?.trim() || null;
    const repo = c.req.query("repo")?.trim() || null;
    return c.json(buildRange(d.db, from, to, project, repo));
  });

  // Hours worked (wall-clock, not agent activity — see the comment at buildWorkHours).
  app.get("/api/stats/work", (c) => {
    const from = Number(c.req.query("from"));
    const to = Number(c.req.query("to"));
    if (!Number.isFinite(from) || !Number.isFinite(to) || to <= from) {
      return c.json({ error: "from and to must be numbers and to > from" }, 400);
    }
    return c.json(buildWorkHours(d.db, from, to, c.req.query("project")?.trim() || null, c.req.query("repo")?.trim() || null));
  });

  // Log: surface of the events table (newest first). Filters session/type(s)/from-to,
  // pagination via offset. `total` is the count after filters — without it the dashboard
  // could not compute the number of pages.
  app.get("/api/events", (c) => {
    const num = (v: string | undefined) => (v !== undefined && Number.isFinite(Number(v)) ? Number(v) : undefined);
    const typesRaw = c.req.query("types");
    const filter = {
      limit: num(c.req.query("limit")),
      offset: num(c.req.query("offset")),
      session: c.req.query("session") || undefined,
      type: c.req.query("type") || undefined,
      types: typesRaw ? typesRaw.split(",").map((s) => s.trim()).filter(Boolean) : undefined,
      from: num(c.req.query("from")),
      to: num(c.req.query("to")),
    };
    // Without pagination parameters the response stays a bare array (older clients, CLI).
    const paged = c.req.query("offset") !== undefined || c.req.query("paged") === "1";
    const items = listEvents(d.db, filter);
    return paged
      ? c.json({ items, total: countEvents(d.db, filter), types: distinctEventTypes(d.db) })
      : c.json(items);
  });

  const opLimited = (c: Context, e: unknown): Response | null => {
    if (!(e instanceof OpRateLimited)) return null;
    const retryAfterSeconds = e.retryAfterSeconds();
    c.header("Retry-After", String(retryAfterSeconds));
    return c.json({ error: e.message, code: "OP_RATE_LIMITED", retryAfterSeconds,
      retryAt: e.retryAt, resetKnown: e.resetKnown }, 429);
  };
  // 1Password SSH-key broker: the token lives only here (host), never in a container.
  // Containers' `srv` lists keys and fetches ONE (whitelisted to SSH-key items); every
  // fetch is logged. Read-only, SSH-keys-only — no path to passwords/API tokens.
  app.get("/api/op/ssh-keys", async (c) => {
    const stranger = sessionGate(c); if (stranger) return stranger;
    const flooded = limitGate(c, keyListLimiter); if (flooded) return flooded;
    const locked = vaultGate(c); if (locked) return locked;
    // Via `sshKeyLister` (memoAsyncStrict in index.ts), NOT a direct `listSshKeys(d.opToken)`:
    // that goes through `run()` and the route is reachable from the container (`image/srv`) without
    // arguments. The cache bounds the call cost, `keyListLimiter` above bounds the call count.
    const sshKeyLister = d.sshKeyLister;
    if (!sshKeyLister) return c.json({ error: "1Password is not configured" }, 503);
    try {
      const keys = await sshKeyLister();
      const servers = d.sshServers?.() ?? [], orca = orcaProject(c);
      return c.json({ keys: keys.filter((k) => orcaCaller(c) === null || !!orca && orcaKeyAllowed(orca, servers, k.title)).map((k) => ({ ...k, servers: servers
        .filter((s) => s.key === k.title)
        .map(({ name, user, host, port }) => ({ name, user, host, port })) })) });
    }
    catch (e) { return opLimited(c, e) ?? c.json({ error: (e as Error).message }, 502); }
  });
  // Approval gate: srv asks for a key, a human decides, and only then is an
  // ssh-agent created on the host. Key material never reaches the container or the response.
  app.post("/api/ssh-approvals", async (c) => {
    // Limit BEFORE vaultGate and before everything else: the point is not to let spam through, whether
    // it would end in a prompt or just an error.
    const flooded = limitGate(c, approvalLimiter); if (flooded) return flooded;
    const locked = vaultGate(c); if (locked) return locked;
    // One gate for "1Password is not available" (there used to be two identical 503s here —
    // opToken and sshKeyLister; in production both come from the same token, see index.ts,
    // so the second check only confused readers). `sshKeyLister` is also a local variable,
    // not just a narrowed `d.sshKeyLister`, so the TS narrowing survives the `await` below.
    const sshKeyLister = d.sshKeyLister;
    if (!sshKeyLister) return c.json({ error: "1Password is not configured" }, 503);
    if (!d.sshAgents) return c.json({ error: "ssh-agent broker is not configured" }, 503);
    const body = (await c.req.json().catch(() => null)) as
      { title?: string; session?: string; why?: string; cwd?: string; target?: unknown; server?: unknown } | null;
    if (!body?.title) return c.json({ error: "title required" }, 400);
    if (!body.why?.trim()) return c.json({ error: "why required" }, 400);
    const session = c.req.header("x-devbox-session") || body.session || "";
    if (!session) return c.json({ error: "session required" }, 400);
    // orcaGuard checks the header; here the session can also come from the body.
    if (isOrcaSession(session) && orcaCaller(c) === null) return c.json({ error: "an Orca project is reachable only through its own socket" }, 403);
    const row = getSession(d.db, session);
    const refused = macSrvRefusal(c, row); if (refused) return refused;
    const since = grantsSince(row);
    // `target`/`server` are optional, but when present they must be strings —
    // otherwise typeof below would silently drop them and the request would pass as "no target".
    if (body.target !== undefined && typeof body.target !== "string") return c.json({ error: "target must be a string" }, 400);
    if (body.server !== undefined && typeof body.server !== "string") return c.json({ error: "server must be a string" }, 400);
    // The raw target goes into the DB, the notification and the dialog on the mac — no control characters or
    // spaces (an ssh target never has them) and a reasonable length.
    if (typeof body.target === "string" && (body.target.length > 255 || /[\s\x00-\x1f\x7f]/.test(body.target))) {
      return c.json({ error: "invalid target" }, 400);
    }

    // `target` only for the grant path — bypass ignores the target, a scope grant covers the key.
    const issue = async (why: "bypass" | "grant" | "scope", target: string | null = null) => {
      try {
      const { agentSock } = await d.sshAgents!.activate(session, body.title!);
      // Activation yields while loading the key; the grant may be revoked meanwhile.
      // Recheck the grant for THIS target (or the scope grant); the kill, though, is key-level:
      // the agent holds the key for every target, so it stays while the session is still
      // covered by another grant of the same key (keyCovered, see sshScopeGrants.ts).
      const grant = why === "grant" ? liveGrant(d.db, session, body.title!, target, Date.now(), fromShared(session), since)
        : why === "scope" && row ? liveScopeGrant(d.db, row, body.title!) : undefined;
      if (why !== "bypass" && !grant) {
        if (!keyCovered(d.db, session, body.title!)) await d.sshAgents!.kill(session, body.title!);
        return c.json({ error: "the approval expired or was revoked in the meantime" }, 403);
      }
      logEvent(d.db, session, "ssh_key_access", { title: body.title, via: why, ...(why === "scope" ? { scopeGrant: (grant as { id: string }).id } : {}) });
      return c.json({ agentSock, expiresAt: grant?.grant_until ?? null });
      } catch (e) { return opLimited(c, e) ?? c.json({ error: "Loading the SSH key failed" }, 502); }
    };
    if (d.sshApprovalEnabled === false && orcaCaller(c) === null) {
      logEvent(d.db, session, "ssh_key_bypass", { title: body.title });
      return await issue("bypass");
    }
    // A grant applies to (session, key, target) — so the target is resolved (server alias
    // from config, or a normalized free-form `user@host:port`) BEFORE looking for a live
    // grant. A request without a target looks only for a grant without a target (NULL covers only NULL).
    const resolved = resolveSshTarget(d.sshServers?.() ?? [], body.title, {
      server: typeof body.server === "string" ? body.server : undefined,
      target: typeof body.target === "string" ? body.target : undefined,
    });
    if (!resolved.ok) return c.json({ error: resolved.error }, 400);
    if (orcaCaller(c) !== null) {
      const orca = orcaProject(c);
      if (!orca || !resolved.server || !orca.servers.includes(resolved.server) || !orcaKeyAllowed(orca, d.sshServers?.() ?? [], body.title)) {
        return c.json({ error: "this project may not use this key or server; the owner allows servers with `orca-project allow` on the host" }, 403);
      }
    }
    // A shared/tainted session must not silently use a grant the owner approved earlier
    // for their agent — it asks the owner again, with a label (final review I4). A grant the owner
    // gave to such a labelled request lasts its chosen duration, but only while that share lives.
    if (liveGrant(d.db, session, body.title, resolved.target, Date.now(), fromShared(session), since)) return await issue("grant", resolved.target);
    // A key granted from the dashboard to many sessions (all, a folder, a project, a repo) —
    // same exception for shared sessions as above.
    if (!fromShared(session) && row && liveScopeGrant(d.db, row, body.title)) return await issue("scope");

    // title is chosen by the container (srv gets it as $1) — before we create the approval row
    // and send the prompt, verify it against the real SSH-key items in 1Password (via
    // sshKeyLister above — in index.ts it sits behind the memoAsyncStrict cache, so verification
    // does not fire `op` on every request; see the comment there). Without verification a
    // made-up/official-sounding name would look to the approver like a fact verified by devd.
    // An unknown title is 400; the list of available keys is not reflected in the message. All
    // cheap rejections (title/why/session) happened above — only a valid
    // request that really needs to call `op` gets here.
    let knownKeys: SshKeyRef[];
    try { knownKeys = await sshKeyLister(); }
    catch (e) { return opLimited(c, e) ?? c.json({ error: "1Password is currently unavailable, try again" }, 502); }
    if (!knownKeys.some((k) => k.title === body.title)) {
      return c.json({ error: "no SSH key with this name exists" }, 400);
    }

    // A shared session's grant is bound to its live share; with none, the container is still tainted by the last one.
    const shareId = fromShared(session) ? liveShareId(d.db, session) : null;
    const afterShareId = fromShared(session) && !shareId ? lastShareId(d.db, session) : null;
    const id = createApproval(d.db, {
      session, title: body.title, why: body.why.trim(),
      target: resolved.target, server: resolved.server, cwd: body.cwd ?? null,
      project: row?.project ?? null, repo: row?.repo ?? null, shareId, afterShareId,
    });
    logEvent(d.db, session, "ssh_key_requested", { id, title: body.title });
    d.notify(sharedTitle("SSH key awaiting approval", session),
      `${body.title} → ${(resolved.server ?? resolved.target ?? "no target").slice(0, 120)} · ${row?.project ?? session}: ${body.why.trim().slice(0, 120)}`,
      { target: { kind: "sshApprovals", id }, blocked: true });
    void d.listener.sshApproval({ ...getApproval(d.db, id)!, ...(fromShared(session) ? { shared: true } : {}) }, (ans) => {
      const now = Date.now();
      const duration = parseGrantDuration(ans, now);
      if (!duration || (ans.decision !== "approve" && ans.decision !== "deny")) return;
      decideApproval(d.db, id, {
        status: ans.decision === "approve" ? "approved" : "denied",
        by: "mac", grantUntil: duration.grantUntil, grantPermanent: duration.grantPermanent,
      }, now);
      syncSshWaiting(session);
    });
    syncSshWaiting(session);
    return c.json({ id, expiresAt: Date.now() + APPROVAL_TTL_MS }, 202);
  });

  /** A one-time approval leaves the key in the session's ssh-agent. A devbox session ends and the agent with it;
   *  an Orca project does not, so the agent goes once `srv` had time to connect. A running connection survives. */
  const oneTimeKeys = new Map<string, { title: string; timer: ReturnType<typeof setTimeout> }>();
  const endOneTimeKey = (session: string, title: string) => {
    clearTimeout(oneTimeKeys.get(session)?.timer);
    oneTimeKeys.set(session, { title, timer: setTimeout(() => {
      oneTimeKeys.delete(session);
      if (!keyCovered(d.db, session, title)) void d.sshAgents?.kill(session, title).catch((e) => console.error(`one-time key of ${session} could not be removed:`, e));
    }, d.orcaOneTimeKeyMs ?? 60_000) });
  };

  // Cross-session listing — without approvalGate any container would see `why`,
  // `cwd`, `target`, `project` and the approval id of EVERY session, not just its own.
  app.get("/api/ssh-approvals", (c) => {
    const blocked = approvalGate(c); if (blocked) return blocked;
    return c.json(listApprovals(d.db, { status: c.req.query("status") as never }));
  });

  // DELIBERATELY without approvalGate: `srv` POLLS this route until a human decides
  // (see sshApprovals.ts/listener.ts) — if the gate blocked it, the whole approval
  // flow would get stuck. It reveals one row to whoever knows its unguessable UUID
  // (in practice only the requester who created the id) — that is an accepted trade-off, not
  // an oversight, so leave it be.
  app.get("/api/ssh-approvals/:id", (c) => {
    const row = getApproval(d.db, c.req.param("id"));
    return row ? c.json(row) : c.json({ error: "unknown request" }, 404);
  });

  app.post("/api/ssh-approvals/:id/approve", async (c) => {
    const blocked = approvalGate(c); if (blocked) return blocked;
    const locked = vaultGate(c); if (locked) return locked;
    const self = macSelfApproval(c, getApproval(d.db, c.req.param("id"))?.session_id); if (self) return self;
    const b: unknown = await c.req.json().catch(() => null);
    const now = Date.now();
    const duration = parseGrantDuration(b, now);
    if (!duration) return c.json({ error: "enter whole non-negative minutes within the valid range, or a standalone permanent approval" }, 400);
    const rawBy = (b as Record<string, unknown>).by;
    const by = (typeof rawBy === "string" && ["mac", "ios", "dashboard"].includes(rawBy) ? rawBy : "dashboard") as "mac" | "ios" | "dashboard";
    const ok = decideApproval(d.db, c.req.param("id"), {
      status: "approved", by, grantUntil: duration.grantUntil, grantPermanent: duration.grantPermanent,
    }, now);
    if (!ok) return c.json({ error: "request is no longer open" }, 409);
    syncSshWaiting(getApproval(d.db, c.req.param("id"))?.session_id);
    logEvent(d.db, null, "ssh_key_approved", { id: c.req.param("id"), by,
      grantMinutes: duration.grantMinutes, grantPermanent: duration.grantPermanent === true });
    return c.json({ ok: true });
  });

  app.post("/api/ssh-approvals/:id/deny", async (c) => {
    const blocked = approvalGate(c); if (blocked) return blocked;
    const locked = vaultGate(c); if (locked) return locked;
    const b = (await c.req.json().catch(() => ({}))) as { by?: string };
    const by = (["mac", "ios", "dashboard"].includes(b.by ?? "") ? b.by : "dashboard") as "mac" | "ios" | "dashboard";
    const ok = decideApproval(d.db, c.req.param("id"), { status: "denied", by });
    if (!ok) return c.json({ error: "request is no longer open" }, 409);
    syncSshWaiting(getApproval(d.db, c.req.param("id"))?.session_id);
    logEvent(d.db, null, "ssh_key_denied", { id: c.req.param("id"), by });
    return c.json({ ok: true });
  });

  // ONLY the holder of the id with the correct session gets the socket — not whoever clicked approve.
  // DELIBERATELY without approvalGate, for the same reason as GET /:id above: `srv` uses this
  // to fetch the socket for ITS OWN already approved request — the container must stay allowed.
  app.post("/api/ssh-approvals/:id/activate", async (c) => {
    const locked = vaultGate(c); if (locked) return locked;
    if (!d.sshAgents) return c.json({ error: "ssh-agent broker is not configured" }, 503);
    const id = c.req.param("id");
    const session = c.req.header("x-devbox-session") || "";
    const row = getApproval(d.db, id);
    if (!row) return c.json({ error: "unknown request" }, 404);
    const sessionRow = getSession(d.db, session);
    const refused = macSrvRefusal(c, sessionRow); if (refused) return refused;
    if (orcaCaller(c) !== null) {
      // The owner may have taken the server away since the approval.
      const orca = orcaProject(c);
      if (!orca || !orca.servers.includes(row.server ?? "") || !orcaKeyAllowed(orca, d.sshServers?.() ?? [], row.title)) return c.json({ error: "this project may no longer use this key or server" }, 403);
    }
    if (!activateApproval(d.db, id, session, Date.now(), grantsSince(sessionRow))) return c.json({ error: "cannot activate" }, 403);
    // The previous approval's timer must not take the key away while this one loads. Only after a successful
    // activation: a used approval sent again must not prolong anything.
    if (oneTimeKeys.get(session)?.title === row.title) endOneTimeKey(session, row.title);
    try {
      const { agentSock } = await d.sshAgents.activate(session, row.title);
      const current = getApproval(d.db, id);
      if (current?.status !== "activated" ||
          (current.grant_permanent !== 1 && (current.grant_until ?? current.expires_at) <= Date.now())) {
        // Key-level (keyCovered): another target's grant of the same key, or a scope grant, still needs the agent.
        if (!keyCovered(d.db, session, row.title)) await d.sshAgents.kill(session, row.title);
        return c.json({ error: "the approval expired or was revoked in the meantime" }, 403);
      }
      logEvent(d.db, session, "ssh_key_access", { title: row.title, via: "approval", id });
      if (orcaCaller(c) !== null) endOneTimeKey(session, row.title);
      return c.json({ agentSock, expiresAt: row.grant_until });
    } catch (e) { return opLimited(c, e) ?? c.json({ error: (e as Error).message }, 502); }
  });

  // Cross-session listing — same reason as GET /api/ssh-approvals above.
  app.get("/api/ssh-grants", (c) => {
    const blocked = approvalGate(c); if (blocked) return blocked;
    return c.json(listGrants(d.db));
  });

  // Break-glass visibility: `DEVD_SSH_APPROVAL=off` disables the gate (see issue() above),
  // but without this endpoint the dashboard/iOS would not know and would show a false
  // calm. No vaultGate or approvalGate — it is just the gate state (a boolean), not
  // access to a secret or to other sessions' data, and `srv` may want to check it too.
  app.get("/api/ssh-gate", (c) => c.json({ enabled: d.sshApprovalEnabled !== false }));

  // Unpushed commits by folder (Work in progress page). `fresh=1` = Rescan in the UI: starts a new
  // scan in the background (see backgroundSnapshot).
  app.get("/api/unpushed", async (c) => {
    if (!d.unpushed) return c.json({ error: "unpushed commit scan is not wired up" }, 503);
    if (c.req.query("fresh") === "1") d.unpushed.refresh();
    // Never waits for a scan (a repo with thousands of branches takes long): the last report with
    // its own `at`, whether a scan runs, and the last scan error. `report: null` = the first scan
    // has not finished yet.
    const s = d.unpushed.peek();
    return c.json({ report: s.value, scanning: s.scanning, error: s.error });
  });

  // Push of one branch to origin. Body `{path, branch}`; the path is verified only in ops
  // (must be a repo in the workspace) — input rejection throws and maps to 400, a git
  // error (auth, non-fast-forward) comes back as a result → 502 with git's text.
  const unpushedBody = async (c: Context) => {
    const b = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
    const s = (k: string) => (typeof b[k] === "string" ? (b[k] as string) : "");
    return { path: s("path"), branch: s("branch"), title: s("title").trim(), body: s("body") };
  };
  app.post("/api/unpushed/push", async (c) => {
    if (!d.unpushed?.push) return c.json({ error: "push is not wired up" }, 503);
    const { path, branch } = await unpushedBody(c);
    if (!path || !branch) return c.json({ error: "missing path or branch" }, 400);
    try {
      const r = await d.unpushed.push(path, branch);
      // `at`: a report scanned after this (report.at is the scan's start) no longer has the branch.
      const at = Date.now();
      d.unpushed.refresh();
      return r.ok ? c.json({ ok: true, at }) : c.json({ error: r.error }, 502);
    } catch (e) {
      return c.json({ error: (e as Error).message }, 400);
    }
  });

  // PR creation = push + PR at the provider (GitHub via gh, Gitea via API). Push always goes
  // first: `gh pr create` requires the branch on the remote, and Gitea has the same shape.
  app.post("/api/unpushed/pr", async (c) => {
    if (!d.unpushed?.push || !d.unpushed.createPr) return c.json({ error: "PR creation is not wired up" }, 503);
    const { path, branch, title, body } = await unpushedBody(c);
    if (!path || !branch) return c.json({ error: "missing path or branch" }, 400);
    if (!title) return c.json({ error: "missing PR title" }, 400);
    try {
      const pushed = await d.unpushed.push(path, branch);
      const at = Date.now();                             // see /api/unpushed/push
      d.unpushed.refresh();
      if (!pushed.ok) return c.json({ error: `push failed: ${pushed.error}` }, 502);
      return c.json({ ...(await d.unpushed.createPr({ path, branch, title, body })), at });
    } catch (e) {
      const msg = (e as Error).message;
      // Input rejection (foreign path, unknown branch) is 400; anything from the provider 502.
      return c.json({ error: msg }, /unknown repo|invalid branch|branch .* does not exist/.test(msg) ? 400 : 502);
    }
  });

  app.delete("/api/ssh-grants/:id", async (c) => {
    const blocked = approvalGate(c); if (blocked) return blocked;
    const locked = vaultGate(c); if (locked) return locked;
    const id = c.req.param("id");
    const row = getApproval(d.db, id);
    if (!row) return c.json({ error: "unknown request" }, 404);
    // revokeGrant itself rejects anything without a live grant (see sshApprovals.ts) — without
    // this check one could call DELETE on a `pending` id and thereby silently deny it
    // before a human ever saw it (review finding). A `pending`/`denied`/already
    // revoked row therefore gets 409, not a silent 200.
    if (!revokeGrant(d.db, id)) return c.json({ error: "request has no live grant to revoke" }, 409);
    // Log RIGHT AFTER revokeGrant, not after the kill: revokeGrant has already performed the DB mutation
    // (review finding) — if the log waited until after the try/catch, a kill failure (502) would
    // skip it and the audit log would not say the grant was revoked.
    logEvent(d.db, null, "ssh_grant_revoked", { id });
    try {
      // Key-level (keyCovered): revoking the grant for target A must not kill an agent that
      // is held by a live grant for target B of the same key, or by a scope grant.
      if (row.session_id && !keyCovered(d.db, row.session_id, row.title)) await d.sshAgents?.kill(row.session_id, row.title);
    } catch (e) { return c.json({ error: (e as Error).message }, 502); }
    return c.json({ ok: true });
  });

  // Keys granted to many sessions at once (see sshScopeGrants.ts). Human decisions, so the same
  // gates as approve/revoke: approvalGate (no container may grant itself) and vaultGate.
  app.get("/api/ssh-scope-grants", (c) => {
    const blocked = approvalGate(c); if (blocked) return blocked;
    return c.json(listScopeGrants(d.db));
  });

  app.post("/api/ssh-scope-grants", async (c) => {
    const blocked = approvalGate(c); if (blocked) return blocked;
    const locked = vaultGate(c); if (locked) return locked;
    const b = (await c.req.json().catch(() => null)) as Record<string, unknown> | null;
    if (!b || typeof b.title !== "string" || !b.title) return c.json({ error: "title required" }, 400);
    const scope = { folder: (b.folder as string | undefined) ?? null, project: (b.project as string | undefined) ?? null, repo: (b.repo as string | undefined) ?? null };
    const issue = scopeIssue(scope);
    if (issue) return c.json({ error: issue }, 400);
    const now = Date.now();
    const duration = parseGrantDuration(b, now);
    // "Once" makes no sense for many sessions: a scope grant always has a duration or is permanent.
    if (!duration || (!duration.grantPermanent && duration.grantUntil === undefined)) {
      return c.json({ error: "choose a number of minutes or a permanent grant" }, 400);
    }
    // Same check as a request from srv: only a real 1Password SSH key can be granted.
    if (!d.sshKeyLister) return c.json({ error: "1Password is not configured" }, 503);
    let known: SshKeyRef[];
    try { known = await d.sshKeyLister(); }
    catch (e) { return opLimited(c, e) ?? c.json({ error: "1Password is currently unavailable, try again" }, 502); }
    if (!known.some((k) => k.title === b.title)) return c.json({ error: "no SSH key with this name exists" }, 400);
    const id = createScopeGrant(d.db, { title: b.title, ...scope, by: "dashboard", grantUntil: duration.grantUntil, grantPermanent: duration.grantPermanent }, now);
    logEvent(d.db, null, "ssh_scope_granted", { id, title: b.title, scope: scopeLabel(scope),
      grantMinutes: duration.grantMinutes, grantPermanent: duration.grantPermanent === true });
    return c.json({ id }, 201);
  });

  app.delete("/api/ssh-scope-grants/:id", async (c) => {
    const blocked = approvalGate(c); if (blocked) return blocked;
    const locked = vaultGate(c); if (locked) return locked;
    try {
      const row = await revokeScopeGrant(d.db, c.req.param("id"), d.sshAgents);
      if (!row) return c.json({ error: "no live scope grant with this id" }, 409);
      logEvent(d.db, null, "ssh_scope_revoked", { id: row.id, title: row.title, scope: scopeLabel(row) });
      return c.json({ ok: true });
    } catch (e) { return c.json({ error: (e as Error).message }, 502); }
  });

  app.post("/api/clone", async (c) => {
    const body = (await c.req.json().catch(() => null)) as { scope?: string; folder?: string; project?: string } | null;
    if (!body?.scope) return c.json({ error: "scope required" }, 400);
    let scope;
    if (body.scope === "all") scope = { kind: "all" as const };
    else if (body.scope === "folder" && body.folder) scope = { kind: "folder" as const, folder: body.folder };
    else if (body.scope === "project" && body.folder && body.project) scope = { kind: "project" as const, folder: body.folder, project: body.project };
    else return c.json({ error: "invalid scope" }, 400);
    const jobId = await d.cloneQueue.start(scope); // returns promptly; loop runs in background
    return c.json({ jobId }, 202);
  });
  app.get("/api/jobs/:id", (c) => {
    const j = d.cloneQueue.get(c.req.param("id"));
    return j ? c.json(j) : c.json({ error: "unknown job" }, 404);
  });

  // Scheduled (cron) runs: CRUD + manual trigger. Firing is handled by the scheduler (index.ts).
  app.get("/api/schedules", (c) => c.json(listSchedules(d.db)));
  app.post("/api/schedules", async (c) => {
    const b = (await c.req.json().catch(() => null)) as Partial<ScheduleRow & { cloneUrl: string }> | null;
    if (!b || !b.name || !b.cron || !b.folder || !b.project || !b.repo || !b.cloneUrl || !b.prompt) return c.json({ error: "required fields: name, cron, folder, project, repo, cloneUrl, prompt" }, 400);
    if (!validCron(b.cron)) return c.json({ error: "invalid cron expression" }, 400);
    if (![b.folder, b.project, b.repo].every((s) => validSeg(s!))) return c.json({ error: "invalid folder/project/repo" }, 400);
    if (!validCloneUrl(b.cloneUrl)) return c.json({ error: "invalid cloneUrl" }, 400);
    // `important` is OPT-IN, not opt-out: it means Pushover emergency (priority 2 =
    // a persistent alarm until acknowledged) for that session's notifications. Until the UI had a
    // toggle for it, all schedules were created with a one and the morning cron then rang.
    const invalid = scheduleRuntimeError(d.db, b.folder, b.project, b.repo, b.runtime, b.agent);
    if (invalid) return c.json({ error: invalid }, 400);
    // No runtime named: the schedule stores the default at creation and keeps it when the default flips (S6-R7).
    let picked: { runtime: SessionRuntime; notice?: string };
    try {
      picked = b.runtime !== undefined ? { runtime: b.runtime }
        : runtimeForOmitted(resolveDefaultRuntime(d.configRepo.read().settings), resolveAgent((b.agent ?? undefined) as AgentName | undefined, getRepoAgent(d.db, b.folder, b.project, b.repo)), "schedule");
    } catch (e) { return c.json({ error: (e as Error).message }, 400); }
    const bad = scheduleRuntimeError(d.db, b.folder, b.project, b.repo, picked.runtime, b.agent);
    if (bad) return c.json({ error: bad }, 400);
    const row: ScheduleRow = { id: crypto.randomUUID(), name: b.name, cron: b.cron, folder: b.folder, project: b.project, repo: b.repo, clone_url: b.cloneUrl, prompt: b.prompt, important: b.important === 1 ? 1 : 0, enabled: 1, last_run_at: null, runtime: picked.runtime, agent: b.agent ?? null };
    insertSchedule(d.db, row);
    return c.json(picked.notice ? { ...row, runtimeNotice: picked.notice } : row, 201);
  });
  app.put("/api/schedules/:id", async (c) => {
    const id = c.req.param("id");
    if (!getSchedule(d.db, id)) return c.json({ error: "unknown schedule" }, 404);
    const b = (await c.req.json().catch(() => ({}))) as Partial<ScheduleRow>;
    if (b.cron !== undefined && !validCron(b.cron)) return c.json({ error: "invalid cron expression" }, 400);
    const cur = getSchedule(d.db, id)!;
    const bad = scheduleRuntimeError(d.db, cur.folder, cur.project, cur.repo, b.runtime === undefined ? cur.runtime : b.runtime, b.agent === undefined ? cur.agent : b.agent);
    if (bad) return c.json({ error: bad }, 400);
    const patch: Partial<ScheduleRow> = {};
    for (const k of ["name", "cron", "prompt", "enabled", "important", "runtime", "agent"] as const) if (b[k] !== undefined) (patch as Record<string, unknown>)[k] = b[k];
    updateSchedule(d.db, id, patch);
    return c.json(getSchedule(d.db, id));
  });
  app.delete("/api/schedules/:id", (c) => {
    if (!getSchedule(d.db, c.req.param("id"))) return c.json({ error: "unknown schedule" }, 404);
    deleteSchedule(d.db, c.req.param("id"));
    return c.body(null, 204);
  });
  app.post("/api/schedules/:id/run", async (c) => {
    if (!d.scheduler) return c.json({ error: "scheduler is not enabled" }, 503);
    const okRun = await d.scheduler.fireNow(c.req.param("id"));
    return okRun ? c.body(null, 202) : c.json({ error: "unknown schedule" }, 404);
  });

  // cc upkeep: read status for the dashboard + manual trigger with the same lock as the
  // nightly tick (see index.ts). `run` returns null when the job is already running → 409.
  app.get("/api/agent-upkeep", async (c) => {
    if (!d.agentUpkeep) return c.json({error:"Agent upkeep is unavailable."},503);
    const provider = c.req.query("provider") ?? "claude";
    if (provider !== "claude" && provider !== "codex" && provider !== "grok" && provider !== "agy") return c.json({error:"Unknown provider."},400);
    return c.json(await d.agentUpkeep.status(provider));
  });
  app.post("/api/agent-upkeep/run", async (c) => {
    noIdleTimeout(c);
    if (!d.agentUpkeep) return c.json({error:"Agent upkeep is unavailable."},503);
    const body = await c.req.json().catch(() => null);
    if (!body || typeof body !== "object" || Array.isArray(body)) return c.json({error:"Invalid request."},400);
    const provider = body.provider;
    if (provider !== "claude" && provider !== "codex" && provider !== "grok" && provider !== "agy") return c.json({error:"Unknown provider."},400);
    if (body.session !== undefined && typeof body.session !== "string") return c.json({error:"Invalid session."},400);
    if (body.session && !getSession(d.db,body.session)) return c.json({error:"Unknown session."},404);
    const result = await d.agentUpkeep.run(provider,body.session ? [body.session] : undefined);
    return result === null ? c.json({error:"An upkeep operation is already running."},409) : c.json(result);
  });

  app.get("/api/self-update", async (c) => {
    if (!d.selfUpdate) return c.json({ error: "self-update is not available" }, 404);
    return c.json(await d.selfUpdate.status());
  });

  // Answers as soon as the unit starts; the result shows up in GET /api/self-update. A devd
  // restart during the update drops this connection's successors, not the update itself.
  app.post("/api/self-update/run", async (c) => {
    if (!d.selfUpdate) return c.json({ error: "self-update is not available" }, 404);
    try {
      const res = await d.selfUpdate.run();
      if (res === null) return c.json({ error: "an update is already running" }, 409);
      logEvent(d.db, null, "self_update_started", {});
      return c.json(res, 202);
    } catch (e) { return c.json({ error: (e as Error).message }, 500); }
  });

  app.get("/api/cc-upkeep", async (c) => {
    if (!d.ccUpkeep) return c.json({ error: "cc upkeep is not available" }, 404);
    return c.json(await d.ccUpkeep.status());
  });

  app.post("/api/cc-upkeep/run", async (c) => {
    noIdleTimeout(c);
    if (!d.ccUpkeep) return c.json({ error: "cc upkeep is not available" }, 404);
    const body = (await c.req.json().catch(() => ({}))) as { session?: string };
    if (body.session && !getSession(d.db, body.session)) return c.json({ error: "unknown session" }, 404);
    const res = await d.ccUpkeep.run(body.session ? [body.session] : undefined);
    if (res === null) return c.json({ error: "cc upkeep is already running" }, 409);
    return c.json(res);
  });

  // Hardware: machines, monitors and backups. The response is ALWAYS from cache (see hardware.ts) —
  // this endpoint must not wait on SSH or the Storage Box.
  app.get("/api/hardware", (c) => {
    if (!d.hardware) return c.json({ error: "monitoring is not configured" }, 503);
    return c.json(d.hardware.snapshot());
  });

  app.get("/api/hardware/:id/series", async (c) => {
    if (!d.hardware) return c.json({ error: "monitoring is not configured" }, 503);
    const range = c.req.query("range") ?? "6h";
    if (!isRangeKey(range)) return c.json({ error: "invalid range (1h|6h|24h|7d)" }, 400);
    try { return c.json(await d.hardware.series(c.req.param("id"), range)); }
    catch (e) { return c.json({ error: (e as Error).message }, 502); }
  });

  app.post("/api/hardware/:id/backup/run", async (c) => {
    if (!d.hardware) return c.json({ error: "monitoring is not configured" }, 503);
    try { await d.hardware.runBackup(c.req.param("id")); return c.json({ ok: true }); }
    catch (e) { return c.json({ error: (e as Error).message }, 502); }
  });

  // Host maintenance. Both are detached from the request (systemd-run / --no-block), so
  // the response means "started", not "done" — the result shows up in /api/hardware.
  app.post("/api/hardware/:id/update", async (c) => {
    if (!d.hardware) return c.json({ error: "monitoring is not configured" }, 503);
    const id = c.req.param("id");
    try {
      await d.hardware.runUpgrade(id);
      logEvent(d.db, null, "host_update", { machine: id });
      return c.json({ ok: true }, 202);
    } catch (e) { return c.json({ error: (e as Error).message }, 502); }
  });

  // Machine restart. An irreversible action — the dashboard has it behind a two-step confirmation and
  // on the devbox this call kills ourselves, so we never return here.
  // The log is therefore written BEFORE starting, otherwise it would not be written at all.
  app.post("/api/hardware/:id/reboot", async (c) => {
    if (!d.hardware) return c.json({ error: "monitoring is not configured" }, 503);
    const id = c.req.param("id");
    logEvent(d.db, null, "host_reboot", { machine: id });
    try { await d.hardware.reboot(id); return c.json({ ok: true }, 202); }
    catch (e) { return c.json({ error: (e as Error).message }, 502); }
  });

  // GitHub browsing for the visual config editor. Shells out to `gh` (like the
  // tree lister); when gh is missing/unauthenticated we answer 502 with a clear
  // message so the dashboard can show a friendly "gh auth login" state.
  // Owners (account + organizations) change rarely, but two `gh api` calls in a row cost
  // ~0.8 s on every opening of the repository browser in Folders. SWR cache: the first
  // opening waits, later ones get the value immediately and the refresh runs in the background.
  const ownersCache = memoAsync(() => listOwners(), 10 * 60_000);
  const github = d.github ?? { owners: () => ownersCache.get(), repos: (o: string) => listRepos(o), sharedRepos: () => listSharedRepos() };
  app.get("/api/github/owners", async (c) => {
    try { return c.json({ owners: await github.owners() }); }
    catch (e) { return c.json({ error: (e as Error).message }, 502); }
  });
  // Repos of other owners where the account is only a collaborator ("Shared with me" in Folders).
  app.get("/api/github/shared-repos", async (c) => {
    if (!github.sharedRepos) return c.json({ repos: [] });
    try { return c.json({ repos: await github.sharedRepos() }); }
    catch (e) { return c.json({ error: (e as Error).message }, e instanceof GithubError ? 502 : 500); }
  });
  app.get("/api/github/repos", async (c) => {
    const owner = c.req.query("owner") ?? "";
    if (!validOwner(owner)) return c.json({ error: "invalid owner" }, 400);
    try { return c.json({ repos: await github.repos(owner) }); }
    catch (e) { return c.json({ error: (e as Error).message }, e instanceof GithubError ? 502 : 500); }
  });

  // Gitea browsing + token for the visual config editor. Instances are read
  // fresh from the config on disk (see index.ts); the token never leaves the server.
  app.get("/api/gitea/instances", (c) => {
    if (!d.gitea) return c.json({ error: "gitea is not available" }, 503);
    return c.json({ instances: d.gitea.instances() });
  });
  app.get("/api/gitea/repos", async (c) => {
    if (!d.gitea) return c.json({ error: "gitea is not available" }, 503);
    try { return c.json({ repos: await d.gitea.repos(c.req.query("instance") ?? "") }); }
    catch (e) { return c.json({ error: (e as Error).message }, giteaStatus(e)); }
  });
  app.post("/api/gitea/token", async (c) => {
    if (!d.gitea) return c.json({ error: "gitea is not available" }, 503);
    const body = (await c.req.json().catch(() => null)) as { instance?: string; token?: string } | null;
    if (!body?.instance || !body?.token) return c.json({ error: "instance and token are required" }, 400);
    try { const { login } = await d.gitea.setToken(body.instance, body.token); return c.json({ ok: true, login }); }
    catch (e) { return c.json({ error: (e as Error).message }, giteaStatus(e)); }
  });

  // Clipboard bridge: xclip shim in the container → here → mac listener. Reading content
  // (image/text) is audited as ssh_key_access; targets is only a metadata poll.
  // `file` is special: the file is saved directly into the session workspace (stageFile) and
  // a container path is returned, not bytes — hence its own branch before the generic proxy.
  // The clipboard is unavailable (locked vault = no listenerToken, sleeping mac, disabled
  // listener). This used to yield a 502 with a JSON error that the shim dropped → paste silently
  // did NOTHING and there was no way to tell why. Now we return 503 with a bare sentence: the shim inserts it into
  // the prompt and flashes it in the tmux bar.
  //
  // `targets` is an exception — it must answer 200 and offer text/plain, otherwise cc
  // gives up on the very first query and never gets to the message.
  const clipboardDown = (c: Context, kind: string, why: string) =>
    kind === "targets"
      ? c.text("text/plain\n", 200)
      : c.text(d.vault?.isLocked()
          ? "⚠ Vault is locked — unlock it in the dashboard and paste again."
          : `⚠ Mac is not responding — clipboard is not available (${why}).`, 503);

  app.get("/api/clipboard/:kind", async (c) => {
    const kind = c.req.param("kind");
    if (kind !== "targets" && kind !== "image" && kind !== "text" && kind !== "file") return c.json({ error: "unknown kind" }, 400);
    const session = c.req.query("session") ?? "";
    // The staged file lands in a container's workspace or /inbox mount; a Mac session has neither.
    if (kind === "file" || c.req.query("target") === "shared") {
      const mac = macOnly(c, getSession(d.db, session), "File inbox"); if (mac) return mac;
    }
    // A locked vault is detected without calling the listener — it would have nothing to authenticate with anyway.
    if (d.vault?.isLocked()) return clipboardDown(c, kind, "vault");

    if (kind === "file") {
      let r;
      try { r = await d.listener.clipboard("file"); }
      catch (e) { return clipboardDown(c, kind, (e as Error).message); }
      if (r.status === 204) return c.body(null, 204);
      if (r.status === 413) return c.text("⚠ file is too large (>25 MB) — drop it into /Volumes/dev", 413);
      if (r.status !== 200) return clipboardDown(c, kind, `listener returned ${r.status}`);
      // Shared inbox (?target=shared): no session, saves into <root>/_inbox, which is
      // bind-mounted as /inbox in every container → a uniform path, we do not have to
      // guess the target session on the mac. Returns /inbox/<name>.
      if (c.req.query("target") === "shared") {
        let sp: string;
        try { sp = stageShared(join(d.root, "_inbox"), r.filename ?? "file", r.body, isSessionId); }
        catch (e) { return c.json({ error: (e as Error).message }, 400); }
        logEvent(d.db, null, "file_inbox", { name: sp.split("/").pop(), size: r.body.length, shared: true });
        return c.text(sp, 200);
      }
      const s = getSession(d.db, session);
      if (!s) return c.json({ error: "unknown session" }, 400);
      const workspace = sessionWorkdir(d.root, s);
      let path: string;
      try { path = stageFile(workspace, r.filename ?? "file", r.body); }
      catch (e) { return c.json({ error: (e as Error).message }, 400); }
      logEvent(d.db, validSeg(session) ? session : null, "file_inbox", { name: path.split("/").pop(), size: r.body.length });
      return c.text(path, 200);
    }

    // Image for harnesses without xclip (Codex, Grok Build): their arboard talks
    // to X11/Wayland directly and there is no display server in the container, so they have no way
    // to read the bytes from the clipboard. ?target=shared therefore saves the PNG into the shared
    // _inbox (mount /inbox in every container) and returns the container path — the tmux
    // C-v binding (devbox-ctrlv) inserts it into the prompt; both TUIs attach the path
    // the same way as a drag&drop file.
    if (kind === "image" && c.req.query("target") === "shared") {
      let r;
      try { r = await d.listener.clipboard("image"); }
      catch (e) { return clipboardDown(c, kind, (e as Error).message); }
      if (r.status === 204) return c.body(null, 204);
      if (r.status !== 200) return clipboardDown(c, kind, `listener returned ${r.status}`);
      const t = new Date();
      const p = (n: number) => String(n).padStart(2, "0");
      const stamp = `${t.getFullYear()}${p(t.getMonth() + 1)}${p(t.getDate())}-${p(t.getHours())}${p(t.getMinutes())}${p(t.getSeconds())}`;
      let sp: string;
      try { sp = stageShared(join(d.root, "_inbox"), `img-${stamp}.png`, r.body, isSessionId); }
      catch (e) { return c.json({ error: (e as Error).message }, 400); }
      logEvent(d.db, validSeg(session) ? session : null, "clipboard_access", { kind: "image", target: "shared", name: sp.split("/").pop(), size: r.body.length });
      return c.text(sp, 200);
    }

    try {
      const r = await d.listener.clipboard(kind);
      if (r.status === 204) return c.body(null, 204);
      if (r.status !== 200) return clipboardDown(c, kind, `listener returned ${r.status}`);
      if (kind !== "targets") logEvent(d.db, validSeg(session) ? session : null, "clipboard_access", { kind });
      return new Response(r.body, { status: 200, headers: { "content-type": r.contentType ?? "application/octet-stream" } });
    } catch (e) {
      return clipboardDown(c, kind, (e as Error).message);
    }
  });

  app.get("/api/config", (c) => { try { return c.json(d.configRepo.read()); } catch (e) { return c.json({ error: (e as Error).message }, 500); } });
  app.put("/api/config", async (c) => {
    const body = (await c.req.json().catch(() => null)) as { config?: unknown } | null;
    if (!body?.config) return c.json({ error: "config required" }, 400);
    try {
      await d.configRepo.write(validateConfig(body.config));
      d.onConfigWritten?.();   // the repos tree is derived from config, its cache must go
      return c.json({ ok: true });
    }
    catch (e) { return c.json({ error: (e as Error).message }, 400); }
  });
  // Rebuild of a session's container (see SessionManager.recreate). Needed after removing an
  // account from the pool: its volume is held by every container built with the old list
  // of mounts, so `docker volume rm` fails until all of them are rebuilt.
  // Both may wait for the old container's offsite backup (sessions.ts preserveBeforeReplace): minutes.
  // Where a running rebuild is (backup → adopt → container), for the dashboard's progress; null = none running.
  app.get("/api/sessions/:id/rebuild-progress", (c) => c.json({ progress: d.mgr.rebuildProgressFor(c.req.param("id")) }));

  app.post("/api/sessions/:id/recreate", async (c) => {
    noIdleTimeout(c);
    const id = c.req.param("id");
    const s = getSession(d.db, id);
    if (!s) return c.json({ error: "unknown session" }, 404);
    const mac = macOnly(c, s, "Recreate"); if (mac) return mac;
    // `background`: answer at once and let the dashboard follow GET …/rebuild-progress — a rebuild waits for
    // the offsite backup (minutes) and the tunnel cuts a request off after ~100 s (HTTP 524).
    const body = (await c.req.json().catch(() => ({}))) as { background?: unknown };
    if (body.background === true) {
      const started = d.mgr.startRebuild(id, () => { identity.markChanged(); sharedSessions.invalidate(); });
      return started ? c.json({ started: true }, 202) : c.json({ error: "a rebuild of this session is already running", running: true }, 409);
    }
    try {
      const session = await d.mgr.recreate(id);
      // New container = new docker id → the share taint (shareTaint.ts) does not apply to it;
      // let the guard and GET /api/sessions see that immediately, not only after a docker event.
      identity.markChanged(); sharedSessions.invalidate();
      return c.json({ session });
    }
    catch (e) { return busy(c, e) ?? c.json({ error: (e as Error).message }, 502); }
  });

  app.post("/api/sessions/:id/restart", async (c) => {
    noIdleTimeout(c);
    try { await d.mgr.restartSolo(c.req.param("id")); return c.body(null, 204); }
    catch (e) {
      const b = busy(c, e);
      if (b) return b;
      if (e instanceof RestartError) return c.json({ error: e.message }, e.kind === "unknown" ? 404 : 409);
      return c.json({ error: (e as Error).message }, 404);
    }
  });

  // Backup and restore share one flag: both touch the same docker volume and
  // each other, so a second one running concurrently would read/write half-baked data.
  let backupRunning = false;
  app.get("/api/backup", async (c) => {
    noIdleTimeout(c);
    if (backupRunning) return c.json({ error: "backup is already running", inProgress: "backup" }, 409);
    backupRunning = true;
    try {
      // In production the archive can easily be ~1.5 GB — readFileSync would pull all of it into
      // process memory. Instead it is streamed directly from the file: we open an fd,
      // immediately delete the file name (unlink-after-open — on POSIX, macOS and
      // Linux an open fd survives the unlink of its name, so the plaintext bundle
      // with secrets+db disappears from the directory namespace immediately, not after
      // the download finishes) and only then read.
      // `Bun.file(fd).stream()` DOES NOT CLOSE the fd after reading (verified) — every download
      // would thus leak one file descriptor forever. `createReadStream` with
      // `autoClose` (default true) closes the fd after read/error, which is why this
      // path is used instead of Bun.file even though Bun.file(fd) works by itself.
      const p = await d.backup.build();
      const size = statSync(p).size;
      const fd = openSync(p, "r");
      rmSync(p, { force: true });
      const body = Readable.toWeb(createReadStream("", { fd })) as ReadableStream<Uint8Array>;
      return new Response(body, {
        headers: {
          "content-disposition": 'attachment; filename="devbox-backup.tgz"',
          "content-type": "application/gzip",
          "content-length": String(size),
        },
      });
    }
    catch (e) { return c.json({ error: (e as Error).message }, 500); }
    // `backupRunning` is released as soon as the Response above is returned — NOW, not when the client
    // finishes downloading the stream. Same behavior as before (it was released after
    // synchronously reading the whole file); a parallel GET /api/backup in the middle of a
    // streamed download therefore still gets 200, not 409. Unchanged.
    finally { backupRunning = false; }
  });
  app.post("/api/restore", async (c) => {
    noIdleTimeout(c);
    // Cheap early refusal: do not pull a multi-GB upload into RAM just to answer 409.
    if (backupRunning) return c.json({ error: "backup is already running", inProgress: "backup" }, 409);
    // Reading the body BEFORE the flag: a failed/interrupted read (connection dropped in the middle
    // of the upload) must not set the flag at all, otherwise it would stay up forever —
    // hence no `await` between `backupRunning = true` and the `try` below. Checked again
    // after the read, because another backup/restore may have started meanwhile.
    const buf = new Uint8Array(await c.req.arrayBuffer());
    if (backupRunning) return c.json({ error: "backup is already running", inProgress: "backup" }, 409);
    backupRunning = true;
    // The archive holds secrets.json and the DB: private dir with an unpredictable name, file 0600.
    let dir: string | undefined;
    try {
      dir = mkdtempSync(join(tmpdir(), "devd-restore-"));
      const tmp = join(dir, "restore.tgz");
      writeFileSync(tmp, buf, { mode: 0o600 });
      await d.backup.restore(tmp);
      return c.json({ ok: true });
    } catch (e) { return c.json({ error: (e as Error).message }, 500); }
    finally { if (dir) rmSync(dir, { recursive: true, force: true }); backupRunning = false; }
  });

  // Pool of Anthropic accounts. Lease returns ONLY the profile name — no endpoint returns a token.
  const needAccounts = () => d.accounts ?? null;

  // Alongside the accounts, the effective pool SETTINGS are returned too. Without them the dashboard colored the gauge
  // by a hardwired ninety and the "Exhausted" badge did not follow the config;
  // the preferred account and the overflow threshold cannot be obtained anywhere else either.
  app.get("/api/accounts", (c) => {
    const acc = needAccounts(); if (!acc) return c.json({ error: "account pool is not configured" }, 503);
    const s = acc.settings();
    return c.json({
      accounts: buildAccountViews(d.db, Date.now(), acc.leaseMaxAgeMs()),
      pool: {
        thresholdPct: s.thresholdPct, spilloverPct: s.spilloverPct, preferredAccountId: s.preferredAccountId,
        projectAccounts: s.projectAccounts, soloAccountId: s.soloAccountId,
      },
    });
  });

  // Lease: who is asking (`client`), on whose behalf (`session`, devbox only), a human description for the UI
  // (`label`) and `force=1` for a manual `dev switch` (skips cooldown and hysteresis).
  // When there is nothing to offer, it returns 200 with accountId=null — the client then sets NOTHING
  // and runs on the default profile. An error state would only tempt it into a hard failure.
  app.get("/api/accounts/lease", (c) => {
    const acc = needAccounts(); if (!acc) return c.json({ error: "account pool is not configured" }, 503);
    const client = c.req.query("client");
    if (!isLeaseClient(client)) return c.json({ error: "client must be mac or devbox" }, 400);
    const sessionId = client === "devbox" ? (c.req.query("session") ?? null) : null;
    const label = c.req.query("label") ?? null;
    const now = Date.now();

    // Project for pinning (accountPolicy.allowedAccounts). A mac lease has no
    // session_id, so the project stays null and behaves as unpinned.
    const sess = sessionId === null ? null : getSession(d.db, sessionId);
    const project = sess?.project ?? null;
    const repo = sess?.repo ?? null;

    // CAUTION: leaseAccount NEVER releases previous leases of the same session —
    // DEVD_SESSION_ID is a container-level env, so main/main-2/main-3 share
    // one sessionId and EACH their own lease (see accountsApi.test.ts,
    // regression test below). Releasing the appropriate old lease on `dev switch`
    // is done by the dedicated `switchAccount` (accountSwitch.ts), and only AFTER a verified
    // panel restart — not here, not on every acquire.
    return c.json(leaseAccount(d.db, acc.settings(), {
      client: client as LeaseClient, sessionId, label, project, repo, force: c.req.query("force") === "1",
    }, now));
  });

  // `dev switch`: restarts a running session onto another account. POST (not GET like the lease
  // above) — this CHANGES live state (panel restart), so safe
  // repetition must be excluded from GET semantics (retry/prefetch could otherwise discard the
  // in-progress turn a second time). All logic is in accountSwitch.switchAccount;
  // this handler only maps the result to an HTTP status, just like /api/cc-upkeep/run
  // delegates to ccUpkeep.ts.
  app.post("/api/sessions/:id/switch-account", async (c) => {
    noIdleTimeout(c);
    const mac = isMacSession(getSession(d.db, c.req.param("id")));
    if (mac && !macTrusted(c)) return c.json({ error: "a Mac session's account can only be switched from the dashboard or a trusted device" }, 403);
    const acc = needAccounts(); if (!acc) return c.json({ error: "account pool is not configured" }, 503);
    // Optional body `{ accountId }` = a manually picked target (F9); no body = automatic choice.
    const body = (await c.req.json().catch(() => null)) as { accountId?: unknown } | null;
    if (body?.accountId !== undefined && (typeof body.accountId !== "string" || !body.accountId))
      return c.json({ error: "accountId must be a non-empty string" }, 400);
    let r: SwitchAccountResult;
    // A Mac switch throws the Mac's own answer (offline, unavailable, the listener's refusal with its code).
    try { r = await acc.switchAccount(c.req.param("id"), body?.accountId as string | undefined); }
    catch (e) { if (mac) return macFailure(c, e); throw e; }
    switch (r.status) {
      case "unknown-session": return c.json({ error: "unknown session" }, 404);
      case "not-running": return c.json({ error: "session is not running" }, 409);
      case "wrong-agent": return c.json({ error: "the session profile does not run on an Anthropic account — the pool does not apply to it" }, 400);
      case "wrong-runtime": return c.json({ error: "chat sessions do not support account switching" }, 409);
      case "in-progress": return c.json({ error: "a switch for this session is already running" }, 409);
      case "no-account": return c.json({ ok: false, accountId: null, label: null, unchanged: false, exhausted: false, panes: [] });
      case "invalid-account": return c.json({ error: "that account does not exist or is disabled/quarantined" }, 400);
      case "profile-unavailable": return c.json({ error: "The target Claude account could not be attached to this session. No Claude pane was stopped." }, 409);
      case "unchanged": return c.json({ ok: true, accountId: r.accountId, label: r.label, unchanged: true, exhausted: false, panes: [] });
      case "failed": return c.json({ ok: false, accountId: r.accountId, label: r.label, unchanged: false, exhausted: r.exhausted, panes: r.panes });
      case "switched": return c.json({ ok: true, accountId: r.accountId, label: r.label, unchanged: false, exhausted: r.exhausted, panes: r.panes });
    }
  });

  // Live swap of the agent (harness) of a running session. POST for the same reason as
  // switch-account above: it restarts panels, retry/prefetch must not discard the turn a second time.
  // All logic is in agentSwitch.switchAgent; here only input validation (same
  // as for POST /api/sessions) and mapping the status to an HTTP code. On the wire goes
  // `status` (not a triple of booleans) — two clients (CLI, dashboard) compose
  // sentences from it and would have to decode booleans back; `ok` remains as a shortcut.
  app.post("/api/sessions/:id/agent", async (c) => {
    const mac = macOnly(c, getSession(d.db, c.req.param("id")), "Changing the agent"); if (mac) return mac;
    if (!d.switchAgent) return c.json({ error: "agent switching is not wired up" }, 503);
    const body = (await c.req.json().catch(() => null)) as { agent?: string } | null;
    if (!body || !isAgentName(body.agent))
      return c.json({ error: `invalid agent (${AGENT_IDS.join("|")})` }, 400);
    // The tmux swap launches the agent in a pane; a chat-only agent has no launcher there.
    const tmuxBlocked = tmuxRuntimeBlock(body.agent);
    if (tmuxBlocked) return c.json({ error: tmuxBlocked }, 400);
    const r = await d.switchAgent(c.req.param("id"), body.agent);
    // The inbox item carries the agent: a swap that reached the DB is published to its subscribers.
    if (r.status === "switched") d.inbox?.changedSafe(c.req.param("id"));
    switch (r.status) {
      case "unknown-session": return c.json({ error: "unknown session" }, 404);
      case "not-running": return c.json({ error: "session is not running" }, 409);
      case "in-progress": return c.json({ error: "a switch (agent or account) for this session is already running" }, 409);
      case "wrong-runtime": return c.json({ error: "chat sessions do not support agent switching" }, 409);
      case "unchanged":
      case "no-agent": return c.json({ ok: r.status === "unchanged", status: r.status, panes: [] });
      case "failed":
      case "switched": return c.json({ ok: r.status === "switched", status: r.status, panes: r.panes });
    }
  });

  const poolLogin = d.codexAuth ? new AccountLogin(d.codexAuth, async (id, credentials, label, replace) => {
    if (replace) {
      const acc = needAccounts();
      // Checked again here: the account may have been removed while the operator was signing in.
      if (!acc || !getAccount(d.db, id)) throw new Error("The account no longer exists.");
      const r = await replaceAccountCredentials(acc, id, credentials);
      if ("error" in r) throw new Error(r.error);
      return;
    }
    const result = await app.request("/api/accounts", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ id, credentials, label }),
    });
    if (!result.ok) throw new Error("Could not register the signed-in account.");
    await d.accounts?.refresh(id).catch(() => {});
  }) : null;
  // The same guided sign-in for an account that already exists (expired refresh token, wrong identity).
  // Only the start differs; code/status/cancel are the `/login/*` routes below.
  app.post("/api/accounts/:id/relogin/start", async (c) => {
    const denied = claudeLoginGate(c); if (denied) return denied;
    if (!needAccounts() || !poolLogin) return c.json({ error: "account login is not configured" }, 503);
    const id = c.req.param("id");
    if (!getAccount(d.db, id)) return c.json({ error: "unknown account" }, 404);
    try { return c.json(await poolLogin.start(id, true)); }
    catch (e) { return c.json({ error: (e as Error).message }, 409); }
  });
  app.post("/api/accounts/:id/login/start", async (c) => {
    const denied = claudeLoginGate(c); if (denied) return denied;
    if (!needAccounts() || !poolLogin) return c.json({ error: "account login is not configured" }, 503);
    const id = c.req.param("id");
    if (!isValidAccountId(id)) return c.json({ error: "id must be [A-Za-z0-9-], max 31 characters" }, 400);
    if (getAccount(d.db, id)) return c.json({ error: "account already exists" }, 409);
    try { return c.json(await poolLogin.start(id)); }
    catch (e) { return c.json({ error: (e as Error).message }, 409); }
  });
  app.post("/api/accounts/:id/login/code", async (c) => {
    const denied = claudeLoginGate(c); if (denied) return denied;
    if (!poolLogin) return c.json({ error: "account login is not configured" }, 503);
    const body = await c.req.json().catch(() => null);
    if (!isValidClaudeCode(body?.code)) return c.json({ error: "invalid authorization code" }, 400);
    try { await poolLogin.code(c.req.param("id"), body.code); return c.body(null, 204); }
    catch (e) { return c.json({ error: (e as Error).message }, 409); }
  });
  app.get("/api/accounts/:id/login/status", async (c) => {
    const denied = claudeLoginGate(c); if (denied) return denied;
    if (!poolLogin) return c.json({ error: "account login is not configured" }, 503);
    return c.json({ status: await poolLogin.status(c.req.param("id")) });
  });
  app.delete("/api/accounts/:id/login", async (c) => {
    const denied = claudeLoginGate(c); if (denied) return denied;
    if (!poolLogin) return c.json({ error: "account login is not configured" }, 503);
    try { await poolLogin.cancel(c.req.param("id")); return c.body(null, 204); }
    catch (e) { return c.json({ error: (e as Error).message }, 409); }
  });

  // Manual credential import remains available as a fallback.
  app.post("/api/accounts", async (c) => {
    const acc = needAccounts(); if (!acc) return c.json({ error: "account pool is not configured" }, 503);
    const b = (await c.req.json().catch(() => null)) as { id?: string; credentials?: string; label?: string } | null;
    if (!b?.id || !isValidAccountId(b.id)) return c.json({ error: "id must be [A-Za-z0-9-], max 31 characters" }, 400);
    if (typeof b.credentials !== "string") return c.json({ error: "credentials must be the contents of .credentials.json with claudeAiOauth" }, 400);
    const input = normalizeCredentialsInput(b.credentials);
    if (!input.ok) return c.json({ error: credentialsInputError(input.reason) }, 400);
    const creds = input.blob;
    if (getAccount(d.db, b.id)) return c.json({ error: `account ${b.id} already exists` }, 409);
    try {
      // `input.text` goes into the profile, not `b.credentials` — terminal input carries
      // junk around the JSON (see normalizeCredentialsInput) and it would be a problem in the file.
      await provisionProfile(acc.profiles, b.id, input.text);
      const ident = await profileIdentity(acc.profiles, b.id);
      const auto = ident.email ? (ident.orgName ? `${ident.email} (${ident.orgName})` : ident.email) : null;
      const baseLabel = b.label?.trim() || auto || b.id;
      // The operator was confused that the SMALLER account was named "primary" — so the label carries
      // the plan ("(Max Nx)"), derived from the same `rateLimitTier` as `weight`
      // (accountPolicy then computes the remaining capacity by weight, see accountPolicy.ts).
      const weight = parseTierWeight(creds.claudeAiOauth.rateLimitTier);
      const label = withTierLabel(baseLabel, weight);
      // `org_id` is deliberately NOT taken from `claude auth status`, even though we have it at hand:
      // the registered identity is compared with the one OBSERVED during measurement and those two numbers
      // do not come from the same source. `auth status` reports the PERSONAL organization
      // of the signed-in e-mail, whereas the quota header reports the organization the measurement
      // is BILLED to. For an account that is a member of a foreign organization (typically a company seat) they differ
      // permanently — and the card would report "Profile switched accounts" forever, even though the account
      // is fine. `null` is filled in by the poller from the first measurement (accountPoller), so then
      // measured identity is compared with measured.
      insertAccount(d.db, { id: b.id, label, disabled: 0, quarantined_at: null, added_at: Date.now(), weight, org_id: null });
      logEvent(d.db, null, "account_added", { id: b.id, label, orgId: ident.orgId });
      return c.json({ id: b.id, label }, 201);
    } catch (e) {
      return c.json({ error: (e as Error).message }, 502);
    }
  });

  // Replacing the credentials of an existing account. Without it a skipped profile (the profile
  // signed in with a different account than the one it is registered under) was practically unfixable:
  // `POST /api/accounts` on an existing id returns 409 and `DELETE` removes the VOLUME, which
  // `docker volume rm` refuses while even one session is running — each one mounts
  // all profiles. The fix would thus mean taking down the whole devbox. This endpoint
  // only overwrites `.credentials.json` inside the existing volume.
  app.post("/api/accounts/:id/credentials", async (c) => {
    const acc = needAccounts(); if (!acc) return c.json({ error: "account pool is not configured" }, 503);
    const id = c.req.param("id");
    if (!getAccount(d.db, id)) return c.json({ error: "unknown account" }, 404);
    const b = (await c.req.json().catch(() => null)) as { credentials?: string } | null;
    if (typeof b?.credentials !== "string") return c.json({ error: "credentials must be the contents of .credentials.json with claudeAiOauth" }, 400);
    const r = await replaceAccountCredentials(acc, id, b.credentials);
    return "error" in r ? c.json({ error: r.error }, r.status) : c.json(r);
  });
  // A function, not only a route: the guided re-login calls it server-side. Going through
  // `app.request` would have no remote address, and sharedContainerGuard refuses that whenever a
  // shared session exists.
  async function replaceAccountCredentials(acc: NonNullable<ApiDeps["accounts"]>, id: string, credentials: string):
    Promise<{ error: string; status: 400 | 502 } | { account: ReturnType<typeof buildAccountViews>[number] | null }> {
    const input = normalizeCredentialsInput(credentials);
    if (!input.ok) return { error: credentialsInputError(input.reason), status: 400 };
    const creds = input.blob;
    try {
      await writeProfileCredentials(acc.profiles, id, input.text);
      // The identity is read from the PROFILE after the write, not from the request body — the blob itself
      // does not say whose it is, and that very mismatch is what is being cured here. `claude auth status` on
      // the profile is the only place that answers authoritatively.
      const ident = await profileIdentity(acc.profiles, id);
      const weight = parseTierWeight(creds.claudeAiOauth.rateLimitTier);
      const baseLabel = ident.email ? (ident.orgName ? `${ident.email} (${ident.orgName})` : ident.email) : id;
      setAccountLabel(d.db, id, withTierLabel(baseLabel, weight));
      setAccountWeight(d.db, id, weight);
      // New reference point for the identity watcher. `null`, not `ident.orgId` — the poller
      // fills it in from the measurement a few lines below (`acc.refresh`), so the registered and observed
      // identities are read from the same source. See the comment at insertAccount above.
      setAccountOrgId(d.db, id, null);
      setAccountQuarantined(d.db, id, null);    // a new sign-in clears the quarantine reason
      logEvent(d.db, null, "account_credentials_replaced", { id, email: ident.email, orgId: ident.orgId });
    } catch (e) {
      return { error: (e as Error).message, status: 502 };
    }
    // Measure right away, so the card redraws with fresh numbers of THAT account, not leftovers from the previous one.
    await acc.refresh(id);
    return { account: buildAccountViews(d.db, Date.now(), acc.leaseMaxAgeMs()).find((v) => v.id === id) ?? null };
  }

  // Codex quota. Deliberately a SEPARATE route, not part of /api/accounts: Codex can
  // break (deactivated workspace, moved endpoint) without taking down the Anthropic
  // cards on the same page.
  app.get("/api/subscriptions/codex", (c) => c.json({ codex: d.codexUsage?.view() ?? null }));

  // Grok quota — same separation as Codex above, for the same reason.
  app.get("/api/subscriptions/grok", (c) => c.json({ grok: d.grokUsage?.view() ?? null }));

  // OpenRouter. The key comes here from the dashboard and is NEVER returned — GET says only
  // YES/NO. The model sits next to the key on purpose: stealth models on OpenRouter appear
  // and disappear within weeks, so switching must not mean SSH to the VPS and manual config editing.
  const openrouterGate = (c: Context) =>
    d.openrouter ? null : c.json({ error: "OpenRouter is not wired up in this devd" }, 503);

  app.get("/api/openrouter", (c) => {
    const off = openrouterGate(c); if (off) return off;
    // From disk, not from d.cfg: PUT /api/config writes and the process does not keep the config.
    const model = d.configRepo.read().settings.proxyModels?.openrouter ?? null;
    return c.json({ hasKey: d.openrouter!.hasKey(), model: model || null });
  });

  app.put("/api/openrouter/key", async (c) => {
    const off = openrouterGate(c); if (off) return off;
    const body = (await c.req.json().catch(() => null)) as { key?: unknown } | null;
    // An empty string is legitimate input ("disconnect OpenRouter"), a missing field is not.
    if (typeof body?.key !== "string") return c.json({ error: "key required" }, 400);
    d.openrouter!.setKey(body.key);
    return c.body(null, 204);
  });

  app.put("/api/openrouter/model", async (c) => {
    const off = openrouterGate(c); if (off) return off;
    const body = (await c.req.json().catch(() => null)) as { model?: unknown } | null;
    if (typeof body?.model !== "string") return c.json({ error: "model required" }, 400);
    try {
      const cfg = d.configRepo.read();
      // A copy, not a mutation: `read()` may return a shared object and overwriting "in place"
      // would change the config for whoever holds it too (and in tests DEFAULT_CONFIG as well).
      await d.configRepo.write(validateConfig({
        ...cfg,
        settings: { ...cfg.settings, proxyModels: { ...(cfg.settings.proxyModels ?? {}), openrouter: body.model.trim() } },
      }));
      d.onConfigWritten?.();
      return c.body(null, 204);
    } catch (e) { return c.json({ error: (e as Error).message }, 400); }
  });

  // ── Context windows of proxy profiles (dashboard: Model context windows) ──────────
  // No gate on the `openrouter` dep: the cliproxy rows make sense even where OpenRouter
  // is not wired — only its row then stays "unknown".
  app.get("/api/proxy-context", async (c) => {
    const settings = d.configRepo.read().settings;
    const profiles = await proxyContextRows(settings, d.orCtxLookup ?? (async () => null));
    return c.json({ profiles });
  });

  // ── Local launch of proxy profiles (dev local on the mac) ─────────────────────────
  // Issues KEYS (cliproxy and OpenRouter) — a deliberate decision: the devd API lives only on the
  // tailnet (WireGuard) and /api/accounts/lease and backup (which carries all secrets) already have
  // the same trust boundary. The cliproxy base is derived from the Host header: the client gets
  // the passthrough on the same address it used to ask.
  app.get("/api/local-env", async (c) => {
    const settings = d.configRepo.read().settings;
    const base = `http://${c.req.header("host") ?? "127.0.0.1:4300"}/api/cliproxy`;
    const profiles = await localEnvProfiles(
      settings,
      d.upstreamKeys ?? (() => null),
      (agent) => agentContextTokens(agent, settings, d.orCtxLookup ?? (async () => null)),
      base,
    );
    return c.json({ profiles });
  });

  // Passthrough to CLIProxyAPI: it binds only to 127.0.0.1 + the docker bridge (its key
  // covers paid subscriptions) and is not reachable from the tailnet — tunneling through devd
  // keeps it private and requires no change to its binding. It handles authorization itself
  // (the Authorization header passes through unchanged). The response is returned as a stream —
  // content-encoding/length are dropped, fetch has already decompressed the body.
  app.all("/api/cliproxy/*", async (c) => {
    const target = d.cliproxyLocalUrl ?? "http://127.0.0.1:8317";
    const search = new URL(c.req.url).search;
    const rest = c.req.path.slice("/api/cliproxy".length) || "/";
    const headers = new Headers(c.req.raw.headers);
    headers.delete("host");
    const hasBody = c.req.method !== "GET" && c.req.method !== "HEAD";
    let res: Response;
    try {
      res = await fetch(`${target}${rest}${search}`, {
        method: c.req.method, headers,
        body: hasBody ? c.req.raw.body : undefined,
        ...(hasBody ? { duplex: "half" } : {}),
      } as RequestInit);
    } catch (e) {
      return c.json({ error: `cliproxy unreachable: ${(e as Error).message}` }, 502);
    }
    const out = new Headers(res.headers);
    out.delete("content-encoding");
    out.delete("content-length");
    return new Response(res.body, { status: res.status, headers: out });
  });

  app.put("/api/proxy-context/:key", async (c) => {
    const key = c.req.param("key");
    // Valid keys = modelKey of proxy profiles (today gemini/openrouter). From agents.ts,
    // not hardcoded — a new proxy profile shows up here by itself.
    const known = AGENT_IDS.map((id) => AGENTS[id].modelKey).filter((k): k is string => !!k);
    if (!known.includes(key)) return c.json({ error: `unknown profile "${key}"` }, 400);
    const body = (await c.req.json().catch(() => null)) as { tokens?: unknown } | null;
    // null = delete the override (back to automatic). Neither a missing field nor a non-number passes —
    // silent coercion would store a window nobody entered.
    const t = body?.tokens;
    if (t !== null && !(typeof t === "number" && Number.isInteger(t) && t > 0))
      return c.json({ error: "tokens must be a positive integer or null" }, 400);
    try {
      const cfg = d.configRepo.read();
      const ctx = { ...(cfg.settings.proxyContext ?? {}) };
      if (t === null) delete ctx[key]; else ctx[key] = t;
      await d.configRepo.write(validateConfig({ ...cfg, settings: { ...cfg.settings, proxyContext: ctx } }));
      d.onConfigWritten?.();
      return c.body(null, 204);
    } catch (e) { return c.json({ error: (e as Error).message }, 400); }
  });

  // Manual quota re-measurement. After an error the poller waits (see accountPoller.errorBackoffMs) and
  // the dashboard shows the old reading until then — this is the way to force a measurement
  // NOW, regardless of backoff. It works on a disabled account too: before you return it to rotation, you want
  // to see how much is left on it. The response is the new view of the account directly, so the UI does not have to
  // pull the whole /api/accounts right afterwards.
  app.post("/api/accounts/:id/refresh", async (c) => {
    const acc = needAccounts(); if (!acc) return c.json({ error: "account pool is not configured" }, 503);
    const id = c.req.param("id");
    if (!getAccount(d.db, id)) return c.json({ error: "unknown account" }, 404);
    // `pollAccount` DOES NOT THROW errors — it writes them into account_usage. 200 therefore means
    // "measured", not "succeeded": the result (including a possible `error`) is in the body.
    await acc.refresh(id);
    const view = buildAccountViews(d.db, Date.now(), acc.leaseMaxAgeMs()).find((v) => v.id === id) ?? null;
    return c.json({ account: view });
  });

  app.post("/api/accounts/:id/disable", async (c) => {
    const acc = needAccounts(); if (!acc) return c.json({ error: "account pool is not configured" }, 503);
    // This endpoint is the only manual switch for a permanently failing account (see
    // toCandidates/permanentlyUnmeasured) — a missing/invalid body MUST NOT be silently
    // evaluated as `disabled: false`, otherwise a broken request would accidentally TURN THE ACCOUNT ON
    // back into rotation instead of removing it.
    const b = (await c.req.json().catch(() => null)) as { disabled?: unknown } | null;
    if (typeof b?.disabled !== "boolean") return c.json({ error: "disabled must be a boolean" }, 400);
    const id = c.req.param("id");
    if (!getAccount(d.db, id)) return c.json({ error: "unknown account" }, 404);
    setAccountDisabled(d.db, id, b.disabled ? 1 : 0);
    logEvent(d.db, null, "account_disabled", { id, disabled: b.disabled });
    return c.body(null, 204);
  });

  // One removal at a time: another one's switches may be moving sessions onto the account this one would wipe.
  let removing = false;
  // Profile first, row after it: if the profile could be neither deleted nor
  // emptied, the row stays and it can be retried — an account never disappears from the UI
  // before its refresh token dies on disk (see removeProfile).
  //
  // The response is 200 with `removal`, not a bare 204: the usual result on a full devbox is
  // `purged` (the volume is held by the mounts of all sessions) and the operator MUST read that —
  // the empty `claude-acct-<id>` shell remains to be deleted after recreating sessions.
  //
  // Running sessions are switched to another account first. When one cannot be, 409 names it and the account stays.
  app.delete("/api/accounts/:id", async (c) => {
    noIdleTimeout(c); // the switched sessions restart, which may take minutes
    const acc = needAccounts(); if (!acc) return c.json({ error: "account pool is not configured" }, 503);
    const id = c.req.param("id");
    const row = getAccount(d.db, id);
    if (!row) return c.json({ error: "unknown account" }, 404);
    if (removing) return c.json({ error: "another account is being removed, try again when it is done" }, 409);
    removing = true;
    try {
      const v = await acc.vacate(id);
      if (!v.ok) {
        const moved = v.moved.length ? ` Already switched: ${v.moved.map((m) => m.sessionId).join(", ")}.` : "";
        return c.json({
          error: `The account was not removed, sessions run on it: ${v.blocked.map((b) => `${b.sessionId} (${b.reason})`).join("; ")}.${moved}`,
          blocked: v.blocked, moved: v.moved,
        }, 409);
      }
      let removal: ProfileRemoval;
      try { removal = await removeProfile(acc.profiles, id); }
      catch (e) {
        setAccountDisabled(d.db, id, row.disabled);   // vacate took it out of the pool; the account stays
        return c.json({ error: (e as Error).message }, 502);
      }
      deleteAccount(d.db, id);
      logEvent(d.db, null, "account_removed", { id, removal, moved: v.moved });
      return c.json({ removal, leftoverVolume: removal === "purged" ? profileVolume(id) : null, moved: v.moved });
    } finally { removing = false; }
  });

  // Static dashboard serving. MUST stay last so it never shadows /api or /v1 routes.
  const files = d.dashboardDir ? new StaticFiles(d.dashboardDir) : null;
  app.get("/*", async (c) => {
    const reqPath = new URL(c.req.url).pathname;
    if (reqPath.startsWith("/api/") || reqPath.startsWith("/v1/")) return c.json({ error: "not found" }, 404);
    if (!files) return c.text("dashboard not built", 503);
    const res = await files.serve(reqPath, c.req.header("accept-encoding") ?? null, c.req.header("if-none-match") ?? null);
    // `null` = the file is not there. This used to fall through to `200` with a text body, so
    // a dynamic import of a missing chunk (old hash after a deploy) got text instead of
    // a module and failed with an incomprehensible MIME error. 404 is the honest answer.
    return res ?? c.text("not found", 404);
  });

  return app;
}
