// Reading lease history for the selection policy. Pure functions over rows (newest
// first, as leaseHistory returns them) — testable without a DB.

import type { Database } from "bun:sqlite";
import { toCandidates } from "./accounts";
import { chooseAccount } from "./accountPolicy";
import type { AccountPoolSettings } from "./config";
import { insertLease, leaseHistory, type AccountLeaseRow, type LeaseClient } from "./db";

/** The account the client runs on now. Empty history = the client has never got anything. */
export function currentAccount(history: AccountLeaseRow[]): string | null {
  return history[0]?.account_id ?? null;
}

/** When the client moved to the CURRENT account. Returns the time of the OLDEST lease in
 *  the uninterrupted run with the same account — not the time of the last lease, otherwise
 *  every session start would reset the cooldown and it would never kick in. `null` = the
 *  client has never switched. */
export function lastSwitchAt(history: AccountLeaseRow[]): number | null {
  const current = currentAccount(history);
  if (current === null) return null;
  let started: number | null = null;
  for (const l of history) {
    if (l.account_id !== current) return started;
    started = l.created_at;
  }
  return null;   // the whole known history is one account → never switched
}

/** Which account each devbox session is running on right now — input is typically
 *  `activeLeases()`. Mac leases (`session_id === null`, a shim on the mac without a matching
 *  devd session) cannot be filed under any key, so they are skipped — otherwise the first
 *  of them could easily clobber a real devbox entry or add an entry with the key `null`. */
export function accountsBySession(leases: AccountLeaseRow[]): Map<string, string> {
  const m = new Map<string, string>();
  for (const l of leases) if (l.session_id !== null) m.set(l.session_id, l.account_id);
  return m;
}

/** Picks the account for a lease and records it. `project`/`repo` are explicit because a Mac
 *  session is leased BEFORE its row exists: reading them from the session row would silently
 *  ignore a project pin. CAUTION: never releases earlier leases of the same session (see the
 *  comment on the /api/accounts/lease route). */
export function leaseAccount(
  db: Database, settings: AccountPoolSettings,
  r: { client: LeaseClient; sessionId: string | null; label: string | null; project: string | null; repo: string | null; force?: boolean },
  now: number,
): { accountId: string | null; label: string | null; exhausted: boolean } {
  const history = leaseHistory(db, r.client, r.sessionId);
  const decision = chooseAccount({
    candidates: toCandidates(db),
    current: currentAccount(history),
    lastSwitchAt: lastSwitchAt(history),
    now, force: r.force ?? false,
    project: r.project, repo: r.repo,
    settings,
  });
  if (decision.accountId === null) return { accountId: null, label: null, exhausted: true };
  insertLease(db, {
    account_id: decision.accountId, client: r.client,
    session_id: r.sessionId, label: r.label, created_at: now, released_at: null,
  });
  return { accountId: decision.accountId, label: decision.label, exhausted: decision.exhausted };
}
