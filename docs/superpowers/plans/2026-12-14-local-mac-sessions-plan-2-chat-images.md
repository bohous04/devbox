# Local Mac Sessions — Plan 2 (Chat tab and images) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A `host='mac'` session gets a working Chat tab on the Mac app, the iPhone and the dashboard: its Claude transcript or Codex rollout is mirrored through devd, the composer types a reply into the Mac's tmux pane, composer images land on the Mac, a screenshot pastes into the Mac app's Terminal tab, and ending the session keeps its transcript on the Settled shelf.

**Architecture:** devd's `TranscriptMirror` keeps its store, parser, routes and SSE stream; for a Mac row it asks the listener instead of `docker exec`. The mirror's Python probes move to `shared/` so the listener runs the same send script (same screen checks, same `load-buffer` / `paste-buffer -p` / `send-keys` sequence) with a macOS pane probe (`ps`, `lsof`, Claude's own session file) in place of the `/proc` walk. The listener gains four endpoints: pane probe, type, transcript chunk read, inbox image. Claude transcripts on the Mac live in one shared projects directory that every pool profile links to, so the mirror finds a conversation by its id alone and a later account switch resumes the same file.

**Tech Stack:** Bun 1.4 + TypeScript (devd, listener, shared), Hono routes in devd, `Bun.serve` in the listener, bun:sqlite (`ThreadStore`), Python 3 stdlib probes run with `/usr/bin/python3 -I -c`, tmux 3.7 on socket `-L devbox`, SwiftUI + SwiftTerm (Mac app, xcodegen).

**Spec:** docs/superpowers/specs/2026-12-14-local-mac-sessions-design.md (sections "Mirror (Chat tab)", "Images", the End section's transcript sentences, Goals bullets on the Chat tab and on pasting a screenshot). Plan 1: docs/superpowers/plans/2026-12-14-local-mac-sessions-plan-1-foundation.md.

## Global Constraints

- Host value `'mac'`. Refusal text: `<What> is not available for Mac sessions` (HTTP 409, `code: "mac-session"`). Mac offline: HTTP 503, `code: "mac-offline"`, `error: "the Mac is offline: <reason>"`.
- No silent fallbacks anywhere: no `?? default` for a missing required value, no catch-and-return-default. Every unavailable dependency refuses with its reason.
- VPS session behaviour does not change. Every gate change has a test showing a VPS row still passes, and `devd/test/transcriptMirror.test.ts` stays green without edits.
- Every devd route that reaches the owner's Mac requires a trusted device where a client can trigger it (Plan 1 helper `macTrusted(c)` in `devd/src/api.ts`). A WebSocket route must evaluate it in the upgrade callback, not in `onOpen`: `getConnInfo` is undefined after the upgrade.
- Listener: tmux `-L devbox`, session name = session id; per-session dir `~/.devbox/sessions/<id>/` mode 0700, files 0600, removed on end; auth `Authorization: Bearer <listenerToken>`; devd calls through `call<T>()` in `devd/src/listener.ts`, which throws `ListenerError`; wire types live in `shared/macHost.ts`.
- devd never names a path on the Mac. It sends ids (session, account, conversation); the listener resolves them inside its configured directories.
- Composer upload stays `POST /api/sessions/:id/inbox?for=thread`. The Mac copy is `~/.devbox/sessions/<id>/inbox/<name>`; that path is what devd answers and what gets typed into the pane.
- Claude transcripts on the Mac: `<claudeProjectsDir>/<Claude's folder for the worktree>/<conversation id>.jsonl`, `claudeProjectsDir` default `~/.claude/projects`. Every Claude pool profile's `projects` is a symlink to it.
- Image previews in the mirror stay `[image]` (spec non-goal).
- Out of scope (Plans 3–4): srv relay, approval guard, Claude account switch, continuing an ended Mac session.
- TS tests: `bun run ci` at the repo root (one known local failure: `devd/src/api.test.ts` "health and empty sessions"). Swift tests ONLY on the build MacBook: `cd ios && xcodegen generate && xcodebuild -project DevboxApp.xcodeproj -scheme DevboxMac -destination 'platform=macOS' CODE_SIGNING_ALLOWED=NO test`, and the iOS build `xcodebuild -project DevboxApp.xcodeproj -scheme DevboxApp -destination 'generic/platform=iOS Simulator' CODE_SIGNING_ALLOWED=NO build`. Never run xcodebuild locally.
- Commits: `git commit -m "<msg>"`. Commit identity is set by the executor (not stated here). No attribution lines.
- Privacy (the repo is public): no personal names, emails, IPs, hostnames or absolute home paths in code, comments, docs or test values. Use tmp-dir joins and ids like `dev-mac-notes`, `acc1`. The owner's MCP plugin that reads env from a secrets wrapper is named only as "configured in the listener's `disabledPlugins`".
- Code, comments and docs in English; comments explain why.

## Review Focus

1. **A container reaches the owner's Mac through the Chat view.** `/mirror`, `/mirror/stream`, `/mirror/messages` and `inbox?for=thread` on a Mac row from an untrusted address would read the Mac transcript or type into a skip-permissions agent. Pin: Task 6 test `the Chat view of a Mac session is served to a trusted device and refused to a container address, without asking the Mac`; Task 8 test `an untrusted address cannot upload an image to a Mac session`.
2. **A send whose outcome is unknown.** The listener call times out after the text was pasted. devd must say it could not confirm, type nothing more and never retry. Pin: Task 7 test `a send whose answer never came is said as unknown and never retried`.
3. **The Mac goes offline with the Chat tab open.** The stored transcript must stay readable, the composer must lock with `the Mac is offline: <reason>`, and reading must continue from the cursor without duplicates when the Mac is back. Pin: Task 6 test `a Mac that does not answer keeps the stored transcript and locks the composer with the reason`.
4. **The wrong conversation is mirrored.** A stale `sessions/<pid>.json` of an earlier process with the same pid, or the same conversation id in two project folders. Pin: Task 2 test `a session file of another process with the same pid is not trusted`; Task 3 test `no transcript yet is {id:null}; the same conversation id in two project folders is refused`.
5. **End of a session nobody watched.** The agent exited, or the Mac rebooted and tmux is gone, and the Chat tab was never opened: the transcript must still be kept, and never be another session's (worktree names are reused, so the project folder can hold older conversations). Pin: Task 9 tests `a session whose agent exited and whose Chat was never opened keeps the conversation its hooks named` and `with no read and no hook the session is listed without a transcript and says why`.

---

### Task 1: Listener — shared Claude projects dir, Codex thread title, session lookup

**Files:**
- Modify: `listener/src/config.ts` (`MacConfig`, `macDefaults`, `PATH_FIELDS`), `listener/src/macSessions.ts` (`checkProfile`, the Codex argv in `doStart`, `readSession`), `docs/mac.md` (section 8: config table, the Claude profile paragraph)
- Test: `listener/test/macSessions.test.ts`, `listener/test/config.test.ts`

**Interfaces:**
- Consumes: `MacConfig`, `MacHostError`, `Runner` (Plan 1).
- Produces:
```ts
// listener/src/config.ts — MacConfig gains (all absolute paths)
claudeProjectsDir: string; // default <home>/.claude/projects: every Claude pool profile's `projects` links here
psBin: string;             // default /bin/ps
lsofBin: string;           // default /usr/sbin/lsof
// listener/src/macSessions.ts
export interface MacSessionInfo { repoPath: string; worktree: string; agent: MacAgent; accountId: string }
export const CODEX_TITLE = 'tui.terminal_title=["activity","project-name","thread-id"]'; // same value as image/co
MacSessionHost.session(id: string): MacSessionInfo | null; // null: no session.json; an unreadable one throws session-unreadable
```

- [ ] **Step 1: Verification on the Mac (record the results in the task report; stop and report if it fails)**
  - `tmux -L probe new-session -d -s t "codex -c '$CODEX_TITLE'"`, send one prompt, then `tmux -L probe display-message -p -t =t: '#{pane_title}'` shows a thread id prefix of at least 24 characters (verified in this repo on Codex 0.172.0 on Linux only). `tmux -L probe kill-server` afterwards.
- [ ] **Step 2: Write failing tests** (existing fixture of `macSessions.test.ts`: `req()`, `host`, `claudePool`, `wtRoot`, `commandOf`)
```ts
test("a Claude start links the profile's projects to the shared dir when it has none", async () => {
  await host.start(req({ agent: "claude", accountId: "acc1" }));
  expect(readlinkSync(join(claudePool, "acc1", "projects"))).toBe(cfg.claudeProjectsDir);
  expect(statSync(cfg.claudeProjectsDir).isDirectory()).toBe(true);
});
test("a profile whose projects already links to the shared dir starts unchanged", async () => { /* pre-made symlink; start resolves; link untouched */ });
test("a profile with its own projects directory, or a link elsewhere, refuses the start and creates nothing", async () => {
  mkdirSync(join(claudePool, "acc1", "projects"));
  const link = join(claudePool, "acc1", "projects");
  await expect(host.start(req({ agent: "claude", accountId: "acc1" }))).rejects.toMatchObject({ status: 409, code: "profile-projects",
    message: `${link} must be a link to ${cfg.claudeProjectsDir}, so a conversation survives an account switch: move what it holds there, then ln -s ${cfg.claudeProjectsDir} ${link} (docs/mac.md, section 8)` });
  expect(existsSync(join(wtRoot, "web-2"))).toBe(false);
  // the same refusal for a symlink that resolves to another directory
});
test("codex starts with its thread id in the terminal title", async () => {
  expect(commandOf(t).slice(0, 7)).toEqual(["/bin/sh", launcher, codexBin, "-c", "check_for_update_on_startup=false", "-c", CODEX_TITLE]);
});
test("session() returns the recorded agent and account; null without a session dir", async () => {
  expect(host.session(id)).toEqual({ repoPath: repo, worktree: join(wtRoot, "web-2"), agent: "claude", accountId: "acc1" });
  expect(host.session("dev-none")).toBeNull();
});
// config.test.ts
test("mac defaults name the shared Claude projects dir, ps and lsof; a relative one is refused", () => {
  expect(cfg.mac).toMatchObject({ claudeProjectsDir: join(home, ".claude", "projects"), psBin: "/bin/ps", lsofBin: "/usr/sbin/lsof" });
});
```
  Update the existing Codex argv assertion in the same file to include `"-c", CODEX_TITLE` after `check_for_update_on_startup=false`.
- [ ] **Step 3: Run** `bun test listener/test/macSessions.test.ts listener/test/config.test.ts`. Expected: FAIL.
- [ ] **Step 4: Implement.**
  - `checkProfile` for `claude` ends with the link check, before any worktree exists: absent → `mkdir -p claudeProjectsDir` and `symlink`; a symlink whose realpath equals `realpath(claudeProjectsDir)` → pass; anything else → 409 `profile-projects`. The created link is not rolled back (the profile is shared, like the Codex hooks seed). Nothing is ever moved or merged by the listener.
  - `readSession` also returns `agent` and `accountId` and refuses a `session.json` without them (`session-unreadable`); `session(id)` is its public form with `checkId`.
  - `docs/mac.md`: three config rows; the Claude paragraph says `projects` is linked to `claudeProjectsDir` by the first start, and what to do on `profile-projects`.
- [ ] **Step 5: Run** the same command, then `bun run ci`. Expected: PASS.
- [ ] **Step 6: Commit**
```
git add listener/src/config.ts listener/src/macSessions.ts listener/test/macSessions.test.ts listener/test/config.test.ts docs/mac.md
git commit -m "feat(listener): one shared Claude projects dir for all pool profiles, Codex thread id in the title"
```

### Task 2: Shared mirror probes — the VPS scripts keep their behaviour, Mac locate and send

**Files:**
- Create: `shared/mirrorProbes.ts`
- Modify: `devd/src/transcriptMirror.ts` (L46–302: the Python moves out; `export { MIRROR_LOCATE, MIRROR_SEND } from "../../shared/mirrorProbes"`), `devd/src/codexMirror.ts` (L31–154: `MIRROR_CODEX_READ` moves out, re-exported)
- Test: `listener/test/mirrorProbes.test.ts` (new), `devd/test/transcriptMirror.test.ts` (unchanged, must stay green)

**Interfaces:**
- Consumes: nothing new.
- Produces:
```ts
// shared/mirrorProbes.ts
export const MIRROR_LOCATE: string;     // "# MIRROR_LOCATE…": Linux /proc walk, plain tmux (argv: session)
export const MIRROR_SEND: string;       // "# MIRROR_SEND…" (argv: session pid agents start kind thread; stdin: the text)
export const MIRROR_CODEX_READ: string; // moved as is
export const MAC_MIRROR_LOCATE: string; // "# MAC_MIRROR_LOCATE…": same argv and output keys as MIRROR_LOCATE
export const MAC_MIRROR_SEND: string;   // "# MAC_MIRROR_SEND…": same argv, stdin and output as MIRROR_SEND
export const MAC_PROBE_ENV = "DEVBOX_MIRROR"; // env var holding JSON MacProbeConfig
export interface MacProbeConfig { tmux: string[]; ps: string; lsof: string; claudeConfig: string | null; codexHome: string | null; account: string }
```
Composition: `MIRROR_SEND = "# MIRROR_SEND" + PY_LOCATE_LINUX + PY_SEND_BODY`, `MAC_MIRROR_SEND = "# MAC_MIRROR_SEND" + PY_LOCATE_MAC + PY_SEND_BODY`; the locate scripts share their tail the same way. Each locate block defines `TMUX` (a list) and `locate(session)`.

- [ ] **Step 1: Verification on the Mac (record; stop and report if one fails)**
  - For a running Claude Code process: `procStart` in `<config dir>/sessions/<pid>.json` equals `TZ=UTC LC_ALL=C ps -o lstart= -p <pid>` once runs of spaces are collapsed. (Observed on Claude Code 2.1.325: `procStart` is the UTC start time; a local-time `ps` differs by the zone offset.)
  - `ps -o ucomm= -p <pid>` prints `claude` for Claude Code (observed) and `codex` for a running Codex CLI.
  - `lsof -a -p <codex pid> -Fn | grep rollout-` lists the rollout of its conversation after the first prompt (the repo verified "keeps its rollouts open" on Linux through `/proc/<pid>/fd` only).
  - `/usr/bin/python3 -I -c 'import os; print(os.open in os.supports_dir_fd)'` prints `True` (`MIRROR_CODEX_READ` opens every directory relative to its parent).
- [ ] **Step 2: Write failing tests.** Fixture `fakeMac(opts)` modelled on `fakeContainer` in `devd/test/transcriptMirror.test.ts`: a tmp dir with sh stubs `tmux` (logs its args; same `case` as there after `shift 3` for `-u -L devbox`), `ps` (prints the table below and writes its `TZ` and `LC_ALL` to a file), `lsof` (prints `n<path>` lines), a Claude config dir with `sessions/20.json`, and `run(script, args, stdin)` = `python3 -I -c script …args` with env `DEVBOX_MIRROR = JSON.stringify({ tmux: [<stub tmux>, "-u", "-L", "devbox"], ps: <stub>, lsof: <stub>, claudeConfig, codexHome: null, account: "acc1" })`.
```ts
const START = "Mon Dec 14 22:08:57 2026";
// ps stub output: "10 1 Mon Dec 14 22:08:57 2026 sh\n20 10 Mon Dec  4 09:00:00 2026 claude\n30 20 Mon Dec 14 22:08:57 2026 node\n"
// sessions/20.json: { pid: 20, procStart: "Mon Dec  4 09:00:00 2026", sessionId: SID, status: opts.status }
test.skipIf(!Bun.which("python3"))("MAC_MIRROR_LOCATE reports the pane, the ps table and the claude session whose procStart matches", () => {
  const m = fakeMac({ status: "busy" });
  expect(JSON.parse(m.run(MAC_MIRROR_LOCATE, ["dev-mac-notes"]).out)).toEqual({
    pane: { pid: 10, inMode: false, title: "dev" },
    procs: [[10, 1, "sh", START], [20, 10, "claude", "Mon Dec 4 09:00:00 2026"], [30, 20, "node", START]],
    claude: { "20": { sid: SID, status: "busy" } }, codex: {},
  });
  expect(m.tmuxLog()).toContain("-u -L devbox display-message -p -t =dev-mac-notes:");
  expect(m.psEnv()).toEqual({ TZ: "UTC", LC_ALL: "C" });
});
test.skipIf(!Bun.which("python3"))("a session file of another process with the same pid is not trusted", () => {
  expect(JSON.parse(fakeMac({ status: "busy", procStart: "Mon Dec  4 09:00:01 2026" }).run(MAC_MIRROR_LOCATE, ["dev-mac-notes"]).out).claude).toEqual({});
});
test.skipIf(!Bun.which("python3"))("no tmux session is pane null; no claudeConfig reports no claude session", () => { /* tmux stub exits 1 → pane: null */ });
test.skipIf(!Bun.which("python3"))("a codex process reports its account and the main rollouts lsof shows under its home", () => {
  // codexHome set, agent "codex"; lsof lists <home>/sessions/2026/12/14/rollout-x-<TID>.jsonl (session_meta, no subagent),
  // a subagent rollout, and a rollout outside the home
  expect(JSON.parse(m.run(MAC_MIRROR_LOCATE, ["dev-mac-notes"]).out).codex).toEqual({ "20": { home: "acc1", open: [TID] } });
});
test.skipIf(!Bun.which("python3"))("MAC_MIRROR_SEND pastes into the devbox socket's pane and presses Enter, or refuses after re-checking", () => {
  const m = fakeMac({ status: "idle" });
  const r = m.run(MAC_MIRROR_SEND, ["dev-mac-notes", "20", "claude,codex", "Mon Dec 4 09:00:00 2026", "claude", ""], "two\nlines");
  expect([r.code, r.out.trim()]).toEqual([0, '{"ok": true}']);
  expect(m.pasted()).toBe("two\nlines");
  expect(m.tmuxLog()).toMatch(/-u -L devbox paste-buffer -p -d -b devd-mirror-[0-9a-f]+ -t =dev-mac-notes:/);
  expect(m.tmuxLog().trim().split("\n").filter((l) => !l.includes("capture-pane")).at(-1)).toBe("-u -L devbox send-keys -t =dev-mac-notes: Enter");
  expect(m.run(MAC_MIRROR_SEND, ["dev-mac-notes", "20", "claude", START, "claude", ""], "x").out.trim()).toBe('{"error": "pane-changed"}');
  expect(fakeMac({ status: "waiting" }).run(MAC_MIRROR_SEND, ["dev-mac-notes", "20", "claude", "Mon Dec 4 09:00:00 2026", "claude", ""], "x").out.trim()).toBe('{"error": "agent-waiting-in-terminal"}');
});
test("the VPS scripts still call plain tmux and keep their first lines", () => {
  expect(MIRROR_LOCATE.startsWith("# MIRROR_LOCATE")).toBe(true);
  expect(MIRROR_SEND.startsWith("# MIRROR_SEND")).toBe(true);
  expect(MIRROR_LOCATE).toContain('TMUX = ["tmux"]');
  expect(MIRROR_SEND).not.toContain("DEVBOX_MIRROR");
});
```
- [ ] **Step 3: Run** `bun test listener/test/mirrorProbes.test.ts devd/test/transcriptMirror.test.ts`. Expected: the new file FAILS (module missing), the devd file passes.
- [ ] **Step 4: Implement.**
  - Move the Python text. The only edit to the Linux scripts: `TMUX = ["tmux"]` after the imports, and each of the six `["tmux", …]` argv literals (one in `locate`, five in the send body) becomes `TMUX + […]`.
  - `PY_LOCATE_MAC`, same output keys as the Linux `locate`:
    - `CFG = json.loads(os.environ["DEVBOX_MIRROR"])`, `TMUX = CFG["tmux"]`; the pane comes from the same `display-message` call.
    - `procs`: `[CFG["ps"], "-axo", "pid=,ppid=,lstart=,ucomm="]` run with `TZ=UTC`, `LC_ALL=C`; per line `[pid, ppid, comm, start]`, `start` = the five `lstart` fields joined by single spaces, `comm` = the rest of the line.
    - `claude`: for `comm == "claude"` when `claudeConfig` is set: read `<claudeConfig>/sessions/<pid>.json`; accept it when its `pid` matches and `" ".join(str(procStart).split()) == start`.
    - `codex`: for `comm == "codex"` when `codexHome` is set: `[CFG["lsof"], "-a", "-p", pid, "-Fn"]`; keep `n` paths under `realpath(codexHome)/sessions/` that match `ROLLOUT` and pass `main_rollout(path)`; report `{"home": CFG["account"], "open": sorted ids}`.
  - `main_rollout` and `ROLLOUT` are shared by both locate blocks.
- [ ] **Step 5: Run** the same command, then `bun run ci`. Expected: PASS.
- [ ] **Step 6: Commit**
```
git add shared/mirrorProbes.ts devd/src/transcriptMirror.ts devd/src/codexMirror.ts listener/test/mirrorProbes.test.ts
git commit -m "refactor(shared): the chat mirror's probes move to shared, with a macOS pane probe for the listener"
```

### Task 3: Listener — pane, type and transcript endpoints

**Files:**
- Create: `listener/src/macMirror.ts`, `shared/transcriptChunk.ts`
- Modify: `shared/macHost.ts`, `listener/src/git.ts` (`Runner` option `stdin?: string`; `realRunner` pipes it), `listener/src/server.ts` (routes, `MacOps.mirror?`), `listener/src/main.ts`, `devd/src/transcriptMirror.ts` (L36–43 and L377–411: `readChunk`, `Chunk`, `CHUNK_BYTES`, `LINE_CAP` move to `shared/transcriptChunk.ts`, re-exported), `listener/README.md` (route list)
- Test: `listener/test/macMirror.test.ts` (new), `listener/test/server.test.ts`

**Interfaces:**
- Consumes: `MacSessionHost.session` (Task 1); `MAC_MIRROR_LOCATE`, `MAC_MIRROR_SEND`, `MIRROR_CODEX_READ`, `MacProbeConfig`, `MAC_PROBE_ENV` (Task 2); `macTmuxName`.
- Produces:
```ts
// shared/transcriptChunk.ts
export const HEAD_BYTES = 256;
export { CHUNK_BYTES, LINE_CAP, readChunk, type Chunk }; // moved unchanged
// shared/macHost.ts
export interface MacTranscriptCursor { sid: string | null; offset: number; ino: number; headLen: number; headHash: string; home?: string } // home: an account id
export type MacTranscriptRequest =
  | { agent: "claude"; conversationId: string; cursor: MacTranscriptCursor; budget: number; lineCap: number }
  | { agent: "codex"; accountId: string; conversationId: string; cursor: MacTranscriptCursor; budget: number; lineCap: number };
/** The fields MIRROR_CODEX_READ prints (CodexRead in devd/src/codexMirror.ts). */
export type MacTranscriptChunk = { id: null }
  | { id: string; ino: number; size: number; headLen: number; headHash: string; next: number; skipped: number; rewritten: boolean; lines: string[] };
export interface MacTypeRequest { pid: number; start: string; agents: string[]; kind: "claude" | "codex"; thread: string; text: string }
export type MacTypeResult = { ok: true } | { error: string };
// listener/src/macMirror.ts
export class MacMirror {
  constructor(d: { cfg: MacConfig; run: Runner; session: (id: string) => MacSessionInfo | null });
  pane(id: string): Promise<unknown>;                              // MAC_MIRROR_LOCATE's output, parsed
  type(id: string, req: MacTypeRequest): Promise<MacTypeResult>;   // MAC_MIRROR_SEND's output
  transcript(req: MacTranscriptRequest): Promise<MacTranscriptChunk>;
}
```
Routes (all Bearer): `GET /sessions/:id/pane` → 200 JSON; `POST /sessions/:id/type` (body `MacTypeRequest`) → 200 `MacTypeResult`; `POST /transcripts/read` (body `MacTranscriptRequest`) → 200 `MacTranscriptChunk`. Errors as `{error, code}`: 400 `bad-request`, 404 `no-session` / `no-profile`, 409 `transcript-ambiguous`, 502 `probe-failed`.

- [ ] **Step 1: Write failing tests** (fake `run` records argv and options and prints a canned stdout; the transcript tests use real files in a tmp `claudeProjectsDir`)
```ts
test("pane runs the Mac locate with the session's tmux name and its account's probe config", async () => {
  expect(await mirror.pane("dev-mac-notes")).toEqual({ pane: null, procs: [], claude: {}, codex: {} });
  expect(calls[0]).toEqual([cfg.pythonBin, "-I", "-c", MAC_MIRROR_LOCATE, "dev-mac-notes"]);
  expect(JSON.parse(callOpts[0]!.env!.DEVBOX_MIRROR!)).toEqual({ tmux: [cfg.tmuxBin, "-u", "-L", "devbox"], ps: "/bin/ps", lsof: "/usr/sbin/lsof",
    claudeConfig: join(cfg.claudePoolDir, "acc1"), codexHome: null, account: "acc1" });
  expect(callOpts[0]!.timeoutMs).toBe(10_000);
});
test("pane of a session the Mac does not know is 404 no-session; a failed or unparsable probe is 502 probe-failed", async () => { /* … */ });
test("type passes the expected process on argv and the text on stdin, and hands back the script's answer", async () => {
  const req = { pid: 20, start: "Mon Dec 14 22:08:57 2026", agents: ["claude", "codex"], kind: "claude", thread: "", text: "hi\nthere" } as const;
  expect(await mirror.type("dev-mac-notes", req)).toEqual({ ok: true });
  expect(calls[0]).toEqual([cfg.pythonBin, "-I", "-c", MAC_MIRROR_SEND, "dev-mac-notes", "20", "claude,codex", "Mon Dec 14 22:08:57 2026", "claude", ""]);
  expect(callOpts[0]).toMatchObject({ stdin: "hi\nthere", timeoutMs: 15_000 });
  // stdout '{"error": "terminal-has-draft"}' → { error: "terminal-has-draft" }
});
test("a type whose script dies or times out is 502 probe-failed: what reached the terminal is unknown", async () => { /* exit 1 → rejects { status: 502, code: "probe-failed" } */ });
test("type refuses a malformed request before running anything", async () => {
  for (const bad of [{ pid: 0 }, { kind: "grok" }, { thread: "x" }, { text: "" }, { agents: ["a b"] }, { text: "x".repeat(100_001) }])
    await expect(mirror.type("dev-mac-notes", { ...ok, ...bad } as never)).rejects.toMatchObject({ status: 400, code: "bad-request" });
  expect(calls).toEqual([]);
});
test("a Claude transcript is found by its conversation id under the shared projects dir and read from the cursor in complete lines", async () => {
  // <claudeProjectsDir>/-any-folder/<SID>.jsonl = l1\nl2\nl3\n{"partial"
  const a = await mirror.transcript({ agent: "claude", conversationId: SID, cursor: ZERO, budget: 1_000_000, lineCap: 1000 });
  expect(a).toMatchObject({ id: SID, lines: [l1, l2, l3], rewritten: false, skipped: 0, headLen: Math.min(256, size), size });
  const cursor = { sid: SID, offset: a.next, ino: a.ino, headLen: a.headLen, headHash: a.headHash };
  expect((await mirror.transcript({ agent: "claude", conversationId: SID, cursor, budget: 1_000_000, lineCap: 1000 })).lines).toEqual([]);
  // append "}\nl5\n" → lines are the completed fourth line and l5
});
test("a transcript that shrank or whose head changed is read again from the start", async () => { /* rewritten: true, lines from offset 0 */ });
test("no transcript yet is {id:null}; the same conversation id in two project folders is refused", async () => {
  expect(await mirror.transcript({ agent: "claude", conversationId: SID2, cursor: ZERO, budget: 1000, lineCap: 100 })).toEqual({ id: null });
  // SID in two folders:
  await expect(mirror.transcript({ agent: "claude", conversationId: SID, cursor: ZERO, budget: 1000, lineCap: 100 })).rejects.toMatchObject({ status: 409, code: "transcript-ambiguous" });
});
test("a symlinked transcript or project folder is never read; a conversation id that is not a UUID is 400", async () => { /* {id:null} twice; "../x" → bad-request */ });
test.skipIf(!Bun.which("python3"))("a Codex rollout is read by MIRROR_CODEX_READ in the account's home; an account without a profile is 404 no-profile", async () => {
  // real python against <codexPoolDir>/acc1/sessions/2026/12/14/rollout-x-<TID>.jsonl; cursor.home "acc1" reaches the script as that home's realpath
  expect(await mirror.transcript({ agent: "codex", accountId: "acc1", conversationId: TID, cursor: ZERO, budget: 1_000_000, lineCap: 1000 })).toMatchObject({ id: TID, lines: [r1, r2] });
});
// server.test.ts
test("GET /sessions/:id/pane, POST /sessions/:id/type and POST /transcripts/read need the token and answer MacHostError as {error, code}", async () => { /* 401 without; 404 no-session passes through */ });
```
- [ ] **Step 2: Run** `bun test listener/test/macMirror.test.ts listener/test/server.test.ts devd/test/transcriptMirror.test.ts`. Expected: FAIL (module missing).
- [ ] **Step 3: Implement.**
  - Probe config from `session(id)`: `claudeConfig = join(claudePoolDir, accountId)` for a Claude session, `codexHome = join(codexPoolDir, accountId)` for a Codex one, the other `null`.
  - Timeouts: locate 10 s, send 15 s, Codex read 10 s (the scripts' own alarms are 8 s and 12 s).
  - Claude read: candidates are `<sub>/<id>.jsonl` for the real directories directly inside `realpath(claudeProjectsDir)`, taken only when `lstat` says regular file. Open with `O_RDONLY | O_NOFOLLOW | O_NONBLOCK`. Start at `cursor.offset` when `cursor.sid` is the id; restart at 0 with `rewritten: true` when the offset is past 0 and the inode differs, the file is shorter, or `sha256` of the first `cursor.headLen` bytes differs. Lines come from `readChunk(fd, offset, size, budget, lineCap)`.
  - Codex read: `[pythonBin, "-I", "-c", MIRROR_CODEX_READ, realpath(home), id, JSON.stringify(cursor), budget, lineCap]`; `cursor.home` (an account id) is replaced by that account's realpath first. The realpath matters: the script refuses any symlink on the way down from `/`.
  - `main.ts` builds `MacMirror` with `session: (id) => sessions.session(id)`.
- [ ] **Step 4: Run** the same command, then `bun run ci`. Expected: PASS.
- [ ] **Step 5: Commit**
```
git add listener/src/macMirror.ts shared/transcriptChunk.ts shared/macHost.ts listener/src/git.ts listener/src/server.ts listener/src/main.ts devd/src/transcriptMirror.ts listener/README.md listener/test/macMirror.test.ts listener/test/server.test.ts
git commit -m "feat(listener): pane probe, typing into the pane and transcript reads for the chat mirror"
```

### Task 4: Listener — a session's inbox images

**Files:**
- Modify: `shared/macHost.ts`, `listener/src/macSessions.ts`, `listener/src/server.ts` (an octet-stream branch placed before the handler's `req.json()`), `listener/README.md`
- Test: `listener/test/macSessions.test.ts`, `listener/test/server.test.ts`

**Interfaces:**
- Consumes: `MacSessionHost` (Plan 1), `session.json`.
- Produces:
```ts
// shared/macHost.ts
export interface MacInboxResult { path: string } // absolute path on the Mac
// listener/src/macSessions.ts
MacSessionHost.saveInboxImage(id: string, name: string, bytes: Uint8Array): MacInboxResult; // <sessionsDir>/<id>/inbox/<name>
```
Route: `POST /sessions/:id/inbox/:name`, `Content-Type: application/octet-stream`, Bearer → 201 `MacInboxResult`.

- [ ] **Step 1: Write failing tests**
```ts
const NAME = "0f8fad5b-d9cb-469f-a165-70867728950e.png";
test("an inbox image lands in the session's own dir, 0600 inside a 0700 inbox, and its Mac path comes back", async () => {
  const r = host.saveInboxImage(id, NAME, PNG);
  expect(r).toEqual({ path: join(sessionsDir, id, "inbox", NAME) });
  expect(statSync(join(sessionsDir, id, "inbox")).mode & 0o777).toBe(0o700);
  expect(statSync(r.path).mode & 0o777).toBe(0o600);
  expect(readFileSync(r.path)).toEqual(Buffer.from(PNG));
});
test("refuses an unknown session, a name that is not <uuid>.<png|jpg|webp|gif>, an empty or over-5-MB body, and a second write of the same name", () => {
  expect(() => host.saveInboxImage("dev-none", NAME, PNG)).toThrow(expect.objectContaining({ status: 404, code: "no-session" }));
  for (const bad of ["../x.png", "a.png", NAME.replace(".png", ".svg")]) expect(() => host.saveInboxImage(id, bad, PNG)).toThrow(expect.objectContaining({ status: 400, code: "bad-request" }));
  expect(() => host.saveInboxImage(id, NAME, new Uint8Array(5 * 1024 * 1024 + 1))).toThrow(expect.objectContaining({ status: 413, code: "too-large" }));
  host.saveInboxImage(id, NAME, PNG);
  expect(() => host.saveInboxImage(id, NAME, PNG)).toThrow(expect.objectContaining({ status: 409, code: "exists" }));
});
test("end removes the inbox with the session dir", async () => { /* saved image, then end({force:true}) → existsSync(join(sessionsDir, id)) false */ });
// server.test.ts
test("POST /sessions/:id/inbox/:name takes raw bytes with the token; a JSON content type is 415", async () => { /* 201 {path}; 401 without the token */ });
```
- [ ] **Step 2: Run** `bun test listener/test/macSessions.test.ts listener/test/server.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.** The `inbox` dir is created with mode 0700 and must be a real directory (a symlink there refuses with 500 `fs-failed`); the file is written with `flag: "wx"`, mode 0600. The route refuses a `Content-Length` over 5 MB before reading the body. The 5 MB cap mirrors devd's `MAX_THREAD_IMAGE_BYTES`; say so in a comment.
- [ ] **Step 4: Run** the same command, then `bun run ci`. Expected: PASS.
- [ ] **Step 5: Commit**
```
git add shared/macHost.ts listener/src/macSessions.ts listener/src/server.ts listener/README.md listener/test/macSessions.test.ts listener/test/server.test.ts
git commit -m "feat(listener): a Mac session's inbox takes composer images"
```

### Task 5: devd — listener client and MacHost methods for the mirror and images

**Files:**
- Modify: `devd/src/listener.ts` (`ListenerClient`, `createListenerClient`), `devd/src/index.ts` (the `listener` delegate, L152–171), `devd/src/macHost.ts`, `devd/test/helpers/apiHarness.ts` (`macListenerStub`)
- Test: `devd/test/listener.test.ts`, `devd/test/macHostMirror.test.ts` (new)

**Interfaces:**
- Consumes: wire types of Tasks 3–4.
- Produces:
```ts
// devd/src/listener.ts — ListenerClient gains (each throws ListenerError for an HTTP error answer; one attempt, no retry)
macPane(id: string): Promise<unknown>;                                               // GET  /sessions/:id/pane          timeout 12_000
macTranscript(req: MacTranscriptRequest): Promise<unknown>;                          // POST /transcripts/read           timeout 15_000
macType(id: string, req: MacTypeRequest): Promise<MacTypeResult>;                    // POST /sessions/:id/type          timeout 17_000
macInboxImage(id: string, name: string, bytes: Uint8Array): Promise<MacInboxResult>; // POST /sessions/:id/inbox/<name>  timeout 30_000, octet-stream
// devd/src/macHost.ts — MacHost gains (each: requireOnline(), then the listener call through call())
pane(id: string): Promise<unknown>;
transcript(req: MacTranscriptRequest): Promise<unknown>;
type(id: string, req: MacTypeRequest): Promise<MacTypeResult>;
inboxImage(id: string, name: string, bytes: Uint8Array): Promise<MacInboxResult>;
```

- [ ] **Step 1: Write failing tests** (fake `Bun.serve`, as the existing Mac tests in `listener.test.ts`)
```ts
test("macType posts once with the bearer token and returns the listener's answer; a 502 becomes ListenerError probe-failed", async () => {
  expect(await c.macType("dev-mac-notes", REQ)).toEqual({ error: "terminal-has-draft" });
  expect(seen).toEqual([["POST", "/sessions/dev-mac-notes/type", "Bearer t"]]);
  // fake answers 502 {error:"…", code:"probe-failed"}:
  await expect(c.macType("dev-mac-notes", REQ)).rejects.toMatchObject({ status: 502, code: "probe-failed" });
  expect(seen.length).toBe(2); // never retried
});
test("macInboxImage sends the bytes as octet-stream to the session's inbox", async () => {
  expect(await c.macInboxImage("dev-mac-notes", NAME, PNG)).toEqual({ path: "/mac/sessions/dev-mac-notes/inbox/" + NAME });
  expect(got).toEqual({ path: `/sessions/dev-mac-notes/inbox/${NAME}`, type: "application/octet-stream", bytes: PNG.length });
});
test("macPane and macTranscript return the JSON body as is", async () => { /* … */ });
test("an unconfigured client refuses the four calls with a permanent error", async () => { /* createListenerClient(undefined, undefined) */ });
// macHostMirror.test.ts
test("pane, transcript, type and inboxImage refuse with MacOfflineError before any request while the Mac is known offline", async () => {
  // host.poll() against a failing macSessions → offline with reason "connect refused"
  await expect(host.type("dev-mac-notes", REQ)).rejects.toMatchObject({ code: "mac-offline", message: "the Mac is offline: connect refused" });
  expect(listenerCalls).toEqual(["macSessions"]);
});
test("a network failure becomes MacOfflineError; a listener refusal passes through as ListenerError", async () => { /* … */ });
```
- [ ] **Step 2: Run** `bun test devd/test/listener.test.ts devd/test/macHostMirror.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.** `macInboxImage` is a small fetch of its own (binary body) that builds `ListenerError` from `{error, code}` exactly as `call()` does. `macListenerStub` gets four methods that throw `new Error("not used")`.
- [ ] **Step 4: Run** the same command, then `bun run ci`. Expected: PASS.
- [ ] **Step 5: Commit**
```
git add devd/src/listener.ts devd/src/index.ts devd/src/macHost.ts devd/test/helpers/apiHarness.ts devd/test/listener.test.ts devd/test/macHostMirror.test.ts
git commit -m "feat(devd): listener client and Mac host calls for the chat mirror and composer images"
```

### Task 6: devd — the mirror reads a Mac session; the Chat view opens

**Files:**
- Modify: `devd/src/transcriptMirror.ts` (`MirrorDeps`, `parseLocate` L327, `locate` L819, `infoFor` L832, `tick` L879, `readCodex` L960, a new `readRemote` next to `read` L1037), `devd/src/codexMirror.ts` (`parseCodexRead` L163), `devd/src/mirrorApi.ts` (L24–31 `session`), `devd/src/api.ts` (L441 `registerMirrorRoutes`, L2031–2032 the poke), `devd/src/index.ts` (L880 mirror deps: `mac: macHost`)
- Test: `devd/test/macMirror.test.ts` (new), `devd/test/macRoutes.test.ts` (the test `GET /api/sessions/:id/mirror refuses a Mac session as Chat view…` is replaced), `devd/test/transcriptMirror.test.ts` (unchanged, must stay green)

**Interfaces:**
- Consumes: `MacHost.pane/transcript/type/requireOnline` (Task 5), wire types (Task 3), `isMacSession`.
- Produces:
```ts
// devd/src/transcriptMirror.ts
export interface MacMirrorOps {
  requireOnline(): void;                                   // throws MacOfflineError / MacUnavailableError
  pane(id: string): Promise<unknown>;
  transcript(req: MacTranscriptRequest): Promise<unknown>;
  type(id: string, req: MacTypeRequest): Promise<MacTypeResult>;
}
// MirrorDeps gains
mac?: MacMirrorOps;
/** parseLocate(stdout) = JSON.parse + locateFrom(raw, codexHomeAllowed). */
export function locateFrom(raw: unknown, homeOk?: (home: string) => boolean): PaneAgent | null;
// devd/src/codexMirror.ts
export function codexReadFrom(o: unknown): CodexRead | null; // parseCodexRead(stdout) = JSON.parse + codexReadFrom
// devd/src/mirrorApi.ts
export function registerMirrorRoutes(app: Hono, mirror: TranscriptMirror, o?: { macTrusted?: (c: Context) => boolean }): void;
```

- [ ] **Step 1: Write failing tests.** Fixture `setupMac(pane)`: a `TranscriptMirror` over a tmp root with a Mac row (`host: "mac"`, `runtime: "tmux"`, `container: ""`), `exec` and `containerState` that throw when called, and a `FakeMac implements MacMirrorOps` whose `pane()` answers the locate JSON, whose `transcript()` is the listener's real `MacMirror.transcript` (imported from `listener/src/macMirror`) over a tmp projects dir, and which records every call. `brief` and the fixture lines come from `shared/fixtures/mirror/claude-transcript.jsonl`, as in `transcriptMirror.test.ts`.
```ts
test("a Mac session's Claude transcript is mirrored through the listener and gives the same items as on the VPS", async () => {
  const t = setupMac({ sid: SID, status: "idle" }); t.write(SID, fixtureLines());
  await t.mirror.refresh(MAC.id);
  expect(t.mirror.info(MAC.id)).toEqual({ state: "live", agent: "Claude Code", conversationId: SID, activity: "idle", terminalPrompt: null, sendBlock: null });
  const items = t.mirror.store(MAC.id).snapshot().items.map(brief);
  expect(items.slice(0, 3)).toEqual(["notice: Ran /model", "user: List the files in the repository", "assistant: I'll list them."]);
  expect(items).toContain("user: What is in this screenshot?\n[image]"); // previews stay "[image]"
  expect(t.mac.calls[1]).toMatchObject(["transcript", { agent: "claude", conversationId: SID, budget: CODEX_CHUNK_BYTES, lineCap: LINE_CAP }]);
});
test("appended lines follow from the cursor without duplicates; a rewritten transcript is read again with its notice", async () => { /* item count grows by exactly the appended entries; then truncate+rewrite → notice "The transcript was rewritten; it is read again from the start" */ });
test("a Mac that does not answer keeps the stored transcript and locks the composer with the reason", async () => {
  await t.mirror.refresh(MAC.id); const before = t.mirror.store(MAC.id).snapshot().items.length;
  t.mac.fail = new MacOfflineError("connect timed out");
  await t.mirror.refresh(MAC.id);
  expect(t.mirror.info(MAC.id)).toEqual({ state: "no-pane", agent: null, conversationId: null, activity: null, terminalPrompt: null,
    sendBlock: { code: "agent-not-running", message: "the Mac is offline: connect timed out" } });
  t.mac.fail = null; t.append(SID, [oneUserLine]);
  await t.mirror.refresh(MAC.id);
  expect(t.mirror.store(MAC.id).snapshot().items.length).toBe(before + 1);
});
test("a session file the probe did not trust leaves the conversation unresolved and reads nothing", async () => {
  // pane: claude pid 20, claude: {}
  expect(t.mirror.info(MAC.id)).toMatchObject({ state: "unresolved", sendBlock: { code: "conversation-unknown" } });
  expect(t.mac.calls.filter((c) => c[0] === "transcript")).toEqual([]);
});
test("a Mac Codex pane reads its rollout by account id and announces that account", async () => {
  // locate: codex pid 20, codex: { "20": { home: "acc1", open: [TID] } }, title names TID; notify_log has a prompt hook row for TID
  expect(t.mac.calls.find((c) => c[0] === "transcript")![1]).toMatchObject({ agent: "codex", accountId: "acc1", conversationId: TID, lineCap: CODEX_LINE_CAP });
  expect(t.mirror.store(MAC.id).snapshot({ limit: 0 }).native).toMatchObject({ harness: "codex", nativeThreadId: TID, account: "acc1" });
});
test("a long backlog is read a few chunks per refresh", async () => { /* > CODEX_TICK_CHUNKS MiB of lines: the first refresh makes exactly CODEX_TICK_CHUNKS transcript calls */ });
test("the Chat view of a Mac session is served to a trusted device and refused to a container address, without asking the Mac", async () => {
  let trusted = false;
  registerMirrorRoutes(app, t.mirror, { macTrusted: () => trusted });
  for (const [method, suffix] of [["GET", "/mirror"], ["GET", "/mirror/stream"], ["POST", "/mirror/messages"]] as const) {
    const r = await app.request(`/api/sessions/${MAC.id}${suffix}`, { method, ...(method === "POST" ? { body: '{"text":"hi"}' } : {}) });
    expect([r.status, await r.json()]).toEqual([403, { error: "a Mac session's chat opens only from the dashboard or a trusted device" }]);
  }
  expect(t.mac.calls).toEqual([]);
  trusted = true;
  expect(((await (await app.request(`/api/sessions/${MAC.id}/mirror`)).json()) as MirrorResponse).mirror.state).toBe("live");
});
test("a VPS session's Chat view does not ask macTrusted", async () => { /* macTrusted: () => { throw … }; VPS row → 200 */ });
test("a hook event of a Mac session pokes its mirror; a VPS one still does", async () => { /* createApp(fakeDeps) with mirror.poke recorded; POST /api/agent-event with the Mac row's secret header */ });
```
- [ ] **Step 2: Run** `bun test devd/test/macMirror.test.ts devd/test/macRoutes.test.ts devd/test/transcriptMirror.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.** Every change is a branch on `isMacSession(s)`; the VPS statements stay as they are.
  - `locate`: `locateFrom(await mac.pane(s.id), (h) => /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(h))`. On the Mac a Codex pane's `home` is its account id. A throw is kept per session as the reason and answers `null`; a success clears it. Without `d.mac` the reason is `Mac sessions are not configured: set DEVD_MAC_URL`.
  - `infoFor`: a `null` pane with a kept reason gives `no-pane` with `sendBlock: { code: "agent-not-running", message: <reason> }`.
  - `tick`, final read: for a Mac row a failed locate marks the read cut short and the locate failed; `containerState` is not asked.
  - `readRemote(id, sid, idle, current)`: the Claude read for a Mac row. Same pre-events as `read()` (new conversation, `thread.native`, rewritten notice, the idle close of an open run at the end of the file), chunks from `codexReadFrom(await mac.transcript({ agent: "claude", conversationId: sid, cursor, budget: CODEX_CHUNK_BYTES, lineCap: LINE_CAP }))`, mapped by `mapClaudeLines`. `{id: null}` is "no file yet". At most `CODEX_TICK_CHUNKS` chunks per refresh; the last read before an end goes to the end within `finalReadMs`, else cut short. A failed chunk throws (the refresh logs it; a final read counts as cut short).
  - `readCodex`: the `exec` call becomes the `mac.transcript({ agent: "codex", accountId: pane.home, … budget: CODEX_CHUNK_BYTES, lineCap: CODEX_LINE_CAP })` call; the account announced is `pane.home`.
  - `mirrorApi.session`: the `macRefusal("Chat view")` goes; a Mac row needs `o.macTrusted?.(c) === true`, else 403 with the text in the test.
  - `api.ts`: pass `{ macTrusted }`; poke the mirror for every row.
- [ ] **Step 4: Run** the same command, then `bun run ci`. Expected: PASS.
- [ ] **Step 5: Commit**
```
git add devd/src/transcriptMirror.ts devd/src/codexMirror.ts devd/src/mirrorApi.ts devd/src/api.ts devd/src/index.ts devd/test/macMirror.test.ts devd/test/macRoutes.test.ts
git commit -m "feat(devd): the Chat view mirrors a Mac session through the listener"
```

### Task 7: devd — a reply from the composer goes into the Mac pane

**Files:**
- Modify: `devd/src/transcriptMirror.ts` (`send` L1140), `devd/src/mirrorApi.ts` (`POST …/mirror/messages` catch)
- Test: `devd/test/macMirror.test.ts`

**Interfaces:**
- Consumes: `MacMirrorOps.requireOnline/type` (Task 6), `MacOfflineError`, `MacUnavailableError`, `ListenerError`.
- Produces: no new exports. `POST /api/sessions/:id/mirror/messages` on a Mac row answers 202 `{sent: true}`, 409 `{error: <MirrorSendError>, message}`, 400, or 503 `{error, code: "mac-offline" | "mac-unavailable"}`.

- [ ] **Step 1: Write failing tests**
```ts
const UNKNOWN = "devd could not confirm the message reached the terminal. Check the terminal before sending again.";
test("a message goes to the Mac pane with the process the last read saw, and is confirmed when the transcript shows it", async () => {
  const r = await post(`/api/sessions/${MAC.id}/mirror/messages`, { text: "hello" });
  expect([r.status, await r.json()]).toEqual([202, { sent: true }]);
  expect(t.mac.typed).toEqual([[MAC.id, { pid: 20, start: "Mon Dec 14 22:08:57 2026", agents: AGENT_RUNTIMES, kind: "claude", thread: "", text: "hello" }]]);
  // the transcript then gains the user line; after SEEN_TIMEOUT_MS no warn notice is added
});
test("the pane script's refusal becomes the composer's lock", async () => {
  t.mac.typeAnswer = { error: "terminal-has-draft" };
  expect(await (await post(…, { text: "hello" })).json()).toEqual({ error: "terminal-has-draft", message: SEND_MESSAGES["terminal-has-draft"] });
});
test("a send whose answer never came is said as unknown and never retried", async () => {
  t.mac.typeThrows = new MacOfflineError("timed out"); // thrown after the request was recorded
  const r = await post(…, { text: "hello" });
  expect([r.status, await r.json()]).toEqual([409, { error: "pane-changed", message: UNKNOWN }]);
  expect(t.mac.typed.length).toBe(1);
});
test("a Mac known offline refuses the send with 503 mac-offline before the pane is read or anything typed", async () => {
  t.mac.offline = new MacOfflineError("asleep");
  const r = await post(…, { text: "hello" });
  expect([r.status, await r.json()]).toEqual([503, { error: "the Mac is offline: asleep", code: "mac-offline" }]);
  expect(t.mac.calls).toEqual([]);
});
test("a session the Mac no longer knows locks the composer as not running", async () => {
  t.mac.typeThrows = new ListenerError(404, "no session dev-mac-notes on the Mac", "no-session");
  expect(await (await post(…)).json()).toMatchObject({ error: "agent-not-running" });
});
test("commands, control characters and an over-long text are refused before the Mac is asked", async () => { /* "/clear", "a\u001bb", 100_001 chars → 400 each; t.mac.calls toEqual([]) */ });
test("a Codex pane on the Mac takes a message only while its title names the mirrored thread", async () => {
  // titled TID → typed[0][1] toMatchObject({ kind: "codex", thread: TID }); no id in the title → 409 codex-send-unsupported, typed toEqual([])
});
```
- [ ] **Step 2: Run** `bun test devd/test/macMirror.test.ts`. Expected: the new tests FAIL.
- [ ] **Step 3: Implement.**
  - `send`, Mac row: after the text checks, `d.mac.requireOnline()` first (its error propagates as itself; nothing was typed). The refresh, the pane and the `sendBlock` checks are unchanged.
  - The `exec` of `MIRROR_SEND` becomes `d.mac.type(s.id, { pid: pane.pid, start: pane.start, agents: AGENT_RUNTIMES, kind: pane.kind, thread, text })`.
  - Answers: `{ok: true}` → pending, as today. `{error}` with a known `MirrorSendError` → that refusal; an unknown code → `pane-changed`. A thrown `ListenerError` with code `no-session` → `agent-not-running`. Any other throw → `pane-changed` with `UNKNOWN`: the paste may have happened, so it is never retried.
  - Route: `MacOfflineError` and `MacUnavailableError` → 503 `{ error: e.message, code: e.code }`.
- [ ] **Step 4: Run** `bun test devd/test/macMirror.test.ts devd/test/transcriptMirror.test.ts`, then `bun run ci`. Expected: PASS.
- [ ] **Step 5: Commit**
```
git add devd/src/transcriptMirror.ts devd/src/mirrorApi.ts devd/test/macMirror.test.ts
git commit -m "feat(devd): the chat composer types into a Mac session's pane"
```

### Task 8: devd — composer images for Mac sessions

**Files:**
- Modify: `devd/src/api.ts` (`POST /api/sessions/:id/inbox`, L1837–1870), `devd/src/threadImages.ts`, `dashboard/src/mirrorView.ts` (L32–33) and `ios/DevboxApp/Stores/MirrorView.swift` (L23–24): doc comments only (the path is a container path on the VPS, a Mac path for a Mac session)
- Test: `devd/test/macImages.test.ts` (new), `devd/test/macRoutes.test.ts` (inbox test), `devd/test/threadImages.test.ts`

**Interfaces:**
- Consumes: `MacHost.requireOnline/inboxImage` (Task 5), `stageThreadImage`.
- Produces:
```ts
// devd/src/threadImages.ts
/** Removes one image stageThreadImage stored for this session; a name it did not give throws. */
export function unstageThreadImage(root: string, sessionId: string, name: string): void;
```
`POST /api/sessions/:id/inbox?for=thread` on a Mac row → 201 `{ path: <Mac path>, size }`. Without `for=thread` a Mac row keeps answering 409 `File inbox is not available for Mac sessions`.

- [ ] **Step 1: Write failing tests** (`createApp(fakeDeps())` with a Mac row, a VPS row, `deps.mac` a fake with `requireOnline` and `inboxImage`, `remoteAddr` settable)
```ts
test("a composer image of a Mac session is kept by devd and pushed to the Mac; the answer is the Mac path", async () => {
  const r = await upload(`/api/sessions/${MAC.id}/inbox?for=thread`, PNG);
  const body = (await r.json()) as { path: string; size: number };
  const name = pushed[0]![1];
  expect([r.status, body]).toEqual([201, { path: `/mac/sessions/${MAC.id}/inbox/${name}`, size: PNG.length }]);
  expect(pushed).toEqual([[MAC.id, name, PNG]]);
  expect(existsSync(join(deps.root, "_inbox", MAC.id, name))).toBe(true); // devd's copy, archived with the transcript
});
test("when the Mac is offline or refuses, devd's copy is removed and the reason is answered", async () => {
  mac.offline = new MacOfflineError("asleep");
  expect([r.status, await r.json()]).toEqual([503, { error: "the Mac is offline: asleep", code: "mac-offline" }]);
  mac.offline = null; mac.pushError = new ListenerError(404, "no session dev-mac-notes on the Mac", "no-session");
  expect([r2.status, await r2.json()]).toEqual([404, { error: "no session dev-mac-notes on the Mac", code: "no-session" }]);
  expect(readdirSync(join(deps.root, "_inbox", MAC.id))).toEqual([]);
});
test("a path from the Mac that is not absolute or does not end in /inbox/<name> is refused as 502 and devd's copy removed", async () => { /* … */ });
test("a file that is not an image, or over 5 MB, is refused before the Mac is asked", async () => { /* 415 and 413; pushed toEqual([]) */ });
test("an untrusted address cannot upload an image to a Mac session", async () => { /* remoteAddr = a container address → 403; pushed toEqual([]) */ });
test("the file inbox stays refused for a Mac session; a VPS thread image still answers /inbox/<id>/<name> and never asks the Mac", async () => {
  expect((await upload(`/api/sessions/${MAC.id}/inbox?name=a.txt`, TXT)).status).toBe(409);
  const v = (await (await upload(`/api/sessions/${VPS.id}/inbox?for=thread`, PNG)).json()) as { path: string };
  expect(v.path).toMatch(new RegExp(`^/inbox/${VPS.id}/[0-9a-f-]{36}\\.png$`));
  expect(pushed).toEqual([]);
});
// threadImages.test.ts
test("unstageThreadImage removes only a name stageThreadImage gave", () => { /* removes the file; "../x.png" throws */ });
```
- [ ] **Step 2: Run** `bun test devd/test/macImages.test.ts devd/test/macRoutes.test.ts devd/test/threadImages.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.** Order for a Mac row with `for=thread`: the existing `approvalGate` → session → running → content type → `d.mac` present (else 503 `mac-unavailable`, `Mac sessions are not configured: set DEVD_MAC_URL`) → `d.mac.requireOnline()` → `readUpload` → `stageThreadImage` → `d.mac.inboxImage(id, name, bytes)` → check the path → 201. A failure after staging calls `unstageThreadImage`. A `ListenerError` answers its own status below 500 and 502 otherwise, with `{error, code}`. The event is `file_inbox` with `{ name, size, source: "browser", thread: true, host: "mac" }`. The `macOnly(…, "File inbox")` check moves below the `for=thread` branch.
- [ ] **Step 4: Run** the same command, then `bun run ci`. Expected: PASS.
- [ ] **Step 5: Commit**
```
git add devd/src/api.ts devd/src/threadImages.ts dashboard/src/mirrorView.ts ios/DevboxApp/Stores/MirrorView.swift devd/test/macImages.test.ts devd/test/macRoutes.test.ts devd/test/threadImages.test.ts
git commit -m "feat(devd): composer images of a Mac session go to its inbox on the Mac"
```

### Task 9: End keeps the transcript of a Mac session

**Files:**
- Modify: `devd/src/sessions.ts` (`endMacLocked`, L1931–1949), `devd/src/transcriptMirror.ts` (`finalTail` L736: a Mac branch; new private `hookConversation`)
- Test: `devd/test/macEnd.test.ts`, `devd/test/macMirror.test.ts`

**Interfaces:**
- Consumes: `SessionDeps.finalizeTranscript` / `finalizeTail` (already wired to the mirror for every tmux row in `devd/src/index.ts` L627–628), `readRemote` (Task 6).
- Produces: no new exports. `endMacLocked` order: `requireOnline` → `finalizeTranscript(s)` → `mac.end(…)` → `finalizeTail(s)` → the existing release, `keepTranscript(s, keepChats(id), final.truncated, r.keptWorktree, final.threadNote)`, lease and row removal.

- [ ] **Step 1: Write failing tests** (`macEnd.test.ts`: a `SessionManager` whose `finalizeTranscript`/`finalizeTail` call a real `TranscriptMirror` with the `FakeMac` of Task 6; `FakeOps.end` can append to the transcript before it answers)
```ts
test("ending a running Mac session reads its transcript to the end and lists it complete", async () => {
  await mgr.end(MAC_ROW.id);
  expect(listEnded(db)[0]).toMatchObject({ host: "mac", transcript: "complete", topic: "List the files in the repository" });
  // live read (pane, then transcript), end on the Mac, tail read
  expect(order.indexOf("pane")).toBeLessThan(order.indexOf("transcript"));
  expect(order.indexOf("transcript")).toBeLessThan(order.indexOf("end"));
  expect(order.lastIndexOf("transcript")).toBeGreaterThan(order.indexOf("end"));
});
test("lines written between the live read and the kill are in the kept transcript", async () => {
  ops.onEnd = () => t.append(SID, [assistantLine("Last words.")]);
  await mgr.end(MAC_ROW.id);
  expect(listEnded(db)[0]!.lastText).toBe("Last words.");
});
test("a refused end archives nothing and the Chat view keeps working", async () => {
  ops.endError = new ListenerError(409, "uncommitted changes", "uncommitted", ["?? a.txt"]);
  await expect(mgr.end(MAC_ROW.id)).rejects.toMatchObject({ code: "uncommitted" });
  expect(listEnded(db)).toEqual([]);
  await mirror.refresh(MAC_ROW.id);
  expect(mirror.info(MAC_ROW.id).state).toBe("live");
});
test("a session whose agent exited and whose Chat was never opened keeps the conversation its hooks named", async () => {
  // pane: no-agent; notify_log: event "user_prompt_submit", agent_session_id SID; SID.jsonl holds the fixture
  await mgr.end(MAC_ROW.id);
  expect(listEnded(db)[0]).toMatchObject({ transcript: "complete", topic: "List the files in the repository" });
});
test("a stopped Mac row ends with the conversation its last read pinned, read to its end", async () => { /* refresh once while running, status → stopped, append, end → the appended text is last */ });
test("with no read and no hook the session is listed without a transcript and says why", async () => {
  await mgr.end(MAC_ROW.id);
  expect(listEnded(db)[0]).toMatchObject({ transcript: "missing", threadNote: "No read of the session's terminal and no hook named its conversation, so none was picked." });
  expect(t.mac.calls.filter((c) => c[0] === "transcript")).toEqual([]); // the project folder is never listed for candidates
});
test("a hook-named conversation with no transcript on the Mac is said, and the transcript is not complete", async () => {
  expect(listEnded(db)[0]).toMatchObject({ threadNote: `No transcript of the conversation the session's hooks named (${SID}) was found on the Mac.` });
});
test("composer images go next to the archived transcript", async () => { /* _inbox/<id>/<name> before; <archive>/images/<name> after */ });
```
  The existing Mac end tests in the same file (offline, uncommitted, force, keepWorktree, lease release) stay green.
- [ ] **Step 2: Run** `bun test devd/test/macEnd.test.ts devd/test/macMirror.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.**
  - `finalTail`, Mac row, branching right after the agent check (the VPS body below is untouched). Codex → `null`, as on the VPS.
  - Claude: the conversation is the cursor's (`pinned`); with none, `hookConversation(id)`: the newest `notify_log` row with `event = 'user_prompt_submit'` and a UUID `agent_session_id` for the session. It is read to its end with `readRemote` under `finalizing`.
  - `truncated` when the read failed, when the final live read could not reach the pane, or when a hook-named conversation has no file (with the note in the test). With neither a cursor nor a hook: no read, the note in the test.
  - Why hooks only here: a hook names a conversation but not what the pane runs now, so it decides only when there is no pane left to ask. Put that in the comment.
  - The Mac branch never lists the project folder: worktree names are reused, so the folder can hold an earlier session's conversations.
- [ ] **Step 4: Run** the same command, then `bun run ci`. Expected: PASS.
- [ ] **Step 5: Commit**
```
git add devd/src/sessions.ts devd/src/transcriptMirror.ts devd/test/macEnd.test.ts devd/test/macMirror.test.ts
git commit -m "feat(devd): an ended Mac session keeps its transcript"
```

### Task 10: Mac app — a screenshot pastes into a Mac session's terminal; runbook; end-to-end check

**Files:**
- Modify: `ios/DevboxApp/Support/Platform.swift` (new `TerminalPaste`, macOS only), `ios/DevboxApp/Terminal/TerminalScreen.swift` (`TerminalScreen.init`, `TerminalScreenModel`, the macOS `TerminalHostView.Coordinator`), `ios/DevboxMac/MacWindow.swift` (L1126), `docs/mac.md` (section 8: "Chat, images and paste")
- Test: `ios/DevboxMacTests/TerminalPasteTests.swift` (new), `ios/DevboxAppTests/TerminalScreenModelTests.swift`

**Interfaces:**
- Consumes: `ComposerPaste.isPasteKey`, `ComposerPaste.images(in:)`, `ImagePasteboard.pasteboard`, `InboxItem.host`, `TerminalProto.encodeInput`.
- Produces:
```swift
#if os(macOS)
enum TerminalPaste {
    static let ctrlV = "\u{16}"
    /// The input to send in place of the paste; nil = the terminal pastes as usual.
    static func input(isPasteKey: Bool, agentReadsPasteboard: Bool, granted: Bool, images: Int) -> String?
}
#endif
// TerminalScreen
init(sessionId: String, title: String, client: DevdClient, closable: Bool = true, notice: String? = nil, agentReadsPasteboard: Bool = false)
// TerminalScreenModel
var agentReadsPasteboard = false
/// Sends Ctrl+V when control is taken; returns whether it was sent.
func sendImagePasteKey() -> Bool
```

- [ ] **Step 1: Verification on the Mac, in a running Mac session of the Mac app (record; stop and report if the first fails)**
  - Copy a screenshot, open the Terminal tab, take control, press Ctrl+V: Claude Code shows `[Image #1]`. This proves an agent in the listener-started tmux can read the pasteboard. (Claude Code's docs bind image paste to Ctrl+V; ⌘V only in iTerm2.)
  - The same in a Codex session. If Codex does not attach the image, say so in `docs/mac.md`; the app change below is unaffected.
- [ ] **Step 2: Write failing tests**
```swift
final class TerminalPasteTests: XCTestCase {
    func testAnImageOnlyPasteInAMacSessionSendsCtrlV() {
        XCTAssertEqual(TerminalPaste.input(isPasteKey: true, agentReadsPasteboard: true, granted: true, images: 1), "\u{16}")
    }
    func testTextPastesVpsSessionsReadOnlyTerminalsAndOtherKeysAreLeftToTheTerminal() {
        XCTAssertNil(TerminalPaste.input(isPasteKey: true, agentReadsPasteboard: true, granted: true, images: 0))
        XCTAssertNil(TerminalPaste.input(isPasteKey: true, agentReadsPasteboard: false, granted: true, images: 1))
        XCTAssertNil(TerminalPaste.input(isPasteKey: true, agentReadsPasteboard: true, granted: false, images: 1))
        XCTAssertNil(TerminalPaste.input(isPasteKey: false, agentReadsPasteboard: true, granted: true, images: 1))
    }
    func testAPasteboardWithAnImageAndTextCountsAsText() {
        // private NSPasteboard: PNG data only → ComposerPaste.images(in:).count == 1; PNG data + a string → 0
    }
}
// TerminalScreenModelTests.swift
func testSendImagePasteKeySendsCtrlVOnlyAfterControlIsTaken() {
    // fake transport: before unlock → false, nothing sent; after grant → true, last message == TerminalProto.encodeInput("\u{16}")
}
```
- [ ] **Step 3: Run on the build MacBook** the DevboxMac test command from Global Constraints. Expected: FAIL (missing symbols).
- [ ] **Step 4: Implement.**
  - The macOS `Coordinator` installs a local `.keyDown` monitor next to its wheel monitor (removed in `removeWheel`'s counterpart). For an event in this view's window while the terminal view is first responder it asks `TerminalPaste.input(isPasteKey: ComposerPaste.isPasteKey(…), agentReadsPasteboard: model.agentReadsPasteboard, granted: model.granted, images: ComposerPaste.images(in: ImagePasteboard.pasteboard).count)`; a non-nil answer goes out through `model.sendImagePasteKey()` and the event is consumed, otherwise the event passes on.
  - `MacWindow.swift` passes `agentReadsPasteboard: item?.host == .mac`. The iPhone call sites keep the default.
  - Why ⌘V becomes Ctrl+V: the agent runs on this Mac and reads the pasteboard itself; SwiftTerm's own paste sends text only. Put that in the `TerminalPaste` comment.
  - `docs/mac.md`: the Chat tab works for Mac sessions on every client; composer images are stored under `~/.devbox/sessions/<id>/inbox/` and removed on end; Ctrl+V and ⌘V paste a screenshot in the Mac app's Terminal tab when the app runs on the Mac the session runs on; the dashboard terminal's file upload stays unavailable for Mac sessions.
- [ ] **Step 5: Run on the build MacBook** the DevboxMac tests and the iOS build from Global Constraints. Expected: PASS and BUILD SUCCEEDED.
- [ ] **Step 6: End-to-end check with a real Mac session (record evidence in the task report)**
  - Chat tab on the Mac app and on the iPhone shows the conversation and follows a new turn.
  - A reply from each composer reaches the agent; a `/clear` typed in the terminal shows "New conversation" in Chat.
  - An image attached on the iPhone arrives: `ls ~/.devbox/sessions/<id>/inbox/` lists it and the agent describes it.
  - ⌘V with a screenshot in the Terminal tab shows `[Image #1]`.
  - `ls <claudeProjectsDir>/*/<conversation id>.jsonl` shows exactly one file.
  - End the session: it appears on the Settled shelf with its transcript; `~/.devbox/sessions/<id>` is gone.
- [ ] **Step 7: Commit**
```
git add ios/DevboxApp/Support/Platform.swift ios/DevboxApp/Terminal/TerminalScreen.swift ios/DevboxMac/MacWindow.swift ios/DevboxMacTests/TerminalPasteTests.swift ios/DevboxAppTests/TerminalScreenModelTests.swift docs/mac.md
git commit -m "feat(apple): a screenshot pastes into a Mac session's terminal with Cmd+V"
```

## Self-review

**Spec coverage (Plan-2 requirement → task)**
- Mirror: session id and transcript without the `/proc` pane walk → 2 (macOS probe), 3 (pane endpoint), 6 (devd)
- Mirror: the listener hands the Claude JSONL / Codex rollout to devd from an offset; devd's parser and `ThreadStore` unchanged; `/mirror` and `/mirror/stream` unchanged for clients → 3, 5, 6
- `mirror.send` → listener `POST /sessions/:id/type`, same `load-buffer` / `paste-buffer -p` / `send-keys` sequence → 2 (one shared send body), 3, 7
- Transcript continuity across a Claude account switch must not be blocked → 1 (shared projects dir), and "Notes for Plan 4" below
- Images: upload stays `POST /api/sessions/:id/inbox?for=thread`; devd keeps its copy; bytes pushed to `~/.devbox/sessions/<id>/inbox/<name>`; the Mac path is typed → 4, 5, 8
- Goal "Chat tab … on the Mac app and the iPhone, through devd" → 6, 7, 8 (the clients need no change, see below); end-to-end check → 10
- Goal "Pasting a screenshot in the Terminal tab on the Mac (⌘V / Ctrl+V) works natively" → 10
- End: "finalize the transcript (mirror) … keep the transcript (Settled shelf, 30 days)" → 9 (Plan 1 already calls `keepTranscript`; the reads were missing)
- Offline Mac: "actions that need the Mac are refused with that reason" → 6 (composer lock), 7 and 8 (503 `mac-offline`)
- Trusted device on every route that reaches the Mac → 6, 7, 8
- Non-goal "image previews stay [image]" → pinned in Task 6's first test

**Spec gaps or wrong assumptions found in the code**
- "SessionStart carries `session_id` and `transcript_path`" does not hold for what is installed: `listener/src/claudeSettings.ts` installs no SessionStart hook, and `image/vendor/devd-hooks/devd-hook.sh` forwards only `agentSessionId`, never a transcript path. Hooks of teammates arrive under the same `DEVD_SESSION_ID`. A hook also cannot say what the pane runs now (agent exited, waiting for an answer, copy mode), which `MirrorInfo` and the send check need. The plan keeps the VPS source of truth, Claude's own `sessions/<pid>.json`, read on the Mac through `ps` (no `/proc`). Hooks name the conversation only at an end with no pane left (Task 9).
- On macOS `procStart` in that file is the process start as `ps -o lstart=` prints it in UTC (observed on Claude Code 2.1.325), not clock ticks as on Linux. The probe runs `ps` with `TZ=UTC LC_ALL=C` and compares after collapsing spaces. Verified again in Task 2 step 1.
- "`threadImageFile`'s `/inbox/` parsing must accept the Mac path" has nothing to change: `threadImageFile` is called only by `POST …/thread/messages` (chat runtime), which a Mac session (tmux only) never reaches. The mirror composer sends image paths as text lines (`Attached image: <path>`), and both clients use the `path` devd answers. No parser changes.
- The Chat tab needs no client change: the dashboard and both Apple apps already call `/mirror` for every tmux session and fall back to the terminal on the 409 that Plan 1 answered. Only two doc comments are corrected (Task 8).
- The Mac Codex launch of Plan 1 did not set `tui.terminal_title`, so every chat send to Codex would be locked as `codex-send-unsupported`. Task 1 adds it.
- The listener's POST handler parses JSON for every POST and its `Runner` has no stdin; Tasks 3 and 4 add the octet-stream branch and the `stdin` option.
- `MIRROR_CODEX_READ` refuses any symlink between `/` and the rollout, so the listener passes the realpath of the account home.
- `api.ts` skipped `mirror.poke` for Mac rows and `mirrorApi.ts` refused them; both are opened in Task 6.
- Not covered by the spec or this plan: the dashboard terminal's upload button uses the shared file inbox (`?name=`), which stays refused for Mac sessions. A Codex session whose agent exited gets no tail read at its end (the same as on the VPS). ⌘V assumes the Mac app runs on the Mac the session runs on.
- A profile created before Task 1 with its own `projects` directory is refused at the next start with the command that fixes it; nothing is moved automatically.

**Open choices made**
- Transcript location: one shared `claudeProjectsDir` (default `~/.claude/projects`) that every Claude pool profile's `projects` links to. This is what `image/link-shared-profile.sh` already does for account profiles. Rejected: a per-session projects dir (needs Claude's folder naming rule before the agent starts, and either dies with `~/.devbox/sessions/<id>` or needs its own retention), and copying on switch (a second file with a new inode, so the mirror would re-read and the two copies could diverge).
- The transcript is found by conversation id alone (`<claudeProjectsDir>/*/<id>.jsonl`, exactly one match). No dependence on Claude's folder naming, and the read works after the session dir is gone, which the tail read at end needs.
- The listener runs the mirror's own Python (`/usr/bin/python3`, as it already does for `image/devbox-pty`) instead of a TypeScript port: the screen classifier and paste sequence stay in one place. The cost is one mechanical edit to the VPS scripts (`TMUX` prefix), covered by the unchanged Python tests in `devd/test/transcriptMirror.test.ts`.
- The transcript endpoint is keyed by conversation (and account for Codex), not by session; pane and type are keyed by session.
- On the Mac a Codex pane's `home` is the account id, so devd never holds a Mac path.
- An offline Mac leaves the stored transcript readable and locks the composer; only actions (send, upload) answer 503.
- A send that got no answer is reported as unknown and never retried; a Mac known offline is refused before the pane is touched.
- Chunk sizes for remote reads: 1 MiB per call (`CODEX_CHUNK_BYTES`), line cap 16 MiB for Claude (`LINE_CAP`, as on the VPS) and 4 MiB for Codex.
- ⌘V with an image-only pasteboard is sent as Ctrl+V in Mac sessions, through a key monitor rather than an override of SwiftTerm's paste.
- devd's copy of a composer image is kept (the spec's "for the transcript keep") and removed when the push to the Mac fails.

**Notes for Plan 4**
- Account switch: relaunch in the same worktree with the other profile's `CLAUDE_CONFIG_DIR` and `--resume <conversation id>`. Both profiles link the same `projects`, so it is the same file and the mirror's cursor stays valid. Run the Task 1 link check on the target profile before the relaunch; it refuses loudly.
- Continue an ended session: `ended_sessions.native_thread` holds the conversation id and the JSONL stays in `claudeProjectsDir` after the end. Claude finds a conversation by working directory, so either recreate the worktree at the same path or move the JSONL to the new folder.
