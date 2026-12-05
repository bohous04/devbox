import { expect, test } from "bun:test";
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const LAUNCHER = join(import.meta.dir, "..", "..", "image", "lua-language-server");
const t = Bun.which("jq") ? test : test.skip;   // the launcher builds the config with jq

// Runs the launcher in a workspace holding `luarc` (undefined = no .luarc.json) with a stand-in
// server that prints its arguments; returns the config the server was pointed at.
async function launch(luarc?: string): Promise<{ code: number; args: string[]; config: Record<string, unknown> | null }> {
  const ws = mkdtempSync(join(tmpdir(), "luals-ws-"));
  const aux = mkdtempSync(join(tmpdir(), "luals-aux-"));
  if (luarc !== undefined) writeFileSync(join(ws, ".luarc.json"), luarc);
  const bin = join(aux, "server");
  writeFileSync(bin, '#!/bin/sh\nprintf "%s\\n" "$@"\n');
  chmodSync(bin, 0o755);
  const p = Bun.spawn(["sh", LAUNCHER, "--stdio"], {
    cwd: ws, stdout: "pipe", stderr: "ignore",
    env: { ...process.env, XDG_CACHE_HOME: join(aux, "cache"), DEVBOX_LUALS_BIN: bin },
  });
  const args = (await new Response(p.stdout).text()).split("\n").filter(Boolean);
  const code = await p.exited;
  const path = args.find((a) => a.startsWith("--configpath="))?.slice("--configpath=".length);
  return { code, args, config: path ? JSON.parse(readFileSync(path, "utf8")) : null };
}

// What LuaLS gets through --configpath: only the two settings the devbox forces. Everything else
// it reads from the workspace's .luarc.json itself.
const forced = (ignoreDir: string[]) => ({ "Lua.workspace.ignoreDir": ignoreDir, "Lua.diagnostics.workspaceDelay": -1 });

t("lua-language-server: adds .worktrees to the repo's ignoreDir and turns workspace-wide diagnostics off", async () => {
  const r = await launch(JSON.stringify({ "Lua.runtime.version": "Lua 5.4", "Lua.workspace.ignoreDir": ["rawData", "**/dist"] }));
  expect(r.code).toBe(0);
  expect(r.config).toEqual(forced(["rawData", "**/dist", ".worktrees"]));
  expect(r.args.at(-1)).toBe("--stdio");
  expect(r.args.some((a) => a.startsWith("--logpath="))).toBe(true);
});

// ignoreDir in the --configpath file replaces the repo's, so an entry missed here would be indexed again.
t("lua-language-server: carries the repo's ignoreDir over from every spelling LuaLS reads", async () => {
  const r = await launch(JSON.stringify({
    "workspace.ignoreDir": ["a"], workspace: { ignoreDir: ["b"] },
    "Lua.workspace.ignoreDir": ["c"], "Lua.workspace": { ignoreDir: ["d"] },
    Lua: { "workspace.ignoreDir": ["e"], workspace: { ignoreDir: ["f"] } },
  }));
  expect(r.code).toBe(0);
  expect(r.config).toEqual(forced(["a", "b", "c", "d", "e", "f", ".worktrees"]));
});

t("lua-language-server: a config without ignoreDir keeps LuaLS's default next to .worktrees", async () => {
  const r = await launch(JSON.stringify({ "runtime.version": "Lua 5.4" }));
  expect(r.config).toEqual(forced([".vscode", ".worktrees"]));
});

t("lua-language-server: a workspace without .luarc.json still gets both settings", async () => {
  const r = await launch();
  expect(r.code).toBe(0);
  expect(r.config).toEqual(forced([".vscode", ".worktrees"]));
});

t("lua-language-server: does not add .worktrees twice", async () => {
  const r = await launch(JSON.stringify({ "workspace.ignoreDir": [".worktrees", "docs"] }));
  expect(r.config).toEqual(forced([".worktrees", "docs"]));
});

// LuaLS lets whichever spelling of a setting it reads last win within one file. The repo's own
// workspaceDelay must therefore never land in the file that carries the forced one.
t("lua-language-server: the repo's own workspaceDelay does not reach the forced config", async () => {
  const r = await launch(JSON.stringify({
    "diagnostics.workspaceDelay": 3000, "Lua.diagnostics.workspaceDelay": 500,
    "Lua.diagnostics": { workspaceDelay: 0 }, Lua: { diagnostics: { workspaceDelay: 0 } },
  }));
  expect(r.code).toBe(0);
  expect(r.config).toEqual(forced([".vscode", ".worktrees"]));
});

// Starting anyway would index what the repo ignores, so each of these must stop the launch.
for (const [what, luarc] of [
  ["invalid JSON", "{ not json"],
  ["an ignoreDir that is not an array", JSON.stringify({ "workspace.ignoreDir": "docs.worktrees" })],
  ["a nested ignoreDir that is not an array", JSON.stringify({ Lua: { workspace: { ignoreDir: "docs" } } })],
  ["a Lua section that is not an object", JSON.stringify({ Lua: "x", "workspace.ignoreDir": ["docs"] })],
  ["a top level that is not an object", "[]"],
] as const) {
  t(`lua-language-server: ${what} stops the launch`, async () => {
    const r = await launch(luarc);
    expect(r.code).toBe(1);
    expect(r.args).toEqual([]);
  });
}
