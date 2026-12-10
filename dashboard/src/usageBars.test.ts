import { expect, test } from "bun:test";
import type { AccountView, CodexAccountView, CodexWindowView } from "./api";
import { nearLimit, paceFraction, pooledLabel, pooledUsage, shortLabel, usageBarRows, usageBarTitle, WEEK_MS } from "./usageBars";

// The Swift mirror (ios/DevboxAppTests/UsageBarsTests.swift) runs the same cases.
const NOW = 1_800_000_000_000;
const MIN = 60_000;
const DAY = 86_400_000;

const acc = (id: string, over: Partial<AccountView> = {}): AccountView => ({
  id, label: `${id}@x.cz`, disabled: false, quarantined: false,
  fiveHourPct: 10, fiveHourResetsAt: NOW + 30 * MIN,
  sevenDayPct: 40, sevenDayResetsAt: NOW + 3 * DAY,
  limits: [], fetchedAt: NOW - MIN, error: null, errorCount: 0, orgId: null, observedOrgId: null, leases: [], ...over,
});

const win = (windowMinutes: number, usedPct: number | null, resetsAt: number | null): CodexWindowView =>
  ({ kind: windowMinutes === 300 ? "primary" : "secondary", usedPct, windowMinutes, resetsAt });

const codex = (id: string, windows: CodexWindowView[] | null, over: Partial<CodexAccountView> = {},
  state: "ok" | "error" = "ok"): CodexAccountView => ({
  id, label: id, isDefault: false, disabled: false,
  usage: windows === null ? null : {
    state, planType: "plus", windows, credits: null, limitReached: null, fetchedAt: NOW - MIN, error: null,
  },
  ...over,
});

const ok = { off: null, issue: null };

test("paceFraction: the elapsed share of the weekly window, from its reset", () => {
  expect(paceFraction(NOW + 7 * DAY, NOW)).toBe(0);
  expect(paceFraction(NOW + 3.5 * DAY, NOW)).toBe(0.5);
  expect(paceFraction(NOW, NOW)).toBe(1);
  expect(WEEK_MS).toBe(7 * DAY);
});

test("paceFraction: clamped to 0..1, none without a reset", () => {
  // A reset further out than a week (a clock skew, a longer window) is the window's start, not before it.
  expect(paceFraction(NOW + 9 * DAY, NOW)).toBe(0);
  // A reset already passed: the whole window elapsed (the poller has not measured the new one yet).
  expect(paceFraction(NOW - DAY, NOW)).toBe(1);
  expect(paceFraction(null, NOW)).toBe(null);
});

test("usageBarRows: Claude first in the Subscriptions page's order, then Codex as devd lists them", () => {
  const rows = usageBarRows(
    [
      acc("off", { disabled: true, sevenDayResetsAt: NOW + MIN }),
      acc("full", { sevenDayPct: 95, sevenDayResetsAt: NOW + DAY }),
      acc("late", { sevenDayResetsAt: NOW + 5 * DAY }),
      acc("soon", { sevenDayResetsAt: NOW + 2 * DAY }),
    ],
    [codex("b", []), codex("a", [])],
    NOW, 90,
  );
  expect(rows.map((r) => `${r.provider}:${r.id}`)).toEqual(
    ["claude:soon", "claude:late", "claude:full", "claude:off", "codex:b", "codex:a"]);
});

test("usageBarRows: Codex's weekly and 5-hour windows by their length; no usage or no window stays unknown", () => {
  const [measured, noWeekly, never] = usageBarRows(null, [
    codex("m", [win(300, 12, NOW + MIN), win(10080, 55, NOW + 2 * DAY)]),
    codex("n", [win(300, 30, NOW + MIN), win(10080, null, null)]),
    codex("x", null),
  ], NOW, 90);
  expect(measured).toEqual({ provider: "codex", id: "m", label: "m", weeklyPct: 55, weeklyResetsAt: NOW + 2 * DAY, fiveHourPct: 12, ...ok });
  expect(noWeekly).toMatchObject({ weeklyPct: null, weeklyResetsAt: null, fiveHourPct: 30 });
  expect(never).toMatchObject({ weeklyPct: null, weeklyResetsAt: null, fiveHourPct: null });
});

test("usageBarRows: an unmeasured Claude account stays null, never 0", () => {
  const [row] = usageBarRows([acc("new", { sevenDayPct: null, sevenDayResetsAt: null, fiveHourPct: null })], null, NOW, 90);
  expect(row).toEqual({ provider: "claude", id: "new", label: "new@x.cz", weeklyPct: null, weeklyResetsAt: null, fiveHourPct: null, ...ok });
  expect(usageBarRows(null, null, NOW, 90)).toEqual([]);
});

test("usageBarRows: a number whose window already reset is void (accountPolicy.effPct), not the new week's use", () => {
  const [claude] = usageBarRows([acc("r", { sevenDayPct: 80, sevenDayResetsAt: NOW - MIN, fiveHourPct: 30, fiveHourResetsAt: NOW - MIN })], null, NOW, 90);
  expect(claude).toMatchObject({ weeklyPct: null, weeklyResetsAt: null, fiveHourPct: null });
  const [chatgpt] = usageBarRows(null, [codex("r", [win(300, 20, NOW), win(10080, 70, NOW - DAY)])], NOW, 90);
  expect(chatgpt).toMatchObject({ weeklyPct: null, weeklyResetsAt: null, fiveHourPct: null });
});

test("usageBarRows: an account out of the pool says why; a doubtful number says why too", () => {
  const rows = usageBarRows([
    acc("q", { quarantined: true, disabled: true }),
    acc("d", { disabled: true }),
    acc("e", { error: "HTTP 500", errorCount: 1 }),
    acc("r", { error: "HTTP 429 Too Many Requests", errorCount: 1 }),
    acc("old", { fetchedAt: NOW - 3 * 60 * MIN }),
  ], [
    codex("x", [win(10080, 5, NOW + DAY)], { disabled: true }),
    codex("y", [win(10080, 5, NOW + DAY)], {}, "error"),
  ], NOW, 90);
  const by = Object.fromEntries(rows.map((r) => [r.id, { off: r.off, issue: r.issue }]));
  expect(by).toEqual({
    q: { off: "re-login needed", issue: null },
    d: { off: "disabled", issue: null },
    e: { off: null, issue: "usage unavailable" },
    r: { off: null, issue: null }, // a short run of 429s keeps the last numbers quietly, as the Subscriptions page does
    old: { off: null, issue: "measured 3 h ago" },
    x: { off: "disabled", issue: null },
    y: { off: null, issue: "usage unavailable" },
  });
});

test("shortLabel: the account's own part, without the domain or the tier", () => {
  expect(shortLabel("misa@lnrt.cz (Max 20x)")).toBe("misa");
  expect(shortLabel("Personal")).toBe("Personal");
});

test("nearLimit: Claude's at the pool's threshold, Codex's at 90", () => {
  const [claude] = usageBarRows([acc("a", { sevenDayPct: 85 })], null, NOW, 80);
  expect(nearLimit(claude!, 80)).toBe(true);
  expect(nearLimit(claude!, undefined)).toBe(false);
  const [low, high] = usageBarRows(null, [codex("l", [win(10080, 85, NOW + DAY)]), codex("h", [win(10080, 90, NOW + DAY)])], NOW, 80);
  expect([nearLimit(low!, 80), nearLimit(high!, 80)]).toEqual([false, true]);
});

test("pooledUsage: the measured weekly percentages summed against 100 each, only for a provider with several", () => {
  const rows = usageBarRows(
    [acc("a", { sevenDayPct: 80 }), acc("b", { sevenDayPct: 100 }), acc("c", { sevenDayPct: 50.4 })],
    [codex("solo", [win(10080, 20, NOW + DAY)])],
    NOW, 90,
  );
  expect(pooledUsage(rows)).toEqual([{ provider: "claude", usedPct: 230.4, budgetPct: 300, unmeasured: 0, off: 0 }]);
});

test("pooledUsage: an unmeasured account adds to neither side and is counted apart", () => {
  const rows = usageBarRows(null, [
    codex("a", [win(10080, 40, NOW + DAY)]), codex("b", null), codex("c", [win(10080, 10.6, NOW + DAY)]),
  ], NOW, 90);
  expect(pooledUsage(rows)).toEqual([{ provider: "codex", usedPct: 50.6, budgetPct: 200, unmeasured: 1, off: 0 }]);
});

test("pooledUsage: an account out of the pool adds to neither side and is counted apart, measured or not", () => {
  const rows = usageBarRows(
    [acc("a", { sevenDayPct: 60 }), acc("d", { disabled: true, sevenDayPct: 90 }), acc("q", { quarantined: true, sevenDayPct: null })],
    null, NOW, 90,
  );
  expect(pooledUsage(rows)).toEqual([{ provider: "claude", usedPct: 60, budgetPct: 100, unmeasured: 0, off: 2 }]);
});

test("pooledLabel: rounded, with the unmeasured named", () => {
  expect(pooledLabel({ provider: "claude", usedPct: 230.4, budgetPct: 500, unmeasured: 0, off: 0 })).toBe("Claude 230% of 500%");
  expect(pooledLabel({ provider: "codex", usedPct: 50.6, budgetPct: 200, unmeasured: 1, off: 0 })).toBe("Codex 51% of 200% · 1 unmeasured");
  expect(pooledLabel({ provider: "claude", usedPct: 60, budgetPct: 100, unmeasured: 1, off: 2 })).toBe("Claude 60% of 100% · 1 unmeasured · 2 off");
});

test("usageBarTitle: account, weekly % with its reset and the week's elapsed share, and the 5-hour % when known", () => {
  const [claude] = usageBarRows([acc("a", { sevenDayPct: 42.4, sevenDayResetsAt: NOW + 2 * DAY + 3 * 60 * MIN, fiveHourPct: 12 })], null, NOW, 90);
  expect(usageBarTitle(claude!, NOW)).toBe("Claude · a@x.cz — weekly 42%, resets in 2d 3h, 70% of the week gone · 5-hour 12%");
  const [codexRow] = usageBarRows(null, [codex("w", [win(10080, 7, null)])], NOW, 90);
  expect(usageBarTitle(codexRow!, NOW)).toBe("Codex · w — weekly 7%, reset time unknown");
  const [none] = usageBarRows(null, [codex("n", null)], NOW, 90);
  expect(usageBarTitle(none!, NOW)).toBe("Codex · n — weekly not measured yet");
});

test("usageBarTitle: why an account is out of the pool or its number doubtful", () => {
  // The disabled account sorts last (orderAccounts).
  const [old, off] = usageBarRows([acc("d", { disabled: true }), acc("o", { fetchedAt: NOW - 2 * 60 * MIN })], null, NOW, 90);
  expect(usageBarTitle(off!, NOW)).toBe("Claude · d@x.cz — weekly 40%, resets in 3d 0h, 57% of the week gone · 5-hour 10% · disabled");
  expect(usageBarTitle(old!, NOW)).toBe("Claude · o@x.cz — weekly 40%, resets in 3d 0h, 57% of the week gone · 5-hour 10% · measured 2 h ago");
  const [broken] = usageBarRows(null, [codex("y", [], {}, "error")], NOW, 90);
  expect(usageBarTitle(broken!, NOW)).toBe("Codex · y — weekly not measured yet · usage unavailable");
});
