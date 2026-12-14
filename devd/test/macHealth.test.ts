import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AgentEventHub } from "../src/agentEvents";
import { EventBus } from "../src/eventBus";
import { Inbox } from "../src/sessionInbox";
import { ThreadStore } from "../src/threadStore";
import type { MacSessionsList } from "../../shared/macHost";
import { getSession, insertSession, listEvents, listSessions, openDb, type SessionRow } from "../src/db";
import type { ListenerClient } from "../src/listener";
import { MacHost, reconcileMacRows } from "../src/macHost";

let nextPort = -1;
const mac = (n: string, status: "running" | "stopped" = "running", created_at = 0): SessionRow => ({
  id: `dev-mac-${n}`, folder: "mac", project: "mac", repo: n, container: "", port_base: nextPort--, status, solo: 0,
  created_at, last_active_at: 0, important: 0, agent: "claude", host: "mac", runtime: "tmux",
  local_path: `/Users/o/My-Repositories/${n}`, local_worktree: `/Users/o/My-Repositories/.devbox-worktrees/${n}-1`,
});
const VPS: SessionRow = {
  id: "dev-acme-web", folder: "acme", project: "portal", repo: "web", container: "dev-acme-web", port_base: 40100,
  status: "running", solo: 0, created_at: 0, last_active_at: 0, important: 0, agent: "claude",
};

function setup(rows: SessionRow[] = [mac("notes")], opts: { configured?: boolean } = {}) {
  const db = openDb(":memory:");
  for (const r of rows) insertSession(db, r);
  const listener = { macSessions: async (): Promise<MacSessionsList> => ({ sessions: [] }) } as unknown as ListenerClient & { macSessions: () => Promise<MacSessionsList> };
  const host = new MacHost({
    db, listener, devdUrl: "http://100.64.0.1:7711", listenerConfigured: () => opts.configured ?? true,
    vaultReady: () => true, mcpServers: () => ({}),
    claudeLease: () => ({ accountId: "acc1", label: "acc1" }), codexSelect: () => ({ accountId: "acc1", label: "acc1" }),
    log: (id, type, data) => { db.query(`INSERT INTO events (session_id, ts, type, data) VALUES (?,?,?,?)`).run(id, 0, type, JSON.stringify(data)); },
  });
  const changed: string[][] = [];
  host.onChange = (ids) => changed.push(ids);
  return { db, listener, host, changed };
}

test("a failed poll marks the Mac offline with the reason and refuses actions; the next success clears it", async () => {
  const { listener, host, changed } = setup();
  listener.macSessions = async () => { throw new Error("connect ECONNREFUSED 100.64.0.2:7777"); };
  await host.poll(() => false);
  expect(host.online()).toBe(false);
  expect(host.hostOffline()).toBe(true);
  expect(() => host.requireReady()).toThrow("the Mac is offline: connect ECONNREFUSED 100.64.0.2:7777");
  expect(() => host.requireOnline()).toThrow("the Mac is offline");
  expect(changed).toEqual([["dev-mac-notes"]]);

  await host.poll(() => false); // still offline: no new transition
  expect(changed).toEqual([["dev-mac-notes"]]);

  listener.macSessions = async () => ({ sessions: [{ id: "dev-mac-notes", tmux: "dev-mac-notes" }] });
  await host.poll(() => false);
  expect(host.online()).toBe(true);
  expect(host.hostOffline()).toBe(false);
  expect(() => host.requireOnline()).not.toThrow();
  expect(changed).toEqual([["dev-mac-notes"], ["dev-mac-notes"]]);
});

test("a poll does nothing while Mac sessions are not configured", async () => {
  const { listener, host, changed } = setup([mac("notes")], { configured: false });
  let called = false;
  listener.macSessions = async () => { called = true; return { sessions: [] }; };
  await host.poll(() => false);
  expect(called).toBe(false);
  expect(host.online()).toBeNull();
  expect(changed).toEqual([]);
});

test("re-adoption: a running row without tmux becomes stopped, a stopped row with tmux becomes running", () => {
  const db = openDb(":memory:");
  insertSession(db, mac("a", "running"));
  insertSession(db, mac("b", "stopped"));
  const logged: [string, string][] = [];
  const ids = reconcileMacRows(db, new Set(["dev-mac-b"]), () => false, (id, type) => logged.push([id, type]));
  expect(getSession(db, "dev-mac-a")!.status).toBe("stopped");
  expect(getSession(db, "dev-mac-b")!.status).toBe("running");
  expect(logged).toEqual([["dev-mac-a", "mac-tmux-gone"], ["dev-mac-b", "mac-readopted"]]);
  expect(ids).toEqual(["dev-mac-a", "dev-mac-b"]);
});

test("reconcile leaves rows under an open/end lock alone", () => {
  const db = openDb(":memory:");
  insertSession(db, mac("a"));
  expect(reconcileMacRows(db, new Set(), (id) => id === "dev-mac-a", () => {})).toEqual([]);
  expect(getSession(db, "dev-mac-a")!.status).toBe("running");
});

test("reconcile never touches VPS rows", () => {
  const db = openDb(":memory:");
  insertSession(db, VPS);
  insertSession(db, { ...VPS, id: "dev-acme-old", container: "dev-acme-old", port_base: 40200, status: "stopped" });
  expect(reconcileMacRows(db, new Set(), () => false, () => {})).toEqual([]);
  expect(getSession(db, VPS.id)!.status).toBe("running");
  expect(getSession(db, "dev-acme-old")!.status).toBe("stopped");
});

test("reconcile skips a row created after the poll started, and one that was busy when it started", async () => {
  const { db, listener, host, changed } = setup([mac("old")]);
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  // The listed set predates both new rows; neither tmux is in it.
  listener.macSessions = async () => { await gate; return { sessions: [{ id: "dev-mac-old", tmux: "dev-mac-old" }] }; };
  let busyIds = new Set<string>();
  insertSession(db, mac("opening")); // created before the poll: busy at poll start, lock released while the poll waits
  busyIds = new Set(["dev-mac-opening"]);
  const p = host.poll((id) => busyIds.has(id));
  await new Promise((r) => setTimeout(r, 5));
  insertSession(db, mac("fresh", "running", Date.now() + 1_000)); // opened while the poll was in flight
  busyIds = new Set();
  release();
  await p;
  expect(getSession(db, "dev-mac-opening")!.status).toBe("running");
  expect(getSession(db, "dev-mac-fresh")!.status).toBe("running");
  expect(changed).toEqual([]);
  expect(listEvents(db, { session: "dev-mac-fresh" }).map((e) => e.type)).toEqual([]);
});

const cleanups: (() => void)[] = [];
afterEach(() => { while (cleanups.length) cleanups.pop()!(); });

test("the inbox says hostOffline for Mac rows only, following the poll", async () => {
  const { db, listener, host } = setup([mac("notes"), VPS]);
  const dir = mkdtempSync(join(tmpdir(), "mac-health-"));
  const stores: ThreadStore[] = [];
  cleanups.push(() => { for (const t of stores) t.close(); rmSync(dir, { recursive: true, force: true }); });
  const hub = new AgentEventHub({ db, notify: () => {} });
  const inbox = new Inbox({
    db, sessions: () => listSessions(db), session: (id) => getSession(db, id),
    threads: (id) => { const t = ThreadStore.open(dir, id); stores.push(t); return t; },
    chatLink: () => null, tmuxLive: (id) => hub.liveSnapshot(id), bus: new EventBus(),
    end: async () => {}, worktreeChanges: async () => [], hostOffline: () => host.hostOffline(),
  });
  listener.macSessions = async () => { throw new Error("timeout"); };
  await host.poll(() => false);
  expect(inbox.item(getSession(db, "dev-mac-notes")!).hostOffline).toBe(true);
  expect(inbox.item(getSession(db, VPS.id)!).hostOffline).toBeUndefined();
  listener.macSessions = async () => ({ sessions: [{ id: "dev-mac-notes", tmux: "dev-mac-notes" }] });
  await host.poll(() => false);
  expect(inbox.item(getSession(db, "dev-mac-notes")!).hostOffline).toBe(false);
});
