import { createHash } from "node:crypto";
import type { Database } from "bun:sqlite";
import { dbEntry, type Catalog } from "./prodDb";
import type { DbOnboarding } from "./dbOnboarding";
import { getOperation } from "./operationStore";
import { getProposal, SETUP_ERROR, type WriteRow } from "./prodWrites";
import { logEvent } from "./db";

// One approval for a write whose database has no write access for that project yet: the owner approves the exact SQL
// together with the prepared access setup. The setup runs first; the SQL runs once, and only on the target of that setup.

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
    if (w.status !== "blocked") return null;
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

  /** The approval holds for the SQL and the setup that the owner saw, not for whatever stands there now. */
  function approve(id: number, shown: { setup?: unknown; sql?: unknown }): void {
    const w = getProposal(d.db, id), setup = w && view(w);
    if (!w || setup?.state !== "offered") throw new SetupConflict("write is not ready for approval");
    if (shown.setup !== setup.fingerprint || shown.sql !== sqlDigest(w.sql)) throw new SetupConflict("the write or its access setup changed; review it again");
    const operation = d.onboarding.view(d.requestOf(w)!)!.operationId!;
    d.db.transaction(() => {
      const claimed = d.db.query("UPDATE prod_writes SET setup_operation=?,setup_plan=?,setup_approved_at=? WHERE id=? AND status='blocked' AND setup_approved_at IS NULL")
        .run(operation, setup.fingerprint, Date.now(), id).changes;
      if (!claimed) throw new SetupConflict("write already decided");
      logEvent(d.db, w.session_id, "prod_write_approved", { id, db: w.db, scope: w.scope, exception: w.exception, setup: operation });
      if (setup.retry) d.onboarding.retry(operation); else d.onboarding.approve(operation);
    })();
  }

  /** What to do with an approved write now: wait, run the SQL, or give up with the reason. */
  function next(w: WriteRow): "wait" | "run" | string {
    if (Date.now() - w.setup_approved_at! >= SETUP_APPROVAL_MS) return `${SETUP_ERROR}expired: the access was not ready within an hour of the approval`;
    const changed = `${SETUP_ERROR}changed: the project, the database or the access setup is no longer what was approved`;
    const op = getOperation(d.db, w.setup_operation!), params = op ? JSON.parse(op.params) : {};
    const r = d.onboarding.view(Number(params.requestId));
    if (!d.projectExists(w.session_id) || !op || op.status === "rejected" || params.fingerprint !== w.setup_plan || r?.operationId !== op.id || r.plan?.fingerprint !== w.setup_plan || r.state === "rejected") return changed;
    if (r.state === "failed" || r.state === "blocked" && r.blocks.length) return `${SETUP_ERROR}failed: ${r.blocks[0]?.message ?? "unknown reason"} ${r.blocks[0]?.action ?? ""}`.trim();
    if (r.state !== "ready" || d.locked()) return "wait";
    const now = d.catalog && dbEntry(d.catalog, w.db), then = r.plan.entry;
    const same = now && now.server === then.server && now.container === then.container && now.engine === then.engine && now.db === then.db
      && JSON.stringify(d.catalog!.servers[now.server]) === JSON.stringify(r.plan.trustedServer);
    return same && !d.blocked(w) ? "run" : changed;
  }

  function tick(): void {
    for (const w of d.db.query("SELECT * FROM prod_writes WHERE status='blocked' AND setup_approved_at IS NOT NULL").all() as WriteRow[]) {
      const step = next(w);
      if (step === "wait") continue;
      if (step === "run") { void d.run(w.id); continue; }
      if (!d.db.query("UPDATE prod_writes SET status='failed',decided_at=?,error=? WHERE id=? AND status='blocked'").run(Date.now(), step, w.id).changes) continue;
      logEvent(d.db, w.session_id, "prod_write_failed", { id: w.id, scope: w.scope, setup: true });
      d.notify(w, "Approved SQL was not run", `#${w.id}: ${w.db} — ${step.slice(SETUP_ERROR.length)}`);
    }
  }
  return { view, approve, tick };
}
