import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync, statSync, writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { createApp, type ApiDeps } from "../src/api";
import { insertSession } from "../src/db";
import { startDbProxy } from "../src/dbProxy";
import { createDbTargets } from "../src/dbTargets";
import { createOrcaGate, forgetOtherProjects, orcaKeyAllowed, readOrcaProjects, type OrcaProject } from "../src/orcaGate";
import { loadCatalog, readAccessFile } from "../src/prodDb";
import { createProposal } from "../src/prodWrites";
import { getApproval, liveGrant } from "../src/sshApprovals";
import { createScopeGrant } from "../src/sshScopeGrants";
import type { SshServer } from "../src/sshServers";
import type { Checks } from "../src/deployProof";
import { fakeDeps } from "./helpers/apiHarness";

const cleanup: (() => unknown)[] = [];
afterEach(async () => { for (const f of cleanup.splice(0).reverse()) await f(); });

const allServers: SshServer[] = [
  { name: "alpha-web", key: "alpha-key", user: "app", host: "192.0.2.1", port: 22 },
  { name: "other-web", key: "other-key", user: "app", host: "192.0.2.2", port: 22 },
  { name: "alpha-shared", key: "shared-key", user: "app", host: "192.0.2.3", port: 22 },
  { name: "other-shared", key: "shared-key", user: "app", host: "192.0.2.4", port: 22 },
];
const catalogJson = {
  servers: { acme: { host: "192.0.2.1", port: 22, user: "main", key: "tunnel" } },
  databases: ["billing", "secret_crm"].map((name, i) => ({ name, server: "acme", container: `db${i}`, engine: "postgres", hostPort: 15500 + i, db: name, roUser: `${name}_ro`, opItem: `ro ${name}`, rwUser: `${name}_rw`, rwOpItem: `rw ${name}` })),
};

/** devd with two Orca projects behind real sockets. `owner` calls it as the dashboard does (a trusted address). */
async function harness(over: Partial<ApiDeps> = {}) {
  const root = mkdtempSync("/tmp/orca-gate-"); // short: a socket path has a length limit
  cleanup.push(() => rmSync(root, { recursive: true, force: true }));
  const file = join(root, "projects.json"), catalogPath = join(root, "catalog.json"), accessPath = join(root, "access.json");
  const save = (p: Record<string, OrcaProject>) => writeFileSync(file, JSON.stringify(p));
  save({ alpha: { servers: ["alpha-web", "alpha-shared"], apps: ["acme/app1"] }, beta: { servers: [], apps: [] } });
  writeFileSync(catalogPath, JSON.stringify(catalogJson));
  const catalog = loadCatalog(catalogPath);
  const servers = [...allServers], access = (over.prodDbAccess ?? {});
  const activated: string[] = [], killed: string[] = [], notes: string[] = [], notified: (string | undefined)[] = [], executed: string[] = [], deployed: string[] = [], onboarded: string[] = [];
  const targets = createDbTargets({ entries: () => catalog.databases });
  const deps = fakeDeps({
    remoteAddr: (c) => (c.env as { from?: string } | undefined)?.from,
    sshApprovalEnabled: true, sshServers: () => servers,
    sshKeyLister: async () => ["alpha-key", "other-key", "shared-key", "unused-key"].map((title) => ({ title, vault: "V" })),
    sshAgents: {
      activate: async (s, t) => { activated.push(`${s}:${t}`); return { agentSock: "/run/devd/ssh-agent.sock" }; },
      kill: async (s, t) => { killed.push(`${s}:${t ?? "*"}`); }, sockPathFor: () => "",
    },
    orcaProject: (name) => { try { return readOrcaProjects(file).get(name); } catch { return undefined; } },
    notify: (title, _message, extra) => { notes.push(title); notified.push(extra?.target?.kind); },
    prodCatalog: catalog, prodCatalogPath: catalogPath, prodAccessPath: accessPath, prodDbAccess: access, dbTargets: targets, dbProxyHost: "172.17.0.1:5433",
    dbOnboardingHost: { preflight: async () => [], execute: async (p) => { onboarded.push(p.entry.name); }, verify: async () => {} },
    execProdWrite: async ({ sql }) => { executed.push(sql); return { rows: 1, note: "1 rows written" }; },
    prepareDeployment: async (p) => ({ project: p.application!, application: p.application!, instance: p.instance, changes: ["Queue it."] }),
    execOperation: async (_, p) => { deployed.push(p.application!); return "queued"; },
    operationPollMs: 20,
    ...over,
  });
  const app = createApp(deps);
  const gate = createOrcaGate({
    root, projects: () => readOrcaProjects(file), fetch: (req, env) => app.fetch(req, env),
    database: (kind, path, session) => kind === "mysql" ? undefined : startDbProxy({
      port: 0, hostname: "unused", unix: { path, session }, targets, vault: { isLocked: () => false } as never, readSecret: () => "REAL",
      connect: async (t, _pw, onData) => { onData(Buffer.from(`hello ${t.entry.name}`)); return { write() {}, end() {} }; },
    }),
    sshServers: () => servers, killAgent: async (s) => { killed.push(`${s}:*`); },
    forgetOthers: (names) => forgetOtherProjects({ db: deps.db, access, accessPath, targets }, names), log: (m) => { notes.push(m); },
  });
  await gate.sync();
  cleanup.push(() => gate.stop());
  const as = (project: string) => async (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) => {
    const r = await fetch(`http://localhost${path}`, { unix: join(root, project, "api.sock"), method,
      headers: { ...(body === undefined ? {} : { "content-type": "application/json" }), ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await r.text();
    let json: any = text; try { json = JSON.parse(text); } catch {}
    return { status: r.status, json };
  };
  const from = (addr: string) => async (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) => {
    const r = await app.request(path, { method, headers: { "content-type": "application/json", ...headers }, body: body === undefined ? undefined : JSON.stringify(body) }, { from: addr });
    const text = await r.text();
    let json: any = text; try { json = JSON.parse(text); } catch {}
    return { status: r.status, json };
  };
  return { root, file, save, servers, access, deps, app, gate, targets, accessPath, alpha: as("alpha"), beta: as("beta"), owner: from("127.0.0.1"), container: from("172.18.0.5"),
    activated, killed, notes, notified, executed, deployed, onboarded };
}
function startupPacket(user: string): Buffer {
  const body = Buffer.from(`user\0${user}\0\0`), head = Buffer.alloc(8);
  head.writeInt32BE(8 + body.length, 0); head.writeInt32BE(196608, 4);
  return Buffer.concat([head, body]);
}
async function until(fn: () => boolean | Promise<boolean>) { for (let i = 0; i < 300; i++) { if (await fn()) return; await Bun.sleep(5); } throw new Error("did not settle"); }
const wantBilling = async (call: (m: string, p: string, b?: unknown) => Promise<{ json: any }>): Promise<number> =>
  (await call("POST", "/api/prod-db/requests", { wanted: "billing", why: "check totals" })).json.id;
const ask = { title: "alpha-key", why: "restart the web", server: "alpha-web" };

test("every route outside the list is closed, whatever the project claims to be", async () => {
  const h = await harness();
  insertSession(h.deps.db, { id: "dev-shop-web", folder: "apps", project: "shop", repo: "web", container: "dev-shop-web", port_base: 40100, status: "running", solo: 0, created_at: 1, last_active_at: 1, important: 0 });
  // The whole route table of the app: a route added later is closed too unless it is listed on purpose.
  const listed = /^\/api\/(health|deploy-proofs\/pictures|op\/ssh-keys|ssh-approvals(\/:id(\/activate)?)?|prod-db\/(catalog|:name\/(url|write)|writes\/:id|requests(\/:id(\/(prepare|resume))?)?)|operations(\/:id)?|coolify\/(instances|:instance\/(applications\/:uuid\/logs|requests|resources\/:kind.*)|requests\/:id\/secrets))$/;
  let closed = 0;
  for (const { method, path } of h.app.routes) {
    if (method === "ALL" || listed.test(path)) continue;
    const real = path.replace(/:[A-Za-z]+(\{[^}]*\})?/g, "1").replace("*", "x");
    const r = await h.alpha(method, real, ["GET", "HEAD"].includes(method) ? undefined : {}, { "x-devbox-session": "dev-shop-web" });
    if (r.status !== 403) throw new Error(`${method} ${real} answered ${r.status}`);
    closed++;
  }
  expect(closed).toBeGreaterThan(100);
  for (const [m, p] of [["GET", "/"], ["GET", "/api/ssh-approvals"], ["POST", "/api/ssh-approvals/x/approve"], ["POST", "/api/operations/1/approve"], ["POST", "/api/prod-db/writes/1/approve"],
    ["GET", "/api/operations"], ["GET", "/api/prod-db/requests"], ["POST", "/api/vault/lock"], ["GET", "/api/prod-db/billing%2f..%2fcatalog"], ["GET", "/api/health/../config"]] as const) {
    expect([p, (await h.alpha(m, p, m === "POST" ? {} : undefined)).status]).toEqual([p, 403]);
  }
}, 30_000);

test("nobody else can act as an Orca project", async () => {
  const h = await harness();
  for (const call of [h.container, h.owner]) {
    expect((await call("POST", "/api/ssh-approvals", ask, { "x-devbox-session": "orca-alpha" })).status).toBe(403);
    expect((await call("POST", "/api/ssh-approvals", { ...ask, session: "orca-alpha" })).status).toBe(403);
    expect((await call("GET", "/api/prod-db/billing/url", undefined, { "x-devbox-session": "orca-alpha" })).status).toBe(403);
  }
  expect(h.notes).toEqual([]);
});

test("SSH: the key is issued only after the owner's approval and only to the project that asked", async () => {
  const h = await harness({ orcaOneTimeKeyMs: 80 });
  // The header names another session; the socket decides.
  const asked = await h.alpha("POST", "/api/ssh-approvals", { ...ask, session: "dev-shop-web" }, { "x-devbox-session": "orca-beta" });
  expect(asked.status).toBe(202);
  const id = asked.json.id as string;
  expect(getApproval(h.deps.db, id)?.session_id).toBe("orca-alpha");
  expect(h.notes).toEqual(["SSH key awaiting approval (orca-alpha)"]);
  expect((await h.alpha("POST", `/api/ssh-approvals/${id}/activate`, {})).status).toBe(403);
  expect((await h.beta("GET", `/api/ssh-approvals/${id}`)).status).toBe(404);
  expect((await h.alpha("POST", `/api/ssh-approvals/${id}/approve`, {})).status).toBe(403);
  expect((await h.container("POST", `/api/ssh-approvals/${id}/approve`, {})).status).toBe(403);
  expect(h.activated).toEqual([]);

  expect((await h.owner("POST", `/api/ssh-approvals/${id}/approve`, {})).status).toBe(200);
  expect((await h.beta("POST", `/api/ssh-approvals/${id}/activate`, {})).status).toBe(404);
  expect((await h.alpha("POST", `/api/ssh-approvals/${id}/activate`, {})).status).toBe(200);
  expect(h.activated).toEqual(["orca-alpha:alpha-key"]);
  // Approved once = usable once: the agent goes away on its own and the next request asks again.
  expect(h.killed).toEqual([]);
  await until(() => h.killed.length > 0);
  expect(h.killed).toEqual(["orca-alpha:alpha-key"]);
  expect((await h.alpha("POST", "/api/ssh-approvals", ask)).status).toBe(202);
});

test("SSH: a timed approval keeps the key until it runs out, for that server only", async () => {
  const h = await harness({ orcaOneTimeKeyMs: 20 });
  const id = (await h.alpha("POST", "/api/ssh-approvals", ask)).json.id;
  await h.owner("POST", `/api/ssh-approvals/${id}/approve`, { grantMinutes: 10 });
  expect((await h.alpha("POST", `/api/ssh-approvals/${id}/activate`, {})).status).toBe(200);
  await Bun.sleep(80);
  expect(h.killed).toEqual([]);
  expect((await h.alpha("POST", "/api/ssh-approvals", ask)).status).toBe(200);
  expect(liveGrant(h.deps.db, "orca-beta", "alpha-key", "app@192.0.2.1:22")).toBeUndefined();
});

test("SSH: foreign servers, unknown targets and keys shared with a foreign server are refused without a prompt", async () => {
  const h = await harness();
  for (const body of [
    { ...ask, title: "other-key", server: "other-web" }, { ...ask, title: "other-key", server: undefined, target: "app@192.0.2.2" },
    { ...ask, server: undefined, target: "root@192.0.2.1" }, { ...ask, server: undefined }, { ...ask, title: "unused-key", server: undefined, target: "a@b" },
    { ...ask, title: "shared-key", server: "alpha-shared" },
  ]) expect((await h.alpha("POST", "/api/ssh-approvals", body)).status).toBe(403);
  expect((await h.beta("POST", "/api/ssh-approvals", ask)).status).toBe(403);
  expect(h.notes).toEqual([]);
  expect((await h.alpha("GET", "/api/op/ssh-keys")).json.keys).toEqual([{ title: "alpha-key", vault: "V", servers: [{ name: "alpha-web", user: "app", host: "192.0.2.1", port: 22 }] }]);
  expect((await h.beta("GET", "/api/op/ssh-keys")).json.keys).toEqual([]);
  expect(orcaKeyAllowed({ servers: ["alpha-shared", "other-shared"], apps: [] }, allServers, "shared-key")).toBe(true);
});

test("SSH: neither the break-glass switch nor a key granted to all sessions skips the approval", async () => {
  const h = await harness({ sshApprovalEnabled: false });
  createScopeGrant(h.deps.db, { title: "alpha-key", by: "dashboard", grantPermanent: true });
  expect((await h.alpha("POST", "/api/ssh-approvals", ask)).status).toBe(202);
  expect(h.activated).toEqual([]);
});

test("database: reading waits for approval, then works for that project only, through its own socket", async () => {
  const h = await harness();
  expect((await h.alpha("GET", "/api/prod-db/catalog")).json).toEqual({ databases: [] });
  // Looking a name up neither prompts the owner nor tells whether it exists.
  for (const name of ["billing", "no_such_db"]) expect(await h.alpha("GET", `/api/prod-db/${name}/url`)).toMatchObject({ status: 403, json: { code: "read_access_not_granted" } });
  expect(h.notes).toEqual([]);
  const request = await wantBilling(h.alpha);
  await until(async () => (await h.alpha("GET", `/api/prod-db/requests/${request}`)).json.state === "awaiting_approval");
  const prepared = await h.alpha("POST", `/api/prod-db/requests/${request}/prepare`, {});
  expect(prepared.json.state).toBe("awaiting_approval");
  await Bun.sleep(60);
  expect(h.onboarded).toEqual([]);
  expect((await h.alpha("GET", "/api/prod-db/billing/url")).status).toBe(403);
  expect((await h.alpha("POST", `/api/operations/${prepared.json.operationId}/approve`, {})).status).toBe(403);
  expect((await h.beta("GET", `/api/prod-db/requests/${request}`)).status).toBe(403);

  expect((await h.owner("POST", `/api/operations/${prepared.json.operationId}/approve`, {})).status).toBe(202);
  await until(() => existsSync(h.accessPath));
  await until(async () => (await h.alpha("GET", `/api/prod-db/requests/${request}`)).json.state === "ready");
  expect(readAccessFile(h.accessPath)).toEqual({ "orca:alpha": { read: ["billing"] } });
  expect((await h.alpha("GET", "/api/prod-db/catalog")).json.databases.map((d: any) => d.name)).toEqual(["billing"]);
  const url = new URL((await h.alpha("GET", "/api/prod-db/billing/url")).json);
  expect(url.host).toBe("127.0.0.1:15433");
  expect((await h.beta("GET", "/api/prod-db/billing/url")).status).toBe(403);

  const reply = (project: string) => new Promise<string>((resolve) => {
    void Bun.connect({ unix: join(h.root, project, "db.sock"), socket: {
      open(s) { s.write(startupPacket(url.username)); }, data(s, b) { resolve(b.toString()); s.end(); }, close() { resolve("closed"); }, error() { resolve("closed"); },
    } });
  });
  expect(await reply("alpha")).toBe("hello billing");
  expect(await reply("beta")).toBe("closed"); // a leaked login is useless in another project
});

test("database: the agent cannot widen or redirect a plan that is still being prepared", async () => {
  const block = { code: "preflight_failed", category: "connection" as const, message: "down", action: "retry" };
  const h = await harness({ dbOnboardingHost: { preflight: async () => [block], execute: async () => {}, verify: async () => {} } });
  const id = await wantBilling(h.alpha);
  const r = await h.alpha("POST", `/api/prod-db/requests/${id}/prepare`, { write: true, opItem: "something else" });
  expect(r.json.state).toBe("blocked");
  expect([r.json.plan.write, r.json.plan.input.opItem]).toEqual([false, "ro billing"]);
});

test("database: SQL runs only after the owner approves that exact statement", async () => {
  const h = await harness({ prodDbAccess: { "orca:alpha": { read: ["billing"], write: ["billing"] } } });
  const w = await h.alpha("POST", "/api/prod-db/billing/write", { sql: "UPDATE items SET active=1" });
  expect(w.json.status).toBe("pending");
  expect((await h.beta("GET", `/api/prod-db/writes/${w.json.id}`)).status).toBe(404);
  await Bun.sleep(60);
  expect(h.executed).toEqual([]);
  expect((await h.owner("POST", `/api/prod-db/writes/${w.json.id}/approve`, {})).status).toBe(200);
  expect(h.executed).toEqual(["UPDATE items SET active=1"]);
  const foreign = await h.beta("POST", "/api/prod-db/billing/write", { sql: "DELETE FROM items" });
  expect(foreign.json.status).toBe("blocked");
  expect(h.executed).toHaveLength(1);
});

test("database: a refusal holds for a day, not for good", async () => {
  const h = await harness();
  const first = await wantBilling(h.alpha);
  expect((await h.owner("POST", `/api/prod-db/requests/${first}/reject`, {})).status).toBe(204);
  expect(await wantBilling(h.alpha)).toBe(first);
  h.deps.db.query("UPDATE db_requests SET decided_at=decided_at-86400000 WHERE id=?").run(first);
  expect(await wantBilling(h.alpha)).toBeGreaterThan(first);
});

test("deploy: waits for approval and only the project's own application can be asked for", async () => {
  const h = await harness();
  const params = { instance: "acme", application: "app1", why: "Fixes the sign-in." };
  const op = await h.alpha("POST", "/api/operations", { op: "deploy", params });
  expect(op.json.status).toBe("pending");
  expect(JSON.parse(JSON.parse(op.json.params).changes)[0]).toBe("Requested by Orca project orca-alpha.");
  expect(JSON.parse(op.json.params).why).toBe("Fixes the sign-in.");
  expect(h.notes).toEqual(["Deployment awaiting approval (orca-alpha)"]);
  expect(h.notified).toEqual(["operations"]); // the screen where it can be approved
  await Bun.sleep(80);
  expect(h.deployed).toEqual([]);
  expect((await h.beta("GET", `/api/operations/${op.json.id}`)).status).toBe(403);
  for (const body of [{ op: "deploy", params: { ...params, application: "app2" } }, { op: "deploy", params: { ...params, instance: "other" } }, { op: "deploy", params: { project: "shop" } }, { op: "restart-app", params: { project: "shop" } }]) {
    expect((await h.alpha("POST", "/api/operations", body)).status).toBeGreaterThanOrEqual(400);
  }
  expect((await h.beta("POST", "/api/operations", { op: "deploy", params })).status).toBe(403);
  expect((await h.owner("POST", `/api/operations/${op.json.id}/approve`, {})).status).toBe(200);
  expect(h.deployed).toEqual(["app1"]);
});

test("one project cannot flood the owner with prompts", async () => {
  const h = await harness();
  const codes: number[] = [];
  for (let i = 0; i < 42; i++) codes.push((await h.alpha("POST", "/api/prod-db/requests", { wanted: "billing", why: "x" })).status);
  expect(codes.slice(0, 40).every((s) => s === 200)).toBe(true);
  expect(codes.slice(40)).toEqual([429, 429]);
  expect((await h.beta("POST", "/api/prod-db/requests", { wanted: "billing", why: "x" })).status).toBe(200);
});

test("sockets follow the projects file: removed or unreadable means closed, and the key goes too", async () => {
  const h = await harness();
  const sock = join(h.root, "alpha", "api.sock");
  expect(statSync(sock).mode & 0o777).toBe(0o600);
  h.save({ beta: { servers: [], apps: [] }, gamma: { servers: [], apps: [] } });
  expect((await h.alpha("GET", "/api/health")).status).toBe(403); // at once, before the next sync
  await h.gate.sync();
  expect(h.killed).toEqual(["orca-alpha:*"]);
  await expect(h.alpha("GET", "/api/health")).rejects.toThrow();
  expect((await h.beta("GET", "/api/health")).status).toBe(200);
  expect(existsSync(join(h.root, "gamma", "api.sock"))).toBe(true);
  writeFileSync(h.file, `{"beta":{"servers":"all"}}`);
  await h.gate.sync(); await h.gate.sync();
  await expect(h.beta("GET", "/api/health")).rejects.toThrow();
  expect(h.notes.filter((n) => n.startsWith("orca gate:"))).toHaveLength(1);
  h.save({ beta: { servers: [], apps: [] } });
  await h.gate.sync();
  expect((await h.beta("GET", "/api/health")).status).toBe(200);
});

test("the projects file: names cannot leave the socket directory", () => {
  const root = mkdtempSync("/tmp/orca-gate-"); cleanup.push(() => rmSync(root, { recursive: true, force: true }));
  const file = join(root, "p.json");
  expect(readOrcaProjects(file).size).toBe(0);
  for (const bad of ["[]", "nonsense", `{"../x":{"servers":[],"apps":[]}}`, `{"A":{"servers":[],"apps":[]}}`, `{"a":{}}`, `{"a":{"servers":[1],"apps":[]}}`]) {
    writeFileSync(file, bad);
    expect(() => readOrcaProjects(file)).toThrow();
  }
});

const devbox = (id: string, project: string, repo: string) => ({ id, folder: "apps", project, repo, container: id, port_base: 40100, status: "running", solo: 0, created_at: 1, last_active_at: 1, important: 0 } as const);

test("a devbox project named like an Orca one shares no database access with it", async () => {
  const h = await harness({ prodDbAccess: { "orca-alpha": { read: ["billing"] } } });
  insertSession(h.deps.db, devbox("dev-orca-alpha", "orca", "alpha"));
  expect((await h.container("GET", "/api/prod-db/billing/url", undefined, { "x-devbox-session": "dev-orca-alpha" })).status).toBe(200);
  expect((await h.alpha("GET", "/api/prod-db/billing/url")).status).toBe(403);
});

test("a request waiting for the owner does not hold the database against a devbox session, and is then planned anew", async () => {
  const h = await harness();
  const session = { "x-devbox-session": "dev-shop-web" };
  insertSession(h.deps.db, devbox("dev-shop-web", "shop", "web"));
  const mine = await wantBilling(h.alpha);
  await until(async () => (await h.alpha("GET", `/api/prod-db/requests/${mine}`)).json.state === "awaiting_approval");
  const theirs = (await h.container("POST", "/api/prod-db/requests", { wanted: "billing", why: "x", scope: "migration" }, session)).json.id;
  await until(async () => (await h.container("GET", `/api/prod-db/requests/${theirs}`, undefined, session)).json.state === "ready");
  // The catalog entry changed (a migration role was added), so the old plan is approved into a new one, not executed.
  const old = (await h.alpha("GET", `/api/prod-db/requests/${mine}`)).json.operationId;
  await h.owner("POST", `/api/operations/${old}/approve`, {});
  await until(async () => { const r = (await h.alpha("GET", `/api/prod-db/requests/${mine}`)).json; return r.state === "awaiting_approval" && r.operationId !== old; });
  expect(h.onboarded).toEqual(["billing"]);
  expect(h.access["orca:alpha"]).toBeUndefined();
  const fresh = (await h.alpha("GET", `/api/prod-db/requests/${mine}`)).json.operationId;
  await h.owner("POST", `/api/operations/${fresh}/approve`, {});
  await until(async () => (await h.alpha("GET", `/api/prod-db/requests/${mine}`)).json.state === "ready");
  expect(h.access["orca:alpha"]).toEqual({ read: ["billing"] });
});

test("taking a server away ends a standing approval and unloads the key", async () => {
  const h = await harness();
  const id = (await h.alpha("POST", "/api/ssh-approvals", ask)).json.id;
  await h.owner("POST", `/api/ssh-approvals/${id}/approve`, { grantPermanent: true });
  h.save({ alpha: { servers: [], apps: [] }, beta: { servers: [], apps: [] } });
  expect((await h.alpha("POST", `/api/ssh-approvals/${id}/activate`, {})).status).toBe(403);
  expect((await h.alpha("POST", "/api/ssh-approvals", ask)).status).toBe(403);
  await h.gate.sync();
  expect(h.killed).toEqual(["orca-alpha:*"]);
  // The same when a foreign server starts using the project's key.
  h.save({ alpha: { servers: ["alpha-web"], apps: [] }, beta: { servers: [], apps: [] } });
  await h.gate.sync();
  h.servers.push({ name: "new-foreign", key: "alpha-key", user: "root", host: "192.0.2.9", port: 22 });
  await h.gate.sync(); await h.gate.sync();
  expect(h.killed).toHaveLength(3);
  expect(h.activated).toEqual([]);
});

test("a project created again under the same name starts with nothing; an unreadable file takes nothing back", async () => {
  const h = await harness({ prodDbAccess: { "orca:alpha": { read: ["billing"] }, "shop-web": { read: ["billing"] } } });
  writeFileSync(h.accessPath, JSON.stringify(h.access));
  const id = (await h.alpha("POST", "/api/ssh-approvals", ask)).json.id;
  await h.owner("POST", `/api/ssh-approvals/${id}/approve`, { grantPermanent: true });
  const both = { alpha: { servers: ["alpha-web"], apps: [] }, beta: { servers: [], apps: [] } };
  writeFileSync(h.file, "broken"); await h.gate.sync(); h.save(both); await h.gate.sync();
  expect((await h.alpha("POST", "/api/ssh-approvals", ask)).status).toBe(200);
  expect((await h.alpha("GET", "/api/prod-db/billing/url")).status).toBe(200);
  h.save({ beta: both.beta }); await h.gate.sync(); h.save(both); await h.gate.sync();
  expect((await h.alpha("POST", "/api/ssh-approvals", ask)).status).toBe(202);
  expect((await h.alpha("GET", "/api/prod-db/billing/url")).status).toBe(403);
  expect(readAccessFile(h.accessPath)).toEqual({ "shop-web": { read: ["billing"] } });
});

test("database access taken back can be asked for again", async () => {
  const h = await harness();
  const first = await wantBilling(h.alpha);
  await until(async () => (await h.alpha("GET", `/api/prod-db/requests/${first}`)).json.state === "awaiting_approval");
  await h.owner("POST", `/api/operations/${(await h.alpha("GET", `/api/prod-db/requests/${first}`)).json.operationId}/approve`, {});
  await until(async () => (await h.alpha("GET", "/api/prod-db/billing/url")).status === 200);
  expect(await wantBilling(h.alpha)).toBe(first);
  delete h.access["orca:alpha"];
  expect(await wantBilling(h.alpha)).toBeGreaterThan(first);
});

test("a login issued to an Orca project does not work on the devbox proxy", async () => {
  const h = await harness({ prodDbAccess: { "orca:alpha": { read: ["billing"] } } });
  const user = new URL((await h.alpha("GET", "/api/prod-db/billing/url")).json).username;
  let connected = 0;
  const proxy = await startDbProxy({ port: 0, hostname: "127.0.0.1", targets: h.targets, vault: { isLocked: () => false } as never, readSecret: () => "REAL", connect: async () => { connected++; return { write() {}, end() {} }; } });
  cleanup.push(() => proxy.stop());
  await new Promise<void>((resolve) => { void Bun.connect({ hostname: "127.0.0.1", port: proxy.port, socket: { open(s) { s.write(startupPacket(user)); }, data() {}, close() { resolve(); } } }); });
  expect(connected).toBe(0);
});

test("the ssh-agent can reach its folder and the sockets' folder is not the container user's", async () => {
  const h = await harness();
  expect([h.root, join(h.root, "alpha"), join(h.root, "alpha", "agent")].map((p) => statSync(p).mode & 0o777)).toEqual([0o755, 0o750, 0o700]);
});

test("a slow answer is not cut off", async () => {
  const root = mkdtempSync("/tmp/orca-gate-"); cleanup.push(() => rmSync(root, { recursive: true, force: true }));
  const gate = createOrcaGate({ root, projects: () => new Map([["slow", { servers: [], apps: [] }]]), fetch: async () => { await Bun.sleep(13_000); return new Response("done"); },
    database: () => undefined, sshServers: () => [], killAgent: async () => {}, forgetOthers: () => {} });
  await gate.sync(); cleanup.push(() => gate.stop());
  expect(await (await fetch("http://localhost/x", { unix: join(root, "slow", "api.sock") })).text()).toBe("done");
}, 20_000);

test("SSH: sending a used one-time approval again does not keep the key loaded", async () => {
  const h = await harness({ orcaOneTimeKeyMs: 100 });
  const id = (await h.alpha("POST", "/api/ssh-approvals", ask)).json.id;
  await h.owner("POST", `/api/ssh-approvals/${id}/approve`, {});
  await h.alpha("POST", `/api/ssh-approvals/${id}/activate`, {});
  for (let i = 0; i < 6; i++) { await Bun.sleep(40); expect((await h.alpha("POST", `/api/ssh-approvals/${id}/activate`, {})).status).toBe(403); }
  expect(h.killed).toEqual(["orca-alpha:alpha-key"]);
});

test("a failed setup approved for a removed project cannot be resumed by its successor", async () => {
  let fail = true;
  const h = await harness({ dbOnboardingHost: { preflight: async () => [], execute: async () => { if (fail) throw new Error("down"); }, verify: async () => {} } });
  const id = await wantBilling(h.alpha), state = async () => (await h.alpha("GET", `/api/prod-db/requests/${id}`)).json;
  await until(async () => (await state()).state === "awaiting_approval");
  await h.owner("POST", `/api/operations/${(await state()).operationId}/approve`, {});
  await until(async () => (await state()).state === "failed");
  fail = false;
  h.save({ beta: { servers: [], apps: [] } }); await h.gate.sync();
  h.save({ alpha: { servers: [], apps: [] }, beta: { servers: [], apps: [] } }); await h.gate.sync();
  expect((await h.alpha("POST", `/api/prod-db/requests/${id}/resume`, {})).status).toBe(409);
  expect((await h.alpha("POST", `/api/prod-db/requests/${id}/prepare`, {})).json.state).toBe("rejected");
  expect(await wantBilling(h.alpha)).toBeGreaterThan(id);
  expect(h.access["orca:alpha"]).toBeUndefined();
});

test("application logs: only the applications on the project's own list, and without asking the owner", async () => {
  const read: string[] = [];
  let locked = false;
  const h = await harness({
    coolifyInstances: () => ({ acme: { name: "acme", url: "https://coolify.invalid", token: "NEVER_RETURN", headers: {} } }),
    vault: { isLocked: () => locked } as never,
    applicationLogs: async (inst, uuid, o) => { read.push(`${inst.name}/${uuid}:${o.lines}:${o.deployment}`); return { status: "running", logs: "hello" }; },
  });
  const url = "/api/coolify/acme/applications/app1/logs";
  // Allowed to deploy is not allowed to read, and a file from before `logs` existed allows no reading.
  expect((await h.alpha("GET", url)).status).toBe(403);
  h.save({ alpha: { servers: [], apps: [], logs: ["acme/app1"] }, beta: { servers: [], apps: ["acme/app1"], logs: [] } });
  expect(await h.alpha("GET", `${url}?lines=5&deployment=1`)).toEqual({ status: 200, json: { status: "running", logs: "hello" } });
  expect((await h.beta("GET", url)).status).toBe(403);
  for (const other of ["/api/coolify/acme/applications/app2/logs", "/api/coolify/other/applications/app1/logs", "/api/coolify/acme/applications/app1%2f..%2fapp2/logs", "/api/coolify/acme/databases"]) {
    expect([other, (await h.alpha("GET", other)).status]).toEqual([other, 403]);
  }
  for (const lines of ["0", "2001", "x", "1.5"]) expect((await h.alpha("GET", `${url}?lines=${lines}`)).status).toBe(400);
  locked = true;
  expect((await h.alpha("GET", url)).status).toBe(423);
  expect(read).toEqual(["acme/app1:5:true"]);
  expect(h.notes).toEqual([]);
});

const NEW = "a".repeat(40), OLD = "b".repeat(40);
async function proofHarness() {
  const root = mkdtempSync("/tmp/orca-proof-"); cleanup.push(() => rmSync(root, { recursive: true, force: true }));
  const s = { running: OLD, settled: true, up: true, answers: [] as boolean[], queue: null as null | (() => Promise<string>), asked: [] as { returns: boolean; claimed?: boolean; sql?: boolean }[], notes: [] as string[] };
  const { createPictureStore } = await import("../src/deployProof"), { createDeployWatch } = await import("../src/deployWatch");
  const db = fakeDeps({}).db;
  const watch = createDeployWatch({ db, instances: () => ({}), allowed: () => true, probe: async () => s.up, redeploy: async () => "x", notify: (t) => { s.notes.push(t); } });
  const h = await harness({
    pictures: createPictureStore(root), deployWatch: watch, probePauseMs: 1, probeAddress: async () => s.answers.shift() ?? s.up,
    prepareDeployment: async (p) => ({ project: p.application!, application: p.application!, instance: p.instance, app: "Shop", commit: p.commit, previousCommit: "HEAD", changes: ["Queue it."] }),
    inspectDeployment: async (_p, o) => { s.asked.push(o); return { settled: s.settled, newest: "dep0", checks: { running: s.running, relation: "ahead", branches: [], database: "none", address: "https://shop.example.com/", returns: o.returns ? { minutes: 15 } : { no: "not_enabled" } } }; },
    execOperation: async (_, p) => { if (s.queue) return s.queue(); h.deployed.push(p.commit!); return `deploy Shop queued; application=app1; deployment=dep1; commit=${p.commit}.`; },
  });
  h.save({ alpha: { servers: [], apps: ["acme/app1"], returns: ["acme/app1"] }, beta: { servers: [], apps: ["acme/app1"] } });
  const params = { instance: "acme", application: "app1", commit: NEW, why: "Bigger text" };
  const verdict = { commit: NEW, result: "ok", tried: "Phone", found: "Nothing" };
  return { ...h, s, watch, params, verdict };
}

test("proof: the verdict, the approval and the deployment are about one commit", async () => {
  const h = await proofHarness();
  const wrong = await h.alpha("POST", "/api/operations", { op: "deploy", params: h.params, proof: { verdict: { ...h.verdict, commit: OLD } } });
  expect([wrong.status, wrong.json.code]).toEqual([400, "proof_invalid"]);
  const op = (await h.alpha("POST", "/api/operations", { op: "deploy", params: h.params, proof: { change: "Text is bigger.", verdict: h.verdict } })).json;
  const p = JSON.parse(op.params);
  expect(JSON.parse(p.proof).missing).toContain("beforePhone");
  expect(JSON.parse(p.checks)).toMatchObject({ running: OLD, returns: { minutes: 15 } });
  expect(JSON.parse(p.changes).at(-1)).toContain("Approving includes an automatic return");
  expect((await h.owner("POST", `/api/operations/${op.id}/approve`)).json.status).toBe("executed");
  expect(h.deployed).toEqual([NEW]);
  expect(h.watch.get(op.id)?.state).toBe("building");
  expect((await h.alpha("GET", `/api/operations/${op.id}`)).json.watch.state).toBe("building");
});

test("proof: an approval is refused when something else runs or is being deployed by then", async () => {
  const h = await proofHarness();
  for (const change of [() => { h.s.running = "c".repeat(40); }, () => { h.s.settled = false; }]) {
    h.s.running = OLD; h.s.settled = true;
    const { id } = (await h.alpha("POST", "/api/operations", { op: "deploy", params: { ...h.params, idempotencyKey: crypto.randomUUID() } })).json;
    change();
    const r = await h.owner("POST", `/api/operations/${id}/approve`);
    expect([r.status, JSON.parse(r.json.error_details).code]).toEqual([502, "deployment_moved"]);
  }
  expect(h.deployed).toEqual([]);
});

test("proof: an agent cannot send devd's own findings or turn the automatic return on", async () => {
  const h = await proofHarness();
  const op = (await h.beta("POST", "/api/operations", { op: "deploy", params: { ...h.params, checks: '{"returns":{"minutes":15}}', proof: "{}" } })).json;
  const p = JSON.parse(op.params);
  expect(JSON.parse(p.checks).returns).toEqual({ no: "not_enabled" });
  expect(p.proof).toBeUndefined();
  await h.owner("POST", `/api/operations/${op.id}/approve`);
  expect(h.watch.get(op.id)).toBeUndefined();
});

test("proof: a deployment that waits for SQL counts as a change of the database", async () => {
  const h = await proofHarness();
  const write = createProposal(h.deps.db, { session: "orca-alpha", db: "billing", sql: "UPDATE a SET b = 1" });
  expect((await h.alpha("POST", "/api/operations", { op: "deploy", params: { ...h.params, afterWrite: String(write) } })).status).toBe(200);
  await h.alpha("POST", "/api/operations", { op: "deploy", params: h.params });
  expect(h.s.asked.map((o) => o.sql)).toEqual([true, false]);
});

test("proof: pictures come only through a project's socket and are read only by the owner", async () => {
  const h = await proofHarness();
  const b = Buffer.alloc(40); b.writeUInt32BE(0x89504e47, 0); b.writeUInt32BE(0x0d0a1a0a, 4); b.writeUInt32BE(390, 16); b.writeUInt32BE(844, 20);
  const r = await fetch("http://localhost/api/deploy-proofs/pictures", { unix: join(h.root, "alpha", "api.sock"), method: "POST", body: b });
  const { id } = await r.json() as { id: string };
  expect(id).toMatch(/^[a-f0-9]{64}$/);
  expect((await h.owner("GET", `/api/deploy-proofs/pictures/alpha/${id}`)).status).toBe(200);
  expect((await h.container("GET", `/api/deploy-proofs/pictures/alpha/${id}`)).status).toBe(403);
  expect((await h.alpha("GET", `/api/deploy-proofs/pictures/alpha/${id}`)).status).toBe(403);
  expect((await h.owner("POST", "/api/deploy-proofs/pictures", {})).status).toBe(403);
  // Another project cannot pass it off as its own.
  expect((await h.beta("POST", "/api/operations", { op: "deploy", params: h.params, proof: { pictures: { afterPhone: id } } })).status).toBe(400);
  expect((await h.alpha("POST", "/api/operations", { op: "deploy", params: h.params, proof: { pictures: { afterPhone: id } } })).status).toBe(200);
});

const withStage = (stage: string) => async () => { const { createOperationExec } = await import("../src/operationExec");
  return createOperationExec({ coolify: () => undefined, coolifyInstances: () => ({ acme: { name: "acme", url: "https://c.example", token: "T", headers: {} } }), fetch: async (r) => {
    if (stage === "commit" || stage === "unread") {
      if (r.method === "POST") return Response.json({ deployments: [{ resource_uuid: "app1", deployment_uuid: "dep9" }] });
      if (r.url.includes("/deployments/")) { if (stage === "unread") throw new Error("timeout"); return Response.json({ commit: OLD }); }
    } else if (r.method === "POST" || stage === "target") throw new Error("timeout");
    return Response.json({ uuid: "app1", git_commit_sha: NEW });
  } })("deploy", { instance: "acme", application: "app1", commit: NEW, previousCommit: "HEAD" }); };

test("proof: a lost answer of Coolify does not lose the promised return", async () => {
  const h = await proofHarness();
  const ask = async () => (await h.alpha("POST", "/api/operations", { op: "deploy", params: { ...h.params, idempotencyKey: crypto.randomUUID() } })).json.id as number;
  const lost = await ask(); h.s.queue = withStage("queue");
  expect((await h.owner("POST", `/api/operations/${lost}/approve`)).json.status).toBe("failed");
  expect(h.watch.get(lost)?.state).toBe("queueing"); // looked up in Coolify by the watch
  const never = await ask(); h.s.queue = withStage("target");
  await h.owner("POST", `/api/operations/${never}/approve`);
  expect(h.watch.get(never)).toBeUndefined(); // surely nothing was sent
  // Coolify started it with another commit, because the pin moved between the check and the queue.
  const other = await ask(); h.s.queue = withStage("commit");
  const shown = (await h.owner("POST", `/api/operations/${other}/approve`)).json;
  expect(JSON.parse(shown.error_details)).toMatchObject({ code: "deployment_commit_unverified", deploymentId: "dep9" });
  expect(h.watch.get(other)?.state).toBe("wrong_version");
  expect(h.s.notes).toEqual(["Another version was deployed"]);
  // The id is known but its commit could not be read: followed, and the watch itself checks the commit.
  const unread = await ask(); h.s.queue = withStage("unread");
  await h.owner("POST", `/api/operations/${unread}/approve`);
  expect(h.watch.get(unread)?.state).toBe("building");
  // The row exists while Coolify is being asked, so a crash there leaves a trace.
  const crash = await ask(); let during: string | undefined;
  h.s.queue = async () => { during = h.watch.get(crash)?.state; return "deploy Shop queued; application=app1; deployment=dep1; commit=x."; };
  await h.owner("POST", `/api/operations/${crash}/approve`);
  expect([during, h.watch.get(crash)?.state]).toEqual(["queueing", "building"]);
});

test("proof: one unanswered check before the deployment is tried again; a silent page is said aloud", async () => {
  const h = await proofHarness();
  const run = async () => { const { id } = (await h.alpha("POST", "/api/operations", { op: "deploy", params: { ...h.params, idempotencyKey: crypto.randomUUID() } })).json; await h.owner("POST", `/api/operations/${id}/approve`); return h.watch.get(id); };
  h.s.answers = [false, true];
  expect((await run())?.reason).toBeNull();
  expect(h.s.notes).toEqual([]);
  h.s.up = false;
  expect(await run()).toMatchObject({ state: "building", reason: "silent_before" });
  expect(h.s.notes).toEqual(["Deploying without an automatic return"]);
});

test("proof: rights taken away while the request waited hold for its approval", async () => {
  const h = await proofHarness();
  for (const left of [{ servers: [], apps: ["acme/app1"], returns: [] }, { servers: [], apps: [], returns: ["acme/app1"] }]) {
    h.save({ alpha: { servers: [], apps: ["acme/app1"], returns: ["acme/app1"] } });
    const { id } = (await h.alpha("POST", "/api/operations", { op: "deploy", params: { ...h.params, idempotencyKey: crypto.randomUUID() } })).json;
    h.save({ alpha: left });
    expect(JSON.parse((await h.owner("POST", `/api/operations/${id}/approve`)).json.error_details).code).toBe("deployment_moved");
  }
  expect(h.deployed).toEqual([]);
});

const PHONE = "100.100.1.1", MAC = "100.100.1.2";
/** devd as seen from the owner's phone, which signs with keys of its own, and Coolify with two applications. */
async function phoneHarness() {
  const s = { quiet: [] as string[], loud: [] as string[], phoneOnly: [] as string[], last: () => {}, sent: [] as string[], running: {} as Record<string, string>, merge: undefined as Checks["merge"], fails: "" };
  const root = mkdtempSync("/tmp/orca-phone-"); cleanup.push(() => rmSync(root, { recursive: true, force: true }));
  const { createPictureStore } = await import("../src/deployProof"), { createDeployWatch } = await import("../src/deployWatch"), { createDeployMerge } = await import("../src/deployMerge");
  const db = fakeDeps({}).db, deployed: string[] = [];
  const vault = { locked: false, isLocked: () => vault.locked, unlock() {}, lock() {}, secrets: () => ({}) as never, update() {}, verify: (p: string) => p === "right phrase" };
  const deployWatch = createDeployWatch({ db, instances: () => ({}), allowed: () => true, probe: async () => true, redeploy: async () => "x", notify: () => {} });
  const deployMerge = createDeployMerge({ db, watch: (id) => deployWatch.get(id), github: async () => { throw new Error("GitHub is not asked here"); }, move: async () => {}, allowed: () => true, notify: () => {} });
  const h: Awaited<ReturnType<typeof harness>> = await harness({
    db, vault, pictures: createPictureStore(root), macAddresses: { ok: true, addrs: [MAC] }, ruleDelay: () => 0, ruleHour: () => 12, probePauseMs: 1, probeAddress: async () => true, deployWatch, deployMerge,
    notify: (title, _m, x) => { (x?.quiet ? s.quiet : x?.phoneOnly ? s.phoneOnly : s.loud).push(title); },
    coolifyInstances: () => ({ acme: { name: "acme", url: "https://c.example", token: "T", headers: {} } }), sameCode: async () => { s.last(); return true; }, buildOf: async () => "finished",
    coolifyFetch: async (r) => { if (r.method !== "GET") { s.sent.push(new URL(r.url).pathname); return Response.json({ message: "ok", deployment_uuid: "dep1" }); } return Response.json({ uuid: new URL(r.url).pathname.split("/").at(-1), name: "Shop", git_repository: "acme/shop", git_branch: "main", git_commit_sha: OLD, build_pack: "static", status: "running:healthy" }); },
    prepareDeployment: async (p) => ({ project: p.application!, application: p.application!, instance: p.instance, app: `Shop ${p.application}`, commit: p.commit, previousCommit: "HEAD", changes: ["Queue it."] }),
    inspectDeployment: async (p, o) => ({ settled: true, newest: "dep0", checks: { running: s.running[p.application] ?? OLD, relation: "ahead", branches: [], database: "none", address: "https://shop.example.com/", returns: o.returns ? { minutes: 15 } : { no: "not_enabled" }, ...(o.merge && s.merge ? { merge: s.merge } : {}) } }),
    execOperation: async (_, p) => { if (s.fails === p.application) throw new Error("Coolify said no"); deployed.push(p.application!); return `deploy Shop queued; application=${p.application}; deployment=dep-${p.application}; commit=${p.commit}.`; },
  });
  h.save({ alpha: { servers: [], apps: ["acme/app1", "acme/app2", "acme/app3"], coolify: ["acme"] }, beta: { servers: [], apps: ["acme/app1"] } });
  const call = (addr: string) => async (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) => {
    const r = await h.app.request(path, { method, headers: { "content-type": "application/json", ...headers }, body: body === undefined ? undefined : JSON.stringify(body) }, { from: addr }), t = await r.text();
    let json: any = t; try { json = JSON.parse(t); } catch {}
    return { status: r.status, json };
  };
  const phone = call(PHONE), mac = call(MAC);
  // A key pair as the phone makes it; the vault's passphrase connects it, without any assistant configured.
  const pair = () => { const k = generateKeyPairSync("ec", { namedCurve: "P-256" }), j = k.publicKey.export({ format: "jwk" }); return { k: k.privateKey, raw: Buffer.concat([Buffer.from(j.x!, "base64url"), Buffer.from(j.y!, "base64url")]).toString("base64") }; };
  const chat = pair(), face = pair();
  let device = "nobody", t = Date.now();
  const connect = async () => { device = (await phone("POST", "/api/assistant/devices", { name: "iPhone", chatKey: chat.raw, confirmKey: face.raw, passphrase: "right phrase" })).json.id; };
  const signed = (path: string, body: object, o: { by?: "chat" | "confirm"; over?: object; from?: typeof phone } = {}) => {
    const by = o.by ?? "confirm", at = String(++t), m = ["hub1", by, "POST", path, at, createHash("sha256").update(JSON.stringify(o.over ?? body)).digest("hex")].join("\n");
    return (o.from ?? phone)("POST", path, body, { "x-hub-device": device, "x-hub-time": at, "x-hub-signature": sign("sha256", Buffer.from(m), { key: (by === "chat" ? chat : face).k, dsaEncoding: "ieee-p1363" }).toString("base64") });
  };
  const status = (id: number) => (db.query("SELECT status FROM operations WHERE id=?").get(id) as { status: string }).status;
  const deploy = async (application = "app1", more: object = {}) => (await h.alpha("POST", "/api/operations", { op: "deploy", params: { instance: "acme", application, commit: NEW, idempotencyKey: crypto.randomUUID(), ...more } })).json;
  const restart = async (uuid = "app1") => (await h.alpha("POST", "/api/coolify/acme/requests", { action: "restart", kind: "application", uuid, why: `It hangs ${crypto.randomUUID()}` })).json;
  return { ...h, s, db, vault, deployed, deployMerge, phone, mac, connect, signed, status, deploy, restart };
}

test("rules: only the owner's phone sees and makes them, for restarts only, and an agent cannot tell that one decided", async () => {
  const h = await phoneHarness(), { s, db, phone, mac, vault } = h;
  const approve = async (id: number) => expect((await phone("POST", `/api/operations/${id}/approve`)).json.status).toBe("executed");
  const built = () => db.run("INSERT OR IGNORE INTO rule_facts (operation_id, build) SELECT id, 'finished' FROM operations WHERE op='coolify-restart' AND status='executed'");
  // Any number of approved deployments offers nothing.
  for (let i = 0; i < 6; i++) { await approve((await h.deploy()).id); db.run("UPDATE deploy_watches SET state='healthy'"); }
  expect((await phone("GET", "/api/rules")).json.suggestions).toEqual([]);
  for (let i = 0; i < 5; i++) { await approve((await h.restart()).id); built(); }
  const { suggestions } = (await phone("GET", "/api/rules")).json;
  expect(suggestions.map((x: { op: string }) => x.op)).toEqual(["coolify-restart"]);
  const key = suggestions[0].key, { count: _, first: __, ...about } = suggestions[0], want = { ...about, days: 30 };
  const make = (body: object, o?: object) => h.signed("/api/rules", body, o);
  expect((await make(want)).status).toBe(401); // no phone is connected
  await h.connect();
  // Orca projects, containers, the host itself and agents of Mac sessions, for every route of rules.
  for (const who of [h.alpha, h.container, h.owner, mac]) for (const [m, p, b] of [["GET", "/api/rules"], ["POST", "/api/rules", { key, days: 30 }], ["POST", `/api/rules/suggestions/${key}/dismiss`, {}], ["POST", "/api/rules/1/revoke", {}]] as const) expect((await who(m, p, b)).status).toBe(403);
  // An address is not enough, nor the key without Face ID, nor a signature over something else.
  expect((await phone("POST", "/api/rules", want)).status).toBe(401);
  expect((await make(want, { by: "chat" })).status).toBe(401);
  expect((await make(want, { over: { ...want, days: 7 } })).status).toBe(401);
  for (const x of [{ key: "x" }, { days: 31 }, { resource: "app2" }, { op: "deploy" }]) expect((await make({ ...want, ...x })).status).toBe(409);
  expect((await phone("GET", "/api/rules")).json.rules).toEqual([]);
  await Bun.sleep(2);
  expect((await make(want)).json).toEqual({ id: 1 });
  expect(s.phoneOnly).toEqual(["A rule was made"]);
  expect((await phone("GET", "/api/rules")).json.rules[0]).toMatchObject({ phone: "iPhone", state: "active" });
  s.loud = [];
  const op = await h.restart();
  expect(op.status).toBe("pending");
  await until(() => h.status(op.id) === "executed");
  expect([s.loud, s.quiet]).toEqual([[], ["Approved by your rule"]]);
  // By hand and by a rule the agent sees the same.
  const byRule = (await h.alpha("GET", `/api/operations/${op.id}`)).json, byHand = (await h.alpha("GET", `/api/operations/${op.id - 1}`)).json;
  expect(Object.keys(byRule).sort()).toEqual(Object.keys(byHand).sort());
  expect(JSON.stringify(byRule)).not.toMatch(/rule/i);
  const events = (await h.container("GET", "/api/events?limit=50")).json as { type: string; data: string }[];
  expect(JSON.stringify(events)).not.toMatch(/rule/i);
  expect(new Set(events.filter((e) => e.type === "operation_approved").map((e) => Object.keys(typeof e.data === "string" ? JSON.parse(e.data) : e.data).join())).size).toBe(1);
  expect((await mac("GET", "/api/operations")).json.some((r: object) => "rule" in r)).toBe(false);
  expect((await phone("GET", `/api/operations/${op.id}`)).json.rule).toMatchObject({ id: 1, state: "used" });
  // A deployment of the same application always rings, even when somebody writes a rule for it into the database.
  built(); db.run("INSERT INTO rules (session, op, instance, resource, app, created_at, expires_at, phone) SELECT session, 'deploy', instance, resource, app, created_at, expires_at, phone FROM rules WHERE id=1");
  s.loud = []; const d = await h.deploy(); await Bun.sleep(80);
  expect([s.loud, h.status(d.id)]).toEqual([["Deployment awaiting approval (orca-alpha)"], "pending"]);
  await phone("POST", `/api/operations/${d.id}/reject`);
  // A vault locked or a rule gone while it is decided leaves it to the owner, and the agent sees that it was pending all the time.
  const pending = async (last: () => void) => {
    s.loud = []; s.last = last; built();
    const { id } = await h.restart();
    await until(() => s.loud.length > 0);
    s.last = () => {}; vault.locked = false; await Bun.sleep(50);
    expect((await h.alpha("GET", `/api/operations/${id}`)).json).toMatchObject({ status: "pending", error: null, error_details: null, decided_at: null });
    expect(s.loud).toEqual(["Coolify change awaiting approval (orca-alpha)"]);
  };
  await pending(() => { vault.locked = true; });
  await pending(() => { db.run("UPDATE rules SET expires_at=1"); });
  db.run(`UPDATE rules SET expires_at=${Date.now() + 86_400_000}`);
  // One tap, and the next one rings again.
  s.loud = [];
  expect((await phone("POST", "/api/rules/1/revoke")).status).toBe(204);
  await h.restart();
  expect(s.loud).toEqual(["Coolify change awaiting approval (orca-alpha)"]);
});

const TOGETHER = "/api/operations/approve-together";
const shown = (row: { id: number; op: string; session_id: string; params: string }) => ({ id: row.id, op: row.op, session: row.session_id, digest: createHash("sha256").update(row.params).digest("hex") });

test("together: approves exactly what the phone signed, and nothing that came or changed later", async () => {
  const h = await phoneHarness(); await h.connect();
  const a = await h.deploy("app1"), b = await h.restart("app2"), items = [a, b].map(shown), later = await h.deploy("app3");
  // Not from an address alone, not without Face ID, not over another list, not from a project, a container or the Mac without the key.
  expect((await h.phone("POST", TOGETHER, { items })).status).toBe(401);
  expect((await h.signed(TOGETHER, { items }, { by: "chat" })).status).toBe(401);
  expect((await h.signed(TOGETHER, { items: [...items, shown(later)] }, { over: { items } })).status).toBe(401);
  for (const who of [h.alpha, h.container]) expect((await who("POST", TOGETHER, { items })).status).toBe(403);
  expect((await h.mac("POST", TOGETHER, { items })).status).toBe(401);
  for (const bad of [{}, { items: [] }, { items: [items[0], items[0]] }, { items, all: true }, { items: [{ ...items[0], force: 1 }] }, { items: [{ ...items[0], digest: "x" }] }, { items: Array(21).fill(items[0]) }]) expect((await h.signed(TOGETHER, bad)).status).toBe(400);
  h.vault.locked = true; expect((await h.signed(TOGETHER, { items })).status).toBe(423); h.vault.locked = false;
  expect([h.status(a.id), h.status(b.id), h.deployed, h.s.sent]).toEqual(["pending", "pending", [], []]);

  const r = await h.signed(TOGETHER, { items });
  expect(r.json.items).toEqual([{ id: a.id, name: "Shop app1", status: "executed" }, { id: b.id, name: 'Restart application "Shop"', status: "executed" }]);
  expect([h.deployed, h.s.sent, h.status(later.id)]).toEqual([["app1"], ["/api/v1/applications/app2/restart"], "pending"]);
});

test("together: one that failed, changed, was decided or needs its own approval is named and stops nobody else", async () => {
  const h = await phoneHarness(); await h.connect();
  const [fails, moved, changed, decided, good] = [await h.deploy("app1"), await h.deploy("app2"), await h.deploy("app3"), await h.restart("app4"), await h.restart("app5")];
  const twice = await h.deploy("app1"), remove = (await h.alpha("POST", "/api/coolify/acme/requests", { action: "delete", kind: "application", uuid: "app6", why: "Not used" })).json;
  h.s.fails = "app1"; h.s.running.app2 = "c".repeat(40);
  await h.phone("POST", `/api/operations/${decided.id}/reject`);
  const list = [fails, moved, changed, decided, twice, remove, good].map(shown);
  // What the phone showed is no longer what devd has.
  h.db.query("UPDATE operations SET params=? WHERE id=?").run(changed.params.replace("Queue it.", "Queue something else."), changed.id);
  const { items } = (await h.signed(TOGETHER, { items: [...list, { ...list[0], id: 999 }] })).json;
  expect(items.map((x: any) => [x.id, x.no ?? x.status])).toEqual([[fails.id, "failed"], [moved.id, "failed"], [changed.id, "changed"], [decided.id, "decided"], [twice.id, "same_application"], [remove.id, "alone"], [good.id, "executed"], [999, "unknown"]]);
  expect([items[1].name, items[1].error]).toEqual(["Shop app2", expect.stringContaining("Another version runs now")]);
  expect([changed, twice, remove].map((x) => h.status(x.id))).toEqual(["pending", "pending", "pending"]);
  expect([h.deployed, h.s.sent]).toEqual([[], ["/api/v1/applications/app5/restart"]]);
});

test("merge: one approval covers both halves of one commit, and holds only while the main branch is where the owner saw it", async () => {
  const h = await phoneHarness(); await h.connect(); const plan = { repo: "acme/shop", branch: "main", base: OLD, commits: 4 };
  h.s.merge = plan;
  const ok = await h.deploy("app1", { merge: "1" }), p = JSON.parse(ok.params);
  expect(JSON.parse(p.checks).merge).toEqual(plan);
  expect(JSON.parse(p.changes).at(-1)).toContain(`moves the branch main of acme/shop from ${OLD} to ${NEW} (4 commits)`);
  // An address is not enough for a merge, not even the phone's own.
  for (const who of [h.phone, h.mac]) { const r = await who("POST", `/api/operations/${ok.id}/approve`); expect([r.status, r.json.code, h.status(ok.id)]).toEqual([403, "signature_required", "pending"]); }
  expect(h.deployed).toEqual([]);
  expect((await h.signed(TOGETHER, { items: [shown(ok)] })).json.items[0].status).toBe("executed");
  expect((await h.alpha("GET", `/api/operations/${ok.id}`)).json).toMatchObject({ watch: { state: "building" }, merge: { state: "waiting", branch: "main" } });
  // Moved, or no answer from GitHub, before the approval: neither half starts.
  for (const now of [{ ...plan, base: "c".repeat(40) }, { ...plan, commits: 5 }, { no: "other_app" as const }, { no: "unknown" as const }]) {
    h.s.merge = plan; const row = await h.deploy("app2", { merge: "1" }), { id } = row; h.s.merge = now;
    expect((await h.signed(TOGETHER, { items: [shown(row)] })).json.items[0].status).toBe("failed");
    expect([JSON.parse((await h.phone("GET", `/api/operations/${id}`)).json.error_details).code, h.deployMerge.get(id)]).toEqual(["deployment_moved", undefined]);
  }
  expect(h.deployed).toEqual(["app1"]);
  // Not possible from the start: said in the plan, the deployment itself can go on.
  h.s.merge = { no: "auto_deploy" }; const only = await h.deploy("app2", { merge: "1" });
  expect(JSON.parse(JSON.parse(only.params).changes).at(-1)).toContain("does not include a merge");
  expect((await h.phone("POST", `/api/operations/${only.id}/approve`)).json.status).toBe("executed");
  expect(h.deployMerge.get(only.id)).toBeUndefined();
  // Nobody else can ask for one: sessions of the devbox deploy without an approval.
  expect((await h.owner("POST", "/api/operations", { op: "deploy", params: { instance: "acme", application: "app1", commit: NEW, merge: "1" } })).status).toBe(400);
  expect((await h.alpha("POST", "/api/operations", { op: "deploy", params: { instance: "acme", application: "app1", merge: "1" } })).status).toBe(400);
});

test("night shift: an area only reads until the time in root's file, and a file that makes no sense counts as night", async () => {
  const { orcaNight } = await import("../src/orcaGate"), root = mkdtempSync("/tmp/orca-night-"); cleanup.push(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, "alpha")); const kept = join(root, "kept"); mkdirSync(kept);
  const mark = (text: string) => writeFileSync(join(root, "alpha", "night"), text);
  expect(orcaNight(root, kept, "alpha")).toBe(false);
  for (const [text, is] of [[String(Date.now() + 60_000), true], [String(Date.now() - 1), false], [String(Date.now() + 13 * 3_600_000), false], ["", true], ["soon", true]] as const) { mark(text); expect([text, orcaNight(root, kept, "alpha")]).toEqual([text, is]); }
  const h = await harness({ orcaNight: (name) => orcaNight(root, kept, name) });
  const ask = (by = h.alpha) => by("POST", "/api/operations", { op: "deploy", params: { instance: "acme", application: "app1", commit: NEW } });
  mark(String(Date.now() + 60_000));
  const no = await ask();
  expect([no.status, no.json.code]).toEqual([403, "night_shift"]);
  for (const path of ["/api/ssh-approvals", "/api/prod-db/requests", "/api/coolify/acme/requests"]) expect((await h.alpha("POST", path, {})).json.code).toBe("night_shift");
  expect((await h.alpha("GET", "/api/health")).status).toBe(200);
  expect((await ask(h.beta)).json.code).not.toBe("night_shift"); // the other areas work as always
  expect(h.deps.db.query("SELECT COUNT(*) n FROM operations").get()).toEqual({ n: 0 });
  // After a restart of the server /run is empty, the other file is not.
  rmSync(join(root, "alpha", "night")); writeFileSync(join(kept, "alpha.until"), String(Date.now() + 60_000));
  expect((await ask()).json.code).toBe("night_shift");
  writeFileSync(join(kept, "alpha.until"), String(Date.now() - 1)); mark(String(Date.now() - 1));
  expect((await ask()).json.code).not.toBe("night_shift");
});

test("night shift: the host learns what an area could do past the gate; the area itself cannot ask", async () => {
  let apps: object[] = [], locked = false;
  const h = await harness({
    coolifyInstances: () => ({ acme: { name: "acme", url: "https://coolify.invalid", token: "NEVER_RETURN", headers: {} } }), vault: { isLocked: () => locked } as never,
    coolifyFetch: async (r) => { const u = new URL(r.url).pathname; if (u.endsWith("/down")) return new Response("", { status: 500 }); return Response.json(u.endsWith("/applications") ? apps : { uuid: "x", settings: { is_auto_deploy_enabled: !u.endsWith("/off"), is_preview_deployments_enabled: u.endsWith("/previews") } }); },
  });
  const app = (uuid: string, on?: boolean) => ({ uuid, git_repository: `o/${uuid}`, git_branch: "main", ...(on === undefined ? {} : { settings: { is_auto_deploy_enabled: on, is_preview_deployments_enabled: false } }) });
  apps = [{ ...app("on", true), repository_project_id: 77 }, app("quiet", false), app("unsaid"), app("off"), app("previews"), { ...app("half"), settings: { is_auto_deploy_enabled: false } }, { uuid: "image" }];
  const ask = () => h.owner("GET", "/api/orca-night/alpha");
  expect(await ask()).toEqual({ status: 200, json: { ssh: false, autoDeploys: [{ repository: "o/on", branch: "main", push: true, previews: false, id: 77 }, { repository: "o/unsaid", branch: "main", push: true, previews: false }, { repository: "o/previews", branch: "main", push: true, previews: true }, { repository: "o/half", branch: "main", push: true, previews: false }] } });
  h.deps.db.query("INSERT INTO ssh_approvals (id, session_id, title, why, status, created_at, expires_at, grant_permanent) VALUES ('g','orca-alpha','k','w','approved',1,1,1)").run();
  expect((await ask()).json.ssh).toBe(true); expect((await h.owner("GET", "/api/orca-night/beta")).json.ssh).toBe(false);
  expect((await h.alpha("GET", "/api/orca-night/alpha")).status).toBe(403);
  apps = [app("down")]; expect((await ask()).status).toBe(502);
  locked = true; expect((await ask()).status).toBeGreaterThanOrEqual(400);
});
