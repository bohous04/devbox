import { expect, test } from "bun:test";
import { joinableSessionId, nextSessionId, SessionManager } from "../src/sessions";
import { insertSession, openDb, type SessionRow } from "../src/db";
import { DEFAULT_CONFIG } from "../src/config";

const ROW = {
  folder: "acme", project: "portal", repo: "web", container: "x", port_base: 40100,
  status: "running" as const, solo: 0 as const, created_at: 0, last_active_at: 0, important: 0 as const,
};

test("the first session in a repo keeps the current id shape", () => {
  const db = openDb(":memory:");
  expect(nextSessionId(db, "portal", "web")).toBe("dev-portal-web");
});

// Backward compatibility is what matters here: running sessions on the VPS carry today's id
// in the event history, metrics and container name. Renumbering them would mean
// a live migration.
test("further sessions get an ordinal suffix starting at two", () => {
  const db = openDb(":memory:");
  insertSession(db, { ...ROW, id: "dev-portal-web" });
  expect(nextSessionId(db, "portal", "web")).toBe("dev-portal-web-2");
  insertSession(db, { ...ROW, id: "dev-portal-web-2", port_base: 40105 });
  expect(nextSessionId(db, "portal", "web")).toBe("dev-portal-web-3");
});

// A gap left by an ended session should be filled, not skipped — otherwise the numbers run off to
// absurd heights and nothing ever brings them back.
test("a freed number is reused", () => {
  const db = openDb(":memory:");
  insertSession(db, { ...ROW, id: "dev-portal-web" });
  insertSession(db, { ...ROW, id: "dev-portal-web-3", port_base: 40110 });
  expect(nextSessionId(db, "portal", "web")).toBe("dev-portal-web-2");
});

test("repos with similar names are not confused", () => {
  const db = openDb(":memory:");
  insertSession(db, { ...ROW, id: "dev-portal-web" });
  expect(nextSessionId(db, "portal", "web-api")).toBe("dev-portal-web-api");
});

// An ended session may leave its working directory on disk (for conversation recovery).
// A new session would move into it along with someone else's files, so such a number is skipped.
test("a number with a leftover working directory is skipped", () => {
  const db = openDb(":memory:");
  const leftovers = new Set(["dev-portal-web", "dev-portal-web-2"]);
  expect(nextSessionId(db, "portal", "web", (id) => leftovers.has(id))).toBe("dev-portal-web-3");
  insertSession(db, { ...ROW, id: "dev-portal-web-3" });
  expect(nextSessionId(db, "portal", "web", (id) => leftovers.has(id))).toBe("dev-portal-web-4");
});

const MAC_ROW: SessionRow = {
  id: "dev-mac-notes", folder: "mac", project: "mac", repo: "notes", container: "", port_base: -1, status: "running", solo: 0,
  created_at: 0, last_active_at: 0, important: 0, agent: "claude", host: "mac", local_path: "/Users/o/My-Repositories/notes", branch: "session/notes-1",
};
const VPS_ROW: SessionRow = { ...ROW, id: "dev-lnrt-web", agent: "claude" };

test("joinableSessionId never returns a Mac row, nextSessionId still counts it", () => {
  const db = openDb(":memory:");
  insertSession(db, { ...MAC_ROW, id: "dev-lnrt-web", folder: "lnrt", project: "lnrt", repo: "web", port_base: -1 });
  expect(joinableSessionId(db, "lnrt", "web", ["tmux", "chat"])).toBeNull();
  expect(nextSessionId(db, "lnrt", "web")).toBe("dev-lnrt-web-2");
  insertSession(db, { ...VPS_ROW, id: "dev-lnrt-web-2", folder: "lnrt", project: "lnrt", repo: "web", port_base: 40100 });
  expect(joinableSessionId(db, "lnrt", "web", ["tmux"])).toBe("dev-lnrt-web-2");
});

test("busy() is true only while the id lock is held", async () => {
  const mgr = new SessionManager({ db: openDb(":memory:"), cfg: structuredClone(DEFAULT_CONFIG), root: "/nonexistent", image: "alpine:3", extraMounts: [], cmd: ["sleep", "infinity"] });
  expect(mgr.busy("dev-x")).toBe(false);
  await mgr.withLock(["dev-x"], "test", async () => { expect(mgr.busy("dev-x")).toBe(true); });
  expect(mgr.busy("dev-x")).toBe(false);
});
