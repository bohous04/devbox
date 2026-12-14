import { expect, test } from "bun:test";
import { buildClaudeSettings, claudeHooks } from "../src/claudeSettings";

test("session settings drop the owner's hooks, keep the rest, force session env and disable plugins", () => {
  const base = { model: "opus", hooks: { Stop: [{ hooks: [{ type: "command", command: "node notify.js" }] }] },
    env: { OTEL_RESOURCE_ATTRIBUTES: "devbox.host=mac", FOO: "1" }, enabledPlugins: { "secrets-mcp@example-marketplace": true, "superpowers@claude-plugins-official": true } };
  const s = buildClaudeSettings(base, { hook: "/r/image/vendor/devd-hooks/devd-hook.sh",
    env: { OTEL_RESOURCE_ATTRIBUTES: "devbox.session.id=dev-mac-notes,project=mac,repo=notes,devbox.host=mac" },
    disabledPlugins: ["secrets-mcp@example-marketplace", "warp@claude-code-warp"], denyTools: [] });
  expect(s.model).toBe("opus");
  expect(JSON.stringify(s.hooks)).not.toContain("notify.js");
  expect((s.hooks as any).Stop[0].hooks[0]).toEqual({ type: "command", command: "'/r/image/vendor/devd-hooks/devd-hook.sh' stop", timeout: 300 });
  expect((s.hooks as any).PermissionRequest).toBeUndefined();
  expect(s.env).toEqual({ OTEL_RESOURCE_ATTRIBUTES: "devbox.session.id=dev-mac-notes,project=mac,repo=notes,devbox.host=mac", FOO: "1" });
  expect(s.enabledPlugins).toEqual({ "secrets-mcp@example-marketplace": false, "superpowers@claude-plugins-official": true, "warp@claude-code-warp": false });
});

test("every devd event of the container seeding is hooked, with the same timeouts and nothing else", () => {
  const h = claudeHooks("/r/devd-hook.sh") as Record<string, { hooks: { command: string; timeout?: number }[] }[]>;
  expect(Object.keys(h).sort()).toEqual(["Notification", "PostToolUse", "PostToolUseFailure", "PreToolUse", "SessionEnd", "Stop", "StopFailure",
    "SubagentStart", "SubagentStop", "TaskCompleted", "TaskCreated", "TeammateIdle", "UserPromptSubmit"]);
  expect(h.PreToolUse![0]!.hooks[0]!.command).toBe("'/r/devd-hook.sh' tool_start");
  expect(h.PostToolUseFailure![0]!.hooks[0]!.command).toBe("'/r/devd-hook.sh' tool_complete");
  expect(Object.entries(h).filter(([, g]) => g[0]!.hooks[0]!.timeout !== undefined).map(([e]) => e)).toEqual(["Stop"]);
});

test("a hook path with a quote stays one shell word", () => {
  const h = claudeHooks("/Users/o'b/devd-hook.sh") as Record<string, { hooks: { command: string }[] }[]>;
  expect(h.Stop![0]!.hooks[0]!.command).toBe("'/Users/o'\\''b/devd-hook.sh' stop");
});

test("denied tools join the base deny list without duplicates; a base without permissions gets just them", () => {
  const o = { hook: "/r/devd-hook.sh", env: {}, disabledPlugins: [], denyTools: ["mcp__plane__delete_work_item", "Bash(rm:*)"] };
  const s = buildClaudeSettings({ permissions: { defaultMode: "plan", deny: ["Bash(rm:*)"] } }, o);
  expect(s.permissions).toEqual({ defaultMode: "plan", deny: ["Bash(rm:*)", "mcp__plane__delete_work_item"] });
  expect(buildClaudeSettings({}, o).permissions).toEqual({ deny: ["mcp__plane__delete_work_item", "Bash(rm:*)"] });
});

test("a base that disables all hooks cannot switch off the devd hooks", () => {
  const s = buildClaudeSettings({ disableAllHooks: true }, { hook: "/r/devd-hook.sh", env: {}, disabledPlugins: [], denyTools: [] });
  expect(s.disableAllHooks).toBe(false);
});
