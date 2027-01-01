import { createHash } from "node:crypto";
import type { Database } from "bun:sqlite";
import { dbEntry, type Catalog } from "./prodDb";
import type { DbOnboarding } from "./dbOnboarding";
import { getOperation } from "./operationStore";
import { getProposal, SETUP_ERROR, type WriteRow } from "./prodWrites";
import { logEvent } from "./db";

// One approval for a write whose database has no write access for that project yet: the owner approves the exact SQL
// together with the prepared access setup. The setup runs first; the SQL runs once, and only on the target of that setup.
// Approved writes of one project and database run in the order of their approval, so one approved later also waits here
// (without `setup_operation`) while an earlier one is not over.

/** How long after the approval the SQL may still start. Later the owner would no longer expect it. */
export const SETUP_APPROVAL_MS = 60 * 60_000;

export interface WriteSetup {
  /** `offered`: the approval of the write includes it. `running`: approved, the SQL waits for it. */
  state: "offered" | "running";
  fingerprint: string; server: string; database: string; access: "dml" | "migration";
  /** The same setup was approved before and failed; an approval tries it again. */
  retry: boolean; step: string | null;
}
export class SetupConflict extends Error {}

/** The server and the database behind the name that the agent used. */
export interface WriteTarget { server: string; database: string }

export const sqlDigest = (sql: string): string => createHash("sha256").update(sql).digest("hex");

export function createWriteSetup(d: {
  db: Database; catalog?: Catalog; onboarding: DbOnboarding;
  /** The newest access request of the write's project for its database. */
  requestOf: (w: WriteRow) => number | undefined;
  /** Why the write cannot run with the access that exists now. */
  blocked: (w: WriteRow) => string | null;
  projectExists: (session: string | null) => boolean;
  locked: () => boolean;
  run: (id: number) => Promise<unknown>;
  notify: (w: WriteRow, title: string, message: string) => void;
}) {
  function view(w: WriteRow): WriteSetup | null {
    if (w.status !== "blocked" || w.setup_approved_at && !w.setup_operation) return null;
    const id = d.requestOf(w), r = id === undefined ? undefined : d.onboarding.view(id);
    if (!r?.plan || !r.operationId) return null;
    const shown = { fingerprint: r.plan.fingerprint, server: r.plan.entry.server, database: r.plan.entry.db, access: r.plan.migrations ? "migration" as const : "dml" as const, step: r.step };
    if (w.setup_approved_at) return { ...shown, state: "running", retry: false };
    if (!r.plan.write || w.scope === "migration" && !r.plan.migrations) return null;
    const op = getOperation(d.db, r.operationId)?.status;
    if (r.state === "awaiting_approval" && op === "pending") return { ...shown, state: "offered", retry: false };
    if (r.state === "failed" && op === "failed") return { ...shown, state: "offered", retry: true };
    return null;
  }

  const place = (name: string): string | null => {
    const e = d.catalog && dbEntry(d.catalog, name);
    return e ? JSON.stringify([e.server, e.container, e.engine, e.db, d.catalog!.servers[e.server]]) : null;
  };
  /** Null for a write that is over and had no setup: the catalog may say something else by now. */
  function target(w: WriteRow): WriteTarget | null {
    const operation = w.setup_operation ? getOperation(d.db, w.setup_operation) : undefined;
    const plan = operation && d.onboarding.view(Number(JSON.parse(operation.params).requestId))?.plan;
    if (w.setup_operation) return plan?.fingerprint === w.setup_plan ? { server: plan!.entry.server, database: plan!.entry.db } : null;
    const s = view(w); if (s) return { server: s.server, database: s.database };
    const e = ["pending", "blocked", "approved"].includes(w.status) && d.catalog ? dbEntry(d.catalog, w.db) : undefined;
    return e ? { server: e.server, database: e.db } : null;
  }

  /** An approved write of the same project and database that is not over: its SQL runs, or it was approved before this one and waits. */
  function earlier(w: WriteRow): boolean {
    return !!d.db.query(`SELECT 1 FROM prod_writes WHERE session_id=?1 AND db=?2 AND id<>?3 AND (status='approved'
      OR status='blocked' AND setup_approved_at IS NOT NULL AND (?4 IS NULL OR setup_approved_at<?4))`).get(w.session_id, w.db, w.id, w.setup_approved_at);
  }
  /** The time of an approval is also its place in the order, so no two have the same. */
  const stamp = (): number => Math.max(Date.now(), ((d.db.query("SELECT MAX(setup_approved_at) AS last FROM prod_writes").get() as { last: number | null }).last ?? 0) + 1);

  /** After a failure the data may not be what the owner counted with, so whatever was approved after `w` asks them again. */
  function giveBack(w: WriteRow): void {
    d.db.query(`UPDATE prod_writes SET setup_operation=NULL,setup_plan=NULL,setup_approved_at=NULL,asked=NULL
      WHERE session_id IS ?1 AND db=?2 AND status='blocked' AND setup_approved_at IS NOT NULL AND (?3 IS NULL OR setup_approved_at>?3)`).run(w.session_id, w.db, w.setup_approved_at);
  }

  /** Approved, but an earlier one is not over. */
  function enqueue(w: WriteRow): boolean {
    return d.db.query("UPDATE prod_writes SET status='blocked',setup_plan=?,setup_approved_at=? WHERE id=? AND status='pending'").run(place(w.db), stamp(), w.id).changes > 0;
  }

  /** The approval holds for the SQL and the setup that the owner saw, not for whatever stands there now. */
  function approve(id: number, shown: { setup?: unknown; sql?: unknown }): void {
    const w = getProposal(d.db, id), setup = w && view(w);
    if (!w || setup?.state !== "offered") throw new SetupConflict("write is not ready for approval");
    if (shown.setup !== setup.fingerprint || shown.sql !== sqlDigest(w.sql)) throw new SetupConflict("the write or its access setup changed; review it again");
    const operation = d.onboarding.view(d.requestOf(w)!)!.operationId!;
    d.db.transaction(() => {
      const claimed = d.db.query("UPDATE prod_writes SET setup_operation=?,setup_plan=?,setup_approved_at=? WHERE id=? AND status='blocked' AND setup_approved_at IS NULL")
        .run(operation, setup.fingerprint, stamp(), id).changes;
      if (!claimed) throw new SetupConflict("write already decided");
      logEvent(d.db, w.session_id, "prod_write_approved", { id, db: w.db, scope: w.scope, exception: w.exception, setup: operation });
      if (setup.retry) d.onboarding.retry(operation); else d.onboarding.approve(operation);
    })();
  }

  /** What to do with an approved write now: wait, run the SQL, or give up with the reason. */
  function next(w: WriteRow): "wait" | "run" | string {
    if (Date.now() - w.setup_approved_at! >= SETUP_APPROVAL_MS) return `${SETUP_ERROR}expired: ${w.setup_operation ? "the access was not ready" : "the SQL approved earlier was not over"} within an hour of the approval`;
    const changed = `${SETUP_ERROR}changed: the project, the database or the access setup is no longer what was approved`;
    if (!w.setup_operation) return !d.projectExists(w.session_id) || place(w.db) !== w.setup_plan || d.blocked(w) ? changed : d.locked() || earlier(w) ? "wait" : "run";
    const op = getOperation(d.db, w.setup_operation), params = op ? JSON.parse(op.params) : {};
    const r = d.onboarding.view(Number(params.requestId));
    if (!d.projectExists(w.session_id) || !op || op.status === "rejected" || params.fingerprint !== w.setup_plan || r?.operationId !== op.id || r.plan?.fingerprint !== w.setup_plan || r.state === "rejected") return changed;
    if (r.state === "failed" || r.state === "blocked" && r.blocks.length) return `${SETUP_ERROR}failed: ${r.blocks[0]?.message ?? "unknown reason"} ${r.blocks[0]?.action ?? ""}`.trim();
    if (r.state !== "ready" || d.locked()) return "wait";
    const then = r.plan.entry, same = place(w.db) === JSON.stringify([then.server, then.container, then.engine, then.db, r.plan.trustedServer]);
    return !same || d.blocked(w) ? changed : earlier(w) ? "wait" : "run";
  }

  function tick(): void {
    for (const { id } of d.db.query("SELECT id FROM prod_writes WHERE status='blocked' AND setup_approved_at IS NOT NULL ORDER BY setup_approved_at").all() as { id: number }[]) {
      const w = getProposal(d.db, id)!;
      if (w.status !== "blocked" || !w.setup_approved_at) continue; // given back in this round
      const step = next(w);
      if (step === "wait") continue;
      if (step === "run") { void d.run(w.id); continue; }
      d.db.transaction(() => {
        d.db.query("UPDATE prod_writes SET status='failed',decided_at=?,error=? WHERE id=?").run(Date.now(), step, w.id);
        if (!step.startsWith(`${SETUP_ERROR}expired`)) giveBack(w);
      })();
      logEvent(d.db, w.session_id, "prod_write_failed", { id: w.id, scope: w.scope, setup: true });
      d.notify(w, "Approved SQL was not run", `#${w.id}: ${w.db} — ${step.slice(SETUP_ERROR.length)}`);
    }
  }
  return { view, target, earlier, enqueue, giveBack, approve, tick };
}
