import { afterEach, expect, spyOn, test } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createApp } from "../src/api";
import { MacSwitchUnknownError, type SwitchAccountResult } from "../src/accountSwitch";
import { insertSession, type SessionRow } from "../src/db";
import { recordEnded } from "../src/endedSessions";
import { ListenerError } from "../src/listener";
import { MacOfflineError } from "../src/macHost";
import { fakeDeps } from "./helpers/apiHarness";

const VPS_ROW: SessionRow = {
  id: "dev-acme-web", folder: "acme", project: "portal", repo: "web", container: "devd-test-routes-no-such-container", port_base: 40100,
  status: "running", solo: 0, created_at: 0, last_active_at: 0, important: 0, agent: "claude",
};
const MAC_ROW: SessionRow = {
  id: "dev-mac-notes", folder: "mac", project: "mac", repo: "notes", container: "", port_base: -1, status: "running", solo: 0,
  created_at: 0, last_active_at: 0, important: 0, agent: "claude", host: "mac", local_path: "/Users/o/My-Repositories/notes", branch: "session/notes-1",
};

// A fake `docker` first on PATH, so a VPS row that passes the gate never reaches the host's real docker.
const savedPath = process.env.PATH;
const savedRoutes = process.env.DEVD_CODEX_ROUTES_FILE;
const tmpDirs: string[] = [];
afterEach(() => {
  process.env.PATH = savedPath;
  if (savedRoutes === undefined) delete process.env.DEVD_CODEX_ROUTES_FILE; else process.env.DEVD_CODEX_ROUTES_FILE = savedRoutes;
  while (tmpDirs.length) rmSync(tmpDirs.pop()!, { recursive: true, force: true });
});
function fakeDocker() {
  const dir = mkdtempSync(join(tmpdir(), "fake-docker-"));
  tmpDirs.push(dir);
  writeFileSync(join(dir, "docker"), "#!/bin/sh\nexit 1\n");
  chmodSync(join(dir, "docker"), 0o755);
  process.env.PATH = `${dir}:${savedPath}`;
  process.env.DEVD_CODEX_ROUTES_FILE = join(dir, "no-such-routes.json");
}

function setup() {
  fakeDocker();
  const deps = fakeDeps();
  tmpDirs.push(deps.root, deps.dashboardDir!);
  insertSession(deps.db, MAC_ROW);
  insertSession(deps.db, VPS_ROW);
  // The background rebuild would run the whole recreate against the fake docker; only the id it was asked for matters here.
  const rebuilds: string[] = [];
  (deps.mgr as unknown as { startRebuild: (id: string) => boolean }).startRebuild = (id) => { rebuilds.push(id); return true; };
  const app = createApp(deps);
  const call = (method: string, path: string, body?: unknown) =>
    app.request(path, { method, ...(body === undefined ? {} : { body: JSON.stringify(body), headers: { "content-type": "application/json" } }) });
  return { deps, call, rebuilds };
}

// The body of a response that is not JSON (an unhandled throw on a VPS row that got past the gate) has no code.
const codeOf = async (r: Response): Promise<unknown> => { try { return ((await r.json()) as { code?: unknown }).code; } catch { return undefined; } };

const cases: [string, string, unknown?][] = [
  ["POST", "/api/sessions/:id/stop"], ["POST", "/api/sessions/:id/recreate", { background: true }],
  ["POST", "/api/sessions/:id/restart"], ["POST", "/api/sessions/:id/agent", { agent: "codex" }],
  ["POST", "/api/sessions/:id/shares", { minutes: 30 }],
  ["GET", "/api/sessions/:id/codex-account"], ["POST", "/api/sessions/:id/codex-account", { accountId: "cx2" }],
  ["POST", "/api/sessions/:id/critic", { critic: true }], ["GET", "/api/sessions/:id/changes"],
  ["GET", "/api/sessions/:id/changes/diff?path=a.ts"],
  ["GET", "/api/sessions/:id/files?q=a"], ["POST", "/api/sessions/:id/tmux/main-2/label", { name: "x" }],
  ["POST", "/api/sessions/:id/tmux/main-2/kill"], ["POST", "/api/sessions/:id/resume-remote"],
  ["POST", "/api/sessions/:id/externally-started"],
];
for (const [method, path, body] of cases) {
  test(`${method} ${path} refuses a Mac session with 409 mac-session and does not refuse a VPS session`, async () => {
    const { call, rebuilds } = setup();
    const mac = await call(method, path.replace(":id", MAC_ROW.id), body);
    expect(mac.status).toBe(409);
    expect(await mac.json()).toMatchObject({ code: "mac-session", error: expect.stringMatching(/ is not available for Mac sessions$/) });
    expect(rebuilds).toEqual([]);
    const vps = await call(method, path.replace(":id", VPS_ROW.id), body);
    expect(await codeOf(vps)).not.toBe("mac-session");
  });
}

test("the refusal names the action", async () => {
  const { call } = setup();
  const labels: [string, string, string, unknown?][] = [
    ["POST", "/stop", "Stop"], ["POST", "/recreate", "Recreate"], ["POST", "/restart", "Restart"],
    ["POST", "/agent", "Changing the agent", { agent: "codex" }],
    ["GET", "/codex-account", "Codex account switching"], ["POST", "/codex-account", "Codex account switching", { accountId: "cx2" }],
    ["POST", "/shares", "Sharing", { minutes: 30 }], ["POST", "/critic", "Critic", { critic: true }],
    ["GET", "/changes", "Changed files"], ["GET", "/files?q=a", "File search"],
    ["POST", "/tmux/main-2/label", "Extra tmux windows"], ["POST", "/resume-remote", "Remote resume"],
    ["POST", "/externally-started", "External start"],
  ];
  for (const [method, suffix, what, body] of labels) {
    const r = await call(method, `/api/sessions/${MAC_ROW.id}${suffix}`, body);
    expect(((await r.json()) as { error: string }).error).toBe(`${what} is not available for Mac sessions`);
  }
});

test("a VPS recreate in the background still starts the rebuild", async () => {
  const { call, rebuilds } = setup();
  const r = await call("POST", `/api/sessions/${VPS_ROW.id}/recreate`, { background: true });
  expect(r.status).toBe(202);
  expect(rebuilds).toEqual([VPS_ROW.id]);
});

test("turning the critic off on a Mac session stays allowed; turning it on is refused", async () => {
  const { call, deps } = setup();
  expect((await call("POST", `/api/sessions/${MAC_ROW.id}/critic`, { critic: false })).status).toBe(204);
  expect((await call("POST", `/api/sessions/${MAC_ROW.id}/critic`, { critic: true })).status).toBe(409);
  expect((deps.db.query("SELECT critic FROM sessions WHERE id=?").get(MAC_ROW.id) as { critic: number }).critic).toBe(0);
  expect((await call("POST", `/api/sessions/${VPS_ROW.id}/critic`, { critic: true })).status).toBe(204);
});

test("POST /api/sessions/:id/inbox refuses a Mac session; a VPS session gets past the gate", async () => {
  const { call } = setup();
  const mac = await call("POST", `/api/sessions/${MAC_ROW.id}/inbox?name=a.txt`);
  expect([mac.status, ((await mac.json()) as { error: string }).error]).toEqual([409, "File inbox is not available for Mac sessions"]);
  // Past the gate the missing octet-stream content type is the next refusal.
  expect((await call("POST", `/api/sessions/${VPS_ROW.id}/inbox?name=a.txt`)).status).toBe(415);
});

test("POST /api/open and /api/preview refuse a Mac session; a VPS session gets past the gate", async () => {
  const { call, deps } = setup();
  let opened = 0;
  deps.listener.open = async () => { opened++; };
  const open = await call("POST", "/api/open", { sessionId: MAC_ROW.id, path: "/workspace/x" });
  expect([open.status, await open.json()]).toEqual([409, { error: "Open in Finder is not available for Mac sessions", code: "mac-session" }]);
  expect((await call("POST", "/api/open", { sessionId: VPS_ROW.id, path: "/workspace/x" })).status).toBe(204);
  expect(opened).toBe(1);
  const preview = await call("POST", "/api/preview", { sessionId: MAC_ROW.id, containerPort: 3000 });
  expect([preview.status, await preview.json()]).toEqual([409, { error: "Preview is not available for Mac sessions", code: "mac-session" }]);
  expect(await codeOf(await call("POST", "/api/preview", { sessionId: VPS_ROW.id, containerPort: 3000 }))).not.toBe("mac-session");
});

test("the clipboard file and shared-inbox targets refuse a Mac session before asking the listener", async () => {
  const { call, deps } = setup();
  let asked = 0;
  deps.listener.clipboard = async () => { asked++; return { status: 204, contentType: null, body: new Uint8Array() }; };
  for (const q of [`kind=file&session=${MAC_ROW.id}`, `kind=image&target=shared&session=${MAC_ROW.id}`]) {
    const [kind, ...rest] = q.split("&");
    const r = await call("GET", `/api/clipboard/${kind!.slice(5)}?${rest.join("&")}`);
    expect([r.status, await codeOf(r)]).toEqual([409, "mac-session"]);
  }
  expect(asked).toBe(0);
  expect((await call("GET", `/api/clipboard/file?session=${VPS_ROW.id}`)).status).toBe(204);
  expect(asked).toBe(1);
});

test("continuing an ended Mac session is refused, never redirected to the VPS", async () => {
  const { call, deps } = setup();
  recordEnded(deps.db, { ...MAC_ROW }, null, 1, { id: "dev-mac-notes-e1" });
  const r = await call("POST", "/api/ended/dev-mac-notes-e1/continue");
  expect(r.status).toBe(409);
  expect(await r.json()).toEqual({ error: "Continuing is not available for Mac sessions", code: "mac-session" });
});

test("GET /api/sessions gives a Mac row no ports, skips it in the tmux probe and keeps VPS ports", async () => {
  const { call, deps } = setup();
  const probed: string[][] = [];
  deps.tmuxProbe = async (containers) => { probed.push(containers); return {}; };
  const rows = (await (await call("GET", "/api/sessions?tmux=1")).json()) as { id: string; ports: unknown[] }[];
  expect(rows.find((r) => r.id === MAC_ROW.id)!.ports).toEqual([]);
  expect(rows.find((r) => r.id === VPS_ROW.id)!.ports[0]).toEqual({ host: 40100, container: 3000 });
  expect(probed).toEqual([[VPS_ROW.container]]);
});

test("the Chat view of a Mac session opens only for a trusted device; a VPS session's opens from any address", async () => {
  const rows: Record<string, SessionRow> = { [MAC_ROW.id]: MAC_ROW, [VPS_ROW.id]: VPS_ROW };
  const mirror = {
    session: (id: string) => (rows[id] ? { s: rows[id] } : { error: "unknown-session" }),
    refresh: async () => {}, hasRead: () => true, info: () => ({}),
    store: () => ({ snapshotWithTopic: () => ({}) }),
  };
  let addr = "172.18.0.5";
  const app = createApp(fakeDeps({ mirror: mirror as never, remoteAddr: () => addr }));
  for (const suffix of ["/mirror", "/mirror/stream", "/mirror/messages"]) {
    const init = suffix === "/mirror/messages" ? { method: "POST", body: JSON.stringify({ text: "hi" }), headers: { "content-type": "application/json" } } : {};
    const r = await app.request(`/api/sessions/${MAC_ROW.id}${suffix}`, init);
    expect([r.status, await r.json()]).toEqual([403, { error: "a Mac session's chat opens only from the dashboard or a trusted device" }]);
  }
  expect((await app.request(`/api/sessions/${VPS_ROW.id}/mirror`)).status).toBe(200);
  addr = "127.0.0.1";
  expect((await app.request(`/api/sessions/${MAC_ROW.id}/mirror`)).status).toBe(200);
});

/** A switch-account route over a stub pool whose switch records the ids it was asked for and answers `answer`. */
function switchSetup(answer: (id: string) => Promise<SwitchAccountResult>) {
  fakeDocker();
  let addr = "127.0.0.1";
  const asked: [string, string | undefined][] = [];
  const accounts = { switchAccount: (id: string, accountId?: string) => { asked.push([id, accountId]); return answer(id); } };
  const deps = fakeDeps({ accounts: accounts as never, remoteAddr: () => addr });
  tmpDirs.push(deps.root, deps.dashboardDir!);
  insertSession(deps.db, MAC_ROW);
  insertSession(deps.db, VPS_ROW);
  const app = createApp(deps);
  const post = (id: string, body?: unknown) => app.request(`/api/sessions/${id}/switch-account`,
    { method: "POST", ...(body === undefined ? {} : { body: JSON.stringify(body), headers: { "content-type": "application/json" } }) });
  return { asked, post, from: (a: string) => { addr = a; } };
}
const SWITCHED: SwitchAccountResult = { status: "switched", accountId: "acc2", label: "Second", exhausted: false, panes: [{ target: MAC_ROW.id, outcome: "restarted" }] };

test("a Mac switch from a container address is refused 403 and the listener is never asked", async () => {
  const t = switchSetup(async () => SWITCHED);
  t.from("172.18.0.5");
  const r = await t.post(MAC_ROW.id, { accountId: "acc2" });
  expect([r.status, await r.json()]).toEqual([403, { error: "a Mac session's account can only be switched from the dashboard or a trusted device" }]);
  expect(t.asked).toEqual([]);
  t.from("127.0.0.1");
  const ok = await t.post(MAC_ROW.id, { accountId: "acc2" });
  expect([ok.status, await ok.json()]).toEqual([200, { ok: true, accountId: "acc2", label: "Second", unchanged: false, exhausted: false, panes: [{ target: MAC_ROW.id, outcome: "restarted" }] }]);
  expect(t.asked).toEqual([[MAC_ROW.id, "acc2"]]);
});

test("a Mac switch answers the listener's refusal with its status and code, a switch with no answer 504, and a Mac known offline 503", async () => {
  let error: Error = new ListenerError(409, "Claude in dev-mac-notes is busy; switch once it is idle", "agent-busy");
  const t = switchSetup(async () => { throw error; });
  const busy = await t.post(MAC_ROW.id, { accountId: "acc2" });
  expect([busy.status, await busy.json()]).toEqual([409, { error: "Claude in dev-mac-notes is busy; switch once it is idle", code: "agent-busy" }]);
  error = new ListenerError(500, "Claude was relaunched on account acc2, but it did not come back idle", "did-not-return");
  const lost = await t.post(MAC_ROW.id, { accountId: "acc2" });
  expect([lost.status, await lost.json()]).toEqual([500, { error: "Claude was relaunched on account acc2, but it did not come back idle", code: "did-not-return" }]);
  error = new MacSwitchUnknownError("Second");
  const unknown = await t.post(MAC_ROW.id, { accountId: "acc2" });
  expect([unknown.status, await unknown.json()]).toEqual([504, { code: "switch-outcome-unknown",
    error: "the Mac did not answer the switch; whether Claude was relaunched on Second is unknown; look at the Terminal tab; switching to Second again records the account it runs on" }]);
  error = new MacOfflineError("The operation timed out.");
  const offline = await t.post(MAC_ROW.id, { accountId: "acc2" });
  expect([offline.status, await offline.json()]).toEqual([503, { error: "the Mac is offline: The operation timed out.", code: "mac-offline" }]);
});

test("the VPS switch-account route is unchanged and never asks the Mac", async () => {
  const t = switchSetup(async () => ({ status: "unchanged", accountId: "acc1", label: "First" }));
  // The trusted-device rule is the Mac's: a container address still switches a VPS row.
  t.from("172.18.0.5");
  const r = await t.post(VPS_ROW.id);
  expect([r.status, await r.json()]).toEqual([200, { ok: true, accountId: "acc1", label: "First", unchanged: true, exhausted: false, panes: [] }]);
  expect(t.asked).toEqual([[VPS_ROW.id, undefined]]);
  // A VPS failure is not answered as a Mac one: it stays the unhandled error Hono logs and answers 500.
  const failing = switchSetup(async () => { throw new ListenerError(409, "not a Mac answer", "agent-busy"); });
  failing.from("172.18.0.5");
  const logged = spyOn(console, "error").mockImplementation(() => {});
  try {
    const res = await failing.post(VPS_ROW.id);
    expect(res.status).toBe(500);
    expect(await codeOf(res)).toBeUndefined();
  } finally { logged.mockRestore(); }
});

test("Codex account switching is refused for a Mac session and still reaches the service for a VPS one", async () => {
  fakeDocker();
  const asked: string[][] = [];
  const service = {
    view: async (id: string) => { asked.push(["view", id]); return { accountId: "cx1" }; },
    switch: async (id: string, accountId: unknown) => { asked.push(["switch", id, String(accountId)]); return { ok: true }; },
  };
  const deps = fakeDeps({ codexSessionAccounts: service as never });
  tmpDirs.push(deps.root, deps.dashboardDir!);
  insertSession(deps.db, MAC_ROW);
  insertSession(deps.db, VPS_ROW);
  const app = createApp(deps);
  const refusal = { error: "Codex account switching is not available for Mac sessions", code: "mac-session" };
  const get = await app.request(`/api/sessions/${MAC_ROW.id}/codex-account`);
  expect([get.status, await get.json()]).toEqual([409, refusal]);
  const post = await app.request(`/api/sessions/${MAC_ROW.id}/codex-account`, { method: "POST", body: JSON.stringify({ accountId: "cx2" }), headers: { "content-type": "application/json" } });
  expect([post.status, await post.json()]).toEqual([409, refusal]);
  expect(asked).toEqual([]);
  const vps = await app.request(`/api/sessions/${VPS_ROW.id}/codex-account`);
  expect([vps.status, await vps.json()]).toEqual([200, { accountId: "cx1" }]);
  expect(asked).toEqual([["view", VPS_ROW.id]]);
});
