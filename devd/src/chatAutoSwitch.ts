// Automatic account switching of chat sessions: the pool works as one budget. When a chat session's account runs
// out, devd moves the session to another account between turns, through the switch the composer's account picker
// sends (chatSwitch.ts: the bridge applies it between turns, the DB follows its confirmation). A running turn is never
// touched. tmux sessions keep the manual `dev switch`: restarting their panes would kill a turn (accountAlerts.ts).
//
// Two triggers: a run's end (one that failed on the usage limit, `run.failed{reason:"rate-limited"}`, moves at once
// and bypasses the cooldown; a bridge too old to report the reason only gets the threshold path) and the account
// poller's tick (an idle session whose account crossed the threshold). The decision is the pure decideClaude /
// decideCodex; ChatAutoSwitch only feeds and acts on it. The failed message is never resent: the user resends it.

import type { Database } from "bun:sqlite";
import type { LoggedEvent } from "../../shared/thread";
import { currentAccount as leaseAccount, lastSwitchAt as leaseSwitchAt } from "./accountLease";
import { allowedAccounts, chooseAccount, isExhausted, timeToClear, windowOver, type AccountCandidate } from "./accountPolicy";
import { toCandidates } from "./accounts";
import { AgentDisconnected, CommandFailed } from "./bridgeLink";
import { SwitchRefused, type ChatSwitch } from "./chatSwitch";
import { chooseCodexAccount, codexAccountUsable, codexLimitLive, type CodexAccountView } from "./codexAccounts";
import type { AccountPoolSettings } from "./config";
import { getAccountUsage, getSession, leaseHistory, logEvent } from "./db";
import type { ThreadStore } from "./threadStore";

export type StayReason = "disabled" | "no-account" | "not-exhausted" | "run-active" | "switch-pending" | "cooldown";
export type AutoSwitchDecision =
  | { kind: "stay"; why: StayReason }
  | { kind: "switch"; from: string; to: string; cause: string }
  /** The current account is out and the session may go nowhere else: every allowed account is out too, or none is
   *  allowed besides it (a pin, single-account mode, the preferred Codex account, or the rest unusable). */
  | { kind: "stuck"; from: string; why: "all-exhausted" | "no-other-account"; resetsAt: number | null };

interface Common {
  enabled: boolean;
  /** A run is going or queued: a switch now would wait for it anyway, and the next run end checks again. */
  runActive: boolean;
  /** A switch is being sent or awaits the bridge's confirmation, or the bridge awaits its target. */
  switchPending: boolean;
  /** The run that just ended failed on the usage limit: the account is out whatever the measured numbers say. */
  rateLimited: boolean;
  /** Accounts of this pool that refused a turn earlier and are still held out (limitHolds): out for the decision,
   *  whatever their numbers say, so a session does not bounce back onto one. */
  limited: ReadonlySet<string>;
  /** The account the session runs on; null when it runs on none of the pool. */
  current: string | null;
  now: number;
}
export interface ClaudeInput extends Common {
  candidates: AccountCandidate[];
  project: string; repo: string;
  /** When the session moved to its current account (lease history); null = never moved. */
  lastSwitchAt: number | null;
  settings: AccountPoolSettings;
}
export interface CodexInput extends Common {
  accounts: CodexAccountView[];
  /** The Codex pool's preferred account: new sessions get only it, so it holds a session like a pin. */
  preferred: string | null;
}

/** The guards both pools share; null = the current account is out and nothing holds the move back. */
function gate(i: Common, exhausted: boolean): AutoSwitchDecision | null {
  if (!i.enabled) return { kind: "stay", why: "disabled" };
  if (i.current === null) return { kind: "stay", why: "no-account" };
  if (!exhausted) return { kind: "stay", why: "not-exhausted" };
  if (i.runActive) return { kind: "stay", why: "run-active" };
  if (i.switchPending) return { kind: "stay", why: "switch-pending" };
  return null;
}

/** How long an account that refused a turn stays out at least, when its numbers do not show the limit. */
export const LIMIT_HOLD_MS = 30 * 60_000;

/** Whether an account that refused a turn at `since` is still out. Measured over the limit: until that window resets.
 *  Otherwise the numbers lag behind the refusal: until LIMIT_HOLD_MS passed and a successful measurement taken after
 *  the refusal (`measuredAt`, null = none succeeded) shows it under the threshold. */
export function limitHolds(since: number, m: { over: boolean; measuredAt: number | null }, now: number): boolean {
  return m.over || now - since < LIMIT_HOLD_MS || m.measuredAt === null || m.measuredAt <= since;
}

const soonest = (times: number[]): number | null => {
  const t = Math.min(...times);
  return Number.isFinite(t) ? t : null;
};

/** Anthropic pool. The target is what a lease would get (chooseAccount, pins and single-account mode included) with
 *  the current account taken out. Hysteresis needs no margin here: only an account over the threshold is left, and
 *  only for one under it, so the session moves again only once that one crosses the threshold itself. */
export function decideClaude(i: ClaudeInput): AutoSwitchDecision {
  const { settings, now } = i;
  const cur = i.candidates.find((a) => a.id === i.current);
  const refused = refusedTurn(i);
  const g = gate(i, refused || (cur !== undefined && isExhausted(cur, now, settings.thresholdPct)));
  if (g) return g;
  const from = i.current!;
  const others = i.candidates.filter((a) => a.id !== from);
  const pick = (candidates: AccountCandidate[]) => chooseAccount({
    candidates, current: null, lastSwitchAt: null, now, force: false, project: i.project, repo: i.repo, settings,
  });
  const d = pick(others.filter((a) => !i.limited.has(a.id)));
  if (d.accountId === null || d.exhausted) {
    const allowed = allowedAccounts(i.candidates.filter((a) => !a.disabled && !a.quarantined), i.project, i.repo, settings);
    const resetsAt = soonest(allowed.map((a) => timeToClear(a, now, settings.thresholdPct)));
    // Accounts that refused a turn are out, not barred: "no other account" only when the policy allows none at all.
    const barred = d.accountId === null && pick(others).accountId === null;
    return { kind: "stuck", from, why: barred ? "no-other-account" : "all-exhausted", resetsAt };
  }
  // A turn the account refused would fail again: the cooldown only holds the threshold path.
  if (!refused && i.lastSwitchAt !== null && now - i.lastSwitchAt < settings.cooldownMinutes * 60_000) {
    return { kind: "stay", why: "cooldown" };
  }
  return { kind: "switch", from, to: d.accountId, cause: refused ? `${from} hit its usage limit` : overCause(cur!, now, settings.thresholdPct) };
}

/** The current account refused a turn: just now, or earlier and it is still held out. */
const refusedTurn = (i: Common): boolean => i.current !== null && (i.rateLimited || i.limited.has(i.current));

/** Which window put the account over the threshold; the weekly one when both did (it lasts longer). */
function overCause(a: AccountCandidate, now: number, thresholdPct: number): string {
  const weekly = windowOver(a.sevenDayPct, a.sevenDayResetsAt, now, thresholdPct);
  const pct = Math.round((weekly ? a.sevenDayPct : a.fiveHourPct)!);
  return `${a.id} at ${pct}% of the ${weekly ? "weekly" : "5-hour"} limit`;
}

/** Codex pool: an account is out once it reported its limit (codexLimitLive); the target is the Codex pool's own
 *  launch choice (chooseCodexAccount) without the current account. No cooldown: an account that reported its limit
 *  stays out until its window resets, so the session cannot flip back meanwhile. */
export function decideCodex(i: CodexInput): AutoSwitchDecision {
  const { now } = i;
  const cur = i.accounts.find((a) => a.id === i.current);
  const refused = refusedTurn(i);
  const g = gate(i, refused || (cur !== undefined && codexLimitLive(cur, now)));
  if (g) return g;
  const from = i.current!;
  const others = i.accounts.filter((a) => a.id !== from);
  const to = chooseCodexAccount(others.filter((a) => !i.limited.has(a.id)), i.preferred, now);
  if (to === null || codexLimitLive(to, now)) {
    const allowed = i.accounts.filter((a) => codexAccountUsable(a) && (i.preferred === null || a.id === i.preferred));
    const resetsAt = soonest(allowed.filter((a) => codexLimitLive(a, now)).map((a) => codexClearsAt(a, now)));
    const barred = to === null && chooseCodexAccount(others, i.preferred, now) === null;
    return { kind: "stuck", from, why: barred ? "no-other-account" : "all-exhausted", resetsAt };
  }
  return { kind: "switch", from, to: to.id, cause: refused ? `${from} hit its usage limit` : `${from} reached its usage limit` };
}

/** codexLimitLive holds while any measured window has not reset: the account is back once the last of them does. */
function codexClearsAt(a: CodexAccountView, now: number): number {
  const pending = (a.usage?.windows ?? []).filter((w) => w.usedPct !== null).map((w) => w.resetsAt ?? Number.POSITIVE_INFINITY).filter((t) => t > now);
  return pending.length ? Math.max(...pending) : Number.POSITIVE_INFINITY;
}

export interface ChatAutoSwitchDeps {
  db: Database;
  switcher: Pick<ChatSwitch, "switch" | "target" | "switchPending">;
  threads: (sessionId: string) => ThreadStore;
  claudePool: () => AccountPoolSettings;
  codexAccounts: { list(): { accounts: CodexAccountView[]; preferredAccountId: string | null } };
  /** The session's bridge link is up and handshaken: a switch over a link that is down could not be sent. */
  connected: (sessionId: string) => boolean;
  now: () => number;
  log?: (msg: string) => void;
}

/** One exhaustion episode of a session: its account (harness:account) while that one stays out. */
interface Episode { key: string; stuckNoticed: boolean; failNoticed: boolean; failedAt: number | null }

/** Refusals that only mean "not now" (a user's switch or run got there first, the link dropped): the next trigger
 *  tries again, nothing to tell the user. */
function transient(e: unknown): boolean {
  if (e instanceof AgentDisconnected) return true;
  // The bridge's own refusal (serve.ts refuseWhileRunning / refuseWhileSwitching): a message the user sent while devd
  // attached the profile, or a switch of the user's, got there first.
  if (e instanceof CommandFailed && /a run is active or queued|a switch is in progress/.test(e.message)) return true;
  return e instanceof SwitchRefused && ["run-active", "switch-in-progress", "switch-unconfirmed"].includes(e.code);
}

export class ChatAutoSwitch {
  private checking = new Set<string>();
  /** A trigger that came while the session was being checked: checked again right after, with the account a
   *  rate-limited run named (null = none). */
  private again = new Map<string, string | null>();
  private episodes = new Map<string, Episode>();
  /** Accounts that refused a turn ("harness:account" → when), across sessions: one account's limit is every session's. */
  private limits = new Map<string, number>();
  /** Sessions whose automatic switch is being sent. */
  private switching = new Set<string>();
  private log: (msg: string) => void;

  constructor(private d: ChatAutoSwitchDeps) {
    this.log = d.log ?? ((msg) => console.error(msg));
  }

  /** An automatic switch of the session is under way: the poller's "switch it" alert leaves the session out. */
  moving(sessionId: string): boolean {
    return this.switching.has(sessionId);
  }

  /** The session ended or stopped. */
  drop(sessionId: string): void {
    this.episodes.delete(sessionId);
    this.again.delete(sessionId);
  }

  /** Bridge events: a run's end is a trigger. resume-failed/open-failed are no run (chatSwitch handles them). */
  onEvent(sessionId: string, e: LoggedEvent): void {
    const ev = e.event;
    if (ev.type !== "run.completed" && ev.type !== "run.failed" && ev.type !== "run.interrupted") return;
    if (ev.type === "run.failed" && (ev.error === "resume-failed" || ev.error === "open-failed")) return;
    // The limit belongs to the account the run ran on, the current one now: a check that only runs after a switch
    // must not take it for the new account's.
    let limited: string | null = null;
    if (ev.type === "run.failed" && ev.reason === "rate-limited") {
      try {
        const t = this.d.switcher.target(sessionId);
        limited = t.account;
        if (t.account !== null) this.limits.set(`${t.harness}:${t.account}`, this.d.now());
      } catch (err) { this.log(`chat auto-switch ${sessionId}: ${err instanceof Error ? err.message : String(err)}`); }
    }
    // After the frame that carried it is applied: a queued run that starts right behind it is then visible as running.
    queueMicrotask(() => void this.check(sessionId, limited));
  }

  /** The account poller's tick: the running chat sessions. The poller does not wait for it (a switch may take up to
   *  SWITCH_TIMEOUT_MS); the sessions it moves are `moving` as soon as it returns its promise. */
  async sweep(sessionIds: string[]): Promise<void> {
    await Promise.all(sessionIds.map((id) => this.check(id, null)));
  }

  /** `limited`: the account a rate-limited run ran on, null for any other trigger. */
  async check(sessionId: string, limited: string | null): Promise<void> {
    if (this.checking.has(sessionId)) {
      this.again.set(sessionId, limited ?? this.again.get(sessionId) ?? null);
      return;
    }
    this.checking.add(sessionId);
    try {
      await this.evaluate(sessionId, limited);
    } catch (e) {
      this.log(`chat auto-switch ${sessionId}: ${e instanceof Error ? e.message : String(e)}`);
    } finally {
      this.checking.delete(sessionId);
    }
    const next = this.again.get(sessionId);
    if (next !== undefined) {
      this.again.delete(sessionId);
      await this.check(sessionId, next);
    }
  }

  private async evaluate(sessionId: string, limited: string | null): Promise<void> {
    if (!this.d.connected(sessionId)) return;
    const s = getSession(this.d.db, sessionId);
    if (!s) return;
    const target = this.d.switcher.target(sessionId);
    // ACP agents run on their own CLI login: no pool.
    if (target.harness !== "claude" && target.harness !== "codex") return;
    const store = this.d.threads(sessionId);
    const settings = this.d.claudePool();
    const now = this.d.now();
    const rateLimited = limited !== null && limited === target.account;
    const common = {
      enabled: settings.autoSwitchChats, now, rateLimited, current: target.account,
      runActive: store.snapshot({ limit: 0 }).runs.some((r) => r.endedSeq === null),
      switchPending: this.d.switcher.switchPending(sessionId),
    };
    let d: AutoSwitchDecision;
    if (target.harness === "claude") {
      const history = leaseHistory(this.d.db, "devbox", sessionId);
      // The cooldown counts from the move to the account the session runs on; the lease follows a confirmed switch.
      const lastSwitchAt = leaseAccount(history) === target.account ? leaseSwitchAt(history) : null;
      const candidates = toCandidates(this.d.db);
      const limited = this.heldLimits("claude", now, (id) => {
        const c = candidates.find((a) => a.id === id);
        const row = getAccountUsage(this.d.db, id);
        // A failed poll rewrites fetched_at over the old numbers: only a successful one is a measurement.
        return { over: c !== undefined && isExhausted(c, now, settings.thresholdPct), measuredAt: row && row.error === null ? row.fetched_at : null };
      });
      d = decideClaude({ ...common, limited, candidates, project: s.project, repo: s.repo, lastSwitchAt, settings });
    } else {
      const { accounts, preferredAccountId } = this.d.codexAccounts.list();
      const limited = this.heldLimits("codex", now, (id) => {
        const a = accounts.find((x) => x.id === id);
        return { over: a !== undefined && codexLimitLive(a, now), measuredAt: a?.usage && a.usage.error === null ? a.usage.fetchedAt : null };
      });
      d = decideCodex({ ...common, limited, accounts, preferred: preferredAccountId });
    }

    if (d.kind === "stay") {
      // The account is fine again (or the session left the pool): a later exhaustion is a new episode.
      if (d.why === "not-exhausted" || d.why === "no-account" || d.why === "disabled") this.episodes.delete(sessionId);
      return;
    }
    const key = `${target.harness}:${d.from}`;
    let ep = this.episodes.get(sessionId);
    if (ep?.key !== key) {
      ep = { key, stuckNoticed: false, failNoticed: false, failedAt: null };
      this.episodes.set(sessionId, ep);
    }
    if (d.kind === "stuck") {
      if (ep.stuckNoticed) return;
      ep.stuckNoticed = true;
      store.addNotice(stuckNotice(d), now, "warn");
      logEvent(this.d.db, sessionId, "chat-auto-switch", { outcome: "stuck", harness: target.harness, from: d.from, why: d.why, resetsAt: d.resetsAt, rateLimited });
      return;
    }
    // A switch that failed is not retried in a loop: the next attempt waits the pool's cooldown.
    if (ep.failedAt !== null && now - ep.failedAt < settings.cooldownMinutes * 60_000) return;
    // This session's own last turn failed on the limit (not only another session's on the same account).
    const lastFailed = store.snapshot({ limit: 0 }).runs.at(-1)?.failureReason === "rate-limited";
    const notice = `Account switched automatically: ${d.from} → ${d.to} (${d.cause}${lastFailed ? "; your last message was not resent, send it again" : ""})`;
    this.switching.add(sessionId);
    try {
      await this.d.switcher.switch(sessionId, { kind: "account", accountId: d.to }, { notice });
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      if (transient(e)) {
        this.log(`chat auto-switch ${sessionId}: ${d.from} → ${d.to} not now: ${msg}`);
        return;
      }
      ep.failedAt = now;
      this.log(`chat auto-switch ${sessionId}: ${d.from} → ${d.to} failed: ${msg}`);
      logEvent(this.d.db, sessionId, "chat-auto-switch", { outcome: "failed", harness: target.harness, from: d.from, to: d.to, cause: d.cause, rateLimited, error: msg });
      if (!ep.failNoticed) {
        ep.failNoticed = true;
        store.addNotice(`Automatic account switch ${d.from} → ${d.to} failed: ${msg}. The session stays on ${d.from}; switch the account in the composer.`, now, "warn");
      }
      return;
    } finally {
      this.switching.delete(sessionId);
    }
    this.episodes.delete(sessionId);
    this.log(`chat auto-switch ${sessionId}: ${d.from} → ${d.to} (${d.cause})`);
    logEvent(this.d.db, sessionId, "chat-auto-switch", { outcome: "switched", harness: target.harness, from: d.from, to: d.to, cause: d.cause, rateLimited });
  }

  /** The accounts of `harness`'s pool still held out after refusing a turn; released ones are forgotten. */
  private heldLimits(harness: string, now: number, measure: (id: string) => { over: boolean; measuredAt: number | null }): Set<string> {
    const held = new Set<string>();
    for (const [key, since] of this.limits) {
      if (!key.startsWith(`${harness}:`)) continue;
      const id = key.slice(harness.length + 1);
      if (limitHolds(since, measure(id), now)) held.add(id);
      else this.limits.delete(key);
    }
    return held;
  }
}

function stuckNotice(d: Extract<AutoSwitchDecision, { kind: "stuck" }>): string {
  if (d.why === "no-other-account") {
    return `Account ${d.from} is at its limit and this session may use no other account (a pin, single-account mode, the preferred Codex account, or the others are unusable), so it stays on ${d.from}.`;
  }
  const at = d.resetsAt === null ? "unknown" : new Date(d.resetsAt).toLocaleString("en-GB", { timeZone: process.env.DEVD_TZ || undefined, timeZoneName: "short" });
  return `Every account this session may use is at its limit, so it stays on ${d.from}; the next reset: ${at}.`;
}
