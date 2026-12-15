import { afterEach, expect, spyOn, test } from "bun:test";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { createApp, type ApiDeps } from "../src/api";
import { deleteSession, getMacSessionSecret, getSession, insertSession, setMacSessionSecret, type SessionRow } from "../src/db";
import type { SshApprovalAnswer } from "../src/listener";
import { SESSION_SECRET_HEADER } from "../src/macSecret";
import type { MacAddresses } from "../src/network";
import { getOperation, proposeOperation } from "../src/operationStore";
import { createProposal, getProposal } from "../src/prodWrites";
import { createApproval, decideApproval, getApproval, listApprovals } from "../src/sshApprovals";
import { createScopeGrant } from "../src/sshScopeGrants";
import { fakeDeps } from "./helpers/apiHarness";

const MAC_ADDR = "100.64.0.10", PHONE = "100.64.0.20", CONTAINER = "172.18.0.5";
const SECRET = "mac-notes-secret";
const SELF = { error: "a Mac session's request cannot be approved from the Mac itself: answer the Mac dialog, or approve on the iPhone or in the dashboard", code: "mac-self-approval" };
const PROD_DB_REFUSED = { error: "Production database access is not available for Mac sessions", code: "mac-session" };

const tmpDirs: string[] = [];
let warn: ReturnType<typeof spyOn<Console, "warn">> | undefined;
afterEach(() => {
  while (tmpDirs.length) rmSync(tmpDirs.pop()!, { recursive: true, force: true });
  warn?.mockRestore(); warn = undefined;
});
const warnings = () => warn!.mock.calls.map((args) => String(args[0]));

type Row = Pick<SessionRow, "id">;

function setup(o: { macAddresses?: MacAddresses | null } = {}) {
  warn = spyOn(console, "warn").mockImplementation(() => {});
  let addr = PHONE;
  let listed = 0;
  const dialogs: Array<{ id: string; decide: (a: SshApprovalAnswer) => void }> = [];
  const killed: string[] = [];
  const base = fakeDeps();
  const deps: ApiDeps = {
    ...base,
    listener: { ...base.listener, sshApproval: async (row, decide) => { dialogs.push({ id: row.id, decide }); } },
    remoteAddr: () => addr,
    opToken: "tok",
    sshApprovalEnabled: true,
    sshAgents: {
      activate: async () => ({ agentSock: "/run/devd/ssh-agent.sock" }),
      kill: async (session: string, title?: string) => { killed.push(`${session}|${title}`); },
      sockPathFor: () => "/ctl/x",
    },
    sshKeyLister: async () => { listed++; return [{ title: "shop", vault: "Private" }]; },
    ...(o.macAddresses === null ? {} : { macAddresses: o.macAddresses ?? { ok: true, addrs: [MAC_ADDR] } }),
  };
  tmpDirs.push(base.root, base.dashboardDir!);
  const now = Date.now();
  const MAC: SessionRow = { id: "dev-mac-notes", folder: "mac", project: "mac", repo: "notes", container: "", port_base: 41000,
    status: "running", solo: 0, created_at: now, last_active_at: now, important: 0, host: "mac", local_path: join(base.root, "notes") };
  const VPS: SessionRow = { id: "dev-acme-web", folder: "acme", project: "acme", repo: "web", container: "dev-acme-web", port_base: 41010,
    status: "running", solo: 0, created_at: now, last_active_at: now, important: 0 };
  insertSession(base.db, MAC);
  setMacSessionSecret(base.db, MAC.id, SECRET);
  insertSession(base.db, VPS);
  const app = createApp(deps);
  const call = (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) =>
    app.request(path, { method, headers: { "content-type": "application/json", ...headers }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const post = (path: string, body: unknown = {}) => call("POST", path, body);
  // What srv sends: a Mac session's srv runs on the Mac with its session secret, a VPS session's in its container.
  const srv = async (s: Row, path: string, body: unknown) => {
    const mac = getSession(base.db, s.id)?.host === "mac";
    const before = addr;
    addr = mac ? MAC_ADDR : CONTAINER;
    try {
      return await call("POST", path, body, { "x-devbox-session": s.id, ...(mac ? { [SESSION_SECRET_HEADER]: getMacSessionSecret(base.db, s.id)! } : {}) });
    } finally { addr = before; }
  };
  const requestRaw = (s: Row) => srv(s, "/api/ssh-approvals", { title: "shop", why: "deploy" });
  const request = async (s: Row): Promise<string> => {
    const r = await requestRaw(s);
    expect(r.status).toBe(202);
    return ((await r.json()) as { id: string }).id;
  };
  const activate = (s: Row, id: string) => srv(s, `/api/ssh-approvals/${id}/activate`, {});
  // A bare srv call: the caller chooses the address and the headers.
  const raw = (path: string, body: unknown, headers: Record<string, string>) => call("POST", path, body, headers);
  return {
    raw, db: base.db, MAC, VPS, dialogs, listed: () => listed, killed, call, post, request, requestRaw, activate,
    at: (a: string) => { addr = a; },
    approve: (id: string, body: unknown = { by: "ios" }) => post(`/api/ssh-approvals/${id}/approve`, body),
  };
}

test("an agent on the Mac cannot approve its own srv request; the request stays pending", async () => {
  const { db, MAC, at, request, approve } = setup();
  const id = await request(MAC);
  for (const addr of [MAC_ADDR, `::ffff:${MAC_ADDR}`]) {
    at(addr);
    const r = await approve(id, { by: "mac", grantPermanent: true });
    expect([r.status, await r.json()]).toEqual([403, SELF]);
  }
  expect(getApproval(db, id)!.status).toBe("pending");
  expect(warnings()).toEqual([
    `Mac session approval: denied (POST /api/ssh-approvals/${id}/approve) — address ${MAC_ADDR} is the Mac's own`,
    `Mac session approval: denied (POST /api/ssh-approvals/${id}/approve) — address ::ffff:${MAC_ADDR} is the Mac's own`,
  ]);
});

test("the iPhone, the dashboard and the Mac dialog still approve a Mac session's request", async () => {
  const { db, MAC, at, request, approve, dialogs } = setup();
  at(PHONE);
  const fromPhone = await request(MAC);
  expect((await approve(fromPhone)).status).toBe(200);
  expect(getApproval(db, fromPhone)).toMatchObject({ status: "approved", decided_by: "ios" });

  at("127.0.0.1");
  const fromDashboard = await request(MAC);
  expect((await approve(fromDashboard, { by: "dashboard" })).status).toBe(200);
  expect(getApproval(db, fromDashboard)).toMatchObject({ status: "approved", decided_by: "dashboard" });

  // The Mac dialog answers through the listener's callback, not through the approve route.
  const fromDialog = await request(MAC);
  const dialog = dialogs.find((x) => x.id === fromDialog)!;
  dialog.decide({ decision: "approve", grantMinutes: 0 });
  expect(getApproval(db, fromDialog)).toMatchObject({ status: "approved", decided_by: "mac" });
});

test("a VPS session's request is still approved from the Mac's address", async () => {
  const { db, VPS, at, request, approve } = setup();
  const id = await request(VPS);
  at(MAC_ADDR);
  const r = await approve(id, { by: "mac" });
  expect([r.status, await r.json()]).toEqual([200, { ok: true }]);
  expect(getApproval(db, id)).toMatchObject({ status: "approved", decided_by: "mac" });
});

test("deny and revoke from the Mac stay allowed for a Mac session's request", async () => {
  const { db, MAC, at, request, approve, activate, call, post, killed } = setup();
  const denied = await request(MAC);
  at(MAC_ADDR);
  const d = await post(`/api/ssh-approvals/${denied}/deny`, { by: "mac" });
  expect([d.status, await d.json()]).toEqual([200, { ok: true }]);
  expect(getApproval(db, denied)!.status).toBe("denied");

  const granted = await request(MAC);
  at(PHONE);
  expect((await approve(granted, { by: "ios", grantMinutes: 60 })).status).toBe(200);
  expect((await activate(MAC, granted)).status).toBe(200);
  at(MAC_ADDR);
  const r = await call("DELETE", `/api/ssh-grants/${granted}`);
  expect([r.status, await r.json()]).toEqual([200, { ok: true }]);
  expect(getApproval(db, granted)!.status).toBe("revoked");
  expect(killed).toEqual([`${MAC.id}|shop`]);
});

test("with the Mac's address unknown, a Mac session's request is refused from every address with the reason; a VPS request is not affected", async () => {
  const R = "the Mac's own address is unknown: DEVD_LISTENER_URL names a host, not an IP; list the Mac's tailnet addresses in DEVD_MAC_ADDRS";
  const { db, MAC, VPS, at, request, approve } = setup({ macAddresses: { ok: false, reason: R } });
  const mac = await request(MAC);
  for (const addr of [PHONE, "127.0.0.1", MAC_ADDR]) {
    at(addr);
    const r = await approve(mac);
    expect([r.status, await r.json()]).toEqual([403, { error: R, code: "mac-address-unknown" }]);
  }
  expect(getApproval(db, mac)!.status).toBe("pending");
  const vps = await request(VPS);
  at(PHONE);
  expect((await approve(vps)).status).toBe(200);
});

test("without macAddresses wired, a Mac session's request is refused as not configured", async () => {
  const { db, MAC, VPS, at, request, approve } = setup({ macAddresses: null });
  const mac = await request(MAC);
  at(PHONE);
  const r = await approve(mac);
  expect([r.status, await r.json()]).toEqual([403, { error: "Mac sessions are not configured: DEVD_LISTENER_URL is not set", code: "mac-address-unknown" }]);
  expect(getApproval(db, mac)!.status).toBe("pending");
  expect((await approve(await request(VPS))).status).toBe(200);
});

test("operations and production SQL of a Mac session cannot be approved from the Mac", async () => {
  const { db, MAC, at, post } = setup();
  const op = proposeOperation(db, { session: MAC.id, op: "restart-app", params: { project: "x" } });
  const w = createProposal(db, { session: MAC.id, db: "shop", sql: "update t set a=1" });
  at(MAC_ADDR);
  const r = await post(`/api/operations/${op}/approve`);
  expect([r.status, await r.json()]).toEqual([403, SELF]);
  expect(getOperation(db, op)!.status).toBe("pending");
  const wr = await post(`/api/prod-db/writes/${w}/approve`);
  expect([wr.status, await wr.json()]).toEqual([403, SELF]);
  // The refused call did not go through writeView, which would have marked the write blocked.
  expect(getProposal(db, w)!.status).toBe("pending");

  // From the phone neither is refused by the guard: they continue to their own checks.
  at(PHONE);
  const r2 = await post(`/api/operations/${op}/approve`);
  expect([r2.status, await r2.json()]).toEqual([503, { error: "broker is not configured" }]);
  const wr2 = await post(`/api/prod-db/writes/${w}/approve`);
  expect(wr2.status).toBe(409);
  expect(await wr2.json()).toMatchObject({ error: "write is not ready for approval" });
});

test("a db-onboard operation of a Mac session is refused from the Mac before its own branch runs", async () => {
  const { db, MAC, at, post } = setup();
  const op = proposeOperation(db, { session: MAC.id, op: "db-onboard", params: { requestId: "1" } });
  at(MAC_ADDR);
  const r = await post(`/api/operations/${op}/approve`);
  expect([r.status, await r.json()]).toEqual([403, SELF]);
  expect(getOperation(db, op)!.status).toBe("pending");
});

test("a VPS session's operation is still approved from the Mac's address", async () => {
  const { db, VPS, at, post } = setup();
  const op = proposeOperation(db, { session: VPS.id, op: "restart-app", params: { project: "x" } });
  at(MAC_ADDR);
  const r = await post(`/api/operations/${op}/approve`);
  expect([r.status, await r.json()]).toEqual([503, { error: "broker is not configured" }]);
});

test("a scope grant never covers a Mac session: its srv asks, a VPS session in the same scope does not", async () => {
  const { db, MAC, VPS, requestRaw } = setup();
  createScopeGrant(db, { title: "shop", by: "dashboard", grantPermanent: true });
  expect((await requestRaw(MAC)).status).toBe(202);
  const vps = await requestRaw(VPS);
  expect([vps.status, await vps.json()]).toEqual([200, { agentSock: "/run/devd/ssh-agent.sock", expiresAt: null }]);
});

test("a Mac session does not inherit the grants of an earlier session with the same id", async () => {
  const { db, at, approve, requestRaw, activate } = setup();
  const long = Date.now() - 60_000;
  const VPS2: SessionRow = { id: "dev-acme-web-2", folder: "acme", project: "acme", repo: "web", container: "dev-acme-web-2", port_base: 41020,
    status: "running", solo: 0, created_at: long, last_active_at: long, important: 0 };
  insertSession(db, VPS2);
  // Approved for the VPS session: a permanent grant, and a timed one never activated.
  const permanent = createApproval(db, { session: VPS2.id, title: "shop", why: "x" }, long);
  decideApproval(db, permanent, { status: "approved", by: "mac", grantPermanent: true }, long + 1);
  const unused = createApproval(db, { session: VPS2.id, title: "shop", why: "y", target: "deploy@203.0.113.5:22" }, long);
  decideApproval(db, unused, { status: "approved", by: "mac", grantUntil: Date.now() + 3_600_000 }, long + 1);
  expect((await requestRaw(VPS2)).status).toBe(200);

  // The VPS session ends; the next Mac session of acme/web gets its id.
  deleteSession(db, VPS2.id);
  insertSession(db, { ...VPS2, container: "", port_base: 41030, created_at: Date.now(), host: "mac", local_path: "/x" });
  setMacSessionSecret(db, VPS2.id, "mac-web-secret");
  const asked = await requestRaw(VPS2);
  expect(asked.status).toBe(202);
  const act = await activate(VPS2, unused);
  expect([act.status, await act.json()]).toEqual([403, { error: "cannot activate" }]);
  expect(getApproval(db, unused)!.status).toBe("approved");

  // Its own request, approved on the phone, is a grant it does use.
  const { id } = (await asked.json()) as { id: string };
  at(PHONE);
  expect((await approve(id, { by: "ios", grantMinutes: 60 })).status).toBe(200);
  expect((await activate(VPS2, id)).status).toBe(200);
  expect((await requestRaw(VPS2)).status).toBe(200);
});

test("a VPS session still gets a grant given to an earlier VPS session with the same id", async () => {
  const { db, requestRaw, activate } = setup();
  const long = Date.now() - 60_000;
  const VPS2: SessionRow = { id: "dev-acme-web-2", folder: "acme", project: "acme", repo: "web", container: "dev-acme-web-2", port_base: 41020,
    status: "running", solo: 0, created_at: long, last_active_at: long, important: 0 };
  insertSession(db, VPS2);
  const permanent = createApproval(db, { session: VPS2.id, title: "shop", why: "x" }, long);
  decideApproval(db, permanent, { status: "approved", by: "mac", grantPermanent: true }, long + 1);
  const unused = createApproval(db, { session: VPS2.id, title: "shop", why: "y", target: "deploy@203.0.113.5:22" }, long);
  decideApproval(db, unused, { status: "approved", by: "mac", grantUntil: Date.now() + 3_600_000 }, long + 1);
  deleteSession(db, VPS2.id);
  insertSession(db, { ...VPS2, created_at: Date.now() });
  expect((await requestRaw(VPS2)).status).toBe(200);
  expect((await activate(VPS2, unused)).status).toBe(200);
});

test("production database access is refused for a Mac session and still served to a VPS session", async () => {
  const { db, MAC, VPS, at, call } = setup();
  // What a VPS session gets here without a catalog: its request, "catalog not configured", and its proposal kept.
  const routes = [["POST", "/api/prod-db/requests", { wanted: "shop", why: "x" }, 200], ["GET", "/api/prod-db/shop/url", undefined, 503],
    ["POST", "/api/prod-db/shop/write", { sql: "select 1" }, 202]] as const;
  for (const [method, path, body, vpsStatus] of routes) {
    at(MAC_ADDR);
    const r = await call(method, path, body, { "x-devbox-session": MAC.id, [SESSION_SECRET_HEADER]: SECRET });
    expect([r.status, await r.json()]).toEqual([409, PROD_DB_REFUSED]);
    at(CONTAINER);
    const v = await call(method, path, body, { "x-devbox-session": VPS.id });
    expect(v.status).toBe(vpsStatus);
  }
  // Nothing was recorded for the Mac session.
  expect(db.query("SELECT COUNT(*) c FROM db_requests WHERE session_id=?").get(MAC.id)).toEqual({ c: 0 });
  expect(db.query("SELECT COUNT(*) c FROM prod_writes WHERE session_id=?").get(MAC.id)).toEqual({ c: 0 });
});

const NOT_FROM_MAC = { error: "a Mac session's srv requests come only from the Mac" };

test("a Mac session's srv request needs its secret; nothing is created and 1Password is not asked", async () => {
  const { db, MAC, at, raw, listed } = setup();
  at(MAC_ADDR);
  const wrong = [[undefined, "missing session secret"], ["0".repeat(64), "invalid session secret"]] as const;
  for (const [hdr, error] of wrong) {
    const headers = { "x-devbox-session": MAC.id, ...(hdr ? { [SESSION_SECRET_HEADER]: hdr } : {}) };
    const r = await raw("/api/ssh-approvals", { title: "shop", why: "deploy" }, headers);
    expect([r.status, await r.json()]).toEqual([403, { error }]);
    // The session named in the body instead of the header is bound the same way.
    const b = await raw("/api/ssh-approvals", { title: "shop", why: "deploy", session: MAC.id }, hdr ? { [SESSION_SECRET_HEADER]: hdr } : {});
    expect([b.status, await b.json()]).toEqual([403, { error }]);
  }
  expect(listApprovals(db, {})).toEqual([]);
  expect(listed()).toBe(0);
});

test("a container naming a Mac session is refused even with the right secret, and nothing is created", async () => {
  const { db, MAC, at, raw, listed } = setup();
  at(CONTAINER);
  const r = await raw("/api/ssh-approvals", { title: "shop", why: "deploy" }, { "x-devbox-session": MAC.id, [SESSION_SECRET_HEADER]: SECRET });
  expect([r.status, await r.json()]).toEqual([403, NOT_FROM_MAC]);
  expect(listApprovals(db, {})).toEqual([]);
  expect(listed()).toBe(0);
});

test("activation of a Mac session's approval needs its secret and the Mac's side of the network", async () => {
  const { MAC, at, request, approve, raw, activate } = setup();
  const id = await request(MAC);
  at(PHONE);
  expect((await approve(id, { by: "ios", grantMinutes: 60 })).status).toBe(200);
  const path = `/api/ssh-approvals/${id}/activate`;
  at(MAC_ADDR);
  const none = await raw(path, {}, { "x-devbox-session": MAC.id });
  expect([none.status, await none.json()]).toEqual([403, { error: "missing session secret" }]);
  const wrong = await raw(path, {}, { "x-devbox-session": MAC.id, [SESSION_SECRET_HEADER]: "0".repeat(64) });
  expect([wrong.status, await wrong.json()]).toEqual([403, { error: "invalid session secret" }]);
  at(CONTAINER);
  const box = await raw(path, {}, { "x-devbox-session": MAC.id, [SESSION_SECRET_HEADER]: SECRET });
  expect([box.status, await box.json()]).toEqual([403, NOT_FROM_MAC]);
  // Nothing above spent the approval.
  const ok = await activate(MAC, id);
  expect([ok.status, ((await ok.json()) as { agentSock: string }).agentSock]).toEqual([200, "/run/devd/ssh-agent.sock"]);
});

test("a VPS session's srv request and activation need no secret", async () => {
  const { VPS, at, raw, approve } = setup();
  at(CONTAINER);
  const r = await raw("/api/ssh-approvals", { title: "shop", why: "deploy" }, { "x-devbox-session": VPS.id });
  expect(r.status).toBe(202);
  const { id } = (await r.json()) as { id: string };
  at(PHONE);
  expect((await approve(id, { by: "ios", grantMinutes: 60 })).status).toBe(200);
  at(CONTAINER);
  const act = await raw(`/api/ssh-approvals/${id}/activate`, {}, { "x-devbox-session": VPS.id });
  expect([act.status, ((await act.json()) as { agentSock: string }).agentSock]).toEqual([200, "/run/devd/ssh-agent.sock"]);
});

test("a pending request of a Mac session that has ended is not approvable from the Mac; a VPS one still is", async () => {
  const { db, MAC, VPS, at, request, approve } = setup();
  const macReq = await request(MAC);
  const vpsReq = await request(VPS);
  for (const [r, host] of [[MAC, "mac"], [VPS, "vps"]] as const) {
    deleteSession(db, r.id);
    db.query(`INSERT INTO ended_sessions (id,session_id,folder,project,repo,agent,runtime,title,ended_at,archive_dir,store_file,transcript,host)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(`${r.id}-e`, r.id, "f", "p", "r", "claude", "tmux", "t", Date.now(), "", "", "missing", host);
  }
  at(MAC_ADDR);
  const refused = await approve(macReq);
  expect([refused.status, await refused.json()]).toEqual([403, SELF]);
  expect(getApproval(db, macReq)!.status).toBe("pending");
  at("127.0.0.1");
  expect((await approve(vpsReq)).status).toBe(200);
});
