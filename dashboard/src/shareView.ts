// Terminal sharing from the owner's point of view: validity presets and dialog warnings.
import { untilLabel } from "./share/guest";
import type { RebuildProgress } from "./api";

/** Validity presets — must match SHARE_MAX_MINUTES (1440) in devd/src/shares.ts. */
export const SHARE_PRESETS: { label: string; minutes: number }[] = [
  { label: "30 min", minutes: 30 },
  { label: "1 h", minutes: 60 },
  { label: "4 h", minutes: 240 },
  { label: "8 h", minutes: 480 },
  { label: "24 h", minutes: 1440 },
];

export function presetMinutes(label: string): number | null {
  return SHARE_PRESETS.find((p) => p.label === label)?.minutes ?? null;
}

export const shareExpiryLabel = untilLabel;

/** Extending a live share keeps its link; devd caps the new end at 24 h from now. */
export const EXTEND_PRESETS: { label: string; minutes: number }[] = [
  { label: "+30 min", minutes: 30 },
  { label: "+1 h", minutes: 60 },
  { label: "+4 h", minutes: 240 },
];

export const HISTORY_STATUS_LABEL: Record<"live" | "revoked" | "expired", string> = { live: "Live", revoked: "Revoked", expired: "Expired" };

/** Why the session's notifications are off, or null when they go out. Sharing wins over the owner's mute: the
 *  toggle cannot turn them on while a guest drives the session. */
export function notificationsOff(s: { shared?: boolean; notify_muted?: 0 | 1 }): "shared" | "muted" | null {
  if (s.shared) return "shared";
  return s.notify_muted === 1 ? "muted" : null;
}
export const NOTIFY_SHARED_NOTE = "Notifications off while shared";

/** Fixed warning text (the user's decision). */
export function shareWarning(expiresAt: number, now = Date.now()): string {
  return `Anyone with the link gets full terminal access to this session until ${shareExpiryLabel(expiresAt, now)} — they can see the code and may obtain your AI account logins (Claude, Codex). Share only with people you trust.`;
}

/** After sharing, the container stays restricted until it is rebuilt (devd/src/shareTaint.ts). */
export const TAINT_MESSAGE = "Sharing ended — the session stays restricted until you rebuild it";
export const TAINT_ACTION = "Rebuild session";

/** devd refuses to share an older session that still works in the repo's shared git clone and says a
 *  rebuild fixes it (`rebuild: true` on the 409) — the dialog then offers the rebuild. */
export function needsRebuild(err: unknown): boolean {
  const body = (err as { body?: unknown } | null)?.body;
  return typeof body === "object" && body !== null && (body as { rebuild?: unknown }).rebuild === true;
}
/** The steps of a rebuild, in order, with what the dialog says while each runs. `typicalMs` drives the
 *  bar inside a step (devd reports no percentage): it fills towards the step's end and slows down. */
export const REBUILD_STEPS = [
  { step: "backup", label: "Backing up the old container offsite", typicalMs: 5 * 60_000 },
  { step: "adopt", label: "Moving the session onto its own git clone", typicalMs: 20_000 },
  { step: "container", label: "Starting the new container", typicalMs: 20_000 },
] as const;
// Share of the bar each step gets: the backup is most of the wait.
const STEP_WEIGHT: Record<string, number> = { backup: 0.8, adopt: 0.1, container: 0.1 };

export interface RebuildRow { step: string; label: string; state: "done" | "running" | "pending" | "skipped"; ms?: number }

/** What the dialog shows for a rebuild: one row per step, the bar's fill (0–1), the running step's label
 *  and the total time so far. `now` is devd's clock (progress.now plus what passed since it was read). */
export function rebuildView(progress: RebuildProgress, now: number): { rows: RebuildRow[]; fraction: number; current: string | null; totalMs: number } {
  const finished = progress.outcome !== undefined;
  const started = new Map(progress.phases.map((p) => [p.step, p]));
  const lastIndex = Math.max(-1, ...progress.phases.map((p) => REBUILD_STEPS.findIndex((s) => s.step === p.step)));
  let fraction = 0;
  let current: string | null = null;
  const rows = REBUILD_STEPS.map((s, i): RebuildRow => {
    const p = started.get(s.step);
    if (!p) return { step: s.step, label: s.label, state: i < lastIndex || (finished && progress.outcome!.ok) ? "skipped" : "pending" };
    const ms = (p.endedAt ?? now) - p.startedAt;
    if (p.endedAt !== undefined) { fraction += STEP_WEIGHT[s.step]; return { step: s.step, label: s.label, state: "done", ms }; }
    current = s.label;
    fraction += STEP_WEIGHT[s.step] * (1 - Math.exp(-Math.max(0, ms) / s.typicalMs)) * 0.95;
    return { step: s.step, label: s.label, state: "running", ms };
  });
  for (const r of rows) if (r.state === "skipped") fraction += STEP_WEIGHT[r.step];
  const first = progress.phases[0];
  const last = progress.phases.at(-1);
  return {
    rows,
    fraction: finished && progress.outcome!.ok ? 1 : Math.min(1, fraction),
    current,
    totalMs: first ? (last?.endedAt ?? now) - first.startedAt : 0,
  };
}

/** Elapsed time as a ticking clock: "0:07", "4:05", "1:02:09". */
export function clockLabel(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  const two = (n: number) => String(n).padStart(2, "0");
  return s >= 3600 ? `${Math.floor(s / 3600)}:${two(Math.floor(s / 60) % 60)}:${two(s % 60)}` : `${Math.floor(s / 60)}:${two(s % 60)}`;
}

/** After the rebuild the dialog offered: did the session get its own git clone (devd adoptOlder)? */
export function rebuiltMessage(session: unknown): string {
  const bare = (session as { bare?: unknown } | null)?.bare;
  return typeof bare === "string" && bare
    ? "Rebuilt — the session now has its own git clone. Create the link."
    : "Rebuilt, but the session could not be moved onto its own git clone, so it still cannot be shared. The reason is in the devd log (session-bare-failed).";
}
/** devd refused to start a rebuild because one is already running (`running: true` on the 409) — follow it. */
export function rebuildRunning(err: unknown): boolean {
  const body = (err as { body?: unknown } | null)?.body;
  return typeof body === "object" && body !== null && (body as { running?: unknown }).running === true;
}
/** devd no longer knows a rebuild the panel was following (devd restarted, or its outcome expired). */
export const REBUILD_LOST = "devd no longer knows how this rebuild went (devd restarted?) — check the session before sharing it.";
export const REBUILD_NOTE = "Rebuilding restarts the session's container (its agent stops; the conversation can be resumed) and may take several minutes.";

/** Tainted sessions WITHOUT a live share — those with an active link are shown in the share list. */
export function taintedWithoutShare<S extends { id: string; tainted?: boolean }>(
  sessions: S[], shares: { session_id: string; expires_at: number }[], now = Date.now(),
): S[] {
  const live = new Set(shares.filter((s) => s.expires_at > now).map((s) => s.session_id));
  return sessions.filter((s) => s.tainted === true && !live.has(s.id));
}
