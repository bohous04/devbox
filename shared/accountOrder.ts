// Account ordering shared by the dashboard and the Discord board, so both list accounts the same
// way: the account whose weekly limit resets soonest while it still has room goes on top — its
// remaining weekly quota is the one about to be lost, so it should be used first.

export interface OrderView {
  id: string;
  weeklyPct: number | null;
  weeklyResetsAt: number | null;
  /** false = disabled, quarantined or not measurable; such accounts go last. */
  usable: boolean;
}

/** The weekly window is over the threshold and has not reset yet (same rule as the pool's
 *  `windowOver`, accountPolicy.ts). */
function weeklyFull(v: OrderView, now: number, thresholdPct: number): boolean {
  return v.weeklyPct !== null && v.weeklyPct >= thresholdPct && (v.weeklyResetsAt === null || v.weeklyResetsAt > now);
}

/** Groups: usable with weekly room → usable but weekly-exhausted → unusable. Within a group the
 *  soonest upcoming weekly reset first; an unknown or already passed reset sorts last. */
export function weeklyResetOrder<T>(items: T[], view: (t: T) => OrderView, now: number, thresholdPct: number): T[] {
  const key = (t: T) => {
    const v = view(t);
    const group = !v.usable ? 2 : weeklyFull(v, now, thresholdPct) ? 1 : 0;
    const reset = v.weeklyResetsAt !== null && v.weeklyResetsAt > now ? v.weeklyResetsAt : Number.POSITIVE_INFINITY;
    return { group, reset, id: v.id };
  };
  return items
    .map((t) => ({ t, k: key(t) }))
    .sort((a, b) => a.k.group - b.k.group || a.k.reset - b.k.reset || a.k.id.localeCompare(b.k.id))
    .map((x) => x.t);
}

/** Next renewal of a monthly subscription started at `createdAt`: the same day of the month and
 *  time (UTC), clamped to the month's last day. An ESTIMATE — the API reports only the start, and
 *  a plan change or annual billing moves the real date. */
export function nextMonthlyRenewal(createdAt: number, now: number): number {
  const c = new Date(createdAt);
  const at = (year: number, month: number) => {
    const lastDay = new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
    return Date.UTC(year, month, Math.min(c.getUTCDate(), lastDay),
      c.getUTCHours(), c.getUTCMinutes(), c.getUTCSeconds(), c.getUTCMilliseconds());
  };
  const n = new Date(now);
  let year = n.getUTCFullYear();
  let month = n.getUTCMonth();
  while (at(year, month) <= now) { month += 1; if (month === 12) { month = 0; year += 1; } }
  return at(year, month);
}
