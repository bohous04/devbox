import type { NotifyExtra, NotifyTargetKind } from "./agentEvents";
import type { Database } from "bun:sqlite";
import { getSession } from "./db";
import { EMERGENCY, type PushOpts } from "./pushover";
import { isShared } from "./shares";

/** Why a session's notifications are not sent, or null when they are: the owner muted the session, or it is
 *  shared right now (someone else drives it, its done/blocked pings are theirs, not the owner's). */
export function mutedReason(db: Database, sessionId: string, now = Date.now()): "muted" | "shared" | null {
  if (getSession(db, sessionId)?.notify_muted === 1) return "muted";
  return isShared(db, sessionId, now) ? "shared" : null;
}

/** The gate of every `notify()` (index.ts): a notification about a session is muted with it, unless only the
 *  owner can act on it (`needsOwner`). Requests for the owner without a session (SSH keys, production writes,
 *  carried as a `target`) are never muted. */
export function notifyMutedReason(db: Database, extra: NotifyExtra | undefined, now = Date.now()): "muted" | "shared" | null {
  if (!extra?.session || extra.needsOwner) return null;
  return mutedReason(db, extra.session.id, now);
}

/** Target → dashboard page for Pushover (paths from dashboard/src/nav.ts). The vault is unlocked from the
 *  dashboard's vault gate, which covers every page while the vault is locked, so the home page "/" will do. */
const TARGET_PATHS: Record<NotifyTargetKind, string> = {
  prodWrites: "/prod-writes",
  operations: "/operations",
  sshApprovals: "/ssh-approvals",
  schedules: "/cron",
  subscriptions: "/subscriptions",
  vault: "/",
  // Only the Hub on the phone shows it; the dashboard has no key to read it with.
  assistant: "/",
};

/** Builds opts for the phone channel from `notify()` extra. important → EMERGENCY.
 *  A session-scoped push carries a deep link to that session's web terminal (tap the
 *  notification → terminal), or to its thread for a chat session, and takes precedence; otherwise target → dashboard page.
 *  `target`/`targetId`/`blocked` are always passed on — APNs builds the payload from them,
 *  Pushover ignores them. */
export function pushOptsFor(extra: NotifyExtra | undefined, dashboardUrl: string): PushOpts {
  const opts: PushOpts = { ...(extra?.important ? EMERGENCY : {}) };
  if (!dashboardUrl) {
    // Without DEVD_DASHBOARD_URL there is nowhere to link — the notification goes without a link.
  } else if (extra?.session?.runtime === "chat") {
    opts.url = `${dashboardUrl}/sessions?thread=${encodeURIComponent(extra.session.id)}`;
    opts.url_title = "Open chat";
  } else if (extra?.session) {
    opts.url = `${dashboardUrl}/sessions?terminal=${encodeURIComponent(extra.session.id)}`;
    opts.url_title = "Open terminal";
  } else if (extra?.target) {
    opts.url = `${dashboardUrl}${TARGET_PATHS[extra.target.kind]}`;
    opts.url_title = "Open in dashboard";
  }
  if (extra?.target) {
    opts.target = extra.target.kind;
    if (extra.target.id !== undefined) opts.targetId = extra.target.id;
  }
  if (extra?.blocked) opts.blocked = true;
  if (extra?.quiet) { opts.quiet = true; opts.priority = -1; }
  return opts;
}

export function shouldWarnDisk(usedBytes: number, totalBytes: number, warnPercent: number, lastWarnTs: number, now: number): boolean {
  if (totalBytes <= 0) return false;
  const pct = (usedBytes / totalBytes) * 100;
  return pct >= warnPercent && now - lastWarnTs >= 6 * 3600_000;
}

function tb(bytes: number): string { return `${(bytes / 1e12).toFixed(1)} TB`; }

export function diskWarnMessage(usedBytes: number, totalBytes: number, daysLeft: number | null): string {
  const pct = totalBytes > 0 ? Math.round((usedBytes / totalBytes) * 100) : 0;
  const eta = daysLeft === null ? "plenty of space left" : `full in ~${Math.round(daysLeft)} days`;
  return `Disk at ${pct}% (${tb(usedBytes)} / ${tb(totalBytes)}) — ${eta}`;
}
