import { expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkMacTools, installQuickAction, renderPlist } from "../install.ts"; // explicit extension — a sibling `install/` directory exists
import { loadListenerConfig } from "../src/config";

test("renderPlist fills placeholders and keeps label", () => {
  const tpl = readFileSync(join(import.meta.dir, "..", "install", "cz.devbox.listener.plist"), "utf8");
  const out = renderPlist(tpl, "/opt/homebrew/bin/bun", "/Users/x/repo");
  expect(out).toContain("<string>/opt/homebrew/bin/bun</string>");
  expect(out).toContain("<string>/Users/x/repo/listener/src/main.ts</string>");
  expect(out).toContain("<string>cz.devbox.listener</string>");
  expect(out).not.toContain("__BUN__");
  expect(out).not.toContain("__REPO__");
});

test("install copies SendToDevbox.workflow to ~/Library/Services", () => {
  const home = mkdtempSync(join(tmpdir(), "home-"));
  installQuickAction(home, join(import.meta.dir, "..", "install")); // new exported function
  expect(existsSync(join(home, "Library", "Services", "SendToDevbox.workflow", "Contents", "document.wflow"))).toBe(true);
});

test("checkMacTools names every missing binary", () => {
  const cfg = loadListenerConfig({ DEVBOX_LISTENER_TOKEN: "t" }, "/nonexistent", "/Users/o");
  expect(checkMacTools({ ...cfg.mac, tmuxBin: "/nope/tmux" }, (p) => p !== "/nope/tmux")).toEqual(["tmux (/nope/tmux)"]);
});

test("checkMacTools looks for jq and curl on the session PATH the hooks run with", () => {
  const cfg = loadListenerConfig({ DEVBOX_LISTENER_TOKEN: "t" }, "/nonexistent", "/Users/o");
  const mac = { ...cfg.mac, sessionPath: "/opt/homebrew/bin:/usr/bin" };
  expect(checkMacTools(mac, (p) => p !== "/usr/bin/jq" && p !== "/opt/homebrew/bin/jq")).toEqual(["jq (not on PATH /opt/homebrew/bin:/usr/bin)"]);
  expect(checkMacTools(mac, (p) => !p.endsWith("/curl") && p !== mac.codexBin)).toEqual([`codex (${mac.codexBin})`, "curl (not on PATH /opt/homebrew/bin:/usr/bin)"]);
});
