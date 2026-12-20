import Foundation
import os

// Mirror of the TypeScript types from `dashboard/src/api.ts` — dashboard/src/api.ts is the source of truth for
// shapes. Keys are 1:1 with JSON (no CodingKeys renaming); TS `?` and `| null` both map to
// Swift Optional. Decodable only for now — Encodable will be added where the app POSTs.

// MARK: - Health

/// `/api/health` response — used by onboarding (`AppModel.testConnection`) to verify
/// devd reachability and show the version to the user.
struct HealthResponse: Decodable {
    let ok: Bool
    let version: String
}

// MARK: - Sessions / Live

/// Container-to-host port mapping (devbox).
struct SessionPort: Decodable {
    let host: Int
    let container: Int
}

/// Tolerant decoding: an unknown `rawValue` falls into `.unknown` instead of failing the whole decode.
/// The list of agents (and states) in devd changes (even several times a month) — an app on an older version
/// cannot know all of it, but a new value must not break decoding of `/api/stats/live` (the
/// `sessions` array). Custom `init(from:)` instead of the automatic synthesis from `RawRepresentable`.
enum ClaudeState: String, Decodable {
    case working, waiting, idle
    case unknown

    init(from decoder: Decoder) throws {
        let raw = try decoder.singleValueContainer().decode(String.self)
        self = ClaudeState(rawValue: raw) ?? .unknown
    }
}

enum AgentName: String, Decodable {
    case claude
    case claudeGemini = "claude-gemini"
    case claudeOpenrouter = "claude-openrouter"
    case codex
    case grok
    case antigravity
    case vibe
    case unknown

    init(from decoder: Decoder) throws {
        let raw = try decoder.singleValueContainer().decode(String.self)
        self = AgentName(rawValue: raw) ?? .unknown
    }
}

enum SessionStatus: String, Decodable {
    case running, stopped
}

struct SessionLive: Decodable {
    let id: String
    let folder: String
    let project: String
    let repo: String
    let container: String
    let port_base: Int
    let status: SessionStatus
    let solo: Int
    let created_at: Int
    let last_active_at: Int
    let ports: [SessionPort]
    let claudeState: ClaudeState
    let cpuPct: Double
    let memBytes: Double
    let workspace: String
    let important: Int
    /// Account from the active lease; nil = session outside the pool (old container without profile
    /// mounts, or the pool is not configured).
    let accountId: String?
    /// Nickname set in the session manager (`dev`); nil/empty = no nickname.
    let name: String?
    let critic: Int?
    let agent: AgentName?
    /// The container was shared and has not been rebuilt yet → still restricted (devd/src/shareTaint.ts).
    /// Missing on older devd → nil = no.
    let tainted: Bool?
    /// The session's own git worktree, which ending the session deletes; nil = a shared workspace (repo in the old
    /// shape), which ending leaves alone (devd/src/db.ts `worktree`).
    let worktree: String?
    /// tmux or chat (devd/src/db.ts `runtime`); nil from an older devd.
    let runtime: InboxItem.Runtime?
    /// 1 = the owner muted the session's notifications (devd/src/db.ts `notify_muted`); nil from an older devd.
    let notify_muted: Int?
    /// A live share link exists, so devd sends none of its notifications (devd/src/notify.ts mutedReason); nil from
    /// an older devd. The server's flag is the only rule the apps follow.
    let shared: Bool?
    /// Where the session runs; nil from an older devd (a VPS session).
    let host: SessionHost?
    /// A Mac session whose Mac listener is unreachable; nil for a VPS session or from an older devd.
    let hostOffline: Bool?
    /// A Mac session's repo folder on the Mac; nil otherwise.
    let local_path: String?

    private enum CodingKeys: String, CodingKey {
        case id, folder, project, repo, container, port_base, status, solo, created_at,
             last_active_at, ports, claudeState, cpuPct, memBytes, workspace, important,
             accountId, name, critic, agent, tainted, worktree, runtime, notify_muted, shared,
             host, hostOffline, local_path
    }

    /// Custom `init(from:)`: `cpuPct`/`memBytes` tolerantly `decodeIfPresent ?? 0` — devd
    /// sends them as fractions (`memBytes: 618974003.2`) and older/outlier payloads may omit them
    /// entirely. A missing or fractional metric of one session must not break decoding of
    /// the whole `sessions` array.
    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decode(String.self, forKey: .id)
        folder = try c.decode(String.self, forKey: .folder)
        project = try c.decode(String.self, forKey: .project)
        repo = try c.decode(String.self, forKey: .repo)
        container = try c.decode(String.self, forKey: .container)
        port_base = try c.decode(Int.self, forKey: .port_base)
        status = try c.decode(SessionStatus.self, forKey: .status)
        solo = try c.decode(Int.self, forKey: .solo)
        created_at = try c.decode(Int.self, forKey: .created_at)
        last_active_at = try c.decode(Int.self, forKey: .last_active_at)
        ports = try c.decode([SessionPort].self, forKey: .ports)
        claudeState = try c.decode(ClaudeState.self, forKey: .claudeState)
        cpuPct = try c.decodeIfPresent(Double.self, forKey: .cpuPct) ?? 0
        memBytes = try c.decodeIfPresent(Double.self, forKey: .memBytes) ?? 0
        workspace = try c.decode(String.self, forKey: .workspace)
        important = try c.decode(Int.self, forKey: .important)
        accountId = try c.decodeIfPresent(String.self, forKey: .accountId)
        name = try c.decodeIfPresent(String.self, forKey: .name)
        critic = try c.decodeIfPresent(Int.self, forKey: .critic)
        agent = try c.decodeIfPresent(AgentName.self, forKey: .agent)
        tainted = try c.decodeIfPresent(Bool.self, forKey: .tainted)
        worktree = try c.decodeIfPresent(String.self, forKey: .worktree)
        runtime = try c.decodeIfPresent(InboxItem.Runtime.self, forKey: .runtime)
        notify_muted = try c.decodeIfPresent(Int.self, forKey: .notify_muted)
        shared = try c.decodeIfPresent(Bool.self, forKey: .shared)
        host = try c.decodeIfPresent(SessionHost.self, forKey: .host)
        hostOffline = try c.decodeIfPresent(Bool.self, forKey: .hostOffline)
        local_path = try c.decodeIfPresent(String.self, forKey: .local_path)
    }
}

struct LiveStats: Decodable {
    struct Disk: Decodable {
        let usedBytes: Int
        let totalBytes: Int
    }
    let sessions: [SessionLive]
    let disk: Disk
}

struct SessionUsage: Decodable {
    let id: String
    let cost: Double
    /// `Double`, not `Int` — tolerant of fractional values from devd; display (`Format.compactNumber`)
    /// rounds by itself.
    let tokens: Double
}

/// Custom `init(from:)` in an extension (the memberwise init stays): missing `tokens` = 0, as
/// tolerant as the metrics in `SessionLive` — one row without tokens must not break the whole array.
extension SessionUsage {
    private enum CodingKeys: String, CodingKey { case id, cost, tokens }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.init(
            id: try c.decode(String.self, forKey: .id),
            cost: try c.decode(Double.self, forKey: .cost),
            tokens: try c.decodeIfPresent(Double.self, forKey: .tokens) ?? 0
        )
    }
}

// MARK: - Stats / Totals / Range

struct Totals: Decodable {
    let hoursToday: Double
    let tokensToday: Int
    let costToday: Double
    let costMonth: Double
    let commitsToday: Int
    let unpushed: Int
}

struct HostStat: Decodable {
    let key: String
    let cost: Double
    let tokens: Int
    let hours: Double
}

struct Quantiles: Decodable {
    let count: Int
    let avg: Double
    let p50: Double
    let p90: Double
}

struct RangeStats: Decodable {
    struct PeriodTotals: Decodable {
        let cost: Double
        let tokens: Int
        let hours: Double
    }
    struct DailyPoint: Decodable {
        let day: Int
        let cost: Double
        let tokens: Int
        let hours: Double
    }
    struct HourlyPoint: Decodable {
        let hour: Int
        let cost: Double
        let hours: Double
    }
    struct ProjectEntry: Decodable {
        let project: String
        let cost: Double
        let tokens: Int
    }
    struct ModelEntry: Decodable {
        let model: String
        let cost: Double
        let tokens: Int
    }
    struct RepoEntry: Decodable {
        let repo: String
        let cost: Double
        let tokens: Int
    }
    struct Prompts: Decodable {
        let chars: Quantiles
        let waitMs: Quantiles
    }
    struct HostDaily: Decodable {
        let host: String
        let days: [DailyPoint]
    }

    let from: Int
    let to: Int
    /// Active project filter, nil = the whole devbox.
    let project: String?
    let totals: PeriodTotals
    let previous: PeriodTotals
    let daily: [DailyPoint]
    let hourly: [HourlyPoint]
    let projects: [ProjectEntry]
    let models: [ModelEntry]
    let repos: [RepoEntry]
    let prompts: Prompts
    let hosts: [HostStat]
    let hostsPrevious: [HostStat]
    let accounts: [HostStat]
    let dailyByHost: [HostDaily]
}

// MARK: - Tree / Config

/// `bare` = the new repo shape (bare clone, own worktree + branch per session); without it the
/// second session shares files and branch with the first. Optional — older devd does not send it.
struct TreeRepo: Decodable {
    let name: String
    let cloneUrl: String
    let provider: String
    let cloned: Bool
    let bare: Bool?
    let agent: AgentName?
}

struct TreeProject: Decodable {
    let folder: String
    let project: String
    let repos: [TreeRepo]
    let soloAgent: AgentName?
}

/// devd configuration (`/api/config`). The server also sends `folders`/`settings` and other free-form fields,
/// but the config editor comes only in stage G — for now we read just the version.
struct DevdConfig: Decodable {
    let version: Int?
}

/// `GET /api/open-progress`: what a running open of a repo is doing (devd/src/sessions.ts `OpenProgress`). `step` stays a
/// string: a newer devd may add one, shown by its raw name.
struct OpenProgress: Decodable, Equatable {
    /// git's own progress line (devd/src/git.ts `CloneProgress`).
    struct Git: Decodable, Equatable {
        let phase: String
        let percent: Double
        var detail: String? = nil
    }
    let step: String
    var clone: Git? = nil
    var git: Git? = nil
    /// What the container step is doing (file ownership, the docker sidecar, the start).
    var detail: String? = nil
    /// The `requestId` its open was sent with; nil when it had none, or from a devd before the field.
    var requestId: String? = nil
    /// When each step devd entered started and ended (devd/src/sessions.ts `OpenPhase`), in ms of devd's monotonic
    /// clock: only differences mean anything. nil from a devd before the field.
    var phases: [Phase]? = nil
    /// devd's monotonic clock when the report was read.
    var now: Double? = nil

    struct Phase: Decodable, Equatable {
        let step: String
        let startedAt: Double
        var endedAt: Double? = nil
    }
}

/// `POST /api/sessions` (open/openSolo) response — mirrors `OpenResult` from `dashboard/src/api.ts`.
struct OpenResult: Decodable {
    struct Session: Decodable {
        let id: String
        let folder: String
        let project: String
        let repo: String
        let container: String
        let status: SessionStatus
        let solo: Int
        /// The runtime devd started or joined (it picks the default when the app names none); nil from an older devd.
        let runtime: InboxItem.Runtime?
    }
    /// Present only when the repo had to be fetched/updated; `status == "conflict"` means
    /// the session was already running and the agent is now resolving the merge itself (see `NewSessionSheet` messages).
    struct Pull: Decodable {
        let status: String
        let files: [String]?
    }
    let session: Session
    let created: Bool
    let pull: Pull?
    let claudePrompt: String?
    /// Why devd started the session in the other runtime than its default (the default cannot run the agent).
    let runtimeNotice: String?
    /// Every step of the open, all ended; nil when it rejoined a running session, or from a devd before the field.
    var phases: [OpenProgress.Phase]? = nil
}

// MARK: - Auth

struct AuthProvider: Decodable {
    let loggedIn: Bool
    let detail: String
}

struct AuthStatus: Decodable {
    let claude: AuthProvider
    let codex: AuthProvider
    let proxyCodex: AuthProvider
    let proxyXai: AuthProvider
    let grok: AuthProvider
    // Optional — older devd does not send these fields yet.
    let antigravity: AuthProvider?
    let proxyAntigravity: AuthProvider?
}

// MARK: - Vault

/// `GET /api/vault` and `POST /api/vault/unlock` response — mirrors `VaultStatus` from
/// `dashboard/src/vaultView.ts`.
struct VaultStatus: Decodable {
    let locked: Bool
}

// MARK: - Accounts

struct UsageLimit: Decodable {
    let kind: String
    let percent: Double?
    let severity: String?
    let resetsAt: Int?
    let modelName: String?
    let isActive: Bool
}

struct AccountLeaseView: Decodable {
    enum Client: String, Decodable {
        case mac, devbox
    }
    let client: Client
    let sessionId: String?
    let label: String?
    let createdAt: Int
}

struct AccountView: Decodable {
    let id: String
    let label: String
    let disabled: Bool
    let quarantined: Bool
    let fiveHourPct: Double?
    let fiveHourResetsAt: Int?
    let sevenDayPct: Double?
    let sevenDayResetsAt: Int?
    let limits: [UsageLimit]
    let fetchedAt: Int?
    let error: String?
    /// Consecutive errors (0 = the last poll succeeded). Older devd does not send the field.
    let errorCount: Int
    /// `orgId` = organization recorded when the account was set up, `observedOrgId` = the one the API
    /// reported at the last measurement. A mismatch means the profile logged in elsewhere.
    let orgId: String?
    let observedOrgId: String?
    let leases: [AccountLeaseView]
}

/// Effective pool settings from devd — the app must not guess them.
struct AccountPoolView: Decodable {
    let thresholdPct: Double
    let spilloverPct: Double
    let preferredAccountId: String?
    let projectAccounts: [String: String]
    let soloAccountId: String?
}

/// `/api/accounts` response — an anonymous shape from api.ts, named here for decoding.
struct AccountsResponse: Decodable {
    let accounts: [AccountView]
    let pool: AccountPoolView
}

// MARK: - Subscriptions (Codex / Grok)

/// Tolerant decoding as with `ClaudeState`/`AgentName` — a new state from the server must not break
/// decoding of `/api/subscriptions/*`.
enum SubscriptionState: String, Decodable {
    case ok
    case signedOut = "signed-out"
    case staleLogin = "stale-login"
    case error
    case unknown

    init(from decoder: Decoder) throws {
        let raw = try decoder.singleValueContainer().decode(String.self)
        self = SubscriptionState(rawValue: raw) ?? .unknown
    }
}

struct CodexWindowView: Decodable {
    enum Kind: String, Decodable {
        case primary, secondary
    }
    let kind: Kind
    let usedPct: Double?
    let windowMinutes: Int?
    let resetsAt: Int?
}

struct CodexSubscriptionView: Decodable {
    struct Credits: Decodable {
        let balance: Double?
        let unlimited: Bool
        let hasCredits: Bool
    }
    /// `state` comes from the server deliberately precomputed — the app must not infer it from a combination of
    /// empty windows and `error`.
    let state: SubscriptionState
    let planType: String?
    let windows: [CodexWindowView]
    let credits: Credits?
    let limitReached: String?
    let fetchedAt: Int
    let error: String?
}

/// `/api/subscriptions/codex` response.
struct CodexSubscriptionResponse: Decodable {
    let codex: CodexSubscriptionView?
}

/// `usedPct: nil` is NOT zero — SuperGrok does not expose a percentage and the card draws a dash for nil.
struct GrokSubscriptionView: Decodable {
    let state: SubscriptionState
    let tier: String?
    let usedPct: Double?
    let resetsAt: Int?
    let fetchedAt: Int
    let error: String?
}

/// `/api/subscriptions/grok` response.
struct GrokSubscriptionResponse: Decodable {
    let grok: GrokSubscriptionView?
}

// MARK: - cc-upkeep

struct CcSessionStatus: Decodable {
    let id: String
    let project: String
    let repo: String
    let version: String?
    let panes: Int?
    let stalePanes: Int?
    let busyPct: Double?
}

struct CcStatus: Decodable {
    let latest: String?
    let image: String?
    let sessions: [CcSessionStatus]
}

// MARK: - Switch account / switch agent

/// `POST /api/sessions/:id/switch-account` response (devd/src/accountSwitch.ts). An exact copy of the
/// shape from `dashboard/src/api.ts` — fields are REQUIRED, not optional. `unchanged` is SUCCESS: the panel
/// on the target account was already running and was deliberately not restarted, so it would not lose an in-progress turn.
struct SwitchAccountResponse: Decodable {
    enum Outcome: String, Decodable {
        case restarted
        case alreadyOnAccount = "already-on-account"
        case didNotExit = "did-not-exit"
        case didNotReturn = "did-not-return"
        case stuckOnDialog = "stuck-on-dialog"
        case unknownSession = "unknown-session"
    }
    struct Pane: Decodable {
        let target: String
        let outcome: Outcome
    }
    let ok: Bool
    let accountId: String?
    let label: String?
    /// Target account == the one the session was already running on — nothing was restarted.
    let unchanged: Bool
    /// The target account is over the threshold anyway (the all-exhausted policy branch).
    let exhausted: Bool
    let panes: [Pane]
}

/// `POST /api/sessions/:id/agent` response — live agent (harness) swap, devd/src/agentSwitch.ts.
/// Only `status` travels over the wire; error states (unknown/not-running/in-progress) come as HTTP
/// errors, not in this field.
struct SwitchAgentResponse: Decodable {
    enum Status: String, Decodable {
        case unchanged
        case noAgent = "no-agent"
        case switched
        case failed
    }
    enum Outcome: String, Decodable {
        case restarted
        case didNotExit = "did-not-exit"
        case didNotReturn = "did-not-return"
        case stuckOnDialog = "stuck-on-dialog"
    }
    struct Pane: Decodable {
        let target: String
        let outcome: Outcome
    }
    let ok: Bool
    let status: Status
    let panes: [Pane]
}

// MARK: - Critic

/// Mirror of `CriticReview` from `dashboard/src/criticView.ts`.
struct CriticReview: Decodable {
    enum Verdict: String, Decodable {
        case ok, issues, error
    }
    let id: Int
    let session_id: String
    let turn_id: String
    let round: Int
    let verdict: Verdict
    let findings: String
    let evidence: String?
    let ms: Int
    let at: Int
}

// MARK: - Terminal share (sharing the terminal via a short-lived link — devd/src/shares.ts)

/// `POST /api/sessions/:id/shares` response — mirrors `CreatedShare` from `dashboard/src/api.ts`.
/// `url` carries the token and is returned ONLY here, once; the app does not store it anywhere (no `Codable`
/// round-trip to disk) — after the share sheet is closed there is no way to show it again, same as on the web.
struct TerminalShare: Decodable {
    let id: String
    let url: String
    let expiresAt: Int
}

/// One row of `GET /api/shares` — mirrors `ActiveShare` from `dashboard/src/api.ts`. Cross-session
/// (the server does not filter it by session_id); `SessionDetailView` filters it itself.
struct ActiveShare: Decodable, Identifiable {
    let id: String
    let session_id: String
    let name: String?
    let created_at: Int
    let expires_at: Int
}

/// One row of `GET /api/shares/history` (devd/src/shares.ts `listShareHistory`): newest first, ended shares too.
/// `name`/`repo` are null once the session is gone; `ended_at` is null while the share is live.
struct ShareHistoryRow: Decodable, Identifiable {
    enum Status: String, Decodable {
        case live, revoked, expired
    }

    let id: String
    let session_id: String
    let name: String?
    let repo: String?
    let created_at: Int
    let expires_at: Int
    let revoked_at: Int?
    let status: Status
    let ended_at: Int?
}

/// `GET /api/sessions/:id/rebuild-progress` (devd sessions.ts `RebuildProgress`), narrowed to how it ended: the apps
/// show a running rebuild as one progress state, without the dashboard's step list.
struct RebuildProgressResponse: Decodable {
    struct Progress: Decodable {
        struct Outcome: Decodable {
            let ok: Bool
            let error: String?
        }
        /// nil while the rebuild runs.
        let outcome: Outcome?
    }
    /// nil = devd knows no rebuild of the session (none started, or its outcome expired).
    let progress: Progress?
}

/// `POST /api/shares/:id/extend` response: the share's new end (the link stays the same).
struct ExtendedShare: Decodable {
    let id: String
    let expiresAt: Int
}

// MARK: - Schedules

struct Schedule: Decodable {
    let id: String
    let name: String
    let cron: String
    let folder: String
    let project: String
    let repo: String
    let clone_url: String
    let prompt: String
    let important: Int
    let enabled: Int
    let last_run_at: Int?
    /// `tmux` or `chat`; nil from a devd before schedules had a runtime (they ran on tmux).
    var runtime: String? = nil
    /// The schedule's own agent; nil = the repository's remembered one.
    var agent: String? = nil
}

// MARK: - Notify log

enum NotifyDecision: String, Decodable {
    case armed, sent, deferred, suppressed, none
}

enum NotifyVerdict: String, Decodable {
    case falsePositive = "false_positive"
    case missing
    case ok
}

struct NotifyLogRow: Decodable {
    let id: Int
    let ts: Int
    let session_id: String
    let event: String
    let decision: NotifyDecision
    let reason: String?
    let inflight: Int
    let teammates: Int
    let agent_session_id: String?
    let detail: String?
    let verdict: NotifyVerdict?
    let verdict_note: String?
    let verdict_at: Int?
}

// MARK: - Prod DB writes

struct ProdWrite: Decodable {
    enum Status: String, Decodable {
        case pending, approved, executed, failed, rejected
    }
    let id: Int
    let ts: Int
    let session_id: String?
    let db: String
    let sql: String
    let status: Status
    let decided_at: Int?
    let result: String?
    let error: String?
}

// MARK: - SSH approvals

/// Mirrors `SshApproval` from `dashboard/src/api.ts` and a row of the `ssh_approvals` table
/// (`devd/src/sshApprovals.ts` is the source of truth for states). `revoked` is a terminal state
/// set by `revokeGrant` alongside clearing `grant_until` — separate from `expired`
/// (timed out without a decision) and `denied` (a human rejected it outright).
///
/// `project`/`repo`/`title` are VERIFIED facts (computed by the server from the session id, `title`
/// validated against the list of keys in 1Password) — `why`/`cwd`/`target` are claims the
/// container made about itself via `srv "<title>" --why "…" [user@host]` and nothing verifies them.
/// `SshApprovalsScreen` must preserve this distinction in the layout, not just describe it.
struct SshApproval: Codable, Identifiable, Equatable {
    let id: String
    let session_id: String?
    let title: String
    let why: String
    let target: String?
    let cwd: String?
    let project: String?
    let repo: String?
    let status: String
    let decided_by: String?
    let created_at: Double
    let decided_at: Double?
    let expires_at: Double
    let grant_until: Double?
    /// Alias from `sshServers` that `target` resolved to on devd (`nil` = no target, or the target
    /// matches no configured server). Also optional because of older devd versions that did not send this
    /// field yet.
    let server: String?
    /// `0`/`1` from devd (`SshApprovalRow.grant_permanent`); optional for the same reason as `server`.
    let grant_permanent: Int?
}

/// `GET /api/ssh-gate` — mirrors `{ enabled: boolean }` from `dashboard/src/api.ts`. `false` means
/// `DEVD_SSH_APPROVAL=off` on the host (break-glass): keys are issued without approval and the app
/// must show a red banner about it, not stay silent (see `SshApprovalsScreen`).
struct SshGate: Decodable {
    let enabled: Bool
}

/// One configured alias (`sshServers` in `devd/src/sshServers.ts`) for a key from `SshKey.servers` —
/// for future use in the request detail (choosing a target by key).
struct SshServerRef: Decodable, Equatable {
    let name: String
    let user: String
    let host: String
    let port: Int
}

/// `GET /api/op/ssh-keys` → `{ keys: SshKey[] }` — mirrors `SshKey` from `dashboard/src/api.ts`.
/// `servers` is optional on top of the TS shape: tolerance for older devd versions that did not send the field yet.
struct SshKey: Decodable, Equatable {
    let title: String
    let vault: String
    let servers: [SshServerRef]?
}

// MARK: - Hardware

struct BeszelSystem: Decodable {
    let id: String
    let name: String
    let status: String
    let agentVersion: String?
    let uptimeSec: Int?
    let cpu: Double
    let memPct: Double
    let diskPct: Double
}

struct SshLogin: Decodable {
    let at: Int
    let user: String
    let ip: String
    let method: String
}

struct PkgEvent: Decodable {
    let at: Int
    let action: String
    let pkg: String
    let version: String
}

struct PendingUpdate: Decodable {
    let pkg: String
    let from: String
    let to: String
}

struct HostReport: Decodable {
    struct DiskInfo: Decodable {
        let totalBytes: Int
        let usedBytes: Int
    }
    let hostname: String?
    let os: String?
    let kernel: String?
    let uptimeSec: Int?
    let bootedAt: Int?
    let disk: DiskInfo?
    let rebootRequired: Bool
    let rebootPkgs: [String]
    let updates: [PendingUpdate]
    let logins: [SshLogin]
    let packages: [PkgEvent]
}

struct BorgArchive: Decodable {
    let name: String
    let at: Int
    let id: String
}

struct BorgRepo: Decodable {
    let archives: [BorgArchive]
    let lastArchiveAt: Int?
    let originalBytes: Int
    let storedBytes: Int
}

struct UnitRun: Decodable {
    let state: String
    let startedAt: Int?
    let finishedAt: Int?
    let nextAt: Int?
    let message: String?
}

struct MachineBackup: Decodable {
    struct PullStep: Decodable {
        let label: String
        let command: String
    }
    let state: String
    let startedAt: Int?
    let finishedAt: Int?
    let nextAt: Int?
    let message: String?
    let repo: BorgRepo?
    let pull: [PullStep]
}

struct Machine: Decodable {
    let id: String
    let label: String
    let beszel: BeszelSystem?
    let host: HostReport?
    let backup: MachineBackup?
    let upgrade: UnitRun?
    let checkedAt: Int
    let errors: [String]
}

struct Monitor: Decodable {
    let id: String
    let name: String
    let type: String
    let url: String?
    let hostname: String?
    let tag: String?
    let up: Bool
    let uptime1d: Double?
    let uptime30d: Double?
    let uptime365d: Double?
    let responseMs: Int?
    let certDaysLeft: Int?
}

struct HardwareSnapshot: Decodable {
    struct StorageBox: Decodable {
        let usedBytes: Int
        let totalBytes: Int
    }
    let updatedAt: Int
    let machines: [Machine]
    let monitors: [Monitor]
    let storageBox: StorageBox?
    let errors: [String]
}

// MARK: - Overview (disk prediction, event log)

/// `/api/stats/disk` response — disk growth prediction, mirrors `DiskStats` from `dashboard/src/api.ts`
/// (server side `DiskPrediction` in `devd/src/aggregate.ts`). `daysLeft: nil` = growth cannot be
/// estimated (fewer than two history samples, or usage is not growing).
struct DiskStats: Decodable {
    let usedBytes: Int
    let totalBytes: Int
    let growthPerDay: Double
    let daysLeft: Double?
}

/// A row from `/api/events` — mirrors `ActivityEvent` from `dashboard/src/api.ts`. `session_id`/`data`
/// are missing for system events (host/scheduler), not only on a decoding error.
struct ActivityEvent: Decodable {
    let id: Int
    let ts: Int
    let session_id: String?
    let type: String
    let data: String?
}

/// Paged `/api/events` response — the server returns it instead of a bare array as soon as the request carries
/// `offset` (see `api.eventsPaged` in `dashboard/src/api.ts`); `LogScreen` therefore always sends an offset,
/// even on the first page. Mirrors `EventPage`.
struct EventPage: Decodable {
    let items: [ActivityEvent]
    let total: Int
    let types: [String]
}

// MARK: - Work hours (/api/stats/work)

/// Worked hours — wall-clock from prompt to end of turn, NOT agent activity (that is in
/// `RangeStats.totals.hours`, metric `claude_code.active_time.total`). Mirrors `WorkHours`
/// from `dashboard/src/api.ts`.
struct WorkHours: Decodable {
    struct ByProject: Decodable, Equatable {
        let project: String
        let hours: Double
        let cappedHours: Double
    }
    struct DailyHours: Decodable, Equatable {
        let day: Int
        let hours: Double
    }
    let totalHours: Double
    let byProject: [ByProject]
    let daily: [DailyHours]
}

// MARK: - Hardware series (/api/hardware/:id/series)

/// One machine history sample from Beszel — mirrors `MachineSample` from `dashboard/src/api.ts`.
struct MachineSample: Decodable {
    let at: Int
    let cpu: Double
    let memPct: Double
    let memUsedGb: Double
    let memTotalGb: Double
    let swapPct: Double
    let diskPct: Double
    let diskUsedGb: Double
    let diskTotalGb: Double
    let diskReadMbs: Double
    let diskWriteMbs: Double
    let netUpKbs: Double
    let netDownKbs: Double
    let load1: Double
    let load5: Double
    let load15: Double
}

/// History window for `GET /api/hardware/:id/series?range=` — mirrors `SeriesRange` from api.ts.
enum SeriesRange: String {
    case oneHour = "1h"
    case sixHours = "6h"
    case twentyFourHours = "24h"
    case sevenDays = "7d"
}

// MARK: - OpenRouter

/// `/api/openrouter` response — 1:1 `OpenrouterView` from `dashboard/src/openrouterView.ts`. The key itself
/// (a secret) is never returned via GET, only `hasKey`.
struct OpenrouterView: Decodable {
    let hasKey: Bool
    let model: String?
}

// MARK: - Chat threads and inbox (shared/thread.ts, devd/src/threadApi.ts)

/// Arbitrary JSON (a tool call's `input`). `null` is a value of its own: a tool started with `input: null` keeps it,
/// as in the dashboard (`it.input !== undefined`).
enum JSONValue: Codable, Equatable {
    case null
    case bool(Bool)
    case number(Double)
    case string(String)
    case array([JSONValue])
    case object([String: JSONValue])

    init(from decoder: Decoder) throws {
        let c = try decoder.singleValueContainer()
        if c.decodeNil() { self = .null }
        else if let b = try? c.decode(Bool.self) { self = .bool(b) }
        else if let n = try? c.decode(Double.self) { self = .number(n) }
        else if let s = try? c.decode(String.self) { self = .string(s) }
        else if let a = try? c.decode([JSONValue].self) { self = .array(a) }
        else { self = .object(try c.decode([String: JSONValue].self)) }
    }

    func encode(to encoder: Encoder) throws {
        var c = encoder.singleValueContainer()
        switch self {
        case .null: try c.encodeNil()
        case .bool(let b): try c.encode(b)
        case .number(let n): try c.encode(n)
        case .string(let s): try c.encode(s)
        case .array(let a): try c.encode(a)
        case .object(let o): try c.encode(o)
        }
    }

    /// Indented JSON for the tool call's details (keys sorted, so the same input always reads the same).
    var pretty: String {
        guard let data = try? JSONSerialization.data(withJSONObject: foundation, options: [.prettyPrinted, .sortedKeys, .fragmentsAllowed, .withoutEscapingSlashes]),
              let text = String(data: data, encoding: .utf8) else { return "(input not printable)" }
        return text
    }

    private var foundation: Any {
        switch self {
        case .null: return NSNull()
        case .bool(let b): return b
        case .number(let n): return n
        case .string(let s): return s
        case .array(let a): return a.map(\.foundation)
        case .object(let o): return o.mapValues(\.foundation)
        }
    }
}

struct TokenUsage: Codable, Equatable {
    let input: Int
    let output: Int
    let cacheCreation: Int
    let cacheRead: Int
}

/// The step 5 inbox and thread enums decode tolerantly like `ClaudeState`: a value from a later devd becomes `.unknown`
/// (logged with its raw value) instead of failing the whole `/api/inbox`, thread snapshot or SSE frame.
private let modelsLogger = Logger(subsystem: "com.example.devbox", category: "Models")

private func tolerant<T: RawRepresentable>(_ decoder: Decoder, unknown: T) throws -> T where T.RawValue == String {
    let raw = try decoder.singleValueContainer().decode(String.self)
    if let value = T(rawValue: raw) { return value }
    modelsLogger.notice("unknown \(String(describing: T.self), privacy: .public) value '\(raw, privacy: .public)' from devd")
    return unknown
}

enum RunOrigin: String, Codable {
    case user, agent, continuation, critic
    case unknown
    init(from decoder: Decoder) throws { self = try tolerant(decoder, unknown: .unknown) }
}

enum RequestKind: String, Codable {
    case question, plan, approval
    case unknown
    init(from decoder: Decoder) throws { self = try tolerant(decoder, unknown: .unknown) }
}

/// One row of the conversation (`ThreadItem` in shared/thread.ts).
struct ThreadItem: Codable, Equatable {
    enum Kind: String, Codable {
        case user, assistant, tool, request, notice
        case unknown
        init(from decoder: Decoder) throws { self = try tolerant(decoder, unknown: .unknown) }
    }
    enum Status: String, Codable {
        case streaming, done, open, answered, expired
        case unknown
        init(from decoder: Decoder) throws { self = try tolerant(decoder, unknown: .unknown) }
    }

    var seq: Int
    var runId: String?
    var itemId: String?
    var kind: Kind
    var text: String
    var tool: String?
    var input: JSONValue?
    var output: String?
    var isError: Bool?
    var status: Status?
    /// A user message's images: container paths under `/inbox/<sessionId>/`.
    var attachments: [String]?
    var ts: Int
    /// shared/thread.ts ThreadItem.tone: "warn" for a notice the user has to act on, "recap" for the agent's recap of
    /// the session; nil (or a value of a later devd) is a plain notice.
    var tone: String?

    /// A notice shown raised rather than as a faint line.
    var warns: Bool { tone == "warn" }
    /// The agent's recap of the session (Claude Code's away summary), shown as a block of its own.
    var recap: Bool { tone == "recap" }

    init(seq: Int, runId: String?, itemId: String?, kind: Kind, text: String, tool: String? = nil, input: JSONValue? = nil,
         output: String? = nil, isError: Bool? = nil, status: Status? = nil, attachments: [String]? = nil, ts: Int, tone: String? = nil) {
        self.seq = seq; self.runId = runId; self.itemId = itemId; self.kind = kind; self.text = text; self.tool = tool
        self.input = input; self.output = output; self.isError = isError; self.status = status; self.attachments = attachments; self.ts = ts
        self.tone = tone
    }

    private enum CodingKeys: String, CodingKey { case seq, runId, itemId, kind, text, tool, input, output, isError, status, attachments, ts, tone }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        seq = try c.decode(Int.self, forKey: .seq)
        runId = try c.decodeIfPresent(String.self, forKey: .runId)
        itemId = try c.decodeIfPresent(String.self, forKey: .itemId)
        kind = try c.decode(Kind.self, forKey: .kind)
        text = try c.decode(String.self, forKey: .text)
        tool = try c.decodeIfPresent(String.self, forKey: .tool)
        // Present = a value, JSON null included (decodeIfPresent would turn null into "no input").
        input = c.contains(.input) ? try c.decode(JSONValue.self, forKey: .input) : nil
        output = try c.decodeIfPresent(String.self, forKey: .output)
        isError = try c.decodeIfPresent(Bool.self, forKey: .isError)
        status = try c.decodeIfPresent(Status.self, forKey: .status)
        attachments = try c.decodeIfPresent([String].self, forKey: .attachments)
        ts = try c.decode(Int.self, forKey: .ts)
        tone = try c.decodeIfPresent(String.self, forKey: .tone)
    }
}

struct RunRow: Codable, Equatable {
    enum Status: String, Codable {
        case queued, running, completed, interrupted, failed
        case unknown
        init(from decoder: Decoder) throws { self = try tolerant(decoder, unknown: .unknown) }
    }

    var runId: String
    var origin: RunOrigin
    var status: Status
    /// nil until the bridge has announced its native thread.
    var harness: String?
    var nativeThreadId: String?
    var model: String?
    var queuedAt: Int?
    var startedAt: Int?
    var endedAt: Int?
    /// Seq of the terminal event.
    var endedSeq: Int?
    var usage: TokenUsage?
    var error: String?
    /// Only `rate-limited` (the bridge's `run.failed.reason`); nil otherwise.
    var failureReason: String?
}

struct RequestOption: Codable, Equatable {
    let label: String
    let description: String?
}

/// What `request.opened` carries, plus when it opened.
struct PendingRequest: Codable, Equatable {
    let requestId: String
    let runId: String
    let kind: RequestKind
    let prompt: String
    let options: [RequestOption]?
    let multiSelect: Bool?
    let openedAt: Int
}

struct BackgroundWork: Codable, Equatable {
    /// subagent, workflow, monitor, wakeup, declared-wait or command; shown as is.
    let id: String
    let kind: String
    let label: String
    let holding: Bool
    let until: Int?
}

struct NativeThread: Codable, Equatable {
    let harness: String
    let nativeThreadId: String
    let account: String?
    let model: String?
}

/// What devd knows about a tmux session's `main` pane, its Chat view (shared/mirror.ts `MirrorInfo`, the source of
/// truth). `state`, `activity` and `sendBlock.code` stay strings: the views compare them only with the values they know.
struct MirrorInfo: Decodable, Equatable {
    struct TerminalPrompt: Decodable, Equatable { let text: String }
    struct SendBlock: Decodable, Equatable {
        let code: String
        let message: String
    }
    /// The goal Claude works toward (`/goal`): `since` is when it was set (ms).
    struct Goal: Decodable, Equatable {
        let condition: String
        let since: Int
    }

    /// `live`, `agent-exited`, `no-pane`, `unresolved`, `unsupported`.
    let state: String
    /// The pane agent's label ("Claude Code", "Codex"); nil when none runs.
    let agent: String?
    let conversationId: String?
    /// `idle`, `busy`, `waiting`; nil when unknown.
    let activity: String?
    /// The agent waits for an answer only the terminal can give.
    let terminalPrompt: TerminalPrompt?
    /// Why sending would be refused now (Codex: whenever its terminal title does not name the mirrored thread); nil = devd knows no reason.
    let sendBlock: SendBlock?
    /// Messages typed while the agent worked that are not in its conversation yet, oldest first; nil from a devd that
    /// predates it.
    var queued: [String]? = nil
    /// A live Claude's `/` commands (its own and the skills its transcript lists); nil for any other pane and from a
    /// devd that predates them.
    var commands: [AgentCommand]? = nil
    /// A live Claude's goal still to be met; nil when it has none, for any other pane, and from a devd that predates it.
    var goal: Goal? = nil
}

/// `GET /api/sessions/:id/mirror`: the mirror's thread, in the chat thread's shape, and the pane's info.
struct MirrorResponse: Decodable {
    let snapshot: ThreadSnapshot
    let mirror: MirrorInfo
}

/// Encodable too: the Mac app keeps the threads of its open windows across a relaunch (`ThreadWindows`).
struct ThreadSnapshot: Codable, Equatable {
    var lastSeq: Int
    var seenSeq: Int
    var runs: [RunRow]
    var items: [ThreadItem]
    var pending: [PendingRequest]
    var background: [BackgroundWork]
    var native: NativeThread?
    /// The agent's reasoning effort as devd parsed it (bridge 1.7.0+); nil before one, and from a devd that predates it.
    var effort: ThreadEffort? = nil
    /// The current harness's slash commands (bridge 1.9.0+, shared/thread.ts `commands`): nil when it sent none (an
    /// older bridge, or Codex), and then the composer offers no `/`.
    var commands: [AgentCommand]? = nil
    /// The thread's title from its first user message (shared/thread.ts `topic`): only on GET responses, so a thread
    /// loaded only to some point back is still named as the inbox names it. nil from a devd that predates it.
    var topic: String? = nil

    static let empty = ThreadSnapshot(lastSeq: 0, seenSeq: 0, runs: [], items: [], pending: [], background: [], native: nil)
}

extension ThreadSnapshot {
    /// The effort decodes on its own: an effort of an unexpected shape is logged and read as not reported, never a
    /// thread that fails to load.
    /// Hand-written, so a field added to ThreadSnapshot must be decoded here too, or it is never read.
    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        lastSeq = try c.decode(Int.self, forKey: .lastSeq)
        seenSeq = try c.decode(Int.self, forKey: .seenSeq)
        runs = try c.decode([RunRow].self, forKey: .runs)
        items = try c.decode([ThreadItem].self, forKey: .items)
        pending = try c.decode([PendingRequest].self, forKey: .pending)
        background = try c.decode([BackgroundWork].self, forKey: .background)
        native = try c.decodeIfPresent(NativeThread.self, forKey: .native)
        do {
            effort = try c.decodeIfPresent(ThreadEffort.self, forKey: .effort)
        } catch {
            modelsLogger.error("unreadable thread effort from devd, read as not reported: \(String(describing: error), privacy: .public)")
            effort = nil
        }
        // Like the effort: a list of an unexpected shape is logged and read as none (no `/` menu), never a thread that
        // fails to load.
        do {
            commands = try c.decodeIfPresent([AgentCommand].self, forKey: .commands)
        } catch {
            modelsLogger.error("unreadable command list from devd, read as none: \(String(describing: error), privacy: .public)")
            commands = nil
        }
        topic = try c.decodeIfPresent(String.self, forKey: .topic)
    }
}

/// shared/thread.ts AgentCommand: a slash command the agent runs when a message starts with `/name`.
struct AgentCommand: Codable, Equatable {
    var name: String
    var description: String?
    var hint: String?
}

/// shared/changes.ts SessionFiles: `GET /api/sessions/:id/files?q=` for the composer's `@` picker.
struct SessionFiles: Codable, Equatable {
    var files: [String]
    /// More files matched than were sent.
    var more: Bool?
    /// The repo lists more names than devd reads: files past that point were not searched.
    var listingCapped: Bool?
}

/// shared/thread.ts ThreadEffort. `supported`: the levels the model takes ([] = none, nil = not known yet);
/// `effective`: the level the agent runs at, nil when not known (Claude says it with a reply); `chosen`: the user's
/// pick, nil = the model default; `unchecked` (bridge 1.8.0): while `supported` is nil, the levels the agent takes
/// anyway, checked against the model with the next message (with `model` named, its list could not check them). devd sends only levels it knows (shared/effort.ts).
struct ThreadEffort: Codable, Equatable {
    var model: String?
    var supported: [String]?
    var effective: String?
    var chosen: String?
    var unchecked: [String]? = nil
}

/// The agent bridge's events (image/agent-bridge/src/events.ts). A type this app does not know decodes to
/// `.unknown`, which the thread shows as a notice (as the dashboard does), never silently dropped.
enum BridgeEvent: Decodable, Equatable {
    case threadNative(harness: String, nativeThreadId: String, account: String?, model: String?)
    case runQueued(runId: String, text: String, attachments: [String], origin: RunOrigin?)
    case runStarted(runId: String, origin: RunOrigin, nativeThreadId: String?, model: String?)
    case messageDelta(runId: String, itemId: String, text: String)
    case messageFinal(runId: String, itemId: String, role: String, text: String, attachments: [String]?)
    case toolStarted(runId: String, itemId: String, tool: String, input: JSONValue?)
    case toolFinished(runId: String, itemId: String, isError: Bool, output: String)
    case requestOpened(runId: String, requestId: String, kind: RequestKind, prompt: String, options: [RequestOption]?, multiSelect: Bool?)
    case requestResolved(requestId: String, answer: String?, by: String)
    case backgroundChanged(work: [BackgroundWork])
    case runCompleted(runId: String, nativeThreadId: String, usage: TokenUsage?)
    case runInterrupted(runId: String)
    case runFailed(runId: String, error: String, reason: String?)
    /// `notice` (bridge 1.5.0+): something the user must know about this start, e.g. state.json rebuilt from the log.
    case bridgeStarted(version: String, resumed: Bool, notice: String?)
    /// (bridge 1.5.0+) A notice for the thread that is not about a run. `tone` "recap": Claude Code's recap of the
    /// session, from devd's terminal mirror (ThreadItem.tone).
    case bridgeNotice(text: String, tone: String?)
    /// (bridge 1.11.0) devd's switch confirmation; devd does not stream it, and the thread ignores it.
    case targetApplied
    case unknown(type: String)

    private enum K: String, CodingKey {
        case type, harness, nativeThreadId, account, model, runId, text, attachments, origin, itemId, role, tool, input
        case isError, output, requestId, kind, prompt, options, multiSelect, answer, by, work, usage, error, reason, version, resumed, notice, tone
    }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: K.self)
        let type = try c.decode(String.self, forKey: .type)
        func s(_ k: K) throws -> String { try c.decode(String.self, forKey: k) }
        func o(_ k: K) throws -> String? { try c.decodeIfPresent(String.self, forKey: k) }
        switch type {
        case "thread.native":
            self = .threadNative(harness: try s(.harness), nativeThreadId: try s(.nativeThreadId), account: try o(.account), model: try o(.model))
        case "run.queued":
            self = .runQueued(runId: try s(.runId), text: try s(.text), attachments: try c.decode([String].self, forKey: .attachments),
                              origin: try c.decodeIfPresent(RunOrigin.self, forKey: .origin))
        case "run.started":
            self = .runStarted(runId: try s(.runId), origin: try c.decode(RunOrigin.self, forKey: .origin), nativeThreadId: try o(.nativeThreadId), model: try o(.model))
        case "message.delta":
            self = .messageDelta(runId: try s(.runId), itemId: try s(.itemId), text: try s(.text))
        case "message.final":
            self = .messageFinal(runId: try s(.runId), itemId: try s(.itemId), role: try s(.role), text: try s(.text),
                                 attachments: try c.decodeIfPresent([String].self, forKey: .attachments))
        case "tool.started":
            self = .toolStarted(runId: try s(.runId), itemId: try s(.itemId), tool: try s(.tool),
                                input: c.contains(.input) ? try c.decode(JSONValue.self, forKey: .input) : nil)
        case "tool.finished":
            self = .toolFinished(runId: try s(.runId), itemId: try s(.itemId), isError: try c.decode(Bool.self, forKey: .isError), output: try s(.output))
        case "request.opened":
            self = .requestOpened(runId: try s(.runId), requestId: try s(.requestId), kind: try c.decode(RequestKind.self, forKey: .kind), prompt: try s(.prompt),
                                  options: try c.decodeIfPresent([RequestOption].self, forKey: .options), multiSelect: try c.decodeIfPresent(Bool.self, forKey: .multiSelect))
        case "request.resolved":
            self = .requestResolved(requestId: try s(.requestId), answer: try o(.answer), by: try s(.by))
        case "background.changed":
            self = .backgroundChanged(work: try c.decode([BackgroundWork].self, forKey: .work))
        case "run.completed":
            self = .runCompleted(runId: try s(.runId), nativeThreadId: try s(.nativeThreadId), usage: try c.decodeIfPresent(TokenUsage.self, forKey: .usage))
        case "run.interrupted":
            self = .runInterrupted(runId: try s(.runId))
        case "run.failed":
            self = .runFailed(runId: try s(.runId), error: try s(.error), reason: try o(.reason))
        case "bridge.started":
            self = .bridgeStarted(version: try s(.version), resumed: try c.decode(Bool.self, forKey: .resumed), notice: try o(.notice))
        case "bridge.notice":
            self = .bridgeNotice(text: try s(.text), tone: try o(.tone))
        case "target.applied":
            self = .targetApplied
        default:
            self = .unknown(type: type)
        }
    }
}

struct LoggedEvent: Decodable, Equatable {
    let seq: Int
    let ts: Int
    let event: BridgeEvent
}

/// SSE `thread-snapshot` (and `GET /thread?afterSeq=`): every item and run changed after `afterSeq`.
struct ThreadSnapshotFrame: Decodable {
    let afterSeq: Int
    let snapshot: ThreadSnapshot
}

/// The inbox's sections; `settled` and `snoozed` are shelves (devd/src/sessionAttention.ts).
/// `.unknown` (a section of a later devd) is shown with the idle sessions (`InboxView.group`).
enum InboxSection: String, Decodable {
    case needsYou = "needs_you"
    case working, idle, settled, snoozed
    case unknown
    init(from decoder: Decoder) throws { self = try tolerant(decoder, unknown: .unknown) }
}

enum AttentionReason: String, Decodable {
    case request, failed, completed, disconnected, running, background, queued
    case rateLimited = "rate-limited"
    case bridgeBehind = "bridge-behind"
    case prChecks = "pr-checks"
    case ciFailed = "ci-failed"
    case endFailed = "end-failed"
    case unknown
    init(from decoder: Decoder) throws { self = try tolerant(decoder, unknown: .unknown) }
}

struct Attention: Decodable, Equatable {
    let section: InboxSection
    let reason: AttentionReason?
    /// When that state began (epoch ms; 0 = nothing happened yet).
    let since: Int
    /// Snoozed only: when the snooze ends (epoch ms).
    let until: Int?
}

/// One session in the inbox (`GET /api/inbox`, SSE `inbox`).
struct InboxItem: Decodable, Equatable, Identifiable {
    enum Runtime: String, Decodable {
        case tmux, chat
        case unknown
        init(from decoder: Decoder) throws { self = try tolerant(decoder, unknown: .unknown) }
    }

    let sessionId: String
    let runtime: Runtime
    let title: String
    let project: String
    let repo: String
    let agent: String
    /// The branch devd recorded for the session's worktree; nil when it has none, or from an older devd.
    let branch: String?
    let attention: Attention
    /// Newest user or assistant message of a chat session, clipped; nil for tmux sessions and empty threads.
    let lastText: String?
    /// A short title from the first user message (devd, shared/threadTitle.ts), stable for the thread's life; nil
    /// for tmux, an empty thread, or an older devd.
    let topic: String?
    /// A settle ends the session: when (epoch ms), while devd's undo grace runs; nil when no end is pending or from an
    /// older devd.
    var endsAt: Int? = nil
    /// Why the end after the last settle failed (the session is back in the inbox); nil when none failed.
    var endError: String? = nil
    /// The settle's end runs now (minutes): the row sits in Settled, neither undoable nor continuable yet, until its
    /// transcript replaces it. nil from an older devd.
    var ending: Bool? = nil
    /// Only in POST settle's answer: ms from devd's now to `endsAt`, which bounds the Undo without this device's clock.
    var endsIn: Int? = nil
    /// Why devd's auto rule leaves this quiet session alive ("Uncommitted changes"); nil when nothing holds it.
    var autoEndHold: String? = nil
    /// Where the session runs; nil from an older devd (a VPS session).
    var host: SessionHost? = nil
    /// A Mac session whose Mac listener is unreachable; nil for a VPS session or from an older devd.
    var hostOffline: Bool? = nil

    var id: String { sessionId }
}

/// Where a session runs (devd `sessions.host`). A value from a later devd becomes `.unknown` and gets no tag.
enum SessionHost: String, Decodable {
    case vps, mac
    case unknown
    init(from decoder: Decoder) throws { self = try tolerant(decoder, unknown: .unknown) }
}

/// A git project folder on the Mac (`GET /api/mac/projects`, shared/macHost.ts `MacProject`).
struct MacProject: Decodable, Equatable, Identifiable {
    let name: String
    let path: String
    let origin: String?
    var id: String { path }
}

/// `GET /api/mac/projects`: the project roots, the repos found and the folders the listener left out, with why.
struct MacProjectsList: Decodable, Equatable {
    struct Skipped: Decodable, Equatable {
        let path: String
        let reason: String
    }
    let roots: [String]
    let projects: [MacProject]
    let skipped: [Skipped]
}

/// SSE `inbox` frame: a session's current item, or `{sessionId, removed: true}` when it left the inbox.
enum InboxChange: Decodable, Equatable {
    case item(InboxItem)
    case removed(sessionId: String)

    private enum K: String, CodingKey { case sessionId, removed }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: K.self)
        if c.contains(.removed) {
            self = .removed(sessionId: try c.decode(String.self, forKey: .sessionId))
        } else {
            self = .item(try InboxItem(from: decoder))
        }
    }
}

struct InboxList: Decodable {
    let items: [InboxItem]
}

/// An ended session's read-only transcript (`GET /api/ended`, SSE `inbox-ended`; shared/ended.ts). It sits on the
/// Settled shelf until hidden or purged, 30 days after the end.
struct EndedSession: Decodable, Equatable, Identifiable {
    enum ContinueMode: String, Decodable {
        case resume, handoff
        case unknown
        init(from decoder: Decoder) throws { self = try tolerant(decoder, unknown: .unknown) }
    }

    /// The transcript's id (the session id and when it ended): session ids are reused, this one is not.
    let id: String
    let sessionId: String
    let runtime: InboxItem.Runtime
    let title: String
    let project: String
    let repo: String
    let agent: String
    let branch: String?
    let topic: String?
    let lastText: String?
    let endedAt: Int
    /// What continuing it will do, so the button can say it.
    let continueMode: ContinueMode
    /// How much of the conversation it holds (shared/ended.ts TranscriptState); complete from a devd that predates it.
    var transcript: TranscriptState = .complete
    /// Where the session's worktree stayed on disk because it held uncommitted work when it ended; nil when it was
    /// removed (or from an older devd). Continue starts a new worktree, so the transcript says where this one is.
    var keptWorktree: String? = nil
    /// The kept worktree is no longer on disk (removed since): the transcript says it was kept, not where it is.
    var keptWorktreeRemoved: Bool = false
    /// Where the session ran; nil from a devd that predates Mac sessions. A Mac transcript continues on the Mac.
    var host: SessionHost? = nil

    enum TranscriptState: String, Decodable {
        case complete, truncated, missing
        case unknown
        init(from decoder: Decoder) throws { self = try tolerant(decoder, unknown: .unknown) }
    }

    private enum K: String, CodingKey { case id, sessionId, runtime, title, project, repo, agent, branch, topic, lastText, endedAt, continueMode, transcript, keptWorktree, keptWorktreeRemoved, host }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: K.self)
        id = try c.decode(String.self, forKey: .id)
        sessionId = try c.decode(String.self, forKey: .sessionId)
        runtime = try c.decode(InboxItem.Runtime.self, forKey: .runtime)
        title = try c.decode(String.self, forKey: .title)
        project = try c.decode(String.self, forKey: .project)
        repo = try c.decode(String.self, forKey: .repo)
        agent = try c.decode(String.self, forKey: .agent)
        branch = try c.decodeIfPresent(String.self, forKey: .branch)
        topic = try c.decodeIfPresent(String.self, forKey: .topic)
        lastText = try c.decodeIfPresent(String.self, forKey: .lastText)
        endedAt = try c.decode(Int.self, forKey: .endedAt)
        continueMode = try c.decode(ContinueMode.self, forKey: .continueMode)
        transcript = try c.decodeIfPresent(TranscriptState.self, forKey: .transcript) ?? .complete
        keptWorktree = try c.decodeIfPresent(String.self, forKey: .keptWorktree)
        keptWorktreeRemoved = try c.decodeIfPresent(Bool.self, forKey: .keptWorktreeRemoved) ?? false
        host = try c.decodeIfPresent(SessionHost.self, forKey: .host)
    }
}

/// SSE `inbox-ended`: a transcript that was just kept, or `{id, removed: true}` once hidden or purged.
enum EndedChange: Decodable, Equatable {
    case ended(EndedSession)
    case removed(id: String)

    private enum K: String, CodingKey { case id, removed }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: K.self)
        if c.contains(.removed) {
            self = .removed(id: try c.decode(String.self, forKey: .id))
        } else {
            self = .ended(try EndedSession(from: decoder))
        }
    }
}

struct EndedList: Decodable {
    let items: [EndedSession]
}

/// `POST /api/ended/:id/continue`: the new session and how devd started it.
struct ContinueResult: Decodable, Equatable {
    let mode: EndedSession.ContinueMode
    let sessionId: String
    /// The agent the new session runs; nil from a devd that predates continuing in another agent.
    let agent: String?
}

/// `GET /api/sessions/:id/snooze-reset`: when the active usage limit resets, or why "until reset" is not possible.
enum SnoozeReset: Decodable, Equatable {
    case resetsAt(Int)
    case reason(String)

    private enum K: String, CodingKey { case resetsAt, reason }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: K.self)
        if let at = try c.decodeIfPresent(Int.self, forKey: .resetsAt) { self = .resetsAt(at) }
        else { self = .reason(try c.decode(String.self, forKey: .reason)) }
    }
}

/// `POST /api/sessions/:id/inbox?for=thread`: the image's container path, sent with the message.
struct ThreadUpload: Decodable {
    let path: String
    let size: Int
}

/// `GET /api/sessions/:id/thread/target` — what devd plans a chat session's next switch from (chatSwitch.ts).
/// `model` nil = the harness default; `awaitingTarget`: the bridge waits for a target (a switch is then allowed even
/// with queued messages); `bridgeVersion` nil before a handshake or for a 1.0.0 bridge.
struct ChatTarget: Decodable, Equatable {
    let agent: String
    let harness: String
    let account: String?
    let model: String?
    let awaitingTarget: Bool
    let bridgeVersion: String?
    /// The bridge is older than devd's; nil from a devd before the field.
    var bridgeOutdated: Bool? = nil
}

/// 202 of `POST /thread/model|account|harness`. `unchanged`: nothing was switched; `exhausted`: the target account is
/// over its usage threshold (allowed).
struct ChatSwitchResult: Decodable, Equatable {
    let kind: String
    let unchanged: Bool?
    let exhausted: Bool?
}

/// `GET /api/codex-accounts`.
struct CodexAccountView: Decodable {
    let id: String
    let label: String
    let disabled: Bool
    let usage: CodexSubscriptionView?
}

struct CodexAccountsResponse: Decodable {
    let accounts: [CodexAccountView]
}

/// `POST /api/sessions/:id/codex-account` (devd/src/codexSessionAccounts.ts CodexSessionAccountSwitchResult), or
/// `{running: true}` (202) while the switch goes on in the background. A failure from a background switch is
/// `{ok: false, error}`.
struct CodexSessionSwitchResult: Decodable, Equatable {
    struct Pane: Decodable, Equatable {
        let target: String
        let outcome: String
    }
    var running: Bool? = nil
    var ok: Bool? = nil
    var label: String? = nil
    var unchanged: Bool? = nil
    var panes: [Pane]? = nil
    var error: String? = nil
}

/// `GET /api/sessions/:id/codex-account` (devd/src/codexSessionAccounts.ts CodexSessionAccountView): the accounts as
/// this session can use them, each Codex pane's account and an unfinished switch. A background switch adds `switching`
/// while it runs, then `lastSwitch` once (devd/src/api.ts).
struct CodexSessionAccounts: Decodable {
    struct Account: Decodable {
        let id: String
        let label: String
        let disabled: Bool
        let available: Bool
        let unavailableReason: String?
    }
    struct Pending: Decodable {
        let accountId: String
    }
    struct Pane: Decodable {
        let target: String
        let accountId: String?
        let pending: Pending?
    }
    let accounts: [Account]
    let panes: [Pane]
    let currentAccountId: String?
    let switching: Bool?
    let lastSwitch: CodexSessionSwitchResult?
}

// MARK: - Unpushed commits (mirror of dashboard/src/api.ts UnpushedStatus)

struct UnpushedCommit: Decodable, Equatable {
    let hash: String
    let subject: String
    let at: Int
    let author: String
}

struct UnpushedBranch: Decodable, Equatable {
    let branch: String
    let upstream: String?
    let count: Int
    let commits: [UnpushedCommit]
    let truncated: Bool
}

struct UnpushedRemote: Decodable, Equatable {
    let provider: String
    let owner: String
    let name: String
}

struct UnpushedRepo: Decodable, Equatable {
    let folder: String
    let project: String
    let repo: String
    let path: String
    let bare: Bool
    let noRemote: Bool
    var count: Int
    var branches: [UnpushedBranch]
    let error: String?
    let detailsSkipped: Bool?
    let remote: UnpushedRemote?
    let base: String?
}

struct UnpushedFolder: Decodable, Equatable {
    let folder: String
    var count: Int
    var repos: [UnpushedRepo]
}

struct UnpushedReport: Decodable, Equatable {
    let at: Int
    var total: Int
    let scanned: Int
    var folders: [UnpushedFolder]
}

struct UnpushedStatus: Decodable {
    let report: UnpushedReport?
    let scanning: Bool
    let error: String?
}

// MARK: - Agent upkeep (mirror of shared/agentUpkeep.ts)

enum UpkeepProvider: String, CaseIterable, Encodable {
    case claude, codex, grok, agy
}

struct AgentUpkeepSession: Decodable, Equatable {
    let id: String
    let project: String
    let repo: String
    let version: String?
    let running: Int?
    let restartRequired: Bool?
}

struct AgentUpkeepStatus: Decodable {
    let latest: String?
    let image: String?
    let sessions: [AgentUpkeepSession]
}

struct AgentUpkeepResult: Decodable {
    let updated: [String]
    let restarted: [String]
    let deferred: [String]
    let failed: [String]
    let unchanged: [String]
    let built: Bool
    let error: String?
}

// MARK: - Operations (mirror of dashboard/src/operationsView.ts OpRow)

struct OperationRow: Decodable, Equatable {
    let id: Int
    let ts: Int
    let session_id: String?
    let op: String
    /// A JSON object encoded as a string; see `OperationsStore.review`.
    let params: String
    let status: String
    let result: String?
    let error: String?
}
