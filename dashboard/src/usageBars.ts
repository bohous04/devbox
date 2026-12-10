// The inbox's usage block under the shelves: one weekly bar per account, at a glance. Pure, so the Apple apps can
// mirror it 1:1 (ios/DevboxApp/Stores/UsageBars.swift, same test cases).

import type { AccountView, CodexAccountView } from "./api";
import { orderAccounts, resetCountdown } from "./accountsView";

export const WEEK_MS = 7 * 86_400_000;

export type UsageProvider = "claude" | "codex";
const PROVIDER_LABEL: Record<UsageProvider, string> = { claude: "Claude", codex: "Codex" };

/** One account's row. `null` = not measured: drawn as "–", never as an empty (falsely zero) bar. */
export interface UsageBarRow {
  provider: UsageProvider;
  id: string;
  label: string;
  weeklyPct: number | null;
  weeklyResetsAt: number | null;
  fiveHourPct: number | null;
}

/** How much of the weekly window has elapsed, 0..1, from its reset: the pace marker. A bar past it burns faster than
 *  the week can sustain. A reset already passed reads as the whole week (the new window is not measured yet). */
export function paceFraction(resetsAt: number | null, now: number): number | null {
  if (resetsAt === null) return null;
  return Math.min(1, Math.max(0, (now - (resetsAt - WEEK_MS)) / WEEK_MS));
}

/** Codex reports its windows by length, not name (subscriptionsView.codexWindowLabel): 300 min is the 5-hour one,
 *  10080 the weekly one, as the Subscriptions page reads them. */
function codexWindow(a: CodexAccountView, minutes: number) {
  return a.usage?.windows.find((w) => w.windowMinutes === minutes) ?? null;
}

/** The accounts the Subscriptions page lists, in its order: Claude's by the soonest weekly reset with room
 *  (orderAccounts), then Codex's as devd lists them. `null` = that list did not load. `thresholdPct` is the pool's
 *  (devd's config); undefined until it arrives, as on the Subscriptions page. */
export function usageBarRows(anthropic: AccountView[] | null, codex: CodexAccountView[] | null, now: number, thresholdPct?: number): UsageBarRow[] {
  const claude = orderAccounts(anthropic ?? [], now, thresholdPct).map((a): UsageBarRow => ({
    provider: "claude", id: a.id, label: a.label,
    weeklyPct: a.sevenDayPct, weeklyResetsAt: a.sevenDayResetsAt, fiveHourPct: a.fiveHourPct,
  }));
  const chatgpt = (codex ?? []).map((a): UsageBarRow => {
    const weekly = codexWindow(a, 10080);
    return {
      provider: "codex", id: a.id, label: a.label,
      weeklyPct: weekly?.usedPct ?? null, weeklyResetsAt: weekly?.resetsAt ?? null,
      fiveHourPct: codexWindow(a, 300)?.usedPct ?? null,
    };
  });
  return [...claude, ...chatgpt];
}

/** A provider's accounts as one weekly budget, 100 % each: the owner reads five accounts as 500 %. An unmeasured
 *  account adds to neither side (counting it as 0 % used would understate the burn) and is named apart. Only for a
 *  provider with more than one account; a single one's row already says it all. */
export interface PooledUsage { provider: UsageProvider; usedPct: number; budgetPct: number; unmeasured: number }
export function pooledUsage(rows: UsageBarRow[]): PooledUsage[] {
  const out: PooledUsage[] = [];
  for (const provider of ["claude", "codex"] as const) {
    const mine = rows.filter((r) => r.provider === provider);
    if (mine.length < 2) continue;
    const measured = mine.filter((r) => r.weeklyPct !== null);
    out.push({
      provider,
      usedPct: measured.reduce((sum, r) => sum + r.weeklyPct!, 0),
      budgetPct: 100 * measured.length,
      unmeasured: mine.length - measured.length,
    });
  }
  return out;
}

export function pooledLabel(p: PooledUsage): string {
  const base = `${PROVIDER_LABEL[p.provider]} ${Math.round(p.usedPct)}% of ${p.budgetPct}%`;
  return p.unmeasured > 0 ? `${base} · ${p.unmeasured} unmeasured` : base;
}

/** The row's tooltip and accessibility label: the bar alone does not say which account it is. */
export function usageBarTitle(r: UsageBarRow, now: number): string {
  const who = `${PROVIDER_LABEL[r.provider]} · ${r.label}`;
  if (r.weeklyPct === null) return `${who} — weekly not measured yet`;
  const reset = r.weeklyResetsAt === null ? "reset time unknown" : resetCountdown(r.weeklyResetsAt, now);
  const fiveHour = r.fiveHourPct === null ? "" : ` · 5-hour ${Math.round(r.fiveHourPct)}%`;
  return `${who} — weekly ${Math.round(r.weeklyPct)}%, ${reset}${fiveHour}`;
}
