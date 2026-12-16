import { loadRemoteRoute, inspectRemoteContainer, prepareRemoteWorkspace, restoreExactSession, retainRemoteWorkspace, type RemoteRoute } from "../../infra/codex-remote/restoreSession";
import { archiveChats, archiveStamp } from "./chatArchive";
import { archiveThreadImages, removeThreadImages } from "./threadImages";
import { clearEndedKeptWorktree, clearOtherEndedKeptWorktree, endedAlready, getEnded, HANDOFF_TRANSCRIPT, recordEnded, toEnded, type EndedRow, type ResumeSeed } from "./endedSessions";
import { ContinueRefused, macContinuePlan, type MacContinuePlan } from "./macContinue";
import type { ContinueMode, EndedSession } from "../../shared/ended";
import { codexRemoteLaunchScope } from "./codexRemoteLaunch";
import type { Database } from "bun:sqlite";
import { chmodSync, existsSync, fchownSync, lchownSync, lstatSync, mkdirSync, realpathSync, rmSync, statSync } from "node:fs";
import { openDirNoFollow, withDir, writeFileAt, type DirHandle } from "./noFollowFs";
import { basename, dirname, join } from "node:path";
import { liveAgentPresent, staleAccountMounts } from "./accountMountRepair";
import { chatRuntimeBlock, specFor, tmuxRuntimeBlock, usesProxy, type Upstream } from "./agents";
import { parseProcTree, PS_TREE_CMD } from "./ccUpkeep";
import { insteadOfEnv } from "./gitProxy";
import { dindCleanupPlan, dindEnsurePlan, dindName, dindNetwork, dindNetworkCreate, dindSubnetCandidates, dockerHostFor } from "./dind";
import { BRIDGE_SECRET_ENV, newBridgeSecret } from "../../image/agent-bridge/src/binding";
import type { DevConfig, Settings } from "./config";
import { deleteGitStat, deleteSession, getRepoAgent, setBridgeSecret, getSession, insertSession, listSessions, logEvent, macPortBase, releaseLeasesForSession, setAutoEnd, setMacLocalWorktree, setMacSessionSecret, setRepoAgent, setSessionAgent, setSessionBare, setSessionBranch, updateSession, type AgentName, type SessionRow, type SessionRuntime } from "./db";
import { deleteEndInFlight, putEndInFlight } from "./endsInFlight";
import { containerEnv, containerMountDestinations, containerState, execInContainer, removeContainer, runContainer, startContainer, stopContainer, type RunOpts } from "./docker";
import { inspectCanonicalWorkspace, removeStoppedWorkspaceContainer, type CanonicalWorkspaceContainer } from "./canonicalWorkspace";
import { adoptWorktree, adoptedInto, agentOwnedDir, releaseAdoptedRegistrations, archiveBranch, cloneBare, cloneRepo, conflictPrompt, type CloneProgress, createSessionBare, defaultBranch, ensureWorktree, fetchBackBranches, fetchBare, pullWithRebase, removeWorktree, sh, trackRemote, worktreeBranch, type PullResult } from "./git";
import { agentChownArgv } from "./agentRepos";
import { contextLengthCached } from "./openrouterModels";
import { allocatePortBase } from "./ports";
import { barePath, isBareLayout, workspacePath } from "./tree";
import { prodKeyMounts, type Access, type Catalog } from "./prodDb";
import { recoverManagedSession } from "./recovery";
import { assertNotMac, isMacSession, vpsOnly } from "./macGate";
import { revokeSessionShares } from "./shares";
import { randomBytes } from "node:crypto";
import type { MacAgent, MacStartResult } from "../../shared/macHost";
import { ListenerError } from "./listener";
import { MacUnavailableError, type MacOps } from "./macHost";

export const DEFAULT_CONTROL_ROOT = "/var/lib/devd/sessions";
export const DEFAULT_DEVD_URL = "http://host.docker.internal:4300";
export const DEFAULT_CLIPROXY_URL = "http://host.docker.internal:8317";
/** OpenRouter serves the Anthropic protocol under this root. Claude Code appends
 *  `/v1/messages` itself, which is why `/v1` is DELIBERATELY not here — with it,
 *  requests would go to /v1/v1/messages, i.e. a 404 on every request. */
export const DEFAULT_OPENROUTER_URL = "https://openrouter.ai/api";

/** Resource attributes for the OTel exporter in the container.
 *  `repo` is deliberately here next to `project`: metrics must be attributable even after
 *  the session ends and its row disappears from the `sessions` table. While the repo was looked up
 *  via a join, ALL ended sessions fell into a single "—".
 *  `devbox.host` distinguishes work done in the devbox from work on the mac — the mac sends into the same
 *  pipe with host=mac. */
export function otelResourceAttributes(sessionId: string, project: string, repo: string): string {
  return `devbox.session.id=${sessionId},project=${project},repo=${repo},devbox.host=devbox`;
}

/** Same as otelResourceAttributes for a Mac session. The attribute list is comma-separated and
 *  unquoted, so a comma in the account label (an org name) would split it; it becomes a space. */
export function macOtelResourceAttributes(id: string, project: string, repo: string, accountLabel: string | null): string {
  const account = accountLabel === null ? "" : `,devbox.account=${accountLabel.replaceAll(",", " ")}`;
  return `devbox.session.id=${id},project=${project},repo=${repo},devbox.host=mac${account}`;
}

export class ExternalStartError extends Error {
  constructor(message: string, public kind: "unknown" | "not-running") { super(message); }
}

/** The largest first prompt POST /api/sessions accepts, in UTF-8 bytes; larger is refused with 413, never truncated.
 *  A tmux prompt becomes one argv word of the agent CLI (Linux caps one at 128 KiB, MAX_ARG_STRLEN), and devd's own
 *  pull-conflict task can precede it in the same word: half of that is left for the conflict text. */
export const MAX_FIRST_PROMPT_BYTES = 64_000;

/** A first prompt that would not reach the agent: refused before anything changes (POST /api/sessions answers 409). */
/** The handoff transcript's name in the control dir (/run/devd), endedSessions.ts HANDOFF_TRANSCRIPT. */
const HANDOFF_FILE = basename(HANDOFF_TRANSCRIPT);

export class FirstPromptRefused extends Error {
  constructor(message: string) { super(message); this.name = "FirstPromptRefused"; }
}

/** Why a tmux first prompt (the prompt file, read once by agent-launch when the agent starts) cannot reach the session
 *  open() resolved to, or null. A running container's agent already started, so the file would wait for some later
 *  restart; a chat session takes its first prompt through the bridge link instead (POST /api/sessions routes it there). */
export function firstPromptRefusal(existing: SessionRow | null | undefined, runtime: SessionRuntime | undefined, containerState: string, recoveryJournal: boolean): string | null {
  if ((existing ? storedRuntime(existing) : (runtime ?? "tmux")) !== "tmux") return "a chat session takes its first prompt through the bridge, not the prompt file";
  if (existing && containerState === "running") return `${existing.id} is already running, so a first prompt would not reach its agent: open it without one, or create another session`;
  // A recovery launch skips the prompt file (agent-launch: DEVD_RECOVERY_LAUNCH), which would then fire later in
  // another agent window of the session.
  if (existing && recoveryJournal) return `${existing.id} is waiting to be restored from its recovery journal, so a first prompt would not reach its agent: open it without one, or create another session`;
  return null;
}

export class RestartError extends Error {
  constructor(message: string, public kind: "unknown" | "not-solo" | "not-stopped") { super(message); }
}

export interface SessionDeps {
  db: Database; cfg: DevConfig; root: string; image: string;
  bindIp?: string; extraMounts?: string[]; cmd?: string[]; now?: () => number;
  /** Monotonic ms for open()'s step times (tests); default `performance.now()`. */
  monoNow?: () => number;
  controlRoot?: string; devdUrl?: string;
  /** Time zone of the containers. Without it they would run in UTC, i.e. differently from the host. */
  tz?: string;
  /** Whether the host runs the storage guard (infra/storage-guard); sessions then get
   *  DEVBOX_STORAGE_GUARD=1 and the in-container git/docker wrapper enforces budgets. */
  storageGuard?: () => boolean;
  ghConfigDir?: string; giteaTokensPath?: string;
  /** Issues a dummy git token for the session. Without it the shared file with the
   *  real tokens is mounted (the state before phase 2). */
  issuePlaceholder?: (session: string, instance: string) => string;
  giteaInstances?: () => { name: string; url: string }[];
  /** Invalidates the session's dummies when the session ends. */
  revokePlaceholder?: (session: string) => void;
  /** Kills the session's host ssh-agent (sshAgent.ts) when the session ends. Grant reapers only
   *  cover expiring grants, so without this a permanent grant's agent (decrypted key in RAM)
   *  would outlive the session forever. */
  killSshAgent?: (session: string) => Promise<void>;
  /** Drops the chat session's bridge link and closes its thread store. Runs inside the session lock: at the
   *  start of stop(), and in end() right before the archive, so no handle is open when end() archives
   *  `_threads/<id>.sqlite`. */
  releaseThread?: (session: string, ended?: boolean) => void;
  /** Sidecar with its own docker daemon instead of the host socket. Opt-in. */
  dind?: boolean;
  /** Is the session shared or tainted (shareTaint.ts) RIGHT NOW, relative to the container that
   *  exists? Such sessions do not get a dind sidecar (a privileged daemon = root on the
   *  host for the terminal guest, final review C2). Error = fail-closed (treated as yes). */
  shareRestricted?: (session: string) => Promise<boolean>;
  // Per-repo git auth env keyed by clone URL (see giteaAuthEnv): host git has no
  // gitea credential helper, so clone/pull of a private gitea repo would otherwise fail.
  credentials?: (url: string) => Record<string, string> | Promise<Record<string, string>>;
  notify?: (title: string, message: string) => void;
  // Account profile mounts. A FUNCTION, not an array: accounts are added while devd runs, so the list
  // must be computed when the container is created, not once at startup.
  accountMounts?: () => string[];
  prodCatalog?: Catalog; prodDbAccess?: Record<string, Access>; prodKeyPath?: (key: string) => string | Promise<string>;
  /** Key for the proxy. A FUNCTION, not a value: the vault is unlocked while devd runs, so it
   *  must be read when the container is created, not once at startup. */
  cliproxyKey?: () => string | null;
  /** Key for OpenRouter. A FUNCTION again: the file can be overwritten from the dashboard while devd runs,
   *  so a value captured at startup would lie after the key is replaced. */
  openrouterKey?: () => string | null;
  /** Fresh settings from disk. A FUNCTION, not a value: `cfg` is a snapshot from the moment
   *  devd started, but the model of the proxy profile changes from the dashboard at runtime. Whoever reads
   *  from the snapshot assembles a container environment that has long been invalid on disk. */
  settings?: () => Settings;
  /** Keys of currently running operations, SHARED with accountSwitch/agentSwitch (index.ts
   *  `accountSwitchInFlight`). Without sharing, lifecycle and an account switch could
   *  restart the same container at once. Tests supply their own Set. */
  inFlight?: Set<string>;
  /** Offsite backup of the session before its container is deleted (storageGuard.ts). It can take
   *  tens of minutes — End must wait for it, otherwise the storage guard refuses `docker rm`. */
  preserveForEnd?: (container: string) => Promise<void>;
  /** The last read of a tmux session's transcript mirror while its container still runs (TranscriptMirror.finalRefresh;
   *  a Mac session: before the Mac ends it): end() archives the mirror as the ended session's transcript. `truncated`:
   *  the read stopped short. Never throws. */
  finalizeTranscript?: (s: SessionRow) => Promise<{ truncated: boolean }>;
  /** The read after the backup stopped the container (TranscriptMirror.finalTail): the pinned conversation to its end,
   *  from the host (a Mac session: after the Mac ended it, through the listener). null: nothing to add to the live
   *  read. `threadNote`: why the conversation the session ended on is not known (several, none pinned). Never throws. */
  finalizeTail?: (s: SessionRow) => Promise<{ truncated: boolean; threadNote?: string } | null>;
  /** An ended session's transcript was kept (endedSessions.ts): the inbox lists it (SSE `inbox-ended`). */
  onEnded?: (e: EndedSession) => void;
  /** Sessions run by the Mac listener (macHost.ts). Without it openMac refuses. */
  mac?: MacOps;
}

/** A new session on the Mac: a devbox repo (cloned onto the Mac on first use), a local-only project folder, or an ended
 *  Mac session continued in its repo on its branch (POST /api/ended/:id/continue, macContinue.ts).
 *  `cloneUrl` is resolved before the open (POST /api/sessions), never guessed here. */
export interface MacOpenRequest {
  source: { kind: "devbox"; folder: string; project: string; repo: string; cloneUrl: string } | { kind: "local"; path: string } | { kind: "ended"; row: EndedRow };
  agent: MacAgent; prompt?: string; requestId?: string;
}

/** How a Mac continue started: resume or handoff and why (MacContinuePlan), and where the listener ran it. */
export interface MacContinued { mode: ContinueMode; reason: string | null; source: NonNullable<MacStartResult["continued"]> }

/** Chat sessions share Codex threads, history and sqlite across accounts through one volume; tmux sessions keep
 *  their per-account volumes untouched. */
export function codexV2Mounts(runtime: SessionRuntime): string[] {
  return runtime === "chat" ? ["codex-v2-shared:/home/dev/.codex-v2"] : [];
}

// Read-only bind mounts that give the container git credentials: the host's gh
// config (for github.com, via `gh auth setup-git`) and a token file materialized
// from secrets.giteaTokens (consumed by image/git-credential-devbox).
/** Contents of `gitea-tokens.json` for the CONTAINER: the key is the devd host (git now goes there via
 *  `insteadOf`), the value a dummy. The real token never reaches the container.
 *  One dummy per session is enough — the proxy recognizes the instance from the path `/git/<instance>/`. */
export function sessionGitTokens(
  instances: { name: string; url: string }[],
  session: string,
  issue: (session: string, instance: string) => string,
  devdUrl: string,
): Record<string, string> {
  if (!instances.length) return {};
  let host: string;
  // A broken URL must not take down the whole session — better no git credentials than a crash.
  try { host = new URL(devdUrl).host; } catch { return {}; }
  if (!host) return {};
  return { [host]: issue(session, instances[0]!.name) };
}

export function credentialMounts(ghConfigDir?: string, giteaTokensPath?: string): string[] {
  const m: string[] = [];
  if (ghConfigDir) m.push(`${ghConfigDir}:/home/dev/.config/gh:ro`);
  if (giteaTokensPath) m.push(`${giteaTokensPath}:/run/devbox-git/gitea-tokens.json:ro`);
  return m;
}

/** The runtime of a row read from the DB (always set there; optional in the type only for insert literals). */
export function storedRuntime(s: SessionRow): SessionRuntime {
  if (!s.runtime) throw new Error(`session ${s.id} has no runtime`);
  return s.runtime;
}

// Which agent will run: explicit choice (picker, API) → the remembered choice for the repo
// (repo_prefs) → claude. Pure, so it can be tested without docker.
export function resolveAgent(explicit: AgentName | undefined, remembered: AgentName | null | undefined): AgentName {
  return explicit ?? remembered ?? "claude";
}

/** Must the container be rebuilt because of the agent? It compares REALITY — the container's
 *  baked-in DEVD_AGENT — not the DB record: after a live agent swap (agentSwitch.ts) the
 *  DB carries the new profile, but the container has the old one baked in, so `docker start` would
 *  silently return the session to the old agent. The DB serves only as a fallback when the env cannot be read
 *  (container missing, inspect failed, a prehistoric container without DEVD_AGENT). */
export function bakedAgentStale(baked: string | undefined, dbAgent: string | null | undefined, resolved: AgentName): boolean {
  return (baked ?? dbAgent ?? "claude") !== resolved;
}

/** Env for profiles running through the proxy; an empty object for native profiles.
 *  A locked vault MUST NOT prevent the container from being created — a session without a key is
 *  fine, a session without a container is not. The missing key is reported later by
 *  agent-launch, loudly and clearly (see Task 13). */
/** Which key source belongs to which upstream. A separate function so it can be verified without
 *  docker — otherwise swapped sources only show up as a 401 on the first request inside cc.
 *  `?? null` unifies "dep not wired" (undefined) and "no key" (null) into one
 *  value; nobody needs to distinguish them, both end with the same message from agent-launch. */
/** Settings the container environment is assembled from. Without a wired reader, and also with an
 *  unreadable config, it falls back to the startup snapshot — a stale value is still better
 *  than a session that never gets created because of the config. */
export function sessionSettings(d: Pick<SessionDeps, "cfg" | "settings">): Settings {
  try { return d.settings?.() ?? d.cfg.settings; }
  catch (e) { console.error("fresh config unavailable, using the startup snapshot:", (e as Error).message); return d.cfg.settings; }
}

export function upstreamKey(d: Pick<SessionDeps, "cliproxyKey" | "openrouterKey">): (u: Upstream) => string | null {
  return (u) => (u === "openrouter" ? d.openrouterKey?.() : d.cliproxyKey?.()) ?? null;
}

/** Default window for cliproxy models (e.g. the Gemini models): the public catalog has no windows
 *  for them, and cc's assumed 200k made them compact over and over (with ~120k of MCP tools
 *  at baseline, immediately). User decision 2026-08-22: rather 1M with the risk that a model
 *  with a smaller real window hits an API error instead of compacting (handled by a manual /compact),
 *  than a guaranteed endless compact. */
export const CLIPROXY_DEFAULT_CTX = 1_000_000;

/** Valid manual window override from the dashboard (settings.proxyContext), otherwise null.
 *  Nonsense values (0, negative, NaN) behave as if they were not in the config. */
export function contextOverride(settings: Settings, modelKey: string): number | null {
  const v = settings.proxyContext?.[modelKey];
  return typeof v === "number" && Number.isFinite(v) && v > 0 ? v : null;
}

/** Context window for a proxy profile: the manual override from the dashboard beats everything;
 *  without it, OpenRouter has a public catalog (lookup, cache see openrouterModels.ts)
 *  and cliproxy gets CLIPROXY_DEFAULT_CTX. Native profile null — cc knows its models
 *  including their windows and the env would only lie to it. */
export async function agentContextTokens(agent: AgentName, settings: Settings, lookup: (model: string) => Promise<number | null>): Promise<number | null> {
  if (!usesProxy(agent)) return null;
  const spec = specFor(agent);
  const manual = contextOverride(settings, spec.modelKey!);
  if (manual !== null) return manual;
  if (spec.upstream === "cliproxy") return CLIPROXY_DEFAULT_CTX;
  const model = settings.proxyModels?.[spec.modelKey!];
  if (!model) return null;
  return lookup(model);
}

/** All DEVD_* names that proxyEnv() can emit — they live RIGHT NEXT TO the emitter,
 *  so a new key cannot be added without extending the list (guarded by proxyEnv.test.ts).
 *  An agent swap (agentSwitch.ts) uses the list to clear the old profile's values
 *  from the pane shell and from the tmux env — a key outside the list would silently survive the switch. */
export const PROXY_ENV_KEYS = [
  "DEVD_AGENT_MODEL", "DEVD_UPSTREAM_URL", "DEVD_UPSTREAM_KEY", "DEVD_AGENT_CTX",
  "DEVD_CLIPROXY_URL", "DEVD_CLIPROXY_KEY",
] as const;

export function proxyEnv(agent: AgentName, settings: Settings, key: (u: Upstream) => string | null, ctx?: number | null): Record<string, string> {
  if (!usesProxy(agent)) return {};
  const spec = specFor(agent);
  const modelKey = spec.modelKey!;    // usesProxy() above guarantees it is here
  const upstream = spec.upstream!;    // and agents.test.ts that a proxy profile has this too
  const url = upstream === "openrouter"
    ? DEFAULT_OPENROUTER_URL
    : settings.cliproxyUrl ?? DEFAULT_CLIPROXY_URL;
  let apiKey = "";
  try { apiKey = key(upstream) ?? ""; }
  catch (e) { console.error(`key for upstream ${upstream} unavailable:`, (e as Error).message); }
  return {
    DEVD_AGENT_MODEL: settings.proxyModels?.[modelKey] ?? "",
    DEVD_UPSTREAM_URL: url,
    DEVD_UPSTREAM_KEY: apiKey,
    // The model's context window (OpenRouter /v1/models). Without it cc assumes 200k for an unknown model
    // and keeps compacting. Inert name: it is translated to CLAUDE_CODE_MAX_CONTEXT_TOKENS
    // only by agent-launch in the proxy branch, so the active ANTHROPIC_* name does not leak
    // into another profile started alongside in the same container. An unknown window omits the key
    // (not empty): proxyEnvStale compares only keys present in fresh, so a lookup outage
    // does not cause a recreate — and a later success, conversely, quietly heals the container.
    ...(typeof ctx === "number" ? { DEVD_AGENT_CTX: String(ctx) } : {}),
    // Old names with the same value. A devd deploy does NOT recreate containers and
    // `agent-launch.sh` is baked into the image, so until the image is rebuilt and the
    // containers are recreated, a running cliproxy profile still reads these names.
    // Once both have happened, this pair can go.
    DEVD_CLIPROXY_URL: url,
    DEVD_CLIPROXY_KEY: apiKey,
  };
}

/** Id for a new session in the given repo. The first keeps today's form (`dev-<project>-<repo>`),
 *  so running sessions on the VPS do not have to be renumbered — they carry it in the event history,
 *  metrics and the container name. Further ones get the lowest free `n ≥ 2`.
 *
 *  The number is searched from the bottom, so a gap left by an ended session gets filled. Without that the numbers
 *  would keep climbing and nothing would ever compact them. */
export function nextSessionId(db: Database, project: string, repo: string, leftover: (id: string) => boolean = () => false): string {
  // `leftover`: an ended session left its working directory behind (end() keeps it for restoring
  // the native conversation). A new session would settle into it along with foreign files and a branch —
  // such a number is skipped until the directory disappears.
  const free = (id: string) => !getSession(db, id) && !leftover(id);
  const base = `dev-${project}-${repo}`;
  if (free(base)) return base;
  for (let n = 2; n < 100; n++) {
    if (free(`${base}-${n}`)) return `${base}-${n}`;
  }
  throw new Error(`Too many sessions for ${project}/${repo}`);
}

/** The session `open()` WITHOUT `fresh` should attach to — i.e. "give me the one that exists for this
 *  repo". `null` = there is none and the caller creates a new one.
 *
 *  The lookup is by columns (project, repo), not by the base id: that was silent and
 *  wrong. When the row `dev-<project>-<repo>` was missing (the session ended, `end()` deletes it),
 *  `nextSessionId` returned it as free and "attach" created a NEW container next to the
 *  running `-2`; when it was stopped, it was revived instead of the running one.
 *
 *  The order is DETERMINISTIC, so `dev <repo>` does not do something different each time:
 *  1. running before stopped — the user was answering a question about a RUNNING session,
 *  2. on a tie, the lowest ordinal (base, then `-2`, `-3`).
 *
 *  The ordinal is read from the rest of the id after the KNOWN base (empty = 1), not by guessing a number from the end
 *  of the string — `dev-portal-web-2` is otherwise indistinguishably the second session of repo `web` and the first
 *  session of repo `web-2`. The column filter knows the base, so the rest is unambiguous.
 *  The key (project, repo) is the same one `nextSessionId` numbers by (the folder is not in the id). */
export function existingSessionId(db: Database, project: string, repo: string, accept: (s: SessionRow) => boolean = () => true): string | null {
  const base = `dev-${project}-${repo}`;
  const ordinal = (id: string) => {
    if (!id.startsWith(base)) return Number.MAX_SAFE_INTEGER;   // foreign id form → last
    const rest = id.slice(base.length);
    return rest === "" ? 1 : Number(rest.slice(1)) || Number.MAX_SAFE_INTEGER;
  };
  const rows = listSessions(db)
    .filter((s) => s.project === project && s.repo === repo && accept(s))
    .sort((a, b) =>
      (a.status === "running" ? 0 : 1) - (b.status === "running" ? 0 : 1)
      || ordinal(a.id) - ordinal(b.id));
  return rows[0]?.id ?? null;
}

/** The existing session `open` joins among the `runtimes` it may join: a running one first (in runtime order), so a
 *  repo never gets a second container next to a live session (S6-R17); else the first runtime in order that has
 *  one, picked by existingSessionId. */
export function joinableSessionId(db: Database, project: string, repo: string, runtimes: SessionRuntime[]): string | null {
  const pick = (runtime: SessionRuntime, runningOnly: boolean) => existingSessionId(db, project, repo, (s) =>
    !isMacSession(s) && storedRuntime(s) === runtime && (!runningOnly || s.status === "running"));
  for (const runningOnly of [true, false]) {
    for (const runtime of runtimes) {
      const id = pick(runtime, runningOnly);
      if (id) return id;
    }
  }
  return null;
}

/** Session worktree. Deliberately outside the repo tree: inside it would get mixed into the working
 *  directory as unversioned clutter. */
export function sessionWorktreePath(root: string, id: string): string {
  return join(root, "_sessions", id);
}

/** Branch for the session. `null` = the first session in the repo, it takes the default branch.
 *  Further ones get their own, because git does not allow the same branch to be checked out in two
 *  worktrees. The name is determined ONCE, at creation, and is fixed.
 *
 *  "Is this the first session?" is DELIBERATELY not guessed from the id form — it is ambiguous:
 *  `dev-portal-web-2` can be the second session of repo `web` or the first session of repo
 *  `web-2`. The decision is made by `isFirst`, which the caller determines from the DB by columns
 *  (project, repo). If it were read from the string, the first session of repo
 *  `web-2` would get a branch instead of the default — silently.
 *
 *  The rest of the id after the known base is then used in the branch name only to make it
 *  unique and deterministic; it has no effect on the null/non-null decision. */
export function sessionBranch(project: string, repo: string, id: string, isFirst: boolean): string | null {
  if (isFirst) return null;
  const base = `dev-${project}-${repo}`;
  // Base id form, and yet not the first session: the repo's first session ended, but another
  // is still running, so `nextSessionId` handed out the bare form again. One is permanently free
  // for this case — `nextSessionId` numbers from two, so `session/<repo>-1` cannot
  // belong to anyone else. Without this the whole id would yield `session/app-dev-p-app`.
  const suffix = id === base ? "1" : id.startsWith(`${base}-`) ? id.slice(base.length + 1) : id;
  return `session/${repo}-${suffix}`;
}

/** A Mac worktree's branch is named after the worktree, so two projects over the same Mac folder (whose worktree
 *  names macWorktreeName keeps apart) never get the same branch. It is always a new branch, even for the repo's first
 *  session: the checkout the owner works in sits on the default branch and git refuses to check it out twice. */
export function macSessionBranch(worktreeName: string): string {
  return `session/${worktreeName}`;
}

/** Both names a Mac session could take are held on the Mac (POST /api/sessions answers 409). */
export class MacNameTakenError extends Error {
  readonly status = 409;
  readonly code = "worktree-taken";
  constructor(message: string) { super(message); this.name = "MacNameTakenError"; }
}

/** `.devbox-worktrees/<name>`: `<repo>-<n>`, `<n>` as in the VPS branch (the bare id gets `1`, which `nextSessionId`
 *  never hands out otherwise). When another Mac session or a kept worktree (`taken`, any project) already holds that
 *  name, the project is inserted: `<repo>-<project>-<n>`. Both taken = refused, never a silent third name.
 *  A `local` source (project `mac`) always takes `<repo>-mac-<n>`: its numbering is its own, so the plain name would
 *  be the branch of a VPS session of the same origin. */
export function macWorktreeName(project: string, repo: string, id: string, taken: ReadonlySet<string>, local: boolean): string {
  const n = sessionBranch(project, repo, id, false)!.slice(`session/${repo}-`.length);
  if (local) {
    const name = `${repo}-mac-${n}`;
    if (taken.has(name)) throw new MacNameTakenError(`worktree name ${name} is taken`);
    return name;
  }
  const plain = `${repo}-${n}`;
  if (!taken.has(plain)) return plain;
  const withProject = `${repo}-${project}-${n}`;
  if (!taken.has(withProject)) return withProject;
  throw new MacNameTakenError(`worktree name ${plain} is taken (and so is ${withProject})`);
}

/** A Mac start whose outcome is unknown (no answer) and whose cleanup end got no answer either: the row is kept,
 *  stopped. The Mac is unreachable, so it answers like an offline Mac (503 mac-offline). */
export class MacStartKeptError extends Error {
  readonly status = 503;
  readonly code = "mac-offline";
  constructor(message: string) { super(message); this.name = "MacStartKeptError"; }
}

/** Branch the session worktree returns to. An existing session carries its branch in its row
 *  (`recorded`) and that wins: `isFirst` holds only at the moment of creation — on reopen the
 *  siblings that caused the session to get `session/<repo>-1` may have ended, and a re-derived
 *  branch would then come out as the default (an incident on 2026-10-05). */
export function restoreBranch(recorded: string | null | undefined, project: string, repo: string, id: string, isFirst: boolean): string | null {
  return recorded ?? sessionBranch(project, repo, id, isFirst);
}

/** Mounts without which git in a worktree session is dead. Both deliberately at the SAME
 *  absolute path as on the host:
 *  1. Bare clone — `.git` in the worktree is not a directory but a file with the absolute host
 *     path `gitdir: <bare>/worktrees/<id>`. Without this mount that path does not exist inside the
 *     container and EVERY git command ends with "not a git repository".
 *  2. The worktree also under its host path (next to `/workspace`) — otherwise the session
 *     in its own container looks "prunable" (its directory is not there under the recorded path)
 *     and `git worktree prune` unregisters its own working tree.
 *  Both verified by experiment in a container, not by guesswork. DO NOT SIMPLIFY to a single mount or to
 *  a different target path: either would make the record in `.git` diverge from reality.
 *
 *  Residual risk, knowingly accepted: an explicit `git worktree prune` inside one session
 *  unregisters the worktrees of the OTHER sessions of the same repo (their paths are not mounted
 *  in this container). `git gc --auto` does not do that — it has a three-month expiry. A damaged
 *  registration is fixed by `git worktree repair <path>` in the bare clone; there is deliberately
 *  no self-repair logic here. */
export function worktreeMounts(bare: string, worktree: string): string[] {
  return [`${bare}:${bare}`, `${worktree}:${worktree}`];
}

/** Mounts of a session with its OWN bare clone (DEVBOX-182): its bare and worktree as above, the repo's
 *  objects READ-ONLY at their host path (the own bare's `objects/info/alternates` points there), and the
 *  repo's checkout-slot locks over the own bare's empty `devbox-checkout-slots`, so the storage guard's
 *  per-repo limit on parallel checkouts still spans every session of the repo. Nothing else of the
 *  repo's bare clone is visible: no container can plant hooks or config there for the other sessions. */
export function sessionBareMounts(main: string, own: string, worktree: string): string[] {
  return [
    ...worktreeMounts(own, worktree),
    `${join(main, "objects")}:${join(main, "objects")}:ro`,
    `${join(main, "devbox-checkout-slots")}:${join(own, "devbox-checkout-slots")}`,
  ];
}

/** The git a worktree session runs on: the repo's bare clone (`main`) and, for sessions created since
 *  DEVBOX-182, the session's own bare clone (`own`); `own === null` = an older session that is a worktree
 *  of `main` itself. */
export interface SessionGit { main: string; own: string | null }

export function sessionGit(root: string, s: Pick<SessionRow, "folder" | "project" | "repo" | "worktree" | "bare">): SessionGit | null {
  return s.worktree ? { main: barePath(root, s.folder, s.project, s.repo), own: s.bare ?? null } : null;
}

function gitMounts(git: SessionGit, ws: string): string[] {
  if (!git.own) return worktreeMounts(canonical(git.main), canonical(ws));
  // Docker would create a missing one empty and root-owned: git in the container would be dead.
  if (!existsSync(git.own)) throw new Error(`the session's own bare clone ${git.own} is missing — its branches lived only there`);
  const main = canonical(git.main);
  // Older sessions still mount the repo's bare clone rw, so their agents can replace these two with
  // symlinks — docker would then bind any host path into THIS container. Only the real directories go.
  // (Checked, not locked: such a container could still swap one between this check and `docker run`.
  // That window closes when the repo's last older session ends.)
  for (const name of ["objects", "devbox-checkout-slots"]) {
    const p = join(main, name);
    if (canonical(p) !== p) throw new Error(`${p} is not a plain directory of the repo's bare clone — refusing to mount it`);
  }
  return sessionBareMounts(main, canonical(git.own), canonical(ws));
}

/** The repo's checkout-slot directory must exist before docker bind-mounts it (docker would create
 *  it root-owned, and the agent could not take a lock in it). */
function ensureCheckoutSlots(main: string): void {
  const slots = join(main, "devbox-checkout-slots");
  if (existsSync(slots)) return;
  mkdirSync(slots);
  // lchown: an older session's agent could swap the fresh directory for a symlink to any host path.
  if (process.getuid?.() === 0) lchownSync(slots, 1000, 1000);
}

/** A path with symlinks resolved. Git records canonical paths into both the worktree and the bare
 *  clone, so the same ones must be mounted — otherwise the container cannot find them on its side.
 *  (`/srv/dev` on the VPS contains no symlink, temporary directories on the mac do: `/var` →
 *  `/private/var`. It has to work for both.) */
function canonical(p: string): string {
  try { return realpathSync(p); } catch { return p; }
}

/** An operation on the same session's container is already running. The API maps this to 409 `{ error, inProgress }`.
 *  `op` is the name of the running operation ("recreate", "open", …, "switch" = held by
 *  accountSwitch/agentSwitch, which do not write a name into the shared Set). */
export class SessionBusyError extends Error {
  constructor(public readonly key: string, public readonly op: string) {
    super(`${op} is already running on ${key}`);
    this.name = "SessionBusyError"; // otherwise it reports as "Error" in name-driven logging/serialization
  }
}

const openKey = (t: { folder: string; project: string; repo: string }) => `open:${t.folder}/${t.project}/${t.repo}`;
export const openLockKey = openKey;

/** What a running open() of the repo is doing right now — the CLI shows it in the spinner, so the initial
 *  clone of a large repo (minutes) does not look like a hang. In memory only, lives for the duration of open(). */
export interface OpenProgress {
  step: "clone" | "fetch" | "worktree" | "pull" | "container";
  /** git's own progress: `clone` while cloning, `git` while checking out the worktree. */
  clone?: CloneProgress;
  git?: CloneProgress;
  /** What the step is doing inside (container: ownership, docker sidecar, start). */
  detail?: string;
  /** The caller's own id for this open (POST /api/sessions `requestId`), so a client polling the repo's progress
   *  can tell its open from another one of the same repo. Absent when the caller sent none. */
  requestId?: string;
  /** When each step devd has entered so far started and ended, in order (a step devd skips has none). In ms of
   *  devd's monotonic clock (`performance.now()`): only differences between these values mean anything, never a
   *  date. Absent from a devd before the field. */
  phases?: OpenPhase[];
  /** devd's monotonic clock when this report was read, for the running step's elapsed time. */
  now?: number;
}

export interface OpenPhase<S extends string = OpenProgress["step"]> { step: S; startedAt: number; endedAt?: number }

/** Steps of a rebuild (recreate), reported like open()'s so the dashboard can show where a rebuild of
 *  several minutes is: `backup` = the old container is backed up offsite before docker may remove it
 *  (the long one), `adopt` = an older session moves onto its own bare clone, `container` = the new one starts. */
export type RebuildStep = "backup" | "adopt" | "container";
/** How a finished rebuild ended; `bare` = the session's own bare clone after it (null = still the shared one). */
export interface RebuildOutcome { ok: boolean; error?: string; bare?: string | null }
export interface RebuildProgress { phases: OpenPhase<RebuildStep>[]; now: number; outcome?: RebuildOutcome }
/** How long a finished rebuild's outcome stays readable: the dashboard may poll late, or be reopened. */
const REBUILD_OUTCOME_MS = 10 * 60_000;
interface RebuildEntry { phases: OpenPhases<RebuildStep>; outcome?: RebuildOutcome; endedAt?: number }

/** The start and end of each step of one open(), on a monotonic clock, so a wall-clock jump never makes a step
 *  negative or hours long. Entering a new step ends the previous one; repeated reports of the same step (git's
 *  percentages, the container's sub-steps) do not. */
export class OpenPhases<S extends string = OpenProgress["step"]> {
  private readonly list: OpenPhase<S>[] = [];
  constructor(private readonly clock: () => number) {}

  enter(step: S): void {
    const last = this.list.at(-1);
    if (last?.step === step && last.endedAt === undefined) return;
    const at = this.clock();
    if (last && last.endedAt === undefined) last.endedAt = at;
    this.list.push({ step, startedAt: at });
  }

  /** Ends the running step: open() has answered. */
  finish(): void {
    const last = this.list.at(-1);
    if (last && last.endedAt === undefined) last.endedAt = this.clock();
  }

  snapshot(): OpenPhase<S>[] { return this.list.map((p) => ({ ...p })); }
}

export class SessionManager {
  constructor(private d: SessionDeps) {}
  private now() { return this.d.now?.() ?? Date.now(); }
  /** Monotonic, for durations only (OpenPhases). */
  private mono() { return this.d.monoNow?.() ?? performance.now(); }

  /** Revokes the session's sharing — either because it is ending entirely (`end()`), or because
   *  its container is being replaced: the new tmux sessions inside have a different history, so
   *  the old token would lead nowhere. One helper for all these paths: `end()`,
   *  `recreate()`, `open()` (missing container, agent switch, stale proxy/
   *  mount), `restartSolo()`, and the recovery `create` callbacks (`recoverAfterRestart`,
   *  `resumeRemote`) — there it is a no-op if the session does not have a DB row yet.
   *  `stop()`/a plain `startContainer` without replacing the container does NOT belong here — sharing
   *  should survive an agent stop/restart. */
  private revokeShares(id: string): void {
    revokeSessionShares(this.d.db, id, this.now());
  }

  private readonly openProgress = new Map<string, OpenProgress>();
  private readonly openPhases = new Map<string, OpenPhases>();
  openProgressFor(t: { folder: string; project: string; repo: string }): OpenProgress | null {
    const p = this.openProgress.get(openKey(t));
    return p ? { ...p, now: this.mono() } : null;
  }

  private readonly rebuilds = new Map<string, RebuildEntry>();
  /** Where the session's rebuild is, or how the last one ended (for REBUILD_OUTCOME_MS); null = none. */
  rebuildProgressFor(id: string): RebuildProgress | null {
    const r = this.rebuilds.get(id);
    if (!r) return null;
    if (r.endedAt !== undefined && this.mono() - r.endedAt > REBUILD_OUTCOME_MS) { this.rebuilds.delete(id); return null; }
    return { phases: r.phases.snapshot(), now: this.mono(), ...(r.outcome ? { outcome: r.outcome } : {}) };
  }

  /** Starts a rebuild without waiting for it — it takes minutes (the offsite backup), longer than a request
   *  through the tunnel may last. Progress and outcome: rebuildProgressFor. false = one is already running.
   *  `onDone` runs after it finished either way. */
  startRebuild(id: string, onDone?: () => void): boolean {
    const running = this.rebuilds.get(id);
    if (running && running.endedAt === undefined) return false;
    const entry: RebuildEntry = { phases: new OpenPhases<RebuildStep>(() => this.mono()) };
    this.rebuilds.set(id, entry);
    void this.recreate(id, "manual", entry).catch((e) => {
      // Failed before its body ran (the session lock, an unknown id): the body records everything else.
      if (entry.endedAt === undefined) this.endRebuild(id, entry, { ok: false, error: (e as Error).message });
    }).finally(() => onDone?.());
    return true;
  }

  /** Records how a rebuild ended and forgets it REBUILD_OUTCOME_MS later — automatic rebuilds are never read. */
  private endRebuild(id: string, entry: RebuildEntry, outcome: RebuildOutcome): void {
    entry.outcome = outcome;
    entry.phases.finish();
    entry.endedAt = this.mono();
    setTimeout(() => { if (this.rebuilds.get(id) === entry) this.rebuilds.delete(id); }, REBUILD_OUTCOME_MS).unref?.();
  }

  private readonly ownInFlight = new Set<string>();
  private readonly opNames = new Map<string, string>();

  /** The host's docker wrapper lets `docker rm` of a session container through only once it is backed up offsite, and
   *  waits for that only 40 s, so replacing a container (a recreate, a reopen with a new env) timed out at 60 s while the
   *  backup ran on. The backup runs first with its own long cap, as for an end (storageGuard.ts). */
  private async preserveBeforeReplace(id: string, container: string): Promise<void> {
    try { await this.d.preserveForEnd?.(container); }
    catch (e) {
      // The backup stops the container before archiving: as after a failed end, the row must not keep saying
      // "running". Only a container docker reports as exited; reading it must not replace the backup's error.
      try { if (await containerState(container) === "exited") updateSession(this.d.db, id, { status: "stopped" }); }
      catch (inspectErr) { console.error(`after the failed backup of ${id}, reading its container failed:`, inspectErr); }
      throw new Error(`${id}: its old container must be backed up offsite before it is replaced, and that failed: ${(e as Error).message}`);
    }
  }

  isEnding(id: string): boolean { return this.opNames.get(id) === "end"; }

  /** True while `id` is held by locked() (open, end, stop, switch, …). */
  busy(id: string): boolean { return (this.d.inFlight ?? this.ownInFlight).has(id); }

  /** Lock on the keys for the duration of `fn`. It rejects, it does not queue: a second click should get
   *  "already running", not a fourth recreate in a row (decision in the spec §3.4). A key
   *  taken elsewhere (shared Set without a name) reports op "switch". `opNames` is
   *  per instance — the shared `Set` (`this.d.inFlight`) can hold a key taken by an
   *  entirely DIFFERENT `SessionManager`, which never wrote its operation name into this map,
   *  and then exactly that default "switch" is reported. */
  private async locked<T>(keys: string[], op: string, fn: () => Promise<T>): Promise<T> {
    const set = this.d.inFlight ?? this.ownInFlight;
    for (const k of keys) if (set.has(k)) throw new SessionBusyError(k, this.opNames.get(k) ?? "switch");
    for (const k of keys) { set.add(k); this.opNames.set(k, op); }
    try { return await fn(); }
    finally { for (const k of keys) { set.delete(k); this.opNames.delete(k); } }
  }

  /** Lock for operations outside the SessionManager (share create). Same semantics as
   *  locked(): the keys are taken synchronously, a second attempt gets SessionBusyError. */
  withLock<T>(keys: string[], op: string, fn: () => Promise<T>): Promise<T> { return this.locked(keys, op, fn); }

  private controlDir(id: string) {
    return join(this.d.controlRoot ?? DEFAULT_CONTROL_ROOT, id);
  }

  /** The control dir as a real directory owned by devd itself. Its parent (controlRoot) is not
   *  agent-writable and the dir is the container's mount root, so the agent cannot swap it — this
   *  check makes that assumption explicit before root writes or chmods it. */
  private ensureControlDir(id: string): string {
    const dir = this.controlDir(id);
    mkdirSync(dir, { recursive: true });
    const st = lstatSync(dir);
    if (!st.isDirectory() || st.uid !== process.getuid?.()) throw new Error(`control dir ${dir} is not a directory owned by devd`);
    return dir;
  }

  /** Durable stop intent for the container's recovery helper. `recovery/` belongs to the container
   *  user (the helper writes its journal there), so the agent can replace it with a symlink: it is
   *  opened without following links, a planted link is removed (logged) and the dir recreated, and
   *  the marker is written as a new file (noFollowFs.ts). */
  private markManualStop(id: string): void {
    const dir = this.ensureControlDir(id);
    const open = () => openDirNoFollow(dir, ["recovery"], true);
    let d: DirHandle;
    try { d = open(); }
    catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (code !== "ELOOP" && code !== "ENOTDIR") throw e;
      console.error(`control dir of ${id}: recovery is not a directory (${code}), replacing it`);
      withDir(dir, [], false, (c) => rmSync(join(c.path, "recovery"), { force: true }));
      d = open();
    }
    try {
      try { fchownSync(d.fd, 1000, 1000); } catch { /* existing image may own it already */ }
      writeFileAt(d, "manual-stop", "1\n", { mode: 0o644, replace: true });
    } finally { d.close(); }
  }

  // A failed agent kill must not leave an orphaned session row (the container is already gone).
  private async killSshAgent(id: string): Promise<void> {
    try { await this.d.killSshAgent?.(id); }
    catch (e) { console.error(`ssh-agent cleanup for ${id} failed:`, e); }
  }

  // Per-session directory for Claude Code transcripts. It is bind-mounted OVER the shared
  // project key `~/.claude/projects/-workspace` (cwd is /workspace in all containers
  // and claude-home is a shared volume, so without the overlay the transcripts of the
  // whole devbox land in one directory and /resume offers hundreds of foreign conversations).
  // The rest of ~/.claude stays shared — auth, settings and the nightly upkeep keep working;
  // so does `--resume <id>` across account profiles (accountSwitch), the overlay is the same for all
  // profiles. Deliberately under `root` (=/srv/dev): that directory is in the borg backup
  // (infra/devbox-backup.sh), so the conversation history is not lost from the backup.
  private keepChats(id: string): string | null {
    // A failed move leaves the transcripts in place (and logged, and said) — never deletes them.
    try { return archiveChats(this.d.root, id, new Date(this.now())); }
    catch (e) {
      console.error(`archiving chats of ${id} failed, what did not move is left in _claude-projects / _threads / _mirrors:`, e);
      this.d.notify?.("devbox", `${id} ended, but its transcript could not be archived (${(e as Error).message}); it stays in _claude-projects / _threads / _mirrors`);
      return null;
    }
  }

  /** After the archive: the chat images go next to the transcript, and the transcript is listed as an ended session.
   *  Never throws (end() deletes the session row after this, the container is already gone); a failure is logged and,
   *  where the owner loses something, notified. `truncated`: the last mirror read stopped short. */
  private keepTranscript(s: SessionRow, dest: string | null, truncated: boolean, keptWorktree: string | null, threadNote?: string, branchHead?: string | null) {
    const id = s.id;
    // A mirror store the archive did not take must not greet a later session that reuses the id.
    try { for (const x of ["", "-wal", "-shm"]) rmSync(join(this.d.root, "_mirrors", `${id}.sqlite${x}`), { force: true }); }
    catch (e) { console.error(`removing the leftover mirror store of ${id} failed:`, e); }
    if (dest !== null) {
      try { archiveThreadImages(this.d.root, id, dest); }
      catch (e) { console.error(`moving the chat images of ${id} to ${dest} failed, they are removed with the session:`, e); }
    }
    // Its chat images go only now (S5-R23): the bridge that read them is gone with the container. Images the archive
    // took are no longer there. A failure leaves them on disk (logged).
    try { removeThreadImages(this.d.root, id); }
    catch (e) { console.error(`removing the chat images of ${id} failed, they stay in _inbox/${id}:`, e); }
    try {
      // An end resumed after a restart archives nothing new: the first run's row stays, no second "missing" one.
      if (dest === null && endedAlready(this.d.db, s)) {
        console.error(`${id}: its ended transcript is listed already (an end resumed after a restart), not listed again`);
        return;
      }
      // One transaction: a new row listing the kept worktree never stays next to an older row that lists it too.
      const { ended, cleared } = this.d.db.transaction(() => {
        const ended = recordEnded(this.d.db, s, dest, this.now(), { id: `${id}-${archiveStamp(new Date(this.now()))}`, truncated, keptWorktree, threadNote, branchHead });
        const cleared = ended && keptWorktree !== null && isMacSession(s) ? clearOtherEndedKeptWorktree(this.d.db, keptWorktree, ended.id) : [];
        return { ended, cleared };
      })();
      if (ended?.transcript === "truncated") console.error(`the ended transcript of ${id} is cut short: the last read did not reach the end`);
      if (ended) this.d.onEnded?.(ended);
      for (const row of cleared) this.d.onEnded?.(toEnded(row));
    } catch (e) {
      console.error(`listing the ended transcript of ${id} (${dest}) failed:`, e);
      this.d.notify?.("devbox", `${id} ended, but its transcript could not be listed in the inbox (${(e as Error).message})${dest ? `; it is archived in ${dest}` : ""}`);
    }
  }

  /** A new session that continues an ended one (POST /api/ended/:id/continue). `resume`: `/run/devd/resume` tells
   *  agent-launch.sh (tmux) or the bridge (chat) to start on that conversation, once; a Claude conversation's jsonl
   *  goes into the session's Claude projects dir first (a Codex thread stays in the shared Codex home). `handoff`: the ended transcript as Markdown, at /run/devd/ended-transcript.md
   *  (endedSessions.ts HANDOFF_TRANSCRIPT). Both live in this session's own control dir or projects dir, which no
   *  other container mounts. Files an earlier session with this id left are removed. Runs before the container does. */
  private async syncContinueFiles(id: string, t: { resume?: ResumeSeed; handoff?: string }): Promise<void> {
    const dir = this.ensureControlDir(id);
    for (const name of ["resume", HANDOFF_FILE]) rmSync(join(dir, name), { force: true });
    if (t.handoff !== undefined) {
      withDir(dir, [], false, (d) => writeFileAt(d, HANDOFF_FILE, t.handoff!, { mode: 0o644, replace: true }));
    }
    const resume = t.resume;
    if (!resume) return;
    if (resume.harness === "claude") {
      const projects = await this.ensureClaudeProjectsDir(id);
      const owner = process.getuid?.() === 0 ? { owner: { uid: 1000, gid: 1000 } } : {};
      // Claude Code appends to it as the conversation goes on: the agent's file.
      withDir(projects, [], false, (d) => writeFileAt(d, `${resume.thread}.jsonl`, resume.jsonl, { mode: 0o600, replace: true, ...owner }));
    }
    const account = resume.harness === "codex" && resume.account !== undefined ? ` ${resume.account}` : "";
    withDir(dir, [], false, (d) => writeFileAt(d, "resume", `${resume.harness} ${resume.thread}${account}\n`, { mode: 0o666, replace: true }));
  }

  /** Why the session image cannot start a session on an ended conversation, null when it can. An image built before
   *  agent-launch.sh and the bridge read /run/devd/resume lacks the `devbox.resume-file` label (image/Dockerfile);
   *  continue then hands off instead and says so. The label is a level, each one doing all the earlier did:
   *  `tmux-codex` needs 2 or later, from when agent-launch.sh also resumes a tmux Codex conversation. */
  async resumeImageBlock(kind: "any" | "tmux-codex"): Promise<string | null> {
    const r = await sh("/", "docker", "image", "inspect", "--format", '{{ index .Config.Labels "devbox.resume-file" }}', this.d.image);
    if (r.code !== 0) return `the session image ${this.d.image} could not be inspected: ${r.stderr.trim()}`;
    const label = r.stdout.trim();
    const level = /^[0-9]+$/.test(label) ? Number(label) : 0;
    if (level >= (kind === "tmux-codex" ? 2 : 1)) return null;
    const what = level === 1 ? "resuming tmux Codex conversations" : "resuming ended conversations";
    return `the session image ${this.d.image} predates ${what}; new sessions get it after the next devbox-update image rebuild`;
  }

  private claudeProjectsDir(id: string) {
    return join(this.d.root, "_claude-projects", id);
  }

  // A bind mount to a nonexistent target would be created by docker as ROOT-owned and cc (uid 1000)
  // would silently not write transcripts — the same trap as a root-owned .git in a fresh
  // clone. That is why it is created (and chowned) here, right before `docker run`.
  /** Writes a file with the DUMMY into the session's control dir and returns its path. Without
   *  placeholders configured there is no token mount at all — the shared file with the REAL tokens
   *  never goes into a container (there is no config switch that would want it). */
  private gitTokensFor(id: string): string | undefined {
    if (!this.d.issuePlaceholder || !this.d.giteaInstances) return undefined;
    const tokens = sessionGitTokens(
      this.d.giteaInstances(), id, this.d.issuePlaceholder, this.d.devdUrl ?? DEFAULT_DEVD_URL,
    );
    const dir = this.controlDir(id);
    this.ensureControlDir(id);
    // Read by uid 1000 in the container via a :ro mount; devd runs as root. The control dir is
    // agent-writable (/run/devd): never follow a planted symlink (noFollowFs.ts). A failure is the
    // open's failure — falling back to the real tokens file would hand them to the agent (it can
    // force the failure with `mkdir /run/devd/gitea-tokens.json`).
    const asRoot = process.getuid?.() === 0;
    withDir(dir, [], false, (d) => writeFileAt(d, "gitea-tokens.json", JSON.stringify(tokens),
      asRoot ? { mode: 0o600, owner: { uid: 1000, gid: 1000 }, replace: true } : { mode: 0o644, replace: true }));
    return join(dir, "gitea-tokens.json");
  }

  /** Builds the sidecar when dind is enabled. An "already exists" error is fine —
   *  it means the sidecar is still there from the previous start. */
  private async ensureDind(id: string, requireReady = false): Promise<void> {
    if (!this.d.dind) return;
    // Shared / tainted session: the sidecar stays stopped (docker does not work in it)
    // until the container is rebuilt. Also called from recreate() — there the old container
    // no longer exists, the taint does not apply to it and the new container gets dind again.
    let restricted = false;
    try { restricted = (await this.d.shareRestricted?.(id)) ?? false; }
    catch (e) { console.error(`dind for ${id}: cannot verify the sharing state (${(e as Error).message}) — not starting the sidecar`); restricted = true; }
    if (restricted) {
      const r = await sh(this.d.root, "docker", "stop", dindName(id));
      if (r.code !== 0 && !/No such container/i.test(r.stderr)) console.error(`dind for ${id}: stopping the sidecar of a tainted session failed: ${r.stderr.trim()}`);
      return;
    }
    await this.ensureDindNetwork(id);
    for (const cmd of dindEnsurePlan(id)) {
      const r = await sh(this.d.root, ...cmd);
      if (r.code !== 0 && !/already exists|Conflict/i.test(r.stderr)) {
        console.error(`dind for ${id}: '${cmd.slice(0, 3).join(" ")}' failed: ${r.stderr.trim()}`);
      }
    }
    // docker run reports a conflict for a retained stopped sidecar. Explicitly
    // start that same daemon so its persisted images/volumes are usable again.
    await startContainer(dindName(id));
    // Wait until the daemon inside the sidecar is actually up. Dind takes several
    // seconds to start and without waiting the session comes up first — the agent's first `docker` command then
    // fails with "Cannot connect to the Docker daemon" and it looks like a broken session.
    for (let i = 0; i < 40; i++) {
      const r = await sh(this.d.root, "docker", "exec", dindName(id), "docker", "version", "--format", "{{.Server.Version}}");
      if (r.code === 0 && r.stdout.trim()) return;
      await Bun.sleep(500);
    }
    // Without a running daemon the session starts with DOCKER_HOST pointing at nothing and docker
    // silently does not work in it. Better to have it in the log as one sentence than only from the cryptic message
    // the agent gets half an hour later.
    console.error(`dind for ${id} did not come up within 20 s — docker inside the session will not work`);
    if (requireReady) throw new Error(`DinD for ${id} is not ready`);
  }

  /** Session network with its own subnet. Subnet taken ("Pool overlaps") = try the next one;
   *  "already exists" = the network is still there from the previous start. */
  private async ensureDindNetwork(id: string): Promise<void> {
    for (const subnet of dindSubnetCandidates(id)) {
      const r = await sh(this.d.root, ...dindNetworkCreate(id, subnet));
      if (r.code === 0 || /already exists/i.test(r.stderr)) return;
      if (/overlap/i.test(r.stderr)) continue;
      console.error(`dind for ${id}: 'docker network create' failed: ${r.stderr.trim()}`);
      return;
    }
    console.error(`dind for ${id}: all subnets in 10.213.0.0/16 are taken`);
  }

  /** An orphaned sidecar holds a privileged container and tens of GB of layers, so cleanup
   *  is not cosmetic. On `stop` the data is kept — the session should be openable again. */
  private async cleanupDind(id: string, keepData: boolean): Promise<void> {
    if (!this.d.dind) return;
    for (const cmd of dindCleanupPlan(id, { keepData })) {
      const r = await sh(this.d.root, ...cmd);
      if (r.code !== 0) console.error(`dind cleanup ${id}: ${cmd.join(" ")} → ${r.stderr.trim()}`);
    }
  }

  private async ensureClaudeProjectsDir(id: string): Promise<string> {
    const dir = this.claudeProjectsDir(id);
    try {
      mkdirSync(dir, { recursive: true });
      if (statSync(dir).uid !== 1000) await sh("/", ...agentChownArgv(dir));
    } catch (e) { console.error(`claude projects dir ${dir} failed:`, e); }
    return dir;
  }

  // Writes the conflict prompt for the container launcher (or clears a stale one).
  // Must run BEFORE the container is run/started; docker start re-runs the
  // entrypoint, so the file channel also covers restarted containers.
  // A chat session has no launcher reading the file: the prompt is only returned, and the API sends it as the
  // session's first message once the bridge link connects.
  // `first`: the user's first prompt (POST /api/sessions `prompt`, tmux only). Unlike a scheduled `override` it is
  // never dropped for a pull conflict: it follows the conflict task in the same file.
  private syncPromptFile(id: string, runtime: SessionRuntime, pull: PullResult, override?: string, first?: string): string | undefined {
    const dir = this.ensureControlDir(id);
    chmodSync(dir, 0o777); // devd may run as root; container user is uid 1000 (a real dir: ensureControlDir)
    const file = join(dir, "prompt");
    // The agent can plant `/run/devd/prompt` → a host file: replace the link, never write through it.
    const write = (text: string) => withDir(dir, [], false, (d) => writeFileAt(d, "prompt", text, { mode: 0o666, replace: true }));
    if (runtime === "chat") {
      rmSync(file, { force: true });
      return pull.status === "conflict" ? conflictPrompt(pull.files) : override;
    }
    if (pull.status === "conflict") {
      const prompt = first === undefined ? conflictPrompt(pull.files) : `${conflictPrompt(pull.files)}\n\n${first}`;
      write(prompt);
      return prompt;                                   // a conflict takes precedence (Claude handles the rebase)
    }
    const initial = override ?? first;
    if (initial) {                                      // scheduled run or the user's first prompt: into the channel
      write(initial);
      return initial;
    }
    rmSync(file, { force: true });
    return undefined;
  }

  list(): SessionRow[] { return listSessions(this.d.db); }

  // devd clones/inits the workspace as root, but the container runs as uid 1000 (dev).
  // Without the chown dev could not write into its /workspace — Claude could not
  // edit files (Permission denied). We chown only when it is not dev-owned yet
  // (cheap: one stat); devd runs as root, so the chown goes through.
  private async ensureOwned(ws: string): Promise<void> {
    try {
      if (statSync(ws).uid !== 1000) await sh("/", ...agentChownArgv(ws)); // -h -R -P: never through a link
    } catch (e) { console.error(`chown workspace ${ws} failed:`, e); }
  }

  // Sibling of ensureOwned for the bare clone. Git in the container (uid 1000) writes into it
  // exactly as into the working directory — objects, refs as well as the worktree's HEAD and index
  // in `<bare>/worktrees/<id>` — but it was created by root (devd). A guard "does the top already belong
  // to the dev user?" would be BROKEN here: after the first session `app.git` belongs to the dev user,
  // but the second session's directory under it is freshly root-owned and the second session could not
  // commit. Hence the whole tree — and only when the worktree is created, not on every open.
  // `chown -R -P -h`, not `find ! -uid 1000 -exec chown {}`: the tree is the agent's, and find hands
  // chown paths it resolves again — a parent swapped for a symlink in between would let root chown
  // any host file. It touches every inode (2.9 s on a 54 GB / 620k-entry clone vs ~1.5 s for find),
  // only when a worktree is created.
  private async ownBare(bare: string): Promise<void> {
    try {
      const r = await sh("/", ...agentChownArgv(bare));
      if (r.code !== 0) console.error(`chown bare ${bare} failed: ${r.stderr.trim()}`);
    } catch (e) { console.error(`chown bare ${bare} failed:`, e); }
  }

  // `project` uses non-colliding resource-attribute keys: Claude Code's own OTel
  // export already emits a datapoint-level `session.id` (its own conversation UUID)
  // and no `project` attribute. Using the same key for our session id would let
  // Claude's value clobber ours (see metrics.ts pointsToRows / attrList merge order),
  // so we key ours as `devbox.session.id` and add `project` alongside it.
  /** The key into the prod-db catalog is historically `<project>-<repo>` (it used to be built
   *  from the id by cutting off "dev-"). It is now built from the columns, not from the id — the id no longer
   *  has to have a form it could be read from. A failure (key not in 1P) MUST NOT break
   *  session creation — log and return [], the container comes up without prod access. */
  private async prodMounts(project: string, repo: string): Promise<string[]> {
    if (!this.d.prodCatalog || !this.d.prodKeyPath) return [];
    const key = `${project}-${repo}`;
    try { return await prodKeyMounts(this.d.prodCatalog, this.d.prodDbAccess ?? {}, key, this.d.prodKeyPath); }
    catch (e) { console.error(`prod key mounts for ${key} failed:`, e); return []; }
  }

  // Same reason as prodMounts a few lines above: `accountMounts` reads SQLite at
  // runtime (accounts get added), and a faulty dependency (temporarily unavailable DB) must not
  // prevent the container from being created — a session without pool mounts is fine, a session
  // without a container is not.
  private accountMounts(): string[] {
    try { return this.d.accountMounts?.() ?? []; }
    catch (e) { console.error("account mounts failed:", e); return []; }
  }

  /** Must the container be rebuilt because its baked-in proxy environment no longer
   *  matches the configuration? The proxy env (key, model, URL) is injected only on
   *  `docker run` — reopen goes through `docker start`, which does not change the environment, and
   *  reopening a running session is even just an attach.
   *
   *  Without this the common path was a dead end: every devd restart locks the vault →
   *  the user opens a cliproxy profile → the container is created with an empty key → agent-launch
   *  correctly says "unlock the vault and open the session again" → the user unlocks and
   *  opens → the container is still running (agent-launch fell into zsh, so it did not exit) → the same
   *  message, forever. The only way out was switching the profile, which recreates the container.
   *  The same applied to the model: filling in settings.proxyModels never got
   *  inside either.
   *
   *  Two safeguards so a recreate never takes away work in progress:
   *  - An empty new key (vault still locked) is NEVER considered newer,
   *    otherwise a locked vault would tear down a working container.
   *  - A RUNNING container is rebuilt only when the agent provably never
   *    started in it — i.e. when it lacked a key or model and agent-launch therefore
   *    fell into zsh. A key rotation under a live agent waits for the next stop.
   *
   *  For a stopped session a recreate loses nothing: the workspace is a bind mount and a stopped
   *  container has no live tmux sessions anyway. It is not quick: the old container is backed up offsite first
   *  (preserveBeforeReplace). */
  private agentCtx(agent: AgentName): Promise<number | null> {
    return agentContextTokens(agent, sessionSettings(this.d), (m) => contextLengthCached(m, DEFAULT_OPENROUTER_URL));
  }

  /** Fresh DEVD_* env for a profile — one assembler for both a new container (runOpts)
   *  and a live agent swap (agentSwitch via index.ts), so the two paths
   *  cannot diverge in where they take the key/model/context window from. */
  async proxyEnvFor(agent: AgentName): Promise<Record<string, string>> {
    return proxyEnv(agent, sessionSettings(this.d), upstreamKey(this.d), await this.agentCtx(agent));
  }

  private async proxyEnvStale(current: Record<string, string> | null, agent: AgentName, running: boolean): Promise<boolean> {
    if (!usesProxy(agent)) return false;
    const fresh = proxyEnv(agent, sessionSettings(this.d), upstreamKey(this.d), await this.agentCtx(agent));
    if (!fresh.DEVD_CLIPROXY_KEY) return false;
    if (!current) return false;                       // container disappeared → handled as state "missing"
    if (!Object.entries(fresh).some(([k, v]) => current[k] !== v)) return false;
    if (!running) return true;
    return !current["DEVD_CLIPROXY_KEY"] || !current["DEVD_AGENT_MODEL"];
  }

  /** `docker run`, then the container's bridge secret (DEVBOX-54) replaces the stored one: only after the run
   *  succeeded, so a failed recreate leaves a surviving old container's secret in place. */
  private async runContainer(o: RunOpts): Promise<void> {
    await runContainer(o);
    const secret = o.secretEnv?.[BRIDGE_SECRET_ENV];
    if (secret !== undefined) setBridgeSecret(this.d.db, o.name, secret);
  }

  /** A failed `docker run` can still leave a container: a port conflict leaves it in "Created",
   *  and a run that timed out under load starts moments later. Dropping only the row orphaned a
   *  live container on 2026-11-26 — its port block looked free, so every later open got the same
   *  block and failed with "port is already allocated". The row therefore goes only once the
   *  container is gone; when it cannot be removed the row stays, which keeps the block reserved
   *  and the leftover visible, so it can be ended like any other session. */
  private async rollbackCreate(id: string, cause: unknown): Promise<never> {
    try {
      await removeContainer(id);
    } catch (e) {
      const text = (x: unknown) => x instanceof Error ? x.message : String(x);
      throw new Error(`${text(cause)}; its container could not be removed (${text(e)}), so session ${id} is kept — end it to clean up`);
    }
    deleteSession(this.d.db, id);
    throw cause;
  }

  // `bare` != null only for a worktree session (see worktreeMounts). A repo in the old form
  // does not have it and gets exactly the same mounts as before.
  private async runOpts(id: string, ws: string, portBase: number, project: string, repo: string, agent: AgentName, runtime: SessionRuntime, git?: SessionGit | null): Promise<RunOpts> {
    const projectsDir = await this.ensureClaudeProjectsDir(id);
    if (git?.own) ensureCheckoutSlots(git.main);
    const prod = await this.prodMounts(project, repo);
    const dind = !!this.d.dind;
    const devdUrl = this.d.devdUrl ?? DEFAULT_DEVD_URL;
    return {
      name: id, image: this.d.image, workspace: ws,
      ...(dind ? { network: dindNetwork(id) } : {}),
      portBase, portsPerSession: this.d.cfg.settings.portsPerSession,
      bindIp: this.d.bindIp,
      extraMounts: [...(this.d.extraMounts ?? []), `${this.controlDir(id)}:/run/devd`, `${this.d.root}/_inbox:/inbox:ro`, `${projectsDir}:/home/dev/.claude/projects/-workspace`, ...(git ? gitMounts(git, ws) : []), ...credentialMounts(this.d.ghConfigDir && existsSync(this.d.ghConfigDir) ? this.d.ghConfigDir : undefined, this.gitTokensFor(id)), ...prod, ...this.accountMounts(), ...codexV2Mounts(runtime)],
      cmd: this.d.cmd,
      env: {
        DEVD_SESSION_ID: id,
        // Gitea instance for `insteadOf` in the entrypoint — git then goes through the devd proxy
        // and the original readable address stays in .git/config.
        DEVD_GIT_INSTEADOF: this.d.giteaInstances ? insteadOfEnv(this.d.giteaInstances()) : "",
        // With dind, the docker client in the container talks to the sidecar, not to the host socket.
        ...(dind ? { DOCKER_HOST: dockerHostFor(id) } : {}),
        // Time zone: without it the container runs in UTC. It is also sent from devd (not just from the image),
        // so that it applies to containers built from an image before the rebuild too.
        TZ: this.d.tz ?? "UTC",
        ...(this.d.storageGuard?.() ? { DEVBOX_STORAGE_GUARD: "1" } : {}),
        // Session identity for the tmux status bar (project/repo on the left). Taken from the parameters,
        // NOT from `id` — since multiple sessions per repo were introduced, the second and later ones have the form
        // `dev-<project>-<repo>-<n>` and deriving the repo from it would give `web-2`.
        DEVD_PROJECT: project,
        DEVD_REPO: repo,
        // The agent default for this container: read by agent-launch when the tmux
        // session starts, when the container restarts and in the web terminal.
        DEVD_AGENT: agent,
        // How the agent runs in this container (tmux pane or chat bridge); fixed at session creation.
        DEVD_RUNTIME: runtime,
        DEVD_URL: devdUrl,
        CLAUDE_CODE_ENABLE_TELEMETRY: "1",
        OTEL_METRICS_EXPORTER: "otlp",
        OTEL_EXPORTER_OTLP_PROTOCOL: "http/json",
        OTEL_EXPORTER_OTLP_ENDPOINT: devdUrl,
        OTEL_METRIC_EXPORT_INTERVAL: "10000",
        OTEL_RESOURCE_ATTRIBUTES: otelResourceAttributes(id, project, repo),
        ...await this.proxyEnvFor(agent),
      },
      // DEVBOX-54: every new chat container gets its own secret, which its agent bridge proves the session with
      // (bridgeLink.ts); stored by runContainer once the container runs. A kept container (docker start) keeps the
      // secret it was created with.
      ...(runtime === "chat" ? { secretEnv: { [BRIDGE_SECRET_ENV]: newBridgeSecret() } } : {}),
    };
  }

  /** `sessionId`: open (resume/attach) EXACTLY this existing session of the repo, not the one
   *  existingSessionId would pick. Never creates a new one. */
  async open(t: { folder: string; project: string; repo: string; cloneUrl?: string; prompt?: string; firstPrompt?: string; agent?: AgentName; runtime?: SessionRuntime; joinRuntimes?: SessionRuntime[]; fresh?: boolean; sessionId?: string; requestId?: string; resume?: ResumeSeed; handoff?: string }) {
    // The repo key while the id is not known (a new session only gets it here); then also the id,
    // so open does not collide with stop/end/recreate of the same existing session.
    return this.locked([openKey(t)], "open", async () => {
      // `fresh` = the user explicitly wanted ANOTHER session, not to attach to the existing one.
      // Without it a second `dev <repo>` would silently create an extra container. Without `fresh` it
      // attaches to an existing session of the repo (see existingSessionId), and only when there is none
      // is a new one created.
      // A leftover own bare clone (`<id>.git`) blocks the number too: createSessionBare refuses to reuse it.
      const leftover = (id: string) => existsSync(sessionWorktreePath(this.d.root, id)) || existsSync(`${sessionWorktreePath(this.d.root, id)}.git`);
      // A request with an explicit runtime does not attach to a session of the other runtime: a chat request must
      // not silently land in a tmux one. `joinRuntimes` (a request that named no runtime, see POST /api/sessions)
      // lists the runtimes it may join, preferred first; `runtime` then only decides a new session.
      const joinable = t.joinRuntimes ?? [t.runtime ?? "tmux"];
      const id = t.sessionId ?? (t.fresh
        ? nextSessionId(this.d.db, t.project, t.repo, leftover)
        : (joinableSessionId(this.d.db, t.project, t.repo, joinable) ?? nextSessionId(this.d.db, t.project, t.repo, leftover)));
      try {
        const r = await this.locked([id], "open", () => this.openWithEarlyDind(t, id));
        // The steps' times, the last one ended now. An open that entered no step (it rejoined a running session) sends
        // none rather than an empty list.
        const timeline = this.openPhases.get(openKey(t));
        timeline?.finish();
        const phases = timeline?.snapshot() ?? [];
        return phases.length > 0 ? { ...r, phases } : r;
      } finally {
        this.openProgress.delete(openKey(t));
        this.openPhases.delete(openKey(t));
      }
    });
  }

  /** A new session on the Mac: always a new id, never joining an existing session. The Mac listener creates the
   *  worktree and starts the agent in tmux; devd keeps a container-less row, the pool lease and the hooks' secret.
   *  Everything it made is undone when the start fails (rollbackMac). The repo lock is held through a first clone
   *  onto the Mac, which blocks VPS opens of the same repo meanwhile. */
  async openMac(t: MacOpenRequest): Promise<{ session: SessionRow; pull: PullResult; created: true; phases?: OpenPhase[]; continued?: MacContinued }> {
    const mac = this.d.mac;
    if (!mac) throw new MacUnavailableError("Mac sessions are not configured: set DEVD_MAC_URL");
    const src = t.source;
    if (src.kind === "ended" && src.row.host !== "mac") throw new Error(`${src.row.id} did not run on the Mac`);
    mac.requireReady();
    const key = src.kind === "devbox" ? { folder: src.folder, project: src.project, repo: src.repo }
      : src.kind === "ended" ? { folder: src.row.folder, project: src.row.project, repo: src.row.repo }
      : { folder: "mac", project: "mac", repo: basename(src.path) };
    const local = src.kind === "local" || (src.kind === "ended" && src.row.folder === "mac" && src.row.project === "mac");
    return this.locked([openKey(key)], "open", async () => {
      // An ended Mac session that kept its worktree still holds `.devbox-worktrees/<repo>-<n>` with its branch checked
      // out on the Mac: handing its number out again would make every later start of that slot fail there.
      // A continued session runs in its ended session's worktree under a new id, and may end keeping it, so a free id's
      // own name can be held by another session too: such an id is skipped as well, instead of refusing this start and
      // every later one on that name.
      const taken = this.macTakenNames();
      const nameHeld = (id: string) => {
        try { macWorktreeName(key.project, key.repo, id, taken, local); return false; }
        catch (e) { if (e instanceof MacNameTakenError) return true; throw e; }
      };
      const leftover = (id: string) => nameHeld(id) || !!this.d.db.query(
        `SELECT 1 FROM ended_sessions WHERE host='mac' AND session_id=? AND kept_worktree IS NOT NULL LIMIT 1`).get(id);
      const id = nextSessionId(this.d.db, key.project, key.repo, leftover);
      const phases = new OpenPhases(() => this.mono());
      this.openPhases.set(openKey(key), phases);
      const progress = (step: OpenProgress["step"]) => {
        phases.enter(step);
        this.openProgress.set(openKey(key), { step, ...(t.requestId ? { requestId: t.requestId } : {}), phases: phases.snapshot() });
      };
      try {
        const r = await this.locked([id], "open", () => this.openMacUnlocked(mac, t, key, id, local, progress));
        phases.finish();
        return { ...r, phases: phases.snapshot() };
      } finally {
        this.openProgress.delete(openKey(key));
        this.openPhases.delete(openKey(key));
      }
    });
  }

  /** All worktrees share one `.devbox-worktrees/` on the Mac: the names every Mac row holds, and those ended sessions kept. */
  private macTakenNames(): Set<string> {
    const kept = this.d.db.query(`SELECT kept_worktree FROM ended_sessions WHERE host='mac' AND kept_worktree IS NOT NULL`).all() as { kept_worktree: string }[];
    return new Set([
      ...listSessions(this.d.db).filter((r) => isMacSession(r) && r.local_worktree).map((r) => basename(r.local_worktree!)),
      ...kept.map((k) => basename(k.kept_worktree)),
    ]);
  }

  private async openMacUnlocked(mac: MacOps, t: MacOpenRequest, key: { folder: string; project: string; repo: string }, id: string, local: boolean,
    progress: (step: OpenProgress["step"]) => void): Promise<{ session: SessionRow; pull: PullResult; created: true; continued?: MacContinued }> {
    const { folder, project, repo } = key;
    const ended = t.source.kind === "ended" ? t.source.row : null;
    let repoPath: string;
    if (t.source.kind === "devbox") {
      progress("clone");
      repoPath = (await mac.ensureRepo(repo, t.source.cloneUrl)).path;
    } else if (t.source.kind === "local") repoPath = t.source.path;
    // An ended session's repo is on the Mac already, where it recorded it.
    else if (t.source.row.local_path !== null) repoPath = t.source.row.local_path;
    else throw new ContinueRefused("this session's folder on the Mac was not recorded, so there is no repo to continue it in; start a new session instead");
    // The listener does not know which live session a worktree belongs to: two continues would both take it over.
    if (ended?.kept_worktree) {
      const holder = listSessions(this.d.db).find((r) => isMacSession(r) && r.local_worktree === ended.kept_worktree);
      if (holder) throw new ContinueRefused(`the kept worktree ${ended.kept_worktree} is already taken over by session ${holder.id}`);
    }
    // Read again after a first clone waited: a start of another project's repo of the same name may have taken one.
    const worktreeName = macWorktreeName(project, repo, id, this.macTakenNames(), local);
    const branch = macSessionBranch(worktreeName);
    const account = mac.lease(t.agent, id, `${project}/${repo}`, project, repo);
    const secret = randomBytes(32).toString("hex");
    let req, plan: MacContinuePlan | null = null;
    try {
      // After the lease: a Codex conversation resumes only in the account the session got.
      if (ended) plan = await macContinuePlan(mac, ended, t.agent, account.accountId);
      // The ssh-agent of this session puts its socket here and runs as uid 1000 (sshAgent.ts resolveWrap), like the
      // container user of a VPS session (syncPromptFile). Made before the row exists, so a local disk error is a plain
      // error: the listener was never asked to start anything, and the Mac is not blamed.
      chmodSync(this.ensureControlDir(id), 0o777);
      const prompt = plan ? plan.prompt : t.prompt;
      req = mac.startRequest({ id, project, repo, repoPath, worktreeName, branch, agent: t.agent, accountId: account.accountId,
        accountLabel: account.label, secret, ...(prompt !== undefined ? { prompt } : {}), ...(plan ? { continue: plan.start } : {}) });
    } catch (e) {
      releaseLeasesForSession(this.d.db, id, this.now());
      rmSync(this.controlDir(id), { recursive: true, force: true });
      throw e;
    }
    // A row that adopts a kept worktree names it from the start: if the start's answer is lost (the Mac drops, devd
    // restarts), the row that stays behind still holds that worktree, so no second continue takes it over and no end
    // removes it (endMacLocked).
    const adopting = plan !== null && plan.start.adoptWorktree && ended?.kept_worktree ? { worktree: ended.kept_worktree, branch: plan.start.branch } : null;
    // One synchronous block: the row, its secret and the remembered agent appear together.
    const now = this.now();
    try {
      insertSession(this.d.db, {
        id, folder, project, repo, container: "", port_base: macPortBase(this.d.db), status: "running", solo: 0,
        created_at: now, last_active_at: now, important: 0, agent: t.agent, branch: adopting ? adopting.branch : branch, host: "mac", runtime: "tmux",
        local_path: repoPath, ...(adopting ? { local_worktree: adopting.worktree } : {}),
      });
      setMacSessionSecret(this.d.db, id, secret);
      setRepoAgent(this.d.db, folder, project, repo, t.agent, now);
    } catch (e) {
      // Same undo as a failed start request, plus the row when it was inserted before a later write threw.
      releaseLeasesForSession(this.d.db, id, this.now());
      deleteSession(this.d.db, id);
      rmSync(this.controlDir(id), { recursive: true, force: true });
      throw e;
    }
    progress("worktree");
    let started: MacStartResult;
    // An adopted worktree holds the ended session's uncommitted files: a forced end after no answer must keep it.
    try { started = await mac.start(req); }
    catch (e) { throw await this.rollbackMac(mac, id, e, adopting !== null); }
    // A listener without continue ignores it and starts afresh on a new branch: that session is not the continue asked
    // for. Its worktree is the fresh one it made, never the kept one.
    if (plan && started.continued === undefined) {
      throw await this.rollbackMac(mac, id, new MacUnavailableError("the Mac listener predates continuing a session; update it"), false);
    }
    // From here the session runs on the Mac: a failure in this bookkeeping leaves it running there and answers the client
    // an error. setMacLocalWorktree comes first, so an adopted worktree stays guarded either way.
    setMacLocalWorktree(this.d.db, id, started.worktree);
    logEvent(this.d.db, id, "open", { host: "mac", base: started.base, worktree: started.worktree });
    if (started.archivedBranch) logEvent(this.d.db, id, "branch-archived", { from: branch, to: started.archivedBranch });
    if (!plan || !ended || !started.continued) return { session: getSession(this.d.db, id)!, pull: { status: "clean" }, created: true };
    // The listener continues on the ended branch itself unless a later session took its name (set-aside-copy).
    if (started.branch !== branch) setSessionBranch(this.d.db, id, started.branch);
    if (started.continued === "kept-worktree") {
      clearEndedKeptWorktree(this.d.db, ended.id);
      const row = getEnded(this.d.db, ended.id);
      if (row) this.d.onEnded?.(toEnded(row));
    }
    logEvent(this.d.db, id, "continue", { from: ended.id, mode: plan.mode, reason: plan.reason, source: started.continued });
    return { session: getSession(this.d.db, id)!, pull: { status: "clean" }, created: true,
      continued: { mode: plan.mode, reason: plan.reason, source: started.continued } };
  }

  /** Undoes a Mac start that failed after the row was inserted; answers the error to throw. A refusal from the listener
   *  means it rolled back its own side. Anything else (no answer, a timeout) leaves the Mac side unknown, so it is
   *  ended there first (`keepWorktree`: a continue's adopted worktree, which that end must not remove); when that fails
   *  too the row stays, stopped, so the owner can end it once the Mac is back. A continue on the ended branch or on a
   *  set-aside copy loses nothing that way: the end removes only the new worktree, and the ended branch and any
   *  `ended/…` copy stay. */
  private async rollbackMac(mac: MacOps, id: string, cause: unknown, keepWorktree: boolean): Promise<unknown> {
    const forget = () => {
      releaseLeasesForSession(this.d.db, id, this.now());
      deleteSession(this.d.db, id);
      rmSync(this.controlDir(id), { recursive: true, force: true });
    };
    if (cause instanceof ListenerError) { forget(); return cause; }
    try { await mac.end(id, { force: true, keepWorktree }); }
    catch (e) {
      updateSession(this.d.db, id, { status: "stopped" });
      releaseLeasesForSession(this.d.db, id, this.now());
      const why = (x: unknown) => (x instanceof Error ? x.message : String(x));
      return new MacStartKeptError(`${why(cause)}; the Mac side could not be cleaned up (${why(e)}), so session ${id} is kept — end it to clean up`);
    }
    forget();
    return cause;
  }

  // A NEW session starts its dind sidecar right away, in parallel with the worktree checkout,
  // pull and chown — the sidecar does not depend on the workspace, and network create + daemon
  // start + the readiness wait took ~3 s on the critical path (measured 1 Nov 2026 on a 54 GB
  // repo: 14 s → the sidecar alone ~3 s of it). openUnlocked still awaits it before the session
  // container runs, so "docker works from the first command" holds. When the open fails before
  // the container exists, the sidecar would be an orphaned privileged container — removed here.
  private async openWithEarlyDind(t: { folder: string; project: string; repo: string; cloneUrl?: string; prompt?: string; firstPrompt?: string; agent?: AgentName; runtime?: SessionRuntime; fresh?: boolean; sessionId?: string; requestId?: string; resume?: ResumeSeed; handoff?: string }, id: string) {
    const fresh = !t.sessionId && !getSession(this.d.db, id);   // sessionId never creates (see open)
    const dind = fresh && this.d.dind ? this.ensureDind(id).catch((e) => { console.error(`dind for ${id} failed:`, e); }) : undefined;
    try {
      return await this.openUnlocked(t, id, dind);
    } catch (e) {
      if (dind && !getSession(this.d.db, id)) { await dind; await this.cleanupDind(id, false); }
      throw e;
    }
  }

  private async openUnlocked(t: { folder: string; project: string; repo: string; cloneUrl?: string; prompt?: string; firstPrompt?: string; agent?: AgentName; runtime?: SessionRuntime; fresh?: boolean; sessionId?: string; requestId?: string; resume?: ResumeSeed; handoff?: string }, id: string, earlyDind?: Promise<void>) {
    const ws = workspacePath(this.d.root, t.folder, t.project, t.repo);
    const existing = getSession(this.d.db, id);
    if (t.sessionId) assertNotMac(existing, "Reopening");
    // The session ended in the meantime (or belongs to another repo) → an error, not a silent new session with the same id.
    if (t.sessionId && (!existing || existing.folder !== t.folder || existing.project !== t.project || existing.repo !== t.repo)) {
      throw new Error(`Unknown session ${t.sessionId} for ${t.folder}/${t.project}/${t.repo}`);
    }
    // A first prompt only reaches a session whose agent launches now: checked again once the container state is known.
    const journal = () => existsSync(join(this.controlDir(id), "recovery", "latest.json"));
    const refusedEarly = t.firstPrompt === undefined ? null : firstPromptRefusal(existing, t.runtime, "missing", journal());
    if (refusedEarly) throw new FirstPromptRefused(refusedEarly);
    // A resume seeds the conversation before the agent's first start: only a session created now has one ahead.
    if ((t.resume || t.handoff !== undefined) && existing) throw new Error(`session ${id} already exists; continuing an ended session needs a new one`);
    const agent = resolveAgent(t.agent, getRepoAgent(this.d.db, t.folder, t.project, t.repo));
    // The stored runtime wins over the request: a chat session must not be handed an agent the chat
    // bridge cannot run (given or remembered). Before any agent write or container action.
    if (existing && storedRuntime(existing) === "chat") {
      const blocked = chatRuntimeBlock(agent);
      if (blocked) throw new Error(blocked);
    }
    // Likewise a tmux session (stored or new) never gets a chat-only agent.
    if ((existing ? storedRuntime(existing) : (t.runtime ?? "tmux")) === "tmux") {
      const blocked = tmuxRuntimeBlock(agent);
      if (blocked) throw new Error(blocked);
    }
    const observed: CanonicalWorkspaceContainer = existing ? await inspectCanonicalWorkspace(id) : { state: "missing" };
    const state = observed.state === "stopped" ? "exited" : observed.state;
    const refused = t.firstPrompt === undefined ? null : firstPromptRefusal(existing, t.runtime, observed.state, journal());
    if (refused) throw new FirstPromptRefused(refused);

    if (t.agent) setRepoAgent(this.d.db, t.folder, t.project, t.repo, t.agent, this.now());

    // One `docker inspect` on the existing container — the env is read ONCE and serves
    // two checks: a stale proxy environment (proxyEnvStale) and the baked-in
    // DEVD_AGENT after a live agent swap (bakedAgentStale in the branch below). It must be
    // evaluated BEFORE the attach shortcut below — exactly that shortcut kept the user
    // in the endless "unlock and open again" loop.
    const bakedEnv = existing && state !== "missing" ? await containerEnv(id) : null;
    const staleProxy = existing && state !== "missing"
      ? await this.proxyEnvStale(bakedEnv, agent, state === "running")
      : false;

    if (existing && state === "running" && !staleProxy) {
      const staleAccounts = await this.accountMountsStale(id);
      if (staleAccounts && !await this.hasLiveAgent(id)) {
        // open() already holds the `id` lock — the public recreate() would deadlock on itself.
        const session = await this.recreateUnlocked(id, "account-mounts");
        return { session, pull: { status: "clean" } as PullResult, created: false };
      }
      updateSession(this.d.db, id, { last_active_at: this.now() });
      return { session: getSession(this.d.db, id)!, pull: { status: "clean" } as PullResult, created: false };
    }

    if (existing && observed.state === "stopped" && canonical(observed.workspace!) !== canonical(existing.worktree ?? ws)) {
      throw new Error("Container workspace differs from the recorded session; refusing recreation");
    }
    const staleCanonicalMount = observed.state === "stopped" && !observed.canonicalMount;

    // Below this line the container is always (re)started — and that is a new life of the
    // session, so without an inherited "end after the finished turn" (autoEnd.ts).
    // Otherwise a stopped scheduled run that you open manually later would vanish
    // right after your first turn. The scheduler sets the flag itself after open().
    // DELIBERATELY after the attach shortcut above: merely attaching to a RUNNING cron run should not
    // cancel the cleanup — the session does not stop ending just because you look into it.
    if (existing) setAutoEnd(this.d.db, id, 0);

    // Auth for host git (both the clone and the subsequent pull) against a private gitea instance;
    // github.com (token from gh) as well. Empty for local. Without a URL (existing repo without cloneUrl) → no auth.
    const authEnv = t.cloneUrl ? ((await this.d.credentials?.(t.cloneUrl)) ?? {}) : {};

    // Repo form. An existing session CARRIES it in the `worktree` column and it is not re-derived
    // from disk: a bare clone can appear next to the old repo at any time and the old session would
    // thereby silently switch its working directory under itself. A new session gets the new form when
    // the repo is already in it, OR when it is only being cloned — new repos are created directly in the new
    // form. An existing repo with a shared workspace is not migrated.
    const bare = barePath(this.d.root, t.folder, t.project, t.repo);
    const worktree = existing
      ? existing.worktree ?? null
      : isBareLayout(this.d.root, t.folder, t.project, t.repo) || !existsSync(ws)
        ? sessionWorktreePath(this.d.root, id)
        : null;
    // A new worktree session gets its own bare clone next to its worktree (DEVBOX-182); an existing one
    // keeps what its row says — NULL = a worktree of the repo's bare clone, as before.
    // A row without `bare` whose worktree already points into its own bare: devd stopped between adopting
    // it and recording that (adoptOlder) — record it now, or the container would mount the wrong clone.
    if (existing?.worktree && !existing.bare && adoptedInto(`${existing.worktree}.git`, existing.worktree)) {
      setSessionBare(this.d.db, id, `${existing.worktree}.git`);
      existing.bare = `${existing.worktree}.git`;
    }
    const own = existing ? existing.bare ?? null : worktree ? `${worktree}.git` : null;
    const gitBare = own ?? bare;                       // the bare clone this session's worktree belongs to
    const dir = worktree ?? ws;                        // working directory of THIS session
    const phases = new OpenPhases(() => this.mono());
    this.openPhases.set(openKey(t), phases);
    const progress = (p: OpenProgress) => {
      phases.enter(p.step);
      this.openProgress.set(openKey(t), { ...p, ...(t.requestId ? { requestId: t.requestId } : {}), phases: phases.snapshot() });
    };
    const onClone = (clone: CloneProgress) => progress({ step: "clone", clone });
    let bornWorktree = false;
    let settledBranch: string | null = null;

    if (worktree) {
      if (existsSync(bare) && !existsSync(worktree)) {
        // A new worktree is cut from origin/<default> (addWorktree) — make that fresh first.
        progress({ step: "fetch" });
        await fetchBare(bare, authEnv);
      }
      if (!existsSync(bare)) {
        if (!t.cloneUrl) throw new Error(`No clone URL for ${t.project}/${t.repo}`);
        mkdirSync(dirname(bare), { recursive: true });
        progress({ step: "clone" });
        await cloneBare(t.cloneUrl, bare, authEnv, onClone);
        await trackRemote(bare, authEnv);            // a bare clone has no tracking refs on its own
        logEvent(this.d.db, id, "clone", { url: t.cloneUrl });
      }
      // Also missing on reopen of a session whose directory someone deleted outside devd — without restoring it
      // the container would get an empty /workspace (the docker mount creates the directory) and the session would
      // look like a repo without files. What is checked, though, is USABILITY, not the presence of
      // `.git`: a directory with `.git` pointing to a vanished registration looks healthy and yet
      // git in it is dead — a container over it ends up in a restart loop (see ensureWorktree).
      //
      // `isFirst` must be computed BEFORE insertSession below, otherwise this session's row
      // would count itself and the first session in the repo would come out as a further one. Excluding
      // the own id covers both situations at once — before the insert and after it (reopen).
      const rows = listSessions(this.d.db);
      const sameRepo = rows.filter((r) => r.project === t.project && r.repo === t.repo && r.id !== id);
      // The default branch belongs only to the session with the base id: a skipped number (see
      // nextSessionId) means it is most likely held by a leftover of an ended session.
      const branch = restoreBranch(existing?.branch, t.project, t.repo, id, sameRepo.length === 0 && id === `dev-${t.project}-${t.repo}`);
      // A new session starts clean: a branch left behind by an earlier session with the
      // same number is moved aside under `ended/…` (the commits stay visible) and the session
      // gets a fresh branch from the default. It used to take it over including the old commits and the first
      // pull then rebased dozens of long-squashed commits into conflicts.
      if (!existing && branch) {
        const archived = await archiveBranch(bare, branch, new Date(this.now()));
        if (archived) logEvent(this.d.db, id, "branch-archived", { from: branch, to: archived });
      }
      progress({ step: "worktree" });
      if (own && !existsSync(own)) {
        // Recreating it would silently drop every commit the session had not pushed or ended with.
        if (existing) throw new Error(`${id}: its own bare clone ${own} is missing — its branches lived only there`);
        await createSessionBare(bare, own, await defaultBranch(bare), branch);
        logEvent(this.d.db, id, "session-bare", { path: own });
      }
      // Siblings = worktrees of the other sessions of the SAME bare clone. Their registrations are normalized
      // to host paths before `addWorktree` runs prune — otherwise prune would
      // unregister a live session whose `gitdir` points into the container. An own bare clone has none.
      const siblings = own ? [] : sameRepo.filter((r) => !r.bare).map((r) => r.worktree).filter((w): w is string => !!w);
      const state = await ensureWorktree(gitBare, worktree, branch, await defaultBranch(gitBare), siblings, (git) => progress({ step: "worktree", git }));
      if (state !== "ok") {
        // The worktree metadata (registration in the bare clone, `.git` in the worktree, the computed index)
        // was written by root; the container runs as uid 1000. Without the chown git could not commit in it.
        bornWorktree = true;
        // -h: `.git` is agent-writable; chown the link itself, never what it points to.
        await sh(worktree, "chown", "-h", "1000:1000", join(worktree, ".git"));
        logEvent(this.d.db, id, "worktree", { path: worktree, branch, state });
      }
      // Record what the session actually sits on — for a new one right into the row below, for an old row
      // without the column fill it in now, while the registration is alive and the branch can be read from it.
      settledBranch = await worktreeBranch(worktree);
      if (existing && !existing.branch && settledBranch) setSessionBranch(this.d.db, id, settledBranch);
    } else if (!existsSync(ws)) {
      if (!t.cloneUrl) throw new Error(`No clone URL for ${t.project}/${t.repo}`);
      mkdirSync(dirname(ws), { recursive: true });
      progress({ step: "clone" });
      await cloneRepo(t.cloneUrl, ws, authEnv, onClone);
      logEvent(this.d.db, id, "clone", { url: t.cloneUrl });
    }

    // The pull runs over THIS session's working directory, i.e. for the new form over its
    // worktree. The semantics stay as today — "the session starts on a fresh upstream and
    // local work is rebased onto it" — it just means something different for each session:
    // the first is on the default branch (fast-forward), further ones on `session/<repo>-<n>` (rebase of its
    // work onto upstream). That this works relies on the upstream that trackRemote and addWorktree
    // add to the bare clone; without them a pull on a branch without tracking fails. Do not simplify
    // back to a shared repo directory — the sessions would step on each other's files again.
    progress({ step: "pull" });
    const pull = await pullWithRebase(dir, authEnv);
    progress({ step: "container", detail: "setting file ownership" });
    const claudePrompt = this.syncPromptFile(id, existing ? storedRuntime(existing) : (t.runtime ?? "tmux"), pull, t.prompt, t.firstPrompt);
    if (!existing) await this.syncContinueFiles(id, t);
    if (pull.status === "conflict") {
      logEvent(this.d.db, id, "pull-conflict", { files: pull.files });
      this.d.notify?.("devbox", `${t.project}/${t.repo}: pull conflict — Claude is resolving it`);
    } else if (pull.status === "error") {
      // Used to be silent: the pull failed (network, auth, once dubious-ownership) and the session
      // opened on old code without a trace. Now at least it stays in the audit log.
      logEvent(this.d.db, id, "pull-error", { message: pull.message });
    }

    // After root git ops, before the container starts (uid 1000); the bare clone for the same
    // reason. Independent trees, so in parallel.
    await Promise.all([this.ensureOwned(dir), bornWorktree ? this.ownBare(gitBare) : undefined]);

    if (existing) {
      // Reality, not the DB: after a live agent swap (agentSwitch.ts) the container has a different
      // DEVD_AGENT baked in than the DB claims — docker start would return the session to the old profile.
      const switching = bakedAgentStale(bakedEnv?.DEVD_AGENT, existing.agent, agent);
      const staleAccounts = state !== "missing" && await this.accountMountsStale(id);
      if (state === "missing" || switching || staleProxy || staleCanonicalMount || staleAccounts) {
        this.revokeShares(id); // the container is being (re)created — the old sharing would lead nowhere
        if (staleCanonicalMount) {
          progress({ step: "container", detail: "backing up the old container offsite before replacing it" });
          await this.preserveBeforeReplace(id, existing.container);
          await removeStoppedWorkspaceContainer(observed);
        } else if ((switching || staleProxy || staleAccounts) && state !== "missing") {
          // Agent switch = a new container with the correct DEVD_AGENT. Safe: a stopped
          // container has no live tmux sessions anyway, the workspace is a bind mount.
          progress({ step: "container", detail: "backing up the old container offsite before replacing it" });
          await this.preserveBeforeReplace(id, existing.container);
          await removeContainer(id);
        }
        await this.ensureDind(id);
        await this.runContainer(await this.runOpts(id, dir, existing.port_base, t.project, t.repo, agent, storedRuntime(existing), worktree ? { main: bare, own } : null));
        // Audit log: an agent switch is always logged, even when the container was missing and would
        // have to be created again anyway — "agent-switch" carries more information than a plain "recreate".
        if (switching) logEvent(this.d.db, id, "agent-switch", { from: existing.agent ?? "claude", to: agent });
        else logEvent(this.d.db, id, "recreate", staleCanonicalMount ? { reason: "canonical-workspace" } : staleProxy ? { reason: "proxy-env" } : staleAccounts ? { reason: "account-mounts" } : undefined);
      } else {
        await startContainer(id);
      }
      setSessionAgent(this.d.db, id, agent);
      updateSession(this.d.db, id, { status: "running", last_active_at: this.now() });
      return { session: getSession(this.d.db, id)!, pull, created: false, claudePrompt };
    }

    const port_base = allocatePortBase(this.d.db, this.d.cfg.settings);
    const row: SessionRow = {
      id, folder: t.folder, project: t.project, repo: t.repo, container: id, port_base,
      status: "running", solo: 0, created_at: this.now(), last_active_at: this.now(), important: 0, agent,
      worktree, branch: settledBranch, bare: own, runtime: t.runtime ?? "tmux",
    };
    insertSession(this.d.db, row);
    try {
      progress({ step: "container", detail: "waiting for the docker sidecar" });
      const [opts] = await Promise.all([
        this.runOpts(id, dir, port_base, t.project, t.repo, agent, row.runtime!, worktree ? { main: bare, own } : null),
        earlyDind ?? this.ensureDind(id),
      ]);
      progress({ step: "container", detail: "starting the container" });
      await this.runContainer(opts);
    } catch (e) {
      await this.rollbackCreate(id, e);
    }
    logEvent(this.d.db, id, "open");
    return { session: row, pull, created: true, claudePrompt };
  }

  async openSolo(folder: string, project: string, agent?: AgentName) {
    // claudeSolo sessions are tmux sessions: refused before the workspace is created.
    const blocked = tmuxRuntimeBlock(resolveAgent(agent, getRepoAgent(this.d.db, folder, project, "claudeSolo")));
    if (blocked) throw new Error(blocked);
    // Same lock as open(): the repo key (here the generic "claudeSolo") while the id
    // is not known (finding a free `n` below), then also the id itself.
    return this.locked([openKey({ folder, project, repo: "claudeSolo" })], "open", async () => {
      let n = 1;
      while (getSession(this.d.db, `dev-${project}-claudeSolo-${n}`) ||
             existsSync(workspacePath(this.d.root, folder, project, `claudeSolo-${n}`))) n++;
      const repo = `claudeSolo-${n}`;
      const id = `dev-${project}-${repo}`;
      return this.locked([id], "open", async () => {
        const ws = workspacePath(this.d.root, folder, project, repo);
        agentOwnedDir(ws); // git init runs as the agent uid (safeGit.ts layer 4)
        await sh(ws, "git", "init");
        // claudeSolo is remembered under the generic repo "claudeSolo" (not claudeSolo-3) —
        // the same key the tree and the pickers offer.
        const chosen = resolveAgent(agent, getRepoAgent(this.d.db, folder, project, "claudeSolo"));
        if (agent) setRepoAgent(this.d.db, folder, project, "claudeSolo", agent, this.now());
        const port_base = allocatePortBase(this.d.db, this.d.cfg.settings);
        const row: SessionRow = {
          id, folder, project, repo, container: id, port_base,
          status: "running", solo: 1, created_at: this.now(), last_active_at: this.now(), important: 0, agent: chosen,
        };
        insertSession(this.d.db, row);
        this.syncPromptFile(id, "tmux", { status: "clean" });
        await this.ensureOwned(ws); // git init ran as root → chown to dev (uid 1000)
        try {
          await this.ensureDind(id);
          await this.runContainer(await this.runOpts(id, ws, port_base, project, repo, chosen, "tmux" /* solo is tmux-only: the API refuses chat+solo */));
        } catch (e) {
          await this.rollbackCreate(id, e);
        }
        logEvent(this.d.db, id, "open-solo");
        return { session: row, created: true };
      });
    });
  }

  // `reason: "idle"` = put to sleep by the watchdog, not the user. This must be distinguishable in the log,
  // otherwise a vanished session looks as if someone stopped it manually.
  async stop(id: string, reason: "manual" | "idle" = "manual") {
    return this.locked([id], "stop", async () => {
      assertNotMac(getSession(this.d.db, id), "Stop");
      this.d.releaseThread?.(id);
      await this.checkpointRecovery(id);
      this.markManualStop(id);
      // Desired stopped state is durable before awaiting Docker. A host crash
      // during stop must not turn the interrupted lifecycle into restart intent.
      updateSession(this.d.db, id, { status: "stopped" });
      await this.cleanupDind(id, true);
      await stopContainer(id);
      // Symmetry with `end()` below: the lease belongs to the session, not the container — without releasing it
      // a stopped session would still look running in the dashboard (account occupied
      // until `autoStopHours` expires) and the poller would needlessly keep running on that account
      // at the fast cadence even after the stop. Same guard as in `end()`: an error here
      // must not prevent the stop itself, which from the operator's point of view has already happened
      // (the container is stopped) — a side effect must not drown the main one.
      try { releaseLeasesForSession(this.d.db, id, this.now()); }
      catch (e) { console.error(`release lease for ${id} failed:`, e); }
      updateSession(this.d.db, id, { status: "stopped" });
      logEvent(this.d.db, id, "stop", reason === "idle" ? { reason: "idle-timeout" } : undefined);
    });
  }

  /** Rebuilds the session's container AGAIN, with the same id, port, agent and working
   *  directory — just from FRESH runOpts. The only operation that can replace
   *  container-level settings that are baked in at `docker run` and cannot be changed otherwise:
   *  typically the list of account mounts (accountMountList). After an account is removed, its volume is held by
   *  EVERY old container, so `docker volume rm` fails until all of them are
   *  rebuilt — and without this method there was no way to do it: `stop()` leaves the container
   *  existing (and the mount with it), `end()` does remove it, but together with the worktree and
   *  transcripts, i.e. with the work in progress.
   *
   *  Knowingly does NOTHING around the container: no pull, clone, worktree creation or
   *  touching branches. The repo form is read from the DB (`worktree`), not from disk — exactly as
   *  in open() — so the session does not switch its working directory under itself if a bare clone
   *  appeared next to it in the meantime.
   *
   *  Before replacement, checkpoint the exact tmux conversations and running
   *  inner containers. A recovery-capable image restores these from the journal;
   *  interrupted work continues only with a recorded, unblocked conversation. */
  async recreate(id: string, reason = "manual", entry?: RebuildEntry) {
    return this.locked([id], "recreate", () => {
      assertNotMac(getSession(this.d.db, id), "Recreate");
      return this.recreateUnlocked(id, reason, entry);
    });
  }

  /** Body of recreate for a caller that already holds the `id` lock (open). `entry` = the progress record
   *  startRebuild made for it; any other rebuild records its own. */
  private async recreateUnlocked(id: string, reason: string, given?: RebuildEntry) {
    const s = getSession(this.d.db, id);
    if (!s) throw new Error(`Unknown session ${id}`);
    const ws = workspacePath(this.d.root, s.folder, s.project, s.repo);
    const dir = s.worktree ?? ws;
    const agent = s.agent ?? "claude";
    const entry: RebuildEntry = given ?? { phases: new OpenPhases<RebuildStep>(() => this.mono()) };
    this.rebuilds.set(id, entry);
    const { phases } = entry;
    try {
      phases.enter("backup");
      this.revokeShares(id);
      await this.checkpointRecovery(id);
      await this.preserveBeforeReplace(id, s.container);
      await removeContainer(id);
      let git = sessionGit(this.d.root, s);
      if (git && !git.own && s.worktree) {
        phases.enter("adopt");
        git = await this.adoptOlder(id, git.main, s.worktree);
      }
      phases.enter("container");
      await this.ensureDind(id);
      await this.runContainer(await this.runOpts(id, dir, s.port_base, s.project, s.repo, agent, storedRuntime(s), git));
      updateSession(this.d.db, id, { status: "running", last_active_at: this.now() });
      logEvent(this.d.db, id, "recreate", { reason });
      const row = getSession(this.d.db, id)!;
      this.endRebuild(id, entry, { ok: true, bare: row.bare ?? null });
      return row;
    } catch (e) {
      this.endRebuild(id, entry, { ok: false, error: (e as Error).message });
      throw e;
    }
  }

  private adoptions: Promise<unknown> = Promise.resolve();

  /** A rebuild moves an older session (a worktree of the repo's bare clone) onto its own bare clone
   *  (DEVBOX-182): then it can be shared, and its container no longer mounts the repo's bare clone
   *  read-write. Its container is gone at this point, so nothing writes the worktree meanwhile. When the
   *  move cannot be done (e.g. the session is still restricted after a share, or a leftover is in the
   *  way), the session comes back in its old shape — a rebuild must not leave it down — and the reason
   *  is logged and recorded as a `session-bare-failed` event. */
  private async adoptOlder(id: string, main: string, worktree: string): Promise<SessionGit> {
    const own = `${worktree}.git`;
    try {
      // One at a time: an account-mount repair can rebuild many idle sessions at once, and each adoption
      // walks every branch of the repo (thousands on the biggest one).
      const run = this.adoptions.then(async () => adoptWorktree(main, own, worktree, await defaultBranch(main)));
      this.adoptions = run.catch(() => undefined);
      await run;
    } catch (e) {
      console.error(`${id}: moving onto its own bare clone failed, rebuilding it in its old shape: ${(e as Error).message}`);
      logEvent(this.d.db, id, "session-bare-failed", { error: (e as Error).message });
      return { main, own: null };
    }
    setSessionBare(this.d.db, id, own);
    await this.ownBare(own);
    logEvent(this.d.db, id, "session-bare", { path: own, adopted: true });
    return { main, own };
  }

  /** Recreate an idle running container whose baked account mounts are behind the catalog. */
  async repairAccountMounts(id: string): Promise<boolean> {
    const s = getSession(this.d.db, id);
    assertNotMac(s, "Repairing account mounts");
    if (!s || s.status !== "running") return false;
    if (!await this.accountMountsStale(id)) return false;
    if (await this.hasLiveAgent(id)) return false;
    await this.recreate(id, "account-mounts");
    return true;
  }

  private async accountMountsStale(id: string): Promise<boolean> {
    const expected = this.accountMounts();
    if (!expected.length) return false;
    const observed = await containerMountDestinations(id);
    if (observed === null) return false;
    return staleAccountMounts(expected, observed);
  }

  private async hasLiveAgent(id: string): Promise<boolean> {
    let ps = await execInContainer(id, PS_TREE_CMD);
    if (ps.code !== 0 || ps.timedOut) ps = await execInContainer(id, ["ps"]);
    if (ps.code !== 0 || ps.timedOut) return true;
    const procs = parseProcTree(ps.stdout);
    if (procs.length) return liveAgentPresent(procs.map(proc => proc.comm));
    return liveAgentPresent(ps.stdout.split(/\s+/).map(token => token.replace(/.*\//, "")));
  }

  private async checkpointRecovery(id: string): Promise<void> {
    // Older images have no helper. A failed best-effort checkpoint never causes
    // a destructive repair or discards a previous valid journal.
    await sh(this.d.root, "docker", "exec", id, "sh", "-c",
      "if [ -x /usr/local/bin/devbox-recovery ]; then timeout 10 /usr/local/bin/devbox-recovery snapshot; fi");
  }

  /** Fills in the branch for rows from before the `branch` column. Called at devd startup, because
   *  running sessions never reach the write when attaching in open() — and once the registration
   *  disappears, there is nowhere left to read the branch from. A broken worktree is skipped, nothing is guessed. */
  async recordBranches(): Promise<void> {
    for (const s of listSessions(this.d.db)) {
      if (!s.worktree || s.branch || !existsSync(s.worktree)) continue;
      const branch = await worktreeBranch(s.worktree);
      if (branch) setSessionBranch(this.d.db, s.id, branch);
    }
  }

  async checkpointRunning(): Promise<void> {
    await Promise.allSettled(vpsOnly(this.list()).filter(s => s.status === "running")
      .map(s => this.checkpointRecovery(s.id)));
  }

  private async requireRecoveryReady(id: string): Promise<void> {
    const result = await sh(this.d.root, "docker", "exec", id, "sh", "-c",
      "if [ -x /usr/local/bin/devbox-recovery ]; then /usr/local/bin/devbox-recovery check-ready; fi");
    if (result.code !== 0) throw new Error("Container is running but its tmux/Docker recovery is still pending");
  }

  /** Recover only the desired running row; stopped sessions remain stopped.
   * No git operations, account selection, prompt injection or activity bump. */
  async recoverAfterRestart(id: string): Promise<void> {
    return this.locked([id], "recovery", async () => {
      if (isMacSession(getSession(this.d.db, id))) return;
      const workspace = (s: SessionRow) => s.worktree ?? workspacePath(this.d.root, s.folder, s.project, s.repo);
      await recoverManagedSession({
        get: () => getSession(this.d.db, id),
        hasStopIntent: () => existsSync(join(this.controlDir(id), "recovery", "manual-stop")),
        markStopped: () => updateSession(this.d.db, id, { status: "stopped" }),
        hasWorkspace: s => existsSync(workspace(s)) && statSync(workspace(s)).isDirectory(),
        workspace: s => canonical(workspace(s)),
        inspect: async s => {
          const observed = await inspectCanonicalWorkspace(s.container);
          return { ...observed, workspace: observed.workspace ? canonical(observed.workspace) : undefined };
        },
        ensureDind: () => this.ensureDind(id, true),
        hasJournal: () => existsSync(join(this.controlDir(id), "recovery", "latest.json")),
        create: async s => {
          this.revokeShares(id); // this create() = a missing container is being created again
          await this.runContainer(await this.runOpts(id, workspace(s), s.port_base, s.project, s.repo,
            s.agent ?? "claude", storedRuntime(s), sessionGit(this.d.root, s)));
        },
        start: s => startContainer(s.container),
        ready: () => this.requireRecoveryReady(id),
        restored: (_, recreated) => logEvent(this.d.db, id, "restart-recovery", { recreated }),
      });
    });
  }

  /** Reopen the exact trusted Remote workspace without git pull or replacement ID selection. */
  async resumeRemote(id: string): Promise<{ session: SessionRow; cwd: string }> {
    assertNotMac(getSession(this.d.db, id), "Remote resume");
    const initial = loadRemoteRoute(id, this.d.root);
    const scope = codexRemoteLaunchScope(this.d.inFlight, id);
    if (scope) return this.confirmCodexRemoteLaunch(id, initial, scope);
    return this.locked([openKey(initial.restore)], "remote-resume", () => this.locked([id], "remote-resume", async () => {
      const route = loadRemoteRoute(id, this.d.root);
      if (JSON.stringify(route.restore) !== JSON.stringify(initial.restore) || route.cwd !== initial.cwd) {
        throw new Error("Remote restore descriptor changed while acquiring session locks");
      }
      const session = await restoreExactSession(route, {
        get: () => getSession(this.d.db, id),
        inspect: () => inspectRemoteContainer(id),
        prepareWorkspace: () => prepareRemoteWorkspace(route),
        ensureOwned: async (created) => {
          await this.ensureOwned(route.cwd);
          if (created && route.restore.bare) await this.ownBare(route.restore.bare);
        },
        // A clean pull only clears the file, whatever the runtime.
        clearPrompt: () => { this.syncPromptFile(id, "tmux", { status: "clean" }); },
        ensureDind: () => this.ensureDind(id),
        start: () => startContainer(id),
        // The container restoreExactSession inspected is the one named by the session id (inspectRemoteContainer).
        removeStopped: async (observed) => { await this.preserveBeforeReplace(id, id); await removeStoppedWorkspaceContainer(observed); },
        create: async (row) => {
          this.revokeShares(id); // no-op if the session did not have a row yet (fresh Remote resume)
          await this.runContainer(await this.runOpts(id, route.cwd, row.port_base,
            row.project, row.repo, row.agent ?? "codex", storedRuntime(getSession(this.d.db, id)!) /* inserted before create */, route.restore.bare ? { main: route.restore.bare, own: null } : null));
        },
        allocatePort: () => allocatePortBase(this.d.db, this.d.cfg.settings),
        insert: (row) => insertSession(this.d.db, row),
        removeInserted: () => deleteSession(this.d.db, id),
        markRunning: (recreated, agent) => {
          setAutoEnd(this.d.db, id, 0);
          if (recreated && agent) setSessionAgent(this.d.db, id, agent);
          updateSession(this.d.db, id, { status: "running", last_active_at: this.now() });
          logEvent(this.d.db, id, "remote-resume", { recreated });
        },
        now: () => this.now(),
      });
      return { session, cwd: route.cwd };
    }));
  }

  /** A default-account continuation already owns the lifecycle lock. Its nested
   * dispatcher callbacks may confirm this exact live workspace, but cannot
   * reconcile a row, start a container, create an alias, or restore anything. */
  private async confirmCodexRemoteLaunch(id: string, route: RemoteRoute, scope: symbol): Promise<{ session: SessionRow; cwd: string }> {
    const matches = (row: SessionRow | null | undefined) => row && row.status === "running" && row.agent === "codex"
      && row.id === id && row.container === route.container && row.folder === route.restore.folder
      && row.project === route.restore.project && row.repo === route.restore.repo && row.solo === route.restore.solo
      && (row.worktree ?? null) === route.restore.worktree;
    if (!matches(getSession(this.d.db, id))) throw new SessionBusyError(id, "switch");
    // Compare the persisted raw bind source: resolving a symlink here could
    // hide that its persistent alias exists at a different path than route.cwd.
    const observed = await inspectCanonicalWorkspace(id);
    const latest = loadRemoteRoute(id, this.d.root);
    const session = getSession(this.d.db, id);
    if (codexRemoteLaunchScope(this.d.inFlight, id) !== scope || !matches(session)
      || latest.cwd !== route.cwd || JSON.stringify(latest.restore) !== JSON.stringify(route.restore)
      || observed.state !== "running" || observed.workspace !== route.cwd || observed.canonicalMount !== true) {
      throw new SessionBusyError(id, "switch");
    }
    return { session: session!, cwd: route.cwd };
  }

  // Reconcile only a verified external start; never pull, recreate, or start an agent.
  async markExternallyStarted(id: string): Promise<SessionRow> {
    assertNotMac(getSession(this.d.db, id), "External start");
    const scope = codexRemoteLaunchScope(this.d.inFlight, id);
    if (scope) return (await this.confirmCodexRemoteLaunch(id, loadRemoteRoute(id, this.d.root), scope)).session;
    return this.locked([id], "external-resume", async () => {
      const session = getSession(this.d.db, id);
      if (!session) throw new ExternalStartError(`Unknown session ${id}`, "unknown");
      if (await containerState(session.container) !== "running") {
        throw new ExternalStartError(`Session ${id} container is not running`, "not-running");
      }
      if (session.status !== "running") {
        setAutoEnd(this.d.db, id, 0);
        updateSession(this.d.db, id, { status: "running", last_active_at: this.now() });
        logEvent(this.d.db, id, "external-resume");
      }
      return getSession(this.d.db, id)!;
    });
  }

  async restartSolo(id: string) {
    return this.locked([id], "restart", async () => {
      const s = getSession(this.d.db, id);
      assertNotMac(s, "Restart");
      if (!s) throw new RestartError(`Unknown session ${id}`, "unknown");
      if (s.solo !== 1) throw new RestartError(`${id} is not a claudeSolo session`, "not-solo");
      const observed = await inspectCanonicalWorkspace(id);
      if (observed.state !== "stopped") throw new RestartError(`${id} is not stopped (state: ${observed.state})`, "not-stopped");
      const ws = workspacePath(this.d.root, s.folder, s.project, s.repo);
      if (canonical(observed.workspace!) !== canonical(ws)) throw new Error("Container workspace differs from the recorded session; refusing recreation");
      const staleCanonicalMount = !observed.canonicalMount;

      const agent = s.agent ?? "claude";
      // Same trap as in open() (see proxyEnvStale above): this container is
      // STOPPED, so a mere startContainer does not change the environment — if an
      // old/empty proxy key or model stayed in it, after unlocking the vault the user would get
      // a reopened session with the same "unlock the vault" message forever. `running:
      // false` lets proxyEnvStale return true right away once the fresh env differs — for
      // a stopped session there is nothing to lose (the workspace is a bind mount), though the replace waits for the
      // old container's offsite backup (preserveBeforeReplace).
      const staleProxy = await this.proxyEnvStale(await containerEnv(id), agent, false);
      if (staleProxy || staleCanonicalMount) {
        this.revokeShares(id);
        await this.preserveBeforeReplace(id, s.container);
        if (staleCanonicalMount) await removeStoppedWorkspaceContainer(observed);
        else await removeContainer(id);
        await this.ensureDind(id);
        await this.runContainer(await this.runOpts(id, ws, s.port_base, s.project, s.repo, agent, storedRuntime(s)));
        logEvent(this.d.db, id, "recreate", { reason: staleCanonicalMount ? "canonical-workspace" : "proxy-env" });
      } else {
        await startContainer(id);
      }
      updateSession(this.d.db, id, { status: "running", last_active_at: this.now() });
      logEvent(this.d.db, id, "restart-solo");
    });
  }

  /** `keepWorktree`: do NOT delete the session's working directory. Passed by endSessionKeepingWork (autoEnd.ts: the
   *  cleanup after a scheduled run, and a settle's end) when uncommitted work remained in the directory; the ended
   *  transcript records where it stayed. It is not passed on a manual End (F9, `dev end`): there a human is in the
   *  loop and the text tells them what will happen.
   *  `force` (Mac rows only): end even though the Mac worktree has uncommitted changes; without it the listener
   *  refuses them (ListenerError 409 "uncommitted"). The record of an end cut short by a restart does not keep it,
   *  so a resumed forced end runs unforced and fails loudly on such changes. */
  async end(id: string, soloAction: "keep" | "delete" = "keep", opts: { keepWorktree?: boolean; force?: boolean } = {}) {
    return this.locked([id], "end", async () => {
      const s = getSession(this.d.db, id);
      if (!s) throw new Error(`Unknown session ${id}`);
      // Written down for the next devd: a restart mid-end (a deploy) leaves it behind and startup finishes it (endsInFlight.ts).
      putEndInFlight(this.d.db, id, soloAction, opts.keepWorktree ?? false, this.now());
      try {
        if (isMacSession(s)) await this.endMacLocked(s, opts);
        else await this.endLocked(s, soloAction, opts);
      }
      catch (e) {
        // The backup stops the container before archiving: a failed end must not leave the row saying "running"
        // (a resumed end's session was skipped by startup recovery, so nothing else would correct it).
        // Only a container docker reports as exited: "missing" is also any failed inspect (docker down, a timeout).
        // Reading it must not replace the end's own error. A Mac row has no container: it stays as it was.
        if (!isMacSession(s) && getSession(this.d.db, id)) {
          try { if (await containerState(s.container) === "exited") updateSession(this.d.db, id, { status: "stopped" }); }
          catch (inspectErr) { console.error(`after the failed end of ${id}, reading its container failed:`, inspectErr); }
        }
        throw e;
      }
      finally { deleteEndInFlight(this.d.db, id); }
    });
  }

  /** A Mac session ends on the Mac: the listener stops its tmux session and removes the worktree (unless kept), and
   *  refuses uncommitted changes unless forced. Only then does devd let go of its side: the transcript (the mirror's
   *  store, read to its end), the lease, the row and its hook secret. There is no container, Borg backup, dind or own bare clone to handle. A
   *  refusal (or the Mac not answering) leaves everything as it was, so the owner can commit, force or retry. */
  private async endMacLocked(s: SessionRow, opts: { keepWorktree?: boolean; force?: boolean }) {
    const id = s.id;
    const mac = this.d.mac;
    if (!mac) throw new MacUnavailableError("Mac sessions are not configured: set DEVD_MAC_URL");
    mac.requireOnline();
    const force = opts.force ?? false;
    // A continue that adopted an ended session's kept worktree and never heard back left this row on it: until the
    // adoption is confirmed (clearEndedKeptWorktree) it is the ended session's work, which no end may remove.
    const keepWorktree = (opts.keepWorktree ?? false) || (!!s.local_worktree
      && this.d.db.query(`SELECT 1 FROM ended_sessions WHERE host='mac' AND kept_worktree=? LIMIT 1`).get(s.local_worktree) !== null);
    // Asked before the final transcript read, which can take a minute on a long session: the end route answers 202
    // after 20 s, and the files list of this refusal must reach the client while it still waits. Only a files list
    // refuses here. An unknown status (null: the worktree folder is gone, or git failed) and a session the listener has
    // no record of (404 no-session) go on: the listener's own end decides, cleaning up what is gone and refusing
    // status-unknown itself when the folder exists and git fails.
    if (!force && !keepWorktree) {
      let files: string[] | null;
      try { files = await mac.changes(id); }
      catch (e) { if (e instanceof ListenerError && e.status === 404 && e.code === "no-session") files = null; else throw e; }
      if (files !== null && files.length > 0) throw new ListenerError(409, `${id} has uncommitted changes`, "uncommitted", files);
    }
    // As on the VPS: a live read while the pane is there pins the conversation the agent is on; the read after the
    // Mac stopped the session takes it to its end. A refused end archives nothing: the mirror keeps its store.
    const live = await this.d.finalizeTranscript?.(s);
    const r = await mac.end(id, { force, keepWorktree });
    const final: { truncated: boolean; threadNote?: string } | undefined = (await this.d.finalizeTail?.(s)) ?? live;
    this.revokeShares(id);
    await this.killSshAgent(id);
    rmSync(this.controlDir(id), { recursive: true, force: true });
    this.d.releaseThread?.(id, true);
    // The row cannot tell "the listener did not report a head" (an older listener, or a malformed answer) from "the
    // branch is gone": both are NULL. The end event carries the difference; a continue (Task 5) must refuse on a
    // NULL head with a message that covers both.
    const reported = r.head === undefined ? "the listener did not report it"
      : r.head !== null && !(typeof r.head === "string" && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(r.head)) ? "the listener reported an invalid commit" : null;
    if (reported !== null && r.head !== undefined) console.error(`${id}: the listener's end answered an invalid branch head, recorded as unknown`);
    const head = reported === null ? r.head : null;
    this.keepTranscript(s, this.keepChats(id), final?.truncated ?? false, r.keptWorktree, final?.threadNote, head);
    deleteGitStat(this.d.db, id);
    // As on the VPS: the Mac side is already gone, so a failed release must not leave an orphaned row.
    try { releaseLeasesForSession(this.d.db, id, this.now()); }
    catch (e) { console.error(`release lease for ${id} failed:`, e); }
    deleteSession(this.d.db, id);
    logEvent(this.d.db, id, "end", reported === null ? { host: "mac", force } : { host: "mac", force, branchHead: reported });
  }

  private async endLocked(s: SessionRow, soloAction: "keep" | "delete", opts: { keepWorktree?: boolean }) {
      const id = s.id;
      // Sharing belongs to the session, not the container — it ends with it (end/delete), but survives
      // stop/restart (that goes through stop(), not end()).
      this.revokeShares(id);
      // Native history may resume after end(): retain its exact files, including uncommitted work.
      // Validate authority BEFORE removing Docker or files; malformed registry fails closed.
      const keepRemote = retainRemoteWorkspace(s, this.d.root);
      // A live read while the container runs pins the conversation the agent is on (a stopped container has no pane to
      // ask); the backup stops the container, possibly many minutes later; the read after it takes that conversation
      // to its end from the host.
      const live = await this.d.finalizeTranscript?.(s);
      await this.d.preserveForEnd?.(s.container);
      const final: { truncated: boolean; threadNote?: string } | undefined = (await this.d.finalizeTail?.(s)) ?? live;
      await removeContainer(id);
      // The worktree belongs to the session, so it goes with it — except for `keepWorktree` (see above).
      // The branch does NOT: there may be work in progress on it and deleting it quietly when the window is closed
      // would be destructive. Orphaned branches are an acceptable price.
      // `worktree === null` means a repo in the old form with a SHARED workspace — that one
      // must not be deleted, it also belongs to the other sessions over the same repo.
      const git = sessionGit(this.d.root, s);
      // An own bare clone (DEVBOX-182) holds the session's branches: they go back to the repo's bare
      // clone first, kept worktree or not, so that ending still loses nothing. The container is gone,
      // so nothing writes the own bare while git reads it. A failure throws: the own bare must stay.
      if (git?.own && existsSync(git.own)) {
        const moved = await fetchBackBranches(git.main, git.own, new Date(this.now()));
        logEvent(this.d.db, id, "branches-returned", { branches: moved });
      }
      // A kept worktree keeps its own bare clone too: git in it needs it.
      if (git && s.worktree && !opts.keepWorktree && !keepRemote) {
        if (git.own) {
          // Its registration lives in the own bare, so both go together, without git: a shared session's
          // own bare stays restricted for safeGit even now. Every branch is in the repo's bare (above).
          rmSync(s.worktree, { recursive: true, force: true });
          rmSync(git.own, { recursive: true, force: true });
          releaseAdoptedRegistrations(git.main, git.own);   // an adopted older session pinned its objects there
        } else {
          await removeWorktree(git.main, s.worktree);
        }
      }
      this.d.revokePlaceholder?.(id);   // the dummy must not outlive the session it belonged to
      await this.cleanupDind(id, false);
      await this.killSshAgent(id);
      rmSync(this.controlDir(id), { recursive: true, force: true });
      // Transcripts outlive the session: the user returns to old conversations, so they move to
      // _chat-archive instead of piling up under _claude-projects or being deleted.
      // The chat store is released only now: until the container is gone the bridge may still send events, and
      // the store takes them (isEnding keeps readers out). Closed here, it is archived with no handle open.
      this.d.releaseThread?.(id, true);
      // Recorded only when it is on disk: an earlier, cut-short run of this end may have removed it already.
      const kept = s.worktree && opts.keepWorktree && existsSync(s.worktree) ? s.worktree : null;
      this.keepTranscript(s, this.keepChats(id), final?.truncated ?? false, kept, final?.threadNote);
      deleteGitStat(this.d.db, id);
      // The lease belongs to the session — without releasing it the account would look occupied until the
      // period expires and the poller would needlessly keep it at the fast cadence. An error here must not, however,
      // leave an orphaned session row (the container is already gone, the row below still has to be
      // deleted) — like prodMounts/accountMounts, a failure of a side
      // effect must do no more harm than if it were missing entirely.
      try { releaseLeasesForSession(this.d.db, id, this.now()); }
      catch (e) { console.error(`release lease for ${id} failed:`, e); }
      if (s.solo === 1 && soloAction === "delete") {
        rmSync(workspacePath(this.d.root, s.folder, s.project, s.repo), { recursive: true, force: true });
      }
      deleteSession(this.d.db, id);
      logEvent(this.d.db, id, "end", { soloAction: s.solo === 1 ? soloAction : undefined, ...(keepRemote ? { retainedRemoteWorkspace: true } : {}) });
  }
}
