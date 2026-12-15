# Local Mac Sessions — Plan 4 (Claude account switch, continue an ended Mac session) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** "Switch account" works for a running Claude session on the Mac as it does for a devbox tmux session (the same conversation resumes on the new pool account, or the switch fails loudly), and an ended Mac session can be continued on the Mac: on its kept branch, with `--resume` of its conversation when the Mac still has it, else with the usual handoff.

**Architecture:** devd keeps the policy, the lease and the routes; the listener does everything on the Mac. A switch is one listener call (`POST /sessions/:id/switch-account`) that checks the target profile, reads the pane through Plan 2's macOS probe, types `/exit`, confirms from Claude's exit banner which conversation exited, and relaunches the pane with `tmux respawn-pane` on the new `CLAUDE_CONFIG_DIR` with `--resume <id>`; devd moves the `client='mac'` lease only after the listener confirms. Continue is a Mac start with a `continue` block: the listener takes over the kept worktree, or checks the ended branch out again at the commit the session ended on (recorded at end), or, when a later session reused the branch name, continues on the new session's branch cut from the set-aside copy at that commit. The Claude transcript never moves: every pool profile links the one shared projects dir (Plan 2 Task 1), and Claude Code ≥ 2.1.223 finds a conversation id in any project folder.

**Tech Stack:** Bun 1.4 + TypeScript (devd, listener, shared, dashboard), Hono routes in devd, `Bun.serve` in the listener, bun:sqlite, tmux 3.7 on socket `-L devbox` (`respawn-pane`, `set-environment`, `capture-pane`), git, SwiftUI (Mac app and iPhone, xcodegen).

**Spec:** docs/superpowers/specs/2026-12-14-local-mac-sessions-design.md — sections "Account switch (Claude)", "Mirror (Chat tab)" (the transcript-continuity paragraph), "Calls made by Claude" ("Agent config on the Mac", "Lifecycle in v1": continue an ended Mac session on the Mac), and the non-goal on Codex switching. Plan 1: docs/superpowers/plans/2026-12-14-local-mac-sessions-plan-1-foundation.md (merged). Plan 2: docs/superpowers/plans/2026-12-14-local-mac-sessions-plan-2-chat-images.md (must be merged before this plan starts; its interfaces are named here as that plan defines them).

## Global Constraints

- Host value `'mac'`. Refusal text: `<What> is not available for Mac sessions` (HTTP 409, `code: "mac-session"`). Mac offline: HTTP 503, `code: "mac-offline"`, `error: "the Mac is offline: <reason>"`. Not configured / vault locked: HTTP 503, `code: "mac-unavailable"`.
- No silent fallbacks anywhere: no `?? default` for a missing required value, no catch-and-return-default. Every unavailable dependency refuses with its reason. Where continue resumes or hands off, or continues on another branch, the result and the event log say which and why.
- VPS session behaviour does not change. Every gate change has a test showing a VPS row still passes, and `devd/test/accountSwitch.test.ts`, `devd/test/switchAccountApi.test.ts`, `devd/test/ccUpkeep*.test.ts`, `devd/test/endedApi.test.ts` and `devd/test/codexContinue.test.ts` stay green without edits.
- Every devd route that reaches the owner's Mac requires a trusted device where a client can trigger it (Plan 1 helper `macTrusted(c)` in `devd/src/api.ts`). A WebSocket route must evaluate it in the upgrade callback, not in `onOpen`: `getConnInfo` is undefined after the upgrade.
- Listener: tmux `-L devbox`, session name = session id; per-session dir `~/.devbox/sessions/<id>/` mode 0700, files 0600, removed on end; auth `Authorization: Bearer <listenerToken>`; devd calls through `call<T>()` in `devd/src/listener.ts`, which throws `ListenerError`; wire types live in `shared/macHost.ts`.
- devd never names a path on the Mac. It sends ids (session, account, conversation), branch names and commits; the listener resolves them inside its configured directories. The handoff prompt names its transcript through `HANDOFF_PATH_TOKEN`, which the listener replaces.
- Claude transcripts on the Mac: `<claudeProjectsDir>/<Claude's folder for the worktree>/<conversation id>.jsonl`; every Claude pool profile's `projects` is a symlink to `claudeProjectsDir` (Plan 2 Task 1). Nothing in this plan copies or moves a transcript.
- Codex account switching on the Mac stays refused (spec non-goal): `Codex account switching is not available for Mac sessions`.
- Lease client for Mac sessions: `'mac'` with the session id (`leaseHistory(db, "mac", id)`, `insertLease({ client: "mac", … })`).
- TS tests: `bun run ci` at the repo root (one known local failure: `devd/src/api.test.ts` "health and empty sessions"). Swift tests ONLY on the build MacBook: `cd ios && xcodegen generate && xcodebuild -project DevboxApp.xcodeproj -scheme DevboxMac -destination 'platform=macOS' CODE_SIGNING_ALLOWED=NO test`, and the iOS build `xcodebuild -project DevboxApp.xcodeproj -scheme DevboxApp -destination 'generic/platform=iOS Simulator' CODE_SIGNING_ALLOWED=NO build`. Never run xcodebuild locally.
- Commits: `git commit -m "<msg>"`. Commit identity is set by the executor (not stated here). No attribution lines.
- Privacy (the repo is public): no personal names, emails, IPs, hostnames or absolute home paths in code, comments, docs or test values. Use tmp-dir joins and ids like `dev-mac-notes`, `acc1`, `acc2`.
- Code, comments and docs in English; comments explain why.

## Review Focus

1. **The switch relaunches a conversation nobody confirmed.** `/clear` just before the switch, a stale `sessions/<pid>.json`, or an exit banner of an earlier run in the scrollback would resume the wrong conversation on the new account. Pin: Task 2 test `an exit banner that names another conversation leaves the pane at the shell and relaunches nothing`.
2. **`/exit` typed into a working or asking agent.** A turn in progress queues `/exit` behind it; a question or a background-task dialog takes the keystrokes. Pin: Task 2 tests `a busy or waiting agent refuses the switch before anything is typed` and `Claude that does not exit in time is left running; a background-work dialog is cancelled with Escape`.
3. **Continue takes another session's branch.** Session numbers are reused, so a later Mac session of the same repo gets the same worktree and branch name and sets the ended branch aside as `ended/<branch>-<stamp>`. A continue by name alone would resume the conversation on the later session's work. Pin: Task 4 test `a branch name a later session reused is not taken: the set-aside copy at the recorded commit is continued on the new session's branch`.
4. **A failed continue destroys what it continued.** The Plan 1 rollback deletes the branch it created and removes the worktree; on a continue the branch and a kept worktree are the ended session's work. Pin: Task 4 test `a continue whose tmux start fails leaves the ended branch and an adopted worktree with its files in place`.
5. **A container switches or continues a Mac session.** Both relaunch a skip-permissions agent on the owner's Mac with the vault's MCP servers. Pin: Task 3 test `a Mac switch from a container address is refused 403 and the listener is never asked`; Task 5 test `continuing an ended Mac session from a container address is refused 403 and the Mac is never asked`.

---

### Task 1: The end of a Mac session records the commit its branch ended on

**Files:**
- Modify: `shared/macHost.ts` (`MacEndResult`), `listener/src/macSessions.ts` (`MacSessionInfo`, `readSession`, `end`), `devd/src/db.ts` (`ended_sessions.branch_head` migration), `devd/src/endedSessions.ts` (`EndedRow`, `recordEnded`), `devd/src/sessions.ts` (`keepTranscript`, `endMacLocked`), `devd/test/helpers/apiHarness.ts` (`macListenerStub.macEnd`)
- Test: `listener/test/macSessions.test.ts`, `devd/test/macEnd.test.ts`, `devd/test/endedSessions.test.ts`

**Interfaces:**
- Consumes: Plan 2 `MacSessionInfo`, `MacSessionHost.session`, Plan 2 Task 9 `endMacLocked` order.
- Produces:
```ts
// shared/macHost.ts
export interface MacEndResult { keptWorktree: string | null; head: string | null } // head: the branch's commit before the end; null when the branch is gone or no session was recorded
// listener/src/macSessions.ts
export interface MacSessionInfo { repoPath: string; worktree: string; branch: string; agent: MacAgent; accountId: string }
// devd/src/endedSessions.ts
EndedRow.branch_head: string | null;
recordEnded(db, s, archiveDir, endedAt, o: { id?; truncated?; keptWorktree?; threadNote?; branchHead?: string | null }): EndedSession | null;
// devd/src/sessions.ts (private)
keepTranscript(s, dest, truncated, keptWorktree, threadNote?, branchHead?: string | null): void;
```

- [ ] **Step 1: Write failing tests**
```ts
// listener/test/macSessions.test.ts (existing fixture)
test("end reports the commit the session's branch ended on", async () => {
  await host.start(req());
  git(join(wtRoot, "web-2"), "commit", "-q", "--allow-empty", "-m", "work");
  const head = git(repo, "rev-parse", "refs/heads/session/web-2").trim();
  expect(await host.end(req().id, { force: false, keepWorktree: false })).toEqual({ keptWorktree: null, head });
});
test("end of a session whose branch is gone reports head null; no session.json reports head null", async () => { /* branch -D after a forced worktree remove → head null; end("dev-none") → { keptWorktree: null, head: null } */ });
test("session() returns the recorded branch", async () => { expect(host.session(id)).toMatchObject({ branch: "session/web-2" }); });
// devd/test/macEnd.test.ts
test("the ended Mac row records the commit its branch ended on", async () => {
  ops.endResult = { keptWorktree: null, head: "a".repeat(40) };
  await mgr.end(MAC_ROW.id);
  expect(getEnded(db, listEnded(db)[0]!.id)!.branch_head).toBe("a".repeat(40));
});
// devd/test/endedSessions.test.ts
test("a VPS ended row has branch_head null; an older db gains the column", () => { /* recordEnded of a VPS row → branch_head null; openDb on a db without the column adds it */ });
```
- [ ] **Step 2: Run** `bun test listener/test/macSessions.test.ts devd/test/macEnd.test.ts devd/test/endedSessions.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.**
  - `readSession` reads `branch` from `session.json` (Plan 1 writes it) and refuses a file without it (`session-unreadable`).
  - `end`: right after `readSession`, before the uncommitted check, `git -C <repoPath> rev-parse --verify --quiet refs/heads/<branch>^{commit}`; exit 1 → `null`; any other failure → 500 `git-failed` (nothing was touched yet). The no-`session.json` path answers `head: null`.
  - `db.ts`: `ALTER TABLE ended_sessions ADD COLUMN branch_head TEXT` with the same `PRAGMA table_info` guard as `native_account`; comment: what continue checks the branch against (Task 5).
  - `endMacLocked` passes `r.head` to `keepTranscript`; the VPS `endLocked` call is unchanged.
- [ ] **Step 4: Run** the same command, then `bun run ci`. Expected: PASS.
- [ ] **Step 5: Commit**
```
git add shared/macHost.ts listener/src/macSessions.ts devd/src/db.ts devd/src/endedSessions.ts devd/src/sessions.ts devd/test/helpers/apiHarness.ts listener/test/macSessions.test.ts devd/test/macEnd.test.ts devd/test/endedSessions.test.ts
git commit -m "feat(mac): an ended Mac session records the commit its branch ended on"
```

### Task 2: Listener — Claude account switch in the session's pane

**Files:**
- Create: `shared/claudePane.ts`, `listener/src/macSwitch.ts`
- Modify: `devd/src/ccUpkeep.ts` (L318–383 and L444–447, L669–686: the pure pane-text readers move out, re-exported unchanged), `shared/macHost.ts`, `listener/src/macSessions.ts` (public `claudeProfile`, `writeClaudeSettings`, `relaunchClaude`, `recordAccount`; `doStart` uses `writeClaudeSettings`), `listener/src/server.ts` (`SESSION_ACTION` gains `switch-account`; `MacOps.switcher?`), `listener/src/main.ts`, `listener/README.md` (route list)
- Test: `listener/test/macSwitch.test.ts` (new), `listener/test/server.test.ts`, `devd/test/ccUpkeep*.test.ts` (unchanged, must stay green)

**Interfaces:**
- Consumes: Plan 2 `MacMirror.pane(id)` (MAC_MIRROR_LOCATE's parsed output: `{ pane: { pid, inMode, title } | null, procs: [pid, ppid, comm, start][], claude: Record<pid, { sid, status }>, codex }`), Plan 2 `findClaudeTranscript` (see Step 3), `MacSessionHost.session`, Plan 2 `checkProfile` link check (`profile-projects`), `buildClaudeSettings`.
- Produces:
```ts
// shared/claudePane.ts — moved from devd/src/ccUpkeep.ts without behaviour change
export const RESUME_DIALOG_MARK, RESUME_CONFIRM_MARK, RESUME_FULL_LABEL, EXIT_DIALOG_CONFIRM_MARK: string;
export const CLAUDE_RESUME_COMMAND: string;
export type ResumeDialogState; export function resumeDialogState(paneText: string): ResumeDialogState;
export function exitDialogShown(paneText: string): boolean;
export function exactExitBannerId(before: string, after: string): string | null;
// shared/macHost.ts
export interface MacSwitchRequest { accountId: string; env: Record<string, string>; claude: { mcpConfig: string; denyTools: string[] } }
export interface MacSwitchResult { outcome: "restarted" | "already-on-account"; conversationId: string }
// listener/src/macSessions.ts — MacSessionHost gains
claudeProfile(accountId: string): string;                                   // checkProfile("claude", …) incl. the projects link check
writeClaudeSettings(id: string, env: Record<string, string>, denyTools: string[]): string; // atomic (write .next, rename), 0600; returns the path
relaunchClaude(id: string, x: { profile: string; env: Record<string, string>; mcpConfig: string; resume: string }): Promise<void>;
recordAccount(id: string, accountId: string): void;                         // session.json accountId, atomic
// listener/src/macSwitch.ts
export const SWITCH_WAIT = { exitMs: 30_000, returnMs: 60_000, dialogGoneMs: 15_000, stepMs: 1_000 };
export class MacAccountSwitch {
  constructor(d: { cfg: MacConfig; run: Runner; sessions: MacSessionHost; mirror: Pick<MacMirror, "pane">; sleep: (ms: number) => Promise<void> });
  switchAccount(id: string, req: MacSwitchRequest): Promise<MacSwitchResult>;
}
```
Route (Bearer): `POST /sessions/:id/switch-account` (body `MacSwitchRequest`) → 200 `MacSwitchResult`; errors `{error, code}` as listed in Step 3.

- [ ] **Step 1: Verification on the Mac (record the results in the task report; stop and report if one fails)**
  - `claude --version` is at least 2.1.223 (cross-project `--resume` lookup, per the Claude Code docs).
  - In a Mac session started by the listener: `/exit` prints `Resume this session with:` followed by `claude --resume <id>` in the scrollback, where `<id>` equals `sessionId` in `<profile>/sessions/<pid>.json` read before the exit.
  - `tmux -L devbox respawn-pane -k -t =<id>: -c <worktree> -e CLAUDE_CONFIG_DIR=<other profile> /bin/sh <launcher> <claude> … --resume <id>`: the new process sees `DEVD_SESSION_ID` and `DEVBOX_SESSION_SECRET` from the session environment (`ps eww <pid>`), `CLAUDE_CONFIG_DIR` is the other profile, `<other profile>/sessions/<new pid>.json` names the same `<id>`, and `ls <claudeProjectsDir>/*/<id>.jsonl` still shows exactly one file after one more turn.
- [ ] **Step 2: Write failing tests.** Fixture: the `macSessions.test.ts` repo setup with a started Claude session `dev-mac-notes` on `acc1`, profiles `acc1` and `acc2` whose `projects` link the tmp `claudeProjectsDir`, a transcript `<claudeProjectsDir>/-wt/<SID>.jsonl`; a fake `run` whose tmux answers `capture-pane` from a scripted list of screens, records `send-keys`/`set-environment`/`respawn-pane`, and whose `ps -o pid= -p <pid>` exits 1 once the scripted exit happened; a fake `mirror.pane` answering scripted locate results; `sleep` resolves at once and counts calls.
```ts
const PANE = (pid: number, status = "idle", sid = SID) => ({ pane: { pid: 10, inMode: false, title: "dev" },
  procs: [[10, 1, "sh", START], [pid, 10, "claude", START]], claude: { [String(pid)]: { sid, status } }, codex: {} });
const BANNER = `Resume this session with:\nclaude --resume ${SID}\n`;
test("switch exits Claude, relaunches it on the target profile with --resume of the same conversation and confirms it", async () => {
  mirror.answers = [PANE(20), PANE(30)]; screens.before = "prompt"; screens.after = `prompt\n${BANNER}$ `;
  expect(await sw.switchAccount("dev-mac-notes", REQ_ACC2)).toEqual({ outcome: "restarted", conversationId: SID });
  expect(tmux.sent).toEqual([["-l", "/exit"], ["Enter"]]);
  const respawn = tmux.calls.find((c) => c.includes("respawn-pane"))!;
  expect(respawn).toContain(`CLAUDE_CONFIG_DIR=${join(claudePool, "acc2")}`);
  expect(respawn.slice(-2)).toEqual(["--resume", SID]);
  expect(host.session("dev-mac-notes")!.accountId).toBe("acc2");
  expect(JSON.parse(readFileSync(join(sessionsDir, "dev-mac-notes", "settings.json"), "utf8")).env.OTEL_RESOURCE_ATTRIBUTES).toBe(REQ_ACC2.env.OTEL_RESOURCE_ATTRIBUTES);
  expect(statSync(join(sessionsDir, "dev-mac-notes", "settings.json")).mode & 0o777).toBe(0o600);
});
test("a busy or waiting agent refuses the switch before anything is typed", async () => {
  for (const status of ["busy", "waiting"]) {
    mirror.answers = [PANE(20, status)];
    await expect(sw.switchAccount("dev-mac-notes", REQ_ACC2)).rejects.toMatchObject({ status: 409, code: "agent-busy" });
  }
  expect(tmux.sent).toEqual([]);
});
test("a missing or unlinked target profile, a Codex session, an unknown session or a pane in copy mode refuses before anything is typed", async () => {
  // acc3 missing → 409 profile-missing; acc2 with its own projects dir → 409 profile-projects; codex session → 409 wrong-agent;
  // dev-none → 404 no-session; inMode true → 409 pane-busy; no claude under the pane → 409 no-agent;
  // claude pid without a trusted session file → 409 conversation-unknown; no <SID>.jsonl → 409 nothing-to-resume
  expect(tmux.sent).toEqual([]);
});
test("already on the target account: nothing is typed", async () => {
  mirror.answers = [PANE(20)];
  expect(await sw.switchAccount("dev-mac-notes", REQ_ACC1)).toEqual({ outcome: "already-on-account", conversationId: SID });
  expect(tmux.sent).toEqual([]);
});
test("an exit banner that names another conversation leaves the pane at the shell and relaunches nothing", async () => {
  screens.after = `prompt\nResume this session with:\nclaude --resume ${OTHER}\n$ `;
  await expect(sw.switchAccount("dev-mac-notes", REQ_ACC2)).rejects.toMatchObject({ status: 409, code: "unknown-session",
    message: `Claude exited, but its exit banner did not name conversation ${SID}; nothing was relaunched. Resume it in the Terminal tab.` });
  expect(tmux.calls.some((c) => c.includes("respawn-pane"))).toBe(false);
  expect(host.session("dev-mac-notes")!.accountId).toBe("acc1");
});
test("Claude that does not exit in time is left running; a background-work dialog is cancelled with Escape", async () => {
  // ps keeps answering 0 → after SWITCH_WAIT.exitMs: C-u sent, 409 did-not-exit, no respawn
  // a screen with exitDialogShown → Escape sent, 409 did-not-exit "Claude has background work running; it was left as it was"
});
test("the resume dialog is answered with the full session, read again before Enter", async () => {
  // after respawn the screen shows the dialog with the cursor on "Resume from summary": Down, re-capture shows steps 0, then Enter
  // a dialog that cannot be parsed → 500 stuck-on-dialog
});
test("a relaunch that never reports the conversation is did-not-return; a failed respawn restores session.json and settings.json", async () => {
  // mirror keeps answering no claude for SWITCH_WAIT.returnMs → 500 did-not-return (session.json says acc2: the pane was launched on it)
  // respawn-pane exits 1 → 500 tmux-failed, session.json accountId acc1 and the old settings.json content are back
});
test("a second switch of the same session is refused while one runs", async () => { /* 409 switch-in-progress */ });
// server.test.ts
test("POST /sessions/:id/switch-account needs the token and answers MacHostError as {error, code}", async () => { /* 401 without; 409 agent-busy passes through */ });
```
- [ ] **Step 3: Run** `bun test listener/test/macSwitch.test.ts listener/test/server.test.ts devd/test/ccUpkeep*.test.ts`. Expected: the listener tests FAIL, the devd tests pass.
- [ ] **Step 4: Implement.**
  - `shared/claudePane.ts`: move the listed constants and functions (and `UUID`, `OPTION_LINE`, `EXIT_DIALOG_OPTIONS` they need) verbatim; `ccUpkeep.ts` imports and re-exports them.
  - Plan 2 Task 3's Claude candidate lookup becomes `export function findClaudeTranscript(projectsDir: string, id: string): string | null` in `listener/src/macMirror.ts` (throws 409 `transcript-ambiguous`); `MacMirror.transcript` calls it. The switch uses it for `nothing-to-resume`.
  - `switchAccount` order, each refusal before anything is typed: validate (as the start validates `env`, `accountId`, `claude`) → `inFlight` → `session(id)` (404 `no-session`; agent `codex` → 409 `wrong-agent`) → `claudeProfile(req.accountId)` → `mirror.pane(id)` → nearest `claude` under `pane.pid` by a breadth-first walk of `procs` → its entry in `claude` (absent → `conversation-unknown`; status other than `idle` → `agent-busy`) → `findClaudeTranscript` → same account as `session.json` → `already-on-account`.
  - Exit: capture with `-S -200` (the banner lands in the scrollback), `send-keys -t =<id>: -l /exit`, `send-keys -t =<id>: Enter`; every `SWITCH_WAIT.stepMs` until `exitMs`: `ps -o pid= -p <pid>` (cfg `psBin`) exit 1 = exited; a viewport capture with `exitDialogShown` → `Escape`, wait until it is gone (≤ 5 s), 409 `did-not-exit`; timeout → `C-u`, 409 `did-not-exit`.
  - Confirm: `exactExitBannerId(before, after) === sid`, else 409 `unknown-session` with the text in the test.
  - Relaunch: keep the old `settings.json` text and account; `writeClaudeSettings(id, req.env, req.claude.denyTools)`; `recordAccount(id, req.accountId)`; `relaunchClaude` runs `set-environment -t =<id> <K> <V>` for `CLAUDE_CONFIG_DIR` and every `req.env` key, then `respawn-pane -k -t =<id>: -c <worktree> -e CLAUDE_CONFIG_DIR=<profile> -e <K>=<V>… /bin/sh <launcher> <claudeBin> --dangerously-skip-permissions --settings <settings> --mcp-config <json> --resume <sid>`. A failed tmux call restores both files and answers 500 `tmux-failed`.
  - Return: every step until `returnMs`: a viewport capture in `resumeDialogState` `ready` → arrow keys, capture again, Enter only at `steps === 0`, then wait `dialogGoneMs` (`unparsed`, or still shown → 500 `stuck-on-dialog`); `mirror.pane(id)` with a `claude` pid other than the old one whose entry names `sid` → `restarted`. Timeout → 500 `did-not-return`.
  - Why `respawn-pane` and not typing a command into the pane's shell: the shell is the owner's login zsh, where `claude` may be an alias, and the MCP config would land in its history. Put that in a comment.
  - `doStart` writes its settings through `writeClaudeSettings`; the Claude argv of the start and of `relaunchClaude` come from one helper.
- [ ] **Step 5: Run** the same command, then `bun run ci`. Expected: PASS.
- [ ] **Step 6: Commit**
```
git add shared/claudePane.ts shared/macHost.ts devd/src/ccUpkeep.ts listener/src/macSwitch.ts listener/src/macSessions.ts listener/src/macMirror.ts listener/src/server.ts listener/src/main.ts listener/README.md listener/test/macSwitch.test.ts listener/test/server.test.ts
git commit -m "feat(listener): switch a Mac Claude session to another pool account and resume its conversation"
```

### Task 3: devd — "Switch account" for a Mac Claude session

**Files:**
- Modify: `devd/src/listener.ts` (`ListenerClient.macSwitchAccount`), `devd/src/macHost.ts` (`switchAccount`, the env and Claude config of `startRequest` move into two private helpers), `devd/src/accountSwitch.ts` (`SwitchAccountDeps.mac?`, a Mac branch), `devd/src/index.ts` (`accountSwitchDeps`: `mac: macHost`), `devd/src/api.ts` (`switch-account` L2966: trust and error mapping for Mac rows; `codex-account` L458: Mac refusal), `devd/test/helpers/apiHarness.ts`
- Test: `devd/test/macSwitch.test.ts` (new), `devd/test/listener.test.ts`, `devd/test/macRoutes.test.ts` (`switch-account` leaves the sweep and the labels list; `codex-account` joins both), `devd/test/macMirror.test.ts` (Plan 2 file)

**Interfaces:**
- Consumes: `MacSwitchRequest`, `MacSwitchResult` (Task 2); `MacHost.requireReady`, `macOtelResourceAttributes`, `macClaudeMcpConfig`.
- Produces:
```ts
// devd/src/listener.ts
macSwitchAccount(id: string, req: MacSwitchRequest): Promise<MacSwitchResult>; // POST /sessions/:id/switch-account, timeout 150_000, one attempt
// devd/src/macHost.ts
switchAccount(s: SessionRow, accountId: string, accountLabel: string): Promise<MacSwitchResult>; // requireReady(), switch request, call()
// devd/src/accountSwitch.ts
export interface MacSwitchOps { switchAccount(s: SessionRow, accountId: string, accountLabel: string): Promise<MacSwitchResult> }
SwitchAccountDeps.mac?: MacSwitchOps;
```
`switchAccount(deps, id)` on a Mac row throws `MacOfflineError`, `MacUnavailableError` or `ListenerError` from the Mac (the route answers them with `macFailure`); every other outcome is a `SwitchAccountResult` as today. Success answers `panes: [{ target: <session id>, outcome }]`.

- [ ] **Step 1: Write failing tests**
```ts
// devd/test/macSwitch.test.ts — accountSwitch over an in-memory db with a Mac row (agent claude, runtime tmux, running), accounts acc1/acc2 (label "Second"), a lease { client: "mac", session_id: MAC.id, account_id: "acc1" }, and a FakeMacSwitch recording [s.id, accountId, accountLabel]
test("a Mac Claude session switches through the listener and moves its mac lease to the new account", async () => {
  mac.answer = { outcome: "restarted", conversationId: SID };
  expect(await switchAccount(deps, MAC.id, "acc2")).toMatchObject({ status: "switched", accountId: "acc2", panes: [{ target: MAC.id, outcome: "restarted" }] });
  expect(mac.calls).toEqual([[MAC.id, "acc2", "Second"]]);
  expect(leaseHistory(db, "mac", MAC.id)[0]).toMatchObject({ account_id: "acc2", released_at: null });
  expect(leaseHistory(db, "devbox", MAC.id)).toEqual([]);
});
test("a listener refusal leaves the lease as it was and reaches the caller", async () => {
  mac.error = new ListenerError(409, "Claude is busy; switch when it is idle", "agent-busy");
  await expect(switchAccount(deps, MAC.id, "acc2")).rejects.toMatchObject({ code: "agent-busy" });
  expect(leaseHistory(db, "mac", MAC.id)[0]).toMatchObject({ account_id: "acc1", released_at: null });
});
test("already on the account with the lease agreeing is unchanged; a lease that disagrees is fixed", async () => { /* already-on-account + current acc2 → unchanged, no lease row; current acc1 → switched with outcome already-on-account */ });
test("a Mac Codex session is wrong-agent and a stopped one not-running; the Mac is never asked", async () => { /* mac.calls toEqual([]) */ });
test("the automatic choice reads the mac lease history, not devbox's", async () => { /* chooseAccount sees current acc1 from the mac lease */ });
// devd/test/macHostSwitch (in macSwitch.test.ts)
test("MacHost.switchAccount sends the session's env with the new account label and the vault's MCP config; a locked vault asks nothing", async () => {
  expect(sent[0]).toEqual(["macSwitchAccount", MAC.id, { accountId: "acc2", env: expect.objectContaining({ OTEL_RESOURCE_ATTRIBUTES: macOtelResourceAttributes(MAC.id, "mac", "notes", "Second") }),
    claude: { mcpConfig: macClaudeMcpConfig(SERVERS), denyTools: [] } }]);
  // vaultReady false → MacUnavailableError "the vault is locked: unlock it first", sent toEqual([])
});
// devd/test/macRoutes.test.ts
test("a Mac switch from a container address is refused 403 and the listener is never asked", async () => {
  // remoteAddr = a container address → 403 { error: "a Mac session's account can only be switched from the dashboard or a trusted device" }
});
test("a Mac switch answers the listener's refusal with its status and code, and an offline Mac with 503 mac-offline", async () => { /* … */ });
test("the VPS switch-account route is unchanged and never asks the Mac", async () => { /* VPS row from a container address still reaches accounts.switchAccount */ });
test("Codex account switching is refused for a Mac session and still reaches the service for a VPS one", async () => {
  // GET and POST /api/sessions/:id/codex-account on MAC → 409 { error: "Codex account switching is not available for Mac sessions", code: "mac-session" }
});
// devd/test/listener.test.ts
test("macSwitchAccount posts once with the bearer token; a 409 becomes ListenerError with its code", async () => { /* … */ });
// devd/test/macMirror.test.ts (Plan 2 fixture setupMac / FakeMac)
test("after an account switch the Chat view follows the same conversation from its cursor, without a rewritten notice", async () => {
  // refresh on pid 20 with SID; pane now answers claude pid 30 with SID; append one line; refresh
  // → items grow by exactly that line; no "rewritten" notice; info().conversationId SID
});
```
- [ ] **Step 2: Run** `bun test devd/test/macSwitch.test.ts devd/test/listener.test.ts devd/test/macRoutes.test.ts devd/test/macMirror.test.ts devd/test/accountSwitch.test.ts devd/test/switchAccountApi.test.ts`. Expected: the new tests FAIL, the unchanged files pass.
- [ ] **Step 3: Implement.**
  - `accountSwitch.ts`: `const client = isMacSession(s) ? "mac" : "devbox"` for `leaseHistory` and `insertLease`. After the decision, a Mac row goes to `deps.mac.switchAccount(s, decision.accountId, decision.label!)` instead of `ensureProfile` and `restartPanes` (no `deps.mac` → throw `MacUnavailableError("Mac sessions are not configured: set DEVD_MAC_URL")`). `already-on-account` with `current === decision.accountId` → `unchanged`; otherwise release and insert the lease, then `switched`. The VPS statements stay as they are.
  - `MacHost.switchAccount`: `requireReady()` first (the MCP config comes from the vault), then the request from the same helpers `startRequest` uses, then `call()`.
  - `api.ts` `switch-account`: for a Mac row, `macTrusted(c)` first (text in the test), and the `switchAccount` call in a `try` whose catch answers `macFailure(c, e)` for a Mac row and rethrows otherwise. The `macOnly(…, "Account switching")` line goes. `codex-account`: `macOnly(c, getSession(d.db, id), "Codex account switching")` before the service check.
- [ ] **Step 4: Run** the same command, then `bun run ci`. Expected: PASS.
- [ ] **Step 5: Commit**
```
git add devd/src/listener.ts devd/src/macHost.ts devd/src/accountSwitch.ts devd/src/index.ts devd/src/api.ts devd/test/helpers/apiHarness.ts devd/test/macSwitch.test.ts devd/test/listener.test.ts devd/test/macRoutes.test.ts devd/test/macMirror.test.ts
git commit -m "feat(devd): Switch account works for a Mac Claude session"
```

### Task 4: Listener — a start that continues an ended session; conversation check

**Files:**
- Create: `listener/src/macContinue.ts`
- Modify: `shared/macHost.ts` (`MacStartContinue`, `MacStartRequest.continue?`, `MacStartResult.continued?`, `HANDOFF_PATH_TOKEN`, conversation check types), `listener/src/macSessions.ts` (`validate`, `doStart`: the continue branch, its rollback, the resume argv), `listener/src/server.ts` (`POST /conversations/check`), `listener/README.md`
- Test: `listener/test/macContinue.test.ts` (new), `listener/test/server.test.ts`

**Interfaces:**
- Consumes: `findClaudeTranscript` (Task 2), `CODEX_TITLE` (Plan 2 Task 1), `MacSessionHost` start internals (`checkRepo`, `checkProfile`, `setAsideBranch`, `registered`).
- Produces:
```ts
// shared/macHost.ts
export const HANDOFF_PATH_TOKEN = "{{ended-transcript}}"; // in a handoff prompt; the listener puts the transcript's path there
export interface MacStartContinue {
  branch: string;         // the ended session's branch (session/<name>)
  head: string;           // the 40-hex commit it ended on (MacEndResult.head)
  adoptWorktree: boolean; // the ended session kept its worktree <worktreeRoot>/<name>: take it over in place
  resume?: string;        // conversation id: claude --resume <id> / codex resume <id>
  handoff?: string;       // the ended transcript as Markdown (≤ 16 MiB); written to <sessionDir>/ended-transcript.md
}
MacStartRequest.continue?: MacStartContinue;
MacStartResult.continued?: "kept-worktree" | "branch" | "set-aside-copy";
export type MacConversationCheck = { agent: "claude"; conversationId: string } | { agent: "codex"; accountId: string; conversationId: string };
export type MacConversationFound = { found: true } | { found: false; reason: string };
// listener/src/macContinue.ts
export type ContinueSource =
  | { kind: "kept-worktree"; worktree: string; branch: string }
  | { kind: "branch"; worktree: string; branch: string }
  | { kind: "set-aside-copy"; ref: string };  // worktree and branch are the request's own
export function resolveContinue(d: { cfg: MacConfig; run: Runner }, repo: string, c: MacStartContinue): Promise<ContinueSource>;
export function checkConversation(cfg: MacConfig, req: MacConversationCheck): MacConversationFound;
export function findCodexRollout(home: string, threadId: string): string | null; // <home>/sessions/YYYY/MM/DD/rollout-*-<id>.jsonl, regular files only
```
Route (Bearer): `POST /conversations/check` (body `MacConversationCheck`) → 200 `MacConversationFound`; 400 `bad-request`.

- [ ] **Step 1: Verification on the Mac (record; stop and report if one fails)**
  - `claude --resume <id>` started in another worktree of the same repo than the one the conversation ran in: it resumes, its Bash tool's `pwd` is the new worktree, and after one turn `ls <claudeProjectsDir>/*/<id>.jsonl` shows exactly one file. (If a second file appears, Plan 2's mirror would refuse the conversation as ambiguous: stop.)
  - `codex resume <id> --cd <other worktree> -c check_for_update_on_startup=false -c '<CODEX_TITLE>' --dangerously-bypass-approvals-and-sandbox --dangerously-bypass-hook-trust` in the same `CODEX_HOME` continues the thread without asking which directory to use.
  - A Codex rollout lies at `<CODEX_HOME>/sessions/YYYY/MM/DD/rollout-<stamp>-<thread id>.jsonl`.
- [ ] **Step 2: Write failing tests** (the `macSessions.test.ts` fixture: real git repos in tmp, fake tmux; an ended session is simulated by a start of the default `req()` (worktree `web-2`), a commit, `end`)
```ts
const cont = (o: Partial<MacStartContinue> = {}): MacStartContinue => ({ branch: "session/web-2", head, adoptWorktree: false, resume: SID, ...o });
test("a continue takes the ended branch at its recorded commit into a worktree of its old name and resumes the conversation", async () => {
  const r = await host.start(req({ id: "dev-acme-web-3", worktreeName: "web-3", branch: "session/web-3", continue: cont() }));
  expect(r).toMatchObject({ worktree: join(wtRoot, "web-2"), branch: "session/web-2", base: head, continued: "branch" });
  expect(git(join(wtRoot, "web-2"), "symbolic-ref", "--short", "HEAD").trim()).toBe("session/web-2");
  expect(commandOf(newSession()!).slice(-2)).toEqual(["--resume", SID]);
  expect(calls.some((c) => c.includes("fetch"))).toBe(false); // no network on a continue
});
test("a branch name a later session reused is not taken: the set-aside copy at the recorded commit is continued on the new session's branch", async () => {
  // a later start of the same id set the ended branch aside as ended/session/web-2-<stamp>, committed, ended
  const r = await host.start(req({ id: "dev-acme-web-3", worktreeName: "web-3", branch: "session/web-3", continue: cont() }));
  expect(r).toMatchObject({ worktree: join(wtRoot, "web-3"), branch: "session/web-3", continued: "set-aside-copy" });
  expect(git(repo, "rev-parse", "session/web-3").trim()).toBe(head);
  expect(git(repo, "rev-parse", "session/web-2").trim()).toBe(laterHead); // the later session's branch is untouched
});
test("a branch that moved with no set-aside copy at the commit is refused branch-gone and nothing is created", async () => {
  await expect(host.start(req({ id: "dev-acme-web-3", worktreeName: "web-3", branch: "session/web-3", continue: cont({ head: "f".repeat(40) }) })))
    .rejects.toMatchObject({ status: 409, code: "branch-gone" });
  expect(existsSync(join(wtRoot, "web-3"))).toBe(false);
  expect(existsSync(join(sessionsDir, "dev-acme-web-3"))).toBe(false);
});
test("a kept worktree is taken over in place with its uncommitted files; one no longer on the branch is refused kept-worktree-changed", async () => {
  // ended with keepWorktree and an untracked a.txt → continued "kept-worktree", a.txt still there, no worktree add
  // the kept worktree switched to another branch → 409 kept-worktree-changed
});
test("a continue whose tmux start fails leaves the ended branch and an adopted worktree with its files in place", async () => {
  tmuxFails = true;
  // mode branch: session/web-2 still at head, worktree registration removed, branch not deleted
  // mode kept-worktree: the folder and a.txt remain, still registered
  // mode set-aside-copy: session/web-3 deleted (it was made by this start), the ended/ ref untouched
});
test("a handoff writes the transcript 0600 into the session dir and the prompt names it; a prompt without the token exactly once is 400", async () => {
  const r = await host.start(req({ id: "dev-acme-web-3", prompt: `Read ${HANDOFF_PATH_TOKEN}.`, continue: cont({ resume: undefined, handoff: "# t" }) }));
  const file = join(sessionsDir, "dev-acme-web-3", "ended-transcript.md");
  expect(statSync(file).mode & 0o777).toBe(0o600);
  expect(commandOf(newSession()!).slice(-2)).toEqual(["--", `Read ${file}.`]);
  // both resume and handoff → 400; resume with a prompt → 400; a malformed head or branch → 400
});
test("codex continues with codex resume <id> --cd <worktree> and the start's flags", async () => {
  expect(commandOf(newSession()!).slice(0, 7)).toEqual(["/bin/sh", launcher, codexBin, "resume", TID, "--cd", join(wtRoot, "web-2")]);
});
test("a Claude conversation is found by id under the shared projects dir; a missing or doubled one is found:false with the reason", () => {
  expect(checkConversation(cfg, { agent: "claude", conversationId: SID })).toEqual({ found: true });
  expect(checkConversation(cfg, { agent: "claude", conversationId: SID2 })).toEqual({ found: false, reason: `the Claude conversation ${SID2} is not on the Mac` });
  // SID in two folders → { found: false, reason: `the Claude conversation ${SID} is in two project folders on the Mac` }
});
test("a Codex rollout is found only in the named account's home; a symlinked rollout is not", () => { /* acc1 has it, acc2 not → found:false "… is not in Codex account acc2 on the Mac" */ });
// server.test.ts
test("POST /conversations/check needs the token and refuses a malformed body", async () => { /* 401; 400 bad-request */ });
```
- [ ] **Step 3: Run** `bun test listener/test/macContinue.test.ts listener/test/server.test.ts listener/test/macSessions.test.ts`. Expected: FAIL.
- [ ] **Step 4: Implement.**
  - `validate`: `continue.branch` passes the start's branch rules and starts with `session/`; `head` matches `/^[0-9a-f]{40}$/`; exactly one of `resume` (a UUID) and `handoff` (a string ≤ 16 MiB, else 413 `too-large`); with `handoff` the prompt holds `HANDOFF_PATH_TOKEN` exactly once, with `resume` there is no prompt.
  - `resolveContinue`, first match wins; `<name>` is the branch without `session/`:
    1. `adoptWorktree`: `<worktreeRoot>/<name>` is a real directory, `registered`, and `git -C <it> symbolic-ref --short HEAD` is the branch → `kept-worktree`; else 409 `kept-worktree-changed`.
    2. `refs/heads/<branch>` is at `head`, no worktree has it checked out, and `<worktreeRoot>/<name>` does not exist → `branch`.
    3. `git for-each-ref --format='%(refname) %(objectname)' refs/heads/ended/<branch>-*` entries at `head` → `set-aside-copy` with the first by name (copies at one commit hold the same content).
    4. 409 `branch-gone`: `<branch> is at <short sha or "gone"> and no ended/<branch>-* copy is at <head7>, the commit the session ended on; nothing to continue on`.
  - `doStart` with `continue`: no `base()` and no fetch; `base` in the result is `head`. `kept-worktree` adds no worktree; `branch` runs `worktree add <wt> <branch>`; `set-aside-copy` runs the usual `setAsideBranch(req.branch)` and `worktree add --no-track -b <req.branch> <wt> <ref>`. `session.json` records the worktree and branch actually used.
  - Rollback on a continue never deletes `continue.branch` or an `ended/` ref and never removes an adopted worktree: `branch` removes only its worktree, `set-aside-copy` undoes like a plain start.
  - Resume argv: Claude appends `--resume <id>`; Codex is `<codexBin> resume <id> --cd <wt>` followed by the start's flags (the `--cd` stops Codex from asking which directory to use).
  - Handoff: `ended-transcript.md` is written with the other session files (0600, `wx`), and the prompt's token becomes its path.
- [ ] **Step 5: Run** the same command, then `bun run ci`. Expected: PASS.
- [ ] **Step 6: Commit**
```
git add shared/macHost.ts listener/src/macContinue.ts listener/src/macSessions.ts listener/src/server.ts listener/README.md listener/test/macContinue.test.ts listener/test/server.test.ts
git commit -m "feat(listener): a Mac start can continue an ended session on its branch, resume its conversation or hand it off"
```

### Task 5: devd — continue an ended Mac session on the Mac

**Files:**
- Create: `devd/src/macContinue.ts`
- Modify: `devd/src/endedSessions.ts` (`resumeBlock` exported with a Mac branch; `handoffPrompt(…, transcriptPath = HANDOFF_TRANSCRIPT)`; `clearEndedKeptWorktree`), `devd/src/listener.ts` (`macConversationCheck`), `devd/src/macHost.ts` (`MacOps.conversation`, `startRequest` passes `continue`), `devd/src/sessions.ts` (`MacOpenRequest.source` kind `ended`, `openMac`/`openMacUnlocked` return `continued`), `devd/src/api.ts` (`/api/ended/:id/continue` L1261: a Mac branch in place of `macOnly(…, "Continuing")`), `devd/test/helpers/apiHarness.ts`
- Test: `devd/test/macContinue.test.ts` (new), `devd/test/macRoutes.test.ts` (the test `continuing an ended Mac session is refused…` is replaced), `devd/test/listener.test.ts`, `devd/test/endedSessions.test.ts`

**Interfaces:**
- Consumes: Tasks 1 and 4 wire types; `handoffTranscript`, `TranscriptGone`, `continueMode`, `macFailure`, `MAC_AGENTS` semantics (`claude` | `codex`).
- Produces:
```ts
// devd/src/macContinue.ts
export class ContinueRefused extends Error { readonly status = 409 }
export interface MacContinuePlan { mode: ContinueMode; reason: string | null; start: MacStartContinue; prompt?: string }
export function macContinuePlan(mac: Pick<MacOps, "conversation">, row: EndedRow, agent: MacAgent, accountId: string): Promise<MacContinuePlan>;
// devd/src/macHost.ts — MacOps gains
conversation(req: MacConversationCheck): Promise<MacConversationFound>;
startRequest(x: { …; continue?: MacStartContinue }): MacStartRequest;
// devd/src/listener.ts
macConversationCheck(req: MacConversationCheck): Promise<MacConversationFound>; // POST /conversations/check, timeout 10_000
// devd/src/sessions.ts
MacOpenRequest.source: … | { kind: "ended"; row: EndedRow };
openMac(t): Promise<{ session; pull; created: true; phases?; continued?: { mode: ContinueMode; reason: string | null } }>;
// devd/src/endedSessions.ts
export function resumeBlock(row: EndedRow): { wired: boolean; reason: string } | null;
export function clearEndedKeptWorktree(db: Database, id: string): void;
```
`POST /api/ended/:id/continue` on a Mac row → 201 `ContinueResult` (`runtime: "tmux"`), 409 `ContinueRefused` or an agent other than Claude/Codex, 403 from an untrusted address, 503 `mac-offline` / `mac-unavailable`, a listener refusal with its own status and code.

- [ ] **Step 1: Write failing tests** (`macContinue.test.ts`: a `SessionManager` with the `FakeOps` of `macOpen.test.ts` extended by `conversation()`, and ended rows made with `recordEnded` from a Mac row whose mirror store has the fixture transcript)
```ts
const ENDED = { branch: "session/notes-mac-1", branchHead: "a".repeat(40) };
test("a Claude session ended on the Mac continues on its branch with --resume of its conversation", async () => {
  ops.found = { found: true };
  const r = await mgr.openMac({ source: { kind: "ended", row }, agent: "claude" });
  expect(r.continued).toEqual({ mode: "resume", reason: null });
  expect(ops.started[0]!.continue).toEqual({ branch: ENDED.branch, head: ENDED.branchHead, adoptWorktree: false, resume: SID });
  expect(ops.started[0]!.prompt).toBeUndefined();
  expect(ops.asked).toEqual([{ agent: "claude", conversationId: SID }]);
  expect(getSession(db, r.session.id)!.branch).toBe(ENDED.branch); // the branch the listener used
});
test("a conversation the Mac no longer has hands off with the listener's reason", async () => {
  ops.found = { found: false, reason: `the Claude conversation ${SID} is not on the Mac` };
  const r = await mgr.openMac({ source: { kind: "ended", row }, agent: "claude" });
  expect(r.continued).toEqual({ mode: "handoff", reason: `the Claude conversation ${SID} is not on the Mac` });
  expect(ops.started[0]!.continue!.handoff).toContain("## User");
  expect(ops.started[0]!.prompt).toBe(handoffPrompt(row, `the Claude conversation ${SID} is not on the Mac`, "claude", HANDOFF_PATH_TOKEN));
});
test("another agent hands off without a reason and the Mac is not asked about the conversation", async () => { /* agent codex on a claude row → handoff, reason null, ops.asked [] */ });
test("a Codex conversation in another account than the one leased hands off and names both", async () => {
  // row native_account "acc1", codexSelect → acc2 → reason "the Codex conversation is in account acc1, and this session got acc2"
});
test("an ended row without a recorded commit is refused and nothing is leased or started", async () => {
  await expect(mgr.openMac({ source: { kind: "ended", row: { ...row, branch_head: null } }, agent: "claude" })).rejects.toBeInstanceOf(ContinueRefused);
  expect(ops.started).toEqual([]);
  expect(activeLeases(db, Date.now(), 1e9)).toEqual([]);
});
test("nothing to hand off is refused with the reason it could not resume", async () => { /* transcript missing + found:false → ContinueRefused "there is nothing to hand off: …, and …" */ });
test("a kept worktree is taken over and the ended row stops listing it", async () => {
  // row kept_worktree "<x>/notes-mac-1"; ops answers continued "kept-worktree" → start.continue.adoptWorktree true; getEnded(db, row.id)!.kept_worktree null; onEnded called with keptWorktree null
});
test("a failed continue releases the lease, removes the row and leaves the ended row as it was", async () => { /* ops.startError ListenerError 409 branch-gone */ });
// macRoutes.test.ts (replaces the refusal test)
test("continuing an ended Mac session starts a Mac session and never the VPS", async () => {
  const r = await call("POST", "/api/ended/dev-mac-notes-e1/continue");
  expect([r.status, await r.json()]).toEqual([201, { mode: "resume", sessionId: expect.stringMatching(/^dev-mac-notes/), runtime: "tmux", reason: null, agent: "claude" }]);
});
test("continuing an ended Mac session from a container address is refused 403 and the Mac is never asked", async () => { /* … */ });
test("continuing an ended Mac session in an agent the Mac cannot run is 409; an offline Mac is 503 mac-offline", async () => {
  // { agent: "grok" } → 409 { error: "Mac sessions run Claude or Codex" }
});
test("continuing an ended VPS session never asks the Mac", async () => { /* a VPS ended row goes the existing way; the Mac fake records nothing */ });
// endedSessions.test.ts
test("a Mac Claude row is resumable as far as devd can tell, without an archive jsonl; a Mac Codex row needs its account", () => {
  expect(continueMode({ ...macRow, native_harness: "claude", native_thread: SID, archive_dir: "" })).toBe("resume");
  expect(continueMode({ ...macRow, agent: "codex", native_harness: "codex", native_thread: TID, native_account: null })).toBe("handoff");
});
// listener.test.ts
test("macConversationCheck posts the check and returns the answer as is", async () => { /* … */ });
```
- [ ] **Step 2: Run** `bun test devd/test/macContinue.test.ts devd/test/macRoutes.test.ts devd/test/listener.test.ts devd/test/endedSessions.test.ts devd/test/endedApi.test.ts devd/test/codexContinue.test.ts`. Expected: the new tests FAIL, the unchanged files pass.
- [ ] **Step 3: Implement.**
  - `resumeBlock`, Mac row, after the existing `thread_note` and thread-id lines: Claude harness and agent → `null` (the Mac copy is checked at continue time); Codex harness and agent with a `native_account` matching `/^[A-Za-z0-9][A-Za-z0-9._-]*$/` → `null`, without one → `NO_CODEX_ACCOUNT`; anything else is not wired. VPS rows take the existing lines.
  - `macContinuePlan`: refuse (`ContinueRefused`) without `row.branch` starting `session/`, without `branch_head`, or without `local_path`: `this session ended before devd recorded the commit its branch ended on, so its branch cannot be found safely; start a new session instead` (and a plain text for the missing folder). `adoptWorktree` = `kept_worktree` is set and its basename is the branch without `session/`. Resume only when the agent is the row's, `resumeBlock` is `null`, a Codex row's `native_account` equals `accountId`, and `mac.conversation(…)` answers `found: true`; each other case hands off with its reason (agent change: `null`). The handoff refuses on `TranscriptGone` with the VPS text `there is nothing to hand off: <why>[, and <reason>]`.
  - `openMacUnlocked`, source `ended`: key, repo path and `local` come from the row (`local` = folder and project both `mac`); `ensureRepo` is skipped; the plan runs after the lease (a throw releases the lease); `startRequest` gets `prompt` and `continue`; after the start `setSessionBranch` when the listener's branch differs, `clearEndedKeptWorktree` and `onEnded(toEnded(…))` when it answered `kept-worktree`, and `logEvent(id, "continue", { from: row.id, mode, reason, source: started.continued })`.
  - Route, Mac row: after the existing trust check and body parsing, an agent outside `claude`/`codex` → 409 `Mac sessions run Claude or Codex`; the `continuing` set as for VPS; `d.mgr.openMac({ source: { kind: "ended", row }, agent })` → 201 `{ mode, sessionId, runtime: "tmux", reason, agent }`; `ContinueRefused` → 409, anything else `macFailure(c, e)`.
- [ ] **Step 4: Run** the same command, then `bun run ci`. Expected: PASS.
- [ ] **Step 5: Commit**
```
git add devd/src/macContinue.ts devd/src/endedSessions.ts devd/src/listener.ts devd/src/macHost.ts devd/src/sessions.ts devd/src/api.ts devd/test/helpers/apiHarness.ts devd/test/macContinue.test.ts devd/test/macRoutes.test.ts devd/test/listener.test.ts devd/test/endedSessions.test.ts
git commit -m "feat(devd): an ended Mac session continues on the Mac on its own branch"
```

### Task 6: Dashboard — continue and account switching for Mac sessions

**Files:**
- Modify: `dashboard/src/endedView.ts` (`continueAgentOptions`, `keptWorktreeNote`), `dashboard/src/pages/Sessions.tsx` (L276: `SessionCodexAccount` not shown for a Mac session)
- Test: `dashboard/src/endedView.test.ts`

**Interfaces:**
- Consumes: `EndedSession.host` (Plan 1), `macAgentBlock` (`dashboard/src/newSession.ts`).
- Produces: `continueAgentOptions(e: Pick<EndedSession, "agent" | "runtime" | "transcript" | "host">)`, `keptWorktreeNote(e: Pick<EndedSession, "keptWorktree" | "keptWorktreeRemoved" | "host">)`.

- [ ] **Step 1: Write failing tests**
```ts
test("Continue in… on a Mac transcript offers Codex and disables the agents the Mac cannot run", () => {
  const opts = continueAgentOptions({ agent: "claude", runtime: "tmux", transcript: "complete", host: "mac" });
  expect(opts.find((o) => o.value === "codex")!.disabled).toBeNull();
  expect(opts.filter((o) => o.value !== "codex").every((o) => o.disabled === "Mac sessions run Claude or Codex")).toBe(true);
});
test("a Mac transcript's kept worktree is picked up by continue; the VPS note is unchanged", () => {
  expect(keptWorktreeNote({ keptWorktree: "notes-mac-1", keptWorktreeRemoved: false, host: "mac" }))
    .toBe("Uncommitted work from this session was kept on the Mac at notes-mac-1. Continuing picks it up there.");
  expect(keptWorktreeNote({ keptWorktree: "/w/x", keptWorktreeRemoved: false, host: "vps" }))
    .toBe("Uncommitted work from this session was kept on disk at /w/x. Continuing starts a new worktree without it.");
});
```
- [ ] **Step 2: Run** `bun test dashboard/src/endedView.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.** A Mac option's `disabled` is `macAgentBlock(id) ?? tmuxRuntimeBlock(id)`. `Sessions.tsx` renders `SessionCodexAccount` only when `s.host !== "mac"` (devd refuses it, Task 3); the Claude "Switch account" button stays as it is. Then `bun run --cwd dashboard typecheck`.
- [ ] **Step 4: Run** the same command, then `bun run ci`. Expected: PASS.
- [ ] **Step 5: Commit**
```
git add dashboard/src/endedView.ts dashboard/src/pages/Sessions.tsx dashboard/src/endedView.test.ts
git commit -m "feat(dashboard): continue a Mac transcript on Claude or Codex; no Codex account switch for Mac sessions"
```

### Task 7: Apple apps, runbook, end-to-end check

**Files:**
- Modify: `ios/DevboxApp/Api/Models.swift` (`EndedSession.host: SessionHost?`, decoded tolerantly), `ios/DevboxApp/Stores/InboxStore.swift` (`continueAgentOptions`, `keptWorktreeNote`), `ios/DevboxMac/MacSessionActions.swift` (`MacSessionMenu.menu` gains `host:`; `MacSessionMenuItems` passes `item.host`), `docs/mac.md` (section 8: "Switching accounts" and "Continuing an ended session")
- Test: `ios/DevboxMacTests/MacSessionHostTests.swift`, `ios/DevboxMacTests/MacSessionActionsTests.swift`

**Interfaces:**
- Consumes: `SessionHost`, `NewSessionLogic.macAgents`, `ChatSwitch.Option`.
- Produces:
```swift
static func menu(sessionId: String, runtime: InboxItem.Runtime, agent: String, host: SessionHost?, facts: Facts?, claude: Accounts, codex: Accounts) -> Menu
```

- [ ] **Step 1: Write failing tests**
```swift
// MacSessionHostTests.swift
func testEndedMacTranscriptOffersOnlyTheMacAgentsAndPicksUpItsKeptWorktree() throws {
    let e = try decodeEnded(#"{…,"agent":"claude","runtime":"tmux","host":"mac","keptWorktree":"notes-mac-1"}"#)
    let opts = InboxView.continueAgentOptions(e)
    XCTAssertNil(opts.first { $0.value == "codex" }!.disabled)
    XCTAssertTrue(opts.filter { $0.value != "codex" }.allSatisfy { $0.disabled == "Mac sessions run Claude or Codex" })
    XCTAssertEqual(InboxView.keptWorktreeNote(e), "Uncommitted work from this session was kept on the Mac at notes-mac-1. Continuing picks it up there.")
}
func testEndedSessionWithoutHostDecodesAsBefore() throws { /* no host → nil; VPS note and options unchanged */ }
// MacSessionActionsTests.swift
func testAMacCodexSessionHasNoAccountMenuAndAMacClaudeSessionKeepsIt() {
    XCTAssertNil(MacSessionMenu.menu(sessionId: "dev-mac-notes", runtime: .tmux, agent: "codex", host: .mac, facts: nil, claude: .loaded([]), codex: .loading).account)
    XCTAssertEqual(MacSessionMenu.menu(sessionId: "dev-mac-notes", runtime: .tmux, agent: "claude", host: .mac, facts: nil, claude: .loaded([]), codex: .loading).account?.pool, .claude)
    XCTAssertEqual(MacSessionMenu.menu(sessionId: "dev-acme-web", runtime: .tmux, agent: "codex", host: .vps, facts: nil, claude: .loaded([]), codex: .loading).account?.pool, .codex)
}
```
- [ ] **Step 2: Run on the build MacBook** the DevboxMac test command from Global Constraints. Expected: FAIL (does not compile).
- [ ] **Step 3: Implement.** The Swift functions mirror Task 6 (`NewSessionLogic.macAgents` decides; the text is the same). `menu` returns no account menu for a Mac Codex session (devd refuses it, Task 3). `docs/mac.md`: Switch account restarts Claude in the pane and resumes the same conversation; it is refused while Claude is working or asking, and when the target account has no profile here; the vault must be unlocked. Continue: on the session's branch when it is still at the commit the session ended on, on a new branch from its set-aside copy when a later session took the name, in its kept worktree when there is one; `--resume` when the conversation is still on the Mac, else a handoff; Mac sessions ended before this release cannot be continued on their branch.
- [ ] **Step 4: Run on the build MacBook** the DevboxMac tests and the iOS build from Global Constraints. Expected: PASS and BUILD SUCCEEDED.
- [ ] **Step 5: End-to-end check with real Mac sessions (record evidence in the task report)**
  - Claude session on `acc1`, idle after one turn: Switch account from the iPhone to `acc2`. The pane shows the same conversation; `ps eww` of the new `claude` shows the `acc2` profile; the dashboard shows `acc2`; the Chat tab keeps its history without a "rewritten" notice; the next turn is answered.
  - The same switch while Claude is working is refused with the reason; nothing happened in the pane.
  - End a Claude session cleanly, then continue it from the Settled shelf on the Mac app: same branch, same worktree name, the agent recalls the conversation.
  - Start a new session on that repo (it reuses the number), end it, then continue the first transcript again: the new session runs on a new `session/<repo>-<n>` branch at the first session's commit.
  - End a session with an uncommitted file using "keep worktree" (settle), continue it: the file is there.
  - Continue a Claude transcript in Codex: a handoff whose first message names `~/.devbox/sessions/<id>/ended-transcript.md`, which exists.
- [ ] **Step 6: Commit**
```
git add ios/DevboxApp/Api/Models.swift ios/DevboxApp/Stores/InboxStore.swift ios/DevboxMac/MacSessionActions.swift ios/DevboxMacTests/MacSessionHostTests.swift ios/DevboxMacTests/MacSessionActionsTests.swift docs/mac.md
git commit -m "feat(apple): continue Mac transcripts on the Mac agents; no Codex account menu on Mac sessions"
```

## Self-review

**Spec coverage (Plan-4 requirement → task)**
- "Same UI ('Switch account')" → 3 (route works for Mac rows), 6 and 7 (UI unchanged for Claude; the refused Codex item hidden)
- "devd calls the listener: `/exit` the agent in the pane, then relaunch with the new `CLAUDE_CONFIG_DIR` and `--resume <sid>`" → 2, 3
- "after checking the target profile exists on the Mac" → 2 (`claudeProfile`, before anything is typed)
- "the listener implements the pane/process checks natively" (no `/proc`, no `etimes`) → 2 (Plan 2's macOS probe, `ps -p`, `capture-pane`)
- "the switch must resume the exact conversation or fail loudly" → 2 (session file, exit banner and the returned process all name one conversation; every other case is a named refusal)
- Transcript continuity across a switch → 2 Step 1 verification, 3 (mirror test), and Plan 2 Task 1 (shared projects dir)
- "continue an ended Mac session on the Mac (recreate the worktree on the kept branch, `--resume` when the transcript is there, else the usual handoff)" → 1 (commit recorded), 4, 5; clients → 6, 7
- "never redirected to the VPS" → 5 (route test)
- Non-goal "Codex account switching on the Mac" → 3 (route refusal), 6, 7 (no menu)
- Trusted device on every route that reaches the Mac → 3 (switch), 5 (continue keeps its existing check)

**Spec gaps or wrong assumptions found in the code**
- Plan 1 left `GET/POST /api/sessions/:id/codex-account` ungated for Mac rows: it would run `docker exec` on an empty container name. Task 3 refuses it with the spec's non-goal text.
- `accountSwitch.ts` reads and writes the `devbox` lease client; a Mac session's lease is `mac` (Plan 1 `MacHost.lease`). Task 3 picks the client by host.
- An ended Mac branch is not stable by name: session numbers are reused (`nextSessionId` takes the lowest free one), and the next Mac start of that slot renames the ended branch to `ended/<branch>-<stamp>` (Plan 1 `setAsideBranch`). The spec's "kept branch" is therefore identified by the commit it ended on, which Task 1 records.
- The VPS handoff names `/run/devd/ended-transcript.md` inside the container; a Mac session has no such path, and devd never names a Mac path. Task 4 adds `HANDOFF_PATH_TOKEN`.
- A Mac session's transcript is not in devd's archive (`resumeBlock` looks for `<archive>/<id>.jsonl`), so every Mac row would read as "handoff". Task 5 gives Mac rows their own branch of `resumeBlock`; the Mac copy is asked at continue time.
- The VPS `restartPane` types the launch command into the pane's shell. On the Mac that shell is the owner's login zsh, where `claude` may be an alias and the command line (with the MCP config) would be kept in its history. Task 2 uses `tmux respawn-pane` instead.
- Not covered by the spec or this plan: the Mac app's sidebar menu and the dashboard still offer "Change agent" on Mac sessions, which devd refuses (Plan 1 territory). Mac sessions ended before this plan ships have no recorded commit and cannot be continued on their branch.

**Decisions**
- Switching is refused while Claude is working or waiting on a question (`agent-busy`), instead of typing `/exit` behind a turn. The usual reason to switch (an exhausted account) leaves Claude idle.
- The switch needs an unlocked vault: the relaunched agent gets its MCP servers from it, and the listener keeps no copy. After a devd restart the owner unlocks first.
- devd moves the lease only after the listener confirms the relaunched Claude names the same conversation. A relaunch that does not confirm leaves the lease on the old account while `session.json` already names the new one (the pane was launched on it); the next switch reads the pane again and corrects the lease.
- The transcript never moves on a continue: Claude Code ≥ 2.1.223 resumes an id from any project folder, and Task 4 Step 1 verifies that the resumed conversation stays one file. Rejected: moving the JSONL into the new worktree's folder (needs Claude's folder naming rule and a move back on rollback).
- Continue order: the kept worktree in place (its uncommitted files come along; the ended row stops listing it), else the ended branch at its recorded commit in a worktree of its old name, else a new branch for the new session cut from the set-aside copy at that commit, else refused. The third case means a pushed branch's PR is not continued by name; the agent can push to the old remote branch if asked.
- A branch that moved after the end (the owner committed on it by hand) is refused rather than continued, because a later session's branch at the same name cannot be told apart from it.
- Continue on the Mac allows Claude and Codex, and switching between them hands off as on the VPS.
- A Codex conversation resumes with `codex resume <id> --cd <worktree>` (the same thread) only when the leased account is the one whose home holds it; otherwise it hands off and names both accounts. The VPS uses `fork` because it copies the rollout into another account first.
- The handoff transcript is capped at 16 MiB on the wire to the listener.
