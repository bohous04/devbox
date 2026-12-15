import { expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ListenerConfigError, loadListenerConfig } from "../src/config";

const dir = () => mkdtempSync(join(tmpdir(), "lst-"));

test("missing token fails closed", () => {
  expect(() => loadListenerConfig({}, join(dir(), "nope.json"))).toThrow(ListenerConfigError);
});

test("file config with env override", () => {
  const p = join(dir(), "config.json");
  writeFileSync(p, JSON.stringify({ token: "t1", host: "100.1.2.3", mappings: [{ from: "/srv/dev", to: "/Volumes/dev" }] }));
  const cfg = loadListenerConfig({}, p);
  expect(cfg).toMatchObject({ token: "t1", host: "100.1.2.3", port: 7777 });
  expect(loadListenerConfig({ DEVBOX_LISTENER_TOKEN: "t2", DEVBOX_LISTENER_PORT: "7800" }, p))
    .toMatchObject({ token: "t2", port: 7800 });
});

test("invalid port fails closed", () => {
  const missingPath = join(dir(), "nope.json");
  expect(() => loadListenerConfig({ DEVBOX_LISTENER_TOKEN: "t", DEVBOX_LISTENER_PORT: "abc" }, missingPath))
    .toThrow(ListenerConfigError);
});

test("explicit empty mappings array is respected, not treated as unset", () => {
  const p = join(dir(), "config.json");
  writeFileSync(p, JSON.stringify({ token: "t1", mappings: [] }));
  const cfg = loadListenerConfig({}, p);
  expect(cfg.mappings).toEqual([]);
});

test("dashboardUrl is read from file and env, default undefined", () => {
  const dir = mkdtempSync(join(tmpdir(), "lst-cfg-"));
  const p = join(dir, "config.json");
  writeFileSync(p, JSON.stringify({ token: "t", dashboardUrl: "https://dev.example.com" }));
  expect(loadListenerConfig({}, p).dashboardUrl).toBe("https://dev.example.com");
  expect(loadListenerConfig({ DEVBOX_DASHBOARD_URL: "http://x:4300" }, p).dashboardUrl).toBe("http://x:4300");
  writeFileSync(p, JSON.stringify({ token: "t" }));
  expect(loadListenerConfig({}, p).dashboardUrl).toBeUndefined();
});

test("mac config defaults resolve under HOME", () => {
  const c = loadListenerConfig({ DEVBOX_LISTENER_TOKEN: "t" }, "/nonexistent", "/Users/o");
  expect(c.mac).toMatchObject({ projectRoots: ["/Users/o/My-Repositories"], worktreeRoot: "/Users/o/My-Repositories/.devbox-worktrees",
    sessionsDir: "/Users/o/.devbox/sessions", tmuxSocket: "devbox", disabledPlugins: ["warp@claude-code-warp"] });
});

test("mac defaults name the shared Claude projects dir, ps and lsof; a relative one is refused", () => {
  const c = loadListenerConfig({ DEVBOX_LISTENER_TOKEN: "t" }, "/nonexistent", "/Users/o");
  expect(c.mac).toMatchObject({ claudeProjectsDir: "/Users/o/.claude/projects", psBin: "/bin/ps", lsofBin: "/usr/sbin/lsof" });
  for (const field of ["claudeProjectsDir", "psBin", "lsofBin"]) {
    const p = join(dir(), "config.json");
    writeFileSync(p, JSON.stringify({ token: "t", mac: { [field]: "rel/path" } }));
    expect(() => loadListenerConfig({}, p, "/Users/o")).toThrow(ListenerConfigError);
  }
});

test("a mac block in the file overrides single fields only", () => {
  const p = join(dir(), "config.json");
  writeFileSync(p, JSON.stringify({ token: "t", mac: { projectRoots: ["/x"] } }));
  const c = loadListenerConfig({}, p, "/Users/o");
  expect(c.mac.projectRoots).toEqual(["/x"]);
  expect(c.mac.tmuxSocket).toBe("devbox");
});

test("an invalid mac block fails closed", () => {
  const load = (mac: unknown) => {
    const p = join(dir(), "config.json");
    writeFileSync(p, JSON.stringify({ token: "t", mac }));
    return () => loadListenerConfig({}, p, "/Users/o");
  };
  expect(load({ projectRoots: [] })).toThrow(ListenerConfigError);
  expect(load({ projectRoots: ["rel/path"] })).toThrow(ListenerConfigError);
  expect(load({ worktreeRoot: null })).toThrow(ListenerConfigError);
  expect(load({ gitBin: "git" })).toThrow(ListenerConfigError);
  expect(load({ disabledPlugins: "x" })).toThrow(ListenerConfigError);
  expect(load({ tmuxSocket: "" })).toThrow(ListenerConfigError);
});
