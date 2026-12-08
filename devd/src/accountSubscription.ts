// Subscription facts of a pooled Claude account, from the same first-party OAuth profile endpoint
// Claude Code itself calls (verified live 2026-12-08). The API reports when the subscription
// started, not when it renews — the dashboard estimates the renewal from the start
// (shared/accountOrder.ts nextMonthlyRenewal).

import { OAUTH_BETA, toEpochMs } from "./accountUsage";

export const PROFILE_URL = "https://api.anthropic.com/api/oauth/profile";

export interface Subscription {
  status: string | null; createdAt: number | null; plan: string | null; billingType: string | null;
}

const str = (v: unknown) => (typeof v === "string" && v !== "" ? v : null);

/** Never throws; whatever is missing stays null — nothing is guessed. */
export function parseSubscription(raw: unknown): Subscription {
  const org = raw && typeof raw === "object" ? (raw as { organization?: unknown }).organization : null;
  const o = org && typeof org === "object" ? org as Record<string, unknown> : {};
  return {
    status: str(o.subscription_status),
    createdAt: toEpochMs(o.subscription_created_at),
    plan: str(o.plan_display_name),
    billingType: str(o.billing_type),
  };
}

export async function fetchSubscription(accessToken: string, f: typeof fetch): Promise<Subscription> {
  // A timeout: the poll loop is serial, so one hung request would stop quota polling for everyone.
  const res = await f(PROFILE_URL, {
    headers: { Authorization: `Bearer ${accessToken}`, "anthropic-beta": OAUTH_BETA },
    signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return parseSubscription(await res.json());
}
