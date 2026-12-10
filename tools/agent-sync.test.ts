import { expect, test } from "bun:test";
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

test("agent-sync works without a Claude catalog and still syncs MCP; invalid JSON is an error", () => {
  const dir = mkdtempSync(join(tmpdir(), "agent-sync-default-"));
  try {
    writeFileSync(join(dir, "docker"), '#!/bin/sh\nprintf "%s\\n" "$*" >> "$CALL_LOG"\n', { mode: 0o755 });
    const secrets = join(dir, "secrets.json");
    writeFileSync(secrets, JSON.stringify({ mcpServers: { sample: { command: "sample-mcp" } } }));
    const env = { ...process.env, PATH: `${dir}:${process.env.PATH}`, CALL_LOG: join(dir, "calls"),
      DEVD_CONFIG_DIR: dir, DEVD_SECRETS: secrets, DEVD_AGENT_SECRETS: join(dir, "missing-bridge"),
      DEVD_MCP_LOCAL: join(dir, "missing-local"), DEVD_GH_CONFIG_DIR: join(dir, "missing-gh") };
    const run = () => Bun.spawnSync([process.execPath, join(import.meta.dir, "agent-sync.ts")], { env });
    const ok = run();
    expect(ok.exitCode).toBe(0);
    expect(ok.stdout.toString()).toContain("No claude-setup.json defined");
    expect(Bun.file(join(dir, "calls")).size).toBeGreaterThan(0);
    expect(readFileSync(join(dir, "calls"), "utf8")).toContain("sample-mcp");
    writeFileSync(join(dir, "claude-setup.json"), "{broken");
    expect(run().exitCode).not.toBe(0);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

function runWithDocker(script: string) {
  const dir = mkdtempSync(join(tmpdir(), "agent-sync-fake-"));
  writeFileSync(join(dir, "docker"), `#!/bin/sh\nprintf "%s\\n" "$*" >> "$CALL_LOG"\n${script}`, { mode: 0o755 });
  const secrets = join(dir, "secrets.json");
  writeFileSync(secrets, JSON.stringify({ mcpServers: { sample: { command: "sample-mcp" } } }));
  const env = { ...process.env, PATH: `${dir}:${process.env.PATH}`, CALL_LOG: join(dir, "calls"),
    DEVD_CONFIG_DIR: dir, DEVD_SECRETS: secrets, DEVD_AGENT_SECRETS: join(dir, "missing-bridge"),
    DEVD_MCP_LOCAL: join(dir, "missing-local"), DEVD_GH_CONFIG_DIR: join(dir, "missing-gh") };
  const r = Bun.spawnSync([process.execPath, join(import.meta.dir, "agent-sync.ts")], { env });
  const calls = readFileSync(join(dir, "calls"), "utf8");
  rmSync(dir, { recursive: true, force: true });
  return { code: r.exitCode, out: r.stdout.toString(), err: r.stderr.toString(), calls };
}

test("agent-sync leaves the profiles alone when a Claude MCP command failed", () => {
  const r = runWithDocker(`case "$*" in
  *"claude mcp add-json"*) exit 1 ;;
  "volume ls"*) echo claude-acct-alpha ;;
esac`);
  expect(r.calls).not.toContain(":/profile");
  expect(r.err).toContain("account profiles not synced");
});

test("agent-sync reports a profile with unexpected output and goes on with the next one", () => {
  const r = runWithDocker(`case "$*" in
  "volume ls"*) printf "claude-acct-alpha\\nclaude-acct-beta\\n" ;;
  *claude-acct-alpha:/profile*) echo "not json" ;;
  *claude-acct-beta:/profile*) echo '{"added":[],"changed":[],"extra":[]}' ;;
esac`);
  expect(r.code).toBe(1);
  expect(r.err).toContain("FAIL: profile alpha MCP: unexpected output");
  expect(r.out).toContain("ok:   profile beta MCP: up to date");
  expect(r.out).toContain("configuration permissions");   // the hardening step still ran
});

test("agent-sync copies the MCP servers into every valid account profile", () => {
  const r = runWithDocker(`case "$*" in
  "volume ls"*) printf "claude-home\\nclaude-acct-alpha\\nclaude-acct-bad.id\\ncodex-acct-beta\\n" ;;
  *claude-acct-*:/profile*) echo '{"added":["docs"],"changed":[],"extra":["old"]}' ;;
esac`);
  expect(r.code).toBe(0);
  const profileRuns = r.calls.split("\n").filter((l) => l.includes(":/profile"));
  expect(profileRuns).toHaveLength(1);   // the invalid id and the codex volume are skipped
  expect(profileRuns[0]).toContain("claude-acct-alpha:/profile");
  expect(profileRuns[0]).toContain("claude-home:/shared:ro");
  expect(r.out).toContain("profile alpha MCP: added docs; extra old");
  expect(r.out).toContain("--prune to remove the extra servers from profile alpha");
});
