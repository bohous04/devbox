# Local Mac Sessions — Plan 3 (srv and approvals) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** An agent in a `host='mac'` session can use `srv` exactly as in a container (keys stay on the VPS, signing happens in devd's per-session ssh-agent), and no request a Mac session makes can be approved from the Mac's own tailnet address.

**Architecture:** devd keeps its per-session `ssh-agent` on the VPS (`sshAgent.ts`) and the whole approval flow. A new devd WebSocket route `GET /api/sessions/:id/ssh-agent` pipes raw ssh-agent bytes to that socket; only the listener may open it (Bearer `listenerToken`, trusted address). The listener opens one unix socket per Mac session (`~/.devbox/sessions/<id>/ssh-agent.sock`, 0600) and dials that route for every connection. The container's `image/srv` is reused on the Mac through a one-line wrapper on the session's PATH; it sends the per-session secret, which devd requires for a Mac session's srv requests. An approval guard in devd refuses approve calls for a Mac session's requests (SSH, operations, production SQL) from the Mac's own addresses; scope grants never cover Mac sessions; production DB routes refuse Mac sessions.

**Tech Stack:** Bun 1.4 + TypeScript (devd, listener, shared), Hono routes and `upgradeWebSocket` in devd, `Bun.listen({ unix })` / `Bun.connect({ unix })`, Bun's `WebSocket` client with `headers`, bash (`image/srv`, macOS `/bin/bash` 3.2), OpenSSH `ssh-agent`.

**Spec:** docs/superpowers/specs/2026-12-14-local-mac-sessions-design.md (sections "srv (SSH broker)", "Approvals: no self-approval (decided by the owner)", the Anti-goals, "Decided by the owner": approvals, trust level, `srv` yes / prod DB no, direct SSH from the Mac). Plan 1: docs/superpowers/plans/2026-12-14-local-mac-sessions-plan-1-foundation.md (merged). Plan 2: docs/superpowers/plans/2026-12-14-local-mac-sessions-plan-2-chat-images.md (this plan starts from main with Plan 2 merged; it touches `listener/src/macSessions.ts` after Plan 2's changes, so locate code by the names given here, not by line numbers).

## Global Constraints

- Host value `'mac'`. Refusal text: `<What> is not available for Mac sessions` (HTTP 409, `code: "mac-session"`, helper `macOnly` in `devd/src/api.ts`).
- No silent fallbacks anywhere: no `?? default` for a missing required value, no catch-and-return-default. Every unavailable dependency refuses with its reason. Where the Mac's address cannot be determined, the guard refuses (fail closed); it never approves.
- VPS session behaviour does not change. Every gate change has a test showing a VPS row still passes, and the existing `devd/test/sshApi.test.ts`, `devd/test/sshApprovals.test.ts`, `devd/test/sshScopeGrants.test.ts`, `devd/test/srvScript.test.ts` and `devd/test/sshAgent.test.ts` stay green without edits (new tests go in new test blocks or files).
- Every devd route that reaches the owner's Mac, or that a Mac component calls into for a session's credentials, requires a trusted address (`macTrusted(c)` in `devd/src/api.ts`). A WebSocket route evaluates it in the upgrade callback, not in `onOpen`: `getConnInfo` is undefined after the upgrade.
- Listener: tmux `-L devbox`, session name = session id; per-session dir `~/.devbox/sessions/<id>/` mode 0700, files 0600, removed on end; devd → listener auth `Authorization: Bearer <listenerToken>`; devd calls the listener through `call<T>()` in `devd/src/listener.ts` (throws `ListenerError`); wire types live in `shared/macHost.ts`. This plan adds no devd → listener call; the relay is listener → devd with the same token.
- devd never names a path on the Mac. The Mac socket path is the listener's; devd's activation answer keeps returning `CONTAINER_SOCK`.
- Private keys never leave the VPS: only ssh-agent protocol bytes cross the tailnet. Nothing in this plan writes a key, the vault, or the session secret to the Mac's disk.
- Session secret header: `x-devbox-session-secret` (`SESSION_SECRET_HEADER` in `devd/src/macSecret.ts`), from env `DEVBOX_SESSION_SECRET`; checked with `macHookRefusal`.
- Approval guard refusal: HTTP 403, `code: "mac-self-approval"`, `error: "a Mac session's request cannot be approved from the Mac itself: answer the Mac dialog, or approve on the iPhone or in the dashboard"`.
- TS tests: `bun run ci` at the repo root (one known local failure: `devd/src/api.test.ts` "health and empty sessions"). Swift: this plan changes no Swift. If a later fix needs Swift, its tests run ONLY on the build MacBook (`cd ios && xcodegen generate && xcodebuild -project DevboxApp.xcodeproj -scheme DevboxMac -destination 'platform=macOS' CODE_SIGNING_ALLOWED=NO test`); never run xcodebuild locally.
- Commits: `git commit -m "<msg>"`. Commit identity is set by the executor (not stated here). No attribution lines.
- Privacy (the repo is public): no personal names, emails, real IPs, hostnames or absolute home paths in code, comments, docs or test values. Tests use tmp-dir joins, ids like `dev-mac-notes`, `dev-acme-web`, key title `shop`, and generic tailnet test addresses `100.64.0.10` (the Mac), `100.64.0.20` (a phone), `172.18.0.5` (a container).
- Code, comments and docs in English; comments explain why.

## Review Focus

1. **The agent on the Mac approves its own request.** It shares the Mac app's address, so an approve call it makes looks like the human's. This applies to SSH requests, operations, production SQL, the IPv4-mapped form of the address, and a scope grant that would cover the session without asking. Pin: Task 1 tests `an agent on the Mac cannot approve its own srv request; the request stays pending`, `operations and production SQL of a Mac session cannot be approved from the Mac`, `a scope grant never covers a Mac session: its srv asks, a VPS session in the same scope does not`.
2. **Something other than the listener reaches a Mac session's agent.** A container on the VPS, a caller without the listener token, or a VPS session id on the relay route would get signatures from a loaded key. Pin: Task 3 test `without the listener token, with a wrong one, or from a container address the relay closes 1008 and the agent socket is never dialled`.
3. **A container names a Mac session.** `x-devbox-session` is a weak identity. A VPS container sending a Mac session's id must not create or activate srv requests for it. Pin: Task 2 tests `a Mac session's srv request needs its secret; a container naming the Mac session is refused and nothing is created` and `activation of a Mac session's approval needs its secret`.
4. **Bytes lost or reordered in the relay.** Bun sockets do not buffer, so a write can be partial. Frames can also arrive before the agent connection or the WebSocket is open. A lost byte breaks the agent protocol in confusing ways. Pin: Task 3 tests `the relay carries agent bytes both ways unchanged` and `a partial socket write is completed on drain, in order`; Task 4 test `bytes the client sends before the WebSocket is open are not lost`.
5. **The listener restarts, or the socket path is unusable.** After a listener restart (upgrade, crash) the agent's socket must come back for live sessions. A stale socket file must be replaced, never a regular file. A path over macOS's 104-byte `sun_path` must refuse the start with the reason, not fail at the first `srv`. Pin: Task 5 test `restoreRelays opens every recorded session and names the ones it skips`; Task 4 tests `a socket path longer than macOS allows is refused before anything is created` and `a stale socket file is replaced; a regular file at that path is refused and kept`.

---

### Task 1: devd — approval guard for a Mac session's requests

**Files:**
- Modify: `devd/src/network.ts` (new `MacAddresses`, `macAddresses`, `isMacAddress`), `devd/src/api.ts` (`ApiDeps.macAddresses`, a `macSelfApproval` helper next to `approvalGate`; `POST /api/ssh-approvals/:id/approve`, `POST /api/operations/:id/approve`, `POST /api/prod-db/writes/:id/approve`; `POST /api/prod-db/requests`, `GET /api/prod-db/:name/url`, `POST /api/prod-db/:name/write`), `devd/src/sshScopeGrants.ts` (`liveScopeGrant`), `devd/src/index.ts` (wire `macAddresses`, a startup warning), `docs/configuration.md` (`DEVD_MAC_ADDRS` row)
- Test: `devd/test/network.test.ts`, `devd/test/macApprovals.test.ts` (new), `devd/test/sshScopeGrants.test.ts`

**Interfaces:**
- Consumes: `isAddressInCidr`, `parseCidr` (network.ts), `isMacSession`, `macOnly`, `getSession`, `getApproval`, `getOperation`, `writeView` (api.ts), `setMacSessionSecret` (db.ts).
- Produces:
```ts
// devd/src/network.ts
export type MacAddresses = { ok: true; addrs: string[] } | { ok: false; reason: string };
/** The Mac's own tailnet addresses: the host of DEVD_LISTENER_URL when it is an IP literal, plus DEVD_MAC_ADDRS
 *  (comma-separated single IPs, e.g. the Mac's tailnet IPv6). */
export function macAddresses(listenerUrl: string | undefined, extra: string | undefined): MacAddresses;
export function isMacAddress(addr: string | undefined | null, addrs: readonly string[]): boolean;
// devd/src/api.ts — ApiDeps gains
macAddresses?: MacAddresses; // absent = { ok: false, reason: "Mac sessions are not configured: DEVD_LISTENER_URL is not set" }
// devd/src/sshScopeGrants.ts — signature widened, Mac rows never match
export function liveScopeGrant(db: Database, s: Pick<SessionRow, "folder" | "project" | "repo" | "host">, title: string, now?: number): ScopeGrantRow | undefined;
```

- [ ] **Step 1: Write failing tests**
```ts
// network.test.ts
test("macAddresses takes the listener URL's IP and the extra list, and refuses what it cannot use", () => {
  expect(macAddresses("http://100.64.0.10:7777", undefined)).toEqual({ ok: true, addrs: ["100.64.0.10"] });
  expect(macAddresses("http://100.64.0.10:7777", " fd7a:115c:a1e0::10 ,100.64.0.11")).toEqual({ ok: true, addrs: ["100.64.0.10", "fd7a:115c:a1e0::10", "100.64.0.11"] });
  expect(macAddresses("http://mac.example.ts.net:7777", undefined)).toEqual({ ok: false,
    reason: "the Mac's own address is unknown: DEVD_LISTENER_URL names a host, not an IP; list the Mac's tailnet addresses in DEVD_MAC_ADDRS" });
  expect(macAddresses("http://mac.example.ts.net:7777", "100.64.0.10")).toEqual({ ok: true, addrs: ["100.64.0.10"] });
  expect(macAddresses("http://100.64.0.10:7777", "100.64.0.0/10")).toEqual({ ok: false, reason: "DEVD_MAC_ADDRS has an entry that is not an IP address: 100.64.0.0/10" });
  expect(macAddresses(undefined, "100.64.0.10")).toEqual({ ok: false, reason: "Mac sessions are not configured: DEVD_LISTENER_URL is not set" });
});
test("isMacAddress matches the mapped IPv4 form and nothing else", () => {
  expect(isMacAddress("::ffff:100.64.0.10", ["100.64.0.10"])).toBe(true);
  expect(isMacAddress("100.64.0.20", ["100.64.0.10"])).toBe(false);
  expect(isMacAddress(undefined, ["100.64.0.10"])).toBe(false);
});
// macApprovals.test.ts — fakeDeps with a Mac row (dev-mac-notes, folder/project "mac", repo "notes", its secret stored with
// setMacSessionSecret), a VPS row (dev-acme-web), remoteAddr settable, macAddresses { ok: true, addrs: ["100.64.0.10"] },
// sshAgents/sshKeyLister as in sshApi.test.ts. srv requests of the Mac row send its secret header (Task 2 requires it).
const SELF = { error: "a Mac session's request cannot be approved from the Mac itself: answer the Mac dialog, or approve on the iPhone or in the dashboard", code: "mac-self-approval" };
test("an agent on the Mac cannot approve its own srv request; the request stays pending", async () => {
  const id = await request(MAC); // POST /api/ssh-approvals → 202
  for (const addr of ["100.64.0.10", "::ffff:100.64.0.10"]) {
    at(addr); const r = await approve(id);
    expect([r.status, await r.json()]).toEqual([403, SELF]);
  }
  expect(getApproval(db, id)!.status).toBe("pending");
});
test("the iPhone, the dashboard and the Mac dialog still approve a Mac session's request", async () => {
  at("100.64.0.20"); expect((await approve(await request(MAC))).status).toBe(200);
  // listener.sshApproval fake calls decide({ decision: "approve", grantMinutes: 0 }) → that row is "approved" by "mac"
});
test("a VPS session's request is still approved from the Mac's address", async () => { /* at("100.64.0.10"); request(VPS) → approve 200 */ });
test("deny and revoke from the Mac stay allowed for a Mac session's request", async () => { /* deny → 200; a live grant approved from the phone → DELETE /api/ssh-grants/:id from the Mac → 200 */ });
test("with the Mac's address unknown, a Mac session's request is refused from every address with the reason; a VPS request is not affected", async () => {
  // macAddresses: { ok: false, reason: R } → approve of a Mac request from 100.64.0.20 is 403 { error: R, code: "mac-address-unknown" }; a VPS request → 200
});
test("operations and production SQL of a Mac session cannot be approved from the Mac", async () => {
  const op = proposeOperation(db, { session: MAC.id, op: "restart-app", params: { project: "x" } });
  at("100.64.0.10");
  expect([(await post(`/api/operations/${op}/approve`)).status]).toEqual([403]);
  expect(getOperation(db, op)!.status).toBe("pending");
  const w = createProposal(db, { session: MAC.id, db: "shop", sql: "update t set a=1" });
  expect(await (await post(`/api/prod-db/writes/${w}/approve`)).json()).toEqual(SELF);
  // from 100.64.0.20 neither answers 403 mac-self-approval (they continue to their own checks)
});
test("a scope grant never covers a Mac session: its srv asks, a VPS session in the same scope does not", async () => {
  createScopeGrant(db, { title: "shop", by: "dashboard", grantPermanent: true });
  expect((await requestRaw(MAC)).status).toBe(202);
  expect((await requestRaw(VPS)).status).toBe(200);
});
test("production database access is refused for a Mac session and still served to a VPS session", async () => {
  for (const [method, path, body] of [["POST", "/api/prod-db/requests", { wanted: "shop", why: "x" }], ["GET", "/api/prod-db/shop/url"], ["POST", "/api/prod-db/shop/write", { sql: "select 1" }]] as const) {
    const r = await call(method, path, body, { "x-devbox-session": MAC.id });
    expect([r.status, await r.json()]).toEqual([409, { error: "Production database access is not available for Mac sessions", code: "mac-session" }]);
    expect((await call(method, path, body, { "x-devbox-session": VPS.id })).status).not.toBe(409);
  }
});
// sshScopeGrants.test.ts
test("liveScopeGrant and keyCovered ignore an all-sessions grant for a Mac row", () => { /* VPS row → covered; Mac row → undefined / false */ });
```
- [ ] **Step 2: Run** `bun test devd/test/network.test.ts devd/test/macApprovals.test.ts devd/test/sshScopeGrants.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.**
  - `macAddresses`: parse with `new URL`; an IPv6 host comes bracketed (`[fd7a::1]`). Use `parseCidr(x)`, then check that its prefix is the full width (32 or 128) and that the entry has no `/`, to tell "is a single IP". Keep order, drop exact duplicates.
  - `macSelfApproval(c, sessionId)` in api.ts. It returns null unless `getSession(sessionId)` is a Mac row. With `macAddresses.ok === false` it answers 403 `{ error: reason, code: "mac-address-unknown" }`. When `isMacAddress(remoteAddr, addrs)` it answers 403 with `SELF` and logs `console.warn` with method, path and address, like `approvalGate`.
  - Order in each approve route: `approvalGate` → the row lookup → `macSelfApproval(c, row?.session_id)` → `vaultGate` and the rest. For `/api/operations/:id/approve` and `/api/prod-db/writes/:id/approve` the guard goes right after their existing row lookup, before their status checks.
  - Deny, reject, revoke and the scope-grant routes are not guarded: refusing access is always safe, and a scope grant no longer covers Mac sessions.
  - `liveScopeGrant` returns `undefined` for `host === "mac"` before querying. `keyCovered` and `dropAgents` follow from it. Comment why: anyone on the Mac can create a scope grant, so for a Mac session it would be a self-approval.
  - Production DB: `macOnly(c, getSession(d.db, <x-devbox-session>), "Production database access")` right after `sessionGate` in the three routes (spec: "srv yes, prod DB no").
  - `index.ts`: `macAddresses: macAddresses(process.env.DEVD_LISTENER_URL, process.env.DEVD_MAC_ADDRS)`. When `DEVD_MAC_URL` is set and the result is not ok, `console.warn` the reason at startup.
  - `docs/configuration.md`: `DEVD_MAC_ADDRS | — | the Mac's own tailnet addresses besides the IP in DEVD_LISTENER_URL (e.g. its IPv6); a Mac session's requests are never approvable from them`.
- [ ] **Step 4: Run** the same command, then `bun run ci`. Expected: PASS.
- [ ] **Step 5: Commit**
```
git add devd/src/network.ts devd/src/api.ts devd/src/sshScopeGrants.ts devd/src/index.ts docs/configuration.md devd/test/network.test.ts devd/test/macApprovals.test.ts devd/test/sshScopeGrants.test.ts
git commit -m "feat(devd): a Mac session's requests cannot be approved from the Mac itself"
```

### Task 2: devd — a Mac session's srv requests prove the session; its control dir

**Files:**
- Modify: `devd/src/api.ts` (`POST /api/ssh-approvals`, `POST /api/ssh-approvals/:id/activate`), `devd/src/macSecret.ts` (doc comment of `macHookRefusal`: it now guards srv requests too), `devd/src/sessions.ts` (`openMacUnlocked`, `rollbackMac`, `endMacLocked`)
- Test: `devd/test/macApprovals.test.ts`, `devd/test/macOpen.test.ts`, `devd/test/macEnd.test.ts`

**Interfaces:**
- Consumes: `macHookRefusal(db, s, header)`, `SESSION_SECRET_HEADER`, `SessionManager.ensureControlDir` / `controlDir` (private), `killSshAgent`.
- Produces: no new exports. For a Mac row, `POST /api/ssh-approvals` and `POST /api/ssh-approvals/:id/activate` answer 403 `{ error: <macHookRefusal text> }` without the matching secret. A Mac row has `<controlRoot>/<id>/` (mode 0777) from open to end, where `sshAgents.activate` puts its socket.

- [ ] **Step 1: Write failing tests**
```ts
// macApprovals.test.ts
test("a Mac session's srv request needs its secret; a container naming the Mac session is refused and nothing is created", async () => {
  for (const [hdr, error] of [[undefined, "missing session secret"], ["0".repeat(64), "invalid session secret"]] as const) {
    at("172.18.0.5");
    const r = await post("/api/ssh-approvals", { title: "shop", why: "deploy" }, { "x-devbox-session": MAC.id, ...(hdr ? { [SESSION_SECRET_HEADER]: hdr } : {}) });
    expect([r.status, await r.json()]).toEqual([403, { error }]);
  }
  // the same through body.session instead of the header
  expect(listApprovals(db, {})).toEqual([]);
  expect(lister.calls).toBe(0); // refused before 1Password is asked
});
test("activation of a Mac session's approval needs its secret", async () => {
  const id = await request(MAC); at("100.64.0.20"); await approve(id);
  expect((await post(`/api/ssh-approvals/${id}/activate`, {}, { "x-devbox-session": MAC.id })).status).toBe(403);
  expect(activated).toEqual([]);
  const ok = await post(`/api/ssh-approvals/${id}/activate`, {}, { "x-devbox-session": MAC.id, [SESSION_SECRET_HEADER]: SECRET });
  expect([ok.status, ((await ok.json()) as { agentSock: string }).agentSock]).toEqual([200, "/run/devd/ssh-agent.sock"]);
});
test("a VPS session's srv request needs no secret", async () => { /* x-devbox-session: dev-acme-web, no secret → 202; activate → 200 */ });
// macOpen.test.ts
test("a Mac open makes the session's control dir for its ssh-agent, writable by the agent's uid", async () => {
  await mgr.openMac(REQ);
  expect(statSync(join(controlRoot, ID)).mode & 0o777).toBe(0o777);
});
test("a Mac start the listener refused leaves no control dir", async () => { /* ops.start throws ListenerError(409, …) → existsSync false */ });
// macEnd.test.ts
test("ending a Mac session kills its ssh-agent and removes the control dir", async () => { /* killed toEqual([ID]); existsSync(join(controlRoot, ID)) false */ });
```
- [ ] **Step 2: Run** `bun test devd/test/macApprovals.test.ts devd/test/macOpen.test.ts devd/test/macEnd.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.**
  - `POST /api/ssh-approvals`: once `session` and `row` are resolved, and before the target checks and any 1Password call, `macHookRefusal(d.db, row, c.req.header(SESSION_SECRET_HEADER))` → 403 `{ error }`.
  - `/activate`: the same check after its `row` lookup, against `getSession(d.db, session)`, before `activateApproval`.
  - `GET /api/op/ssh-keys` stays on `sessionGate`: it lists key names only, and the Mac's address passes that gate anyway.
  - `openMacUnlocked`: right after `setMacSessionSecret`, `chmodSync(this.ensureControlDir(id), 0o777)`. Comment why, as in `syncPromptFile`: the agent runs as uid 1000 (`sshAgent.ts` `resolveWrap`). A throw goes through `rollbackMac`.
  - `rollbackMac`'s `forget()` and `endMacLocked` (after `killSshAgent`) both `rmSync(this.controlDir(id), { recursive: true, force: true })`. The kept-row branch of `rollbackMac` keeps the dir with its row.
- [ ] **Step 4: Run** the same command, then `bun run ci`. Expected: PASS.
- [ ] **Step 5: Commit**
```
git add devd/src/api.ts devd/src/macSecret.ts devd/src/sessions.ts devd/test/macApprovals.test.ts devd/test/macOpen.test.ts devd/test/macEnd.test.ts
git commit -m "feat(devd): a Mac session's srv requests carry its secret, and its ssh-agent gets a control dir"
```

### Task 3: devd — the ssh-agent relay route

**Files:**
- Create: `shared/socketWriter.ts`, `devd/src/sshRelay.ts`
- Modify: `devd/src/api.ts` (`ApiDeps.listenerToken`, route `GET /api/sessions/:id/ssh-agent` next to the terminal route), `devd/src/index.ts` (`listenerToken: () => secrets.listenerToken`)
- Test: `devd/test/socketWriter.test.ts` (new), `devd/test/macSshRelay.test.ts` (new)

**Interfaces:**
- Consumes: `macTrusted`, `isMacSession`, `d.sshAgents.sockPathFor(id)`.
- Produces:
```ts
// shared/socketWriter.ts — Bun sockets do not buffer: write() may take fewer bytes than given
export interface WritableSocket { write(data: Uint8Array): number }
export const MAX_PENDING = 1 << 20; // ssh-agent messages are at most 256 KiB
export function socketWriter(sock: WritableSocket, maxPending?: number): {
  write(data: Uint8Array): boolean; // false: more than maxPending would wait; the caller closes both sides
  drain(): void;                    // call from the socket's drain handler
  pending(): number;
};
// devd/src/sshRelay.ts
export const MAX_RELAYS_PER_SESSION = 8;
export interface AgentConn { write(data: Uint8Array): boolean; close(): void }
/** Bun.connect({ unix }) with socketWriter; rejects when nothing listens at the path. */
export function connectAgent(path: string, on: { data(d: Uint8Array): void; close(): void }): Promise<AgentConn>;
/** Timing-safe `Bearer <token>` check; false when either side is missing. */
export function bearerMatches(header: string | undefined, token: string | undefined): boolean;
// devd/src/api.ts — ApiDeps gains
listenerToken?: () => string | undefined; // secrets.listenerToken, late-bound: it arrives with the vault unlock
```
Route `GET /api/sessions/:id/ssh-agent` (WebSocket, binary frames only). Close codes and reasons, checked in this order:
- 1008 `the ssh-agent relay opens only from the Mac`: the address is not trusted.
- 1011 `the listener token is unknown: unlock the vault`: devd has no token.
- 1008 `unauthorized`: the Bearer token does not match.
- 1008 `<id> is not a Mac session`: an unknown id or a VPS row.
- 1011 `ssh-agent broker is not configured`.
- 1013 `too many ssh-agent connections`.
- 1011 `no ssh key is active for this session: run srv first`: the agent socket does not answer.
- 1003 `binary frames only`: a text frame arrives.
- 1009 `the agent is not reading`: the pending cap is hit.

- [ ] **Step 1: Verification on the VPS (record the result in the task report; stop and report if it fails)**
  - As devd's user (root in production), against an agent started as uid 1000: `d=$(mktemp -d); chmod 777 $d; setpriv --reuid=1000 --regid=1000 --clear-groups ssh-agent -a $d/s.sock`, then `SSH_AUTH_SOCK=$d/s.sock ssh-add -l` prints `The agent has no identities.` (OpenSSH accepts a root peer; any other uid is refused). Kill the agent and remove `$d` afterwards.
- [ ] **Step 2: Write failing tests** (`serve()` with the real `websocket` from `hono/bun`, as in `devd/test/macTerminal.test.ts`; a fake agent is a `Bun.listen({ unix })` in a tmp dir that `sshAgents.sockPathFor` points to, recording connections and bytes)
```ts
// socketWriter.test.ts
test("a partial socket write is completed on drain, in order", () => {
  const out: number[] = []; let room = 3;
  const w = socketWriter({ write: (d) => { const n = Math.min(room, d.length); out.push(...d.subarray(0, n)); room -= n; return n; } });
  expect(w.write(new Uint8Array([1, 2, 3, 4, 5]))).toBe(true);
  expect(w.write(new Uint8Array([6]))).toBe(true);
  expect([out, w.pending()]).toEqual([[1, 2, 3], 3]);
  room = 10; w.drain();
  expect([out, w.pending()]).toEqual([[1, 2, 3, 4, 5, 6], 0]);
});
test("more than maxPending waiting is refused", () => { /* write returns 0 always; maxPending 4 → write(5 bytes) false */ });
// macSshRelay.test.ts
const AUTH = { headers: { authorization: "Bearer t" } };
test("the relay carries agent bytes both ways unchanged", async () => {
  // fake agent answers each received chunk with its bytes reversed, plus one 300 KiB block after the first
  const ws = await openRelay(`/api/sessions/${MAC.id}/ssh-agent`, AUTH); ws.binaryType = "arraybuffer";
  for (const n of [5, 1, 70_000]) ws.send(bytes(n));
  await waitFor(() => agent.received().length === 70_006);
  expect(agent.received()).toEqual(concat(bytes(5), bytes(1), bytes(70_000)));
  await waitFor(() => got().length >= 300 * 1024 + 5);
  expect(got().subarray(0, 5)).toEqual(bytes(5).reverse());
});
test("without the listener token, with a wrong one, or from a container address the relay closes 1008 and the agent socket is never dialled", async () => {
  expect(await closeOf(url, {})).toMatchObject({ code: 1008, reason: "unauthorized" });
  expect(await closeOf(url, { headers: { authorization: "Bearer x" } })).toMatchObject({ code: 1008, reason: "unauthorized" });
  remote = "172.18.0.5";
  expect(await closeOf(url, AUTH)).toMatchObject({ code: 1008, reason: "the ssh-agent relay opens only from the Mac" });
  expect(agent.connections).toBe(0);
});
test("a VPS session or an unknown id is refused 1008", async () => { /* dev-acme-web, dev-none → "<id> is not a Mac session"; agent.connections 0 */ });
test("with no token in devd the relay says the vault is locked", async () => { /* listenerToken: () => undefined → 1011 */ });
test("no active key closes 1011 and says to run srv", async () => { /* no fake agent at the path → { code: 1011, reason: "no ssh key is active for this session: run srv first" } */ });
test("the address is read in the upgrade (real getConnInfo) and a trusted Mac connects", async () => { /* remoteAddr via getConnInfo as in macTerminal.test.ts → bytes flow */ });
test("a ninth concurrent connection is refused 1013; closing one frees a slot", async () => { /* … */ });
test("the agent closing ends the WebSocket; the WebSocket closing ends the agent connection", async () => { /* … */ });
test("a text frame closes 1003", async () => { /* … */ });
```
- [ ] **Step 3: Run** `bun test devd/test/socketWriter.test.ts devd/test/macSshRelay.test.ts`. Expected: FAIL.
- [ ] **Step 4: Implement.**
  - Upgrade callback: compute `trusted = macTrusted(c)` and `authed = bearerMatches(c.req.header("authorization"), d.listenerToken?.())` there. Run the rest in `onOpen` in the order above.
  - Frames that arrive while `connectAgent` is pending are queued and written in order once connected.
  - Agent bytes go out with `ws.send(bytes)`. Hono's Bun adapter hands binary frames over as `message.buffer`, which on Bun 1.4 is exactly the frame; the round-trip test pins it.
  - The per-session count is decremented in `onClose` only when it was counted (as `terminalCounts` does).
  - Log each opened and closed relay with the session id (`console.log`), never the bytes.
- [ ] **Step 5: Run** the same command, then `bun run ci`. Expected: PASS.
- [ ] **Step 6: Commit**
```
git add shared/socketWriter.ts devd/src/sshRelay.ts devd/src/api.ts devd/src/index.ts devd/test/socketWriter.test.ts devd/test/macSshRelay.test.ts
git commit -m "feat(devd): the listener can relay a Mac session's ssh-agent connections to its agent on the VPS"
```

### Task 4: Listener — the per-session ssh-agent socket

**Files:**
- Create: `listener/src/sshRelay.ts`
- Test: `listener/test/sshRelay.test.ts` (new)

**Interfaces:**
- Consumes: `socketWriter` (Task 3), `MacHostError` (`listener/src/git.ts`), the route and close codes of Task 3.
- Produces:
```ts
// listener/src/sshRelay.ts
export const RELAY_SOCK = "ssh-agent.sock";
export const MAX_SOCK_PATH = 103; // macOS sun_path is 104 bytes including the NUL
export function relayUrl(devdUrl: string, id: string): string; // http→ws, https→wss, + /api/sessions/<id>/ssh-agent
export class SshRelay {
  constructor(d: { sessionsDir: string; token: string; WS?: typeof WebSocket; log?: (m: string) => void });
  sockPath(id: string): string;            // <sessionsDir>/<id>/ssh-agent.sock
  open(id: string, devdUrl: string): void; // idempotent while open; throws MacHostError
  close(id: string): void;                 // stops the server and unlinks the socket; unknown id: no-op
  ids(): string[];
}
```
Errors from `open`:
- 409 `socket-path-too-long`: `<path> is longer than macOS allows for a socket (103 bytes): set a shorter sessionsDir`.
- 400 `bad-request`: the devd URL is not http(s).
- 500 `fs-failed`: the session dir is missing or not a real directory, or a non-socket file sits at the path.

- [ ] **Step 1: Write failing tests** (a fake devd `Bun.serve` with `websocket` records the upgrade path and `authorization`, and echoes binary frames; clients use `Bun.connect({ unix })`; `sessionsDir` is a tmp dir with `<id>/` made 0700)
```ts
test("open makes a 0600 socket in the session dir and carries bytes to devd's relay route with the listener token", async () => {
  relay.open(ID, devd.url);
  expect(statSync(relay.sockPath(ID)).mode & 0o777).toBe(0o600);
  const c = await client(relay.sockPath(ID)); c.write(new Uint8Array([0, 0, 0, 1, 11]));
  await waitFor(() => c.got().length === 5);
  expect([devd.path, devd.auth]).toEqual([`/api/sessions/${ID}/ssh-agent`, "Bearer t"]);
});
test("bytes the client sends before the WebSocket is open are not lost", async () => { /* devd delays the upgrade 200 ms; three writes before → echoed in order */ });
test("devd closing the WebSocket ends the client connection and logs the reason", async () => {
  // fake devd closes 1011 "no ssh key is active for this session: run srv first"
  expect(logs).toContain(`ssh relay of ${ID} closed by devd: 1011 no ssh key is active for this session: run srv first`);
});
test("a socket path longer than macOS allows is refused before anything is created", () => {
  // sessionsDir nested so that <dir>/<id>/ssh-agent.sock is 104 bytes
  expect(() => relay.open(ID, devd.url)).toThrow(expect.objectContaining({ status: 409, code: "socket-path-too-long" }));
  expect(existsSync(relay.sockPath(ID))).toBe(false);
});
test("a stale socket file is replaced; a regular file at that path is refused and kept", () => { /* a socket left by a killed process → open succeeds; writeFileSync(path,"x") → 500 fs-failed, file still "x" */ });
test("close stops accepting and removes the socket; close of an unknown id is a no-op", async () => { /* … */ });
test("relayUrl maps http to ws and https to wss and keeps a base path", () => {
  expect(relayUrl("http://100.64.0.1:4300", "dev-mac-notes")).toBe("ws://100.64.0.1:4300/api/sessions/dev-mac-notes/ssh-agent");
  expect(relayUrl("https://devd.example/", "dev-mac-notes")).toBe("wss://devd.example/api/sessions/dev-mac-notes/ssh-agent");
});
```
- [ ] **Step 2: Run** `bun test listener/test/sshRelay.test.ts`. Expected: FAIL (module missing).
- [ ] **Step 3: Implement.**
  - `open`:
    - Check the path length with `Buffer.byteLength`. `lstat` the session dir, which must be a real directory.
    - At the socket path: a socket is unlinked (left by an earlier listener process); a missing path is fine; anything else refuses.
    - Then `Bun.listen({ unix, socket })` and `chmodSync(path, 0o600)`. Bun creates it with the umask; the 0700 dir already keeps others out.
  - Per connection:
    - `new WS(relayUrl(...), { headers: { authorization: `Bearer ${token}` } })` with `binaryType = "arraybuffer"`. Client bytes are queued until `open`.
    - WS frames go to the unix socket through `socketWriter`. On a `false` the socket is ended, the WS closed and the reason logged.
    - The WS `close`/`error` ends the unix socket and logs `ssh relay of <id> closed by devd: <code> <reason>`. The unix socket closing closes the WS.
- [ ] **Step 4: Run** the same command, then `bun run ci`. Expected: PASS.
- [ ] **Step 5: Commit**
```
git add listener/src/sshRelay.ts listener/test/sshRelay.test.ts
git commit -m "feat(listener): a per-session ssh-agent socket relayed to devd"
```

### Task 5: Listener — the relay follows the session; srv and its socket in the session env

**Files:**
- Modify: `listener/src/macSessions.ts` (constructor deps, `OWN_ENV`, `doStart`: `session.json` gains `devdUrl`, relay open with undo, env; `end`: relay close; new `restoreRelays`), `listener/src/main.ts`
- Test: `listener/test/macSessions.test.ts`

**Interfaces:**
- Consumes: `SshRelay`, `RELAY_SOCK` (Task 4).
- Produces:
```ts
// MacSessionHost constructor deps gain
relay: Pick<SshRelay, "open" | "close" | "sockPath">;
// MacSessionHost
restoreRelays(): { opened: string[]; skipped: { id: string; reason: string }[] };
// tmux env of every session gains SRV_AGENT_SOCK=<sessionsDir>/<id>/ssh-agent.sock; PATH = <repoRoot>/listener/session-bin:<session PATH>
```

- [ ] **Step 1: Write failing tests** (existing fixture of `macSessions.test.ts`: `req()`, `host`, `commandOf`, fake `run`; `relay` is a fake recording `open`/`close` and answering `sockPath` as the real join)
```ts
test("a start opens the session's ssh relay and gives the agent its socket and srv on PATH, leaving SSH_AUTH_SOCK alone", async () => {
  await host.start(req({ agent: "claude" }));
  expect(relayCalls).toEqual([["open", ID, "http://devd.test:4300"]]);
  const env = tmuxEnv(t); // the -e pairs of new-session
  expect(env.SRV_AGENT_SOCK).toBe(join(sessionsDir, ID, "ssh-agent.sock"));
  expect(env.PATH).toBe(`${join(repoRoot, "listener", "session-bin")}:${SESSION_PATH}`);
  expect(env).not.toHaveProperty("SSH_AUTH_SOCK");
  expect(JSON.parse(readFileSync(join(sessionsDir, ID, "session.json"), "utf8")).devdUrl).toBe("http://devd.test:4300");
});
test("a start that fails after the relay opened closes it", async () => { /* tmux new-session exits 1 → relayCalls ends with ["close", ID]; session dir gone */ });
test("a relay that cannot open refuses the start with its reason and rolls back", async () => {
  relayOpenError = new MacHostError(409, "socket-path-too-long", "…");
  await expect(host.start(req())).rejects.toMatchObject({ code: "socket-path-too-long" });
  expect(existsSync(join(wtRoot, "web-2"))).toBe(false);
});
test("end closes the relay before removing the session dir", async () => { /* order: close, then the dir is gone; also on the no-session.json path */ });
test("SRV_AGENT_SOCK from devd's env is refused", async () => { /* req({ env: { SRV_AGENT_SOCK: "x" } }) → 400 bad-request */ });
test("restoreRelays opens every recorded session and names the ones it skips", () => {
  // dirs: dev-a (session.json with devdUrl), dev-b (session.json without devdUrl), dev-c (unreadable session.json), notes (not a session id)
  expect(host.restoreRelays()).toEqual({ opened: ["dev-a"], skipped: [
    { id: "dev-b", reason: "started before srv was available on the Mac: srv needs a new session" },
    { id: "dev-c", reason: expect.stringContaining("is unreadable") },
  ] });
});
```
- [ ] **Step 2: Run** `bun test listener/test/macSessions.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.**
  - `doStart`:
    - `devdUrl` is written into `session.json`. `relay.open(req.id, req.devdUrl)` runs right after the session dir and its files exist, with `undos.push(() => relay.close(req.id))`.
    - `SRV_AGENT_SOCK` joins `OWN_ENV`. `SSH_AUTH_SOCK` is not set, so git over SSH keeps the owner's agent. Comment this; it settles Plan 1's "Plan 3 owns SSH_AUTH_SOCK" note.
  - `end`: `relay.close(id)` before each `rmSync(dir, …)`.
  - `restoreRelays`:
    - Look at the entries of `sessionsDir` that pass the session id check, then read `devdUrl` from their `session.json`. A failed `open` is skipped with its message.
    - It never asks tmux: a session dir exists from start to end, and a relay for a session whose tmux is gone is harmless.
  - `main.ts`: `new SshRelay({ sessionsDir: cfg.mac.sessionsDir, token: cfg.token })` is passed to `MacSessionHost`. Then `restoreRelays()` runs once before `Bun.serve`, with one log line for each opened id and each skip.
- [ ] **Step 4: Run** the same command, then `bun run ci`. Expected: PASS.
- [ ] **Step 5: Commit**
```
git add listener/src/macSessions.ts listener/src/main.ts listener/test/macSessions.test.ts
git commit -m "feat(listener): a Mac session gets its ssh-agent socket and srv on PATH, and keeps them across listener restarts"
```

### Task 6: srv on the Mac

**Files:**
- Create: `listener/session-bin/srv` (mode 0755)
- Modify: `image/srv`
- Test: `devd/test/srvScript.test.ts` (new tests appended; the spawn uses `process.env.SRV_TEST_BASH ?? "bash"`)

**Interfaces:**
- Consumes: `SESSION_SECRET_HEADER` value `x-devbox-session-secret` (Task 2), `SRV_AGENT_SOCK` (Task 5).
- Produces: `listener/session-bin/srv`, the whole file:
```sh
#!/bin/sh
# A Mac session's srv is the container's: one CLI and one approval flow. /bin/bash pins the shell, image/srv is 3.2-safe.
exec /bin/bash "$(dirname "$0")/../../image/srv" "$@"
```

- [ ] **Step 1: Write failing tests** (the fake devd of this file gains the 202 flow: `POST /api/ssh-approvals` → 202 `{id}`, `GET /api/ssh-approvals/:id` → `{status:"approved"}`, `POST /:id/activate` → `{agentSock}`, recording each request's headers)
```ts
test("with DEVBOX_SESSION_SECRET every session call carries it next to the session id", async () => {
  const r = await runSrv(["shop", "--why", "deploy", "root@host.test"], { DEVD_URL: d.url, DEVD_SESSION_ID: "dev-mac-notes", DEVBOX_SESSION_SECRET: "s3", SRV_AGENT_SOCK: sock, PATH: fakeSsh + ":" + process.env.PATH });
  expect(r.code).toBe(0);
  for (const h of d.headers.filter((x) => x.path !== "/api/ssh-approvals/" + ID)) {
    expect([h["x-devbox-session"], h["x-devbox-session-secret"]]).toEqual(["dev-mac-notes", "s3"]);
  }
});
test("without it (a container) no secret header is sent", async () => { /* every recorded request has no x-devbox-session-secret */ });
test("a request with no target and no ssh arguments ends with the connect hint", async () => {
  // srv shop --why x → exit 0, stdout ends with `Now connect: SSH_AUTH_SOCK=${sock} ssh user@host`
});
test("the Mac wrapper runs the same script", async () => { /* spawn listener/session-bin/srv directly → same exit code and output as bash image/srv */ });
```
- [ ] **Step 2: Run** `bun test devd/test/srvScript.test.ts`. Expected: the new tests FAIL.
- [ ] **Step 3: Implement** in `image/srv`.
  - `session_hdr=(-H "x-devbox-session: $SESSION")`, then `[ -n "${DEVBOX_SESSION_SECRET:-}" ] && session_hdr+=(-H "x-devbox-session-secret: $DEVBOX_SESSION_SECRET")`. Every curl that sent `-H "x-devbox-session: $SESSION"` sends `"${session_hdr[@]}"` instead. The array is never empty, which matters on bash 3.2 under `set -u`.
  - `exec_args=(${args[@]+"${args[@]}"})`: an empty array is "unbound" under `set -u` in bash 3.2.
  - The `SRV_AGENT_SOCK` comment says a Mac session sets it to its relay socket.
  - Nothing else changes: same copy, same flow.
- [ ] **Step 4: Run** `bun test devd/test/srvScript.test.ts`, then `bun run ci`. Expected: PASS.
- [ ] **Step 5: Run on a Mac (not xcodebuild; plain bun): `SRV_TEST_BASH=/bin/bash bun test devd/test/srvScript.test.ts`.** Expected: PASS under bash 3.2. Also `command -v jq curl` in a login shell prints two paths (`srv` needs both). Record both results in the task report.
- [ ] **Step 6: Commit**
```
git add image/srv listener/session-bin/srv devd/test/srvScript.test.ts
git commit -m "feat(srv): one srv for containers and Mac sessions, sending the Mac session's secret"
```

### Task 7: Docs and end-to-end check

**Files:**
- Modify: `docs/mac.md` (section 7 "SSH approvals": a paragraph on Mac sessions; section 8: a "srv" paragraph), `listener/README.md` (one line: the listener dials devd's `/api/sessions/<id>/ssh-agent` for each Mac session's socket)
- Test: none (manual check below)

**Interfaces:**
- Consumes: everything above.
- Produces: docs only.

- [ ] **Step 1: Write the docs.**
  - Section 7:
    - A Mac session's requests are approved in the Mac dialog, on the iPhone or in the dashboard. The Mac app's Approve button, and any approve call from the Mac's own addresses (the IP in `DEVD_LISTENER_URL` plus `DEVD_MAC_ADDRS`), get 403. A dashboard opened on the Mac over the tailnet counts as the Mac; over the Cloudflare tunnel it does not.
    - Scope grants do not cover Mac sessions.
    - The guard stops accidental self-approval, not a determined agent (the Mac is trusted, spec).
  - Section 8:
    - `srv` works in Mac sessions. The key stays on the VPS. The session's socket is `$SRV_AGENT_SOCK` (`~/.devbox/sessions/<id>/ssh-agent.sock`), and `SSH_AUTH_SOCK` stays yours, so git over SSH is unchanged.
    - For plain `ssh` after a grant: `SSH_AUTH_SOCK=$SRV_AGENT_SOCK ssh …`.
    - Sessions started before this release have no socket: start a new one.
    - Production DB access is not available for Mac sessions.
- [ ] **Step 2: End-to-end check with devd deployed and the listener restarted (record evidence: command output, screenshots of the refusal)**
  1. Start a Claude Mac session. `ls -l ~/.devbox/sessions/<id>/ssh-agent.sock` shows `srw-------`. In the session, `echo $SSH_AUTH_SOCK` shows the owner's agent, and `git ls-remote` on an SSH remote still works.
  2. In the session: `srv` lists keys. `srv "<key>" --why "e2e" <server> true` waits for approval.
  3. Approve that request in the Mac app: the refusal text appears and the request stays pending. Also `curl -s -X POST -H 'content-type: application/json' -d '{"grantMinutes":0}' "$DEVD_URL/api/ssh-approvals/<id>/approve"` from the Mac answers 403 `mac-self-approval`. Approve in the Mac dialog: the ssh command runs on the server.
  4. Run a second `srv` and approve it on the iPhone: it works.
  5. `launchctl kickstart -k gui/$(id -u)/<listener label>`. The socket is back, and `SSH_AUTH_SOCK=$SRV_AGENT_SOCK ssh-add -l` lists the granted key while its grant lives.
  6. Revoke the grant in the dashboard: `SSH_AUTH_SOCK=$SRV_AGENT_SOCK ssh-add -l` now fails.
  7. End the session. The Mac socket and `~/.devbox/sessions/<id>` are gone, and on the VPS `<controlRoot>/<id>` is gone.
  8. A VPS session's `srv` still works, and its request is still approvable from the Mac app.
- [ ] **Step 3: Commit**
```
git add docs/mac.md listener/README.md
git commit -m "docs: srv and approvals for Mac sessions"
```

## Self-review

**Spec coverage (Plan-3 requirement → task)**
- "devd still runs the per-session ssh-agent on the VPS; approval flow unchanged" → 2 (control dir for Mac rows), 3 (route to that socket); the flow and `sshAgent.ts` are untouched.
- "per-session unix socket on the Mac `~/.devbox/sessions/<id>/ssh-agent.sock`, 0600" → 4, 5
- "relays the ssh-agent protocol over an authenticated WebSocket to devd, which connects it to the session's VPS socket" → 3, 4
- "Private keys never leave the VPS" → 3 (bytes only), Global Constraints
- "A Mac srv script (same CLI as image/srv) on the session's PATH, calling devd with the per-session secret" → 6 (script, wrapper), 5 (PATH), 2 (devd checks it)
- "Mac-session requests: devd refuses approve calls from the Mac's own tailnet IP; the Mac-side approval goes through the listener dialog; iPhone and dashboard approve as today" → 1 (the dialog path already exists in `api.ts` via `d.listener.sshApproval` and is pinned by a test)
- Anti-goal "an agent on the Mac can approve its own srv (or any other) request" → 1 (SSH, operations, production SQL, scope grants)
- Anti-goal "a private SSH key … ends up on the Mac's disk" → 3, 4 (no key material on the Mac)
- Anti-goal "VPS sessions change behaviour" → VPS-row tests in 1, 2, 3, 6
- Owner decisions "srv yes, prod DB no" → 1 (prod DB routes refuse Mac sessions); "the Mac reaches the srv target servers directly" → no jump host; plain ssh from the Mac
- Trust level ("stops accidental self-approval, not a determined agent") → docs in 7
- Order of delivery "srv relay + approval guard" → this plan; account switch stays in Plan 4

**Spec gaps or wrong assumptions found in the code**
- Spec step 4 of Start sets `SSH_AUTH_SOCK` = the relay socket. That would cut git over SSH off from the owner's agent; Plan 1 already noted owner-credential git needs it. The plan sets `SRV_AGENT_SOCK` instead, which `image/srv` already reads. `srv` itself exports `SSH_AUTH_SOCK` for the ssh it runs.
- The approve guard alone would leave three self-approval paths open:
  - operations (`/api/operations/:id/approve`) and production SQL (`/api/prod-db/writes/:id/approve`), which Mac sessions can propose;
  - scope grants, which anyone on the Mac can create and which would skip the per-request approval.
  Task 1 covers all three.
- Plan 1 did not gate the production DB routes for Mac sessions, although the owner decided "prod DB no". Task 1 does.
- `x-devbox-session` is not proof of a session. Without Task 2 a VPS container could create and activate srv requests in a Mac session's name.
- Mac rows had no control dir, so `sshAgents.activate` would have failed (`ssh-agent -a` needs its directory). Task 2 adds it.
- Bun sockets write partially without buffering; the relay needs `socketWriter` on both sides.
- `image/srv` breaks on macOS `/bin/bash` 3.2 when no ssh arguments are given (empty array under `set -u`).
- Not covered: requests created from the Mac without any `x-devbox-session` header (an agent deliberately omitting it) are not attributed to a Mac session, so they can be approved from the Mac. This is the "determined agent" case the owner accepted. `GET /api/ssh-approvals/:id` stays unauthenticated (an unguessable id, as today).

**Decisions (owner may disagree)**
- `SSH_AUTH_SOCK` is left as the owner's; `srv` uses `SRV_AGENT_SOCK`. Plain ssh with a granted key needs `SSH_AUTH_SOCK=$SRV_AGENT_SOCK`.
- The relay authenticates with the listener token, not the per-session secret, plus `macTrusted`. Nothing new is secret on the Mac's disk; `session.json` records only `devdUrl` so relays come back after a listener restart. The relay needs the vault unlocked, as every srv activation already does.
- The Mac's addresses are the IP in `DEVD_LISTENER_URL` plus the new optional `DEVD_MAC_ADDRS`. When they cannot be determined (a hostname URL, a bad entry), a Mac session's requests are refused from every address except the Mac dialog. This fails closed and says why.
- The guard covers approve routes only. Deny, reject and revoke from the Mac stay allowed, because refusing is always safe.
- Scope grants never cover Mac sessions; every Mac `srv` without its own live grant asks.
- Production DB routes answer 409 `mac-session` for Mac sessions.
- One `srv` for both hosts: `image/srv` is made bash-3.2-safe, and a two-line wrapper pins `/bin/bash` on the Mac. No macOS copy of the script.
- The secret is required on create and activate. The key-name listing stays on `sessionGate`.
- No Mac app change. Its Approve button shows devd's 403 text (`SshApprovalsStore.approve` throws, and the screen shows non-409 errors).
- Mac sessions started before this release get no relay; `srv` there says the socket is missing. Start a new session.
- Up to 8 concurrent relay connections per session; 1 MiB of pending bytes per direction (ssh-agent messages are at most 256 KiB).
