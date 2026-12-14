import { expect, test } from "bun:test";
import { retryContainers } from "../src/apiErrorRetry";
import { ccStatus, type ExecResult, type UpkeepDeps } from "../src/ccUpkeep";
import { launchAgentStatus } from "../src/agentUpkeep";
import { dockerContainerSnapshot } from "../src/containerIdentity";
import { insertSession, openDb, type SessionRow } from "../src/db";
import { resourceBreakdown } from "../src/resources";
import { sweepIdleSessions } from "../src/watchdog";
import { DEFAULT_CONFIG } from "../src/config";

const HOUR = 3600_000;
const VPS_ROW: SessionRow = {
  id: "dev-acme-web", folder: "acme", project: "portal", repo: "web", container: "dev-acme-web", port_base: 40100,
  status: "running", solo: 0, created_at: 0, last_active_at: 0, important: 0, agent: "claude", runtime: "tmux",
};
const MAC_ROW: SessionRow = {
  id: "dev-mac-notes", folder: "mac", project: "mac", repo: "notes", container: "", port_base: -1, status: "running", solo: 0,
  created_at: 0, last_active_at: 0, important: 0, agent: "claude", runtime: "tmux", host: "mac", local_path: "/Users/o/My-Repositories/notes",
};
const ok = (stdout = ""): ExecResult => ({ code: 0, stdout, stderr: "", timedOut: false });
const dbWithBoth = () => {
  const db = openDb(":memory:");
  insertSession(db, MAC_ROW);
  insertSession(db, VPS_ROW);
  return db;
};

test("watchdog never probes or stops a Mac row; an idle VPS row still stops", async () => {
  const db = dbWithBoth();
  const probed: string[] = [], stopped: string[] = [];
  const out = await sweepIdleSessions({ stop: async (id: string) => { stopped.push(id); } } as never, db, DEFAULT_CONFIG.settings,
    async (s) => { probed.push(s.id); return false; }, 10 * HOUR);
  expect(probed).toEqual([VPS_ROW.id]);
  expect(stopped).toEqual([VPS_ROW.id]);
  expect(out).toEqual([VPS_ROW.id]);
});

test("retryContainers skips Mac rows", () => {
  expect(retryContainers([MAC_ROW, VPS_ROW])).toEqual([VPS_ROW.container]);
});

test("ccStatus and launchAgentStatus list only VPS rows and never exec into an empty container name", async () => {
  const db = dbWithBoth();
  const containers: string[] = [];
  const d: UpkeepDeps = {
    db, repoDir: "/repo", image: "devbox:latest", sleep: async () => {}, notify: () => {}, turnInProgress: () => false, isChatWorking: () => false, restartChatAgent: async () => {},
    host: async () => ok("1.0.0"),
    exec: async (container) => { containers.push(container); return ok("1.0.0"); },
  };
  const cc = await ccStatus(d);
  expect(cc.sessions.map((s) => s.id)).toEqual([VPS_ROW.id]);
  const agent = await launchAgentStatus(d, "grok");
  expect(agent.sessions.map((s) => s.id)).toEqual([VPS_ROW.id]);
  expect(containers.length).toBeGreaterThan(0);
  expect(new Set(containers)).toEqual(new Set([VPS_ROW.container]));
});

test("resourceBreakdown leaves a Mac row out", () => {
  const r = resourceBreakdown([MAC_ROW, VPS_ROW].map((s) => ({ ...s, status: s.status as "running" })),
    [{ container: VPS_ROW.container, cpuPct: 5, memBytes: 100 }], { totalBytes: 1000, usedBytes: 500 }, null);
  expect(r.sessions.map((s) => s.id)).toEqual([VPS_ROW.id]);
});

test("dockerContainerSnapshot asks docker about VPS containers only, and not at all when only Mac rows exist", async () => {
  const argvs: string[][] = [];
  const exec = async (cmd: string[]) => { argvs.push(cmd); return { code: 0, timedOut: false, stderr: "", stdout: "" }; };
  await dockerContainerSnapshot(dbWithBoth(), exec);
  expect(argvs).toHaveLength(1);
  expect(argvs[0]).toContain(VPS_ROW.container);
  expect(argvs[0]).not.toContain("");
  expect(argvs[0]!.some((a) => a.includes("dind-dev-mac"))).toBe(false);
  const macOnly = openDb(":memory:");
  insertSession(macOnly, MAC_ROW);
  const snap = await dockerContainerSnapshot(macOnly, exec);
  expect(argvs).toHaveLength(1);
  expect([...snap.containerIds]).toEqual([]);
});
