import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BridgeCommand } from "../../image/agent-bridge/src/protocol";
import type { BridgeEvent, Capabilities } from "../../shared/thread";
import { AgentNotConnected, CommandFailed, CommandTimeout } from "../src/bridgeLink";
import { ChatAutoSwitch } from "../src/chatAutoSwitch";
import { ChatSwitch, UNCONFIRMED_HOLD_MS } from "../src/chatSwitch";
import type { CodexAccountView } from "../src/codexAccounts";
import { ACCOUNT_POOL_DEFAULTS, type AccountPoolSettings } from "../src/config";
import { insertAccount, insertLease, insertSession, leaseHistory, openDb, saveUnconfirmedSwitch, upsertAccountUsage, type AccountUsageRow, type SessionRow } from "../src/db";
import { ThreadStore } from "../src/threadStore";

const NOW = 1_800_000_000_000;
const HOUR = 3_600_000;
const MIN = 60_000;
const CLAUDE_CAPS: Capabilities = { resume: true, injectItems: false, liveModelSwitch: true, questions: true, images: true, backgroundVisibility: true };
const CODEX_CAPS: Capabilities = { resume: true, injectItems: true, liveModelSwitch: true, questions: true, images: true, backgroundVisibility: false };

const cleanups: (() => void)[] = [];
afterEach(() => { while (cleanups.length) cleanups.pop()!(); });

const CHAT: SessionRow = {
  id: "dev-a-chat", folder: "acme", project: "a", repo: "chat", container: "dev-a-chat",
  port_base: 40100, status: "running", solo: 0, created_at: 0, last_active_at: 0, important: 0, agent: "claude", runtime: "chat",
};

const usage = (id: string, five: number, over: Partial<AccountUsageRow> = {}): AccountUsageRow => ({
  account_id: id, five_hour_pct: five, five_hour_resets_at: NOW + HOUR, seven_day_pct: 10, seven_day_resets_at: NOW + 10 * HOUR,
  limits_json: null, fetched_at: NOW, error: null, ...over,
});

const codexAccount = (id: string, limitReached: string | null = null): CodexAccountView => ({
  id, label: id, isDefault: id === "default", disabled: false, sharedUsageWith: [],
  usage: { state: "ok", planType: "pro", windows: [{ usedPct: limitReached ? 100 : 10, resetsAt: NOW + HOUR } as never], credits: null, limitReached, fetchedAt: NOW, error: null },
});

function setup(o: { agent?: SessionRow["agent"]; codex?: CodexAccountView[]; codexMounted?: (container: string, accountId: string) => Promise<boolean> } = {}) {
  const db = openDb(":memory:");
  insertSession(db, { ...CHAT, agent: o.agent ?? "claude" });
  for (const [i, id] of ["primary", "backup", "full"].entries()) insertAccount(db, { id, label: id, disabled: 0, quarantined_at: null, added_at: i });
  upsertAccountUsage(db, usage("primary", 30));
  upsertAccountUsage(db, usage("backup", 10));
  upsertAccountUsage(db, usage("full", 99));
  insertLease(db, { account_id: "primary", client: "devbox", session_id: CHAT.id, label: "a/chat", created_at: NOW - HOUR, released_at: null });

  const dir = mkdtempSync(join(tmpdir(), "chat-auto-switch-"));
  const store = ThreadStore.open(dir, CHAT.id);
  cleanups.push(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });

  const sent: BridgeCommand[] = [];
  const switchIds: string[] = [];
  let onSend: (cmd: BridgeCommand) => void | Promise<void> = () => {};
  let connected = true;
  let now = NOW;
  let pool: AccountPoolSettings = ACCOUNT_POOL_DEFAULTS;
  const codex = o.codex ?? [codexAccount("default"), codexAccount("c-two")];
  const sw = new ChatSwitch({
    db,
    links: {
      send: async (_id, cmd) => {
        if (cmd.kind === "switchTarget") { if (cmd.switchId) switchIds.push(cmd.switchId); delete cmd.switchId; }
        sent.push(cmd);
        await onSend(cmd);
      },
      handshaken: () => connected,
    },
    threads: () => store,
    claudePool: () => pool,
    codexAccounts: { list: () => ({ accounts: codex }), select: () => ({ accountId: "c-two", label: "c-two" }) },
    proxyInputs: async () => ({}),
    codexAccountMounted: o.codexMounted,
    // A confirmed manual account switch (the composer), as index.ts wires it.
    onUserAccount: (id, harness, account) => auto.userChose(id, harness, account),
    now: () => now,
    log: () => {},
  });
  const logs: string[] = [];
  const auto = new ChatAutoSwitch({
    db, switcher: sw, threads: () => store, claudePool: () => pool,
    codexAccounts: { list: () => ({ accounts: codex, preferredAccountId: null }) },
    connected: () => connected, now: () => now, log: (m) => logs.push(m),
  });
  const feed = (events: BridgeEvent[]) => {
    for (const event of events) {
      const e = { seq: store.lastSeq() + 1, ts: now, event };
      store.apply(e);
      sw.onEvent(CHAT.id, e);
      auto.onEvent(CHAT.id, e);
    }
  };
  const notices = () => store.snapshot().items.filter((i) => i.kind === "notice").map((i) => i.text);
  const activeLease = () => leaseHistory(db, "devbox", CHAT.id).filter((l) => l.released_at === null).map((l) => l.account_id);
  const events = () => (db.query("SELECT data FROM events WHERE type='chat-auto-switch' ORDER BY id").all() as { data: string }[]).map((r) => JSON.parse(r.data));
  return {
    db, store, sent, switchIds, feed, auto, sw, notices, activeLease, events, logs, codex,
    setOnSend: (f: (cmd: BridgeCommand) => void | Promise<void>) => { onSend = f; },
    setConnected: (c: boolean) => { connected = c; },
    setNow: (t: number) => { now = t; },
    setPool: (p: Partial<AccountPoolSettings>) => { pool = { ...ACCOUNT_POOL_DEFAULTS, ...p }; },
  };
}

/** One completed Claude turn on `primary`. */
function claudeTurn(t: ReturnType<typeof setup>, runId = "r1") {
  t.feed([
    { type: "run.queued", runId, text: "Fix the login bug", attachments: [] },
    { type: "run.started", runId, origin: "user", nativeThreadId: null, model: null },
    { type: "thread.native", harness: "claude", nativeThreadId: "t-claude", account: "primary", model: "claude-opus-5-5", caps: CLAUDE_CAPS },
    { type: "message.final", runId, itemId: `m-${runId}`, role: "assistant", text: "Fixed it" },
    { type: "run.completed", runId, nativeThreadId: "t-claude", usage: null, costUsd: null },
  ]);
}

const flush = () => new Promise((r) => setTimeout(r, 0));
const switchedTo = (t: ReturnType<typeof setup>) => t.sent.map((c) => (c.kind === "switchTarget" ? c.target.account : c.kind));

test("an idle session whose account crossed the threshold moves on the poller's tick, with one notice saying why", async () => {
  const t = setup();
  claudeTurn(t);
  await flush();
  expect(t.sent).toEqual([]);
  upsertAccountUsage(t.db, usage("primary", 95));
  await t.auto.sweep([CHAT.id]);
  expect(switchedTo(t)).toEqual(["backup"]);
  expect(t.activeLease()).toEqual(["backup"]);
  expect(t.notices()).toEqual(["Account switched automatically: primary → backup (primary at 95% of the 5-hour limit) · resumed"]);
  expect(t.events()).toEqual([{ outcome: "switched", harness: "claude", from: "primary", to: "backup", cause: "primary at 95% of the 5-hour limit", rateLimited: false }]);
  // Settled on an account under the threshold: further ticks leave it there.
  await t.auto.sweep([CHAT.id]);
  expect(t.sent.length).toBe(1);
});

test("the end of a run is a trigger too: an account that crossed the threshold during the turn moves after it", async () => {
  const t = setup();
  t.feed([{ type: "run.queued", runId: "r1", text: "x", attachments: [] }, { type: "run.started", runId: "r1", origin: "user", nativeThreadId: null, model: null },
    { type: "thread.native", harness: "claude", nativeThreadId: "t-claude", account: "primary", model: "claude-opus-5-5", caps: CLAUDE_CAPS }]);
  upsertAccountUsage(t.db, usage("primary", 95));
  // Mid-run: the tick does nothing; the turn is never touched.
  await t.auto.sweep([CHAT.id]);
  expect(t.sent).toEqual([]);
  t.feed([{ type: "run.completed", runId: "r1", nativeThreadId: "t-claude", usage: null, costUsd: null }]);
  await flush();
  await flush();
  expect(switchedTo(t)).toEqual(["backup"]);
});

test("a queued message behind the ended run holds the switch until that one ends too", async () => {
  const t = setup();
  claudeTurn(t);
  upsertAccountUsage(t.db, usage("primary", 95));
  t.feed([
    { type: "run.queued", runId: "r2", text: "one", attachments: [] },
    { type: "run.started", runId: "r2", origin: "user", nativeThreadId: "t-claude", model: null },
    { type: "run.queued", runId: "r3", text: "two", attachments: [] },
    { type: "run.completed", runId: "r2", nativeThreadId: "t-claude", usage: null, costUsd: null },
  ]);
  await flush();
  expect(t.sent).toEqual([]);
  t.feed([{ type: "run.started", runId: "r3", origin: "user", nativeThreadId: "t-claude", model: null }, { type: "run.completed", runId: "r3", nativeThreadId: "t-claude", usage: null, costUsd: null }]);
  await flush();
  await flush();
  expect(switchedTo(t)).toEqual(["backup"]);
});

test("a run that failed on the usage limit moves at once, though the measured numbers are still fine; the message is not resent", async () => {
  const t = setup();
  claudeTurn(t);
  t.feed([
    { type: "run.queued", runId: "r2", text: "Next step", attachments: [] },
    { type: "run.started", runId: "r2", origin: "user", nativeThreadId: "t-claude", model: null },
    { type: "run.failed", runId: "r2", error: "You've hit your limit · resets 3pm", reason: "rate-limited" },
  ]);
  await flush();
  await flush();
  expect(switchedTo(t)).toEqual(["backup"]);
  expect(t.sent.some((c) => c.kind === "startTurn")).toBe(false);
  expect(t.notices().at(-1)).toBe("Account switched automatically: primary → backup (primary hit its usage limit; your last message was not resent, send it again) · resumed");
});

test("a rate-limit checked only after the session left that account does not move it again", async () => {
  const t = setup();
  claudeTurn(t);
  upsertAccountUsage(t.db, usage("primary", 95));
  let release = () => {};
  t.setOnSend(() => new Promise<void>((r) => { release = r; }));
  const sweep = t.auto.sweep([CHAT.id]);
  await flush();
  // A rate-limited failure of primary comes in while the switch to backup is being sent.
  t.feed([{ type: "run.failed", runId: "r1", error: "You've hit your limit", reason: "rate-limited" }]);
  await flush();
  release();
  await sweep;
  await flush();
  expect(t.activeLease()).toEqual(["backup"]);
  expect(switchedTo(t)).toEqual(["backup"]);
});

test("an older bridge reports no reason: a failed run alone moves nothing, the threshold path still works", async () => {
  const t = setup();
  claudeTurn(t);
  t.feed([
    { type: "run.queued", runId: "r2", text: "Next step", attachments: [] },
    { type: "run.started", runId: "r2", origin: "user", nativeThreadId: "t-claude", model: null },
    { type: "run.failed", runId: "r2", error: "You've hit your limit · resets 3pm" },
  ]);
  await flush();
  expect(t.sent).toEqual([]);
});

test("every account exhausted: no switch and one notice per episode, a later episode gets its own", async () => {
  const t = setup();
  claudeTurn(t);
  for (const id of ["primary", "backup"]) upsertAccountUsage(t.db, usage(id, 95));
  await t.auto.sweep([CHAT.id]);
  await t.auto.sweep([CHAT.id]);
  expect(t.sent).toEqual([]);
  const stuck = t.notices().filter((n) => n.startsWith("Every account this session may use is at its limit"));
  expect(stuck.length).toBe(1);
  expect(stuck[0]).toContain("so it stays on primary; the next reset:");
  // The window reset: the episode is over; the next exhaustion is told again.
  upsertAccountUsage(t.db, usage("primary", 20));
  await t.auto.sweep([CHAT.id]);
  upsertAccountUsage(t.db, usage("primary", 96));
  await t.auto.sweep([CHAT.id]);
  expect(t.notices().filter((n) => n.startsWith("Every account")).length).toBe(2);
});

test("a pinned session stays on its exhausted account, told once", async () => {
  const t = setup();
  claudeTurn(t);
  t.setPool({ projectAccounts: { "a/chat": "primary" } });
  upsertAccountUsage(t.db, usage("primary", 95));
  await t.auto.sweep([CHAT.id]);
  await t.auto.sweep([CHAT.id]);
  expect(t.sent).toEqual([]);
  expect(t.notices().filter((n) => n.includes("may use no other account")).length).toBe(1);
  expect(t.events()).toEqual([{ outcome: "stuck", harness: "claude", from: "primary", why: "no-other-account", resetsAt: NOW + HOUR, rateLimited: false }]);
});

test("off switch: autoSwitchChats false moves nothing and says nothing", async () => {
  const t = setup();
  claudeTurn(t);
  t.setPool({ autoSwitchChats: false });
  upsertAccountUsage(t.db, usage("primary", 95));
  await t.auto.sweep([CHAT.id]);
  t.feed([{ type: "run.queued", runId: "r2", text: "x", attachments: [] }, { type: "run.started", runId: "r2", origin: "user", nativeThreadId: "t-claude", model: null },
    { type: "run.failed", runId: "r2", error: "limit", reason: "rate-limited" }]);
  await flush();
  expect(t.sent).toEqual([]);
  expect(t.notices()).toEqual(["limit"]);
});

test("a failed switch leaves the session on its account, is told once and not retried before the cooldown", async () => {
  const t = setup();
  claudeTurn(t);
  upsertAccountUsage(t.db, usage("primary", 95));
  t.setOnSend(() => { throw new CommandFailed("switch target: Claude account backup has no credentials"); });
  await t.auto.sweep([CHAT.id]);
  await t.auto.sweep([CHAT.id]);
  expect(t.sent.length).toBe(1);
  expect(t.activeLease()).toEqual(["primary"]);
  expect(t.notices()).toEqual(["Automatic account switch primary → backup failed: switch target: Claude account backup has no credentials. The session stays on primary; switch the account in the composer."]);
  expect(t.events()).toMatchObject([{ outcome: "failed", from: "primary", to: "backup" }]);
  // After the cooldown it tries again, without telling the same failure twice.
  t.setNow(NOW + 6 * MIN);
  await t.auto.sweep([CHAT.id]);
  expect(t.sent.length).toBe(2);
  expect(t.notices().length).toBe(1);
});

test("a link that is down or drops is no failure: nothing told, the next trigger tries again", async () => {
  const t = setup();
  claudeTurn(t);
  upsertAccountUsage(t.db, usage("primary", 95));
  t.setConnected(false);
  await t.auto.sweep([CHAT.id]);
  expect(t.sent).toEqual([]);
  t.setConnected(true);
  t.setOnSend(() => { throw new AgentNotConnected("not connected"); });
  await t.auto.sweep([CHAT.id]);
  expect(t.notices()).toEqual([]);
  t.setOnSend(() => {});
  await t.auto.sweep([CHAT.id]);
  expect(switchedTo(t)).toEqual(["backup", "backup"]);
  expect(t.activeLease()).toEqual(["backup"]);
});

test("the bridge refusing because the user's message started meanwhile is no failure: nothing told, no cooldown", async () => {
  const t = setup();
  claudeTurn(t);
  upsertAccountUsage(t.db, usage("primary", 95));
  t.setOnSend(() => { throw new CommandFailed("switch refused: a run is active or queued"); });
  await t.auto.sweep([CHAT.id]);
  expect(t.notices()).toEqual([]);
  t.setOnSend(() => {});
  await t.auto.sweep([CHAT.id]);
  expect(t.activeLease()).toEqual(["backup"]);
});

test("an unconfirmed switch holds the automatic one only while it may still be confirmed", async () => {
  const t = setup();
  claudeTurn(t);
  saveUnconfirmedSwitch(t.db, CHAT.id, "sw-lost", { from: "claude", profile: "claude", kind: "restart-resume", current: { harness: "claude", account: "primary", model: null }, target: { harness: "claude", account: "full", model: null }, window: 200_000, resume: null }, NOW);
  upsertAccountUsage(t.db, usage("primary", 95));
  await t.auto.sweep([CHAT.id]);
  expect(t.sent).toEqual([]);
  // Past the hold the next switch gives it up (said in the thread) and goes through.
  t.setNow(NOW + UNCONFIRMED_HOLD_MS);
  await t.auto.sweep([CHAT.id]);
  expect(switchedTo(t)).toEqual(["backup"]);
  expect(t.notices()[0]).toBe("The switch to account full did not go through: the agent never confirmed it.");
});

/** A user's turn that fails on the usage limit. */
async function limitRun(t: ReturnType<typeof setup>, runId: string) {
  t.feed([
    { type: "run.queued", runId, text: "Next step", attachments: [] },
    { type: "run.started", runId, origin: "user", nativeThreadId: "t-claude", model: null },
    { type: "run.failed", runId, error: "You've hit your limit · resets 3pm", reason: "rate-limited" },
  ]);
  await flush();
  await flush();
}

test("no bounce: an account that refused a turn is not a target again until it is measured fine after 30 min", async () => {
  const t = setup();
  claudeTurn(t);
  await limitRun(t, "r2");
  expect(switchedTo(t)).toEqual(["backup"]);
  // backup refuses too; primary still measures 30 %, but it refused a turn: nowhere to go (full is at 99 %).
  await limitRun(t, "r3");
  expect(switchedTo(t)).toEqual(["backup"]);
  // The measurements lag behind (backup shows 10 %): still one notice for the episode, also over poller ticks.
  await limitRun(t, "r4");
  await t.auto.sweep([CHAT.id]);
  expect(t.notices().filter((n) => n.startsWith("Every account this session may use is at its limit")).length).toBe(1);
  // 30 minutes later a fresh measurement shows primary under the threshold: it is a target again.
  t.setNow(NOW + 31 * MIN);
  upsertAccountUsage(t.db, usage("primary", 30, { fetched_at: NOW + 31 * MIN }));
  await limitRun(t, "r5");
  expect(switchedTo(t)).toEqual(["backup", "primary"]);
});

test("a sweep while the session's switch is still being sent starts no second switch", async () => {
  const t = setup();
  claudeTurn(t);
  upsertAccountUsage(t.db, usage("primary", 95));
  let release = () => {};
  t.setOnSend(() => new Promise<void>((r) => { release = r; }));
  const first = t.auto.sweep([CHAT.id]);
  await flush();
  void t.auto.sweep([CHAT.id]);
  await flush();
  expect(t.sent.length).toBe(1);
  release();
  await first;
  await flush();
  expect(t.activeLease()).toEqual(["backup"]);
  expect(t.sent.length).toBe(1);
});

// --- review round 2 ---

test("holding background work (a wakeup, a monitor, a background agent) holds the switch like a run, on both paths", async () => {
  const t = setup();
  claudeTurn(t);
  t.feed([{ type: "background.changed", work: [{ id: "wakeup", kind: "wakeup", label: "Check CI", holding: true, until: NOW + HOUR }] }]);
  upsertAccountUsage(t.db, usage("primary", 95));
  await t.auto.sweep([CHAT.id]);
  await limitRun(t, "r2");
  expect(t.sent).toEqual([]);
  // Done: the next trigger moves it.
  t.feed([{ type: "background.changed", work: [] }]);
  await t.auto.sweep([CHAT.id]);
  expect(switchedTo(t)).toEqual(["backup"]);
});

test("the user's manual account choice is not overridden: not after a limit hold, not on an over-threshold account", async () => {
  const t = setup();
  claudeTurn(t);
  await limitRun(t, "r2");
  expect(switchedTo(t)).toEqual(["backup"]);
  // The user picks primary again in the composer: its hold is cleared and the ticks leave it there.
  expect((await t.auto.sweep([CHAT.id]), t.sent.length)).toBe(1);
  await t.sw.switch(CHAT.id, { kind: "account", accountId: "primary" });
  await t.auto.sweep([CHAT.id]);
  expect(switchedTo(t)).toEqual(["backup", "primary"]);
  // A deliberately chosen account over the threshold: left there, also after the cooldown, while its window lasts.
  await t.sw.switch(CHAT.id, { kind: "account", accountId: "full" });
  t.setNow(NOW + 10 * MIN);
  await t.auto.sweep([CHAT.id]);
  expect(switchedTo(t)).toEqual(["backup", "primary", "full"]);
  expect(t.notices().filter((n) => n.startsWith("Account switched automatically")).length).toBe(1);
  // It refuses a turn: now the automation may act again.
  await limitRun(t, "r3");
  expect(switchedTo(t)).toEqual(["backup", "primary", "full", "backup"]);
});

test("the user's choice lasts for the episode: once the chosen account is fine again, a later exhaustion is automatic again", async () => {
  const t = setup();
  claudeTurn(t);
  await t.sw.switch(CHAT.id, { kind: "account", accountId: "full" });
  t.setNow(NOW + 10 * MIN);
  await t.auto.sweep([CHAT.id]);
  expect(switchedTo(t)).toEqual(["full"]);
  // Its window reset; later it crosses the threshold again.
  upsertAccountUsage(t.db, usage("full", 20));
  await t.auto.sweep([CHAT.id]);
  upsertAccountUsage(t.db, usage("full", 95));
  await t.auto.sweep([CHAT.id]);
  expect(switchedTo(t)).toEqual(["full", "backup"]);
});

test("the resend hint belongs to the switch a user's rate-limited run caused, not to later switches or agent-started runs", async () => {
  const t = setup();
  claudeTurn(t);
  // An agent-started run (a wakeup) fails on the limit: no message of the user's was lost.
  t.feed([
    { type: "run.started", runId: "w1", origin: "agent", nativeThreadId: "t-claude", model: null },
    { type: "run.failed", runId: "w1", error: "You've hit your limit", reason: "rate-limited" },
  ]);
  await flush();
  await flush();
  expect(t.notices().at(-1)).toBe("Account switched automatically: primary → backup (primary hit its usage limit) · resumed");
  // A later threshold switch does not repeat a hint of an older failure.
  await limitRun(t, "r2");
  t.setNow(NOW + 31 * MIN);
  upsertAccountUsage(t.db, usage("primary", 20, { fetched_at: NOW + 31 * MIN }));
  upsertAccountUsage(t.db, usage("backup", 96));
  await t.auto.sweep([CHAT.id]);
  expect(t.notices().filter((n) => n.includes("not resent")).length).toBe(0);
});

test("Codex: an account not mounted in the container is no target; the next mounted one is taken", async () => {
  const t = setup({
    agent: "codex", codex: [codexAccount("default", "primary"), codexAccount("c-new"), codexAccount("c-two")],
    codexMounted: async (_c, id) => id !== "c-new",
  });
  t.feed([{ type: "thread.native", harness: "codex", nativeThreadId: "t-codex", account: "default", model: "gpt-5.6-sol", caps: CODEX_CAPS }]);
  await t.auto.sweep([CHAT.id]);
  expect(switchedTo(t)).toEqual(["c-two"]);
  expect(t.notices().filter((n) => n.includes("failed")).length).toBe(0);
});

test("a refusal that will not pass by itself is one failed event per episode, not one per cooldown", async () => {
  const t = setup();
  claudeTurn(t);
  upsertAccountUsage(t.db, usage("primary", 95));
  t.setOnSend(() => { throw new CommandFailed("switch target: Claude account backup has no credentials"); });
  await t.auto.sweep([CHAT.id]);
  t.setNow(NOW + 6 * MIN);
  await t.auto.sweep([CHAT.id]);
  t.setNow(NOW + 12 * MIN);
  await t.auto.sweep([CHAT.id]);
  expect(t.sent.length).toBe(3);
  expect(t.events().filter((e) => e.outcome === "failed").length).toBe(1);
});

test("Codex: a session whose account reported its limit moves to another Codex account", async () => {
  const t = setup({ agent: "codex", codex: [codexAccount("default", "primary"), codexAccount("c-two")] });
  t.feed([{ type: "thread.native", harness: "codex", nativeThreadId: "t-codex", account: "default", model: "gpt-5.6-sol", caps: CODEX_CAPS }]);
  await t.auto.sweep([CHAT.id]);
  expect(t.sent).toEqual([{ kind: "switchTarget", target: { harness: "codex", account: "c-two", model: "gpt-5.6-sol", env: {} }, resume: "t-codex", handoff: null }]);
  expect(t.notices()).toEqual(["Account switched automatically: default → c-two (default reached its usage limit) · resumed"]);
});

test("a proxy profile runs on no pool account: nothing to do", async () => {
  const t = setup({ agent: "claude-gemini" });
  upsertAccountUsage(t.db, usage("primary", 95));
  await t.auto.sweep([CHAT.id]);
  expect(t.sent).toEqual([]);
  expect(t.logs).toEqual([]);
});

// --- review round 3 ---

test("background work the agent started (a dev server) holds the threshold switch; a refused turn moves and says it may have stopped", async () => {
  const t = setup();
  claudeTurn(t);
  t.feed([{ type: "background.changed", work: [{ id: "dev", kind: "command", label: "npm run dev", holding: false }] }]);
  upsertAccountUsage(t.db, usage("primary", 95));
  await t.auto.sweep([CHAT.id]);
  expect(t.sent).toEqual([]);
  await limitRun(t, "r2");
  expect(switchedTo(t)).toEqual(["backup"]);
  expect(t.notices().at(-1)).toBe("Account switched automatically: primary → backup (primary hit its usage limit; your last message was not resent, send it again; background processes the agent started may have stopped) · resumed");
});

test("a manual switch the bridge confirms only later (target.applied) is the user's choice too", async () => {
  const t = setup();
  claudeTurn(t);
  await limitRun(t, "r2");
  expect(switchedTo(t)).toEqual(["backup"]);
  // The user picks primary; the bridge's answer does not come in time, its target.applied does later.
  t.setOnSend(() => { throw new CommandTimeout("no answer"); });
  await expect(t.sw.switch(CHAT.id, { kind: "account", accountId: "primary" })).rejects.toThrow("no answer");
  t.setOnSend(() => {});
  t.feed([{ type: "target.applied", switchId: t.switchIds.at(-1)!, harness: "claude", account: "primary", model: "claude-opus-5-5" }]);
  expect(t.activeLease()).toEqual(["primary"]);
  // The limit hold of primary is cleared and the session stays.
  await t.auto.sweep([CHAT.id]);
  expect(switchedTo(t)).toEqual(["backup", "primary"]);
});
