import { expect, spyOn, test } from "bun:test";
import type { MacSwitchRequest, MacSwitchResult } from "../../shared/macHost";
import { MacSwitchUnknownError, switchAccount, type MacSwitchOps, type SwitchAccountDeps } from "../src/accountSwitch";
import { macClaudeMcpConfig } from "../src/claudeSetup";
import { ACCOUNT_POOL_DEFAULTS } from "../src/config";
import { insertAccount, insertLease, insertSession, leaseHistory, openDb, upsertAccountUsage, type SessionRow } from "../src/db";
import { ListenerError, type ListenerClient } from "../src/listener";
import { MacHost, MacOfflineError, MacUnavailableError } from "../src/macHost";
import { macOtelResourceAttributes } from "../src/sessions";

const NOW = 1_800_000_000_000;
const HOUR = 3600_000;
const SID = "11111111-2222-4333-8444-555555555555";
const MAC: SessionRow = {
  id: "dev-mac-notes", folder: "mac", project: "mac", repo: "notes", container: "", port_base: -1, status: "running", solo: 0,
  created_at: 0, last_active_at: 0, important: 0, agent: "claude", host: "mac", runtime: "tmux", branch: "session/notes-1",
};

/** The Mac's switch, recorded as [session id, account id, account label]. */
class FakeMacSwitch implements MacSwitchOps {
  calls: [string, string, string][] = [];
  answer: MacSwitchResult = { outcome: "restarted", conversationId: SID };
  error: Error | null = null;
  /** Thrown by requireReady: the Mac is known offline, not configured, or the vault is locked. */
  notReady: Error | null = null;
  /** Runs inside the switch, before it answers. */
  during: (() => Promise<void> | void) | null = null;
  requireReady(): void { if (this.notReady) throw this.notReady; }
  async switchAccount(s: SessionRow, accountId: string, accountLabel: string): Promise<MacSwitchResult> {
    this.calls.push([s.id, accountId, accountLabel]);
    await this.during?.();
    if (this.error) throw this.error;
    return this.answer;
  }
}

/** acc1 is the less loaded one, so the automatic choice picks it. */
function setup(row: SessionRow = MAC) {
  const db = openDb(":memory:");
  insertAccount(db, { id: "acc1", label: "First", disabled: 0, quarantined_at: null, added_at: 1 });
  insertAccount(db, { id: "acc2", label: "Second", disabled: 0, quarantined_at: null, added_at: 2 });
  for (const [id, pct] of [["acc1", 20], ["acc2", 50]] as const) {
    upsertAccountUsage(db, { account_id: id, five_hour_pct: pct, five_hour_resets_at: NOW + HOUR, seven_day_pct: 10,
      seven_day_resets_at: NOW + 10 * HOUR, limits_json: null, fetched_at: NOW, error: null });
  }
  insertSession(db, row);
  insertLease(db, { account_id: "acc1", client: "mac", session_id: row.id, label: "mac/notes", created_at: NOW - 1000, released_at: null });
  const mac = new FakeMacSwitch();
  const exec: string[][] = [];
  const deps: SwitchAccountDeps = {
    db, mac, settings: () => ACCOUNT_POOL_DEFAULTS, now: () => NOW, inFlight: new Set(), sleep: async () => {},
    // A Mac session has no container: anything reaching docker is a bug.
    exec: async (_c, cmd) => { exec.push(cmd); throw new Error("a Mac session must not reach docker"); },
    ensureProfile: async () => { throw new Error("a Mac session must not attach a container profile"); },
  };
  return { db, mac, deps, exec };
}

test("a Mac Claude session switches through the listener and moves its mac lease to the new account", async () => {
  const { db, mac, deps, exec } = setup();
  mac.answer = { outcome: "restarted", conversationId: SID };
  expect(await switchAccount(deps, MAC.id, "acc2")).toMatchObject({ status: "switched", accountId: "acc2", panes: [{ target: MAC.id, outcome: "restarted" }] });
  expect(mac.calls).toEqual([[MAC.id, "acc2", "Second"]]);
  const history = leaseHistory(db, "mac", MAC.id);
  expect(history[0]).toMatchObject({ account_id: "acc2", released_at: null, label: "mac/notes", created_at: NOW });
  expect(history[1]).toMatchObject({ account_id: "acc1", released_at: NOW });
  expect(leaseHistory(db, "devbox", MAC.id)).toEqual([]);
  expect(exec).toEqual([]);
  expect(deps.inFlight.size).toBe(0);
});

test("a listener refusal leaves the lease as it was and reaches the caller", async () => {
  const { db, mac, deps } = setup();
  mac.error = new ListenerError(409, "Claude is busy; switch when it is idle", "agent-busy", undefined, "acc1");
  await expect(switchAccount(deps, MAC.id, "acc2")).rejects.toMatchObject({ code: "agent-busy", status: 409 });
  expect(leaseHistory(db, "mac", MAC.id)).toHaveLength(1);
  expect(leaseHistory(db, "mac", MAC.id)[0]).toMatchObject({ account_id: "acc1", released_at: null });
  expect(deps.inFlight.size).toBe(0);
  // A refusal that names the account the lease already has changes nothing either.
  mac.error = new ListenerError(409, "Claude exited, but its exit banner did not name conversation", "unknown-session", undefined, "acc1");
  await expect(switchAccount(deps, MAC.id, "acc2")).rejects.toMatchObject({ code: "unknown-session" });
  expect(leaseHistory(db, "mac", MAC.id)).toHaveLength(1);
});

const leases = (db: ReturnType<typeof setup>["db"]) => leaseHistory(db, "mac", MAC.id).map((l) => [l.account_id, l.released_at]);

test("a failed switch moves the lease to the account the listener's session record names, and still reaches the caller", async () => {
  // set-environment after the respawn, a capture while waiting for the return, or a pane probe after the relaunch.
  for (const [status, code] of [[500, "tmux-failed"], [500, "did-not-return"], [502, "probe-failed"]] as const) {
    const { db, mac, deps } = setup();
    mac.error = new ListenerError(status, "after the relaunch", code, undefined, "acc2");
    await expect(switchAccount(deps, MAC.id, "acc2")).rejects.toBe(mac.error);
    expect(leases(db)).toEqual([["acc2", null], ["acc1", NOW]]);
  }
  // The same code before /exit names the old account: the lease stays.
  const before = setup();
  before.mac.error = new ListenerError(500, "capture-pane failed", "tmux-failed", undefined, "acc1");
  await expect(switchAccount(before.deps, MAC.id, "acc2")).rejects.toMatchObject({ code: "tmux-failed" });
  expect(leases(before.db)).toEqual([["acc1", null]]);
  // No record of the session on the Mac: nothing to follow.
  const none = setup();
  none.mac.error = new ListenerError(404, "no session", "no-session");
  await expect(switchAccount(none.deps, MAC.id, "acc2")).rejects.toMatchObject({ code: "no-session" });
  expect(leases(none.db)).toEqual([["acc1", null]]);
});

test("an account the pool does not know is logged and leaves the lease; the listener's error still reaches the caller", async () => {
  const { db, mac, deps } = setup();
  const logged = spyOn(console, "error").mockImplementation(() => {});
  try {
    mac.error = new ListenerError(500, "after the relaunch", "did-not-return", undefined, "acc9");
    await expect(switchAccount(deps, MAC.id, "acc2")).rejects.toBe(mac.error);
    expect(logged.mock.calls.map((c) => String(c[0]))).toEqual([
      `mac switch of ${MAC.id}: the listener says the session runs on account "acc9", which is no pool account; the lease stays on acc1`]);
  } finally { logged.mockRestore(); }
  expect(leases(db)).toEqual([["acc1", null]]);
});

test("a listener error that names no account is logged with its code, unless the listener leaves it out on purpose", async () => {
  const { db, mac, deps } = setup();
  const logged = spyOn(console, "error").mockImplementation(() => {});
  try {
    // Another start, end or switch owns the session's record, or the Mac has no session: no account by design.
    for (const code of ["start-in-progress", "end-in-progress", "switch-in-progress", "no-session"]) {
      mac.error = new ListenerError(409, "refused", code);
      await expect(switchAccount(deps, MAC.id, "acc2")).rejects.toBe(mac.error);
    }
    expect(logged.mock.calls).toEqual([]);
    mac.error = new ListenerError(500, "the session's recorded account could not be read", "tmux-failed");
    await expect(switchAccount(deps, MAC.id, "acc2")).rejects.toBe(mac.error);
    expect(logged.mock.calls.map((c) => String(c[0]))).toEqual([
      `mac switch of ${MAC.id}: the listener's tmux-failed names no account the session runs on; the lease stays on acc1`]);
  } finally { logged.mockRestore(); }
  expect(leases(db)).toEqual([["acc1", null]]);
});

test("a lease write that fails while a failed switch is recorded is logged and never hides the listener's error", async () => {
  const { db, mac, deps } = setup();
  mac.error = new ListenerError(500, "after the relaunch", "did-not-return", undefined, "acc2");
  // The lease history was read before the switch; the write after it fails.
  mac.during = () => { db.run("DROP TABLE account_leases"); };
  const logged = spyOn(console, "error").mockImplementation(() => {});
  try {
    await expect(switchAccount(deps, MAC.id, "acc2")).rejects.toBe(mac.error);
    expect(logged.mock.calls.map((c) => String(c[0]))).toEqual([
      expect.stringMatching(new RegExp(`^mac switch of ${MAC.id}: recording account acc2 from the listener's did-not-return failed: .*account_leases`))]);
  } finally { logged.mockRestore(); }
});

test("a Mac that does not answer the switch request is switch-outcome-unknown; one known offline before it is mac-offline", async () => {
  const { db, mac, deps } = setup();
  mac.error = new MacOfflineError("The operation timed out.");
  const err = await switchAccount(deps, MAC.id, "acc2").catch((e) => e);
  expect(err).toBeInstanceOf(MacSwitchUnknownError);
  expect(err).toMatchObject({ status: 504, code: "switch-outcome-unknown",
    message: "the Mac did not answer the switch; whether Claude was relaunched on Second is unknown; look at the Terminal tab; switching to Second again records the account it runs on" });
  expect(leases(db)).toEqual([["acc1", null]]);
  expect(mac.calls).toHaveLength(1);

  mac.notReady = new MacOfflineError("connect refused");
  await expect(switchAccount(deps, MAC.id, "acc2")).rejects.toMatchObject({ code: "mac-offline", message: "the Mac is offline: connect refused" });
  expect(mac.calls).toHaveLength(1);
  expect(leases(db)).toEqual([["acc1", null]]);
});

test("a second concurrent switch of a Mac session is in-progress and never reaches the Mac", async () => {
  const { mac, deps } = setup();
  let release!: () => void;
  mac.during = () => new Promise<void>((r) => { release = r; });
  const first = switchAccount(deps, MAC.id, "acc2");
  expect(await switchAccount(deps, MAC.id, "acc2")).toEqual({ status: "in-progress" });
  expect(mac.calls).toEqual([[MAC.id, "acc2", "Second"]]);
  release();
  expect(await first).toMatchObject({ status: "switched" });
});

test("already on the account with the lease agreeing is unchanged; a lease that disagrees is fixed", async () => {
  const agreeing = setup();
  insertLease(agreeing.db, { account_id: "acc2", client: "mac", session_id: MAC.id, label: "mac/notes", created_at: NOW - 500, released_at: null });
  agreeing.mac.answer = { outcome: "already-on-account", conversationId: SID };
  expect(await switchAccount(agreeing.deps, MAC.id, "acc2")).toEqual({ status: "unchanged", accountId: "acc2", label: "Second" });
  expect(agreeing.mac.calls).toEqual([[MAC.id, "acc2", "Second"]]);
  expect(leaseHistory(agreeing.db, "mac", MAC.id)).toHaveLength(2);

  const stale = setup();
  stale.mac.answer = { outcome: "already-on-account", conversationId: SID };
  expect(await switchAccount(stale.deps, MAC.id, "acc2")).toEqual({
    status: "switched", accountId: "acc2", label: "Second", exhausted: false, panes: [{ target: MAC.id, outcome: "already-on-account" }],
  });
  expect(leaseHistory(stale.db, "mac", MAC.id).map((l) => [l.account_id, l.released_at])).toEqual([["acc2", null], ["acc1", NOW]]);
});

test("a Mac Codex session is wrong-agent and a stopped one not-running; the Mac is never asked", async () => {
  const codex = setup({ ...MAC, agent: "codex" });
  expect(await switchAccount(codex.deps, MAC.id, "acc2")).toEqual({ status: "wrong-agent" });
  expect(codex.mac.calls).toEqual([]);
  const stopped = setup({ ...MAC, status: "stopped" });
  expect(await switchAccount(stopped.deps, MAC.id, "acc2")).toEqual({ status: "not-running" });
  expect(stopped.mac.calls).toEqual([]);
  expect(leaseHistory(stopped.db, "mac", MAC.id)).toHaveLength(1);
});

test("an unknown target account is refused before the Mac is asked", async () => {
  const { mac, deps } = setup();
  expect(await switchAccount(deps, MAC.id, "acc9")).toEqual({ status: "invalid-account" });
  expect(mac.calls).toEqual([]);
});

test("the automatic choice reads the mac lease history, not devbox's", async () => {
  // acc1 is the best and the mac lease already names it: with devbox's (empty) history the current account would be
  // unknown and the already-on-account answer would write a new lease.
  const { db, mac, deps } = setup();
  mac.answer = { outcome: "already-on-account", conversationId: SID };
  expect(await switchAccount(deps, MAC.id)).toEqual({ status: "unchanged", accountId: "acc1", label: "First" });
  expect(mac.calls).toEqual([[MAC.id, "acc1", "First"]]);
  expect(leaseHistory(db, "mac", MAC.id)).toHaveLength(1);
});

test("without Mac sessions configured a Mac row is refused with the reason", async () => {
  const { db, deps } = setup();
  await expect(switchAccount({ ...deps, mac: undefined }, MAC.id, "acc2")).rejects.toMatchObject({
    code: "mac-unavailable", message: "Mac sessions are not configured: set DEVD_MAC_URL",
  });
  expect(leaseHistory(db, "mac", MAC.id)).toHaveLength(1);
});

test("an answer with an outcome devd does not know, or no object at all, records nothing", async () => {
  const { db, mac, deps } = setup();
  mac.answer = { outcome: "resumed", conversationId: SID } as unknown as MacSwitchResult;
  await expect(switchAccount(deps, MAC.id, "acc2")).rejects.toThrow(
    `the Mac answered the switch with an unknown outcome: {"outcome":"resumed","conversationId":"${SID}"}; the account was not recorded`);
  for (const answer of [null, "restarted"]) {
    mac.answer = answer as unknown as MacSwitchResult;
    await expect(switchAccount(deps, MAC.id, "acc2")).rejects.toThrow(
      `the Mac answered the switch with an unknown outcome: ${JSON.stringify(answer)}; the account was not recorded`);
  }
  expect(leaseHistory(db, "mac", MAC.id)).toHaveLength(1);
});

const SERVERS = { docs: { command: "npx", args: ["docs-server"], startup_timeout_sec: 30 } };

function macHost(o: { vaultReady?: boolean; servers?: Record<string, unknown> } = {}) {
  const sent: unknown[][] = [];
  const listener = {
    macSwitchAccount: async (id: string, req: MacSwitchRequest) => { sent.push(["macSwitchAccount", id, req]); return { outcome: "restarted", conversationId: SID }; },
  } as unknown as ListenerClient;
  const host = new MacHost({
    db: openDb(":memory:"), listener, devdUrl: "http://100.64.0.1:7711", listenerConfigured: () => true,
    vaultReady: () => o.vaultReady ?? true, mcpServers: () => o.servers ?? SERVERS,
    claudeLease: () => ({ accountId: "acc1", label: "First" }), codexSelect: () => ({ accountId: "cx1", label: "cx1" }),
    log: (...a) => sent.push(["log", ...a]),
  });
  return { host, sent };
}

test("MacHost.switchAccount sends the session's env with the new account label and the vault's MCP config; a locked vault asks nothing", async () => {
  const { host, sent } = macHost();
  expect(await host.switchAccount(MAC, "acc2", "Second")).toEqual({ outcome: "restarted", conversationId: SID });
  expect(sent[0]).toEqual(["macSwitchAccount", MAC.id, {
    accountId: "acc2",
    env: expect.objectContaining({ OTEL_RESOURCE_ATTRIBUTES: macOtelResourceAttributes(MAC.id, "mac", "notes", "Second"), OTEL_EXPORTER_OTLP_ENDPOINT: "http://100.64.0.1:7711" }),
    claude: { mcpConfig: macClaudeMcpConfig(SERVERS), denyTools: [] },
  }]);
  // The same env and Claude config a start of this session on acc2 would send.
  const start = host.startRequest({ id: MAC.id, project: "mac", repo: "notes", repoPath: "/r", worktreeName: "notes-1", branch: "session/notes-1",
    agent: "claude", accountId: "acc2", accountLabel: "Second", secret: "s" });
  expect((sent[0]![2] as MacSwitchRequest).env).toEqual(start.env);
  expect((sent[0]![2] as MacSwitchRequest).claude).toEqual(start.claude!);

  const locked = macHost({ vaultReady: false });
  await expect(locked.host.switchAccount(MAC, "acc2", "Second")).rejects.toBeInstanceOf(MacUnavailableError);
  await expect(locked.host.switchAccount(MAC, "acc2", "Second")).rejects.toMatchObject({ message: "the vault is locked: unlock it first" });
  expect(locked.sent).toEqual([]);
});

test("MacHost.switchAccount leaves out vault servers that run from a container path and logs them on the session", async () => {
  const { host, sent } = macHost({ servers: { ...SERVERS, "team-docs": { command: "node", args: ["/opt/devbox-tools/docs-mcp/server.mjs"] } } });
  await host.switchAccount(MAC, "acc2", "Second");
  expect(sent[0]).toEqual(["log", MAC.id, "mac-mcp-container-only", { names: ["team-docs"] }]);
  expect((sent[1]![2] as MacSwitchRequest).claude).toEqual({ mcpConfig: macClaudeMcpConfig(SERVERS), denyTools: [] });
});

test("MacHost.switchAccount: a network failure is MacOfflineError, a listener refusal passes through", async () => {
  const { host } = macHost();
  const listener = (host as unknown as { d: { listener: Record<string, unknown> } }).d.listener;
  listener.macSwitchAccount = async () => { throw new Error("The operation timed out."); };
  await expect(host.switchAccount(MAC, "acc2", "Second")).rejects.toMatchObject({ code: "mac-offline", message: "the Mac is offline: The operation timed out." });
  const refusal = new ListenerError(409, "busy", "agent-busy", undefined, "acc1");
  listener.macSwitchAccount = async () => { throw refusal; };
  await expect(host.switchAccount(MAC, "acc2", "Second")).rejects.toBe(refusal);
});
