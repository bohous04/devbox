import { expect, test } from "bun:test";
import { openDb } from "../src/db";
import { forgetRules, createRules, scopeOf } from "../src/rules";
import { sameCode } from "../src/deployProof";
import { apnsPayload } from "../src/apns";

const A = "a".repeat(40), DAY = 86_400_000;
const proof = (x: object = {}) => ({ change: "Text", preview: "https://p.example.com/", verdict: { commit: A, result: "ok", tried: "x", found: "" }, pictures: {}, missing: [], ...x });
const checks = (x: object = {}) => ({ running: "b".repeat(40), relation: "ahead", branches: [], database: "none", returns: { minutes: 15 }, ...x });
const deploy = (x: Record<string, unknown> = {}, p: object = {}, c: object = {}): Record<string, unknown> => ({ instance: "acme", application: "app1", app: "Shop", commit: A, proof: JSON.stringify(proof(p)), checks: JSON.stringify(checks(c)),
  intent: JSON.stringify({ instance: "acme", application: "app1", commit: A, why: "x", proof: "x", idempotencyKey: "k" }), ...x });
const restart = (x: Record<string, unknown> = {}) => ({ instance: "acme", resource: "app1", kind: "application", app: 'Restart application "Shop"', ...x });

function harness() {
  const db = openDb(":memory:"), said: string[] = [], ran: number[] = [];
  const s = { now: Date.UTC(2026, 5, 1, 10), hour: 12, locked: false, ready: undefined as string | undefined, onReady: () => {}, fails: false, watch: {} as Record<number, { state: string; reason: string | null }> };
  const rules = createRules({
    db, now: () => s.now, hour: () => s.hour, delay: () => 30_000, locked: () => s.locked, watch: (id) => s.watch[id], ready: async () => { s.onReady(); return s.ready; },
    run: async (id) => { ran.push(id); db.query("UPDATE operations SET status=?, error_details=? WHERE id=?").run(s.fails ? "failed" : "executed", s.fails ? "{}" : null, id); },
    ask: (r) => said.push(`ask ${r.id}`), tell: (r) => said.push(`tell ${r.id}`), failed: (r) => said.push(`failed ${r.id}`),
  });
  const row = (id: number) => db.query("SELECT * FROM operations WHERE id=?").get(id) as never;
  const add = (op: string, params: object, status = "pending", session = "orca-alpha"): number => {
    s.now += 60_000;
    const { id } = db.query("INSERT INTO operations (ts, session_id, op, params, status, decided_at) VALUES (?,?,?,?,?,?) RETURNING id").get(s.now, session, op, JSON.stringify(params), status, status === "pending" ? null : s.now) as { id: number };
    if (op === "deploy" && status === "executed") s.watch[id] = { state: "healthy", reason: null };
    return id;
  };
  const five = (op = "deploy", params: object = deploy()) => { for (let i = 0; i < 5; i++) add(op, params, "executed"); };
  const make = (days = 30) => { s.now += 1000; return rules.create(rules.suggestions()[0]!.key, days)!; };
  const ask = async (op = "deploy", params: object = deploy()) => { const id = add(op, params), taken = rules.take(row(id)); s.now += 31_000; await rules.tick(); return { id, taken, status: (row(id) as { status: string }).status }; };
  return { db, s, said, ran, rules, row, add, five, make, ask };
}

test("a rule never covers anything outside its short list, nor a deployment with a gap in its proof", () => {
  const ok = (op: string, params: object, session = "orca-alpha") => !!scopeOf({ session_id: session, op, params: JSON.stringify(params) });
  expect(ok("deploy", deploy())).toBe(true);
  expect(ok("coolify-restart", restart())).toBe(true);
  expect(ok("coolify-start", restart())).toBe(true);
  for (const op of ["coolify-delete", "coolify-stop", "coolify-env", "coolify-secrets", "coolify-storage", "coolify-update", "coolify-create", "coolify-deploy", "coolify-cancel-deployment", "coolify-new", "restart-app", "db-onboard", "constructor"]) expect([op, ok(op, { ...deploy(), ...restart() })]).toEqual([op, false]);
  for (const p of [restart({ kind: "database" }), restart({ kind: "service" }), restart({ kind: undefined }), restart({ irreversible: "1" })]) expect(ok("coolify-restart", p)).toBe(false);
  expect(ok("deploy", deploy(), "dev-shop-web")).toBe(false);
  for (const [name, p] of Object.entries({
    "no proof": deploy({ proof: undefined }), "no checks": deploy({ checks: undefined }), sql: deploy({ afterWrite: "3" }), missing: deploy({}, { missing: ["afterPhone"] }), "no verdict": deploy({}, { verdict: undefined }),
    problems: deploy({}, { verdict: { commit: A, result: "problems" } }), "other commit": deploy({}, { verdict: { commit: "c".repeat(40), result: "ok" } }), claimed: deploy({}, { database: true }),
    "database found": deploy({}, {}, { database: "found" }), "database unknown": deploy({}, {}, { database: "unknown" }), "no return": deploy({}, {}, { returns: { no: "not_enabled" } }), older: deploy({}, {}, { relation: "behind" }),
  })) expect([name, ok("deploy", p)]).toEqual([name, false]);
});

test("a rule is offered only after five equal approvals without a refusal, and only the owner's yes makes it", () => {
  const h = harness();
  for (let i = 0; i < 4; i++) h.add("deploy", deploy(), "executed");
  h.add("deploy", deploy({ application: "app2" }), "executed"); h.add("deploy", deploy(), "executed", "orca-beta"); h.add("deploy", deploy({}, { missing: ["preview"] }), "executed");
  expect(h.rules.suggestions()).toEqual([]);
  h.add("deploy", deploy(), "executed");
  const [s, ...others] = h.rules.suggestions();
  expect(others).toEqual([]);
  expect(s).toMatchObject({ session: "orca-alpha", op: "deploy", instance: "acme", resource: "app1", app: "Shop", count: 5, fields: ["application", "commit", "instance", "proof"] });
  expect(h.rules.list()).toEqual([]);
  expect(h.rules.create("made-up", 30)).toBeUndefined();
  for (const days of [0, 31, 365, 1.5, NaN, -7]) expect(h.rules.create(s!.key, days)).toBeUndefined();
  h.s.now += 1000;
  expect(h.rules.create(s!.key, 7)).toBe(1);
  expect(h.rules.list()[0]).toMatchObject({ state: "active", expires_at: h.s.now + 7 * DAY });
  expect(h.rules.suggestions()).toEqual([]);
  // A refusal, a failure or a return among them spoils it; so does age.
  for (const spoil of [(g: ReturnType<typeof harness>) => { g.add("deploy", deploy({}, { missing: ["preview"] }), "rejected"); }, (g: ReturnType<typeof harness>) => { g.s.watch[3] = { state: "returned", reason: null }; }, (g: ReturnType<typeof harness>) => { g.s.now += 31 * DAY; }]) {
    const g = harness(); g.five(); expect(g.rules.suggestions().length).toBe(1); spoil(g); expect(g.rules.suggestions()).toEqual([]);
  }
  const g = harness(); g.five(); expect(g.rules.dismiss(g.rules.suggestions()[0]!.key)).toBe(true);
  expect(g.rules.suggestions()).toEqual([]); g.five(); expect(g.rules.suggestions().length).toBe(1);
});

test("a rule decides later, says so quietly and only to the owner, and stops at three a day", async () => {
  const h = harness(); h.five(); h.make();
  const id = h.add("deploy", deploy());
  expect(h.rules.take(h.row(id))).toBe(true);
  await h.rules.tick();
  expect([h.ran, h.said]).toEqual([[], []]); // too fast would give the rule away
  h.s.now += 31_000; await h.rules.tick();
  expect([h.ran, h.said]).toEqual([[id], [`tell ${id}`]]);
  expect(h.rules.about(id)).toMatchObject({ id: 1, state: "used" });
  // The watch still runs: the next one is the owner's.
  h.s.watch[id] = { state: "watching", reason: null };
  expect((await h.ask()).taken).toBe(false);
  h.s.watch[id] = { state: "healthy", reason: null };
  for (const left of [true, true, false]) expect((await h.ask()).taken).toBe(left);
  h.s.now += DAY; expect((await h.ask()).status).toBe("executed");
  expect(h.rules.list()[0]!.uses.length).toBe(4);
});

test("a rule covers exactly its area, application, action and fields", async () => {
  const h = harness(); h.five(); h.make();
  const more = JSON.stringify({ ...JSON.parse(deploy().intent as string), project: "x" });
  for (const p of [deploy({ application: "app2" }), deploy({ instance: "other" }), deploy({ intent: more }), deploy({}, { missing: ["preview"] })]) expect((await h.ask("deploy", p)).taken).toBe(false);
  expect((await h.ask("coolify-restart", restart())).taken).toBe(false);
  expect(h.rules.take(h.row(h.add("deploy", deploy(), "pending", "orca-beta")))).toBe(false);
  expect(h.ran).toEqual([]);
});

test("a rule ends when it expires, is taken away, something goes wrong, or the owner sleeps", async () => {
  const cases: [string, (h: ReturnType<typeof harness>) => void, string][] = [
    ["expired", (h) => { h.s.now += 7 * DAY; }, "expired"], ["revoked", (h) => { h.rules.revoke(1); }, "revoked"],
    ["refused", (h) => { h.add("deploy", deploy({}, { missing: ["preview"] }), "rejected"); }, "suspended"],
    ["returned", (h) => { h.s.watch[h.add("deploy", deploy(), "executed")] = { state: "returned", reason: null }; }, "suspended"],
    ["wrong version", (h) => { h.s.watch[h.add("deploy", deploy(), "failed")] = { state: "wrong_version", reason: null }; }, "suspended"],
    ["night", (h) => { h.s.hour = 23; }, "active"], ["early", (h) => { h.s.hour = 6; }, "active"],
  ];
  for (const [name, change, state] of cases) {
    const h = harness(); h.five(); h.make(7); change(h);
    expect([name, h.rules.list()[0]!.state, (await h.ask()).taken]).toEqual([name, state, false]);
  }
  // One that only got lost while it waited does not stop it, a real failure does, and the owner hears about it.
  const h = harness(); h.five("coolify-restart", restart()); h.make();
  h.db.query("UPDATE operations SET error='Expired' WHERE id=?").run(h.add("coolify-restart", restart(), "failed"));
  h.s.fails = true; const r = await h.ask("coolify-restart", restart());
  expect(h.said).toEqual([`tell ${r.id}`, `failed ${r.id}`]);
  expect((await h.ask("coolify-restart", restart())).taken).toBe(false);
});

test("whatever changes while a request waits hands it to the owner, once", async () => {
  const cases: [string, (h: ReturnType<typeof harness>) => void][] = [
    ["not_covered", (h) => { h.rules.revoke(1); }], ["locked", (h) => { h.s.locked = true; }], ["no_return", (h) => { h.s.ready = "no_return"; }],
    ["not_ready", (h) => { h.s.onReady = () => { throw new Error("Coolify is down"); }; }], ["not_covered", (h) => { h.s.onReady = () => { h.rules.revoke(1); }; }],
  ];
  for (const [note, change] of cases) {
    const h = harness(); h.five(); h.make(); const id = h.add("deploy", deploy()); h.rules.take(h.row(id)); change(h);
    h.s.now += 31_000; await h.rules.tick(); await h.rules.tick();
    expect([note, h.said, h.ran, h.rules.about(id)?.note]).toEqual([note, [`ask ${id}`], [], note]);
    expect(h.rules.take(h.row(id))).toBe(false);
  }
  // The owner was faster, also in the middle of the checks.
  for (const during of [false, true]) {
    const h = harness(); h.five(); h.make(); const id = h.add("deploy", deploy()); h.rules.take(h.row(id));
    const reject = () => { h.db.query("UPDATE operations SET status='rejected' WHERE id=?").run(id); };
    if (during) h.s.onReady = reject; else reject();
    h.s.now += 31_000; await h.rules.tick();
    expect([h.said, h.ran]).toEqual([[], []]);
  }
});

test("a later project of the same name gets neither the rules nor the approvals", () => {
  const h = harness(); h.five(); h.make(); h.five("coolify-restart", restart()); h.s.now += 1000;
  expect(h.rules.suggestions().length).toBe(1);
  forgetRules(h.db, () => true, h.s.now);
  expect(h.rules.list()[0]!.state).toBe("revoked"); expect(h.rules.suggestions()).toEqual([]);
});

test("a restart counts only when Coolify would bring up what ran last", async () => {
  const ask = (app: object, deployments: object[]) => sameCode({ instances: () => ({ acme: { name: "acme", url: "https://c.example", token: "T", headers: {} } }), fetch: async (r) => Response.json(r.url.includes("/deployments/") ? { deployments } : { git_repository: "acme/shop", build_pack: "static", git_commit_sha: A, ...app }) }, { instance: "acme", application: "app1" });
  const done = { deployment_uuid: "d1", status: "finished", commit: A, pull_request_id: 0 };
  expect(await ask({}, [done])).toBe(true);
  for (const app of [{ git_commit_sha: "HEAD" }, { git_commit_sha: "b".repeat(40) }, { build_pack: "dockerimage" }, { dockerfile: "FROM x" }, { git_repository: null }]) expect([app, await ask(app, [done])]).toEqual([app, false]);
  expect(await ask({}, [{ ...done, deployment_uuid: "d2", status: "queued" }, done])).toBe(false);
  expect(await ask({}, [])).toBe(false);
});

test("a quiet push makes no sound", () => {
  const { aps } = apnsPayload({ title: "t", message: "m", category: "done", quiet: true }) as { aps: Record<string, unknown> };
  expect([aps.sound, aps["interruption-level"]]).toEqual([undefined, "passive"]);
});
