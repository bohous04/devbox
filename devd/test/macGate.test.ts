import { afterEach, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_CONFIG } from "../src/config";
import { getSession, insertSession, openDb, type SessionRow } from "../src/db";
import { MacSessionError, macRefusal, vpsOnly } from "../src/macGate";
import { SessionManager } from "../src/sessions";

const VPS_ROW: SessionRow = {
  id: "dev-acme-web", folder: "acme", project: "portal", repo: "web", container: "devd-test-gate-no-such-container", port_base: 40100,
  status: "running", solo: 0, created_at: 0, last_active_at: 0, important: 0, agent: "claude",
};
const MAC_ROW: SessionRow = {
  id: "dev-mac-notes", folder: "mac", project: "mac", repo: "notes", container: "", port_base: -1, status: "running", solo: 0,
  created_at: 0, last_active_at: 0, important: 0, agent: "claude", host: "mac", local_path: "/Users/o/My-Repositories/notes", branch: "session/notes-1",
};

function managerWith(rows: SessionRow[]) {
  const root = mkdtempSync(join(tmpdir(), "devd-mac-gate-"));
  const db = openDb(":memory:");
  for (const r of rows) insertSession(db, r);
  const mgr = new SessionManager({ db, cfg: structuredClone(DEFAULT_CONFIG), root, image: "alpine:3", extraMounts: [], cmd: ["sleep", "infinity"], controlRoot: join(root, "ctl") });
  return { mgr, db };
}

test("macRefusal names the action for a Mac row and is null for VPS or an unknown host", () => {
  expect(macRefusal({ host: "mac" }, "Stop")).toBe("Stop is not available for Mac sessions");
  expect(macRefusal({ host: "vps" }, "Stop")).toBeNull();
  expect(macRefusal({}, "Stop")).toBeNull();
  expect(vpsOnly([{ host: "mac" }, { host: "vps" }, {}])).toEqual([{ host: "vps" }, {}]);
});

// Fake `docker` in PATH that logs its argv, so the tests never touch the host's real docker.
const savedPath = process.env.PATH;
const savedRoutes = process.env.DEVD_CODEX_ROUTES_FILE;
const tmpDirs: string[] = [];
afterEach(() => {
  process.env.PATH = savedPath;
  if (savedRoutes === undefined) delete process.env.DEVD_CODEX_ROUTES_FILE; else process.env.DEVD_CODEX_ROUTES_FILE = savedRoutes;
  while (tmpDirs.length) rmSync(tmpDirs.pop()!, { recursive: true, force: true });
});
function fakeDocker(): () => string[] {
  const dir = mkdtempSync(join(tmpdir(), "fake-docker-"));
  tmpDirs.push(dir);
  const log = join(dir, "log");
  writeFileSync(log, "");
  writeFileSync(join(dir, "docker"), `#!/bin/sh\necho "$*" >> "${log}"\nexit 1\n`);
  chmodSync(join(dir, "docker"), 0o755);
  process.env.PATH = `${dir}:${savedPath}`;
  return () => readFileSync(log, "utf8").trim().split("\n").filter(Boolean);
}

type Outcome = { value: unknown; error: unknown; docker: string[] };
// `passed` = the observable effect showing a VPS row got past the gate.
for (const [name, call, passed] of [
  ["stop", (m: SessionManager, id: string) => m.stop(id), (o: Outcome) => o.docker.some((l) => l.includes(VPS_ROW.id))],
  ["recreate", (m: SessionManager, id: string) => m.recreate(id), (o: Outcome) => o.docker.some((l) => l.includes(VPS_ROW.id))],
  ["restartSolo", (m: SessionManager, id: string) => m.restartSolo(id), (o: Outcome) => (o.error as Error).message.includes("is not a claudeSolo session")],
  ["repairAccountMounts", (m: SessionManager, id: string) => m.repairAccountMounts(id), (o: Outcome) => o.error === null && o.value === false],
  ["resumeRemote", (m: SessionManager, id: string) => m.resumeRemote(id), (o: Outcome) => (o.error as Error).message === "Cannot read the trusted Remote registry"],
  ["markExternallyStarted", (m: SessionManager, id: string) => m.markExternallyStarted(id), (o: Outcome) => o.docker.some((l) => l.includes(VPS_ROW.container))],
] as const) {
  test(`${name} refuses a Mac row with MacSessionError and leaves it as it was; a VPS row passes the gate`, async () => {
    const docker = fakeDocker();
    // A test-owned, missing registry: the host's /etc/codex-devbox/routes.json is never read.
    process.env.DEVD_CODEX_ROUTES_FILE = join(tmpdir(), "devd-mac-gate-no-such-routes.json");
    const { mgr, db } = managerWith([MAC_ROW, VPS_ROW]);
    const e = await call(mgr, MAC_ROW.id).then(() => null, (x) => x);
    expect(e).toBeInstanceOf(MacSessionError);
    expect(getSession(db, MAC_ROW.id)!.status).toBe("running");
    expect(docker()).toEqual([]);
    const o: Outcome = { value: undefined, error: null, docker: [] };
    try { o.value = await call(mgr, VPS_ROW.id); } catch (x) { o.error = x; }
    o.docker = docker();
    expect(o.error instanceof MacSessionError).toBe(false);
    expect(passed(o)).toBe(true);
  });
}

test("recoverAfterRestart is a no-op for a Mac row", async () => {
  const docker = fakeDocker();
  const { mgr, db } = managerWith([MAC_ROW]);
  const before = getSession(db, MAC_ROW.id);
  await mgr.recoverAfterRestart(MAC_ROW.id);
  expect(getSession(db, MAC_ROW.id)).toEqual(before);
  expect(docker()).toEqual([]);
});

test("open with the sessionId of a Mac row is refused", async () => {
  const docker = fakeDocker();
  const { mgr } = managerWith([MAC_ROW]);
  await expect(mgr.open({ folder: "mac", project: "mac", repo: "notes", sessionId: "dev-mac-notes" })).rejects.toThrow("Reopening is not available for Mac sessions");
  expect(docker()).toEqual([]);
});
