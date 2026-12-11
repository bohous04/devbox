import { expect, test } from "bun:test";
import { EXTEND_PRESETS, notificationsOff, SHARE_PRESETS, TAINT_ACTION, TAINT_MESSAGE, clockLabel, needsRebuild, rebuildRunning, rebuildView, rebuiltMessage, presetMinutes, shareWarning, shareExpiryLabel, taintedWithoutShare } from "./shareView";

test("presets → minutes (30, 60, 240, 480, 1440)", () => {
  expect(SHARE_PRESETS.map((p) => p.label)).toEqual(["30 min", "1 h", "4 h", "8 h", "24 h"]);
  expect(SHARE_PRESETS.map((p) => p.minutes)).toEqual([30, 60, 240, 480, 1440]);
  expect(presetMinutes("4 h")).toBe(240);
  expect(presetMinutes("24 h")).toBe(1440);
  expect(presetMinutes("nesmysl")).toBeNull();
});

test("expiry time: HH:MM today, with a date otherwise", () => {
  const now = new Date(2026, 9, 19, 10, 5).getTime();
  expect(shareExpiryLabel(new Date(2026, 9, 19, 14, 7).getTime(), now)).toBe("14:07");
  expect(shareExpiryLabel(new Date(2026, 9, 20, 9, 0).getTime(), now)).toBe("10/20 09:00");
});

test("the warning contains the expiry time and the exact text", () => {
  const now = new Date(2026, 9, 19, 10, 0).getTime();
  expect(shareWarning(new Date(2026, 9, 19, 10, 30).getTime(), now)).toBe(
    "Anyone with the link gets full terminal access to this session until 10:30 — they can see the code and may obtain your AI account logins (Claude, Codex). Share only with people you trust.",
  );
});

test("tainted sessions without a live share — text and action as specified", () => {
  expect(TAINT_MESSAGE).toBe("Sharing ended — the session stays restricted until you rebuild it");
  expect(TAINT_ACTION).toBe("Rebuild session");
  const sessions = [{ id: "a", tainted: true }, { id: "b", tainted: true }, { id: "c", tainted: false }, { id: "d" }, { id: "e", tainted: true }];
  const shares = [{ session_id: "b", expires_at: 2000 }, { session_id: "e", expires_at: 500 }];
  expect(taintedWithoutShare(sessions, shares, 1000).map((s) => s.id)).toEqual(["a", "e"]);
});

test("needsRebuild: only a refusal that says a rebuild fixes it", () => {
  expect(needsRebuild({ status: 409, body: { error: "x", rebuild: true } })).toBe(true);
  expect(needsRebuild({ status: 409, body: { error: "x" } })).toBe(false);
  expect(needsRebuild({ body: { rebuild: "yes" } })).toBe(false);
  expect(needsRebuild(new Error("boom"))).toBe(false);
  expect(needsRebuild(null)).toBe(false);
});

test("rebuiltMessage: says whether the rebuild gave the session its own git clone", () => {
  expect(rebuiltMessage({ id: "x", bare: "/srv/dev/_sessions/x.git" })).toMatch(/own git clone\. Create the link/);
  expect(rebuiltMessage({ id: "x", bare: null })).toMatch(/could not be moved/);
  expect(rebuiltMessage(undefined)).toMatch(/could not be moved/);
});

test("rebuildView: the running step, finished ones with their time, the bar and the total", () => {
  const v = rebuildView({ phases: [{ step: "backup", startedAt: 1000, endedAt: 181_000 }, { step: "adopt", startedAt: 181_000 }], now: 186_000 }, 186_000);
  expect(v.rows.map((r) => [r.step, r.state, r.ms])).toEqual([["backup", "done", 180_000], ["adopt", "running", 5000], ["container", "pending", undefined]]);
  expect(v.current).toBe("Moving the session onto its own git clone");
  expect(v.totalMs).toBe(185_000);
  expect(v.fraction).toBeGreaterThan(0.8);
  expect(v.fraction).toBeLessThan(0.9);
});

test("rebuildView: a session that needed no move skips that step; a success fills the bar", () => {
  const v = rebuildView({ phases: [{ step: "backup", startedAt: 0, endedAt: 60_000 }, { step: "container", startedAt: 60_000, endedAt: 70_000 }], now: 70_000, outcome: { ok: true, bare: "/x.git" } }, 70_000);
  expect(v.rows.map((r) => r.state)).toEqual(["done", "skipped", "done"]);
  expect(v.fraction).toBe(1);
  expect(v.current).toBeNull();
  expect(v.totalMs).toBe(70_000);
});

test("rebuildView: the bar keeps moving inside a long backup but never claims it is done", () => {
  const at = (ms: number) => rebuildView({ phases: [{ step: "backup", startedAt: 0 }], now: ms }, ms).fraction;
  expect(at(60_000)).toBeGreaterThan(at(10_000));
  expect(at(60 * 60_000)).toBeLessThan(0.8);
});

test("clockLabel", () => {
  expect(clockLabel(7_400)).toBe("0:07");
  expect(clockLabel(245_000)).toBe("4:05");
  expect(clockLabel(3_729_000)).toBe("1:02:09");
});

test("rebuildRunning: only the 409 that says a rebuild is already running", () => {
  expect(rebuildRunning({ status: 409, body: { error: "x", running: true } })).toBe(true);
  expect(rebuildRunning({ status: 409, body: { error: "Recreate is not supported for InstaBox sessions" } })).toBe(false);
  expect(rebuildRunning(new Error("x"))).toBe(false);
});

test("notificationsOff: a live share wins over the owner's choice, then the mute", () => {
  expect(notificationsOff({})).toBeNull();
  expect(notificationsOff({ notify_muted: 0, shared: false })).toBeNull();
  expect(notificationsOff({ notify_muted: 1 })).toBe("muted");
  expect(notificationsOff({ notify_muted: 0, shared: true })).toBe("shared");
  expect(notificationsOff({ notify_muted: 1, shared: true })).toBe("shared");
});

test("extend presets stay under the 24 h cap", () => {
  expect(EXTEND_PRESETS.map((p) => p.minutes)).toEqual([30, 60, 240]);
});
