import { expect, test } from "bun:test";
import type { AccountCandidate } from "../src/accountPolicy";
import { decideClaude, decideCodex, LIMIT_HOLD_MS, limitHolds, type ClaudeInput, type CodexInput } from "../src/chatAutoSwitch";
import type { CodexAccountView } from "../src/codexAccounts";
import { ACCOUNT_POOL_DEFAULTS } from "../src/config";

const NOW = 1_800_000_000_000;
const MIN = 60_000;

function acc(id: string, five: number | null, seven = 0, extra: Partial<AccountCandidate> = {}): AccountCandidate {
  return {
    id, label: `${id}@example.com`, disabled: false, quarantined: false,
    fiveHourPct: five, fiveHourResetsAt: NOW + 60 * MIN,
    sevenDayPct: seven, sevenDayResetsAt: NOW + 6000 * MIN,
    ...extra,
  };
}

const POOL = [acc("max20", 50, 93), acc("pro2", 10, 20), acc("max5", 30, 40)];

function claude(over: Partial<ClaudeInput> = {}) {
  return decideClaude({
    enabled: true, runActive: false, switchPending: false, rateLimited: false, limited: new Set(), userChoice: false, background: false, current: "max20", now: NOW,
    candidates: POOL, project: "a", repo: "chat", lastSwitchAt: null, settings: ACCOUNT_POOL_DEFAULTS, ...over,
  });
}

test("an exhausted account between turns moves to the pool's choice, naming the window that ran out", () => {
  expect(claude()).toEqual({ kind: "switch", from: "max20", to: "pro2", cause: "max20 at 93% of the weekly limit" });
  expect(claude({ candidates: [acc("max20", 95.4, 10), acc("pro2", 10)] }))
    .toEqual({ kind: "switch", from: "max20", to: "pro2", cause: "max20 at 95% of the 5-hour limit" });
});

test("nothing moves: off switch, no account, account not exhausted, mid-run, a switch pending", () => {
  expect(claude({ enabled: false })).toEqual({ kind: "stay", why: "disabled" });
  expect(claude({ current: null })).toEqual({ kind: "stay", why: "no-account" });
  expect(claude({ current: "pro2" })).toEqual({ kind: "stay", why: "not-exhausted" });
  expect(claude({ runActive: true })).toEqual({ kind: "stay", why: "run-active" });
  expect(claude({ switchPending: true })).toEqual({ kind: "stay", why: "switch-pending" });
  // A rate-limited run does not override the run or switch guards either.
  expect(claude({ runActive: true, rateLimited: true })).toEqual({ kind: "stay", why: "run-active" });
});

test("a run that failed on the usage limit moves even when the measured numbers lag behind", () => {
  const fresh = [acc("max20", 40, 40), acc("pro2", 10, 20)];
  expect(claude({ candidates: fresh })).toEqual({ kind: "stay", why: "not-exhausted" });
  expect(claude({ candidates: fresh, rateLimited: true }))
    .toEqual({ kind: "switch", from: "max20", to: "pro2", cause: "max20 hit its usage limit" });
});

test("a pinned or single-account session is never moved off its account; one notice-worthy stuck state instead", () => {
  const pinned = { ...ACCOUNT_POOL_DEFAULTS, projectAccounts: { "a/chat": "max20" } };
  expect(claude({ settings: pinned })).toMatchObject({ kind: "stuck", from: "max20", why: "no-other-account" });
  const solo = { ...ACCOUNT_POOL_DEFAULTS, soloAccountId: "max20" };
  expect(claude({ settings: solo })).toMatchObject({ kind: "stuck", from: "max20", why: "no-other-account" });
  // The project-level pin of another project reserves its account: it is not offered to this session.
  const reserved = { ...ACCOUNT_POOL_DEFAULTS, projectAccounts: { other: "pro2" } };
  expect(claude({ settings: reserved })).toEqual({ kind: "switch", from: "max20", to: "max5", cause: "max20 at 93% of the weekly limit" });
});

test("a session pinned elsewhere than it runs moves onto its pinned account", () => {
  const pinned = { ...ACCOUNT_POOL_DEFAULTS, projectAccounts: { a: "max5" } };
  expect(claude({ settings: pinned })).toMatchObject({ kind: "switch", to: "max5" });
});

test("the preferred account below spillover is the target, as for a lease", () => {
  const preferred = { ...ACCOUNT_POOL_DEFAULTS, preferredAccountId: "max5", spilloverPct: 60 };
  expect(claude({ settings: preferred })).toMatchObject({ kind: "switch", to: "max5" });
});

test("every allowed account exhausted: stuck, with the soonest time any of them frees up", () => {
  const all = [
    acc("max20", 95, 10, { fiveHourResetsAt: NOW + 90 * MIN }),
    acc("pro2", 97, 10, { fiveHourResetsAt: NOW + 30 * MIN }),
    acc("max5", 10, 99, { sevenDayResetsAt: NOW + 3000 * MIN }),
  ];
  expect(claude({ candidates: all })).toEqual({ kind: "stuck", from: "max20", why: "all-exhausted", resetsAt: NOW + 30 * MIN });
  // Only exhausted accounts with unknown resets: no time is claimed.
  const unknown = [acc("max20", 95, 10, { fiveHourResetsAt: null }), acc("pro2", 95, 10, { fiveHourResetsAt: null })];
  expect(claude({ candidates: unknown })).toEqual({ kind: "stuck", from: "max20", why: "all-exhausted", resetsAt: null });
  // Disabled and quarantined accounts are not a way out.
  const broken = [acc("max20", 95, 10), acc("pro2", 0, 0, { disabled: true }), acc("max5", 0, 0, { quarantined: true })];
  expect(claude({ candidates: broken })).toMatchObject({ kind: "stuck", why: "no-other-account", resetsAt: NOW + 60 * MIN });
});

test("cooldown: a session that moved recently waits on the threshold path, not after a rate-limited run", () => {
  const recent = NOW - 2 * MIN;
  expect(claude({ lastSwitchAt: recent })).toEqual({ kind: "stay", why: "cooldown" });
  expect(claude({ lastSwitchAt: NOW - 6 * MIN })).toMatchObject({ kind: "switch" });
  // The account refused a turn: waiting would only fail the user's next message too.
  expect(claude({ lastSwitchAt: recent, rateLimited: true })).toMatchObject({ kind: "switch", to: "pro2" });
});

test("hysteresis: only an account over the threshold is left, and only for one under it (no flip-flop near the line)", () => {
  // Just under the threshold: no move, however much freer another account is.
  expect(claude({ candidates: [acc("max20", 89.9, 10), acc("pro2", 0, 0)] })).toEqual({ kind: "stay", why: "not-exhausted" });
  // The move goes to an account under the threshold, so the next one only comes when that one crosses it too.
  const d = claude({ candidates: [acc("max20", 91, 10), acc("pro2", 89, 10)] });
  expect(d).toMatchObject({ kind: "switch", to: "pro2" });
});

// --- Codex ---

function codexAcc(id: string, over: { usedPct?: number; limitReached?: string | null; resetsAt?: number | null; disabled?: boolean } = {}): CodexAccountView {
  return {
    id, label: id, isDefault: id === "default", disabled: over.disabled ?? false, sharedUsageWith: [],
    usage: {
      state: "ok", planType: "pro", credits: null, fetchedAt: NOW, error: null, limitReached: over.limitReached ?? null,
      windows: [{ windowMinutes: 10080, usedPct: over.usedPct ?? 10, resetsAt: over.resetsAt === undefined ? NOW + 600 * MIN : over.resetsAt } as never],
    },
  };
}

function codex(over: Partial<CodexInput> = {}) {
  return decideCodex({
    enabled: true, runActive: false, switchPending: false, rateLimited: false, limited: new Set(), userChoice: false, background: false, current: "default", now: NOW,
    accounts: [codexAcc("default", { usedPct: 100, limitReached: "primary" }), codexAcc("c-two")], preferred: null, ...over,
  });
}

test("Codex: an account that reached its limit moves to the Codex pool's choice", () => {
  expect(codex()).toEqual({ kind: "switch", from: "default", to: "c-two", cause: "default reached its usage limit" });
  expect(codex({ runActive: true })).toEqual({ kind: "stay", why: "run-active" });
  expect(codex({ enabled: false })).toEqual({ kind: "stay", why: "disabled" });
});

test("Codex: a rate-limited run moves an account the usage numbers still show as fine", () => {
  const fine = [codexAcc("default"), codexAcc("c-two")];
  expect(codex({ accounts: fine })).toEqual({ kind: "stay", why: "not-exhausted" });
  expect(codex({ accounts: fine, rateLimited: true })).toEqual({ kind: "switch", from: "default", to: "c-two", cause: "default hit its usage limit" });
});

test("Codex: the preferred account holds the session like a pin; every account at its limit is stuck", () => {
  expect(codex({ preferred: "default" })).toMatchObject({ kind: "stuck", why: "no-other-account" });
  const all = [codexAcc("default", { limitReached: "primary", resetsAt: NOW + 90 * MIN }), codexAcc("c-two", { limitReached: "primary", resetsAt: NOW + 30 * MIN })];
  expect(codex({ accounts: all })).toEqual({ kind: "stuck", from: "default", why: "all-exhausted", resetsAt: NOW + 30 * MIN });
  expect(codex({ accounts: [codexAcc("default", { limitReached: "primary" }), codexAcc("c-two", { disabled: true })] }))
    .toMatchObject({ kind: "stuck", why: "no-other-account" });
});

// --- accounts that refused a turn (rate-limited, remembered) ---

test("a remembered rate-limited account is out for the decision, whatever its numbers say", () => {
  const fine = [acc("max20", 40, 40), acc("pro2", 10, 20), acc("max5", 20, 20)];
  // The session's own account refused a turn earlier: it moves, without waiting the cooldown.
  expect(claude({ candidates: fine, limited: new Set(["max20"]), lastSwitchAt: NOW - MIN }))
    .toEqual({ kind: "switch", from: "max20", to: "pro2", cause: "max20 hit its usage limit" });
  // No bounce: a target that refused a turn is skipped.
  expect(claude({ candidates: fine, rateLimited: true, limited: new Set(["max20", "pro2"]) })).toMatchObject({ kind: "switch", to: "max5" });
  // Every other account refused a turn: stuck as all-exhausted, not "no other account".
  expect(claude({ candidates: fine, rateLimited: true, limited: new Set(["max20", "pro2", "max5"]) }))
    .toMatchObject({ kind: "stuck", from: "max20", why: "all-exhausted" });
  // A pinned session with its account refused is still "no other account".
  const pinned = { ...ACCOUNT_POOL_DEFAULTS, projectAccounts: { "a/chat": "max20" } };
  expect(claude({ candidates: fine, limited: new Set(["max20"]), settings: pinned })).toMatchObject({ kind: "stuck", why: "no-other-account" });
});

test("Codex: a remembered rate-limited account is out too", () => {
  const fine = [codexAcc("default"), codexAcc("c-two"), codexAcc("c-three")];
  expect(codex({ accounts: fine, limited: new Set(["default"]) })).toEqual({ kind: "switch", from: "default", to: "c-three", cause: "default hit its usage limit" });
  expect(codex({ accounts: fine, limited: new Set(["default", "c-three"]) })).toMatchObject({ kind: "switch", to: "c-two" });
  expect(codex({ accounts: fine, limited: new Set(["default", "c-two", "c-three"]) })).toMatchObject({ kind: "stuck", why: "all-exhausted" });
});

test("background work that does not hold the session (a dev server) holds the threshold path, not a refused turn", () => {
  expect(claude({ background: true })).toEqual({ kind: "stay", why: "background" });
  expect(codex({ background: true })).toEqual({ kind: "stay", why: "background" });
  expect(claude({ background: true, rateLimited: true })).toMatchObject({ kind: "switch", from: "max20" });
  expect(claude({ background: true, limited: new Set(["max20"]) })).toMatchObject({ kind: "switch", from: "max20" });
});

test("the user's own choice of the current account holds it, also over the threshold or held out", () => {
  expect(claude({ userChoice: true })).toEqual({ kind: "stay", why: "user-choice" });
  expect(claude({ userChoice: true, limited: new Set(["max20"]), lastSwitchAt: NOW - 60 * MIN })).toEqual({ kind: "stay", why: "user-choice" });
  expect(codex({ userChoice: true })).toEqual({ kind: "stay", why: "user-choice" });
  // Not when the account is fine: there is nothing to hold.
  expect(claude({ userChoice: true, current: "pro2" })).toEqual({ kind: "stay", why: "not-exhausted" });
});

test("Codex: the next reset is the one of the window at the limit, not the longest window", () => {
  const at5h = (id: string, resets5h: number): CodexAccountView => ({
    ...codexAcc(id),
    usage: {
      ...codexAcc(id).usage!, limitReached: "primary",
      windows: [
        { kind: "primary", windowMinutes: 300, usedPct: 100, resetsAt: resets5h },
        { kind: "secondary", windowMinutes: 10080, usedPct: 40, resetsAt: NOW + 5000 * MIN },
      ],
    },
  });
  expect(codex({ accounts: [at5h("default", NOW + 90 * MIN), at5h("c-two", NOW + 30 * MIN)] }))
    .toEqual({ kind: "stuck", from: "default", why: "all-exhausted", resetsAt: NOW + 30 * MIN });
});

test("limitHolds: until the measured limit resets, else until 30 min passed and a newer measurement shows it under", () => {
  const since = NOW;
  const later = since + LIMIT_HOLD_MS;
  expect(LIMIT_HOLD_MS).toBe(30 * MIN);
  // Measured over the threshold (its reset not passed): holds, however long ago the hit was.
  expect(limitHolds(since, { over: true, measuredAt: later }, later + 10 * LIMIT_HOLD_MS)).toBe(true);
  // Under the threshold, but within the 30 minutes: holds.
  expect(limitHolds(since, { over: false, measuredAt: since + MIN }, since + 29 * MIN)).toBe(true);
  // 30 minutes passed, but no measurement since the hit (or none that succeeded): holds.
  expect(limitHolds(since, { over: false, measuredAt: since }, later)).toBe(true);
  expect(limitHolds(since, { over: false, measuredAt: null }, later)).toBe(true);
  // 30 minutes passed and a measurement after the hit shows it under the threshold: released.
  expect(limitHolds(since, { over: false, measuredAt: since + 20 * MIN }, later)).toBe(false);
});
