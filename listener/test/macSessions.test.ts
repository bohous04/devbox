import { beforeEach, describe, expect, test } from "bun:test";
import { copyFileSync, existsSync, lstatSync, mkdirSync, readFileSync, readlinkSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { MacStartRequest } from "../../shared/macHost";
import { MacHostError, realRunner, type Runner } from "../src/git";
import { CODEX_TITLE, loginShellPath } from "../src/macSessions";
import {
  callOpts, calls, cfg, claudeBin, claudePool, codexBin, codexPool, commandOf, envOf, fake, git, gitBin, host, launcher, makeHost, newSession, origin,
  relay, relayCalls, repo, repoRoot, req, root, run, seed, SESSION_PATH, sessionsDir, tmp, tmuxBin, tmuxCalls, tmuxSessions, useMacHostFixture, wtRoot,
} from "./helpers/macHostFixture";

useMacHostFixture();

const tip = () => git(repo, "rev-parse", "refs/heads/session/web-2").trim();

test("start cuts a new --no-track branch from fetched origin/<default> into .devbox-worktrees/<name> and starts tmux <id> with the session env", async () => {
  git(seed, "commit", "-q", "--allow-empty", "-m", "two");
  git(seed, "push", "-q", origin, "main");
  const r = await host.start(req());
  expect(r).toEqual({ worktree: join(wtRoot, "web-2"), branch: "session/web-2", base: "origin/main", archivedBranch: null, tmux: "dev-lnrt-web-2" });
  expect(calls.find((c) => c.includes("worktree"))).toEqual([gitBin, "-C", repo, "worktree", "add", "--no-track", "-b", "session/web-2", join(wtRoot, "web-2"), "origin/main"]);
  // The base is the fetched origin, not the clone's stale main.
  expect(git(join(wtRoot, "web-2"), "log", "-1", "--format=%s").trim()).toBe("two");
  expect(() => git(join(wtRoot, "web-2"), "rev-parse", "--abbrev-ref", "session/web-2@{upstream}")).toThrow("no upstream");
  const fetchAt = calls.findIndex((c) => c.includes("fetch"));
  expect(calls[fetchAt]).toEqual([gitBin, "-C", repo, "fetch", "origin"]);
  expect(callOpts[fetchAt]?.env?.GIT_TERMINAL_PROMPT).toBe("0");
  expect(callOpts[fetchAt]?.timeoutMs).toBeLessThanOrEqual(90_000);
  const t = newSession()!;
  expect(t.slice(0, 9)).toEqual([tmuxBin, "-u", "-L", "devbox", "new-session", "-d", "-s", "dev-lnrt-web-2", "-c"]);
  expect(t.slice(9, 14)).toEqual([join(wtRoot, "web-2"), "-x", "200", "-y", "50"]);
  expect(envOf(t)).toMatchObject({ CLAUDE_CONFIG_DIR: join(claudePool, "acc1"), DEVD_SESSION_ID: "dev-lnrt-web-2", DEVD_URL: "http://100.64.0.1:4300",
    DEVBOX_SESSION_SECRET: "s".repeat(64), CLAUDE_CODE_EVEN_MORE_DANGEROUSLY_SKIP_PERMISSIONS: "1", PATH: `${join(repoRoot, "listener", "session-bin")}:${SESSION_PATH}`,
    OTEL_RESOURCE_ATTRIBUTES: "devbox.session.id=dev-lnrt-web-2,devbox.host=mac" });
  expect(envOf(t).CODEX_HOME).toBeUndefined();
  expect(envOf(t).LANG).toBeTruthy();
  expect(commandOf(t)).toEqual(["/bin/sh", launcher, claudeBin, "--dangerously-skip-permissions",
    "--settings", join(sessionsDir, "dev-lnrt-web-2", "settings.json"), "--mcp-config", '{"mcpServers":{}}']);
  expect(statSync(join(sessionsDir, "dev-lnrt-web-2")).mode & 0o777).toBe(0o700);
  expect(statSync(join(sessionsDir, "dev-lnrt-web-2", "settings.json")).mode & 0o777).toBe(0o600);
  expect(statSync(join(sessionsDir, "dev-lnrt-web-2", "session.json")).mode & 0o777).toBe(0o600);
  expect(JSON.parse(readFileSync(join(sessionsDir, "dev-lnrt-web-2", "session.json"), "utf8"))).toEqual({ id: "dev-lnrt-web-2", repoPath: repo,
    worktree: join(wtRoot, "web-2"), branch: "session/web-2", tmux: "dev-lnrt-web-2", agent: "claude", accountId: "acc1", devdUrl: "http://100.64.0.1:4300" });
  const settings = JSON.parse(readFileSync(join(sessionsDir, "dev-lnrt-web-2", "settings.json"), "utf8"));
  expect(settings.hooks.Stop[0].hooks[0].command).toBe(`'${repoRoot}/image/vendor/devd-hooks/devd-hook.sh' stop`);
  expect(settings.env).toEqual({ OTEL_RESOURCE_ATTRIBUTES: "devbox.session.id=dev-lnrt-web-2,devbox.host=mac" });
  expect(settings.enabledPlugins).toEqual({ "warp@claude-code-warp": false });
});

test("the owner's base settings are the start of the session settings; every key devd sends wins over the base env", async () => {
  mkdirSync(join(tmp, "home", ".claude"), { recursive: true });
  writeFileSync(cfg.claudeSettingsBase, JSON.stringify({ model: "opus", env: { OTEL_EXPORTER_OTLP_ENDPOINT: "http://base", KEEP: "1" },
    hooks: { Stop: [{ hooks: [{ type: "command", command: "node ~/.claude/notify.js" }] }] } }));
  await host.start(req({ env: { OTEL_EXPORTER_OTLP_ENDPOINT: "http://devd", OTEL_RESOURCE_ATTRIBUTES: "devbox.host=mac" } }));
  const s = JSON.parse(readFileSync(join(sessionsDir, "dev-lnrt-web-2", "settings.json"), "utf8"));
  expect(s.model).toBe("opus");
  expect(s.env).toEqual({ OTEL_EXPORTER_OTLP_ENDPOINT: "http://devd", KEEP: "1", OTEL_RESOURCE_ATTRIBUTES: "devbox.host=mac" });
  expect(JSON.stringify(s.hooks)).not.toContain("notify.js");
});

test("devd's denied tools join the owner's deny rules and the devd hooks cannot be switched off by the base", async () => {
  mkdirSync(join(tmp, "home", ".claude"), { recursive: true });
  writeFileSync(cfg.claudeSettingsBase, JSON.stringify({ disableAllHooks: true, permissions: { allow: ["Bash(ls:*)"], deny: ["Bash(rm:*)"] } }));
  await host.start(req({ claude: { mcpConfig: '{"mcpServers":{}}', denyTools: ["mcp__plane__delete_work_item", "Bash(rm:*)"] } }));
  const s = JSON.parse(readFileSync(join(sessionsDir, "dev-lnrt-web-2", "settings.json"), "utf8"));
  expect(s.permissions).toEqual({ allow: ["Bash(ls:*)"], deny: ["Bash(rm:*)", "mcp__plane__delete_work_item"] });
  expect(s.disableAllHooks).toBe(false);
});

test("a corrupt base settings file refuses the start instead of using {}", async () => {
  mkdirSync(join(tmp, "home", ".claude"), { recursive: true });
  writeFileSync(cfg.claudeSettingsBase, "{ not json");
  await expect(host.start(req())).rejects.toMatchObject({ status: 500, code: "settings-unreadable" });
  expect(existsSync(join(wtRoot, "web-2"))).toBe(false);
  expect(existsSync(join(sessionsDir, "dev-lnrt-web-2"))).toBe(false);
  expect(newSession()).toBeUndefined();
});

test("without origin the base is the local default branch", async () => {
  const local = join(root, "notes");
  mkdirSync(local);
  git(local, "init", "-q", "-b", "trunk");
  git(local, "commit", "-q", "--allow-empty", "-m", "first");
  const r = await host.start(req({ id: "dev-mac-notes-1", repoPath: local, worktreeName: "notes-1", branch: "session/notes-1" }));
  expect(r).toMatchObject({ worktree: join(wtRoot, "notes-1"), branch: "session/notes-1", base: "trunk", archivedBranch: null });
  expect(calls.some((c) => c.includes("fetch"))).toBe(false);
  expect(git(join(wtRoot, "notes-1"), "rev-parse", "HEAD")).toBe(git(local, "rev-parse", "trunk"));
});

test("without origin a detached HEAD has no default branch to start from", async () => {
  const local = join(root, "notes");
  mkdirSync(local);
  git(local, "init", "-q");
  git(local, "commit", "-q", "--allow-empty", "-m", "first");
  git(local, "checkout", "-q", "--detach");
  await expect(host.start(req({ repoPath: local }))).rejects.toMatchObject({ status: 409, code: "no-default-branch" });
  expect(existsSync(join(wtRoot, "web-2"))).toBe(false);
});

test("an origin without origin/HEAD gets it from the remote before the start", async () => {
  git(repo, "remote", "set-head", "origin", "-d");
  git(repo, "config", "remote.origin.followRemoteHEAD", "never"); // git ≥ 2.48 would restore origin/HEAD on fetch
  const r = await host.start(req());
  expect(r.base).toBe("origin/main");
  expect(calls.some((c) => c.join(" ").endsWith("remote set-head origin --auto"))).toBe(true);
});

test("a fetch failure refuses the start (no fallback to the local branch)", async () => {
  git(repo, "remote", "set-url", "origin", join(tmp, "missing.git"));
  await expect(host.start(req())).rejects.toMatchObject({ status: 502, code: "fetch-failed" });
  expect(existsSync(join(wtRoot, "web-2"))).toBe(false);
  expect(existsSync(join(sessionsDir, "dev-lnrt-web-2"))).toBe(false);
  expect(git(repo, "branch", "--list", "session/web-2").trim()).toBe("");
});

test("a leftover local branch of an ended session is set aside as ended/<branch>-<stamp>", async () => {
  git(repo, "branch", "session/web-2");
  const r = await host.start(req());
  expect(r.archivedBranch).toBe("ended/session/web-2-20261214-120000");
  expect(git(repo, "branch", "--list", "ended/*").trim()).toBe("ended/session/web-2-20261214-120000");
  expect(git(join(wtRoot, "web-2"), "rev-parse", "--abbrev-ref", "HEAD").trim()).toBe("session/web-2");
});

test("a branch checked out in another worktree refuses with branch-in-use and creates nothing", async () => {
  git(repo, "worktree", "add", "-q", "-b", "session/web-2", join(tmp, "elsewhere"));
  await expect(host.start(req())).rejects.toMatchObject({ status: 409, code: "branch-in-use" });
  expect(existsSync(join(wtRoot, "web-2"))).toBe(false);
  expect(existsSync(join(sessionsDir, "dev-lnrt-web-2"))).toBe(false);
  expect(newSession()).toBeUndefined();
  expect(git(repo, "branch", "--list", "ended/*").trim()).toBe("");
});

test("a session branch that is the base branch refuses (default-branch) and renames nothing", async () => {
  // A local-only project whose checked-out (default) branch is itself named like a session branch.
  const local = join(root, "notes");
  mkdirSync(local);
  git(local, "init", "-q", "-b", "session/notes-1"); git(local, "commit", "-q", "--allow-empty", "-m", "one");
  await expect(host.start(req({ repoPath: local, worktreeName: "notes-1", branch: "session/notes-1" })))
    .rejects.toMatchObject({ status: 409, code: "default-branch" });
  expect(git(local, "rev-parse", "--abbrev-ref", "HEAD").trim()).toBe("session/notes-1");
  expect(git(local, "branch", "--list", "ended/*").trim()).toBe("");
  expect(existsSync(join(wtRoot, "notes-1"))).toBe(false);
  // The same with origin: origin/<branch> is the base.
  git(origin, "branch", "-m", "main", "session/web-2");
  git(tmp, "clone", "-q", origin, join(root, "web9"));
  await expect(host.start(req({ repoPath: join(root, "web9"), worktreeName: "web9-2", branch: "session/web-2" })))
    .rejects.toMatchObject({ status: 409, code: "default-branch" });
  expect(existsSync(join(wtRoot, "web9-2"))).toBe(false);
});

test("a missing pool profile refuses naming the account and creates nothing", async () => {
  await expect(host.start(req({ accountId: "acc9" }))).rejects.toMatchObject({ status: 409, code: "profile-missing",
    message: `account acc9 is not logged in on this Mac: expected ${join(claudePool, "acc9")} (docs/mac.md, section 8)` });
  expect(existsSync(join(wtRoot, "web-2"))).toBe(false);
  expect(calls.some((c) => c.includes("fetch"))).toBe(false);
});

test("a Codex profile without auth.json refuses naming the account", async () => {
  writeFileSync(join(codexPool, "acc1", "auth.json"), "");
  await expect(host.start(req({ agent: "codex", claude: undefined, codex: { configOverrides: [] } }))).rejects.toMatchObject({ status: 409, code: "profile-missing",
    message: `account acc1 is not logged in on this Mac: expected ${join(codexPool, "acc1", "auth.json")} (docs/mac.md, section 8)` });
  expect(existsSync(join(wtRoot, "web-2"))).toBe(false);
});

test("start refuses a repoPath that is not a direct child of a root", async () => {
  mkdirSync(join(repo, "sub"));
  git(repo, "worktree", "add", "-q", "-b", "w1", join(wtRoot, "web-1"));
  git(repo, "worktree", "add", "-q", "-b", "w3", join(root, "web-3"));
  mkdirSync(join(tmp, "outside"));
  git(join(tmp, "outside"), "init", "-q");
  symlinkSync(join(tmp, "outside"), join(root, "escape"));
  mkdirSync(join(root, "plain"));
  for (const p of [join(root, "web", "sub"), "/etc", join(root, ".devbox-worktrees", "web-1"), join(root, "escape"), join(root, "web-3"), join(root, "plain"), join(root, "nope")])
    await expect(host.start(req({ repoPath: p }))).rejects.toMatchObject({ status: 400, code: "bad-request" });
  expect(existsSync(join(wtRoot, "web-2"))).toBe(false);
});

test("start refuses unsafe names, an unknown agent, a missing agent block and env keys the listener owns", async () => {
  const bad: Partial<MacStartRequest>[] = [
    { id: "dev-x/../y" }, { id: "dev-mac-next.js-1" }, { id: "web-2" }, { worktreeName: "../web-2" }, { worktreeName: ".hidden" },
    { branch: "session/../main" }, { branch: "session web" }, { branch: "-delete" }, { accountId: "../acc1" },
    { agent: "grok" as never }, { claude: undefined }, { claude: { mcpConfig: "{}" } as never }, { claude: { mcpConfig: "{}", denyTools: [5] } as never },
    { branch: "main" }, { branch: "feature/x" }, { agent: "codex", claude: undefined }, { secret: "" }, { devdUrl: 5 as never },
    { env: { DEVD_SESSION_ID: "dev-other" } }, { env: { PATH: "/tmp/evil" } }, { env: { SRV_AGENT_SOCK: "x" } }, { env: { "A=B": "1" } }, { env: { X: 1 as never } }, { prompt: 5 as never },
  ];
  for (const b of bad) await expect(host.start(req(b))).rejects.toMatchObject({ status: 400, code: "bad-request" });
  expect(calls.some((c) => c.includes("fetch"))).toBe(false);
});

test("an existing worktree path or tmux session refuses (worktree-exists / tmux-exists)", async () => {
  mkdirSync(join(wtRoot, "web-2"), { recursive: true });
  writeFileSync(join(wtRoot, "web-2", "keep.txt"), "mine");
  await expect(host.start(req())).rejects.toMatchObject({ status: 409, code: "worktree-exists" });
  expect(readFileSync(join(wtRoot, "web-2", "keep.txt"), "utf8")).toBe("mine");
  rmSync(join(wtRoot, "web-2"), { recursive: true });

  tmuxSessions.add("dev-lnrt-web-2");
  await expect(host.start(req())).rejects.toMatchObject({ status: 409, code: "tmux-exists" });
  expect(tmuxSessions.has("dev-lnrt-web-2")).toBe(true);
  expect(existsSync(join(wtRoot, "web-2"))).toBe(false);
  expect(tmuxCalls.some((c) => c.includes("kill-session"))).toBe(false);
});

test("a leftover session dir refuses (session-exists) and is left alone", async () => {
  mkdirSync(join(sessionsDir, "dev-lnrt-web-2"), { recursive: true });
  writeFileSync(join(sessionsDir, "dev-lnrt-web-2", "session.json"), "{}");
  await expect(host.start(req())).rejects.toMatchObject({ status: 409, code: "session-exists" });
  expect(readFileSync(join(sessionsDir, "dev-lnrt-web-2", "session.json"), "utf8")).toBe("{}");
  expect(existsSync(join(wtRoot, "web-2"))).toBe(false);
});

test("a tmux failure rolls back worktree, branch and session dir", async () => {
  fake.tmuxFails = true;
  await expect(host.start(req())).rejects.toMatchObject({ status: 500, code: "tmux-failed" });
  expect(existsSync(join(wtRoot, "web-2"))).toBe(false);
  expect(git(repo, "branch", "--list", "session/web-2").trim()).toBe("");
  expect(existsSync(join(sessionsDir, "dev-lnrt-web-2"))).toBe(false);
  expect(git(repo, "worktree", "list", "--porcelain")).not.toContain("web-2");
});

test("a rollback puts a set-aside branch back under its name", async () => {
  git(repo, "branch", "session/web-2");
  const before = git(repo, "rev-parse", "session/web-2");
  fake.tmuxFails = true;
  await expect(host.start(req())).rejects.toMatchObject({ code: "tmux-failed" });
  expect(git(repo, "rev-parse", "session/web-2")).toBe(before);
  expect(git(repo, "branch", "--list", "ended/*").trim()).toBe("");
});

test("a session PATH that cannot be read refuses and rolls back; a configured sessionPath skips the login shell", async () => {
  const failing = makeHost({ sessionPath: async () => { throw new Error("zsh exited 1"); } });
  await expect(failing.start(req())).rejects.toMatchObject({ status: 500, code: "path-unavailable" });
  expect(existsSync(join(wtRoot, "web-2"))).toBe(false);
  expect(existsSync(join(sessionsDir, "dev-lnrt-web-2"))).toBe(false);

  cfg.sessionPath = "/custom/bin:/usr/bin";
  const configured = makeHost({ sessionPath: async () => { throw new Error("must not be read"); } });
  await configured.start(req());
  expect(envOf(newSession()!).PATH).toBe(`${join(repoRoot, "listener", "session-bin")}:/custom/bin:/usr/bin`);
});

test("loginShellPath reads PATH from a zsh login shell and refuses an empty one", async () => {
  const seen: string[][] = [];
  const fake = (out: { code: number; stdout: string }): Runner => async (cmd) => { seen.push(cmd); return { ...out, stderr: "" }; };
  expect(await loginShellPath(fake({ code: 0, stdout: "/opt/homebrew/bin:/usr/bin\n" }))).toBe("/opt/homebrew/bin:/usr/bin");
  expect(seen[0]).toEqual(["/bin/zsh", "-l", "-c", 'printf %s "$PATH"']);
  await expect(loginShellPath(fake({ code: 0, stdout: "" }))).rejects.toThrow("empty");
  await expect(loginShellPath(fake({ code: 1, stdout: "" }))).rejects.toThrow("exited 1");
});

test("an aborted request rolls back before the agent starts", async () => {
  const ac = new AbortController();
  fake.afterRun = (cmd) => { if (cmd.includes("worktree") && cmd.includes("add")) ac.abort(); };
  await expect(host.start(req(), ac.signal)).rejects.toMatchObject({ code: "aborted" });
  expect(existsSync(join(wtRoot, "web-2"))).toBe(false);
  expect(git(repo, "branch", "--list", "session/web-2").trim()).toBe("");
  expect(existsSync(join(sessionsDir, "dev-lnrt-web-2"))).toBe(false);
  expect(newSession()).toBeUndefined();
});

test("a second start of the same id while the first is in flight refuses (start-in-progress)", async () => {
  const first = host.start(req());
  await expect(host.start(req())).rejects.toMatchObject({ status: 409, code: "start-in-progress" });
  await expect(first).resolves.toMatchObject({ tmux: "dev-lnrt-web-2" });
});

test("codex: CODEX_HOME is the pool profile, devd hooks are seeded there, MCP goes as -c overrides, yolo flags set", async () => {
  await host.start(req({ agent: "codex", claude: undefined, codex: { configOverrides: ['mcp_servers.plane={command="uvx"}'] }, prompt: "fix the build" }));
  const t = newSession()!;
  expect(envOf(t).CODEX_HOME).toBe(join(codexPool, "acc1"));
  expect(envOf(t).CLAUDE_CONFIG_DIR).toBeUndefined();
  expect(envOf(t).CLAUDE_CODE_EVEN_MORE_DANGEROUSLY_SKIP_PERMISSIONS).toBeUndefined();
  expect(commandOf(t)).toEqual(["/bin/sh", launcher, codexBin, "-c", "check_for_update_on_startup=false", "-c", CODEX_TITLE,
    "--dangerously-bypass-approvals-and-sandbox", "--dangerously-bypass-hook-trust", "-c", 'mcp_servers.plane={command="uvx"}', "--", "fix the build"]);
  const hooks = JSON.parse(readFileSync(join(codexPool, "acc1", "hooks.json"), "utf8")).hooks;
  expect(hooks.Stop[0].hooks[0].command).toContain("/image/vendor/devd-hooks/devd-hook.sh stop");
  expect(JSON.stringify(hooks)).not.toContain("warp-hook.sh");
  expect(existsSync(join(sessionsDir, "dev-lnrt-web-2", "settings.json"))).toBe(false);
  expect(JSON.parse(readFileSync(join(sessionsDir, "dev-lnrt-web-2", "session.json"), "utf8")).agent).toBe("codex");
});

test("codex: a seeding that leaves no devd Stop hook refuses (hooks-failed) and rolls back", async () => {
  // A repo root without devd-hook.sh: the seed script exits 0 without writing anything.
  const fakeRoot = join(tmp, "fake-repo");
  mkdirSync(join(fakeRoot, "image"), { recursive: true });
  copyFileSync(join(repoRoot, "image", "seed-codex-hooks.sh"), join(fakeRoot, "image", "seed-codex-hooks.sh"));
  const h = makeHost({ repoRoot: fakeRoot });
  await expect(h.start(req({ agent: "codex", claude: undefined, codex: { configOverrides: [] } }))).rejects.toMatchObject({ status: 500, code: "hooks-failed" });
  expect(existsSync(join(wtRoot, "web-2"))).toBe(false);
  expect(existsSync(join(sessionsDir, "dev-lnrt-web-2"))).toBe(false);
  expect(newSession()).toBeUndefined();
});

test("codex: a devd Stop hook of another checkout does not count as seeded (hooks-failed)", async () => {
  // This checkout's hook is executable, but its seed script writes nothing; hooks.json still holds another checkout's entry.
  const fakeRoot = join(tmp, "fake repo");
  const hookDir = join(fakeRoot, "image", "vendor", "devd-hooks");
  mkdirSync(hookDir, { recursive: true });
  writeFileSync(join(hookDir, "devd-hook.sh"), "#!/bin/sh\n", { mode: 0o755 });
  writeFileSync(join(fakeRoot, "image", "seed-codex-hooks.sh"), "exit 0\n");
  writeFileSync(join(codexPool, "acc1", "hooks.json"), JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: "command",
    command: "[ -x /Users/o/old-devbox/image/vendor/devd-hooks/devd-hook.sh ] && /Users/o/old-devbox/image/vendor/devd-hooks/devd-hook.sh stop || true" }] }] } }));
  const h = makeHost({ repoRoot: fakeRoot });
  await expect(h.start(req({ agent: "codex", claude: undefined, codex: { configOverrides: [] } }))).rejects.toMatchObject({ status: 500, code: "hooks-failed" });
  expect(existsSync(join(wtRoot, "web-2"))).toBe(false);
  expect(newSession()).toBeUndefined();
});

test("codex: a repo root with a space gets its quoted hook seeded and recognised", async () => {
  const fakeRoot = join(tmp, "my repo");
  const hookDir = join(fakeRoot, "image", "vendor", "devd-hooks");
  mkdirSync(hookDir, { recursive: true });
  writeFileSync(join(hookDir, "devd-hook.sh"), "#!/bin/sh\n", { mode: 0o755 });
  copyFileSync(join(repoRoot, "image", "seed-codex-hooks.sh"), join(fakeRoot, "image", "seed-codex-hooks.sh"));
  await makeHost({ repoRoot: fakeRoot }).start(req({ agent: "codex", claude: undefined, codex: { configOverrides: [] } }));
  const hooks = JSON.parse(readFileSync(join(codexPool, "acc1", "hooks.json"), "utf8")).hooks;
  const quoted = join(hookDir, "devd-hook.sh").replaceAll(" ", "\\ ");
  expect(hooks.Stop[0].hooks[0].command).toBe(`[ -x ${quoted} ] && ${quoted} stop || true`);
});

test("a devd hook that is not executable refuses a Claude or Codex start (hooks-failed) before anything is made", async () => {
  const fakeRoot = join(tmp, "fake-repo");
  const hookDir = join(fakeRoot, "image", "vendor", "devd-hooks");
  mkdirSync(hookDir, { recursive: true });
  writeFileSync(join(hookDir, "devd-hook.sh"), "#!/bin/sh\n", { mode: 0o644 });
  const h = makeHost({ repoRoot: fakeRoot });
  for (const r of [req(), req({ agent: "codex", claude: undefined, codex: { configOverrides: [] } })]) {
    await expect(h.start(r)).rejects.toMatchObject({ status: 500, code: "hooks-failed" });
  }
  expect(calls.some((c) => c.includes("fetch"))).toBe(false);
  expect(existsSync(join(wtRoot, "web-2"))).toBe(false);
});

test("list returns dev-* sessions of the devbox socket only, [] when no server runs", async () => {
  fake.tmuxList = "dev-mac-notes\nother\ndev-lnrt-web-2\n";
  expect(await host.list()).toEqual({ sessions: [{ id: "dev-mac-notes", tmux: "dev-mac-notes" }, { id: "dev-lnrt-web-2", tmux: "dev-lnrt-web-2" }] });
  expect(tmuxCalls.at(-1)).toEqual([tmuxBin, "-u", "-L", "devbox", "list-sessions", "-F", "#{session_name}"]);
  fake.tmuxList = null; // exit 1 "no server running on …"
  expect(await host.list()).toEqual({ sessions: [] });
});

test("has asks tmux for the exact session name", async () => {
  tmuxSessions.add("dev-mac-notes");
  expect(await host.has("dev-mac-notes")).toBe(true);
  expect(tmuxCalls.at(-1)).toEqual([tmuxBin, "-u", "-L", "devbox", "has-session", "-t", "=dev-mac-notes"]);
  expect(await host.has("dev-mac-other")).toBe(false);
});

test("tmux errors other than a missing server or session refuse instead of reading as no sessions", async () => {
  const broken: Runner = async () => ({ code: 1, stdout: "", stderr: "server exited unexpectedly\n" });
  const h = makeHost({ run: broken });
  await expect(h.list()).rejects.toMatchObject({ status: 500, code: "tmux-failed" });
  await expect(h.has("dev-mac-notes")).rejects.toMatchObject({ status: 500, code: "tmux-failed" });
});

test("a socket tmux cannot open (permission denied) is an error, not an empty server; a missing or refused socket is no server", async () => {
  const denied = makeHost({ run: async () => ({ code: 1, stdout: "", stderr: "error connecting to /private/tmp/tmux-501/devbox (Permission denied)\n" }) });
  await expect(denied.list()).rejects.toMatchObject({ status: 500, code: "tmux-failed" });
  await expect(denied.has("dev-mac-notes")).rejects.toMatchObject({ status: 500, code: "tmux-failed" });
  for (const why of ["No such file or directory", "Connection refused"]) {
    const gone = makeHost({ run: async () => ({ code: 1, stdout: "", stderr: `error connecting to /private/tmp/tmux-501/devbox (${why})\n` }) });
    expect(await gone.list()).toEqual({ sessions: [] });
    expect(await gone.has("dev-mac-notes")).toBe(false);
  }
});

test("realRunner kills a command at its timeout and says so", async () => {
  const r = await realRunner(["sleep", "5"], { timeoutMs: 100 });
  expect(r.code).not.toBe(0);
  expect(r.stderr).toContain("timed out after 0.1 s");
});

test("end clears the registration of a gone worktree also when the worktree root is reached through a symlink", async () => {
  mkdirSync(wtRoot, { recursive: true });
  const link = join(tmp, "wt-link");
  symlinkSync(wtRoot, link);
  cfg.worktreeRoot = link;
  const h = makeHost();
  await h.start(req());
  rmSync(join(wtRoot, "web-2"), { recursive: true, force: true });
  expect(git(repo, "worktree", "list", "--porcelain")).toContain(join(wtRoot, "web-2"));
  expect(await h.end("dev-lnrt-web-2", { force: false, keepWorktree: false })).toEqual({ keptWorktree: null, head: tip() });
  expect(git(repo, "worktree", "list", "--porcelain")).not.toContain("web-2");
});

describe("end, changes, copyModeCancel", () => {
  const id = "dev-lnrt-web-2";
  let wt: string;
  const killed = () => tmuxCalls.filter((c) => c[4] === "kill-session");
  const last = () => tmuxCalls[tmuxCalls.length - 1];
  beforeEach(async () => {
    await host.start(req());
    wt = join(wtRoot, "web-2");
    tmuxCalls.length = 0;
  });

  test("end reports the commit the session's branch ended on", async () => {
    git(wt, "commit", "-q", "--allow-empty", "-m", "work");
    const head = git(repo, "rev-parse", "refs/heads/session/web-2").trim();
    expect(head).not.toBe(git(origin, "rev-parse", "main").trim());
    expect(await host.end(id, { force: false, keepWorktree: false })).toEqual({ keptWorktree: null, head });
  });

  test("a commit made while tmux is being stopped is the head that is reported", async () => {
    const racing = makeHost({ run: async (cmd, o) => {
      const r = await run(cmd, o);
      if (cmd[0] === tmuxBin && cmd[4] === "kill-session") git(wt, "commit", "-q", "--allow-empty", "-m", "late");
      return r;
    } });
    const r = await racing.end(id, { force: false, keepWorktree: false });
    expect(r.head).toBe(git(repo, "rev-parse", "refs/heads/session/web-2").trim());
  });

  test("end of a session whose branch is gone reports head null", async () => {
    git(repo, "worktree", "remove", "--force", wt);
    git(repo, "branch", "-D", "session/web-2");
    expect(await host.end(id, { force: false, keepWorktree: false })).toEqual({ keptWorktree: null, head: null });
    expect(existsSync(join(sessionsDir, id))).toBe(false);
  });

  test("end of a session whose repo folder is gone still succeeds with head null", async () => {
    rmSync(wt, { recursive: true, force: true });
    const moved = repo + "-moved";
    renameSync(repo, moved);
    try {
      expect(await host.end(id, { force: true, keepWorktree: false })).toEqual({ keptWorktree: null, head: null });
      expect(existsSync(join(sessionsDir, id))).toBe(false);
    } finally { renameSync(moved, repo); }
  });

  test("a git failure reading the head is a retryable 500 git-failed that leaves the session dir", async () => {
    const failing = makeHost({ run: async (cmd, o) => (cmd.includes("rev-parse") && cmd.includes("--verify")
      ? { code: 128, stdout: "", stderr: "fatal: bad\n" } : run(cmd, o)) });
    await expect(failing.end(id, { force: false, keepWorktree: false })).rejects.toMatchObject({ status: 500, code: "git-failed" });
    expect(existsSync(wt)).toBe(true);
    expect(existsSync(join(sessionsDir, id))).toBe(true);
    expect(await host.end(id, { force: false, keepWorktree: false })).toMatchObject({ keptWorktree: null });
  });

  test("end refuses uncommitted changes with the file list and changes nothing", async () => {
    writeFileSync(join(wt, "a.txt"), "x");
    await expect(host.end(id, { force: false, keepWorktree: false })).rejects.toMatchObject({ status: 409, code: "uncommitted", files: ["?? a.txt"] });
    expect(existsSync(wt)).toBe(true);
    expect(killed()).toEqual([]);
    expect(existsSync(join(sessionsDir, id))).toBe(true);
  });

  test("end of a clean session kills tmux, removes the worktree and keeps the branch", async () => {
    expect(await host.end(id, { force: false, keepWorktree: false })).toEqual({ keptWorktree: null, head: tip() });
    expect(existsSync(wt)).toBe(false);
    expect(git(repo, "branch", "--list", "session/web-2").trim()).toBe("session/web-2");
  });

  test("end with force kills tmux, removes the worktree, keeps the branch and removes the session dir", async () => {
    writeFileSync(join(wt, "a.txt"), "x");
    expect(await host.end(id, { force: true, keepWorktree: false })).toEqual({ keptWorktree: null, head: tip() });
    expect(killed()).toEqual([[tmuxBin, "-u", "-L", "devbox", "kill-session", "-t", "=" + id]]);
    expect(existsSync(wt)).toBe(false);
    expect(git(repo, "branch", "--list", "session/web-2").trim()).toBe("session/web-2");
    expect(existsSync(join(sessionsDir, id))).toBe(false);
  });

  test("end with keepWorktree keeps a dirty worktree and says where", async () => {
    writeFileSync(join(wt, "a.txt"), "x");
    expect(await host.end(id, { force: false, keepWorktree: true })).toEqual({ keptWorktree: wt, head: tip() });
    expect(existsSync(join(wt, "a.txt"))).toBe(true);
    expect(killed().length).toBe(1);
    expect(existsSync(join(sessionsDir, id))).toBe(false);
  });

  test("end is idempotent: no session dir, no tmux -> {keptWorktree:null, head:null} and no kill", async () => {
    await host.end(id, { force: true, keepWorktree: false });
    tmuxCalls.length = 0;
    expect(await host.end(id, { force: false, keepWorktree: false })).toEqual({ keptWorktree: null, head: null });
    expect(killed()).toEqual([]);
  });

  test("end with no session.json but a live tmux session kills it", async () => {
    tmuxSessions.add("dev-orphan-1");
    expect(await host.end("dev-orphan-1", { force: false, keepWorktree: false })).toEqual({ keptWorktree: null, head: null });
    expect(killed()).toEqual([[tmuxBin, "-u", "-L", "devbox", "kill-session", "-t", "=dev-orphan-1"]]);
    expect(tmuxSessions.has("dev-orphan-1")).toBe(false);
  });

  test("an unreadable worktree status refuses unless forced (status-unknown)", async () => {
    writeFileSync(join(wt, ".git"), "gitdir: /nonexistent\n");
    await expect(host.end(id, { force: false, keepWorktree: false })).rejects.toMatchObject({ status: 409, code: "status-unknown" });
    expect(killed()).toEqual([]);
  });

  test("a failed worktree removal is a 500 that keeps the worktree and the session dir", async () => {
    const failing = makeHost({ run: async (cmd, o) => (cmd.includes("worktree") && cmd.includes("remove")
      ? { code: 128, stdout: "", stderr: "fatal: cannot remove\n" } : run(cmd, o)) });
    await expect(failing.end(id, { force: true, keepWorktree: false })).rejects.toMatchObject({ status: 500, code: "worktree-remove-failed" });
    expect(existsSync(wt)).toBe(true);
    expect(existsSync(join(sessionsDir, id))).toBe(true);
  });

  test("end of a session whose worktree folder is already gone clears git's registration, so the next start on the slot works", async () => {
    rmSync(wt, { recursive: true, force: true });
    expect(await host.end(id, { force: false, keepWorktree: false })).toEqual({ keptWorktree: null, head: tip() });
    expect(git(repo, "worktree", "list", "--porcelain")).not.toContain(wt);
    expect(existsSync(join(sessionsDir, id))).toBe(false);
    const r = await host.start(req());
    expect(r.archivedBranch).toBe("ended/session/web-2-20261214-120000");
  });

  test("end of a session whose worktree is gone and no longer registered (pruned by the owner) still ends", async () => {
    rmSync(wt, { recursive: true, force: true });
    git(repo, "worktree", "prune");
    expect(await host.end(id, { force: false, keepWorktree: false })).toEqual({ keptWorktree: null, head: tip() });
    expect(existsSync(join(sessionsDir, id))).toBe(false);
  });

  test("end refuses an id that is not a Mac session id", async () => {
    for (const bad of ["../x", "dev-a.b", "main", "dev-a/b"]) {
      await expect(host.end(bad, { force: true, keepWorktree: false })).rejects.toMatchObject({ status: 400 });
    }
  });

  test("end waits for an in-flight start of the same id and removes what it made", async () => {
    await host.end(id, { force: true, keepWorktree: false });
    tmuxCalls.length = 0;
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    let reached!: () => void;
    const atTmux = new Promise<void>((r) => { reached = r; });
    const slow = makeHost({ run: async (cmd, o) => {
      if (cmd[0] === tmuxBin && cmd[4] === "new-session") { reached(); await gate; }
      return run(cmd, o);
    } });
    const started = slow.start(req());
    await atTmux;
    let ended = false;
    const end = slow.end(id, { force: false, keepWorktree: false }).then((r) => { ended = true; return r; });
    await Bun.sleep(50);
    expect(ended).toBe(false);
    release();
    await started;
    expect(await end).toEqual({ keptWorktree: null, head: tip() });
    expect(tmuxSessions.has(id)).toBe(false);
    expect(existsSync(wt)).toBe(false);
    expect(existsSync(join(sessionsDir, id))).toBe(false);
  });

  test("a start of an id whose end is running is refused (end-in-progress)", async () => {
    const end = host.end(id, { force: true, keepWorktree: false });
    await expect(host.start(req())).rejects.toMatchObject({ status: 409, code: "end-in-progress" });
    expect(await end).toEqual({ keptWorktree: null, head: tip() });
    expect(tmuxCalls.some((c) => c[4] === "new-session")).toBe(false);
  });

  test("two ends of the same id run one after the other: the second finds the session already ended", async () => {
    const from = calls.length;
    const [first, second] = await Promise.all([host.end(id, { force: true, keepWorktree: false }), host.end(id, { force: true, keepWorktree: false })]);
    expect(first).toEqual({ keptWorktree: null, head: tip() });
    expect(second).toEqual({ keptWorktree: null, head: null });
    expect(killed()).toHaveLength(1);
    // The second asked tmux only after the first had removed the worktree.
    const ended = calls.slice(from);
    const removed = ended.findIndex((c) => c.includes("worktree") && c.includes("remove"));
    const asked = ended.findIndex((c) => c[0] === tmuxBin && c[4] === "has-session");
    expect(removed).toBeGreaterThan(-1);
    expect(asked).toBeGreaterThan(removed);
  });

  test("end after an in-flight start that failed still ends cleanly", async () => {
    await host.end(id, { force: true, keepWorktree: false });
    fake.tmuxFails = true;
    const started = host.start(req());
    const end = host.end(id, { force: false, keepWorktree: false });
    await expect(started).rejects.toMatchObject({ code: "tmux-failed" });
    expect(await end).toEqual({ keptWorktree: null, head: null });
  });

  test("changes lists porcelain entries, [] when clean, null when git fails", async () => {
    expect(await host.changes(id)).toEqual([]);
    writeFileSync(join(wt, "a.txt"), "x");
    writeFileSync(join(wt, "README"), "r");
    git(wt, "add", "README");
    expect((await host.changes(id))!.sort()).toEqual(["?? a.txt", "A  README"]);
    writeFileSync(join(wt, ".git"), "gitdir: /nonexistent\n");
    expect(await host.changes(id)).toBeNull();
  });

  test("changes of an unknown session is a 404", async () => {
    await expect(host.changes("dev-nope-1")).rejects.toMatchObject({ status: 404 });
  });

  test("copyModeCancel sends -X cancel to the exact grouped session and refuses a bad name", async () => {
    await host.copyModeCancel(id, "web-dev-mac-notes-3");
    expect(last()).toEqual([tmuxBin, "-u", "-L", "devbox", "send-keys", "-t", "=web-dev-mac-notes-3", "-X", "cancel"]);
    await expect(host.copyModeCancel(id, "main; kill-server")).rejects.toMatchObject({ status: 400 });
    await expect(host.copyModeCancel(id, "-t")).rejects.toMatchObject({ status: 400 });
  });
});

test("a Claude start links the profile's projects to the shared dir when it has none", async () => {
  await host.start(req({ agent: "claude", accountId: "acc1" }));
  expect(readlinkSync(join(claudePool, "acc1", "projects"))).toBe(cfg.claudeProjectsDir);
  expect(statSync(cfg.claudeProjectsDir).isDirectory()).toBe(true);
});

test("a profile whose projects already links to the shared dir starts unchanged", async () => {
  mkdirSync(cfg.claudeProjectsDir, { recursive: true });
  const link = join(claudePool, "acc1", "projects");
  symlinkSync(cfg.claudeProjectsDir, link);
  await expect(host.start(req({ agent: "claude", accountId: "acc1" }))).resolves.toMatchObject({ tmux: "dev-lnrt-web-2" });
  expect(lstatSync(link).isSymbolicLink()).toBe(true);
  expect(readlinkSync(link)).toBe(cfg.claudeProjectsDir);
});

test("a link to a shared dir that does not exist yet is not read as absent: the dir is created and the link kept", async () => {
  const link = join(claudePool, "acc1", "projects");
  symlinkSync(cfg.claudeProjectsDir, link);
  expect(existsSync(cfg.claudeProjectsDir)).toBe(false);
  await host.start(req({ agent: "claude", accountId: "acc1" }));
  expect(statSync(cfg.claudeProjectsDir).isDirectory()).toBe(true);
  expect(readlinkSync(link)).toBe(cfg.claudeProjectsDir);
});

test("a profile with its own projects directory, or a link elsewhere, refuses the start and creates nothing", async () => {
  const link = join(claudePool, "acc1", "projects");
  const message = `${link} must be a link to ${cfg.claudeProjectsDir}, so a conversation survives an account switch: move what it holds there, then ln -s ${cfg.claudeProjectsDir} ${link} (docs/mac.md, section 8)`;
  mkdirSync(link);
  await expect(host.start(req({ agent: "claude", accountId: "acc1" }))).rejects.toMatchObject({ status: 409, code: "profile-projects", message });
  expect(existsSync(join(wtRoot, "web-2"))).toBe(false);
  expect(existsSync(join(sessionsDir, "dev-lnrt-web-2"))).toBe(false);
  expect(tmuxCalls.some((c) => c.includes("new-session"))).toBe(false);
  rmSync(link, { recursive: true });
  const elsewhere = join(tmp, "elsewhere"); mkdirSync(elsewhere);
  symlinkSync(elsewhere, link);
  await expect(host.start(req({ agent: "claude", accountId: "acc1" }))).rejects.toMatchObject({ status: 409, code: "profile-projects", message });
  expect(readlinkSync(link)).toBe(elsewhere);
  expect(existsSync(join(wtRoot, "web-2"))).toBe(false);
  rmSync(link);
  symlinkSync(join(tmp, "gone"), link); // dangling, and not the shared dir
  await expect(host.start(req({ agent: "claude", accountId: "acc1" }))).rejects.toMatchObject({ status: 409, code: "profile-projects", message });
  expect(existsSync(join(wtRoot, "web-2"))).toBe(false);
});

test("a projects link that cannot be resolved for another reason than a dangling target refuses with fs-failed naming the link", async () => {
  const link = join(claudePool, "acc1", "projects");
  mkdirSync(cfg.claudeProjectsDir, { recursive: true });
  symlinkSync(link, link); // a loop: realpath fails with ELOOP
  await expect(host.start(req({ agent: "claude", accountId: "acc1" }))).rejects.toMatchObject({ status: 500, code: "fs-failed", message: expect.stringContaining(`${link} could not be resolved`) });
  expect(existsSync(join(wtRoot, "web-2"))).toBe(false);
});

test("codex starts with its thread id in the terminal title", async () => {
  await host.start(req({ agent: "codex", claude: undefined, codex: { configOverrides: [] } }));
  expect(commandOf(newSession()!).slice(0, 7)).toEqual(["/bin/sh", launcher, codexBin, "-c", "check_for_update_on_startup=false", "-c", CODEX_TITLE]);
  expect(CODEX_TITLE).toBe('tui.terminal_title=["activity","project-name","thread-id"]');
});

test("session() returns the recorded agent and account; null without a session dir; an unreadable one throws", async () => {
  await host.start(req());
  expect(host.session("dev-lnrt-web-2")).toEqual({ repoPath: repo, worktree: join(wtRoot, "web-2"), branch: "session/web-2", agent: "claude", accountId: "acc1" });
  expect(host.session("dev-none")).toBeNull();
  expect(() => host.session("../x")).toThrow(/not a Mac session id/);
  const file = join(sessionsDir, "dev-lnrt-web-2", "session.json");
  const rec = JSON.parse(readFileSync(file, "utf8"));
  const { branch, ...withoutBranch } = rec;
  writeFileSync(file, JSON.stringify(withoutBranch));
  expect(() => host.session("dev-lnrt-web-2")).toThrow(expect.objectContaining({ status: 500, code: "session-unreadable", message: expect.stringContaining("branch is missing") }));
  writeFileSync(file, JSON.stringify({ ...rec, branch }));
  delete rec.agent;
  writeFileSync(file, JSON.stringify(rec));
  expect(() => host.session("dev-lnrt-web-2")).toThrow(expect.objectContaining({ status: 500, code: "session-unreadable" }));
});

describe("saveInboxImage", () => {
  const id = "dev-lnrt-web-2";
  const NAME = "0f8fad5b-d9cb-469f-a165-70867728950e.png";
  const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  beforeEach(async () => { await host.start(req()); });

  test("an inbox image lands in the session's own dir, 0600 inside a 0700 inbox, and its Mac path comes back", () => {
    const r = host.saveInboxImage(id, NAME, PNG);
    expect(r).toEqual({ path: join(sessionsDir, id, "inbox", NAME) });
    expect(statSync(join(sessionsDir, id, "inbox")).mode & 0o777).toBe(0o700);
    expect(statSync(r.path).mode & 0o777).toBe(0o600);
    expect(readFileSync(r.path)).toEqual(Buffer.from(PNG));
  });

  test("refuses an unknown session, a name that is not <uuid>.<png|jpg|webp|gif>, an empty or over-5-MB body, and a second write of the same name", () => {
    expect(() => host.saveInboxImage("dev-none", NAME, PNG)).toThrow(expect.objectContaining({ status: 404, code: "no-session" }));
    for (const bad of ["../x.png", "a.png", NAME.replace(".png", ".svg")]) {
      expect(() => host.saveInboxImage(id, bad, PNG)).toThrow(expect.objectContaining({ status: 400, code: "bad-request" }));
    }
    expect(() => host.saveInboxImage(id, NAME, new Uint8Array(0))).toThrow(expect.objectContaining({ status: 400, code: "bad-request" }));
    expect(() => host.saveInboxImage(id, NAME, new Uint8Array(5 * 1024 * 1024 + 1))).toThrow(expect.objectContaining({ status: 413, code: "too-large" }));
    expect(existsSync(join(sessionsDir, id, "inbox"))).toBe(false);
    host.saveInboxImage(id, NAME, PNG);
    expect(() => host.saveInboxImage(id, NAME, PNG)).toThrow(expect.objectContaining({ status: 409, code: "exists" }));
    expect(readFileSync(join(sessionsDir, id, "inbox", NAME))).toEqual(Buffer.from(PNG));
  });

  test("a symlink where the inbox belongs refuses with fs-failed and writes nothing through it", () => {
    const elsewhere = join(tmp, "elsewhere"); mkdirSync(elsewhere);
    symlinkSync(elsewhere, join(sessionsDir, id, "inbox"));
    expect(() => host.saveInboxImage(id, NAME, PNG)).toThrow(expect.objectContaining({ status: 500, code: "fs-failed" }));
    expect(existsSync(join(elsewhere, NAME))).toBe(false);
  });

  test("a filesystem error comes out as a MacHostError, not a raw throw", () => {
    writeFileSync(join(sessionsDir, id, "inbox"), "a file, not a directory");
    expect(() => host.saveInboxImage(id, NAME, PNG)).toThrow(expect.objectContaining({ status: 500, code: "fs-failed" }));
  });

  test("end removes the inbox with the session dir", async () => {
    host.saveInboxImage(id, NAME, PNG);
    await host.end(id, { force: true, keepWorktree: false });
    expect(existsSync(join(sessionsDir, id))).toBe(false);
  });
});

describe("agentImage", () => {
  const id = "dev-lnrt-web-2";
  const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0]);
  beforeEach(async () => { await host.start(req()); });

  test("an image in the session's worktree, inbox or Claude's scratchpad for the worktree is read; its type is its bytes'", () => {
    const wt = host.session(id)!.worktree;
    mkdirSync(join(wt, "shots"), { recursive: true });
    writeFileSync(join(wt, "shots", "a.png"), PNG);
    expect(host.agentImage(id, join(wt, "shots", "a.png"))).toEqual({ type: "image/png", bytes: PNG });
    const NAME = "0f8fad5b-d9cb-469f-a165-70867728950e.png";
    const inboxed = host.saveInboxImage(id, NAME, PNG).path;
    expect(host.agentImage(id, inboxed).type).toBe("image/png");
    const scratch = join("/tmp", `claude-${process.getuid!()}`, wt.replace(/[^A-Za-z0-9]/g, "-"));
    mkdirSync(join(scratch, "conv", "scratchpad"), { recursive: true });
    try {
      writeFileSync(join(scratch, "conv", "scratchpad", "shot.png"), PNG);
      expect(host.agentImage(id, join(scratch, "conv", "scratchpad", "shot.png")).type).toBe("image/png");
    } finally { rmSync(scratch, { recursive: true, force: true }); }
  });

  test("refuses a path outside those folders (also through a symlink), a missing file, one that is not an image, a relative path", () => {
    const wt = host.session(id)!.worktree;
    const elsewhere = join(tmp, "elsewhere"); mkdirSync(elsewhere);
    writeFileSync(join(elsewhere, "secret.png"), PNG);
    symlinkSync(join(elsewhere, "secret.png"), join(wt, "link.png"));
    writeFileSync(join(wt, "notes.png"), "text");
    expect(() => host.agentImage(id, join(elsewhere, "secret.png"))).toThrow(expect.objectContaining({ status: 403, code: "outside-session" }));
    expect(() => host.agentImage(id, join(wt, "link.png"))).toThrow(expect.objectContaining({ status: 403, code: "outside-session" }));
    expect(() => host.agentImage(id, join(wt, "missing.png"))).toThrow(expect.objectContaining({ status: 404, code: "not-found" }));
    expect(() => host.agentImage(id, join(wt, "notes.png"))).toThrow(expect.objectContaining({ status: 415, code: "not-an-image" }));
    expect(() => host.agentImage(id, "shot.png")).toThrow(expect.objectContaining({ status: 400, code: "bad-request" }));
    expect(() => host.agentImage("dev-none", join(wt, "notes.png"))).toThrow(expect.objectContaining({ status: 404, code: "no-session" }));
  });
});

describe("the ssh relay follows the session", () => {
  const id = "dev-lnrt-web-2";

  test("a start opens the session's ssh relay and gives the agent its socket and srv on PATH, leaving SSH_AUTH_SOCK alone", async () => {
    await host.start(req({ agent: "claude" }));
    expect(relayCalls).toEqual([["open", id, "http://100.64.0.1:4300"]]);
    const env = envOf(newSession()!);
    expect(env.SRV_AGENT_SOCK).toBe(join(sessionsDir, id, "ssh-agent.sock"));
    expect(env.PATH).toBe(`${join(repoRoot, "listener", "session-bin")}:${SESSION_PATH}`);
    expect(env).not.toHaveProperty("SSH_AUTH_SOCK");
    expect(JSON.parse(readFileSync(join(sessionsDir, id, "session.json"), "utf8")).devdUrl).toBe("http://100.64.0.1:4300");
  });

  test("the tmux client of a start runs with the session's PATH: tmux gives the pane its client's PATH, not -e PATH", async () => {
    await host.start(req());
    expect(callOpts[calls.indexOf(newSession()!)]!.env).toEqual({ PATH: `${join(repoRoot, "listener", "session-bin")}:${SESSION_PATH}` });
  });

  test("the session dir is 0700 when the relay opens", async () => {
    let mode = 0;
    const open = relay.open;
    const h = makeHost({ relay: { ...relay, open: (i, u) => { mode = statSync(join(sessionsDir, i)).mode & 0o777; open(i, u); } } });
    await h.start(req());
    expect(mode).toBe(0o700);
  });

  test("a start that fails after the relay opened closes it", async () => {
    fake.tmuxFails = true;
    await expect(host.start(req())).rejects.toMatchObject({ code: "tmux-failed" });
    expect(relayCalls).toEqual([["open", id, "http://100.64.0.1:4300"], ["close", id]]);
    expect(existsSync(join(sessionsDir, id))).toBe(false);
  });

  test("a relay that cannot open refuses the start with its reason and rolls back", async () => {
    fake.relayOpenError = new MacHostError(409, "socket-path-too-long", "the socket path is too long");
    await expect(host.start(req())).rejects.toMatchObject({ status: 409, code: "socket-path-too-long" });
    expect(existsSync(join(wtRoot, "web-2"))).toBe(false);
    expect(existsSync(join(sessionsDir, id))).toBe(false);
    expect(git(repo, "branch", "--list", "session/web-2").trim()).toBe("");
    expect(newSession()).toBeUndefined();
  });

  test("end closes the relay before removing the session dir", async () => {
    await host.start(req());
    relayCalls.length = 0;
    const dirThere: boolean[] = [];
    fake.relayAtClose = () => { dirThere.push(existsSync(join(sessionsDir, id))); };
    await host.end(id, { force: true, keepWorktree: false });
    expect(relayCalls).toEqual([["close", id]]);
    expect(dirThere).toEqual([true]);
    expect(existsSync(join(sessionsDir, id))).toBe(false);
  });

  test("end of a session with no session.json closes the relay before removing its dir", async () => {
    mkdirSync(join(sessionsDir, "dev-orphan-1"), { recursive: true });
    const dirThere: boolean[] = [];
    fake.relayAtClose = () => { dirThere.push(existsSync(join(sessionsDir, "dev-orphan-1"))); };
    await host.end("dev-orphan-1", { force: false, keepWorktree: false });
    expect(relayCalls).toEqual([["close", "dev-orphan-1"]]);
    expect(dirThere).toEqual([true]);
    expect(existsSync(join(sessionsDir, "dev-orphan-1"))).toBe(false);
  });

  test("SRV_AGENT_SOCK from devd's env is refused", async () => {
    await expect(host.start(req({ env: { SRV_AGENT_SOCK: "x" } }))).rejects.toMatchObject({ status: 400, code: "bad-request" });
    expect(relayCalls).toEqual([]);
  });

  test("restoreRelays opens every recorded session and names the ones it skips", () => {
    const put = (name: string, text: string | null) => {
      mkdirSync(join(sessionsDir, name), { recursive: true });
      if (text !== null) writeFileSync(join(sessionsDir, name, "session.json"), text);
    };
    put("dev-a", JSON.stringify({ devdUrl: "http://100.64.0.1:4300" }));
    put("dev-b", JSON.stringify({ id: "dev-b" }));
    put("dev-c", "{ not json");
    put("notes", JSON.stringify({ devdUrl: "http://100.64.0.1:4300" }));
    expect(host.restoreRelays()).toEqual({ opened: ["dev-a"], skipped: [
      { id: "dev-b", reason: "started before srv was available on the Mac: srv needs a new session" },
      { id: "dev-c", reason: expect.stringContaining("is unreadable") },
    ] });
    expect(relayCalls).toEqual([["open", "dev-a", "http://100.64.0.1:4300"]]);
  });

  test("restoreRelays names a session whose relay cannot open, and has nothing to do without a sessions dir", () => {
    expect(host.restoreRelays()).toEqual({ opened: [], skipped: [] });
    mkdirSync(join(sessionsDir, "dev-a"), { recursive: true });
    writeFileSync(join(sessionsDir, "dev-a", "session.json"), JSON.stringify({ devdUrl: "http://100.64.0.1:4300" }));
    fake.relayOpenError = new MacHostError(409, "socket-path-too-long", "the socket path is too long");
    expect(host.restoreRelays()).toEqual({ opened: [], skipped: [{ id: "dev-a", reason: "the socket path is too long" }] });
  });

  test("restoreRelays surfaces a sessions dir it cannot list instead of reading it as no sessions", () => {
    mkdirSync(join(sessionsDir, ".."), { recursive: true });
    writeFileSync(sessionsDir, "a file, not a directory");
    expect(() => host.restoreRelays()).toThrow(expect.objectContaining({ status: 500, code: "fs-failed", message: expect.stringContaining("could not be listed") }));
    expect(relayCalls).toEqual([]);
  });
});

// Claude asks "do you trust this folder?" once per profile and repo (it keys the answer by the repo's main worktree,
// also for a linked worktree) and waits on it in the Terminal tab; the owner picked the repo, so the start answers it.
const claudeJson = () => join(claudePool, "acc1", ".claude.json");

test("a Claude start marks the repo trusted in the profile's .claude.json and keeps everything else in it", async () => {
  writeFileSync(claudeJson(), JSON.stringify({ oauthAccount: { emailAddress: "a@example.com" }, projects: { "/other": { allowedTools: ["x"] }, [repo]: { lastCost: 1 } } }), { mode: 0o600 });
  await host.start(req());
  expect(JSON.parse(readFileSync(claudeJson(), "utf8"))).toEqual({ oauthAccount: { emailAddress: "a@example.com" },
    projects: { "/other": { allowedTools: ["x"] }, [repo]: { lastCost: 1, hasTrustDialogAccepted: true } } });
  expect(statSync(claudeJson()).mode & 0o777).toBe(0o600);
});

test("a profile without .claude.json gets one that marks the repo trusted", async () => {
  await host.start(req());
  expect(JSON.parse(readFileSync(claudeJson(), "utf8"))).toEqual({ projects: { [repo]: { hasTrustDialogAccepted: true } } });
});

test("an unreadable .claude.json refuses the start, is left as it is, and nothing is created", async () => {
  writeFileSync(claudeJson(), "{not json");
  await expect(host.start(req())).rejects.toMatchObject({ status: 500, code: "profile-unreadable" });
  expect(readFileSync(claudeJson(), "utf8")).toBe("{not json");
  expect(existsSync(join(wtRoot, "web-2"))).toBe(false);
  expect(newSession()).toBeUndefined();
});

test("Claude's own entry with the trust question still open is answered", async () => {
  writeFileSync(claudeJson(), JSON.stringify({ projects: { [repo]: { hasTrustDialogAccepted: false, allowedTools: [] } } }));
  await host.start(req());
  expect(JSON.parse(readFileSync(claudeJson(), "utf8")).projects[repo]).toEqual({ hasTrustDialogAccepted: true, allowedTools: [] });
});

test("a repo already trusted leaves the file as it is", async () => {
  const text = JSON.stringify({ projects: { [repo]: { hasTrustDialogAccepted: true } } });
  writeFileSync(claudeJson(), text);
  await host.start(req());
  expect(readFileSync(claudeJson(), "utf8")).toBe(text);
});

test("a linked .claude.json is written through the link, which stays a link", async () => {
  const shared = join(tmp, "shared-claude.json");
  writeFileSync(shared, JSON.stringify({ oauthAccount: {} }));
  symlinkSync(shared, claudeJson());
  await host.start(req());
  expect(lstatSync(claudeJson()).isSymbolicLink()).toBe(true);
  expect(JSON.parse(readFileSync(shared, "utf8"))).toEqual({ oauthAccount: {}, projects: { [repo]: { hasTrustDialogAccepted: true } } });
});

test("a .claude.json link that does not resolve, a null in it or a legacy .config.json refuses and replaces nothing", async () => {
  symlinkSync(join(tmp, "gone.json"), claudeJson());
  await expect(host.start(req())).rejects.toMatchObject({ status: 500, code: "profile-unreadable" });
  expect(lstatSync(claudeJson()).isSymbolicLink()).toBe(true);
  expect(existsSync(join(tmp, "gone.json"))).toBe(false);
  rmSync(claudeJson());

  for (const text of [JSON.stringify({ projects: null }), JSON.stringify({ projects: { [repo]: null } })]) {
    writeFileSync(claudeJson(), text);
    await expect(host.start(req())).rejects.toMatchObject({ status: 500, code: "profile-unreadable" });
    expect(readFileSync(claudeJson(), "utf8")).toBe(text);
  }
  rmSync(claudeJson());

  writeFileSync(join(claudePool, "acc1", ".config.json"), "{}");
  await expect(host.start(req())).rejects.toMatchObject({ status: 500, code: "profile-unreadable" });
  expect(existsSync(claudeJson())).toBe(false);
  expect(existsSync(join(wtRoot, "web-2"))).toBe(false);
});

test("a Codex start does not touch the Claude profile", async () => {
  await host.start(req({ agent: "codex", claude: undefined, codex: { configOverrides: [] } }));
  expect(existsSync(claudeJson())).toBe(false);
});

// Codex asks "do you trust the contents of this directory?" once per CODEX_HOME and repo, keyed by the repo's main
// worktree (also for a linked one), and waits on it in the Terminal tab; the owner picked the repo, so the start answers it.
const codexToml = () => join(codexPool, "acc1", "config.toml");
const codexReq = () => req({ agent: "codex", claude: undefined, codex: { configOverrides: [] } });
const trustedTable = (p: string) => `[projects."${p}"]\ntrust_level = "trusted"\n`;

test("a Codex start in a profile without config.toml creates one that marks the repo trusted", async () => {
  await host.start(codexReq());
  expect(readFileSync(codexToml(), "utf8")).toBe(trustedTable(repo));
  expect(statSync(codexToml()).mode & 0o777).toBe(0o600);
});

test("a Codex start keeps the rest of config.toml byte for byte and appends the repo's table", async () => {
  const text = 'model = "gpt-5" # mine\n\n[projects."/other"]\ntrust_level = "untrusted"\n\n[mcp_servers.plane]\ncommand = "uvx"';
  writeFileSync(codexToml(), text, { mode: 0o600 });
  await host.start(codexReq());
  expect(readFileSync(codexToml(), "utf8")).toBe(`${text}\n${trustedTable(repo)}`);
  expect(Bun.TOML.parse(readFileSync(codexToml(), "utf8"))).toEqual({ model: "gpt-5",
    projects: { "/other": { trust_level: "untrusted" }, [repo]: { trust_level: "trusted" } }, mcp_servers: { plane: { command: "uvx" } } });
});

test("a repo with any trust_level in config.toml leaves the file as it is: the owner's choice stays", async () => {
  // Codex 0.154 starts without its question on "untrusted" too; it only asks when the entry is missing.
  for (const level of ["trusted", "untrusted"]) {
    const text = `model = "gpt-5"\n[projects."${repo}"]\ntrust_level = "${level}"\n`;
    writeFileSync(codexToml(), text);
    await host.start(codexReq());
    expect(readFileSync(codexToml(), "utf8")).toBe(text);
    await host.end("dev-lnrt-web-2", { force: true, keepWorktree: false });
  }
});

test("a repo table without trust_level gets it in that table, also under a header with a trailing comment", async () => {
  writeFileSync(codexToml(), `[projects."${repo}"]\nnote = "x"\n\n[tui]\nx = 1\n`);
  await host.start(codexReq());
  expect(readFileSync(codexToml(), "utf8")).toBe(`[projects."${repo}"]\ntrust_level = "trusted"\nnote = "x"\n\n[tui]\nx = 1\n`);
  await host.end("dev-lnrt-web-2", { force: true, keepWorktree: false });

  writeFileSync(codexToml(), `[projects."${repo}"]  # mine\nnote = "x"\n`);
  await host.start(codexReq());
  expect(readFileSync(codexToml(), "utf8")).toBe(`[projects."${repo}"]  # mine\ntrust_level = "trusted"\nnote = "x"\n`);
});

test("a CRLF config.toml gets the mark with CRLF line ends", async () => {
  writeFileSync(codexToml(), 'model = "gpt-5"\r\n');
  await host.start(codexReq());
  expect(readFileSync(codexToml(), "utf8")).toBe(`model = "gpt-5"\r\n[projects."${repo}"]\r\ntrust_level = "trusted"\r\n`);
  await host.end("dev-lnrt-web-2", { force: true, keepWorktree: false });

  writeFileSync(codexToml(), `[projects."${repo}"]\r\nnote = "x"\r\n`);
  await host.start(codexReq());
  expect(readFileSync(codexToml(), "utf8")).toBe(`[projects."${repo}"]\r\ntrust_level = "trusted"\r\nnote = "x"\r\n`);
});

test("a config.toml ending in a comment without a newline gets the table on a line of its own", async () => {
  writeFileSync(codexToml(), 'model = "gpt-5" # mine');
  await host.start(codexReq());
  expect(readFileSync(codexToml(), "utf8")).toBe(`model = "gpt-5" # mine\n${trustedTable(repo)}`);
});

test("a config.toml that is unreadable, or that the mark cannot be added to safely, refuses the start and is left as it is", async () => {
  const cases: [string, RegExp][] = [
    ["model = = 1", /is unreadable: TOML Parse error/],
    ['projects = "x"', /is unreadable: its projects is not a table/],
    // An inline table: a [projects."…"] header after it is invalid.
    ['projects = { "/other" = { trust_level = "trusted" } }\n', /cannot be marked safely: the mark would make it invalid/],
    [`[projects]\n"${repo}" = { note = "x" }\n`, /cannot be marked safely: the header of its entry for .* is not in the form \[projects\."<path>"\]/],
    [`[ projects."${repo}" ]\nnote = "x"\n`, /cannot be marked safely: the header of its entry for .* is not in the form \[projects\."<path>"\]/],
    // The only line that looks like the repo's header is inside a string: the mark would land in that string.
    [`x = """\n[projects."${repo}"]\n"""\nprojects."${repo}".note = "y"\n`, /cannot be marked safely: the mark would change more than the repo's entry/],
    [`[projects]\n"${repo}" = "x"\n`, /is unreadable: its entry for .* is not a table/],
  ];
  for (const [text, message] of cases) {
    writeFileSync(codexToml(), text);
    await expect(host.start(codexReq())).rejects.toMatchObject({ status: 500, code: "profile-unreadable", message: expect.stringMatching(message) });
    expect(readFileSync(codexToml(), "utf8")).toBe(text);
  }
  expect(existsSync(join(wtRoot, "web-2"))).toBe(false);
  expect(newSession()).toBeUndefined();
});

test("a linked config.toml is written through the link, which stays a link", async () => {
  const shared = join(tmp, "shared-config.toml");
  writeFileSync(shared, 'model = "gpt-5"\n');
  symlinkSync(shared, codexToml());
  await host.start(codexReq());
  expect(lstatSync(codexToml()).isSymbolicLink()).toBe(true);
  expect(readFileSync(shared, "utf8")).toBe(`model = "gpt-5"\n${trustedTable(repo)}`);
});

test("a config.toml link that does not resolve refuses and replaces nothing", async () => {
  symlinkSync(join(tmp, "gone.toml"), codexToml());
  await expect(host.start(codexReq())).rejects.toMatchObject({ status: 500, code: "profile-unreadable" });
  expect(lstatSync(codexToml()).isSymbolicLink()).toBe(true);
  expect(existsSync(join(tmp, "gone.toml"))).toBe(false);
  expect(existsSync(join(wtRoot, "web-2"))).toBe(false);
});

test("a Claude start does not touch the Codex profile", async () => {
  await host.start(req());
  expect(existsSync(codexToml())).toBe(false);
});
