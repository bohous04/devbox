import { expect, test } from "bun:test";
import { leaseAccount } from "../src/accountLease";
import { macClaudeMcpConfig, macCodexMcpOverrides, macMcpServers } from "../src/claudeSetup";
import { ACCOUNT_POOL_DEFAULTS } from "../src/config";
import { insertAccount, leaseHistory, openDb, upsertAccountUsage } from "../src/db";
import { macOtelResourceAttributes, macSessionBranch, macWorktreeName } from "../src/sessions";

test("a Mac branch is named after its worktree, so it is never the default branch, even for the base id", () => {
  expect(macSessionBranch(macWorktreeName("lnrt", "web", "dev-lnrt-web", new Set(), false))).toBe("session/web-1");
  expect(macSessionBranch(macWorktreeName("lnrt", "web", "dev-lnrt-web-3", new Set(), false))).toBe("session/web-3");
  expect(macSessionBranch(macWorktreeName("mac", "web", "dev-mac-web", new Set(), true))).toBe("session/web-mac-1");
});

test("a devbox source's worktree is <repo>-<n>, bumped with the project when another Mac row holds it, refused when both are taken", () => {
  expect(macWorktreeName("lnrt", "web", "dev-lnrt-web-2", new Set(), false)).toBe("web-2");
  expect(macWorktreeName("lnrt", "web", "dev-lnrt-web-2", new Set(["web-2"]), false)).toBe("web-lnrt-2");
  expect(() => macWorktreeName("lnrt", "web", "dev-lnrt-web-2", new Set(["web-2", "web-lnrt-2"]), false)).toThrow(expect.objectContaining({ message: "worktree name web-2 is taken (and so is web-lnrt-2)", status: 409, code: "worktree-taken" }));
});

// A local folder numbers on its own (mac/mac/<repo>), so its plain <repo>-<n> would be a VPS session's branch on the same origin.
test("a local source's worktree is always <repo>-mac-<n>, never the plain name, and refused when that is taken", () => {
  expect(macWorktreeName("mac", "web", "dev-mac-web-2", new Set(), true)).toBe("web-mac-2");
  expect(macWorktreeName("mac", "web", "dev-mac-web-2", new Set(["web-2"]), true)).toBe("web-mac-2");
  expect(() => macWorktreeName("mac", "web", "dev-mac-web-2", new Set(["web-mac-2"]), true)).toThrow(expect.objectContaining({ message: "worktree name web-mac-2 is taken", status: 409, code: "worktree-taken" }));
});

test("Mac OTEL attributes say devbox.host=mac and carry a comma-free account", () => {
  expect(macOtelResourceAttributes("dev-mac-notes", "mac", "notes", "a@b.cz (Org, s.r.o.)"))
    .toBe("devbox.session.id=dev-mac-notes,project=mac,repo=notes,devbox.host=mac,devbox.account=a@b.cz (Org  s.r.o.)");
  expect(macOtelResourceAttributes("dev-mac-notes", "mac", "notes", null)).toBe("devbox.session.id=dev-mac-notes,project=mac,repo=notes,devbox.host=mac");
});

test("Mac MCP is the vault's servers only, without the container Playwright wrapper and coolify shim, Codex fields stripped for Claude", () => {
  const vault = { plane: { command: "uvx", args: ["plane-mcp-server@1"], env: { K: "v" }, startup_timeout_sec: 30 },
    "lnrt-coolify": { command: "npx", args: ["-y", "@masonator/coolify-mcp@2.12.0"], env: { COOLIFY_BASE_URL: "https://c" } } };
  expect(JSON.parse(macClaudeMcpConfig(vault))).toEqual({ mcpServers: { plane: { command: "uvx", args: ["plane-mcp-server@1"], env: { K: "v" } },
    "lnrt-coolify": { command: "npx", args: ["-y", "@masonator/coolify-mcp@2.12.0"], env: { COOLIFY_BASE_URL: "https://c" } } } });
  expect(macClaudeMcpConfig({})).toBe('{"mcpServers":{}}');
  expect(() => macClaudeMcpConfig({ bad: 5 })).toThrow("MCP server bad");
});

// The vault is written for the session containers; these definitions are the ones that failed on the Mac (DEVBOX-363).
test("Mac MCP leaves out vault servers that run from a container path and names them; Mac-runnable servers pass through", () => {
  const plane = { command: "uvx", args: ["--with", "fakeredis<2.33", "plane-mcp-server@0.2.9", "stdio"] };
  const ctx = { url: "https://c7" };
  const r = macMcpServers({
    "team-docs": { command: "node", args: ["/opt/devbox-tools/docs-mcp/server.mjs"] },
    xcode: { command: "/opt/mac-mcp-bridge/bridge.py", args: ["/opt/mac-mcp/xcode/registration.json"] },
    plane, ctx,
    coolify: { command: "node", args: ["--x", "/opt/coolify-mcp/2.12.0/bin/coolify-mcp"] },
    home: { command: "python3", args: ["/home/dev/tools/mcp.py"] },
    ws: { command: "bun", args: ["run", "/workspace/mcp/server.ts"] },
    root: { command: "/opt" },
    optish: { command: "node", args: ["/optional/server.mjs", "opt/x", "/home/developer/x"] },
  });
  expect(r.servers).toEqual({ plane, ctx, optish: { command: "node", args: ["/optional/server.mjs", "opt/x", "/home/developer/x"] } });
  expect(r.containerOnly).toEqual(["coolify", "home", "root", "team-docs", "ws", "xcode"]);
  expect(macMcpServers({})).toEqual({ servers: {}, containerOnly: [] });
});

test("Codex overrides are TOML inline tables, Plane deletes disabled, untranslatable servers reported", () => {
  const o = macCodexMcpOverrides({ plane: { command: "uvx", args: ["plane-mcp-server@1"], env: { K: 'a"b' }, startup_timeout_sec: 30 }, ctx: { url: "https://c7", headers: { Authorization: "Bearer x" } }, bad: 5 });
  expect(o.overrides[0]).toStartWith('mcp_servers.ctx={url="https://c7",http_headers={Authorization="Bearer x"}}');
  expect(o.overrides[1]).toContain('env={K="a\\"b"}'); expect(o.overrides[1]).toContain('disabled_tools=["delete_cycle"');
  expect(o.overrides[1]).toContain("startup_timeout_sec=30");
  expect(o.overrides).toHaveLength(2);
  expect(o.skipped).toEqual(["bad"]);
});

const settings = { ...ACCOUNT_POOL_DEFAULTS };
const WEEKLY_RESET = Date.now() + 10 * 3600_000;
function seededDb() {
  const db = openDb(":memory:");
  insertAccount(db, { id: "acc1", label: "a@x.cz", disabled: 0, quarantined_at: null, added_at: 1 });
  insertAccount(db, { id: "acc2", label: "b@x.cz", disabled: 0, quarantined_at: null, added_at: 2 });
  for (const [id, five] of [["acc1", 20], ["acc2", 70]] as const) {
    upsertAccountUsage(db, { account_id: id, five_hour_pct: five, five_hour_resets_at: Date.now() + 3600_000, seven_day_pct: 10,
      seven_day_resets_at: WEEKLY_RESET, limits_json: "[]", fetched_at: Date.now(), error: null });
  }
  return db;
}

test("leaseAccount records a mac lease with its session id and answers the chosen account", () => {
  const db = seededDb();
  const r = leaseAccount(db, settings, { client: "mac", sessionId: "dev-mac-notes", label: "mac/notes", project: "mac", repo: "notes" }, 1000);
  expect(r).toMatchObject({ accountId: "acc1", label: "a@x.cz", exhausted: false });
  expect(leaseHistory(db, "mac", "dev-mac-notes")[0]).toMatchObject({ account_id: "acc1", session_id: "dev-mac-notes", label: "mac/notes", created_at: 1000 });
  // the history is keyed by (client, session): a session-less mac lease is a separate history
  expect(leaseHistory(db, "mac", null)).toEqual([]);
});

test("a project pinned to acc2 leases acc2 for a Mac session, although acc1 is less loaded", () => {
  const db = seededDb();
  const pinned = { ...settings, projectAccounts: { shop: "acc2" } };
  expect(leaseAccount(db, pinned, { client: "mac", sessionId: "dev-shop-app", label: null, project: "shop", repo: "app" }, 1000).accountId).toBe("acc2");
  // without the project the pinned account is reserved and stays out of the pool
  expect(leaseAccount(db, pinned, { client: "mac", sessionId: "dev-mac-notes", label: null, project: null, repo: null }, 1000).accountId).toBe("acc1");
});
