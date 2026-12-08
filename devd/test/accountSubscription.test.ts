import { expect, test } from "bun:test";
import { pollAccount, type PollerDeps } from "../src/accountPoller";
import type { ProfileDeps } from "../src/accountProfiles";
import { buildAccountViews } from "../src/accounts";
import { parseSubscription, PROFILE_URL } from "../src/accountSubscription";
import { ACCOUNT_POOL_DEFAULTS } from "../src/config";
import { getAccountSubscription, getAccountUsage, insertAccount, openDb } from "../src/db";

const NOW = 1_800_000_000_000;
const HOUR = 3600_000;

const PROFILE = {
  account: { email: "x@example.com" },
  organization: {
    billing_type: "stripe_subscription", subscription_status: "active",
    subscription_created_at: "2026-11-19T22:30:27.963962Z", plan_display_name: "Ultra",
  },
};

test("parseSubscription reads status, start, plan; missing fields are null, never invented", () => {
  expect(parseSubscription(PROFILE)).toEqual({
    status: "active", createdAt: Date.parse("2026-11-19T22:30:27.963962Z"), plan: "Ultra", billingType: "stripe_subscription",
  });
  expect(parseSubscription({ organization: {} })).toEqual({ status: null, createdAt: null, plan: null, billingType: null });
  expect(parseSubscription(null)).toEqual({ status: null, createdAt: null, plan: null, billingType: null });
});

function deps(profile: () => Response) {
  const db = openDb(":memory:");
  insertAccount(db, { id: "primary", label: "a", disabled: 0, quarantined_at: null, added_at: 0 });
  const urls: string[] = [];
  const profiles: ProfileDeps = {
    run: async (cmd) => cmd.includes("cat")
      ? { code: 0, stdout: JSON.stringify({ claudeAiOauth: { accessToken: "acc-1", refreshToken: "ref-1", expiresAt: NOW + 100 * HOUR } }), stderr: "" }
      : { code: 0, stdout: "", stderr: "" },
  };
  let now = NOW;
  const d: PollerDeps = {
    db, profiles,
    fetch: (async (url: string) => {
      urls.push(String(url));
      if (String(url) === PROFILE_URL) return profile();
      return new Response(JSON.stringify({ limits: [{ kind: "session", percent: 42, is_active: true }] }), { status: 200 });
    }) as unknown as typeof fetch,
    now: () => now, settings: () => ACCOUNT_POOL_DEFAULTS, leaseMaxAgeMs: 4 * HOUR,
  };
  return { d, db, urls, setNow: (t: number) => { now = t; } };
}

test("the poller stores the subscription and shows it in the account view", async () => {
  const { d, db } = deps(() => Response.json(PROFILE));
  await pollAccount(d, "primary");
  expect(getAccountSubscription(db, "primary")).toMatchObject({ status: "active", plan: "Ultra", fetched_at: NOW, error: null });
  expect(buildAccountViews(db, NOW, HOUR)[0].subscription).toEqual({
    status: "active", createdAt: Date.parse("2026-11-19T22:30:27.963962Z"), plan: "Ultra",
  });
});

test("the profile is read at most once a day", async () => {
  const { d, urls, setNow } = deps(() => Response.json(PROFILE));
  await pollAccount(d, "primary");
  setNow(NOW + 23 * HOUR);
  await pollAccount(d, "primary");
  expect(urls.filter((u) => u === PROFILE_URL).length).toBe(1);
  setNow(NOW + 25 * HOUR);
  await pollAccount(d, "primary");
  expect(urls.filter((u) => u === PROFILE_URL).length).toBe(2);
});

test("a failed profile read keeps the last values, records the error, and never touches the quota", async () => {
  let fail = false;
  const { d, db, setNow } = deps(() => (fail ? new Response("", { status: 500 }) : Response.json(PROFILE)));
  await pollAccount(d, "primary");
  fail = true;
  setNow(NOW + 25 * HOUR);
  await pollAccount(d, "primary");
  expect(getAccountSubscription(db, "primary")).toMatchObject({ status: "active", plan: "Ultra", error: "HTTP 500" });
  expect(getAccountUsage(db, "primary")).toMatchObject({ five_hour_pct: 42, error: null });
});

test("no subscription read yet → view says null", () => {
  const db = openDb(":memory:");
  insertAccount(db, { id: "primary", label: "a", disabled: 0, quarantined_at: null, added_at: 0 });
  expect(buildAccountViews(db, NOW, HOUR)[0].subscription).toBe(null);
});

test("the profile request has a timeout, so a hung call cannot stall quota polling", async () => {
  const db = openDb(":memory:");
  insertAccount(db, { id: "primary", label: "a", disabled: 0, quarantined_at: null, added_at: 0 });
  let signal: AbortSignal | undefined;
  const { fetchSubscription } = await import("../src/accountSubscription");
  await fetchSubscription("t", (async (_u: string, init: RequestInit) => { signal = init.signal ?? undefined; return Response.json(PROFILE); }) as unknown as typeof fetch);
  expect(signal).toBeInstanceOf(AbortSignal);
});
