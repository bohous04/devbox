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
import { getSession, leaseHistory, logEvent } from "./db";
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
  const g = gate(i, i.rateLimited || (cur !== undefined && isExhausted(cur, now, settings.thresholdPct)));
  if (g) return g;
  const from = i.current!;
  const d = chooseAccount({
    candidates: i.candidates.filter((a) => a.id !== from), current: null, lastSwitchAt: null,
    now, force: false, project: i.project, repo: i.repo, settings,
  });
  if (d.accountId === null || d.exhausted) {
    const allowed = allowedAccounts(i.candidates.filter((a) => !a.disabled && !a.quarantined), i.project, i.repo, settings);
    const resetsAt = soonest(allowed.map((a) => timeToClear(a, now, settings.thresholdPct)));
    return { kind: "stuck", from, why: d.accountId === null ? "no-other-account" : "all-exhausted", resetsAt };
  }
  // A turn the account refused would fail again: the cooldown only holds the threshold path.
  if (!i.rateLimited && i.lastSwitchAt !== null && now - i.lastSwitchAt < settings.cooldownMinutes * 60_000) {
    return { kind: "stay", why: "cooldown" };
  }
  return { kind: "switch", from, to: d.accountId, cause: i.rateLimited ? `${from} hit its usage limit` : overCause(cur!, now, settings.thresholdPct) };
}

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
  const g = gate(i, i.rateLimited || (cur !== undefined && codexLimitLive(cur, now)));
  if (g) return g;
  const from = i.current!;
  const to = chooseCodexAccount(i.accounts.filter((a) => a.id !== from), i.preferred, now);
  if (to === null || codexLimitLive(to, now)) {
    const allowed = i.accounts.filter((a) => codexAccountUsable(a) && (i.preferred === null || a.id === i.preferred));
    const resetsAt = soonest(allowed.filter((a) => codexLimitLive(a, now)).map((a) => codexClearsAt(a, now)));
    return { kind: "stuck", from, why: to === null ? "no-other-account" : "all-exhausted", resetsAt };
  }
  return { kind: "switch", from, to: to.id, cause: i.rateLimited ? `${from} hit its usage limit` : `${from} reached its usage limit` };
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
  private log: (msg: string) => void;

  constructor(private d: ChatAutoSwitchDeps) {
    this.log = d.log ?? ((msg) => console.error(msg));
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
      try { limited = this.d.switcher.target(sessionId).account; }
      catch (err) { this.log(`chat auto-switch ${sessionId}: ${err instanceof Error ? err.message : String(err)}`); }
    }
    // After the frame that carried it is applied: a queued run that starts right behind it is then visible as running.
    queueMicrotask(() => void this.check(sessionId, limited));
  }

  /** The account poller's tick: the running chat sessions. */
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
    const common: Common = {
      enabled: settings.autoSwitchChats, now, rateLimited, current: target.account,
      runActive: store.snapshot({ limit: 0 }).runs.some((r) => r.endedSeq === null),
      switchPending: this.d.switcher.switchPending(sessionId),
    };
    let d: AutoSwitchDecision;
    if (target.harness === "claude") {
      const history = leaseHistory(this.d.db, "devbox", sessionId);
      // The cooldown counts from the move to the account the session runs on; the lease follows a confirmed switch.
      const lastSwitchAt = leaseAccount(history) === target.account ? leaseSwitchAt(history) : null;
      d = decideClaude({ ...common, candidates: toCandidates(this.d.db), project: s.project, repo: s.repo, lastSwitchAt, settings });
    } else {
      const { accounts, preferredAccountId } = this.d.codexAccounts.list();
      d = decideCodex({ ...common, accounts, preferred: preferredAccountId });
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
    const notice = `Account switched automatically: ${d.from} → ${d.to} (${d.cause}${rateLimited ? "; your last message was not resent, send it again" : ""})`;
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
    }
    this.episodes.delete(sessionId);
    this.log(`chat auto-switch ${sessionId}: ${d.from} → ${d.to} (${d.cause})`);
    logEvent(this.d.db, sessionId, "chat-auto-switch", { outcome: "switched", harness: target.harness, from: d.from, to: d.to, cause: d.cause, rateLimited });
  }
}

function stuckNotice(d: Extract<AutoSwitchDecision, { kind: "stuck" }>): string {
  if (d.why === "no-other-account") {
    return `Account ${d.from} is at its limit and this session may use no other account (a pin, single-account mode, the preferred Codex account, or the others are unusable), so it stays on ${d.from}.`;
  }
  const at = d.resetsAt === null ? "unknown" : new Date(d.resetsAt).toLocaleString("en-GB", { timeZone: process.env.DEVD_TZ || undefined, timeZoneName: "short" });
  return `Every account this session may use is at its limit, so it stays on ${d.from}; the next reset: ${at}.`;
}
