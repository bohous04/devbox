// Moves every running session off an account before the account is removed. Removing it wipes its profile
// (removeProfile), and every Claude still on that profile is signed out at once: on 2026-12-25 an account was removed
// under five running sessions, each ended on "Not logged in", and the /login typed there filled the wiped profile with
// a login and transcripts devd did not know about.
//
// All or nothing for the account: it is wiped only after a second look at the processes finds nobody on it. A session
// that works, holds typed text or waits in a dialog is never touched; then nothing is switched and the caller says why.

import type { Database } from "bun:sqlite";
import { PANE_SCREEN, type PaneScreen } from "../../shared/mirrorProbes";
import { profilePath } from "./accountProfiles";
import type { SwitchAccountResult } from "./accountSwitch";
import { specFor } from "./agents";
import {
  claudeProcsUnder, distinctPanes, paneConfigDir, parsePanes, parseProcTree, PANES_CMD, PS_TREE_CMD, type RestartDeps,
} from "./ccUpkeep";
import { getAccount, leaseHistory, listSessions, setAccountDisabled, type SessionRow } from "./db";
import { isMacSession } from "./macGate";

export interface MovedSession { sessionId: string; accountId: string }
export interface BlockedSession { sessionId: string; reason: string }
export type VacateResult = { ok: true; moved: MovedSession[] } | { ok: false; moved: MovedSession[]; blocked: BlockedSession[] };

export interface VacateDeps {
  db: Database;
  exec: RestartDeps["exec"];
  now: () => number;
  turnInProgress: (sessionId: string) => boolean;
  /** A switch, start or restart of the session is under way: it may be about to run on any account. */
  changing: (session: SessionRow) => boolean;
  switchAccount: (sessionId: string) => Promise<SwitchAccountResult>;
  /** Chat sessions: the Claude account the bridge is on (null = none or another harness), and the switch between turns. */
  chatAccount: (sessionId: string) => string | null;
  switchChat: (sessionId: string) => Promise<void>;
}

const message = (e: unknown): string => (e instanceof Error ? e.message : String(e));

interface ClaudePane { target: string; pid: number; dir: string }

/** The panes of a terminal session that run Claude, and the profile each runs on. Read from the processes: a lease is only a record (see
 *  accountSwitch.ts). Throws when it cannot tell: "nobody is on it" must never be a guess. */
async function claudePanes(d: VacateDeps, s: SessionRow): Promise<ClaudePane[]> {
  const [list, ps] = await Promise.all([d.exec(s.container, PANES_CMD, 15_000), d.exec(s.container, PS_TREE_CMD, 15_000)]);
  if (list.code !== 0 || list.timedOut || ps.code !== 0 || ps.timedOut) throw new Error("its terminal could not be read");
  const procs = parseProcTree(ps.stdout);
  const out: ClaudePane[] = [];
  for (const p of distinctPanes(parsePanes(list.stdout))) {
    const claude = claudeProcsUnder(p.pid, procs)[0];
    if (!claude) continue;
    const current = await paneConfigDir(d, s.container, claude.pid);
    if (current === null) throw new Error("the account its Claude runs on could not be read");
    out.push({ target: p.target, pid: claude.pid, dir: current });
  }
  return out;
}

/** `panes`: every Claude pane of the session, not only those on the account: a switch restarts them all. */
interface Occupant { s: SessionRow; panes: ClaudePane[] }

// A starting session takes its lease seconds before its Claude runs.
const START_GRACE_MS = 2 * 60_000;

async function occupants(d: VacateDeps, id: string): Promise<{ on: Occupant[]; unknown: BlockedSession[] }> {
  const on: Occupant[] = [], unknown: BlockedSession[] = [];
  // A Mac session runs on the Mac's own copy of the profile, which the removal does not touch.
  const running = listSessions(d.db).filter((s) => s.status === "running" && !isMacSession(s));
  await Promise.all(running.map(async (s) => {
    try {
      // Before the agent: a switch to Claude writes the new agent only once it is done.
      if (d.changing(s)) throw new Error("it is being switched or restarted, try again in a moment");
      if (!specFor(s.agent).anthropicAccount) return;
      if (s.runtime === "chat") { if (d.chatAccount(s.id) === id) on.push({ s, panes: [] }); return; }
      const panes = await claudePanes(d, s);
      // Again after the read: a switch that began meanwhile has no Claude between its /exit and the new start.
      if (d.changing(s)) throw new Error("it is being switched or restarted, try again in a moment");
      if (panes.some((p) => p.dir === profilePath(id))) on.push({ s, panes });
      else if (leaseHistory(d.db, "devbox", s.id).some((l) => l.account_id === id && l.released_at === null && d.now() - l.created_at < START_GRACE_MS)) {
        throw new Error("it is just starting on the account, try again in two minutes");
      }
    } catch (e) { unknown.push({ sessionId: s.id, reason: message(e) }); }
  }));
  return { on, unknown };
}

const SCREEN_REASON: Record<Exclude<PaneScreen, "ready">, string> = {
  draft: "text is typed into its prompt",
  busy: "it is working, or a command runs in its background",
  scrolled: "its terminal is scrolled back",
  dialog: "it waits for an answer in the terminal",
  unknown: "its state could not be read from the terminal",
};

/** Why the session must not be restarted now, or null. */
async function busy(d: VacateDeps, { s, panes }: Occupant): Promise<string | null> {
  if (d.turnInProgress(s.id)) return "it is working";
  for (const { target, pid } of panes) {
    const r = await d.exec(s.container, ["python3", "-I", "-c", PANE_SCREEN, target, String(pid), "claude", "0", "claude", ""], 15_000);
    const screen = r.stdout.trim();
    if (r.code !== 0 || r.timedOut || screen !== "ready") {
      return SCREEN_REASON[screen as keyof typeof SCREEN_REASON] ?? "its terminal could not be read";
    }
  }
  return null;
}

/** Switches one session; the reason it failed, or the account it went to. */
async function move(d: VacateDeps, o: Occupant): Promise<{ to: string } | { reason: string }> {
  const { s } = o;
  try {
    // Once more right before it is restarted: the user may have typed since the first look.
    const reason = await busy(d, o);
    if (reason !== null) return { reason };
    if (s.runtime === "chat") {
      await d.switchChat(s.id);
      const to = d.chatAccount(s.id);
      return to === null ? { reason: "the account it switched to is unknown" } : { to };
    }
    const r = await d.switchAccount(s.id);
    if (r.status === "no-account") return { reason: "no other account is available for it (check single-account mode and project accounts)" };
    if (r.status !== "switched" && r.status !== "unchanged" && r.status !== "failed") return { reason: `the switch was refused: ${r.status}` };
    const bad = r.status === "unchanged" ? [] : r.panes.filter((p) => p.outcome !== "restarted" && p.outcome !== "already-on-account");
    if (r.status === "failed" || bad.length) return { reason: `the switch did not finish (${bad.map((p) => p.outcome).join(", ") || "no Claude found"}); look at its terminal` };
    return { to: r.accountId };
  } catch (e) { return { reason: message(e) }; }
}

export async function vacateAccount(d: VacateDeps, id: string): Promise<VacateResult> {
  const before = getAccount(d.db, id);
  if (!before) throw new Error(`unknown account ${id}`);
  const moved: MovedSession[] = [];
  // Out of the pool first, so neither the switch below nor a session starting meanwhile picks it.
  setAccountDisabled(d.db, id, 1);
  let vacated = false;
  try {
    const { on, unknown } = await occupants(d, id);
    const blocked = [...unknown];
    await Promise.all(on.map(async (o) => {
      const reason = await busy(d, o).catch(message);
      if (reason !== null) blocked.push({ sessionId: o.s.id, reason });
    }));
    if (blocked.length) return { ok: false, moved, blocked };

    await Promise.all(on.map(async (o) => {
      const r = await move(d, o);
      if ("to" in r) moved.push({ sessionId: o.s.id, accountId: r.to });
      else blocked.push({ sessionId: o.s.id, reason: r.reason });
    }));
    if (blocked.length) return { ok: false, moved, blocked };

    const left = await occupants(d, id);
    blocked.push(...left.unknown, ...left.on.map(({ s }) => ({ sessionId: s.id, reason: "it still runs on the account" })));
    if (blocked.length) return { ok: false, moved, blocked };
    vacated = true;
    return { ok: true, moved };
  } finally {
    // The account stays, so it goes back to how the user had it.
    if (!vacated) setAccountDisabled(d.db, id, before.disabled);
  }
}
