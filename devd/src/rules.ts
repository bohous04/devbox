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
const NEEDED = 5, WINDOW = 30 * DAY, PER_DAY = 3, HOURS = [7, 22] as const, LOOK = 15_000;
/** What holds for every rule; the app shows it before the owner agrees. */
export const RULE_LIMITS = { days: RULE_DAYS, perDay: PER_DAY, hours: HOURS };
/** Deployments that ended otherwise stop the rule; the others are still on their way. */
const FINE = ["healthy"], RUNNING = ["queueing", "building", "watching", "returning"];
/** The owner's day, whatever time zone the host has. */
const PRAGUE = new Intl.DateTimeFormat("en-GB", { hour: "2-digit", hourCycle: "h23", timeZone: "Europe/Prague" });
/** Coolify answers these with a build that it finishes, or does not, long after the operation is done. */
const BUILDS = ["coolify-restart", "coolify-start"];

/** What a rule is about. A request must match all of it. */
export interface Scope { session: string; op: string; instance: string; resource: string; fields: string[] }
export interface RuleRow {
  id: number; session: string; op: string; instance: string; resource: string; app: string; fields: string;
  created_at: number; expires_at: number; revoked_at: number | null;
  /** The phone whose key confirmed it. */
  phone: string;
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
  // Only applications (`kind` is stored in quotes, as shown to the owner): restarting a database or a service stops everybody who uses it.
  "coolify-restart": (p) => p.kind === '"application"' && p.instance && p.resource && !p.irreversible ? ["kind", "uuid"] : undefined,
  "coolify-start": (p) => p.kind === '"application"' && p.instance && p.resource && !p.irreversible ? ["kind", "uuid"] : undefined,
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
/** The application itself, whoever asked for what with it. */
function placeOf(row: Pick<OpRow, "params">): string | undefined {
  const p = JSON.parse(row.params) as Record<string, string>, resource = p.application ?? p.resource;
  return p.instance && resource ? JSON.stringify([p.instance, resource]) : undefined;
}
const place = (s: Scope | RuleRow) => JSON.stringify([s.instance, s.resource]);

/** How a build that Coolify started for a restart ended. */
export type Build = "running" | "finished" | "failed" | "unknown";
/** What the owner saw and confirmed; it must be what devd still suggests. */
export type NewRule = Scope & { key: string; days: number; app: string };

export interface RulesDeps {
  db: Database;
  /** How the watch after a deployment ended; undefined when there was none. */
  watch: (operation: number) => { state: string; reason: string | null } | undefined;
  /** Everything that must hold right now besides the rule, for example that the page answers. Returns why not, as a word for the app. */
  ready: (row: OpRow) => Promise<string | undefined>;
  locked: () => boolean;
  /** Runs a pending operation. Calls `begin` right before the first change outside; when that throws, or anything fails before
   *  it, nothing was changed, the operation is pending again and the answer is false. */
  run: (id: number, begin: () => void) => Promise<boolean>;
  /** Throws when nobody can say now. */
  build: (row: OpRow) => Promise<Build>;
  /** The usual notification that something waits for the owner. */
  ask: (row: OpRow) => void;
  /** A quiet one, after the rule was used. */
  tell: (row: OpRow) => void;
  /** What a rule approved failed, so the rule is suspended. */
  failed: (row: OpRow) => void;
  now?: () => number;
  /** For tests; otherwise the hour in Prague. */
  hour?: () => number;
  /** How long a request waits before a rule decides, so that the speed does not give the rule away. */
  delay?: () => number;
}

export function createRules(d: RulesDeps) {
  const now = d.now ?? Date.now, delay = d.delay ?? (() => 20_000 + Math.random() * 60_000);
  const all = () => d.db.query("SELECT * FROM rules ORDER BY id DESC").all() as RuleRow[];
  const uses = (rule: number) => d.db.query("SELECT * FROM rule_uses WHERE rule_id=? ORDER BY at DESC").all(rule) as UseRow[];
  const used = (id: number) => d.db.query("SELECT * FROM rule_uses WHERE operation_id=?").get(id) as UseRow | null;

  const facts = (id: number) => d.db.query("SELECT looks, build FROM rule_facts WHERE operation_id=?").get(id) as { looks: number | null; build: Build | null } | null;
  /** What a rule could be about; for a deployment only when devd read the whole difference and it changes nothing but looks. */
  const scope = (row: OpRow): Scope | undefined => row.op !== "deploy" || facts(row.id)?.looks ? scopeOf(row) : undefined;
  const builds = (row: OpRow): boolean => BUILDS.includes(row.op) && row.status === "executed" && (JSON.parse(row.params) as { kind?: string }).kind === '"application"';
  /** Not known yet how it ends. */
  const open = (row: OpRow): boolean => ["approved", "running"].includes(row.status) || RUNNING.includes(d.watch(row.id)?.state ?? "") || builds(row) && !facts(row.id)?.build;
  /** Something is going on with the application, no matter who started it. */
  const busy = (where: string, except?: number): boolean => (d.db.query("SELECT * FROM operations WHERE status IN ('approved','running') OR decided_at>=?").all(now() - WINDOW) as OpRow[])
    .some((r) => r.id !== except && placeOf(r) === where && open(r));

  /** Something went wrong with it: refused, failed, or the application did not stay up. */
  function trouble(row: OpRow): string | undefined {
    if (row.status === "rejected") return "rejected";
    const w = d.watch(row.id);
    if (w && ![...FINE, ...RUNNING].includes(w.state) && !(w.state === "stopped" && w.reason === "superseded")) return w.state;
    const build = builds(row) ? facts(row.id)?.build : undefined;
    if (build === "failed" || build === "unknown") return build === "failed" ? "build_failed" : "stopped";
    // One that only expired or got lost while it waited says nothing; a real attempt has details.
    return row.status === "failed" && !w && (row.error_details || row.error?.startsWith("Host restarted")) ? "failed" : undefined;
  }
  /** Read from what happened, so nobody can forget to write it down. Stays until the owner takes the rule away. A deployment
   *  decided before the rule cannot go wrong after it, because no rule is made while one is still on its way (`busy`). */
  function state(r: RuleRow): { state: RuleState; reason?: string; operation?: number } {
    if (r.revoked_at) return { state: "revoked" };
    for (const row of d.db.query("SELECT * FROM operations WHERE decided_at>=? ORDER BY id").all(r.created_at) as OpRow[]) {
      // A refusal counts for this action only, a failure for whatever anybody did with the application.
      const why = placeOf(row) === place(r) ? trouble(row) : undefined;
      if (why && (why !== "rejected" || targetOf(row) === target(r))) return { state: "suspended", reason: why, operation: row.id };
    }
    return { state: r.expires_at <= now() ? "expired" : "active" };
  }
  /** While the owner sleeps nothing is approved for them. */
  const awake = (): boolean => { const h = d.hour?.() ?? Number(PRAGUE.format(now())); return h >= HOURS[0] && h < HOURS[1]; };

  /** The rule that covers the request now, not counting the request's own use. */
  function covering(row: OpRow): RuleRow | undefined {
    const s = scope(row);
    // One at a time, also after the owner's own approval: the next one waits until it is known how the last one ended.
    if (!s || !awake() || busy(place(s), row.id)) return undefined;
    return all().find((r) => {
      if (target(r) !== target(s) || !s.fields.every((f) => (JSON.parse(r.fields) as string[]).includes(f)) || state(r).state !== "active") return false;
      const others = uses(r.id).filter((u) => u.operation_id !== row.id && u.state !== "passed");
      return !others.some((u) => u.state === "waiting") && others.filter((u) => u.at > now() - DAY).length < PER_DAY;
    });
  }

  function suggestions() {
    const since = (key: string) => (d.db.query("SELECT at FROM rule_since WHERE key=?").get(key) as { at: number } | null)?.at ?? 0;
    const rules = all(), rows = d.db.query("SELECT * FROM operations WHERE COALESCE(decided_at, ts) >= ? ORDER BY id").all(now() - WINDOW) as OpRow[], groups = new Map<string, { scope: Scope; app: string; rows: OpRow[] }>();
    for (const row of rows) {
      const s = row.status === "executed" && used(row.id)?.state !== "used" ? scope(row) : undefined;
      if (!s || trouble(row)) continue;
      const key = keyOf(s), app = (JSON.parse(row.params) as { app?: string }).app ?? s.resource;
      const g = groups.get(key) ?? { scope: s, app, rows: [] };
      g.app = app; g.rows.push(row); groups.set(key, g);
    }
    return [...groups].flatMap(([key, g]) => {
      const mine = rules.filter((r) => target(r) === target(g.scope));
      if (busy(place(g.scope)) || mine.some((r) => ["active", "suspended"].includes(state(r).state))) return [];
      const from = Math.max(since(key), since(g.scope.session), ...mine.map((r) => r.revoked_at ?? r.expires_at));
      const counted = g.rows.filter((r) => (r.decided_at ?? r.ts) > from);
      const spoilt = rows.some((r) => {
        const why = placeOf(r) === place(g.scope) && (r.decided_at ?? r.ts) > from ? trouble(r) : undefined;
        return !!why && (why !== "rejected" || targetOf(r) === target(g.scope));
      });
      return counted.length < NEEDED || spoilt ? [] : [{ key, ...g.scope, app: g.app, count: counted.length, first: counted[0]!.decided_at ?? counted[0]!.ts }];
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
    // Everything until the change itself takes a while: the rule may be gone, its hours over, the vault locked. So the last
    // look is in the same moment as the change, and there is never an approved operation that waits for something.
    no = "not_ready";
    const began = await d.run(row.id, () => {
      const why = d.locked() ? "locked" : fits() ? undefined : "not_covered";
      if (why) { no = why; throw new Error(`the rule no longer applies: ${why}`); }
      d.tell(row);
      d.db.query("UPDATE rule_uses SET state='used', at=? WHERE operation_id=?").run(now(), row.id);
    });
    if (!began) return getOperation(d.db, row.id)?.status === "pending" ? pass(row, no) : undefined;
    const after = getOperation(d.db, row.id)!;
    if (after.status === "failed") d.failed(after);
  }

  /** Coolify says that a restart succeeded as soon as it queued a build; whether the build did is read later. */
  const looked = new Map<number, number>();
  async function follow(): Promise<void> {
    if (d.locked()) return;
    for (const row of d.db.query(`SELECT * FROM operations WHERE op IN (${BUILDS.map(() => "?").join()}) AND status='executed' AND decided_at>=? AND id NOT IN (SELECT operation_id FROM rule_facts WHERE build IS NOT NULL)`).all(...BUILDS, now() - WINDOW) as OpRow[]) {
      if (!builds(row) || (looked.get(row.id) ?? 0) > now() - LOOK) continue;
      looked.set(row.id, now());
      let build: Build;
      try { build = await d.build(row); } catch { continue; }
      if (build === "running") continue;
      const stopped = build === "finished" ? [] : all().filter((r) => place(r) === placeOf(row) && state(r).state === "active");
      d.db.query("INSERT INTO rule_facts (operation_id, build) VALUES (?,?) ON CONFLICT(operation_id) DO UPDATE SET build=excluded.build").run(row.id, build);
      looked.delete(row.id);
      if (stopped.some((r) => state(r).state === "suspended")) d.failed({ ...row, error: "The build after the restart did not succeed." });
    }
  }
  let running: Promise<void> | null = null;
  async function tick(): Promise<void> {
    await follow();
    for (const u of d.db.query("SELECT * FROM rule_uses WHERE state='waiting' AND due<=? ORDER BY due").all(now()) as UseRow[]) {
      try { await decide(u); } catch (e) { console.error(`rule for operation #${u.operation_id}: ${(e as Error).message}`); }
    }
  }
  return {
    /** Written with the request, before `take`: whether devd read the whole difference and it changes nothing but looks. */
    saw: (id: number, looks: boolean): void => { d.db.query("INSERT INTO rule_facts (operation_id, looks) VALUES (?,?) ON CONFLICT(operation_id) DO UPDATE SET looks=excluded.looks").run(id, looks ? 1 : 0); },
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
    /** Only from a suggestion that still stands and is exactly what the owner confirmed. */
    create(want: Partial<Record<keyof NewRule, unknown>>, phone: string): number | undefined {
      const s = suggestions().find((x) => x.key === want.key), days = want.days as number;
      if (!s || !(RULE_DAYS as readonly number[]).includes(days)) return undefined;
      if ((["session", "op", "instance", "resource", "app", "fields"] as const).some((k) => JSON.stringify(s[k]) !== JSON.stringify(want[k]))) return undefined;
      return (d.db.query("INSERT INTO rules (session, op, instance, resource, app, fields, created_at, expires_at, phone) VALUES (?,?,?,?,?,?,?,?,?) RETURNING id")
        .get(s.session, s.op, s.instance, s.resource, s.app, JSON.stringify(s.fields), now(), now() + days * DAY, phone) as { id: number }).id;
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
