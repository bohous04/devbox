# Local Mac Sessions — Plan 1 (foundation) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Let the owner start, see, drive (terminal) and end Claude Code or Codex sessions that run in tmux on the MacBook, as ordinary devd sessions (`sessions.host = 'mac'`). They are started from the Mac app, the iPhone or the dashboard, show in every Inbox with a "Mac" tag, and send the same notifications. Every container-only action refuses them, and VPS sessions do not change.

**Architecture:** devd stays the only thing clients talk to. A `host='mac'` row has no container (`container = ''`, a negative sentinel `port_base`). Every Mac-side step goes through the existing listener (`listener/src/server.ts`, Bearer `listenerToken`), which gains these endpoints: project list/create/clone, session start/list/changes/end, copy-mode cancel, and a WebSocket PTY. The listener does the git worktree work, the pool-profile check, the per-session Claude settings and the Codex hooks, and starts `tmux -L devbox new-session -d -s <id>` through a small launcher script. In devd, `SessionManager` owns the lifecycle (`openMac`, a Mac branch of `end`) through a `MacOps` interface that `MacHost` implements (devd/src/macHost.ts: readiness, lease, start-request builder, health poll, re-adoption). One gate module (devd/src/macGate.ts) refuses container-only actions and filters background loops.

**Tech Stack:** Bun 1.4 + TypeScript (devd, listener, dashboard, shared), Hono routes and `upgradeWebSocket` in devd, `Bun.serve` HTTP + `websocket` in the listener, bun:sqlite, React (dashboard), SwiftUI (iOS/Mac apps, xcodegen), tmux 3.7 (`/opt/homebrew/bin/tmux`), python3 stdlib PTY (`image/devbox-pty`), git.

**Spec:** docs/superpowers/specs/2026-12-14-local-mac-sessions-design.md

## Global Constraints

- Host value `'mac'`; `sessions.host` keeps `NOT NULL DEFAULT 'vps'`; `SessionHost = "vps" | "mac"`.
- Mac agents: `claude` | `codex` only; runtime forced to `tmux`.
- Project roots: default `~/My-Repositories`, top level only, `.devbox-worktrees` (and every dot-folder) excluded, git repos only.
- New local project: `~/My-Repositories/<name>`, `git init` plus one empty initial commit, no remote.
- Devbox project on the Mac: `~/My-Repositories/<repo>`, cloned there on first use with the owner's own git credentials.
- Local-only project identity: folder `mac`, project `mac`, repo = folder name. The absolute local path is stored on the row (`local_path`).
- Worktree: `~/My-Repositories/.devbox-worktrees/<repo>-<n>`, always a new branch. The base is a freshly fetched `origin/<default>`, or the local default branch when there is no `origin`. It is never the default branch, and session numbering is shared with VPS sessions.
- Pool profiles: `~/.claude-pool/accounts/<id>`, `~/.codex-pool/accounts/<id>`. A missing profile refuses the start with a message naming the account.
- Lease: Claude uses the `/api/accounts/lease` policy with `client=mac` + session id. Codex uses `/api/codex-accounts/select` (`CodexAccounts.select()`).
- Per-session secret: 32 random bytes hex, sent by hooks as header `x-devbox-session-secret` from env `DEVBOX_SESSION_SECRET`. devd requires it for host=mac rows only.
- tmux: socket `-L devbox`, session name `<id>` (the session id, e.g. `dev-mac-notes`), env `CLAUDE_CONFIG_DIR`/`CODEX_HOME`, `DEVD_SESSION_ID`, `DEVD_URL`, `DEVBOX_SESSION_SECRET`.
- Per-session dir `~/.devbox/sessions/<id>/` (mode 0700, files 0600), removed on end.
- Stats env includes `devbox.host=mac`. The `lnrt-mcp@lnrt-marketplace` plugin is disabled. No Warp hooks, no `notify.js`.
- Refusal text: `<What> is not available for Mac sessions` (HTTP 409, `code: "mac-session"`). Mac offline: HTTP 503, `code: "mac-offline"`, `error: "the Mac is offline: <reason>"`.
- End: refuse on uncommitted changes (HTTP 409, `code: "uncommitted"`, `files`) unless `force: true`. The branch is kept, the transcript is kept, and container/Borg/dind/fetch-back steps are skipped.
- No silent fallbacks anywhere: every unavailable dependency refuses with its reason.
- VPS session behaviour does not change. Every gate has a test showing a VPS row still passes.
- TS tests: `bun run ci` at the repo root. Swift tests: only on the build MacBook: `cd ios && xcodegen generate && xcodebuild -project DevboxApp.xcodeproj -scheme DevboxMac -destination 'platform=macOS' CODE_SIGNING_ALLOWED=NO test`.
- Commits: `git -c user.name="LNRT" -c user.email="misalenert@gmail.com" commit -m "<msg>"`. Code, comments and docs in English; comments explain why.

## Review Focus

1. **A container agent starts a Mac session.** `POST /api/sessions` with `host:"mac"` and `POST /api/mac/projects` would run skip-permissions agents on the owner's Mac. Both must pass `isApprovalAllowed(d.remoteAddr?.(c), d.sshApprovalAllowExtra ?? [])`. Pin: Task 9 test `a Mac start from a container address is refused 403 and the listener is never called`.
2. **A VPS open joins a Mac row.** `joinableSessionId` / `existingSessionId` can pick a running `host='mac'` row for `dev <repo>`, a scheduled run, or a no-runtime POST, which then runs `docker inspect ''`. Pin: Task 2 test `joinableSessionId never returns a Mac row, nextSessionId still counts it`.
3. **Reconcile races a create or end.** The health poll sees no `<id>` (the session id, e.g. `dev-mac-notes`) tmux for a row whose start or end is in flight and flips it to `stopped` or `running`. Pin: Task 12 test `reconcile leaves rows under an open/end lock alone`.
4. **Unknown outcome of the listener start.** If `POST /sessions` times out after the Mac already made the tmux session, deleting the row would orphan a live agent with a lease. Pin: Task 9 test `a start whose outcome is unknown ends it on the Mac first, and keeps the row stopped when that fails too`.
5. **Path and name safety.** Folder names that are not safe segments (spaces, `..`), symlinks pointing out of a root, `.devbox-worktrees` itself, or a `repoPath` outside the roots. Pin: Task 4 test `listing skips unsafe names, symlinks out of the root and dot-folders with reasons`, and Task 5 test `start refuses a repoPath that is not a direct child of a root`.

---

### Task 1: Data — Mac rows, per-session secret, `host` in payloads

**Files:**
- Modify: `devd/src/db.ts` (L12 `SessionHost`; L41–77 `SessionRow`; L152–201 sessions migration; L279–287 `ended_sessions`; L702–706 `insertSession`; `deleteSession` ~L798)
- Modify: `devd/src/endedSessions.ts` (`EndedRow`, `recordEnded` L130–160, row→`EndedSession` mapping)
- Modify: `shared/ended.ts`, `shared/thread.ts` (`InboxItem`)
- Modify: `devd/src/sessionInbox.ts` (constructor deps ~L60–90, `base()` L311–314)
- Test: `devd/test/db.test.ts`, `devd/test/endedSessions.test.ts`, `devd/test/sessionInbox.test.ts`

**Interfaces:**
- Consumes: nothing new.
- Produces:
```ts
// devd/src/db.ts
export type SessionHost = "vps" | "mac";
// SessionRow gains (optional only for insert literals, like `name`):
local_path?: string | null;      // Mac: absolute repo folder on the Mac; NULL for VPS
local_worktree?: string | null;  // Mac: absolute worktree path, set once the listener created it
export function macPortBase(db: Database): number;          // Math.min(0, MIN(port_base)) - 1
export function setMacLocalWorktree(db: Database, id: string, path: string): void;
export function setMacSessionSecret(db: Database, id: string, secret: string): void; // table mac_session_secrets
export function getMacSessionSecret(db: Database, id: string): string | null;
// shared/thread.ts InboxItem (additive, optional)
host?: "vps" | "mac"; hostOffline?: boolean;
// shared/ended.ts EndedSession (additive, optional)
host?: "vps" | "mac"; localPath?: string | null;
// devd/src/sessionInbox.ts deps
hostOffline?: (s: SessionRow) => boolean;
```

- [ ] **Step 1: Write failing tests**
```ts
// devd/test/db.test.ts
const VPS: SessionRow = { id: "dev-shop-cms", folder: "acme", project: "shop", repo: "cms", container: "dev-shop-cms",
  port_base: 40100, status: "running", solo: 0, created_at: 0, last_active_at: 0, important: 0 };
const MAC: SessionRow = { id: "dev-mac-notes", folder: "mac", project: "mac", repo: "notes", container: "",
  port_base: 0, status: "running", solo: 0, created_at: 0, last_active_at: 0, important: 0,
  host: "mac", local_path: "/Users/o/My-Repositories/notes", branch: "session/notes-1" };

test("a Mac row has host mac, an empty container and a negative unique port_base; VPS allocation is unaffected", () => {
  const db = openDb(":memory:"); insertSession(db, VPS);
  const p1 = macPortBase(db); insertSession(db, { ...MAC, port_base: p1 });
  const p2 = macPortBase(db); insertSession(db, { ...MAC, id: "dev-mac-notes-2", port_base: p2 });
  expect([p1, p2]).toEqual([-1, -2]);
  expect(getSession(db, "dev-mac-notes")).toMatchObject({ host: "mac", container: "", local_path: "/Users/o/My-Repositories/notes", local_worktree: null });
  expect(allocatePortBase(db, { portRangeStart: 40100, portsPerSession: 10 } as never)).toBe(40110);
});
test("the Mac session secret is not on the sessions row and goes with deleteSession", () => {
  const db = openDb(":memory:"); insertSession(db, { ...MAC, port_base: -1 });
  setMacSessionSecret(db, MAC.id, "s3cret");
  expect(JSON.stringify(getSession(db, MAC.id))).not.toContain("s3cret");
  expect(getMacSessionSecret(db, MAC.id)).toBe("s3cret");
  deleteSession(db, MAC.id);
  expect(getMacSessionSecret(db, MAC.id)).toBeNull();
});
test("setMacLocalWorktree records the worktree path", () => { /* … */ expect(getSession(db, MAC.id)!.local_worktree).toBe("/Users/o/My-Repositories/.devbox-worktrees/notes-1"); });
test("an existing DB gains local_path/local_worktree as NULL and VPS rows read host vps", () => {
  // open a file DB, insert VPS, close, reopen → getSession(VPS.id) has host "vps", local_path null, local_worktree null
});
// devd/test/endedSessions.test.ts
test("recordEnded keeps host and local path of a Mac session; a VPS one says vps", () => {
  const e = recordEnded(db, { ...MAC, port_base: -1 }, null, 1000, { id: "dev-mac-notes-20261214-120000" })!;
  expect(e).toMatchObject({ host: "mac", localPath: "/Users/o/My-Repositories/notes", transcript: "missing" });
  expect(recordEnded(db, VPS, null, 1000, { id: "dev-shop-cms-x" })!.host).toBe("vps");
});
// devd/test/sessionInbox.test.ts
test("an inbox item carries host, and hostOffline only for a Mac row", () => {
  // Inbox with hostOffline: (s) => s.host === "mac"
  expect(inbox.item(VPS)).toMatchObject({ host: "vps" }); expect(inbox.item(VPS).hostOffline).toBeUndefined();
  expect(inbox.item(macRow)).toMatchObject({ host: "mac", hostOffline: true });
});
```
- [ ] **Step 2: Run** `bun test devd/test/db.test.ts devd/test/endedSessions.test.ts devd/test/sessionInbox.test.ts`. Expected: FAIL (missing exports and columns).
- [ ] **Step 3: Implement.**
  - Migration in the same `sessionCols()` style: `ALTER TABLE sessions ADD COLUMN local_path TEXT` and `... local_worktree TEXT`.
  - `CREATE TABLE IF NOT EXISTS mac_session_secrets (session_id TEXT PRIMARY KEY, secret TEXT NOT NULL, issued_at INTEGER NOT NULL)`. It gets its own table for the same reason as `bridge_secrets`: rows are read with `SELECT *` into API payloads.
  - `deleteSession` also deletes from `mac_session_secrets`.
  - `insertSession` writes `local_path`, `local_worktree`.
  - `ended_sessions` gains `host TEXT NOT NULL DEFAULT 'vps'` and `local_path TEXT`.
  - `recordEnded` writes `s.host ?? "vps"` and `s.local_path ?? null`; the mapping exposes `host`, `localPath`.
  - `Inbox.base()` adds `host: s.host ?? "vps"` and, only when `s.host === "mac"`, `hostOffline: this.d.hostOffline?.(s) ?? false`.
  - Update the `SessionHost` comment: `'vps' | 'mac'`.
- [ ] **Step 4: Run** the same command. Expected: PASS. Then `bun run ci`. Expected: PASS (existing VPS tests unchanged).
- [ ] **Step 5: Commit**
```
git add devd/src/db.ts devd/src/endedSessions.ts devd/src/sessionInbox.ts shared/ended.ts shared/thread.ts devd/test/db.test.ts devd/test/endedSessions.test.ts devd/test/sessionInbox.test.ts
git -c user.name="LNRT" -c user.email="misalenert@gmail.com" commit -m "feat(devd): container-less Mac session rows, per-session secret table and host in payloads"
```

### Task 2: Gate helper, SessionManager gates, session selection

**Files:**
- Create: `devd/src/macGate.ts`
- Modify: `devd/src/sessions.ts` (`joinableSessionId` L346; `open` L1071 `sessionId` path; `stop` L1411; `recreate`/`recreateUnlocked` L1451/1457; `repairAccountMounts` L1519; `recoverAfterRestart` L1576; `resumeRemote` L1604; `markExternallyStarted` L1670; `restartSolo` L1688; `checkpointRunning` L1563; new public `busy(id)`)
- Test: `devd/test/macGate.test.ts`, `devd/test/multiSession.test.ts`

**Interfaces:**
- Consumes: `SessionRow.host` (Task 1).
- Produces:
```ts
// devd/src/macGate.ts
export const MAC_UNAVAILABLE = "not available for Mac sessions";
export function isMacSession(s: Pick<SessionRow, "host"> | null | undefined): boolean;
export function macRefusal(s: Pick<SessionRow, "host"> | null | undefined, what: string): string | null; // `${what} is not available for Mac sessions`
export class MacSessionError extends Error { readonly code = "mac-session"; constructor(what: string) }
export function assertNotMac(s: Pick<SessionRow, "host"> | null | undefined, what: string): void; // throws MacSessionError
export function vpsOnly<T extends Pick<SessionRow, "host">>(rows: T[]): T[];
// devd/src/sessions.ts
SessionManager.busy(id: string): boolean; // id held by locked() (open/end/stop/switch…)
```

- [ ] **Step 1: Write failing tests**
```ts
// devd/test/macGate.test.ts
test("macRefusal names the action for a Mac row and is null for VPS or an unknown host", () => {
  expect(macRefusal({ host: "mac" }, "Stop")).toBe("Stop is not available for Mac sessions");
  expect(macRefusal({ host: "vps" }, "Stop")).toBeNull();
  expect(macRefusal({}, "Stop")).toBeNull();
  expect(vpsOnly([{ host: "mac" }, { host: "vps" }, {}])).toEqual([{ host: "vps" }, {}]);
});
for (const [name, call] of [
  ["stop", (m: SessionManager, id: string) => m.stop(id)],
  ["recreate", (m, id) => m.recreate(id)],
  ["restartSolo", (m, id) => m.restartSolo(id)],
  ["repairAccountMounts", (m, id) => m.repairAccountMounts(id)],
  ["resumeRemote", (m, id) => m.resumeRemote(id)],
  ["markExternallyStarted", (m, id) => m.markExternallyStarted(id)],
] as const) {
  test(`${name} refuses a Mac row with MacSessionError and leaves it as it was; a VPS row passes the gate`, async () => {
    const { mgr, db } = managerWith([MAC_ROW, VPS_ROW]);
    const e = await call(mgr, MAC_ROW.id).then(() => null, (x) => x);
    expect(e).toBeInstanceOf(MacSessionError);
    expect(getSession(db, MAC_ROW.id)!.status).toBe("running");
    const v = await call(mgr, VPS_ROW.id).then(() => null, (x) => x);
    expect(v instanceof MacSessionError).toBe(false);
  });
}
test("recoverAfterRestart is a no-op for a Mac row (no docker)", async () => { /* resolves, row unchanged, no `docker` spawned (spy on sh) */ });
test("open with the sessionId of a Mac row is refused", async () => {
  await expect(mgr.open({ folder: "mac", project: "mac", repo: "notes", sessionId: "dev-mac-notes" })).rejects.toThrow("Reopening is not available for Mac sessions");
});
// devd/test/multiSession.test.ts
test("joinableSessionId never returns a Mac row, nextSessionId still counts it", () => {
  insertSession(db, { ...MAC_ROW, id: "dev-lnrt-web", folder: "lnrt", project: "lnrt", repo: "web", port_base: -1 });
  expect(joinableSessionId(db, "lnrt", "web", ["tmux", "chat"])).toBeNull();
  expect(nextSessionId(db, "lnrt", "web")).toBe("dev-lnrt-web-2");
  insertSession(db, { ...VPS_ROW, id: "dev-lnrt-web-2", folder: "lnrt", project: "lnrt", repo: "web", port_base: 40100 });
  expect(joinableSessionId(db, "lnrt", "web", ["tmux"])).toBe("dev-lnrt-web-2");
});
test("busy() is true only while the id lock is held", async () => { /* hold via withLock([id]); expect busy(id) true inside, false after */ });
```
- [ ] **Step 2: Run** `bun test devd/test/macGate.test.ts devd/test/multiSession.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.**
  - `macGate.ts` as specified.
  - `joinableSessionId`'s `pick` adds `!isMacSession(s)` to its accept predicate (a Mac row is never reopened by a VPS open). `existingSessionId` itself is unchanged.
  - Call `assertNotMac(getSession(...), "<What>")` first thing inside each lock body. Texts: `"Stop"`, `"Recreate"`, `"Restart"`, `"Repairing account mounts"`, `"Remote resume"`, `"External start"`, `"Reopening"`.
  - `recoverAfterRestart`: return early for a Mac row, before `recoverManagedSession`.
  - `checkpointRunning` uses `vpsOnly(this.list())`.
  - `busy(id)` reads `(this.d.inFlight ?? this.ownInFlight).has(id)`.
- [ ] **Step 4: Run** the same command. Expected: PASS. Then `bun run ci`. Expected: PASS.
- [ ] **Step 5: Commit**
```
git add devd/src/macGate.ts devd/src/sessions.ts devd/test/macGate.test.ts devd/test/multiSession.test.ts
git -c user.name="LNRT" -c user.email="misalenert@gmail.com" commit -m "feat(devd): one gate refuses container-only lifecycle for Mac sessions; VPS opens never join a Mac row"
```

### Task 3: Gates on API routes and background loops

**Files:**
- Modify: `devd/src/api.ts`. Add helper `macOnly(c, s, what)` next to `busy`. Routes: `/api/sessions` list L955 (`ports: []` for Mac; tmux probe skips Mac), `/api/ended/:id/continue` L1135, `resume-remote` L1210, `externally-started` L1219, `stop` L1227, `critic` L1290 (on only), `sessionChanges` L1300–1345 (`changes`, `changes/diff`, `files`), `shares` L1355, `tmux/:name/label` L1452, `tmux/:name/kill` L1466, `inbox` upload L1670, `/api/open` L1704, `/api/preview` L1725, `/api/clipboard/:kind` L2556 (kind `file` or `target=shared` with a Mac `session`), `recreate` L2641, `restart` L2663, `switch-account` L2801, `agent` L2830. Every `busy(c,e)` catch maps `MacSessionError` → 409.
- Modify: `devd/src/mirrorApi.ts` (L38, L65, L81: refuse Mac → "Chat view")
- Modify: `devd/src/index.ts`: startup recovery ids L1277 `vpsOnly`; git-stats loop L1491; `resources()` L704; `sessionRepos` L665 and `restrictedGitRoots`; `liveStats` (`ports: []`, `workspace: s.local_worktree ?? ""` for Mac); `prWatch.sessions`; `retryContainers(vpsOnly(...))` L1379.
- Modify: `devd/src/watchdog.ts` L44, `devd/src/ccUpkeep.ts` L909/L1071, `devd/src/agentUpkeep.ts` L30/L63, `devd/src/apiErrorRetry.ts` L23–25 (`retryContainers` filters Mac)
- Modify: `devd/test/helpers/apiHarness.ts` only if a route test needs a fake `mgr` (no new deps yet)
- Test: `devd/test/macRoutes.test.ts`, `devd/test/macLoops.test.ts`

**Interfaces:**
- Consumes: `macRefusal`, `MacSessionError`, `vpsOnly`, `isMacSession` (Task 2).
- Produces: route behaviour `409 { error: "<What> is not available for Mac sessions", code: "mac-session" }`.

- [ ] **Step 1: Write failing tests**
```ts
// devd/test/macRoutes.test.ts — fakeDeps({ mgr: recordingMgr }) with MAC_ROW + VPS_ROW inserted
const cases: [string, string, unknown?][] = [
  ["POST", "/api/sessions/:id/stop"], ["POST", "/api/sessions/:id/recreate", { background: true }],
  ["POST", "/api/sessions/:id/restart"], ["POST", "/api/sessions/:id/agent", { agent: "codex" }],
  ["POST", "/api/sessions/:id/switch-account"], ["POST", "/api/sessions/:id/shares", { minutes: 30 }],
  ["POST", "/api/sessions/:id/critic", { critic: true }], ["GET", "/api/sessions/:id/changes"],
  ["GET", "/api/sessions/:id/files?q=a"], ["POST", "/api/sessions/:id/tmux/main-2/label", { label: "x" }],
  ["POST", "/api/sessions/:id/tmux/main-2/kill"], ["POST", "/api/sessions/:id/resume-remote"],
  ["POST", "/api/sessions/:id/externally-started"], ["GET", "/api/sessions/:id/mirror"],
];
for (const [method, path, body] of cases) {
  test(`${method} ${path} refuses a Mac session with 409 mac-session and still reaches a VPS session`, async () => {
    const mac = await call(method, path.replace(":id", MAC_ROW.id), body);
    expect(mac.status).toBe(409);
    expect(await mac.json()).toMatchObject({ code: "mac-session", error: expect.stringMatching(/ is not available for Mac sessions$/) });
    const vps = await call(method, path.replace(":id", VPS_ROW.id), body);
    expect(vps.status).not.toBe(409); // or: recordingMgr saw VPS_ROW.id for the mgr-backed routes
  });
}
test("POST /api/open and /api/preview refuse a Mac session", async () => { /* body { sessionId: MAC_ROW.id, path:"/x" } → 409 mac-session */ });
test("continuing an ended Mac session is refused, never redirected to the VPS", async () => {
  recordEnded(db, { ...MAC_ROW }, null, 1, { id: "dev-mac-notes-e1" });
  const r = await call("POST", "/api/ended/dev-mac-notes-e1/continue");
  expect(r.status).toBe(409); expect((await r.json()).error).toBe("Continuing is not available for Mac sessions");
});
test("GET /api/sessions gives a Mac row no ports and keeps VPS ports", async () => {
  const rows = await (await call("GET", "/api/sessions")).json();
  expect(rows.find((r: any) => r.id === MAC_ROW.id).ports).toEqual([]);
  expect(rows.find((r: any) => r.id === VPS_ROW.id).ports[0]).toEqual({ host: 40100, container: 3000 });
});
// devd/test/macLoops.test.ts
test("watchdog never probes or stops a Mac row; an idle VPS row still stops", async () => { /* probe spy sees only VPS id; mgr.stop called with VPS id */ });
test("retryContainers skips Mac rows", () => { expect(retryContainers([MAC_ROW, VPS_ROW])).toEqual([VPS_ROW.container]); });
test("ccStatus and agentUpkeep list only VPS rows", async () => { /* exec spy never sees "" */ });
test("resourceBreakdown is fed VPS rows only", () => { /* index-free: vpsOnly applied at the call; assert via exported helper used by index */ });
```
- [ ] **Step 2: Run** `bun test devd/test/macRoutes.test.ts devd/test/macLoops.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.**
  - `const macOnly = (c, s, what) => { const r = macRefusal(s, what); return r ? c.json({ error: r, code: "mac-session" }, 409) : null; }`.
  - Labels, pinned: `"Stop"`, `"Recreate"`, `"Restart"`, `"Changing the agent"`, `"Account switching"`, `"Sharing"`, `"Critic"`, `"Changed files"`, `"File search"`, `"Extra tmux windows"`, `"Remote resume"`, `"External start"`, `"File inbox"`, `"Open in Finder"`, `"Preview"`, `"Chat view"`, `"Continuing"`.
  - The critic gate refuses only `critic: true`; turning it off stays allowed.
  - Loops: wrap the listed `listSessions(...)` sites in `vpsOnly(...)`.
- [ ] **Step 4: Run** the same command, then `bun run ci`. Expected: PASS.
- [ ] **Step 5: Commit**
```
git add devd/src/api.ts devd/src/mirrorApi.ts devd/src/index.ts devd/src/watchdog.ts devd/src/ccUpkeep.ts devd/src/agentUpkeep.ts devd/src/apiErrorRetry.ts devd/test/macRoutes.test.ts devd/test/macLoops.test.ts devd/test/helpers/apiHarness.ts
git -c user.name="LNRT" -c user.email="misalenert@gmail.com" commit -m "feat(devd): container-only routes refuse Mac sessions; background loops skip them"
```

### Task 4: Listener — Mac config, project list/create/clone

**Files:**
- Create: `shared/macHost.ts`, `listener/src/git.ts`, `listener/src/projects.ts`
- Modify: `listener/src/config.ts` (add `mac` block), `listener/src/server.ts` (authenticated GET branch, `RequestSource.timeout`, new routes; `createListener(cfg, actions, mac?)`), `listener/src/main.ts` (`idleTimeout: 255`)
- Test: `listener/test/projects.test.ts`, `listener/test/config.test.ts`, `listener/test/server.test.ts`

**Interfaces:**
- Consumes: nothing from earlier tasks.
- Produces:
```ts
// shared/macHost.ts
export interface MacProject { name: string; path: string; origin: string | null }
export interface MacProjectsList { roots: string[]; projects: MacProject[]; skipped: { path: string; reason: string }[] }
export interface MacListenerError { error: string; code: string; files?: string[] }
// listener/src/config.ts
export interface MacConfig {
  projectRoots: string[];      // default [~/My-Repositories]
  worktreeRoot: string;        // default ~/My-Repositories/.devbox-worktrees
  sessionsDir: string;         // default ~/.devbox/sessions
  claudePoolDir: string;       // default ~/.claude-pool/accounts
  codexPoolDir: string;        // default ~/.codex-pool/accounts
  tmuxBin: string;             // default /opt/homebrew/bin/tmux
  tmuxSocket: string;          // default "devbox"
  claudeBin: string;           // default /opt/homebrew/bin/claude
  codexBin: string;            // default /opt/homebrew/bin/codex
  gitBin: string;              // default /usr/bin/git
  pythonBin: string;           // default /usr/bin/python3
  claudeSettingsBase: string;  // default ~/.claude/settings.json
  disabledPlugins: string[];   // default ["lnrt-mcp@lnrt-marketplace", "warp@claude-code-warp"]
  sessionPath?: string;        // PATH for agents; absent = read from `/bin/zsh -lc 'printf %s "$PATH"'` at start
}
export interface ListenerConfig { /* existing */ mac: MacConfig }
// listener/src/git.ts
export type Runner = (cmd: string[], o?: { cwd?: string; env?: Record<string, string> }) => Promise<{ code: number; stdout: string; stderr: string }>;
export const realRunner: Runner;
export class MacHostError extends Error { constructor(public status: number, public code: string, message: string, public files?: string[]) }
// listener/src/projects.ts
export const SAFE_NAME = /^[A-Za-z0-9._-]+$/;   // and not "." / ".." / leading "."
export function listProjects(cfg: MacConfig, run: Runner): Promise<MacProjectsList>;
export function createProject(cfg: MacConfig, run: Runner, name: string): Promise<MacProject>;
export function ensureClone(cfg: MacConfig, run: Runner, repo: string, cloneUrl: string): Promise<{ path: string; cloned: boolean }>;
export function sameRemote(a: string, b: string): boolean; // host + path, case-insensitive host, without .git / trailing slash, ssh↔https equal
```
Routes (all `Authorization: Bearer <token>`): `GET /projects` → `MacProjectsList`. `POST /projects {name}` → 201 `MacProject`. `POST /projects/clone {repo, cloneUrl}` → 200 `{path, cloned}` (calls `server.timeout(req, 0)`). Errors → `MacListenerError` with the `MacHostError` status.

- [ ] **Step 1: Write failing tests** (real `git` in a tmp root; `cfg.mac.projectRoots = [tmpRoot]`)
```ts
test("listing returns top-level git repos with origin and skips unsafe names, symlinks out of the root and dot-folders with reasons", async () => {
  gitInit(join(root, "notes"));                                   // no origin
  gitInit(join(root, "web")); git(root + "/web", "remote", "add", "origin", "https://github.com/o/web.git");
  mkdirSync(join(root, "plain"));                                 // not git
  gitInit(join(root, "My Notes"));                                // space
  mkdirSync(join(root, ".devbox-worktrees", "web-1"), { recursive: true });
  gitInit(join(outside, "x")); symlinkSync(join(outside, "x"), join(root, "escape"));
  const l = await listProjects(cfg.mac, realRunner);
  expect(l.projects).toEqual([
    { name: "notes", path: join(realRoot, "notes"), origin: null },
    { name: "web", path: join(realRoot, "web"), origin: "https://github.com/o/web.git" },
  ]);
  expect(l.skipped).toEqual([
    { path: join(realRoot, "My Notes"), reason: "the folder name is not a safe session name (letters, digits, . _ -)" },
    { path: join(realRoot, "escape"), reason: "a symlink to outside the project root" },
  ]);
});
test("createProject makes a repo with one empty commit and no remote", async () => {
  const p = await createProject(cfg.mac, realRunner, "male-ja");
  expect(p).toEqual({ name: "male-ja", path: join(realRoot, "male-ja"), origin: null });
  expect(git(p.path, "rev-list", "--count", "HEAD").trim()).toBe("1");
  expect(git(p.path, "remote").trim()).toBe("");
});
test("createProject refuses an existing folder (409 exists) and an unsafe name (400)", async () => { /* codes "exists", "bad-request" */ });
test("createProject refuses without a git identity instead of inventing one", async () => {
  // env GIT_CONFIG_GLOBAL=/dev/null, HOME=tmp → MacHostError 409 code "git-identity", message contains "user.email"
});
test("ensureClone clones into the first root, reuses a matching clone and refuses a different origin", async () => {
  expect(await ensureClone(cfg.mac, realRunner, "web", bareUrl)).toEqual({ path: join(realRoot, "web"), cloned: true });
  expect(await ensureClone(cfg.mac, realRunner, "web", bareUrl)).toEqual({ path: join(realRoot, "web"), cloned: false });
  await expect(ensureClone(cfg.mac, realRunner, "web", "https://github.com/x/other.git")).rejects.toMatchObject({ status: 409, code: "origin-mismatch" });
});
test("sameRemote treats ssh and https forms of one repo as equal", () => {
  expect(sameRemote("git@github.com:o/web.git", "https://github.com/o/web")).toBe(true);
  expect(sameRemote("https://github.com/o/web.git", "https://github.com/o/web2.git")).toBe(false);
});
// listener/test/server.test.ts
test("project routes need the token and map MacHostError to its status", async () => { /* GET /projects without auth → 401; createListener(cfg, actions) without mac ops → 503 code "not-configured" */ });
// listener/test/config.test.ts
test("mac config defaults resolve under HOME", () => {
  const c = loadListenerConfig({ DEVBOX_LISTENER_TOKEN: "t" }, "/nonexistent", "/Users/o");
  expect(c.mac).toMatchObject({ projectRoots: ["/Users/o/My-Repositories"], worktreeRoot: "/Users/o/My-Repositories/.devbox-worktrees",
    sessionsDir: "/Users/o/.devbox/sessions", tmuxSocket: "devbox", disabledPlugins: ["lnrt-mcp@lnrt-marketplace", "warp@claude-code-warp"] });
});
```
- [ ] **Step 2: Run** `bun test listener/test/projects.test.ts listener/test/config.test.ts listener/test/server.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.**
  - `loadListenerConfig(env, filePath, home = homedir())` gets a third parameter, used only for tests.
  - Listing: `realpathSync` the root, then for each entry: skip `.`-prefixed entries silently, report unsafe names as skipped, follow symlinks only when the realpath stays inside the root, and count a folder as a repo only when `git rev-parse --show-toplevel` equals its realpath. `origin` comes from `git remote get-url origin` (null on non-zero exit).
  - Create: `git init -q`, then `git commit -q --allow-empty -m "Initial commit"`. A failure with "Please tell me who you are" maps to 409 `git-identity`. On any failure after `mkdir`, remove the folder (rollback).
  - The `server.ts` fetch gains an authenticated `GET` branch for `/projects` and `/sessions*`.
- [ ] **Step 4: Run** the same command, then `bun run ci`. Expected: PASS.
- [ ] **Step 5: Commit**
```
git add shared/macHost.ts listener/src/git.ts listener/src/projects.ts listener/src/config.ts listener/src/server.ts listener/src/main.ts listener/test/projects.test.ts listener/test/config.test.ts listener/test/server.test.ts
git -c user.name="LNRT" -c user.email="misalenert@gmail.com" commit -m "feat(listener): list, create and clone Mac projects under the project roots"
```

### Task 5: Listener — start and list Mac sessions (worktree, profile, settings, tmux)

**Files:**
- Create: `listener/src/macSessions.ts`, `listener/src/claudeSettings.ts`, `listener/bin/mac-agent-launch.sh`
- Modify: `shared/macHost.ts`, `listener/src/server.ts` (`POST /sessions`, `GET /sessions`), `listener/src/main.ts` (construct `MacSessionHost`), `listener/install.ts` (`checkMacTools`), `docs/mac.md` (new section "8. Mac sessions"), `listener/README.md`
- Test: `listener/test/macSessions.test.ts`, `listener/test/claudeSettings.test.ts`, `listener/test/install.test.ts`

**Interfaces:**
- Consumes: `MacConfig`, `Runner`, `MacHostError`, `SAFE_NAME` (Task 4).
- Produces:
```ts
// shared/macHost.ts
export type MacAgent = "claude" | "codex";
export interface MacStartRequest {
  id: string; repoPath: string; worktreeName: string; branch: string; agent: MacAgent;
  accountId: string; secret: string; devdUrl: string;
  env: Record<string, string>;                 // OTEL_* and friends from devd
  claude?: { mcpConfig: string };              // JSON for --mcp-config (argv, no disk)
  codex?: { configOverrides: string[] };       // each passed as `-c <value>`
  prompt?: string;
}
export interface MacStartResult { worktree: string; branch: string; base: string; archivedBranch: string | null; tmux: string }
export interface MacSessionsList { sessions: { id: string; tmux: string }[] }
export const macTmuxName = (id: string) => id; // session ids already start with "dev-" (nextSessionId)
// listener/src/claudeSettings.ts
export function claudeHooks(hook: string): Record<string, unknown>; // same events/timeouts as image/seed-devd-hooks.sh, PermissionRequest omitted
export function buildClaudeSettings(base: Record<string, unknown>, o: { hook: string; env: Record<string, string>; disabledPlugins: string[] }): Record<string, unknown>;
// listener/src/macSessions.ts
export class MacSessionHost {
  constructor(d: { cfg: MacConfig; run: Runner; repoRoot: string; now?: () => Date; sessionPath: () => Promise<string> });
  start(req: MacStartRequest): Promise<MacStartResult>;
  list(): Promise<MacSessionsList>;
}
```
Routes: `POST /sessions` (body `MacStartRequest`, `server.timeout(req, 0)`) → 201 `MacStartResult`. `GET /sessions` → `MacSessionsList`.

- [ ] **Step 1: Verification (record the results in the task report; stop and report if either fails)**
  - On the Mac: `/opt/homebrew/bin/claude --help | grep -E -- '--settings <file-or-json>|--mcp-config <configs...>|--dangerously-skip-permissions'` prints three lines (checked on claude 2.1.325).
  - `/opt/homebrew/bin/codex --help | grep -E -- '-c, --config|--dangerously-bypass-approvals-and-sandbox|--dangerously-bypass-hook-trust'` prints three lines (checked on codex-cli 0.154.0).
  - `CODEX_HOME=$(mktemp -d) /opt/homebrew/bin/codex -c 'mcp_servers.devboxprobe={command="true",args=[]}' mcp list | grep devboxprobe` prints the probe. This proves that inline-table `-c` overrides define MCP servers.
  - `/opt/homebrew/bin/tmux -V` reports ≥ 3.2 (`new-session -e`).
- [ ] **Step 2: Write failing tests** (real git in tmp roots; `run` intercepts `cfg.tmuxBin`, `cfg.codexBin`, `zsh` and records argv; everything else uses `realRunner`)
```ts
test("start cuts a new --no-track branch from fetched origin/<default> into .devbox-worktrees/<name> and starts tmux <id> with the session env", async () => {
  const r = await host.start(req({ id: "dev-lnrt-web-2", worktreeName: "web-2", branch: "session/web-2", agent: "claude", accountId: "acc1" }));
  expect(r).toEqual({ worktree: join(wtRoot, "web-2"), branch: "session/web-2", base: "origin/main", archivedBranch: null, tmux: "dev-lnrt-web-2" });
  expect(calls.find((c) => c.includes("worktree"))).toEqual([gitBin, "-C", repo, "worktree", "add", "--no-track", "-b", "session/web-2", join(wtRoot, "web-2"), "origin/main"]);
  const t = tmuxCalls.find((c) => c.includes("new-session"))!;
  expect(t.slice(0, 9)).toEqual([tmuxBin, "-u", "-L", "devbox", "new-session", "-d", "-s", "dev-lnrt-web-2", "-c"]);
  expect(envOf(t)).toMatchObject({ CLAUDE_CONFIG_DIR: join(claudePool, "acc1"), DEVD_SESSION_ID: "dev-lnrt-web-2", DEVD_URL: "http://100.64.0.1:4300",
    DEVBOX_SESSION_SECRET: "s".repeat(64), CLAUDE_CODE_EVEN_MORE_DANGEROUSLY_SKIP_PERMISSIONS: "1", PATH: "/opt/homebrew/bin:/usr/bin:/bin" });
  expect(commandOf(t)).toEqual(["/bin/sh", launcher, claudeBin, "--dangerously-skip-permissions",
    "--settings", join(sessionsDir, "dev-lnrt-web-2", "settings.json"), "--mcp-config", '{"mcpServers":{}}']);
  expect(statSync(join(sessionsDir, "dev-lnrt-web-2")).mode & 0o777).toBe(0o700);
  expect(statSync(join(sessionsDir, "dev-lnrt-web-2", "settings.json")).mode & 0o777).toBe(0o600);
});
test("without origin the base is the local default branch", async () => { /* repo on branch "trunk", no remote → base "trunk" */ });
test("a fetch failure refuses the start (no fallback to the local branch)", async () => { /* origin url unreachable → 502 code "fetch-failed"; no worktree dir */ });
test("a leftover local branch of an ended session is set aside as ended/<branch>-<stamp>", async () => {
  git(repo, "branch", "session/web-2");
  const r = await host.start(req({ /* … */ }), /* now = 2026-12-14T12:00:00Z */);
  expect(r.archivedBranch).toBe("ended/session/web-2-20261214-120000");
});
test("a branch checked out in another worktree refuses with branch-in-use and creates nothing", async () => { /* 409 */ });
test("a missing pool profile refuses naming the account and creates nothing", async () => {
  await expect(host.start(req({ accountId: "acc9" }))).rejects.toMatchObject({ status: 409, code: "profile-missing",
    message: `account acc9 is not logged in on this Mac: expected ${join(claudePool, "acc9")} (docs/mac.md, section 8)` });
  expect(existsSync(join(wtRoot, "web-2"))).toBe(false);
});
test("start refuses a repoPath that is not a direct child of a root", async () => {
  for (const p of [join(root, "web", "sub"), "/etc", join(root, ".devbox-worktrees", "web-1"), join(root, "escape")])
    await expect(host.start(req({ repoPath: p }))).rejects.toMatchObject({ status: 400, code: "bad-request" });
});
test("an existing worktree path or tmux session refuses (worktree-exists / tmux-exists)", async () => { /* 409 each, nothing removed */ });
test("a tmux failure rolls back worktree, branch and session dir", async () => {
  tmuxFails = true;
  await expect(host.start(req())).rejects.toMatchObject({ status: 500, code: "tmux-failed" });
  expect(existsSync(join(wtRoot, "web-2"))).toBe(false);
  expect(git(repo, "branch", "--list", "session/web-2").trim()).toBe("");
  expect(existsSync(join(sessionsDir, "dev-lnrt-web-2"))).toBe(false);
});
test("codex: CODEX_HOME is the pool profile, devd hooks are seeded there, MCP goes as -c overrides, yolo flags set", async () => {
  const t = /* start with agent "codex", codex.configOverrides ['mcp_servers.plane={command="uvx"}'], prompt "fix the build" */;
  expect(envOf(t).CODEX_HOME).toBe(join(codexPool, "acc1"));
  expect(commandOf(t)).toEqual(["/bin/sh", launcher, codexBin, "-c", "check_for_update_on_startup=false",
    "--dangerously-bypass-approvals-and-sandbox", "--dangerously-bypass-hook-trust", "-c", 'mcp_servers.plane={command="uvx"}', "--", "fix the build"]);
  expect(JSON.parse(readFileSync(join(codexPool, "acc1", "hooks.json"), "utf8")).hooks.Stop[0].hooks[0].command).toContain("/image/vendor/devd-hooks/devd-hook.sh stop");
});
test("list returns dev-* sessions of the devbox socket only, [] when no server runs", async () => {
  tmuxList = "dev-mac-notes\nother\ndev-lnrt-web-2\n";
  expect(await host.list()).toEqual({ sessions: [{ id: "dev-mac-notes", tmux: "dev-mac-notes" }, { id: "dev-lnrt-web-2", tmux: "dev-lnrt-web-2" }] });
  tmuxList = null; // exit 1 "no server running on …"
  expect(await host.list()).toEqual({ sessions: [] });
});
// listener/test/claudeSettings.test.ts
test("session settings drop the owner's hooks, keep the rest, force session env and disable plugins", () => {
  const base = { model: "opus", hooks: { Stop: [{ hooks: [{ type: "command", command: "node notify.js" }] }] },
    env: { OTEL_RESOURCE_ATTRIBUTES: "devbox.host=mac", FOO: "1" }, enabledPlugins: { "lnrt-mcp@lnrt-marketplace": true, "superpowers@claude-plugins-official": true } };
  const s = buildClaudeSettings(base, { hook: "/r/image/vendor/devd-hooks/devd-hook.sh",
    env: { OTEL_RESOURCE_ATTRIBUTES: "devbox.session.id=dev-mac-notes,project=mac,repo=notes,devbox.host=mac" },
    disabledPlugins: ["lnrt-mcp@lnrt-marketplace", "warp@claude-code-warp"] });
  expect(s.model).toBe("opus");
  expect(JSON.stringify(s.hooks)).not.toContain("notify.js");
  expect((s.hooks as any).Stop[0].hooks[0]).toEqual({ type: "command", command: "'/r/image/vendor/devd-hooks/devd-hook.sh' stop", timeout: 300 });
  expect((s.hooks as any).PermissionRequest).toBeUndefined();
  expect(s.env).toEqual({ OTEL_RESOURCE_ATTRIBUTES: "devbox.session.id=dev-mac-notes,project=mac,repo=notes,devbox.host=mac", FOO: "1" });
  expect(s.enabledPlugins).toEqual({ "lnrt-mcp@lnrt-marketplace": false, "superpowers@claude-plugins-official": true, "warp@claude-code-warp": false });
});
test("a corrupt base settings file refuses the start instead of using {}", async () => { /* 500 code "settings-unreadable" */ });
// listener/test/install.test.ts
test("checkMacTools names every missing binary", () => {
  expect(checkMacTools({ ...cfg.mac, tmuxBin: "/nope/tmux" }, (p) => p !== "/nope/tmux")).toEqual(["tmux (/nope/tmux)"]);
});
```
- [ ] **Step 3: Run** `bun test listener/test/macSessions.test.ts listener/test/claudeSettings.test.ts listener/test/install.test.ts`. Expected: FAIL.
- [ ] **Step 4: Implement.** `start` order (each step pushes its undo; any throw runs the undos in reverse and rethrows):
  1. Validate:
     - `id` and `worktreeName` match `SAFE_NAME`, and `branch` matches `^[A-Za-z0-9._/-]+$` with no `..`.
     - `agent` is `claude` or `codex`.
     - `accountId` matches `SAFE_NAME`.
     - `realpath(repoPath)` has a parent equal to the realpath of some root, its basename passes `SAFE_NAME` and does not start with `.`, and `git rev-parse --show-toplevel` equals it.
  2. Check the profile: the directory `<pool>/<accountId>` exists. For codex, `auth.json` must also be non-empty.
  3. Check that `tmux has-session -t =<id>` fails (else `tmux-exists`) and that the worktree path does not exist (else `worktree-exists`).
  4. Find the base:
     - If `git remote get-url origin` exits 0: run `git fetch origin` (else 502 `fetch-failed`), then `git symbolic-ref --short refs/remotes/origin/HEAD`. If that fails, run `git remote set-head origin --auto` and retry; if it still fails, 409 `no-default-branch`.
     - Otherwise: `git symbolic-ref --short HEAD` (a detached HEAD gives 409 `no-default-branch`).
  5. If `refs/heads/<branch>` exists: when it is checked out (`worktree list --porcelain`), 409 `branch-in-use`; otherwise `git branch -m <branch> ended/<branch>-<YYYYMMDD-HHMMSS UTC>` (same form as devd `endedBranch`).
  6. `git worktree add --no-track -b <branch> <wt> <base>`. `--no-track` stops a push from targeting the default branch.
  7. `mkdir <sessionsDir>/<id>` with mode 0700, then write `session.json` (`{id, repoPath, worktree, branch, tmux, agent, accountId}`, 0600). For claude, also write `settings.json` (0600): `buildClaudeSettings(JSON.parse(base file) or {} when it is missing, …)`. For codex, run `<repoRoot>/image/seed-codex-hooks.sh` with env `CODEX_HOME=<pool>/<id>`, `DEVD_HOOK=<repoRoot>/image/vendor/devd-hooks/devd-hook.sh`, `WARP_HOOK=/nonexistent`.
  8. `tmux -u -L devbox new-session -d -s <id> -c <wt> -x 200 -y 50 -e K=V… /bin/sh <launcher> <agentBin> <flags…> [-- <prompt>]`. Env:
     - `PATH` = `cfg.sessionPath` or the login-shell PATH; when that cannot be read, 500 `path-unavailable`.
     - `LANG` = `process.env.LANG ?? "en_US.UTF-8"`.
     - the session keys from Global Constraints.
     - `req.env`.
  9. Check that `has-session` succeeds, then return.
  - `mac-agent-launch.sh`: `"$@"; printf '\033[?1000l\033[?1002l\033[?1003l\033[?1006l\033[?1049l'; exec "${SHELL:-/bin/zsh}" -l`. This keeps the pane alive after the agent exits, as `agent-launch.sh` does on the VPS. The launcher is run through `/bin/sh`, so no exec bit is needed.
  - `docs/mac.md` §8, "Mac sessions":
    - Listener `mac` config keys and defaults; `DEVD_MAC_URL` on the server.
    - One Mac login per pool account: `mkdir -p ~/.claude-pool/accounts/<id> && CLAUDE_CONFIG_DIR=~/.claude-pool/accounts/<id> claude` then `/login`, then symlink `CLAUDE.md`, `rules`, `skills`, `plugins`, `agents`, `commands` from `~/.claude`, but not `settings.json`.
    - Codex: `CODEX_HOME=~/.codex-pool/accounts/<id> codex login`, link `AGENTS.md`, `skills`, `plugins`, not `config.toml`. The default Codex account id is `default`.
    - Account ids come from the dashboard Accounts page.
    - Sessions run on `tmux -L devbox` (`tmux -L devbox ls`, `tmux -L devbox attach -t <id>`).
    - `jq` and `curl` must be on PATH (`/usr/bin`).
  - `install.ts` prints `checkMacTools` results after the notifier step.
- [ ] **Step 5: Run** the same command, then `bun run ci`. Expected: PASS.
- [ ] **Step 6: Commit**
```
git add shared/macHost.ts listener/src/macSessions.ts listener/src/claudeSettings.ts listener/bin/mac-agent-launch.sh listener/src/server.ts listener/src/main.ts listener/install.ts listener/README.md docs/mac.md listener/test/macSessions.test.ts listener/test/claudeSettings.test.ts listener/test/install.test.ts
git -c user.name="LNRT" -c user.email="misalenert@gmail.com" commit -m "feat(listener): start Mac sessions in their own worktree and tmux with per-session hooks and pool profile"
```

### Task 6: Listener — end, changes, copy-mode cancel, notification click

**Files:**
- Modify: `shared/macHost.ts`, `listener/src/macSessions.ts`, `listener/src/server.ts` (`POST /sessions/:id/end`, `GET /sessions/:id/changes`, `POST /sessions/:id/copy-mode-cancel`; `parseSession` accepts `host`; `/clicked`), `listener/src/actions.ts` (`NotifySession.host?`)
- Test: `listener/test/macSessions.test.ts`, `listener/test/server.test.ts`

**Interfaces:**
- Consumes: `MacSessionHost`, `session.json` (Task 5).
- Produces:
```ts
export interface MacEndResult { keptWorktree: string | null }
MacSessionHost.end(id: string, o: { force: boolean; keepWorktree: boolean }): Promise<MacEndResult>;
MacSessionHost.changes(id: string): Promise<string[] | null>;   // null = status unreadable
MacSessionHost.copyModeCancel(id: string, name: string): Promise<void>; // name ~ /^web-[A-Za-z0-9._-]+$/
// listener/src/actions.ts
export interface NotifySession { id: string; project: string; repo: string; runtime?: "tmux" | "chat"; host?: "vps" | "mac" }
```

- [ ] **Step 1: Write failing tests**
```ts
test("end refuses uncommitted changes with the file list and changes nothing", async () => {
  writeFileSync(join(wt, "a.txt"), "x");
  await expect(host.end(id, { force: false, keepWorktree: false })).rejects.toMatchObject({ status: 409, code: "uncommitted", files: ["?? a.txt"] });
  expect(existsSync(wt)).toBe(true); expect(tmuxKilled).toEqual([]);
});
test("end with force kills tmux, removes the worktree, keeps the branch and removes the session dir", async () => {
  expect(await host.end(id, { force: true, keepWorktree: false })).toEqual({ keptWorktree: null });
  expect(tmuxKilled).toEqual([[tmuxBin, "-u", "-L", "devbox", "kill-session", "-t", "=" + id]]);
  expect(existsSync(wt)).toBe(false);
  expect(git(repo, "branch", "--list", "session/web-2").trim()).toBe("session/web-2");
  expect(existsSync(join(sessionsDir, id))).toBe(false);
});
test("end with keepWorktree keeps a dirty worktree and says where", async () => {
  expect(await host.end(id, { force: false, keepWorktree: true })).toEqual({ keptWorktree: wt });
});
test("end is idempotent: no session dir, no tmux → {keptWorktree:null}", async () => { /* second call after a full end */ });
test("an unreadable worktree status refuses unless forced (status-unknown)", async () => { /* break .git file → 409 status-unknown */ });
test("changes lists porcelain entries, [] when clean, null when git fails", async () => { /* … */ });
test("copyModeCancel sends -X cancel to the exact grouped session and refuses a bad name", async () => {
  await host.copyModeCancel(id, "web-dev-mac-notes-3");
  expect(last()).toEqual([tmuxBin, "-u", "-L", "devbox", "send-keys", "-t", "=web-dev-mac-notes-3", "-X", "cancel"]);
  await expect(host.copyModeCancel(id, "main; kill-server")).rejects.toMatchObject({ status: 400 });
});
// server.test.ts
test("a click on a Mac session's notification opens its thread in the Mac app, not Warp", async () => {
  const { app, threads, focused, attached } = fixture();
  await post(app, "/clicked", { id: "dev-mac-notes", project: "mac", repo: "notes", runtime: "tmux", host: "mac" }, "secret");
  expect(threads).toEqual(["dev-mac-notes"]); expect(focused).toEqual([]); expect(attached).toEqual([]);
});
test("a click on a VPS tmux session still focuses Warp", async () => { /* host absent → focusWarp("notes") called */ });
test("notify keeps host in the session it forwards", async () => { /* /notify session {…, host:"mac"} → notified[0][2].session.host === "mac" */ });
```
- [ ] **Step 2: Run** `bun test listener/test/macSessions.test.ts listener/test/server.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.**
  - End: read `session.json`; if it is missing and there is no tmux, return `{keptWorktree:null}`. If the worktree exists and neither `keepWorktree` nor `force` is set, run `git -C wt status --porcelain --untracked-files=all`: lines → 409 `uncommitted`; non-zero exit → 409 `status-unknown`. Then `kill-session` (missing is fine). Unless `keepWorktree`, run `git -C repoPath worktree remove --force wt`; a failure returns 500 `worktree-remove-failed` with git's stderr and is never followed by a plain `rm`. Finally `rm -rf <sessionsDir>/<id>`.
  - `parseSession` accepts `host === "mac" | "vps"`.
  - `/clicked`: `if (session?.runtime === "chat" || session?.host === "mac") actions.openThread(session.id)`.
- [ ] **Step 4: Run** the same command, then `bun run ci`. Expected: PASS.
- [ ] **Step 5: Commit**
```
git add shared/macHost.ts listener/src/macSessions.ts listener/src/server.ts listener/src/actions.ts listener/test/macSessions.test.ts listener/test/server.test.ts
git -c user.name="LNRT" -c user.email="misalenert@gmail.com" commit -m "feat(listener): end Mac sessions safely, report worktree changes, open their thread on click"
```

### Task 7: Listener — WebSocket PTY on a grouped tmux session

**Files:**
- Create: `shared/ptyFrame.ts`, `listener/src/macPty.ts`
- Modify: `devd/src/pty.ts` (re-export `frame` from `shared/ptyFrame.ts`; behaviour unchanged), `listener/src/server.ts` (upgrade `GET /sessions/:id/pty`; return `{ fetch, websocket }`), `listener/src/main.ts` (`websocket`)
- Test: `listener/test/macPty.test.ts`, `devd/test/pty.test.ts` (unchanged, must stay green)

**Interfaces:**
- Consumes: `MacConfig`, `macTmuxName` (Task 5), `image/devbox-pty` protocol.
- Produces:
```ts
// shared/ptyFrame.ts
export function frame(type: "i" | "r", payload: string): Uint8Array;
// listener/src/macPty.ts
export type PtyMsg = { t: "i"; d: string } | { t: "r"; cols: number; rows: number };
export function ptyArgv(cfg: MacConfig, repoRoot: string, tmuxName: string, name: string): string[];
//  [pythonBin, <repoRoot>/image/devbox-pty, tmuxBin, "-u", "-L", tmuxSocket, "new-session", "-t", tmuxName, "-s", name, ";", "set-option", "destroy-unattached", "on"]
export function ptyHandlers(d: { cfg: MacConfig; repoRoot: string; spawn?: typeof Bun.spawn; hasSession: (tmux: string) => Promise<boolean> }): {
  upgrade(req: Request, server: { upgrade(req: Request, o: { data: unknown }): boolean }, id: string): Promise<Response | undefined>;
  websocket: { open(ws): void; message(ws, msg: string): void; close(ws): void };
};
```
Wire protocol: devd→listener text JSON `PtyMsg`; listener→devd text (UTF-8 decoded with `stream: true`). Query: `?name=web-…&cols=80&rows=24`. Auth: `Authorization: Bearer`.

- [ ] **Step 1: Write failing tests**
```ts
test("ptyArgv groups onto <id> on the devbox socket through devbox-pty", () => {
  expect(ptyArgv(cfg.mac, "/r", "dev-mac-notes", "web-dev-mac-notes-1")).toEqual(["/usr/bin/python3", "/r/image/devbox-pty",
    "/opt/homebrew/bin/tmux", "-u", "-L", "devbox", "new-session", "-t", "dev-mac-notes", "-s", "web-dev-mac-notes-1", ";", "set-option", "destroy-unattached", "on"]);
});
test("input and resize become devbox-pty frames in order; output goes back as text", async () => {
  // fake spawn captures stdin writes; ws.message('{"t":"r","cols":100,"rows":30}') then '{"t":"i","d":"ls\\r"}'
  expect(writes).toEqual([frame("r", "80,24"), frame("r", "100,30"), frame("i", "ls\r")]);
  fakeStdout.push(new TextEncoder().encode("žluť")); expect(sent).toEqual(["žluť"]);
});
test("the upgrade needs the token, a valid name and a live <id>", async () => {
  // no auth → 401; name "x" → 400; hasSession false → 404 code "unknown-session"; ok → undefined (upgraded)
});
test("closing the socket closes stdin and kills the process", async () => { /* end() and kill() called once */ });
```
- [ ] **Step 2: Run** `bun test listener/test/macPty.test.ts devd/test/pty.test.ts`. Expected: FAIL (new module missing).
- [ ] **Step 3: Implement** as specified, spawning with env `TERM=xterm-256color`. `devbox-pty` is reused as-is: it is POSIX Python (pty, select, termios) and runs unchanged on macOS. `image/devbox-pty` is mode 100644, so it is run through `pythonBin`.
- [ ] **Step 4: Run** the same command, then `bun run ci`. Expected: PASS.
- [ ] **Step 5: Commit**
```
git add shared/ptyFrame.ts listener/src/macPty.ts listener/src/server.ts listener/src/main.ts devd/src/pty.ts listener/test/macPty.test.ts
git -c user.name="LNRT" -c user.email="misalenert@gmail.com" commit -m "feat(listener): WebSocket PTY onto a grouped tmux session of a Mac session"
```

### Task 8: devd — listener client Mac methods and start-request builders

**Files:**
- Modify: `devd/src/listener.ts` (new methods + `ListenerError`), `devd/src/index.ts` (delegate L149–158 gets the new methods), `devd/test/helpers/apiHarness.ts` (fake listener gets the new methods)
- Modify: `devd/src/claudeSetup.ts` (export `macMcpServers`, `macClaudeMcpConfig`, `macCodexMcpOverrides`)
- Modify: `devd/src/sessions.ts` (export `macSessionBranch`, `macWorktreeName`, `macOtelResourceAttributes`)
- Modify: `devd/src/accountLease.ts` (extract `leaseAccount` from the `/api/accounts/lease` route body), `devd/src/api.ts` (route calls it; output unchanged)
- Test: `devd/test/listener.test.ts`, `devd/test/macStartParams.test.ts`, `devd/test/accountsApi.test.ts` (existing, must stay green)

**Interfaces:**
- Consumes: `shared/macHost.ts` types (Tasks 4–6).
- Produces:
```ts
// devd/src/listener.ts
export class ListenerError extends Error { constructor(public status: number, message: string, public code?: string, public files?: string[]) }
// ListenerClient gains:
macProjects(): Promise<MacProjectsList>;
macCreateProject(name: string): Promise<MacProject>;
macClone(repo: string, cloneUrl: string): Promise<{ path: string; cloned: boolean }>;   // timeout 900_000
macStart(req: MacStartRequest): Promise<MacStartResult>;                                // timeout 120_000
macSessions(): Promise<MacSessionsList>;                                                // timeout 5_000
macEnd(id: string, o: { force: boolean; keepWorktree: boolean }): Promise<MacEndResult>;// timeout 60_000
macChanges(id: string): Promise<string[] | null>;
macCopyModeCancel(id: string, name: string): Promise<void>;
macPty(id: string, name: string, cols: number, rows: number): { url: string; headers: Record<string, string> } | null; // ws://… ; null when unconfigured
// devd/src/claudeSetup.ts — vault servers only: no BUILTIN_MCP (container Playwright wrapper), no withCoolifyCompatibility (/opt paths)
export function macMcpServers(vault: Record<string, unknown>): Record<string, unknown>;
export function macClaudeMcpConfig(vault: Record<string, unknown>): string;          // JSON {"mcpServers":{…}}
export function macCodexMcpOverrides(vault: Record<string, unknown>): { overrides: string[]; skipped: string[] };
// devd/src/sessions.ts
export function macSessionBranch(project: string, repo: string, id: string): string;  // sessionBranch(project, repo, id, false)!
export function macWorktreeName(project: string, repo: string, id: string, taken: ReadonlySet<string>): string;
export function macOtelResourceAttributes(id: string, project: string, repo: string, accountLabel: string | null): string;
// devd/src/accountLease.ts
export function leaseAccount(db: Database, settings: AccountPoolSettings, r: { client: LeaseClient; sessionId: string | null; label: string | null; force?: boolean }, now: number): { accountId: string | null; label: string | null; exhausted: boolean };
```

- [ ] **Step 1: Write failing tests**
```ts
// devd/test/listener.test.ts (fake Bun.serve)
test("macStart posts the request with the bearer token and returns the result", async () => { /* path /sessions, auth "Bearer tajny" */ });
test("a 409 from the listener becomes ListenerError with code and files", async () => {
  // fake answers 409 {error:"uncommitted changes", code:"uncommitted", files:["?? a.txt"]}
  await expect(c.macEnd("dev-mac-notes", { force: false, keepWorktree: false })).rejects.toMatchObject({ status: 409, code: "uncommitted", files: ["?? a.txt"] });
});
test("an unconfigured client refuses Mac calls with a permanent error; macPty is null", async () => { /* createListenerClient(undefined, undefined) */ });
test("macPty builds ws:// from http:// with the token header", () => {
  expect(createListenerClient("http://100.64.0.2:7777", "t").macPty("dev-mac-notes", "web-dev-mac-notes-1", 80, 24))
    .toEqual({ url: "ws://100.64.0.2:7777/sessions/dev-mac-notes/pty?name=web-dev-mac-notes-1&cols=80&rows=24", headers: { authorization: "Bearer t" } });
});
// devd/test/macStartParams.test.ts
test("a Mac branch is never the default branch, even for the base id", () => {
  expect(macSessionBranch("lnrt", "web", "dev-lnrt-web")).toBe("session/web-1");
  expect(macSessionBranch("lnrt", "web", "dev-lnrt-web-3")).toBe("session/web-3");
});
test("worktree name is <repo>-<n>, bumped with the project when another Mac row holds it, refused when both are taken", () => {
  expect(macWorktreeName("lnrt", "web", "dev-lnrt-web-2", new Set())).toBe("web-2");
  expect(macWorktreeName("mac", "web", "dev-mac-web-2", new Set(["web-2"]))).toBe("web-mac-2");
  expect(() => macWorktreeName("mac", "web", "dev-mac-web-2", new Set(["web-2", "web-mac-2"]))).toThrow("worktree name web-2 is taken");
});
test("Mac OTEL attributes say devbox.host=mac and carry a comma-free account", () => {
  expect(macOtelResourceAttributes("dev-mac-notes", "mac", "notes", "a@b.cz (Org, s.r.o.)"))
    .toBe("devbox.session.id=dev-mac-notes,project=mac,repo=notes,devbox.host=mac,devbox.account=a@b.cz (Org  s.r.o.)");
});
test("Mac MCP is the vault's servers only, without the container Playwright wrapper and coolify shim, Codex fields stripped for Claude", () => {
  const vault = { plane: { command: "uvx", args: ["plane-mcp-server@1"], env: { K: "v" }, startup_timeout_sec: 30 },
    "lnrt-coolify": { command: "npx", args: ["-y", "@masonator/coolify-mcp@2.12.0"], env: { COOLIFY_BASE_URL: "https://c" } } };
  expect(JSON.parse(macClaudeMcpConfig(vault))).toEqual({ mcpServers: { plane: { command: "uvx", args: ["plane-mcp-server@1"], env: { K: "v" } },
    "lnrt-coolify": { command: "npx", args: ["-y", "@masonator/coolify-mcp@2.12.0"], env: { COOLIFY_BASE_URL: "https://c" } } } });
  expect(macClaudeMcpConfig({})).toBe('{"mcpServers":{}}');
});
test("Codex overrides are TOML inline tables, Plane deletes disabled, untranslatable servers reported", () => {
  const o = macCodexMcpOverrides({ plane: { command: "uvx", args: ["plane-mcp-server@1"], env: { K: 'a"b' } }, ctx: { url: "https://c7", headers: { Authorization: "Bearer x" } }, bad: 5 });
  expect(o.overrides[0]).toStartWith('mcp_servers.ctx={url="https://c7",http_headers={Authorization="Bearer x"}}');
  expect(o.overrides[1]).toContain('env={K="a\\"b"}'); expect(o.overrides[1]).toContain('disabled_tools=["delete_cycle"');
  expect(o.skipped).toEqual(["bad"]);
});
test("leaseAccount records a mac lease with its session id; the route still answers a session-less mac lease", () => {
  const r = leaseAccount(db, settings, { client: "mac", sessionId: "dev-mac-notes", label: "mac/notes" }, 1000);
  expect(leaseHistory(db, "mac", "dev-mac-notes")[0]).toMatchObject({ account_id: r.accountId, session_id: "dev-mac-notes" });
});
```
- [ ] **Step 2: Run** `bun test devd/test/listener.test.ts devd/test/macStartParams.test.ts devd/test/accountsApi.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.**
  - The `post` helper reads `{error, code, files}` into `ListenerError`.
  - Add a `get` helper with the bearer token.
  - Codex inline TOML reuses `tomlString`/`tomlKey`/`codexStdioMetadata` and `PLANE_DELETE_TOOLS`.
  - `leaseAccount` is the exact body of the route from `leaseHistory` to `insertLease`. The route keeps `sessionId = client === "devbox" ? … : null` (the Mac shim is unchanged).
- [ ] **Step 4: Run** the same command, then `bun run ci`. Expected: PASS.
- [ ] **Step 5: Commit**
```
git add devd/src/listener.ts devd/src/index.ts devd/src/claudeSetup.ts devd/src/sessions.ts devd/src/accountLease.ts devd/src/api.ts devd/test/helpers/apiHarness.ts devd/test/listener.test.ts devd/test/macStartParams.test.ts
git -c user.name="LNRT" -c user.email="misalenert@gmail.com" commit -m "feat(devd): listener client for Mac sessions and the start parameters (branch, worktree, OTEL, MCP, lease)"
```

### Task 9: devd — create path for `host: "mac"` and the projects proxy

**Files:**
- Create: `devd/src/macHost.ts` (`MacHost` implements `MacOps`; readiness, lease, request builder)
- Modify: `devd/src/sessions.ts` (`SessionDeps.mac?: MacOps`; `openMac`; private `rollbackMac`), `devd/src/api.ts` (POST `/api/sessions` host branch at L1072; `GET/POST /api/mac/projects`; `ApiDeps.mac?: MacHost`), `devd/src/index.ts` (construct `MacHost`, `mgr` deps), `docs/configuration.md` (`DEVD_MAC_URL`)
- Test: `devd/test/macOpen.test.ts`, `devd/test/macApi.test.ts`

**Interfaces:**
- Consumes: Tasks 1, 2, 8.
- Produces:
```ts
// devd/src/macHost.ts
export class MacOfflineError extends Error { readonly code = "mac-offline" }  // message "the Mac is offline: <reason>"
export class MacUnavailableError extends Error { readonly code = "mac-unavailable" } // not configured / vault locked
export interface MacOps {
  requireReady(): void;
  ensureRepo(repo: string, cloneUrl: string): Promise<{ path: string; cloned: boolean }>;
  lease(agent: MacAgent, sessionId: string, label: string): { accountId: string; label: string };
  startRequest(x: { id: string; project: string; repo: string; repoPath: string; worktreeName: string; branch: string; agent: MacAgent; accountId: string; accountLabel: string; secret: string; prompt?: string }): MacStartRequest;
  start(req: MacStartRequest): Promise<MacStartResult>;
  end(id: string, o: { force: boolean; keepWorktree: boolean }): Promise<MacEndResult>;
  changes(id: string): Promise<string[] | null>;
}
export interface MacHostDeps {
  db: Database; listener: ListenerClient; devdUrl: string | undefined; listenerConfigured: () => boolean;
  vaultReady: () => boolean; mcpServers: () => Record<string, unknown>;
  claudeLease: (sessionId: string, label: string) => { accountId: string | null; label: string | null };
  codexSelect: () => { accountId: string; label: string }; // throws AccountError
  log?: (sessionId: string, type: string, data: unknown) => void;
}
export class MacHost implements MacOps { constructor(d: MacHostDeps); online(): boolean | null; offlineReason(): string | null; /* poll() etc. in Task 12 */ }
// devd/src/sessions.ts
export interface MacOpenRequest {
  source: { kind: "devbox"; folder: string; project: string; repo: string; cloneUrl: string } | { kind: "local"; path: string };
  agent: MacAgent; prompt?: string; requestId?: string;
}
SessionManager.openMac(t: MacOpenRequest): Promise<{ session: SessionRow; pull: PullResult; created: true; phases?: OpenPhase[] }>;
```

- [ ] **Step 1: Write failing tests**
```ts
// devd/test/macOpen.test.ts — SessionManager with a fake MacOps recording calls
test("openMac reserves the id, leases with the session id, inserts a container-less row and records the worktree", async () => {
  const r = await mgr.openMac({ source: { kind: "devbox", folder: "lnrt", project: "lnrt", repo: "web", cloneUrl: "https://g/web.git" }, agent: "claude" });
  expect(r.created).toBe(true);
  expect(getSession(db, "dev-lnrt-web")).toMatchObject({ host: "mac", container: "", port_base: -1, runtime: "tmux", agent: "claude",
    branch: "session/web-1", local_path: "/Users/o/My-Repositories/web", local_worktree: "/Users/o/My-Repositories/.devbox-worktrees/web-1" });
  expect(ops.leased).toEqual([["claude", "dev-lnrt-web", "lnrt/web"]]);
  expect(getMacSessionSecret(db, "dev-lnrt-web")).toMatch(/^[0-9a-f]{64}$/);
  expect(ops.started[0]).toMatchObject({ id: "dev-lnrt-web", worktreeName: "web-1", branch: "session/web-1", secret: getMacSessionSecret(db, "dev-lnrt-web") });
});
test("a local project gets folder/project mac and its folder name as repo", async () => {
  await mgr.openMac({ source: { kind: "local", path: "/Users/o/My-Repositories/male-ja" }, agent: "codex" });
  expect(getSession(db, "dev-mac-male-ja")).toMatchObject({ folder: "mac", project: "mac", repo: "male-ja", local_path: "/Users/o/My-Repositories/male-ja" });
});
test("a refusal from the listener rolls back row, secret and lease and returns its reason", async () => {
  ops.startError = new ListenerError(409, "account acc9 is not logged in on this Mac: …", "profile-missing");
  await expect(mgr.openMac(req)).rejects.toThrow("account acc9 is not logged in on this Mac");
  expect(getSession(db, "dev-lnrt-web")).toBeNull(); expect(getMacSessionSecret(db, "dev-lnrt-web")).toBeNull();
  expect(activeLeasesFor(db, "dev-lnrt-web")).toEqual([]);
});
test("a start whose outcome is unknown ends it on the Mac first, and keeps the row stopped when that fails too", async () => {
  ops.startError = new DOMException("timed out", "TimeoutError");
  await expect(mgr.openMac(req)).rejects.toThrow(/timed out/); expect(ops.ended).toEqual([["dev-lnrt-web", { force: true, keepWorktree: false }]]);
  expect(getSession(db, "dev-lnrt-web")).toBeNull();
  ops.endError = new Error("unreachable");
  await expect(mgr.openMac(req)).rejects.toThrow("so session dev-lnrt-web is kept — end it to clean up");
  expect(getSession(db, "dev-lnrt-web")!.status).toBe("stopped");
});
test("not ready (offline, vault locked, no DEVD_MAC_URL) refuses before any id or lease", async () => { /* requireReady throws → no row, no lease */ });
test("no Claude account in the pool refuses instead of starting on the default login", async () => {
  // MacHost.lease with claudeLease → {accountId:null} throws "no Claude pool account is available for a Mac session"
});
test("clone progress is reported as the clone step, then worktree and container", async () => { /* openProgressFor({folder:"lnrt",…}) steps */ });
// devd/test/macApi.test.ts
test("a Mac start from a container address is refused 403 and the listener is never called", async () => {
  const r = await post("/api/sessions", { host: "mac", localPath: "/Users/o/My-Repositories/notes", agent: "claude" }, { remoteAddr: "172.18.0.5" });
  expect(r.status).toBe(403); expect(macOps.started).toEqual([]);
});
test("POST /api/sessions host=mac validates agent, runtime, solo, sessionId, effort and source", async () => {
  expect((await post(..., { host: "mac", localPath: P, agent: "grok" })).status).toBe(400);    // "Mac sessions run Claude or Codex"
  expect((await post(..., { host: "mac", localPath: P, runtime: "chat" })).status).toBe(400);  // "Mac sessions run in tmux"
  expect((await post(..., { host: "mac", localPath: P, folder: "a", project: "b", repo: "c" })).status).toBe(400); // exactly one source
  expect((await post(..., { host: "mac", localPath: "relative/x" })).status).toBe(400);
  expect((await post(..., { host: "mac", localPath: P, agent: "claude", solo: true })).status).toBe(400);
});
test("POST /api/sessions host=mac answers 201 with the session; offline → 503 mac-offline", async () => { /* … */ });
test("a VPS POST /api/sessions is unchanged (host omitted or vps)", async () => { /* existing path, mgr.open called, not openMac */ });
test("GET /api/mac/projects proxies the listener; POST creates; both need a trusted address", async () => { /* … */ });
```
- [ ] **Step 2: Run** `bun test devd/test/macOpen.test.ts devd/test/macApi.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.** Pinned `openMac` order:
  1. `mac.requireReady()`.
  2. Lock `[openKey(t)]`; `id = nextSessionId(db, project, repo)` (always fresh).
  3. Lock `[id]`:
     - progress `clone`, then `repoPath`: from `mac.ensureRepo` for devbox, from `source.path` for local.
     - `branch`, `worktreeName`. `taken` = basenames of `local_worktree` of the other Mac rows.
     - `lease`, then `secret = randomBytes(32).toString("hex")`.
     - Synchronously: `insertSession({… host:"mac", container:"", port_base: macPortBase(db), status:"running", runtime:"tmux", local_path: repoPath, branch })`, `setMacSessionSecret`, `setRepoAgent`.
     - progress `worktree`, `mac.start(mac.startRequest(…))`, `setMacLocalWorktree`, `logEvent(id, "open", {host:"mac", base, worktree})`, plus `branch-archived` when one was archived.
  - `rollbackMac`:
    - `ListenerError` with a status: the listener rolled back itself. Release leases and delete the row.
    - Any other error: `mac.end(id, {force:true, keepWorktree:false})`. On success, release and delete. On failure, set status `stopped`, release, and throw `${cause}; the Mac side could not be cleaned up (${e}), so session ${id} is kept — end it to clean up`.
  - `MacHost.requireReady` checks, in order:
    - `devdUrl` set, else "Mac sessions are not configured: set DEVD_MAC_URL".
    - `listenerConfigured()`, else "the listener is not configured (DEVD_LISTENER_URL / listenerToken)".
    - `vaultReady()`, else "the vault is locked: unlock it first".
    - `online() !== false`, else `MacOfflineError`.
  - `startRequest` env:
    - `CLAUDE_CODE_ENABLE_TELEMETRY=1`, `OTEL_METRICS_EXPORTER=otlp`, `OTEL_EXPORTER_OTLP_PROTOCOL=http/json`, `OTEL_EXPORTER_OTLP_ENDPOINT=<devdUrl>`, `OTEL_METRIC_EXPORT_INTERVAL=10000`.
    - `OTEL_RESOURCE_ATTRIBUTES=macOtelResourceAttributes(...)`.
    - `claude: { mcpConfig: macClaudeMcpConfig(mcpServers()) }` or `codex: { configOverrides }`. Skipped Codex servers are logged as event `mac-mcp-skipped {names}`.
  - API: `body.host === "mac"` branches before the VPS logic. It requires `isApprovalAllowed`. A missing agent resolves via `resolveAgent(undefined, getRepoAgent(...))` and must be claude or codex. A prompt needs more than one word, as for tmux. Errors map: `MacOfflineError` → 503, `MacUnavailableError` → 503, `ListenerError` → its status (409/400/502), `MacSessionError` → 409, `SessionBusyError` → existing `busy`.
  - index.ts:
    - `vaultReady: () => !vault || !vault.isLocked()`.
    - `mcpServers: () => (secrets.mcpServers as Record<string, unknown>) ?? {}`.
    - `devdUrl: process.env.DEVD_MAC_URL`.
    - `claudeLease: (sid, label) => leaseAccount(db, accountPoolSettings(), { client: "mac", sessionId: sid, label }, Date.now())`.
    - `codexSelect: () => codexAccounts.select()`.
  - `docs/configuration.md`: row `DEVD_MAC_URL` | — | how agents in Mac sessions reach devd over the tailnet (hooks, OTEL); unset = Mac sessions off.
- [ ] **Step 4: Run** the same command, then `bun run ci`. Expected: PASS.
- [ ] **Step 5: Commit**
```
git add devd/src/macHost.ts devd/src/sessions.ts devd/src/api.ts devd/src/index.ts docs/configuration.md devd/test/macOpen.test.ts devd/test/macApi.test.ts
git -c user.name="LNRT" -c user.email="misalenert@gmail.com" commit -m "feat(devd): start sessions on the Mac with a pool lease, per-session secret and full rollback"
```

### Task 10: Hooks — per-session secret, Mac host in notifications

**Files:**
- Modify: `image/vendor/devd-hooks/devd-hook.sh` (both curl calls add the header when `DEVBOX_SESSION_SECRET` is set), `devd/src/api.ts` (`/api/agent-event` L1769: secret check before the `session_start` branch; skip `d.mirror?.poke` for Mac), `devd/src/agentEvents.ts` (L10 `NotifySession.host?`; L287 `host: s.host`)
- Create: `devd/src/macSecret.ts`
- Test: `devd/test/devdHookLiveEvents.test.ts`, `devd/test/agentEventApi.test.ts`, `devd/test/agentEvents.test.ts`

**Interfaces:**
- Consumes: `getMacSessionSecret` (Task 1), `isMacSession` (Task 2).
- Produces:
```ts
// devd/src/macSecret.ts
export const SESSION_SECRET_HEADER = "x-devbox-session-secret";
export function macHookRefusal(db: Database, s: SessionRow | null, header: string | undefined): string | null; // timingSafeEqual; null for VPS rows
// agentEvents.ts
export interface NotifySession { …; host?: SessionHost }
```

- [ ] **Step 1: Write failing tests**
```ts
// devdHookLiveEvents.test.ts — the fake curl also captures -H values
test("the emitter sends the session secret header only when DEVBOX_SESSION_SECRET is set", async () => {
  expect((await emitWith({ DEVBOX_SESSION_SECRET: "abc" }, "stop", {})).headers).toContain("x-devbox-session-secret: abc");
  expect((await emitWith({}, "stop", {})).headers.join(" ")).not.toContain("x-devbox-session-secret");
});
// agentEventApi.test.ts
test("a Mac session's event needs its secret (403 without or with a wrong one); with it the hub gets the event", async () => {
  const { a, db } = app([MAC_ROW]); setMacSessionSecret(db, MAC_ROW.id, "f".repeat(64));
  expect((await a.fetch(post("/api/agent-event", { sessionId: MAC_ROW.id, event: "stop" }))).status).toBe(403);
  expect((await a.fetch(postH("/api/agent-event", { sessionId: MAC_ROW.id, event: "stop" }, { "x-devbox-session-secret": "0".repeat(64) }))).status).toBe(403);
  expect((await a.fetch(postH("/api/agent-event", { sessionId: MAC_ROW.id, event: "stop" }, { "x-devbox-session-secret": "f".repeat(64) }))).status).toBe(200);
});
test("session_start of a Mac session is checked too", async () => { /* no header → 403 */ });
test("a VPS session's event still needs no secret", async () => { /* ROW, no header → 200 (unchanged) */ });
test("a Mac session without a stored secret is refused, never let through", async () => { /* 403 */ });
test("a Mac event does not poke the transcript mirror", async () => { /* mirror.poke spy not called for MAC_ROW, called for ROW */ });
// agentEvents.test.ts
test("a Mac session's notification carries host mac", () => { /* notify spy: extra.session.host === "mac" */ });
```
- [ ] **Step 2: Run** `bun test devd/test/devdHookLiveEvents.test.ts devd/test/agentEventApi.test.ts devd/test/agentEvents.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.**
  - Hook script: `secret_h=(); [ -n "${DEVBOX_SESSION_SECRET:-}" ] && secret_h=(-H "x-devbox-session-secret: $DEVBOX_SESSION_SECRET")`, used in both `curl` calls. VPS containers do not set the variable, so their request is byte-identical.
  - Route: right after the `body.sessionId` check, `const refusal = macHookRefusal(d.db, getSession(d.db, body.sessionId), c.req.header(SESSION_SECRET_HEADER)); if (refusal) return c.json({ error: refusal }, 403);`.
- [ ] **Step 4: Run** the same command, then `bun run ci`. Expected: PASS.
- [ ] **Step 5: Commit**
```
git add image/vendor/devd-hooks/devd-hook.sh devd/src/macSecret.ts devd/src/api.ts devd/src/agentEvents.ts devd/test/devdHookLiveEvents.test.ts devd/test/agentEventApi.test.ts devd/test/agentEvents.test.ts
git -c user.name="LNRT" -c user.email="misalenert@gmail.com" commit -m "feat(devd): Mac session hooks prove their session with a per-session secret"
```

### Task 11: End of a Mac session

**Files:**
- Modify: `devd/src/sessions.ts` (`end` L1728: opts gains `force?: boolean`; Mac rows go to new private `endMacLocked`; the failure path skips `containerState` for Mac), `devd/src/api.ts` (`/api/sessions/:id/end` L1235: body `force`; map `ListenerError` 409 `uncommitted` → 409 `{error, code:"uncommitted", files, message}`; `MacOfflineError` → 503), `devd/src/autoEnd.ts` (`endSessionKeepingWork` asks Mac changes), `devd/src/threadApi.ts` (settle L266: Mac worktree check), `devd/src/index.ts` (inbox `worktreeChanges`, `d.worktree` for Mac)
- Test: `devd/test/macEnd.test.ts`, `devd/test/autoEnd.test.ts`

**Interfaces:**
- Consumes: `MacOps.end/changes` (Task 9), `keepTranscript`/`keepChats` (existing private).
- Produces:
```ts
SessionManager.end(id: string, soloAction?: "keep" | "delete", opts?: { keepWorktree?: boolean; force?: boolean }): Promise<void>;
// autoEnd.ts AutoEndDeps gains:
macChanges?: (s: SessionRow) => Promise<string[] | null>;
```

- [ ] **Step 1: Write failing tests**
```ts
test("ending a clean Mac session ends it on the Mac, releases the lease, keeps the transcript record and deletes the row and secret", async () => {
  await mgr.end(MAC_ROW.id);
  expect(ops.ended).toEqual([[MAC_ROW.id, { force: false, keepWorktree: false }]]);
  expect(getSession(db, MAC_ROW.id)).toBeNull(); expect(getMacSessionSecret(db, MAC_ROW.id)).toBeNull();
  expect(listEnded(db)[0]).toMatchObject({ sessionId: MAC_ROW.id, host: "mac", transcript: "missing", keptWorktree: null });
  expect(activeLeasesFor(db, MAC_ROW.id)).toEqual([]);
  expect(dockerCalls).toEqual([]);   // no removeContainer, Borg, dind or fetch-back
});
test("uncommitted changes refuse the end and keep everything; force ends it", async () => {
  ops.endError = new ListenerError(409, "uncommitted changes", "uncommitted", ["?? a.txt"]);
  await expect(mgr.end(MAC_ROW.id)).rejects.toMatchObject({ code: "uncommitted", files: ["?? a.txt"] });
  expect(getSession(db, MAC_ROW.id)!.status).toBe("running");
  ops.endError = null; await mgr.end(MAC_ROW.id, "keep", { force: true });
  expect(ops.ended.at(-1)).toEqual([MAC_ROW.id, { force: true, keepWorktree: false }]);
});
test("POST /api/sessions/:id/end of a dirty Mac session answers 409 uncommitted with the files", async () => {
  expect(await r.json()).toEqual({ error: "dev-mac-notes has uncommitted changes", code: "uncommitted", files: ["?? a.txt"], message: "?? a.txt" });
});
test("ending while the Mac is offline is refused with the reason and the row stays", async () => { /* 503 mac-offline */ });
test("a settle end of a dirty Mac session keeps its worktree, as on the VPS", async () => {
  await endSessionKeepingWork({ db, end: spyEnd, macChanges: async () => ["?? a.txt"] }, MAC_ROW, "settled-manual");
  expect(spyEnd.calls[0]).toEqual([MAC_ROW.id, "keep", { keepWorktree: true }]);
});
test("ending a VPS session is unchanged (endLocked path)", async () => { /* existing tests stay green; mac ops never called */ });
```
- [ ] **Step 2: Run** `bun test devd/test/macEnd.test.ts devd/test/autoEnd.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement** `endMacLocked(s, opts)`:
  1. `revokeShares`.
  2. `this.d.mac!.requireReady()`.
  3. `r = await mac.end(id, { force: !!opts.force, keepWorktree: !!opts.keepWorktree })`.
  4. `killSshAgent`, `releaseThread(id, true)`.
  5. `keepTranscript(s, this.keepChats(id), false, r.keptWorktree)`.
  6. `deleteGitStat`, `releaseLeasesForSession`, `deleteSession`, `logEvent(id, "end", { host: "mac", force: !!opts.force })`.
  - `endSessionKeepingWork`: for a Mac row, `dirt = await (d.macChanges?.(s) ?? Promise.resolve(null))` and `keepWorktree = dirt === null || dirt.length > 0`.
  - The settle route uses `macChanges` and `worktree: s.local_worktree`, so the existing confirmation dialog speaks about the Mac worktree.
- [ ] **Step 4: Run** the same command, then `bun run ci`. Expected: PASS.
- [ ] **Step 5: Commit**
```
git add devd/src/sessions.ts devd/src/api.ts devd/src/autoEnd.ts devd/src/threadApi.ts devd/src/index.ts devd/test/macEnd.test.ts devd/test/autoEnd.test.ts
git -c user.name="LNRT" -c user.email="misalenert@gmail.com" commit -m "feat(devd): end Mac sessions on the Mac, refusing uncommitted work unless forced"
```

### Task 12: Mac offline state and re-adoption after a devd restart

**Files:**
- Modify: `devd/src/macHost.ts` (`poll`, `reconcile`, state), `devd/src/index.ts` (15 s interval and an immediate first poll; `inbox` dep `hostOffline`; `liveStats` adds `hostOffline` for Mac rows; changes trigger `inbox.changedSafe`)
- Test: `devd/test/macHealth.test.ts`

**Interfaces:**
- Consumes: `ListenerClient.macSessions` (Task 8), `SessionManager.busy` (Task 2).
- Produces:
```ts
MacHost.poll(busy: (id: string) => boolean): Promise<void>;
export function reconcileMacRows(db: Database, present: ReadonlySet<string>, busy: (id: string) => boolean, log: (id: string, type: string) => void): string[]; // changed ids
MacHost.onChange?: (ids: string[]) => void;
MacHost.hostOffline(): boolean; // online() === false
```

- [ ] **Step 1: Write failing tests**
```ts
test("a failed poll marks the Mac offline with the reason and refuses actions; the next success clears it", async () => {
  listener.macSessions = async () => { throw new Error("connect ECONNREFUSED 100.64.0.2:7777"); };
  await host.poll(() => false);
  expect(host.online()).toBe(false);
  expect(() => host.requireReady()).toThrow("the Mac is offline: connect ECONNREFUSED 100.64.0.2:7777");
  expect(changed).toEqual([["dev-mac-notes"]]);
});
test("re-adoption: a running row without tmux becomes stopped, a stopped row with tmux becomes running", () => {
  const ids = reconcileMacRows(db, new Set(["dev-mac-b"]), () => false, log);
  expect(getSession(db, "dev-mac-a")!.status).toBe("stopped"); expect(getSession(db, "dev-mac-b")!.status).toBe("running");
  expect(logged).toEqual([["dev-mac-a", "mac-tmux-gone"], ["dev-mac-b", "mac-readopted"]]);
  expect(ids).toEqual(["dev-mac-a", "dev-mac-b"]);
});
test("reconcile leaves rows under an open/end lock alone", () => {
  expect(reconcileMacRows(db, new Set(), (id) => id === "dev-mac-a", log)).toEqual([]);
  expect(getSession(db, "dev-mac-a")!.status).toBe("running");
});
test("reconcile never touches VPS rows", () => { /* VPS running row, empty present set → unchanged */ });
test("the inbox and live payload say hostOffline for Mac rows only", async () => { /* item(MAC).hostOffline true, item(VPS) undefined */ });
```
- [ ] **Step 2: Run** `bun test devd/test/macHealth.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement** as specified. The poll runs only when `listenerConfigured()` and `devdUrl` are set. Transitions call `onChange` with all Mac row ids. Startup recovery already excludes Mac rows (Task 3); the first poll is the re-adoption.
- [ ] **Step 4: Run** the same command, then `bun run ci`. Expected: PASS.
- [ ] **Step 5: Commit**
```
git add devd/src/macHost.ts devd/src/index.ts devd/test/macHealth.test.ts
git -c user.name="LNRT" -c user.email="misalenert@gmail.com" commit -m "feat(devd): Mac offline state from the listener health and re-adoption of Mac sessions"
```

### Task 13: Terminal for Mac sessions through devd

**Files:**
- Create: `devd/src/macPty.ts`
- Modify: `devd/src/api.ts` (terminal route L1638: Mac branch), `devd/src/index.ts` (`apiDeps.macPty`)
- Test: `devd/test/macTerminal.test.ts`, `devd/test/terminal.test.ts` (existing VPS tests stay green)

**Interfaces:**
- Consumes: `ListenerClient.macPty/macCopyModeCancel` (Task 8), `createBridge`/`PtyLike` (`terminal.ts`), listener PTY protocol (Task 7).
- Produces:
```ts
// devd/src/macPty.ts
export function macPtyFor(open: (id: string, name: string, cols: number, rows: number) => { url: string; headers: Record<string, string> } | null,
  WS: typeof WebSocket = WebSocket): (sessionId: string) => SpawnPty; // the returned SpawnPty ignores `container` and `target`
// ApiDeps
macPty?: (sessionId: string) => SpawnPty;
```

- [ ] **Step 1: Write failing tests** (a fake listener `Bun.serve` with `websocket` in the test)
```ts
test("keys and resize travel as JSON, output comes back to the sink, close ends the bridge", async () => {
  const spawn = macPtyFor((id, name, c, r) => ({ url: `ws://127.0.0.1:${srv.port}/sessions/${id}/pty?name=${name}&cols=${c}&rows=${r}`, headers: { authorization: "Bearer t" } }))("dev-mac-notes");
  const pty = spawn("", "web-dev-mac-notes-1", "ignored", 80, 24);
  pty.write("ls\r"); pty.resize(100, 30);
  await waitFor(() => got.length === 2);
  expect(got).toEqual(['{"t":"i","d":"ls\\r"}', '{"t":"r","cols":100,"rows":30}']);
  expect(upgradeAuth).toBe("Bearer t"); expect(upgradeUrl).toContain("name=web-dev-mac-notes-1&cols=80&rows=24");
});
test("the terminal route proxies a Mac session to the listener and refuses extra tmux windows", async () => {
  // ?tmux=main-2 on a Mac row → ws closed 1008 "Extra tmux windows is not available for Mac sessions"
});
test("a Mac terminal while the Mac is offline closes 1011 with the reason", async () => { /* … */ });
test("a VPS terminal still uses d.spawnPty with its container", async () => { /* spawn spy receives VPS container */ });
```
- [ ] **Step 2: Run** `bun test devd/test/macTerminal.test.ts devd/test/terminal.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.**
  - In `onOpen`, after `terminalGuard`: `if (isMacSession(s))`:
    - refuse a `?tmux` other than `main`;
    - refuse offline (`d.mac.requireReady()` throws → close 1011 with the message);
    - otherwise `createBridge({ …, container: "", target: "main", spawn: d.macPty!(s.id), exitCopyMode: (name) => d.listener.macCopyModeCancel(s.id, name) })`.
  - The VPS branch is unchanged.
  - Messages queue until `open`. `onExit` fires on ws `close`/`error`.
- [ ] **Step 4: Run** the same command, then `bun run ci`. Expected: PASS.
- [ ] **Step 5: Commit**
```
git add devd/src/macPty.ts devd/src/api.ts devd/src/index.ts devd/test/macTerminal.test.ts
git -c user.name="LNRT" -c user.email="misalenert@gmail.com" commit -m "feat(devd): terminal of a Mac session proxied to the listener PTY"
```

### Task 14: Dashboard — Where: VPS / Mac, three sources, Mac tag, forced end

**Files:**
- Modify: `dashboard/src/api.ts` (`SessionLive.host?`, `hostOffline?`, `local_path?`; `api.macProjects()`, `api.macCreateProject(name)`; `openSession` body `host`, `localPath`; `end(id, soloAction?, force?)`), `dashboard/src/newSession.ts`, `dashboard/src/pages/NewSession.tsx`, `dashboard/src/inboxView.ts` (`metaTail` L203), `dashboard/src/pages/Sessions.tsx` (tag in the row, forced-end confirm), `dashboard/src/sessionsView.ts`
- Test: `dashboard/src/newSession.test.ts`, `dashboard/src/inboxView.test.ts`, `dashboard/src/sessionsView.test.ts`

**Interfaces:**
- Consumes: `MacProjectsList`, `MacProject` (shared/macHost.ts), `InboxItem.host/hostOffline` (Task 1), the API from Tasks 9 and 11.
- Produces:
```ts
// dashboard/src/newSession.ts
export type Where = "vps" | "mac";
export const MAC_AGENTS: AgentName[] = ["claude", "codex"];
export function macAgentBlock(agent: AgentName): string | null;  // "Mac sessions run Claude or Codex"
export type MacSource = { kind: "devbox"; folder: string; project: string; repo: string; cloneUrl: string } | { kind: "local"; path: string };
export function macStartBody(src: MacSource, agent: AgentName, prompt: string, requestId?: string): Record<string, unknown>;
export function macSourceChoices(list: MacProjectsList): { key: string; label: string; detail: string }[]; // local list rows: "no remote" when origin null
// dashboard/src/inboxView.ts
export const hostTag = (i: Pick<InboxItem, "host" | "hostOffline">): string[];
// dashboard/src/sessionsView.ts
export function endFailure(e: unknown): { uncommitted: string[] } | null; // parses 409 code "uncommitted"
```

- [ ] **Step 1: Write failing tests**
```ts
test("macStartBody: local and devbox sources, tmux and fresh forced", () => {
  expect(macStartBody({ kind: "local", path: "/Users/o/My-Repositories/notes" }, "codex", "")).toEqual({ host: "mac", localPath: "/Users/o/My-Repositories/notes", agent: "codex", runtime: "tmux", fresh: true });
  expect(macStartBody({ kind: "devbox", folder: "lnrt", project: "lnrt", repo: "web", cloneUrl: "https://g/web.git" }, "claude", "fix the build"))
    .toEqual({ host: "mac", folder: "lnrt", project: "lnrt", repo: "web", cloneUrl: "https://g/web.git", agent: "claude", runtime: "tmux", fresh: true, prompt: "fix the build" });
});
test("only Claude and Codex run on the Mac", () => { expect(macAgentBlock("grok")).toBe("Mac sessions run Claude or Codex"); expect(macAgentBlock("codex")).toBeNull(); });
test("local project rows say when there is no remote", () => {
  expect(macSourceChoices({ roots: ["/r"], projects: [{ name: "male-ja", path: "/r/male-ja", origin: null }], skipped: [] }))
    .toEqual([{ key: "/r/male-ja", label: "male-ja", detail: "/r/male-ja · no remote" }]);
});
test("metaTail tags Mac sessions and says when the Mac is offline", () => {
  expect(metaTail({ ...item, host: "mac", runtime: "tmux" }, false)).toEqual(["Mac", "tmux"]);
  expect(metaTail({ ...item, host: "mac", hostOffline: true, runtime: "tmux" }, false)).toEqual(["Mac offline", "tmux"]);
  expect(metaTail({ ...item, host: "vps", runtime: "tmux" }, false)).toEqual(["tmux"]);
});
test("endFailure reads the uncommitted list", () => { expect(endFailure(new ApiError(409, { error: "x", code: "uncommitted", files: ["?? a"] }))).toEqual({ uncommitted: ["?? a"] }); });
```
- [ ] **Step 2: Run** `bun test dashboard/src/newSession.test.ts dashboard/src/inboxView.test.ts dashboard/src/sessionsView.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.**
  - `NewSession.tsx`: a "Where" toggle (VPS | Mac) under the composer, next to the runtime toggle. With Mac selected, the chat runtime is disabled ("Mac sessions run in tmux") and the agent select shows only `MAC_AGENTS`.
  - The repo picker gets three sources: a "New local project…" button (name prompt → `api.macCreateProject` → selects it), the "On this Mac" list (`api.macProjects()`; listener errors are shown inline with their text), and the existing devbox tree.
  - Start goes through `api.openSession(macStartBody(...))` with the usual progress polling (`/api/open-progress`).
  - `Sessions.tsx`: on a 409 `uncommitted`, show the files and an "End anyway" action → `api.end(id, undefined, true)`.
  - Also show `hostTag` in the session row.
  - Then `bun run --cwd dashboard typecheck`.
- [ ] **Step 4: Run** the same command, then `bun run ci`. Expected: PASS.
- [ ] **Step 5: Commit**
```
git add dashboard/src/api.ts dashboard/src/newSession.ts dashboard/src/pages/NewSession.tsx dashboard/src/inboxView.ts dashboard/src/pages/Sessions.tsx dashboard/src/sessionsView.ts dashboard/src/newSession.test.ts dashboard/src/inboxView.test.ts dashboard/src/sessionsView.test.ts
git -c user.name="LNRT" -c user.email="misalenert@gmail.com" commit -m "feat(dashboard): start sessions on the Mac from three sources; Mac tag and forced end"
```

### Task 15: Apple apps — models, Mac tag, forced end

**Files:**
- Modify: `ios/DevboxApp/Api/Models.swift` (`InboxItem` L1400: `host: SessionHost?`, `hostOffline: Bool?`; `SessionLive`: same plus `local_path`; new tolerant `enum SessionHost: String, Decodable { case vps, mac, unknown }`; `MacProject`, `MacProjectsList`), `ios/DevboxApp/Stores/InboxStore.swift` (`metaTail` L167), `ios/DevboxApp/Stores/SessionActions.swift` (`end(_:soloAction:force:)`, `macProjects()`, `createMacProject(name:)`, `openMacSession(...)`), `ios/DevboxApp/Screens/SessionDetailView.swift` (L344: forced-end confirmation on `serverCode == "uncommitted"`)
- Test: `ios/DevboxMacTests/MacSessionHostTests.swift` (new; the DevboxMac scheme compiles the DevboxApp sources, so shared logic is tested here)

**Interfaces:**
- Consumes: payloads from Tasks 1, 9, 11.
- Produces:
```swift
enum SessionHost: String, Decodable { case vps, mac, unknown }  // tolerant(decoder, unknown: .unknown)
extension InboxView { static func hostTag(_ i: InboxItem) -> [String] }  // ["Mac"] | ["Mac offline"] | []
struct MacProject: Decodable, Equatable, Identifiable { let name: String; let path: String; let origin: String?; var id: String { path } }
struct MacProjectsList: Decodable, Equatable { let roots: [String]; let projects: [MacProject]; let skipped: [Skipped] }
extension SessionActions {
  func end(_ id: String, soloAction: SoloAction? = nil, force: Bool = false) async throws
  func macProjects() async throws -> MacProjectsList
  func createMacProject(name: String) async throws -> MacProject
  func openMacSession(source: MacSource, agent: AgentName, requestId: String?, timeout: TimeInterval?) async throws -> OpenResult
}
enum MacSource: Equatable { case devbox(folder: String, project: String, repo: String, cloneUrl: String?); case local(path: String) }
```

- [ ] **Step 1: Write failing tests** (`MacSessionHostTests.swift`)
```swift
func testMetaTailTagsMacFirst() {
    let mac = InboxItem.fixture(runtime: .tmux, host: .mac, hostOffline: false)
    XCTAssertEqual(InboxView.metaTail(mac, showAgent: false), ["Mac", "tmux"])
    XCTAssertEqual(InboxView.metaTail(InboxItem.fixture(runtime: .tmux, host: .mac, hostOffline: true), showAgent: false), ["Mac offline", "tmux"])
    XCTAssertEqual(InboxView.metaTail(InboxItem.fixture(runtime: .tmux, host: .vps, hostOffline: nil), showAgent: false), ["tmux"])
}
func testOlderDevdWithoutHostDecodes() throws { /* JSON without host → host nil, metaTail ["tmux"] */ }
func testUnknownHostIsTolerated() throws { /* "host":"moon" → .unknown, no tag */ }
func testMacStartBodyEncodesLocalSource() throws {
    // SessionActions.MacOpenBody(source: .local(path: "/Users/o/My-Repositories/notes"), agent: .codex) encodes
    // {"host":"mac","localPath":"/Users/o/My-Repositories/notes","agent":"codex","runtime":"tmux","fresh":true}
}
func testEndBodyCarriesForceOnlyWhenSet() throws { /* EndBody(soloAction: nil, force: true) → {"force":true}; default → {} */ }
```
- [ ] **Step 2: Run on builder:** `cd ios && xcodegen generate && xcodebuild -project DevboxApp.xcodeproj -scheme DevboxMac -destination 'platform=macOS' CODE_SIGNING_ALLOWED=NO test -only-testing:DevboxMacTests/MacSessionHostTests`. Expected: FAIL (does not compile).
- [ ] **Step 3: Implement.** `metaTail` becomes `hostTag(i) + (showAgent ? […] : []) + (i.runtime == .tmux ? ["tmux"] : [])`; the Mac sidebar (`MacWindow.swift` L888) and the iPhone inbox (`InboxScreen.swift` L522) pick it up unchanged. `SessionDetailView` End: catch `DevdHTTPError` with `serverCode == "uncommitted"`, then show an alert listing `serverDetail` with "End anyway" → `actions.end(id, force: true)`.
- [ ] **Step 4: Run on builder:** the full command without `-only-testing`. Expected: PASS. Also build the iOS app on the builder: `xcodebuild -project DevboxApp.xcodeproj -scheme DevboxApp -destination 'generic/platform=iOS Simulator' CODE_SIGNING_ALLOWED=NO build`. Expected: BUILD SUCCEEDED.
- [ ] **Step 5: Commit**
```
git add ios/DevboxApp/Api/Models.swift ios/DevboxApp/Stores/InboxStore.swift ios/DevboxApp/Stores/SessionActions.swift ios/DevboxApp/Screens/SessionDetailView.swift ios/DevboxMacTests/MacSessionHostTests.swift
git -c user.name="LNRT" -c user.email="misalenert@gmail.com" commit -m "feat(apple): Mac tag on Mac sessions and a confirmed forced end"
```

### Task 16: Apple apps — New Session "Where: VPS / Mac" with three sources; end-to-end check

**Files:**
- Modify: `ios/DevboxApp/Stores/NewSessionLogic.swift` (`macAgents`, `macChoices`), `ios/DevboxApp/Screens/NewSessionSheet.swift` (Where picker, source section, local list, new-project field), `ios/DevboxMac/MacNewSession.swift` (`Page` gains `.host` first and `.source` for Mac; `Picks.host`, `Picks.macSource`; `choices` for the new pages; `Request` gains `host`/`localPath`; `create` routes to `openMacSession`)
- Test: `ios/DevboxMacTests/MacNewSessionTests.swift`

**Interfaces:**
- Consumes: `SessionActions.macProjects/createMacProject/openMacSession`, `MacSource` (Task 15).
- Produces:
```swift
extension NewSessionLogic {
  static let macAgents: [AgentName] = [.claude, .codex]
  static func macChoices(_ list: MacProjectsList) -> [(value: String, title: String, detail: String)] // detail "<path> · no remote" when origin nil
}
// MacNewSession
enum Page: Int, Comparable { case host, source, folder, project, repo, agent }
struct Picks { var host: SessionHost = .vps; var macSource: MacSource? … }
static func request(_ p: Picks, tree: [TreeProject]) -> Request?  // Request.host, Request.localPath
```

- [ ] **Step 1: Write failing tests**
```swift
func testMacFlowStartsWithWhereAndOffersThreeSources() {
    var p = MacNewSession.Picks()
    XCTAssertEqual(p.page, .host)
    p.pick("mac", tree: tree, mac: list)
    XCTAssertEqual(p.page, .source)
    let titles = MacNewSession.choices(p, tree: tree, sessions: [SessionLive](), mac: list).map(\.title)
    XCTAssertEqual(titles, ["New local project…", "male-ja", "notes", "devbox projects…"])
}
func testLocalPickGoesToAgentWithOnlyClaudeAndCodex() { /* pick "/r/notes" → page .agent; agent choices ["Claude Code","Codex"] */ }
func testDevboxPickOnMacWalksFolderProjectRepoThenAgent() { /* pick "devbox" → .folder … request(host: .mac, folder…, cloneUrl) */ }
func testVpsFlowIsUnchangedAfterWhere() { /* pick "vps" → .folder; request.host == .vps; create calls openSession, never openMacSession */ }
func testMacRequestCarriesLocalPath() {
    XCTAssertEqual(MacNewSession.request(macLocalPicks, tree: tree), .init(folder: "mac", project: "mac", repo: "notes", cloneUrl: nil, agent: .codex, host: .mac, localPath: "/r/notes"))
}
```
- [ ] **Step 2: Run on builder:** `cd ios && xcodegen generate && xcodebuild -project DevboxApp.xcodeproj -scheme DevboxMac -destination 'platform=macOS' CODE_SIGNING_ALLOWED=NO test -only-testing:DevboxMacTests/MacNewSessionTests`. Expected: FAIL.
- [ ] **Step 3: Implement.**
  - The Mac sheet's first page is "Where".
  - On Mac, the source page lists: "New local project…" (an inline name field → `createMacProject` → continues to the agent page), the local projects, and "devbox projects…" (continues to the existing folder/project/repo pages).
  - Listener errors (offline, not configured) are shown with the existing `problem(_:retry:)` view.
  - The iPhone sheet gets the same three sources as `Form` sections. The progress UI is unchanged: steps are `clone`/`worktree`/`container`.
- [ ] **Step 4: Run on builder:** the full `test` command and the iOS `build` command from Task 15. Expected: PASS / BUILD SUCCEEDED.
- [ ] **Step 5: End-to-end check** (manual, on the owner's Mac, with devd deployed and the listener reinstalled via `bun listener/install.ts` plus the printed `launchctl` lines):
  1. Start a Codex session on a local project from the iPhone.
  2. Start a Claude session on a devbox project missing on the Mac from the Mac app; it should clone and show progress.
  3. Both show "Mac" in the sidebar, the iPhone and the dashboard.
  4. Send a prompt in the Terminal tab and confirm Inbox working → done plus a notification; clicking the notification opens the thread in the Mac app.
  5. Confirm `jq .enabledPlugins ~/.devbox/sessions/<id>/settings.json` shows `lnrt-mcp@lnrt-marketplace: false`.
  6. Make a file in the worktree: End is refused with the file and End anyway works; the branch is still in the repo.
  7. Stop the listener (`launchctl unload …`): "Mac offline" appears within 15 s, and Terminal and End refuse with the reason. Reload it: re-adopted.
  8. `systemctl restart devd`: the session is still running.
- [ ] **Step 6: Commit**
```
git add ios/DevboxApp/Stores/NewSessionLogic.swift ios/DevboxApp/Screens/NewSessionSheet.swift ios/DevboxMac/MacNewSession.swift ios/DevboxMacTests/MacNewSessionTests.swift
git -c user.name="LNRT" -c user.email="misalenert@gmail.com" commit -m "feat(apple): New Session can start on the Mac from a new, local or devbox project"
```

---

## Self-review

**Spec coverage (Plan-1 requirement → task)**
- `host='mac'`, container-less row, local path column, `host` in live/inbox payloads → 1 (live payload `ports`/`workspace`/`hostOffline` → 3, 12)
- Listener: list local repos, create a local project, clone on first use → 4; devd proxies → 9
- Where: VPS/Mac with three sources: dashboard → 14; iPhone and Mac app → 16
- devd create path (agent check, tmux forced, listener reachable, vault unlocked, Claude lease with client=mac + session, Codex select, secret, MCP from the vault) → 8, 9
- Listener `POST /sessions` (worktree, branch base, profile check, per-session settings, tmux `<id>` (the session id, e.g. `dev-mac-notes`), devbox flags, rollback) → 5
- Hooks carry the secret, devd enforces it for Mac only → 10; notification click opens the Mac app thread → 6 (listener), 10 (host in NotifySession)
- "Mac" tag → 14 (dashboard), 15 (sidebar second line, iPhone row)
- Terminal: listener WS PTY → 7; devd proxy → 13
- End (refuse uncommitted / force, kill tmux, remove worktree, keep branch, remove session dir, release leases, keep transcript) → 6, 11
- Offline state, refusals, re-adoption after a devd restart → 12 (startup-recovery exclusion → 3)
- Gating helper plus every listed route and loop, Plan 2–4 routes refused → 2, 3
- `listener/install.ts`, `docs/mac.md` runbook, `docs/configuration.md` → 5, 9

**Spec gaps or wrong assumptions found in the code**
- `GET /api/accounts/lease` ignores `session` for `client=mac` (`api.ts`, `sessionId = client === "devbox" ? … : null`), so "lease with client=mac and the session id" does not work through the route. The plan extracts `leaseAccount` and calls it in-process with the session id. The route stays the same for the hand-run Mac shim.
- `sessions.port_base` is `NOT NULL UNIQUE` and `container` is `NOT NULL`, so "not allocated" and "null" cannot be stored as written. The plan uses a negative unique sentinel (`macPortBase`) and `''`.
- Session ids already start with `dev-` (`nextSessionId`), so the spec's `dev-<id>` is read as "the session id": tmux session `dev-mac-notes`, not `dev-dev-mac-notes` (owner-facing call, made by the coordinator).
- The owner's `~/.claude/settings.json` enables `warp@claude-code-warp`, a plugin that brings Warp hooks back even with the `hooks` key removed. The spec names only `lnrt-mcp`. The plan disables both through a listener config list.
- Settings passed with `--settings` put their `env` into the agent's environment. The owner's base `env` carries a global `OTEL_RESOURCE_ATTRIBUTES`, so the per-session value must override it there and not only in the tmux env (pinned in Task 5).
- One Codex profile home is shared by every session on that account, so a per-session `config.toml` cannot live there. The plan passes MCP servers as `-c` inline-table overrides (verified first in Task 5) and installs hooks in the account home's `hooks.json`, which the spec allows ("its hooks config in the account home").
- The mirror is Plan 2, so ended Mac sessions are listed with `transcript: "missing"` in Plan 1.
- `endSessionKeepingWork` and the settle confirmation read `s.worktree`, which is NULL for Mac rows. Task 11 routes both to the listener's changes. A settle-end keeps a dirty Mac worktree, which is the VPS rule; only an explicit End refuses or forces.
- Not covered by the spec or this plan: `dev attach` in the CLI on a Mac session fails on the empty container. docs/mac.md points to the Mac app and `tmux -L devbox attach`. Codex usage from Mac sessions is also not collected, because the harvesters read only VPS volumes.
- Plan 3 owns `SSH_AUTH_SOCK`. Until then, tmux on the `devbox` socket inherits the listener's launchd ssh-agent, which owner-credential git on the Mac needs anyway.

**Open choices made**
- tmux on its own socket `-L devbox`: re-adoption lists only devd's sessions, and the owner's own tmux server and its environment are never touched.
- MCP secrets go in argv (`--mcp-config` JSON string, Codex `-c`) rather than in a file: no disk copy (also nothing for Time Machine). On a single-user, trusted Mac the `ps` visibility gives away nothing new.
- Claude settings go in a 0600 file under `~/.devbox/sessions/<id>/`: they hold no secrets, and a file is easier to inspect when something is wrong.
- The PTY reuses `image/devbox-pty` via `/usr/bin/python3`: it is already proven, it is POSIX, and it needs no native PTY in Bun.
- The worktree name `<repo>-<n>` falls back to `<repo>-<project>-<n>` when another Mac row holds the plain name. Two repos with the same name in different projects would otherwise get the same folder.
- `git worktree add --no-track`: a branch cut from `origin/main` must not have `origin/main` as its upstream.
- A leftover local branch with the same name (session ids are reused) is renamed to `ended/<branch>-<stamp>`, as the VPS `archiveBranch` does. This loses nothing and keeps reused ids startable.
- Both the Mac start and `POST /api/mac/projects` require a trusted device address. Otherwise a container agent could run skip-permissions agents on the owner's Mac.
- The first prompt is supported for Mac sessions (multi-word, after `--`, as `agent-launch.sh` does), because the dashboard composer already sends one.
- Mac rows whose tmux is gone become `stopped` (End is the only action left), and come back to `running` if the tmux reappears. That is the spec's "re-adopt" taken in both directions.

### Critical Files for Implementation
- /Users/michallenert/My-Repositories/devbox-wt-local-mac/devd/src/sessions.ts
- /Users/michallenert/My-Repositories/devbox-wt-local-mac/devd/src/api.ts
- /Users/michallenert/My-Repositories/devbox-wt-local-mac/listener/src/server.ts
- /Users/michallenert/My-Repositories/devbox-wt-local-mac/devd/src/db.ts
- /Users/michallenert/My-Repositories/devbox-wt-local-mac/devd/src/listener.ts
