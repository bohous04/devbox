// The inbox's usage block under the shelves: one weekly bar per account, at a glance. Pure, so the Apple apps can
// mirror it 1:1 (ios/DevboxApp/Stores/UsageBars.swift, same test cases).

import type { AccountView, CodexAccountView } from "./api";
import { measuredLabel, orderAccounts, resetCountdown, splitTierLabel, usageErrorView } from "./accountsView";

export const WEEK_MS = 7 * 86_400_000;
/** A measurement older than this is named in the row's title: devd polls an idle account every 5 minutes, so half an
 *  hour without one means the poller is stuck on it, not between two polls. */
const STALE_MS = 30 * 60_000;
/** Near the limit: Claude's at the pool's threshold (devd's config; 90 until it arrives, as on the Subscriptions
 *  page), Codex's, which has no pool, at 90. */
const DEFAULT_THRESHOLD = 90;

export type UsageProvider = "claude" | "codex";
const PROVIDER_LABEL: Record<UsageProvider, string> = { claude: "Claude", codex: "Codex" };

/** One account's row. `null` = not measured: drawn as "–", never as an empty (falsely zero) bar. `off` says why the
 *  account is out of the pool (it counts in no budget); `issue` why its number may be old (the row is dimmed). */
export interface UsageBarRow {
  provider: UsageProvider;
  id: string;
  label: string;
  weeklyPct: number | null;
  weeklyResetsAt: number | null;
  fiveHourPct: number | null;
  off: string | null;
  issue: string | null;
}

/** How much of the weekly window has elapsed, 0..1, from its reset: the pace marker. A bar past it burns faster than
 *  the week can sustain. */
export function paceFraction(resetsAt: number | null, now: number): number | null {
  if (resetsAt === null) return null;
  return Math.min(1, Math.max(0, (now - (resetsAt - WEEK_MS)) / WEEK_MS));
}

/** A window's number with its reset, void once the reset has passed (devd/accountPolicy effPct): the window started
 *  again and the stored number is the old week's, until the poller measures the new one. */
function current(pct: number | null, resetsAt: number | null, now: number): { pct: number | null; resetsAt: number | null } {
  return resetsAt !== null && resetsAt <= now ? { pct: null, resetsAt: null } : { pct, resetsAt };
}

/** Codex reports its windows by length, not name (subscriptionsView.codexWindowLabel): 300 min is the 5-hour one,
 *  10080 the weekly one, as the Subscriptions page reads them. */
function codexWindow(a: CodexAccountView, minutes: number) {
  return a.usage?.windows.find((w) => w.windowMinutes === minutes) ?? null;
}

function staleness(fetchedAt: number | null, now: number): string | null {
  return fetchedAt !== null && now - fetchedAt > STALE_MS ? measuredLabel(fetchedAt, now) : null;
}

/** The accounts the Subscriptions page lists, in its order: Claude's by the soonest weekly reset with room
 *  (orderAccounts), then Codex's as devd lists them. `null` = that list did not load. `thresholdPct` is the pool's
 *  (devd's config); undefined until it arrives, as on the Subscriptions page. */
export function usageBarRows(anthropic: AccountView[] | null, codex: CodexAccountView[] | null, now: number, thresholdPct?: number): UsageBarRow[] {
  const claude = orderAccounts(anthropic ?? [], now, thresholdPct).map((a): UsageBarRow => {
    const weekly = current(a.sevenDayPct, a.sevenDayResetsAt, now);
    const failing = usageErrorView(a.error, a.errorCount);
    return {
      provider: "claude", id: a.id, label: a.label,
      weeklyPct: weekly.pct, weeklyResetsAt: weekly.resetsAt, fiveHourPct: current(a.fiveHourPct, a.fiveHourResetsAt, now).pct,
      // Quarantine first, as the Subscriptions badge (accountStatus): it is the one to act on.
      off: a.quarantined ? "re-login needed" : a.disabled ? "disabled" : null,
      issue: failing && !failing.transient ? "usage unavailable" : staleness(a.fetchedAt, now),
    };
  });
  const chatgpt = (codex ?? []).map((a): UsageBarRow => {
    const w = codexWindow(a, 10080), h = codexWindow(a, 300);
    const weekly = current(w?.usedPct ?? null, w?.resetsAt ?? null, now);
    return {
      provider: "codex", id: a.id, label: a.label,
      weeklyPct: weekly.pct, weeklyResetsAt: weekly.resetsAt, fiveHourPct: current(h?.usedPct ?? null, h?.resetsAt ?? null, now).pct,
      off: a.disabled ? "disabled" : null,
      issue: a.usage === null ? null : a.usage.state !== "ok" ? "usage unavailable" : staleness(a.usage.fetchedAt, now),
    };
  });
  return [...claude, ...chatgpt];
}

/** The short name before a bar, so like marks tell apart: the address's own part, without the domain or the tier
 *  (accountTokens.withTierLabel's suffix). */
export function shortLabel(label: string): string {
  return splitTierLabel(label).name.split("@")[0]!;
}

export function nearLimit(r: UsageBarRow, thresholdPct: number | undefined): boolean {
  const at = r.provider === "claude" ? thresholdPct ?? DEFAULT_THRESHOLD : DEFAULT_THRESHOLD;
  return r.weeklyPct !== null && r.weeklyPct >= at;
}

/** A provider's accounts as one weekly budget, 100 % each: the owner reads five accounts as 500 %. An account out of
 *  the pool, or not measured, adds to neither side (counting it as 0 % used would understate the burn) and is named
 *  apart. Only for a provider with more than one account; a single one's row already says it all. */
export interface PooledUsage { provider: UsageProvider; usedPct: number; budgetPct: number; unmeasured: number; off: number }
export function pooledUsage(rows: UsageBarRow[]): PooledUsage[] {
  const out: PooledUsage[] = [];
  for (const provider of ["claude", "codex"] as const) {
    const mine = rows.filter((r) => r.provider === provider);
    if (mine.length < 2) continue;
    const live = mine.filter((r) => r.off === null);
    const measured = live.filter((r) => r.weeklyPct !== null);
    out.push({
      provider,
      usedPct: measured.reduce((sum, r) => sum + r.weeklyPct!, 0),
      budgetPct: 100 * measured.length,
      unmeasured: live.length - measured.length,
      off: mine.length - live.length,
    });
  }
  return out;
}

export function pooledLabel(p: PooledUsage): string {
  let text = `${PROVIDER_LABEL[p.provider]} ${Math.round(p.usedPct)}% of ${p.budgetPct}%`;
  if (p.unmeasured > 0) text += ` · ${p.unmeasured} unmeasured`;
  if (p.off > 0) text += ` · ${p.off} off`;
  return text;
}

/** The row's tooltip and accessibility label: the bar alone does not say which account it is, what the tick means,
 *  or why it is dimmed. */
export function usageBarTitle(r: UsageBarRow, now: number): string {
  const who = `${PROVIDER_LABEL[r.provider]} · ${r.label}`;
  let text: string;
  if (r.weeklyPct === null) text = `${who} — weekly not measured yet`;
  else {
    const pace = paceFraction(r.weeklyResetsAt, now);
    const reset = r.weeklyResetsAt === null ? "reset time unknown"
      : `${resetCountdown(r.weeklyResetsAt, now)}, ${Math.round(pace! * 100)}% of the week gone`;
    const fiveHour = r.fiveHourPct === null ? "" : ` · 5-hour ${Math.round(r.fiveHourPct)}%`;
    text = `${who} — weekly ${Math.round(r.weeklyPct)}%, ${reset}${fiveHour}`;
  }
  for (const note of [r.off, r.issue]) if (note !== null) text += ` · ${note}`;
  return text;
}
