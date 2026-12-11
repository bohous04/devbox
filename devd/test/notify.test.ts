import { expect, test } from "bun:test";
import { insertSession, openDb, setNotifyMuted } from "../src/db";
import { diskWarnMessage, mutedReason, notifyMutedReason, pushOptsFor, shouldWarnDisk } from "../src/notify";
import { createShare, revokeShare } from "../src/shares";
import { EMERGENCY } from "../src/pushover";

const H = 3600_000;
test("shouldWarnDisk fires over threshold and de-dupes for 6h", () => {
  const now = 100 * H;
  expect(shouldWarnDisk(85, 100, 80, 0, now)).toBe(true);
  expect(shouldWarnDisk(70, 100, 80, 0, now)).toBe(false);           // under threshold
  expect(shouldWarnDisk(85, 100, 80, now - 3 * H, now)).toBe(false); // warned 3h ago
  expect(shouldWarnDisk(85, 100, 80, now - 7 * H, now)).toBe(true);  // 7h ago → warn again
});

test("diskWarnMessage text", () => {
  expect(diskWarnMessage(1_700_000_000_000, 2_000_000_000_000, 7)).toContain("Disk at 85%");
  expect(diskWarnMessage(1_700_000_000_000, 2_000_000_000_000, 7)).toContain("~7 days");
  expect(diskWarnMessage(100, 200, null)).toContain("plenty of space");
});

const DASH = "https://dev.example.cz";

test("pushOptsFor: session → deep link to the terminal, important → EMERGENCY", () => {
  const o = pushOptsFor({ session: { id: "dev-a-b", project: "a", repo: "b" }, important: true }, DASH);
  expect(o).toMatchObject({ ...EMERGENCY, url: `${DASH}/sessions?terminal=dev-a-b`, url_title: "Open terminal" });
  expect(pushOptsFor(undefined, DASH)).toEqual({});
});

test("pushOptsFor: a chat session links to its thread, not the terminal", () => {
  const o = pushOptsFor({ session: { id: "dev-a-b", project: "a", repo: "b", runtime: "chat" } }, DASH);
  expect(o).toMatchObject({ url: `${DASH}/sessions?thread=dev-a-b`, url_title: "Open chat" });
  expect(pushOptsFor({ session: { id: "dev-a-b", project: "a", repo: "b", runtime: "tmux" } }, DASH))
    .toMatchObject({ url: `${DASH}/sessions?terminal=dev-a-b`, url_title: "Open terminal" });
});

test("pushOptsFor: target → dashboard page (Pushover) + target/targetId/blocked (APNs)", () => {
  expect(pushOptsFor({ target: { kind: "prodWrites", id: "7" }, blocked: true }, DASH))
    .toEqual({ url: `${DASH}/prod-writes`, url_title: "Open in dashboard", target: "prodWrites", targetId: "7", blocked: true });
  expect(pushOptsFor({ target: { kind: "sshApprovals", id: "x1" } }, DASH)).toMatchObject({ url: `${DASH}/ssh-approvals`, target: "sshApprovals", targetId: "x1" });
  expect(pushOptsFor({ target: { kind: "schedules" } }, DASH)).toMatchObject({ url: `${DASH}/cron`, target: "schedules" });
  expect(pushOptsFor({ target: { kind: "subscriptions" } }, DASH)).toMatchObject({ url: `${DASH}/subscriptions`, target: "subscriptions" });
  expect(pushOptsFor({ target: { kind: "vault" } }, DASH)).toMatchObject({ url: `${DASH}/`, target: "vault" });
  expect("targetId" in pushOptsFor({ target: { kind: "vault" } }, DASH)).toBe(false);
});

test("pushOptsFor: session takes precedence over the target in the URL", () => {
  const o = pushOptsFor({ session: { id: "s1", project: "a", repo: "b" }, target: { kind: "schedules" } }, DASH);
  expect(o.url).toBe(`${DASH}/sessions?terminal=s1`);
  expect(o.target).toBe("schedules");
});

test("pushOptsFor: without a dashboard URL the push carries no link, but keeps target metadata", () => {
  const opts = pushOptsFor({ session: { id: "dev-shop-cms" } as never, target: { kind: "vault" } } as never, "");
  expect(opts.url).toBeUndefined();
  expect(opts.url_title).toBeUndefined();
  expect(opts.target).toBe("vault");
});

test("mutedReason: the owner's mute wins, a live share mutes, an ended share does not", () => {
  const db = openDb(":memory:");
  const T = 1_700_000_000_000;
  insertSession(db, { id: "dev-a", folder: "f", project: "p", repo: "app", container: "dev-a", port_base: 41000,
    status: "running", solo: 0, created_at: T, last_active_at: T, important: 0 });
  expect(mutedReason(db, "dev-a", T)).toBeNull();
  const share = createShare(db, "dev-a", 30, T);
  expect(mutedReason(db, "dev-a", T)).toBe("shared");
  expect(mutedReason(db, "dev-a", share.expiresAt)).toBeNull(); // expired
  setNotifyMuted(db, "dev-a", 1);
  expect(mutedReason(db, "dev-a", T)).toBe("muted");
  setNotifyMuted(db, "dev-a", 0);
  revokeShare(db, share.id, T);
  expect(mutedReason(db, "dev-a", T)).toBeNull();
  expect(mutedReason(db, "dev-missing", T)).toBeNull();
});

test("notifyMutedReason: a session notification follows the mute, owner-only and target ones never do", () => {
  const db = openDb(":memory:");
  const T = 1_700_000_000_000;
  insertSession(db, { id: "dev-a", folder: "f", project: "p", repo: "app", container: "dev-a", port_base: 41000,
    status: "running", solo: 0, created_at: T, last_active_at: T, important: 0 });
  createShare(db, "dev-a", 30, T);
  const session = { id: "dev-a", project: "p", repo: "app" };
  expect(notifyMutedReason(db, { session }, T)).toBe("shared");
  expect(notifyMutedReason(db, { session, needsOwner: true }, T)).toBeNull();
  expect(notifyMutedReason(db, { target: { kind: "sshApprovals" }, blocked: true }, T)).toBeNull();
  expect(notifyMutedReason(db, undefined, T)).toBeNull();
});
