// Rules: what the owner kept approving in the same way may for a while be approved without asking. Everything is decided
// here. A rule can only come from the owner's own past approvals and their confirmation; agents have no route to rules, and
// nothing they read (operations, events, errors) says that one exists: a request answers "pending" as always and is decided
// a little later, as by a person.
import { createHash } from "node:crypto";
import type { Database } from "bun:sqlite";
import type { Checks, Proof } from "./deployProof";
import { getOperation, type OpRow } from "./operationStore";

const HOUR = 60 * 60_000, DAY = 24 * HOUR;
export const RULE_DAYS = [7, 14, 30] as const;
const NEEDED = 5, WINDOW = 30 * DAY, PER_DAY = 3, HOURS = [7, 22] as const;
/** What holds for every rule; the app shows it before the owner agrees. */
export const RULE_LIMITS = { days: RULE_DAYS, perDay: PER_DAY, hours: HOURS };
/** Deployments that ended otherwise stop the rule; `queueing` to `watching` are still on their way. */
const FINE = ["healthy"], RUNNING = ["queueing", "building", "watching"];

/** What a rule is about. A request must match all of it. */
export interface Scope { session: string; op: string; instance: string; resource: string; fields: string[] }
export interface RuleRow {
  id: number; session: string; op: string; instance: string; resource: string; app: string; fields: string;
  created_at: number; expires_at: number; revoked_at: number | null;
}
interface UseRow { operation_id: number; rule_id: number; due: number; state: "waiting" | "used" | "passed"; at: number; note: string | null }
/** `note`: why the owner was asked after all: owner, locked, not_covered, not_ready, no_return, other_code. */
export type RuleState = "active" | "revoked" | "expired" | "suspended";

/** The only actions a rule can cover, each with its conditions. Anything else, also an action added later, always asks. */
const ALLOWED: Record<string, (p: Record<string, string>) => string[] | undefined> = {
  deploy: (p) => {
    if (!p.commit || !p.instance || !p.application || p.afterWrite || !p.proof || !p.checks) return undefined;
    const proof = JSON.parse(p.proof) as Proof, checks = JSON.parse(p.checks) as Checks;
    // Also stops when the agent itself says that the database changes, because devd then promises no return.
    const safe = proof.missing.length === 0 && proof.verdict?.result === "ok" && proof.verdict.commit === p.commit && !proof.database
      && checks.database === "none" && checks.relation === "ahead" && "minutes" in checks.returns;
    // `why` is only text for the owner and changes nothing about what runs.
    return safe ? Object.keys(JSON.parse(p.intent ?? "{}") as object).filter((k) => k !== "why" && k !== "idempotencyKey").sort() : undefined;
  },
  // Only applications: restarting a database or a service stops everybody who uses it.
  "coolify-restart": (p) => p.kind === "application" && p.instance && p.resource && !p.irreversible ? ["kind", "uuid"] : undefined,
  "coolify-start": (p) => p.kind === "application" && p.instance && p.resource && !p.irreversible ? ["kind", "uuid"] : undefined,
};

/** Undefined when no rule may ever cover this request. */
export function scopeOf(row: Pick<OpRow, "session_id" | "op" | "params">): Scope | undefined {
  if (!row.session_id?.startsWith("orca-") || !Object.hasOwn(ALLOWED, row.op)) return undefined;
  const p = JSON.parse(row.params) as Record<string, string>, fields = ALLOWED[row.op]!(p);
  return fields && { session: row.session_id, op: row.op, instance: p.instance!, resource: (p.application ?? p.resource)!, fields };
}
const target = (s: Scope | RuleRow) => JSON.stringify([s.session, s.op, s.instance, s.resource]);
const keyOf = (s: Scope): string => createHash("sha256").update(JSON.stringify([target(s), s.fields])).digest("hex").slice(0, 32);
/** The action and its target, whatever else the request holds; for refusals, which count even when no rule would fit. */
function targetOf(row: OpRow): string | undefined {
  const p = JSON.parse(row.params) as Record<string, string>, resource = p.application ?? p.resource;
  return row.session_id && p.instance && resource ? JSON.stringify([row.session_id, row.op, p.instance, resource]) : undefined;
}

export interface RulesDeps {
  db: Database;
  /** How the watch after a deployment ended; undefined when there was none. */
  watch: (operation: number) => { state: string; reason: string | null } | undefined;
  /** Everything that must hold right now besides the rule, for example that the page answers. Returns why not, as a word for the app. */
  ready: (row: OpRow) => Promise<string | undefined>;
  locked: () => boolean;
  /** Runs an operation that was just approved. */
  run: (id: number) => Promise<void>;
  /** The usual notification that something waits for the owner. */
  ask: (row: OpRow) => void;
  /** A quiet one, after the rule was used. */
  tell: (row: OpRow) => void;
  /** What a rule approved failed, so the rule is suspended. */
  failed: (row: OpRow) => void;
  now?: () => number;
  /** The hour in devd's time zone. */
  hour?: () => number;
  /** How long a request waits before a rule decides, so that the speed does not give the rule away. */
  delay?: () => number;
}

export function createRules(d: RulesDeps) {
  const now = d.now ?? Date.now, delay = d.delay ?? (() => 20_000 + Math.random() * 60_000);
  const all = () => d.db.query("SELECT * FROM rules ORDER BY id DESC").all() as RuleRow[];
  const uses = (rule: number) => d.db.query("SELECT * FROM rule_uses WHERE rule_id=? ORDER BY at DESC").all(rule) as UseRow[];
  const used = (id: number) => d.db.query("SELECT * FROM rule_uses WHERE operation_id=?").get(id) as UseRow | null;
  const operations = (since: number) => d.db.query("SELECT * FROM operations WHERE session_id LIKE 'orca-%' AND COALESCE(decided_at, ts) >= ? ORDER BY id").all(since) as OpRow[];

  /** Something went wrong with it: refused, failed, or the application did not stay up. */
  function trouble(row: OpRow): string | undefined {
    if (row.status === "rejected") return "rejected";
    const w = d.watch(row.id);
    if (w && ![...FINE, ...RUNNING].includes(w.state) && !(w.state === "stopped" && w.reason === "superseded")) return w.state;
    // One that only expired or got lost while it waited says nothing; a real attempt has details.
    return row.status === "failed" && !w && (row.error_details || row.error?.startsWith("Host restarted")) ? "failed" : undefined;
  }
  /** Read from what happened, so nobody can forget to write it down. Stays until the owner takes the rule away. */
  function state(r: RuleRow): { state: RuleState; reason?: string; operation?: number } {
    if (r.revoked_at) return { state: "revoked" };
    for (const row of operations(r.created_at)) {
      const why = targetOf(row) === target(r) ? trouble(row) : undefined;
      if (why) return { state: "suspended", reason: why, operation: row.id };
    }
    return { state: r.expires_at <= now() ? "expired" : "active" };
  }
  /** While the owner sleeps nothing is approved for them. */
  const awake = (): boolean => { const h = d.hour?.() ?? new Date(now()).getHours(); return h >= HOURS[0] && h < HOURS[1]; };

  /** The rule that covers the request now, not counting the request's own use. */
  function covering(row: OpRow): RuleRow | undefined {
    const s = scopeOf(row);
    if (!s || !awake()) return undefined;
    return all().find((r) => {
      if (target(r) !== target(s) || !s.fields.every((f) => (JSON.parse(r.fields) as string[]).includes(f)) || state(r).state !== "active") return false;
      const others = uses(r.id).filter((u) => u.operation_id !== row.id && u.state !== "passed");
      // One at a time: the next one waits until it is known how the last one ended.
      const open = others.some((u) => u.state === "waiting" || RUNNING.includes(d.watch(u.operation_id)?.state ?? "") || ["approved", "running"].includes(getOperation(d.db, u.operation_id)?.status ?? ""));
      return !open && others.filter((u) => u.at > now() - DAY).length < PER_DAY;
    });
  }

  function suggestions() {
    const since = (key: string) => (d.db.query("SELECT at FROM rule_since WHERE key=?").get(key) as { at: number } | null)?.at ?? 0;
    const rules = all(), rows = operations(now() - WINDOW), groups = new Map<string, { scope: Scope; app: string; rows: OpRow[] }>();
    for (const row of rows) {
      const scope = row.status === "executed" && used(row.id)?.state !== "used" ? scopeOf(row) : undefined;
      if (!scope || trouble(row) || RUNNING.includes(d.watch(row.id)?.state ?? "")) continue;
      const key = keyOf(scope), app = (JSON.parse(row.params) as { app?: string }).app ?? scope.resource;
      const g = groups.get(key) ?? { scope, app, rows: [] };
      g.app = app; g.rows.push(row); groups.set(key, g);
    }
    return [...groups].flatMap(([key, g]) => {
      const mine = rules.filter((r) => target(r) === target(g.scope));
      if (mine.some((r) => ["active", "suspended"].includes(state(r).state))) return [];
      const from = Math.max(since(key), since(g.scope.session), ...mine.map((r) => r.revoked_at ?? r.expires_at));
      const counted = g.rows.filter((r) => (r.decided_at ?? r.ts) > from);
      const refused = rows.some((r) => targetOf(r) === target(g.scope) && (r.decided_at ?? r.ts) > from && trouble(r));
      return counted.length < NEEDED || refused ? [] : [{ key, ...g.scope, app: g.app, count: counted.length, first: counted[0]!.decided_at ?? counted[0]!.ts }];
    });
  }

  /** Back to the owner, as if there were no rule. */
  function pass(row: OpRow, note: string): void {
    d.db.query("UPDATE rule_uses SET state='passed', at=?, note=? WHERE operation_id=? AND state='waiting'").run(now(), note, row.id);
    d.ask(row);
  }
  async function decide(u: UseRow): Promise<void> {
    const row = getOperation(d.db, u.operation_id);
    if (!row || row.status !== "pending") { d.db.query("UPDATE rule_uses SET state='passed', at=?, note='owner' WHERE operation_id=?").run(now(), u.operation_id); return; }
    if (d.locked()) return pass(row, "locked");
    const fits = () => covering(row)?.id === u.rule_id;
    if (!fits()) return pass(row, "not_covered");
    let no: string | undefined;
    try { no = await d.ready(row); } catch { no = "not_ready"; }
    if (no) return pass(row, no);
    // The checks took a while: the rule may be gone and the owner may have decided meanwhile.
    const taken = d.db.transaction(() => {
      if (!fits() || !d.db.query("UPDATE operations SET status='approved', decided_at=? WHERE id=? AND status='pending'").run(now(), row.id).changes) return false;
      d.db.query("UPDATE rule_uses SET state='used', at=? WHERE operation_id=?").run(now(), row.id);
      return true;
    })();
    if (!taken) return getOperation(d.db, row.id)?.status === "pending" ? pass(row, "not_covered") : undefined;
    d.tell(row);
    await d.run(row.id);
    const after = getOperation(d.db, row.id)!;
    if (after.status === "failed") d.failed(after);
  }

  let running: Promise<void> | null = null;
  async function tick(): Promise<void> {
    for (const u of d.db.query("SELECT * FROM rule_uses WHERE state='waiting' AND due<=? ORDER BY due").all(now()) as UseRow[]) {
      try { await decide(u); } catch (e) { console.error(`rule for operation #${u.operation_id}: ${(e as Error).message}`); }
    }
  }
  return {
    /** A new request. True when a rule will decide about it, so the owner need not be asked now. */
    take(row: OpRow): boolean {
      const r = row.status === "pending" && !used(row.id) ? covering(row) : undefined;
      if (!r) return used(row.id)?.state === "waiting";
      d.db.query("INSERT INTO rule_uses (operation_id, rule_id, due, state, at) VALUES (?,?,?,'waiting',?)").run(row.id, r.id, now() + delay(), now());
      return true;
    },
    tick: (): Promise<void> => (running ??= tick().finally(() => { running = null; })),
    /** Approved by a rule and not by a person. */
    used: (id: number): boolean => used(id)?.state === "used",
    /** For the owner's devices only. */
    about: (id: number): { id: number; state: UseRow["state"]; note: string | null } | undefined => { const u = used(id); return u ? { id: u.rule_id, state: u.state, note: u.note } : undefined; },
    suggestions,
    list: () => all().map((r) => ({ ...r, fields: JSON.parse(r.fields) as string[], ...state(r),
      uses: uses(r.id).map((u) => ({ operation: u.operation_id, state: u.state, at: u.at, note: u.note })) })),
    /** Only from a suggestion that still stands, never from what the caller describes. */
    create(key: string, days: number): number | undefined {
      const s = suggestions().find((x) => x.key === key);
      if (!s || !(RULE_DAYS as readonly number[]).includes(days)) return undefined;
      return (d.db.query("INSERT INTO rules (session, op, instance, resource, app, fields, created_at, expires_at) VALUES (?,?,?,?,?,?,?,?) RETURNING id")
        .get(s.session, s.op, s.instance, s.resource, s.app, JSON.stringify(s.fields), now(), now() + days * DAY) as { id: number }).id;
    },
    revoke: (id: number): boolean => d.db.query("UPDATE rules SET revoked_at=? WHERE id=? AND revoked_at IS NULL").run(now(), id).changes > 0,
    /** Not now: five more approvals before it is offered again. */
    dismiss(key: string): boolean {
      if (!suggestions().some((s) => s.key === key)) return false;
      d.db.query("INSERT OR REPLACE INTO rule_since (key, at) VALUES (?,?)").run(key, now());
      return true;
    },
  };
}
export type Rules = ReturnType<typeof createRules>;

/** A later project of the same name must get neither the rules nor the approvals of the one that is gone. */
export function forgetRules(db: Database, gone: (session: string) => boolean, now = Date.now()): void {
  for (const { session, last } of db.query("SELECT session_id AS session, MAX(COALESCE(decided_at, ts)) AS last FROM operations WHERE session_id LIKE 'orca-%' GROUP BY session_id").all() as { session: string; last: number }[]) {
    if (!gone(session)) continue;
    db.query("UPDATE rules SET revoked_at=? WHERE session=? AND revoked_at IS NULL").run(now, session);
    // Written once, not on every pass of the gate.
    db.query("INSERT INTO rule_since (key, at) SELECT ?, ? WHERE NOT EXISTS (SELECT 1 FROM rule_since WHERE key=? AND at>=?) ON CONFLICT(key) DO UPDATE SET at=excluded.at").run(session, now, session, last);
  }
}
