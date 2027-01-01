import { createHash } from "node:crypto";
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createApp, type ApiDeps } from "../src/api";
import { loadCatalog } from "../src/prodDb";
import { createDbTargets } from "../src/dbTargets";
import type { Block, OnboardingPlan } from "../src/dbOnboarding";
import { forgetOtherProjects } from "../src/orcaGate";
import { SETUP_APPROVAL_MS } from "../src/writeSetup";
import { fakeDeps } from "./helpers/apiHarness";

// One approval for a write of an Orca project whose database has no write access yet: it sets the access up and then
// runs exactly the approved SQL once.

const SQL = "UPDATE items SET active=1 WHERE id=7";
const digest = (sql: string) => createHash("sha256").update(sql).digest("hex");
const alpha = "alpha";
const down: Block = { code: "preflight_failed", category: "connection", message: "Host is down", action: "Retry later" };

function harness(over: Partial<ApiDeps> = {}) {
  const root = mkdtempSync(join(tmpdir(), "write-access-")), catalogPath = join(root, "catalog.json");
  writeFileSync(catalogPath, JSON.stringify({
    servers: { acme: { host: "192.0.2.1", port: 22, user: "main", key: "tunnel" } },
    databases: [{ name: "billing", server: "acme", container: "db0", engine: "postgres", hostPort: 15500, db: "billing", roUser: "billing_ro", opItem: "ro billing" }],
  }));
  const log: string[] = [], notes: string[] = [];
  const host = {
    blocks: [] as Block[], fail: null as Block | null, execute: async () => {},
    sql: async (): Promise<{ rows: number; note: string }> => ({ rows: 1, note: "1 rows written" }),
  };
  const make = (extra: Partial<ApiDeps> = {}) => {
    const catalog = loadCatalog(catalogPath);
    const deps = fakeDeps({
      prodCatalog: catalog, prodCatalogPath: catalogPath, prodAccessPath: join(root, "access.json"), prodDbAccess: {},
      dbTargets: createDbTargets({ entries: () => catalog.databases }), dbProxyHost: "127.0.0.1:15432",
      orcaProject: (name) => name === "alpha" || name === "beta" ? { servers: [], apps: [] } : undefined,
      remoteAddr: (c) => (c.env as { orcaProject?: string }).orcaProject ? undefined : "127.0.0.1",
      notify: (title) => { notes.push(title.replace(" (orca-alpha)", "")); }, operationPollMs: 10,
      dbOnboardingHost: {
        preflight: async () => host.blocks,
        execute: async (p: OnboardingPlan) => { log.push(`setup ${p.migrations ? "migration" : p.write ? "dml" : "read"}`); await host.execute(); if (host.fail) throw { block: host.fail }; },
        verify: async () => { log.push("verified"); },
      },
      execProdWrite: async ({ sql }) => { log.push(`sql ${sql}`); return host.sql(); },
      ...over, ...extra,
    });
    const app = createApp(deps);
    /** Without a project it is the owner's phone; with one it is what the gate passes on for that project (orcaGate.ts). */
    const call = async (method: string, path: string, body?: unknown, project?: string) => {
      const r = await app.request(path, { method, headers: { "content-type": "application/json", ...(project ? { "x-devbox-session": `orca-${project}` } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) }, project ? { orcaProject: project } : {});
      const text = await r.text();
      return { status: r.status, json: text ? JSON.parse(text) as any : null };
    };
    const write = (sql = SQL, more: object = {}) => call("POST", "/api/prod-db/billing/write", { sql, ...more }, alpha);
    const read = async (id: number) => (await call("GET", `/api/prod-db/writes/${id}`)).json;
    const offered = async (id: number) => { await until(async () => (await read(id)).setup?.state === "offered"); return read(id); };
    const ended = async (id: number) => { await until(async () => ["executed", "failed", "rejected"].includes((await read(id)).status)); return read(id); };
    const approve = (w: any, body: unknown = { setup: w.setup.fingerprint, sql: digest(w.sql) }) => call("POST", `/api/prod-db/writes/${w.id}/approve`, body);
    const ask = async (scope = "read") => (await call("POST", "/api/prod-db/requests", { wanted: "billing", why: "Check the totals", scope }, alpha)).json;
    const request = async (id: number) => (await call("GET", `/api/prod-db/requests/${id}`)).json;
    return { deps, app, call, write, read, offered, ended, approve, ask, request };
  };
  /** devd stops and starts again: a new process over the state that is on the disk. */
  const restart = (from: { deps: ApiDeps }, extra: Partial<ApiDeps> = {}) =>
    make({ db: Database.deserialize(from.deps.db.serialize()), prodDbAccess: structuredClone(from.deps.prodDbAccess), ...extra });
  const ran = () => log.filter((l) => l.startsWith("sql "));
  return { ...make(), log, notes, host, catalogPath, restart, ran };
}
async function until(fn: () => boolean | Promise<boolean>) { for (let i = 0; i < 300; i++) { if (await fn()) return; await Bun.sleep(5); } throw new Error("did not settle"); }
const settle = () => Bun.sleep(60);

test("one approval sets the write access up, verifies it and only then runs exactly that SQL once", async () => {
  const h = harness();
  const w = await h.offered((await h.write()).json.id);
  expect(w.status).toBe("blocked");
  expect(w.setup).toMatchObject({ state: "offered", access: "dml", database: "billing", server: "acme", retry: false });
  expect(h.log).toEqual([]);
  expect((await h.approve(w)).status).toBe(202);
  expect(await h.ended(w.id)).toMatchObject({ status: "executed", result: "1 rows written", sql: SQL });
  await settle();
  expect(h.log).toEqual(["setup dml", "verified", `sql ${SQL}`]);
  expect((await h.approve(w)).status).toBe(409);
  // The next statement asks again, now without any setup.
  const next = (await h.write("DELETE FROM items")).json;
  expect(next).toMatchObject({ status: "pending", setup: null });
  await settle();
  expect(h.ran()).toHaveLength(1);
});

test("the owner is asked once: one notification, and the access request belongs to the write", async () => {
  const h = harness();
  const w = await h.offered((await h.write()).json.id);
  await settle();
  expect(h.notes).toEqual(["Production SQL awaiting approval"]);
  expect((await h.request(w.requestId)).coveredBy).toBe(w.id);
  // Asking for the access explicitly meanwhile adds nothing.
  expect((await h.ask("dml")).id).toBe(w.requestId);
  expect((await h.ask("read")).id).toBe(w.requestId);
  await settle();
  expect(h.notes).toHaveLength(1);
});

test("a read request that already waits for the owner is taken over by the write", async () => {
  const h = harness();
  const read = await h.ask();
  await until(async () => (await h.request(read.id)).state === "awaiting_approval");
  const old = (await h.request(read.id)).operationId;
  const w = await h.offered((await h.write()).json.id);
  expect(w.requestId).toBe(read.id);
  expect(w.setup.access).toBe("dml");
  expect((await h.call("POST", `/api/operations/${old}/approve`)).status).toBe(409);
  expect(h.log).toEqual([]);
  await h.approve(w);
  expect((await h.ended(w.id)).status).toBe("executed");
  expect(h.log).toEqual(["setup dml", "verified", `sql ${SQL}`]);
});

test("approving a read request never gives write; a write that came meanwhile offers its own setup afterwards", async () => {
  const h = harness();
  let release!: () => void;
  h.host.execute = () => new Promise<void>((r) => { release = r; });
  const read = await h.ask();
  await until(async () => (await h.request(read.id)).state === "awaiting_approval");
  await h.call("POST", `/api/operations/${(await h.request(read.id)).operationId}/approve`);
  await until(() => h.log.length === 1);
  const id = (await h.write()).json.id;
  expect((await h.read(id)).setup).toBeNull();
  h.host.execute = async () => {};
  release();
  const w = await h.offered(id);
  expect(h.deps.prodDbAccess!["orca:alpha"]).toEqual({ read: ["billing"] });
  expect(h.log).toEqual(["setup read", "verified"]);
  expect(w.requestId).not.toBe(read.id);
});

test("a read setup that failed does not hold up a write", async () => {
  const h = harness();
  h.host.fail = down;
  const read = await h.ask();
  await until(async () => (await h.request(read.id)).state === "awaiting_approval");
  await h.call("POST", `/api/operations/${(await h.request(read.id)).operationId}/approve`);
  await until(async () => (await h.request(read.id)).state === "failed");
  h.host.fail = null;
  const w = await h.offered((await h.write()).json.id);
  expect(w.setup).toMatchObject({ access: "dml", retry: false });
  await h.approve(w);
  expect((await h.ended(w.id)).status).toBe("executed");
  expect(h.log).toEqual(["setup read", "setup dml", "verified", `sql ${SQL}`]);
});

test("an approval counts only for the SQL and the setup that were shown", async () => {
  const h = harness();
  const w = await h.offered((await h.write()).json.id);
  for (const body of [undefined, {}, { setup: w.setup.fingerprint }, { setup: w.setup.fingerprint, sql: digest("DELETE FROM items") }, { setup: "0".repeat(64), sql: digest(SQL) }]) {
    expect((await h.approve(w, body ?? null)).status).toBe(409);
  }
  // A schema change of the same project widens the setup: what the phone showed before no longer holds.
  const wide = await h.offered((await h.write("ALTER TABLE items ADD COLUMN note text", { scope: "migration" })).json.id);
  expect(wide.setup.access).toBe("migration");
  expect((await h.approve(w)).status).toBe(409);
  await settle();
  expect(h.log).toEqual([]);
  const again = await h.read(w.id);
  expect(again.setup.access).toBe("migration");
  expect((await h.approve(again)).status).toBe(202);
  expect((await h.ended(w.id)).status).toBe("executed");
  expect(h.ran()).toEqual([`sql ${SQL}`]);
  await until(async () => (await h.read(wide.id)).status === "pending");
});

test("a failed setup runs no SQL and says which part failed; the same SQL can be proposed again and one approval retries", async () => {
  const h = harness();
  h.host.fail = { code: "ssh_failed", category: "connection", message: "SSH is unavailable", action: "Check the host" };
  const w = await h.offered((await h.write(SQL, { idempotencyKey: "k1" })).json.id);
  await h.approve(w);
  const failed = await h.ended(w.id);
  expect(failed).toMatchObject({ status: "failed", result: null });
  expect(failed.error).toStartWith("access_setup_failed: SSH is unavailable");
  expect(h.ran()).toEqual([]);
  expect(h.notes).toContain("Approved SQL was not run");
  expect(h.deps.prodDbAccess).toEqual({});
  h.host.fail = null;
  const second = await h.offered((await h.write(SQL, { idempotencyKey: "k1" })).json.id);
  expect(second.id).not.toBe(w.id);
  expect(second.setup.retry).toBe(true);
  await h.approve(second);
  expect((await h.ended(second.id)).status).toBe("executed");
  expect((await h.read(w.id)).status).toBe("failed");
  expect(h.ran()).toEqual([`sql ${SQL}`]);
});

test("a target that is not clear cannot be approved and the reason is named", async () => {
  const h = harness({ discoverDbTargets: async () => ({ candidates: ["a", "b"].map((id) => ({ id, instance: "acme", uuid: id, server: "acme", container: id, engine: "postgres" as const, name: id, db: "stock", environment: "production", matched: true, verified: true, status: "running" })), blocks: [] }) });
  const { json } = await h.call("POST", "/api/prod-db/stock/write", { sql: SQL }, alpha);
  await until(async () => (await h.read(json.id)).access.state === "blocked");
  const w = await h.read(json.id);
  expect(w.setup).toBeNull();
  expect(w.access.blocks.map((b: Block) => b.code)).toContain("target_selection");
  expect((await h.approve(w, { setup: "x", sql: digest(SQL) })).status).toBe(409);
  await settle();
  expect(h.notes).toEqual(["Production SQL cannot be approved yet"]);
  expect(h.log).toEqual([]);
});

test("a target that moves after the approval is not written to", async () => {
  const h = harness();
  h.host.execute = async () => {
    // Another setup moves the database while this one works; the approved plan is for the old place.
    const c = JSON.parse(readFileSync(h.catalogPath, "utf8")); c.databases[0].container = "db9"; writeFileSync(h.catalogPath, JSON.stringify(c));
  };
  const w = await h.offered((await h.write()).json.id);
  await h.approve(w);
  expect((await h.ended(w.id)).error).toStartWith("access_setup_");
  expect(h.ran()).toEqual([]);
});

test("refusing the write takes its access request along and does not hold up the next one", async () => {
  const h = harness();
  const w = await h.offered((await h.write()).json.id);
  expect((await h.call("POST", `/api/prod-db/writes/${w.id}/reject`)).status).toBe(200);
  expect((await h.request(w.requestId)).state).toBe("rejected");
  expect((await h.approve(w)).status).toBe(409);
  const next = await h.offered((await h.write("UPDATE items SET active=0 WHERE id=7")).json.id);
  expect(next.requestId).not.toBe(w.requestId);
  await settle();
  expect(h.log).toEqual([]);
});

test("refusing the write leaves the project's own read request, narrowed back to reading", async () => {
  const h = harness();
  const read = await h.ask();
  await until(async () => (await h.request(read.id)).state === "awaiting_approval");
  const w = await h.offered((await h.write()).json.id);
  await h.call("POST", `/api/prod-db/writes/${w.id}/reject`);
  await until(async () => (await h.request(read.id)).state === "awaiting_approval");
  const back = await h.request(read.id);
  expect(back).toMatchObject({ requested_scope: "read", why: "Check the totals", coveredBy: null });
  expect(back.plan.write).toBe(false);
  expect((await h.call("POST", `/api/operations/${back.operationId}/approve`)).status).toBe(202);
  await until(async () => (await h.request(read.id)).state === "ready");
  expect(h.deps.prodDbAccess!["orca:alpha"]).toEqual({ read: ["billing"] });
  expect(h.log).toEqual(["setup read", "verified"]);
});

test("a write refused while its access is being set up does not run", async () => {
  const h = harness();
  let release!: () => void;
  h.host.execute = () => new Promise<void>((r) => { release = r; });
  const w = await h.offered((await h.write()).json.id);
  await h.approve(w);
  await until(() => h.log.length === 1);
  expect((await h.read(w.id)).setup).toMatchObject({ state: "running" });
  expect((await h.call("POST", `/api/prod-db/writes/${w.id}/reject`)).status).toBe(200);
  release();
  await until(() => h.log.includes("verified"));
  await settle();
  expect((await h.read(w.id)).status).toBe("rejected");
  expect(h.ran()).toEqual([]);
});

test("an approval whose setup takes too long expires", async () => {
  const h = harness();
  let release!: () => void;
  h.host.execute = () => new Promise<void>((r) => { release = r; });
  const w = await h.offered((await h.write()).json.id);
  await h.approve(w);
  h.deps.db.query("UPDATE prod_writes SET setup_approved_at=setup_approved_at-? WHERE id=?").run(SETUP_APPROVAL_MS, w.id);
  expect((await h.ended(w.id)).error).toStartWith("access_setup_expired");
  release();
  await until(() => h.log.includes("verified"));
  await settle();
  expect(h.ran()).toEqual([]);
});

test("a restart during the setup continues it once the vault is open, and the SQL runs once", async () => {
  const h = harness();
  h.host.execute = () => new Promise<void>(() => {});
  const w = await h.offered((await h.write()).json.id);
  await h.approve(w);
  await until(() => h.log.length === 1);
  h.host.execute = async () => {};
  let locked = true;
  const vault = { isLocked: () => locked } as ApiDeps["vault"];
  const after = h.restart(h, { vault, onboardingPollMs: 10 });
  await settle();
  expect((await after.read(w.id)).setup.state).toBe("running");
  expect(h.log).toEqual(["setup dml"]);
  locked = false;
  expect((await after.ended(w.id)).status).toBe("executed");
  await settle();
  expect(h.ran()).toEqual([`sql ${SQL}`]);
});

test("a restart between the setup and the SQL runs the SQL once; a restart during the SQL never runs it again", async () => {
  const h = harness();
  h.host.sql = () => new Promise(() => {});
  const w = await h.offered((await h.write()).json.id);
  await h.approve(w);
  await until(() => h.ran().length === 1);
  const during = h.restart(h);
  await settle();
  expect(await during.read(w.id)).toMatchObject({ status: "failed" });
  expect((await during.read(w.id)).error).toStartWith("Host restarted during SQL execution");
  expect(h.ran()).toHaveLength(1);

  h.deps.db.query("UPDATE prod_writes SET status='blocked' WHERE id=?").run(w.id); // as it was just before the SQL started
  h.host.sql = async () => ({ rows: 1, note: "1 rows written" });
  h.log.length = 0;
  const between = h.restart(h);
  h.deps.db.query("UPDATE prod_writes SET status='rejected' WHERE id=?").run(w.id);
  expect((await between.ended(w.id)).status).toBe("executed");
  await settle();
  expect(h.ran()).toHaveLength(1);
});

test("a project taken away meanwhile, another project and an agent cannot use the approval", async () => {
  let there = true;
  const h = harness({ orcaProject: (name) => name === "beta" || name === "alpha" && there ? { servers: [], apps: [] } : undefined });
  let release!: () => void;
  h.host.execute = () => new Promise<void>((r) => { release = r; });
  const w = await h.offered((await h.write()).json.id);
  await h.approve(w);
  await until(() => h.log.length === 1);
  const beta = (await h.call("POST", "/api/prod-db/billing/write", { sql: SQL }, "beta")).json;
  // Neither the project itself nor another one can approve.
  for (const p of ["alpha", "beta"]) expect((await h.call("POST", `/api/prod-db/writes/${beta.id}/approve`, { setup: "x", sql: digest(SQL) }, p)).status).toBe(403);
  expect(beta.id).not.toBe(w.id);
  there = false;
  release();
  expect((await h.ended(w.id)).error).toStartWith("access_setup_changed");
  expect(h.ran()).toEqual([]);
  expect((await h.read(beta.id)).status).toBe("blocked");
  expect(h.deps.prodDbAccess!["orca:beta"]).toBeUndefined();
});

test("a project that is gone takes its waiting SQL along", async () => {
  const h = harness();
  const w = await h.offered((await h.write()).json.id);
  forgetOtherProjects({ db: h.deps.db }, new Set(["beta"]));
  expect((await h.read(w.id)).status).toBe("rejected");
  expect((await h.approve(w)).status).toBe(409);
});

test("a setup that waits for something says so instead of offering an approval, and offers it by itself later", async () => {
  const h = harness();
  h.host.blocks = [down];
  const id = (await h.write()).json.id;
  await until(async () => (await h.read(id)).access.state === "blocked");
  const w = await h.read(id);
  expect(w.setup).toBeNull();
  expect(w.access.blocks[0].message).toBe("Host is down");
  await until(() => h.notes.length === 1);
  h.host.blocks = [];
  await h.call("POST", `/api/prod-db/requests/${w.requestId}/prepare`, {}, alpha);
  await h.offered(id);
  await settle();
  expect(h.notes).toEqual(["Production SQL cannot be approved yet", "Production SQL awaiting approval"]);
});

// The owner's approvals of one project and database keep their order. `wait` says that the caller knows an approval may only queue.
const waits = { wait: true };
const alter = "ALTER TABLE items ADD COLUMN note text", purge = "DELETE FROM items WHERE active=0";
/** SQL that needs a new setup is approved and its setup is held; SQL for the access that exists already waits for the owner. */
async function queued(over: Partial<ApiDeps> = {}) {
  const h = harness(over);
  const first = await h.offered((await h.write()).json.id);
  await h.approve(first); await h.ended(first.id);
  h.log.length = h.notes.length = 0;
  const hold: { release: () => void } = { release: () => {} };
  h.host.execute = () => new Promise<void>((r) => { hold.release = r; });
  const slow = await h.offered((await h.write(alter, { scope: "migration" })).json.id);
  const quick = (await h.write(purge)).json;
  expect(quick.status).toBe("pending");
  expect((await h.approve(slow)).status).toBe(202);
  await until(() => h.log.includes("setup migration"));
  return { h, slow, quick, hold };
}

test("a write approved later waits for an earlier one whose access is still being set up", async () => {
  const { h, slow, quick, hold } = await queued();
  // Who does not know the queue would call it done, so it is refused with the reason.
  expect(await h.approve(quick, {})).toMatchObject({ status: 409, json: { code: "earlier_write" } });
  expect((await h.read(quick.id)).status).toBe("pending");
  expect(await h.approve(quick, waits)).toMatchObject({ status: 202, json: { status: "blocked", code: "waiting_for_earlier_write", setup: null } });
  expect((await h.approve(quick, waits)).status).toBe(409);
  await settle();
  expect(h.ran()).toEqual([]);
  hold.release();
  expect((await h.ended(quick.id)).status).toBe("executed");
  expect((await h.ended(slow.id)).status).toBe("executed");
  await settle();
  expect(h.ran()).toEqual([`sql ${alter}`, `sql ${purge}`]);
});

test("a write approved later waits until the SQL of an earlier one ends, not only until it starts", async () => {
  const h = harness();
  const first = await h.offered((await h.write()).json.id);
  await h.approve(first); await h.ended(first.id);
  h.log.length = 0;
  let end!: () => void;
  h.host.sql = () => new Promise((r) => { end = () => r({ rows: 1, note: "1 rows written" }); });
  const a = (await h.write(alter.replace("ALTER", "UPDATE"))).json, b = (await h.write(purge)).json;
  const running = h.approve(a, waits);
  await until(() => h.ran().length === 1);
  expect((await h.approve(b, waits)).status).toBe(202);
  await settle();
  expect(h.ran()).toHaveLength(1);
  h.host.sql = async () => ({ rows: 1, note: "1 rows written" });
  end();
  expect((await running).status).toBe(200);
  expect((await h.ended(b.id)).status).toBe("executed");
  expect(h.ran()).toHaveLength(2);
});

test("an earlier write that expires or is refused does not block the later one", async () => {
  for (const how of ["expired", "refused"]) {
    const { h, slow, quick } = await queued();
    await h.approve(quick, waits);
    if (how === "expired") h.deps.db.query("UPDATE prod_writes SET setup_approved_at=setup_approved_at-? WHERE id=?").run(SETUP_APPROVAL_MS, slow.id);
    else expect((await h.call("POST", `/api/prod-db/writes/${slow.id}/reject`)).status).toBe(200);
    expect((await h.ended(quick.id)).status).toBe("executed");
    expect((await h.read(slow.id)).status).toBe(how === "refused" ? "rejected" : "failed");
    expect(h.ran()).toEqual([`sql ${purge}`]);
  }
});

test("when an earlier write fails, the later ones go back to the owner and run only after a new approval", async () => {
  for (const how of ["the setup", "the SQL"]) {
    const { h, slow, quick, hold } = await queued();
    await h.approve(quick, waits);
    if (how === "the setup") h.host.fail = down; else h.host.sql = async () => { throw new Error("database_write_failed: SQLSTATE 42601"); };
    h.notes.length = 0;
    hold.release();
    expect((await h.ended(slow.id)).status).toBe("failed");
    await until(() => h.notes.includes("Production SQL awaiting approval"));
    await settle();
    expect(await h.read(quick.id)).toMatchObject({ status: "pending", setup_approved_at: null });
    expect(h.ran()).toEqual(how === "the setup" ? [] : [`sql ${alter}`]);
    expect(h.notes.filter((n) => n === "Production SQL awaiting approval")).toHaveLength(1);
    h.host.sql = async () => ({ rows: 1, note: "1 rows written" });
    expect((await h.approve(quick, waits)).status).toBe(200);
    expect(h.ran().at(-1)).toBe(`sql ${purge}`);
  }
});

test("SQL approved directly that fails returns the later ones as well, but not those of another project", async () => {
  const h = harness();
  for (const p of ["alpha", "beta"]) {
    const { id } = (await h.call("POST", "/api/prod-db/billing/write", { sql: SQL }, p)).json;
    await h.approve(await h.offered(id)); expect((await h.ended(id)).status).toBe("executed");
  }
  const ends: Record<string, (ok: boolean) => void> = {};
  h.deps.execProdWrite = ({ sql }) => new Promise((yes, no) => { ends[sql] = (ok) => ok ? yes({ rows: 1, note: "1 rows written" }) : no(new Error("database_write_failed: SQLSTATE 42601")); });
  const propose = async (sql: string, p: string) => (await h.call("POST", "/api/prod-db/billing/write", { sql }, p)).json;
  const a1 = await propose("A1", "alpha"), a2 = await propose("A2", "alpha"), b1 = await propose("B1", "beta"), b2 = await propose("B2", "beta");
  const runs = [h.approve(a1, waits), h.approve(b1, waits)];
  await until(() => !!ends.A1 && !!ends.B1);
  for (const w of [a2, b2]) expect((await h.approve(w, waits)).status).toBe(202);
  ends.A1!(false); expect((await runs[0]!).status).toBe(502);
  await settle();
  expect((await h.read(a2.id)).status).toBe("pending");
  expect((await h.read(b2.id)).code).toBe("waiting_for_earlier_write");
  ends.B1!(true); await runs[1];
  await until(() => !!ends.B2); ends.B2!(true);
  expect((await h.ended(b2.id)).status).toBe("executed");
  expect(ends.A2).toBeUndefined();
});

test("a restart in the middle of the SQL returns the writes approved after it to the owner", async () => {
  const { h, slow, quick, hold } = await queued();
  await h.approve(quick, waits);
  h.host.sql = () => new Promise(() => {});
  hold.release();
  await until(() => h.ran().length === 1);
  h.host.sql = async () => ({ rows: 1, note: "1 rows written" });
  h.notes.length = 0;
  const after = h.restart(h);
  h.deps.db.query("UPDATE prod_writes SET status='rejected' WHERE status='blocked'").run(); // the old process is gone
  await until(() => h.notes.includes("Production SQL awaiting approval"));
  await settle();
  expect(h.notes).toEqual(["Result of approved SQL is unknown", "Production SQL awaiting approval"]);
  expect((await after.read(slow.id)).error).toStartWith("Host restarted during SQL execution");
  expect((await after.read(quick.id)).status).toBe("pending");
  expect(h.ran()).toEqual([`sql ${alter}`]);
  expect((await after.approve(quick, waits)).status).toBe(200);
  expect(h.ran()).toHaveLength(2);
});

test("a returned write that still needs its access setup is offered and announced again", async () => {
  const h = harness();
  const first = await h.offered((await h.write()).json.id), second = await h.offered((await h.write(purge)).json.id);
  await until(async () => (await h.read(second.id)).asked === "ready");
  // As devd leaves it when it stops while the first SQL runs.
  h.deps.db.query("UPDATE prod_writes SET status='approved' WHERE id=?").run(first.id);
  h.deps.db.query("UPDATE prod_writes SET setup_approved_at=1,setup_operation=999,setup_plan='x' WHERE id=?").run(second.id);
  h.notes.length = 0;
  const after = h.restart(h);
  h.deps.db.query("UPDATE prod_writes SET status='rejected' WHERE status='blocked'").run(); // the old process is gone
  await after.offered(second.id);
  await until(() => h.notes.length === 2);
  expect(h.notes).toEqual(["Result of approved SQL is unknown", "Production SQL awaiting approval"]);
  expect(h.ran()).toEqual([]);
});

test("a queued write survives a restart, can be refused, expires, and never runs on another target", async () => {
  const ids = async (change: (x: Awaited<ReturnType<typeof queued>>) => unknown) => {
    const x = await queued(); await x.h.approve(x.quick, waits); await change(x); return x;
  };
  const again = await ids(() => {});
  again.h.host.execute = async () => {};
  const after = again.h.restart(again.h, { onboardingPollMs: 10 });
  again.h.deps.db.query("UPDATE prod_writes SET status='rejected' WHERE status='blocked'").run(); // the old process is gone
  expect((await after.ended(again.quick.id)).status).toBe("executed");
  expect(again.h.ran()).toEqual([`sql ${alter}`, `sql ${purge}`]);

  const refused = await ids((x) => x.h.call("POST", `/api/prod-db/writes/${x.quick.id}/reject`));
  refused.hold.release(); await refused.h.ended(refused.slow.id); await settle();
  expect(refused.h.ran()).toEqual([`sql ${alter}`]);

  const late = await ids((x) => x.h.deps.db.query("UPDATE prod_writes SET setup_approved_at=setup_approved_at-? WHERE id=?").run(SETUP_APPROVAL_MS, x.quick.id));
  expect((await late.h.ended(late.quick.id)).error).toStartWith("access_setup_expired");

  const moved = await ids((x) => { x.h.deps.prodCatalog!.databases[0]!.db = "elsewhere"; });
  expect((await moved.h.ended(moved.quick.id)).error).toStartWith("access_setup_changed");
  expect(moved.h.ran()).toEqual([]);
});

test("a restart during the SQL tells the owner that the result is unknown", async () => {
  const h = harness();
  h.host.sql = () => new Promise(() => {});
  const w = await h.offered((await h.write()).json.id);
  await h.approve(w);
  await until(() => h.ran().length === 1);
  h.notes.length = 0;
  const after = h.restart(h);
  expect(h.notes).toEqual(["Result of approved SQL is unknown"]);
  h.restart(after);
  expect(h.notes).toHaveLength(1);
});

test("the write names the real server and database, whatever name the agent used", async () => {
  const h = harness();
  h.deps.prodCatalog!.databases[0]!.db = "customers";
  writeFileSync(h.catalogPath, readFileSync(h.catalogPath, "utf8").replace('"db":"billing"', '"db":"customers"'));
  const place = { server: "acme", database: "customers" };
  const w = await h.offered((await h.write()).json.id);
  expect(w).toMatchObject({ db: "billing", target: place, setup: place });
  await h.approve(w);
  expect((await h.ended(w.id)).target).toEqual(place);
  expect((await h.write(purge)).json).toMatchObject({ status: "pending", target: place });
});

test("refusing an access that is already approved says so", async () => {
  const h = harness();
  h.host.execute = () => new Promise<void>(() => {});
  const w = await h.offered((await h.write()).json.id);
  await h.approve(w);
  await until(() => h.log.length === 1);
  expect(await h.call("POST", `/api/prod-db/requests/${w.requestId}/reject`)).toMatchObject({ status: 409, json: { code: "setup_approved" } });
});
