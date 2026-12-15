# Local Mac sessions — design

Status: draft for owner review (2026-12-14). Plane: DEVBOX (module `devbox`).
Depends on: InstaBox removal (DEVBOX-317, branch `chore/remove-instabox`).

## Intent

The owner does part of their work directly on the MacBook: devbox itself, macOS/iOS apps (Xcode),
things that make no sense in a Linux container. Today those agents run in Warp tabs, invisible to
devd: no Inbox, no notifications, no state in the Mac app sidebar, no phone access, no `srv`, keys
from a separate 1Password wrapper. The owner wants these sessions to **work the same as devbox
sessions**, run and driven **from the Devbox Mac app instead of Warp**, and controllable **from the
iPhone** too.

## Goals

- A session can be started **on the Mac** (from the Mac app, the iPhone app or the dashboard) for a
  repo, with Claude Code or Codex. It is a normal devd session (`sessions` row) with `host = 'mac'`.
- The agent runs in **tmux on the Mac** (the tmux runtime, not chat), in **its own git worktree and
  branch**, like on devbox.
- It shows everywhere devbox sessions show: Inbox (Mac app sidebar, iPhone, dashboard), with the
  same states (working / waiting / done / settled) and the same notifications.
- It is tagged **"Mac"** in every list (sidebar row second line, iPhone, dashboard).
- **Chat tab** (transcript mirror, reply from the composer, images attached in the composer) and
  **Terminal tab** work on the Mac app and the iPhone, through devd.
- Pasting a screenshot in the Terminal tab on the Mac (⌘V / Ctrl+V) works natively.
- **Accounts come from the pool**: Claude via `/api/accounts/lease` (`client=mac`), Codex via
  `/api/codex-accounts/select`. "Switch account" works for Claude like on a devbox tmux session.
- **MCP servers and their keys come from the devd vault** over the tailnet, kept in memory / process
  env, not written to disk where avoidable.
- **`srv`** works: keys stay on the VPS; signing happens in devd's per-session ssh-agent.
- Rename, settle, end work as for any session.

## Non-goals

- Chat runtime on the Mac (agent-bridge outside a container). Possible later step; it would bring
  background account switching for free.
- Production DB access (`prod-db` proxy) for Mac sessions.
- Agents other than Claude Code and Codex (Grok, Antigravity, proxy profiles).
- Codex account **switching** on the Mac (the pool has one Codex account today). Codex sessions
  lease an account; switching comes when there is a second one.
- Automatic account switching for tmux sessions (separate item DEVBOX-320, both hosts).
- Image previews in the mirror (it shows "[image]" for tmux sessions today; unchanged).
- Showing agents started by hand in a terminal (`claude` in Warp). Only app/devd-started sessions are
  devd sessions.
- Nightly agent updates, idle auto-stop, memory limits, Borg backup, dind, previews/ports, shares
  for Mac sessions.

## Anti-goals (would be a failure even if it works)

- An agent on the Mac can **approve its own** `srv` (or any other) request.
- A private SSH key, or the vault contents as a file, ends up on the Mac's disk.
- A Mac session silently runs on the wrong account / default login / stale keys when devd, the vault
  or a pool profile is unavailable (no silent fallbacks; the start fails with the reason).
- VPS sessions change behaviour.
- The Mac app must stay open for the phone to reach a Mac session.

## Constraints and facts from the code (origin/main 1cab52b)

- **devd ↔ Mac channel exists:** the listener (`listener/src/server.ts`, LaunchAgent, port 7777 on
  the Mac's tailnet IP, `Bearer <listenerToken>`), called by devd in `devd/src/listener.ts`. Today it
  has fixed actions only (open, clipboard, notify, ssh-approval/db-request dialogs); no exec, no
  spawn, no streaming.
- **Hooks are unauthenticated:** `/api/agent-event` (`api.ts:1886`) attributes an event only by
  `body.sessionId`; `image/vendor/devd-hooks/devd-hook.sh` needs `DEVD_SESSION_ID`, `DEVD_URL`.
- **Approval gates trust the whole tailnet** (`network.ts isApprovalAllowed`, `approvalGate`). The
  apps on the tailnet send no credential (Cloudflare Access headers only on the CF path). An agent on
  the Mac is on the tailnet with the same IP as the Mac app, so today it could call approve routes.
  InstaBox solved this for VMs by a VM-only listener port with a route allowlist plus an IP denylist
  (`addInstaboxIp`); that code is being removed (DEVBOX-317), see the commit before the removal for
  the pattern and the 9 `ibxOnly` call sites, which are also a good map of container-only features.
- **Session creation** (`sessions.ts open → openUnlocked`): id, agent/runtime checks, bare clone +
  worktree + branch on the VPS, port allocation, `insertSession`, then container-only steps
  (`runOpts` mounts/env, `runContainer`). The agent starts from the image entrypoint (`agent-launch`).
- **Terminal** (`api.ts:1751` → `terminal.ts createBridge` → `pty.ts`): `docker exec … devbox-pty bash
  -lc "<tmuxCmd>"` with a grouped tmux session; seam: the injected `SpawnPty`.
- **Mirror** (`transcriptMirror.ts`): Claude transcript read from the host dir
  `<root>/_claude-projects/<id>/<sid>.jsonl`; Codex rollout read via exec in the container; pane
  located by Python walking `/proc` (Linux only); `send()` types via `tmux load-buffer/paste-buffer`.
  Deps wired in `index.ts:902-907`.
- **Thread images** (`api.ts:1793`, `threadImages.ts`): stored at `<root>/_inbox/<id>/<uuid>.<ext>`,
  given to the agent as the container path `/inbox/<id>/<name>` (mount).
- **srv** (`image/srv`, `sshAgent.ts`): per-session `ssh-agent` on the VPS, socket
  `controlDir(id)/ssh-agent.sock`, seen in the container as `/run/devd/ssh-agent.sock`.
- **Pool:** the lease returns only `{accountId, label, exhausted}`; credentials never move. The Mac
  shim (`mac/claude-shim.sh`, not installed) maps the id to `~/.claude-pool/accounts/<id>`, logged in
  separately on the Mac (separate grants on purpose: Mac and VPS must not rotate each other's
  refresh token). Switch (`accountSwitch.ts`, `ccUpkeep.restartPane`) assumes Linux (`/proc`,
  `ps -o etimes`) and the container config-dir path.
- **Vault → MCP:** devd materializes `mcpServers` to `/etc/devd/agent-secrets.json`; `agent-sync`
  writes agent configs into the shared volumes. No endpoint hands MCP config to a non-container
  client; `/api/local-env` (proxy profiles) is the only precedent and is unauthenticated.
- **End** (`sessions.ts endLocked`): container-heavy (Borg, container removal, fetch-back of
  branches, dind, ssh-agent kill, chat archive, transcript keep, lease release). There is **no
  server-side unpushed check** on end.
- **Other "session = container here" spots** to skip for `host='mac'`: `liveStats`/`resources.ts`,
  `watchdog.sweepIdleSessions`, `ccUpkeep`/`ccStatus`, `agentUpkeep`, `apiErrorRetry`,
  `recoverAfterRestart`, `tmuxProbe`, git stats, `sessionChanges`/critic, `stop`/`recreate`,
  `repairAccountMounts`, harvesters, share firewall/previews, `autoEnd`, `storageGuard`.
- On the Mac today: `claude`/`codex` are aliased through the owner's MCP secrets wrapper script
  (1Password `op run`). tmux is installed (`/opt/homebrew/bin/tmux`). Hooks in `~/.claude/settings.json`
  are Warp hooks + `notify.js`.

## Approaches considered

1. **Mac as another devd host; agent in local tmux; the listener is the Mac-side agent** — *chosen by
   the owner.* devd keeps owning sessions, Inbox, mirror store, notifications; for `host='mac'` it
   calls the listener instead of `docker exec`. All clients stay unchanged except for the tag and the
   host choice. Cost: the Mac must be awake and on the tailnet; the listener gains the power to spawn
   agents (trust model unchanged in kind: devd already makes it open `.command`/`.app` files).
2. **Chat runtime on the Mac** (agent-bridge run locally, devd connects to its socket over the
   tailnet). Structured chat and background switching, but the bridge is built for a container
   (`/run/devd`, unix socket devd opens itself) and the owner uses tmux almost exclusively (175 ended
   tmux vs 6 chat). Deferred.
3. **The Mac app itself as the host** (no listener). Fewer parts, but quitting the app cuts the phone
   off; rejected (anti-goal).

## Design

### Shape

```
iPhone / Mac app / dashboard ──HTTP/WS──► devd (VPS) ──HTTP/WS + listenerToken──► listener (Mac)
                                              ▲                                        │ spawns
                                              └── hooks, transcript, srv relay ◄───────┘ tmux: claude/codex
```

devd stays the single place clients talk to. A `host='mac'` session has no container; every place
that would `docker exec` goes through a **Mac host adapter** in devd that calls the listener.

### Data

- `sessions.host = 'mac'` (the column stays after the InstaBox removal, default `'vps'`).
  `container` is null/empty for Mac sessions (builder: pick the least invasive representation; many
  call sites read `container`).
- `port_base`: not allocated for Mac sessions.
- Clients get `host` in the live/inbox payloads (additive field) to render the **"Mac" tag**.

### Projects: what a Mac session can be started on

The New Session picker with "Where: Mac" offers three sources (owner's decision), on every client:

1. **New local project** (button): a name → the listener creates `~/My-Repositories/<name>`,
   `git init`, an initial empty commit (a worktree needs one). No remote, no GitHub repo (publishing
   is the agent's job if wanted).
2. **Local project** (list): git repositories found by the listener under its project roots (default
   `~/My-Repositories`, top level only, worktree folders excluded), including ones with no origin
   (e.g. `male-ja`). The list comes from the listener, so the iPhone can pick too. Only git repos are
   listed.
3. **devbox projects** (the same list as for VPS sessions, from devd). The Mac copy is
   `~/My-Repositories/<repo>`; when it is missing, the listener clones it there on first use (the
   owner's own git credentials), with progress in the start flow.

Identity in devd: a devbox project keeps its `project/repo`. A local-only project gets the project
`mac` and its folder name as `repo`, and the row stores the **absolute local path** (new column;
two folders with the same name in different roots must not collide). Session ids and branch names
follow from that as for any session.

### Repo, worktree, branch (on the Mac)

- Worktree: `~/My-Repositories/.devbox-worktrees/<repo>-<n>`, always a new branch (see "Calls made
  by Claude"). Created by the listener.
- Base of the branch: with an `origin`, a freshly fetched `origin/<default>`; without one (local-only
  project), the local default branch.
- Git auth on the Mac is the owner's own (gh/keychain); no devd git proxy, no placeholder tokens.

### Start

1. A client calls the existing create endpoint with `host: "mac"` (new optional field; the New
   Session UI gets "Where: VPS / Mac" back — it was removed with InstaBox).
2. devd validates agent (`claude` | `codex`), runtime is forced to `tmux`, checks the listener is
   reachable and the **vault is unlocked**, leases the account (Claude: lease with `client=mac` and
   the session id; Codex: select), generates a **per-session secret**, inserts the row.
3. devd calls the listener `POST /sessions` with: session id, repo, branch, worktree name, agent,
   account id, the per-session secret, devd URL, the MCP config built from the vault (same merge as
   `buildSyncCommands`/`buildCodexSyncCommands`, i.e. `{...BUILTIN_MCP, ...vault mcpServers}` minus
   container-only entries such as the container Playwright wrapper — builder decides the exact
   filter), and the hook settings.
4. The listener creates the worktree, checks the pool profile exists
   (`~/.claude-pool/accounts/<id>` / `~/.codex-pool/accounts/<id>`; missing → error naming the account
   to log in), starts `tmux new-session -d -s dev-<id>` in the worktree with env
   (`CLAUDE_CONFIG_DIR` / `CODEX_HOME`, `DEVD_SESSION_ID`, `DEVD_URL`, `DEVBOX_SESSION_SECRET`,
   `SRV_AGENT_SOCK` = the relay socket; `SSH_AUTH_SOCK` stays the owner's so git over SSH keeps
   working) and launches the agent with the devbox flags ("as on the
   devbox": skip permissions / yolo) and the MCP config.
5. Any failure rolls back (worktree, tmux, row, lease) and returns the reason; no fallback.

MCP secrets: passed in memory/env where the agent allows it; if a file is unavoidable (e.g. Codex
`config.toml`, or `claude --mcp-config` needing a path), it is `0600` in a per-session dir under
`~/.devbox/sessions/<id>/` and deleted on end. Builder verifies the agents' current CLI options
(Context7 / `--help`) and picks the least-disk option.

### Hooks → Inbox and notifications

- The same `devd-hook.sh` events (blocked, done, prompt, tool, stop) are sent for Mac sessions. The
  listener installs them **per session** (Claude: `--settings` with the hooks for this process, or the
  account profile's settings; Codex: its hooks config in the account home) — never globally, so
  hand-started agents stay invisible. Builder picks the mechanism that does not touch
  `~/.claude/settings.json`.
- Hook calls carry `DEVBOX_SESSION_SECRET`; devd accepts an event for a `host='mac'` session only with
  the matching secret (VPS sessions unchanged).
- Notifications then follow the existing paths (listener notifier on the Mac, Pushover/APNs/Live
  Activity on the phone). Clicking a Mac session's notification opens its thread in the Mac app (not
  a Warp tab).

### Terminal

- New listener endpoint: a WebSocket PTY that runs `tmux attach` to a grouped session of
  `dev-<id>` (same grouped-session idea as `tmuxCmd`).
- devd's terminal route, for `host='mac'`, proxies the client WebSocket to the listener's
  (`SpawnPty` seam or a sibling of `createBridge`). Clients unchanged.
- Builder decides whether the Mac app attaches directly to the local PTY when it runs on the same Mac
  (lower latency) or always goes through devd (one path). Default: through devd.

### Mirror (Chat tab)

- The Claude session id and transcript path come from the hook payload (`SessionStart` carries
  `session_id` and `transcript_path`) instead of the `/proc` pane walk.
- The listener streams the transcript JSONL (Claude) / rollout (Codex) to devd (tail from offset);
  devd feeds its existing parser and `ThreadStore`, so `/mirror`, `/mirror/stream` are unchanged.
- `mirror.send` for `host='mac'` → listener `POST /sessions/:id/type` (same `load-buffer` /
  `paste-buffer -p` / `send-keys` sequence, macOS tmux).
- Transcript continuity across a Claude account switch: on the VPS `_claude-projects/<id>` is a
  per-session dir mounted for every account. On the Mac, the equivalent is a per-session projects dir
  linked into each account profile, or copying on switch. Builder decides; the switch must resume the
  exact conversation or fail loudly.

### Images

- Composer upload stays `POST /api/sessions/:id/inbox?for=thread`. For `host='mac'` devd stores it as
  today (for the transcript keep) and pushes the bytes to the listener, which writes
  `~/.devbox/sessions/<id>/inbox/<name>`; the path typed into the pane is that Mac path.
  `threadImageFile`'s `/inbox/` parsing must accept the Mac path for Mac sessions.

### srv (SSH broker)

- devd still runs the per-session `ssh-agent` on the VPS (`sshAgent.ts`); approval flow unchanged.
- The listener exposes a per-session unix socket on the Mac (`~/.devbox/sessions/<id>/ssh-agent.sock`,
  `0600`) and relays the ssh-agent protocol over an authenticated WebSocket to devd, which connects it
  to the session's VPS socket. Private keys never leave the VPS.
- A Mac `srv` script (same CLI as `image/srv`) is put on the session's PATH; it calls devd with the
  per-session secret.

### Approvals: no self-approval (decided by the owner)

The Mac app and an agent on the same Mac share a tailnet IP, so network position cannot tell the
human from the agent. Requests from a `host='mac'` session must not be approvable by a request that
only proves "I am on the tailnet". Proposed: for Mac-session requests devd refuses approve calls from
the Mac's own tailnet IP, and the Mac-side approval goes through the listener dialog (devd → listener
call, answered in the response, which the agent cannot forge without the listener token). iPhone and
dashboard (other IPs) approve as today.

### Account switch (Claude)

- Same UI ("Switch account"). For `host='mac'`, devd calls the listener: `/exit` the agent in the
  pane, then relaunch with the new `CLAUDE_CONFIG_DIR` and `--resume <sid>`, after checking the target
  profile exists on the Mac. Mac `ps` has no `etimes` and no `/proc`, so the listener implements the
  pane/process checks natively.

### End

- `end` for `host='mac'`: refuse when the worktree has uncommitted changes, with the list (the owner
  confirms to force). Otherwise: finalize the transcript (mirror), kill the tmux session, remove the
  worktree (the branch stays in the local repo; it is not deleted), remove `~/.devbox/sessions/<id>`,
  kill the VPS ssh-agent, release leases, keep the transcript (Settled shelf, 30 days) as for VPS
  sessions. Container/Borg/dind/fetch-back steps are skipped.

### Offline Mac

- The listener's health is polled; when the Mac is unreachable the session stays in the Inbox with a
  "Mac offline" state, actions that need the Mac are refused with that reason. The agent keeps
  running in tmux while the Mac is awake.
- devd restart: Mac sessions are re-adopted by asking the listener which `dev-<id>` tmux sessions
  exist (no `recoverAfterRestart` container start).

### Things devd skips for `host='mac'`

Everything listed under "Other spots" above: stats/resources, idle stop, nightly upkeep and agent
updates, apiErrorRetry, git stats, critic, shares/previews, storage guard, harvesters,
recreate/repairAccountMounts. Builder: gate them explicitly (one helper, like the former `ibxOnly`),
each with a test, and return a clear "not available for Mac sessions" where a client can trigger it.

## Decided by the owner

- Variant 1 (Mac as host, local tmux, listener).
- Run in the Devbox app instead of Warp; control from the iPhone too.
- Own worktree and branch per session, like devbox.
- "Mac" tag on these sessions.
- Notifications and sidebar state like devbox sessions.
- `srv` yes, prod DB no.
- Keys via the devd vault over the tailnet.
- Claude **and Codex** through the pool.
- Chat tab and images must work.
- Approvals for Mac-session requests are refused from the Mac's own tailnet IP and go through the
  listener dialog, the iPhone or the dashboard; the Mac app's own approve button does not work for
  them (accepted 2026-12-14).
- **Trust level: the Mac is a trusted machine, as today.** Agents run as the owner's macOS user with
  skip-permissions and can read what the owner can (`~/.ssh`, the listener token, other sessions'
  secrets). No sandbox or separate user. The approval guard above stops accidental self-approval,
  not a determined agent; `srv` on the Mac exists so vault keys need not be copied to the Mac, not
  for isolation.
- The Mac reaches the `srv` target servers over SSH directly, so relaying the ssh-agent is enough
  (no jump through the VPS).
- Projects: a "New local project" button, a list of local projects (including Mac-only repos without
  origin) and the devbox project list.

## Calls made by Claude (owner can override)

- Agents: Claude and Codex only.
- A devbox project missing on the Mac is cloned to `~/My-Repositories/<repo>` on first use.
- "New local project" = `git init` + empty initial commit, no remote.
- Local-only projects: project `mac`, folder name as repo, absolute path stored on the row.
- Worktrees under `~/My-Repositories/.devbox-worktrees/`.
- Hooks installed per session, never globally; hand-started agents stay invisible.
- Codex switching deferred until a second Codex account exists.
- Missing pool profile / locked vault / unreachable listener → start refused with the reason.
- End refuses on uncommitted changes; the branch is kept.
- Terminal goes through devd by default.
- **Branch:** every Mac session gets a new branch (never the default branch: it is usually checked
  out in the main folder, and `git worktree add` would fail), cut from a freshly fetched
  `origin/<default>`, not from the local HEAD. Session numbering is shared with VPS sessions of the
  same repo, so branch names never collide on origin. (This deviates from `sessionBranch`, which
  gives the first VPS session the default branch.)
- **Agent config on the Mac:** each pool profile (`~/.claude-pool/accounts/<id>`,
  `~/.codex-pool/accounts/<id>`) links the owner's global instructions, rules, skills and plugins
  from `~/.claude` / `~/.codex`, but **not** `settings.json` / `config.toml`: the listener generates
  those per session with the devd hooks, the stats env (`devbox.host=mac`) and the vault MCP
  servers. Warp hooks and `notify.js` are not included. The owner's MCP plugin that reads secrets from that wrapper is disabled in these
  sessions (its servers read env vars from the 1Password wrapper; the vault MCP config replaces
  them). The transcript continuity design (account switch) builds on this layout.
- **Lifecycle in v1:** start, rename, settle, end, switch account (Claude), and **continue an
  ended Mac session on the Mac** (recreate the worktree on the kept branch, `--resume` when the
  transcript is there, else the usual handoff). Stop, restart, recreate, extra tmux windows/agents
  and change agent are refused for Mac sessions with "not available for Mac sessions"; never
  redirected to the VPS.

## Left to the builder

- Exact representation of a container-less session row and the gating helper.
- Listener API shape (REST + WebSocket endpoints), its tests, and its install/upgrade
  (`listener/install.ts`).
- How hooks are injected per process for Claude and Codex; how MCP config is passed with the least
  disk exposure (verify current CLI flags).
- Transcript continuity across Claude account switches on the Mac.
- Pool profile setup for the owner (one Mac login per account): a short runbook in `docs/mac.md`.
- Order of delivery (suggested: data + start/end + hooks/Inbox + tag → terminal → mirror + images →
  srv relay + approval guard → account switch).
