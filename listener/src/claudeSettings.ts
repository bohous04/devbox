// Per-session Claude settings for Mac sessions, passed with --settings. The owner's own settings are
// the base, but their hooks are dropped (Warp, notify.js and friends belong to the owner's own
// sessions) and replaced by the devd hooks, so a Mac session reports to the Inbox like a VPS one.

const quote = (s: string) => `'${s.replaceAll("'", `'\\''`)}'`;

// Mirrors image/seed-devd-hooks.sh. PermissionRequest is left out: the session runs with
// CLAUDE_CODE_EVEN_MORE_DANGEROUSLY_SKIP_PERMISSIONS=1, and a PermissionRequest observer makes Claude
// ignore that opt-out. Stop has 300 s because devd answers it synchronously (critic gate).
export function claudeHooks(hook: string): Record<string, unknown> {
  const on = (event: string, timeout?: number) =>
    [{ hooks: [{ type: "command", command: `${quote(hook)} ${event}`, ...(timeout ? { timeout } : {}) }] }];
  return {
    PreToolUse: on("tool_start"),
    PostToolUse: on("tool_complete"),
    SessionEnd: on("interrupted"),
    PostToolUseFailure: on("tool_complete"),
    StopFailure: on("stop_failure"),
    Stop: on("stop", 300),
    UserPromptSubmit: on("user_prompt_submit"),
    Notification: on("notification"),
    SubagentStart: on("subagent_start"),
    SubagentStop: on("subagent_stop"),
    TeammateIdle: on("teammate_idle"),
    TaskCreated: on("task_created"),
    TaskCompleted: on("task_completed"),
  };
}

// The caller checked that base.env, base.enabledPlugins and base.permissions, when present, are objects
// and base.permissions.deny a string list.
// `env` wins over the base env as a whole: settings env overrides the process env, so any key devd
// sends (OTEL endpoint, resource attributes) must not be shadowed by the owner's Stats block.
// `denyTools` (the Plane delete tools) join the owner's deny rules; disableAllHooks is forced off, since
// without the devd hooks the session never reports to the Inbox.
export function buildClaudeSettings(
  base: Record<string, unknown>,
  o: { hook: string; env: Record<string, string>; disabledPlugins: string[]; denyTools: string[] },
): Record<string, unknown> {
  const plugins = { ...(base.enabledPlugins as Record<string, unknown> | undefined) };
  for (const p of o.disabledPlugins) plugins[p] = false;
  const permissions = base.permissions as { deny?: string[] } | undefined;
  const deny = [...new Set([...(permissions?.deny ?? []), ...o.denyTools])];
  return {
    ...base, disableAllHooks: false, hooks: claudeHooks(o.hook), env: { ...(base.env as Record<string, unknown> | undefined), ...o.env },
    enabledPlugins: plugins, permissions: { ...permissions, deny },
  };
}
