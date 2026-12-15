// A MacSessionHost over a real git repo with a fake tmux, for the listener's session tests (macSessions.test.ts,
// macSwitch.test.ts). `useMacHostFixture()` sets up a fresh tmp tree before each test; the exported bindings are live.
import { afterEach, beforeEach } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { MacStartRequest } from "../../../shared/macHost";
import { loadListenerConfig, type MacConfig } from "../../src/config";
import { realRunner, type MacHostError, type Runner } from "../../src/git";
import { MacSessionHost } from "../../src/macSessions";

type RunResult = Awaited<ReturnType<Runner>>;

export const repoRoot = resolve(import.meta.dir, "../../..");
export const launcher = join(repoRoot, "listener", "bin", "mac-agent-launch.sh");
export const tmuxBin = "/fake/tmux", claudeBin = "/fake/claude", codexBin = "/fake/codex", gitBin = "git";
export const SESSION_PATH = "/opt/homebrew/bin:/usr/bin:/bin";
const ENV = ["GIT_CONFIG_GLOBAL", "GIT_CONFIG_NOSYSTEM"];
const saved: Record<string, string | undefined> = {};

export let tmp: string, root: string, seed: string, origin: string, repo: string, wtRoot: string, sessionsDir: string, claudePool: string, codexPool: string;
export let cfg: MacConfig, host: MacSessionHost;
export let calls: string[][], callOpts: (Parameters<Runner>[1])[], tmuxCalls: string[][], tmuxSessions: Set<string>, relayCalls: string[][];
/** What the fakes do, reset before each test. `intercept`: answers a command before the fakes and git do (undefined
 *  passes it on); every command is recorded either way. */
export const fake: {
  tmuxFails: boolean; tmuxList: string | null; afterRun: ((cmd: string[]) => void) | null;
  intercept: ((cmd: string[], o: Parameters<Runner>[1]) => RunResult | undefined) | null;
  relayOpenError: MacHostError | null; relayAtClose: (() => void) | null;
} = { tmuxFails: false, tmuxList: "", afterRun: null, intercept: null, relayOpenError: null, relayAtClose: null };

export const git = (cwd: string, ...args: string[]) => {
  const r = Bun.spawnSync(["git", ...args], { cwd, env: process.env });
  if (r.exitCode !== 0) throw new Error(r.stderr.toString());
  return r.stdout.toString();
};

function fakeTmux(cmd: string[]): RunResult {
  const ok = { code: 0, stdout: "", stderr: "" };
  const target = () => cmd[cmd.indexOf("-t") + 1]!.replace(/^=/, "");
  switch (cmd[4]) {
    case "has-session": return tmuxSessions.has(target()) ? ok : { code: 1, stdout: "", stderr: `can't find session: ${target()}\n` };
    case "new-session":
      if (fake.tmuxFails) return { code: 1, stdout: "", stderr: "create window failed\n" };
      tmuxSessions.add(cmd[cmd.indexOf("-s") + 1]!);
      return ok;
    case "kill-session": tmuxSessions.delete(target()); return ok;
    case "send-keys": return ok;
    case "list-sessions":
      return fake.tmuxList === null ? { code: 1, stdout: "", stderr: "no server running on /private/tmp/tmux-501/devbox\n" } : { ...ok, stdout: fake.tmuxList };
  }
  throw new Error(`unexpected tmux call: ${cmd.join(" ")}`);
}

export const run: Runner = async (cmd, o) => {
  calls.push(cmd); callOpts.push(o);
  if (cmd[0] === tmuxBin) tmuxCalls.push(cmd);
  const answer = fake.intercept?.(cmd, o);
  if (answer) return answer;
  if (cmd[0] === tmuxBin) return fakeTmux(cmd);
  if (cmd[0] === codexBin || cmd[0] === claudeBin || cmd[0] === "/bin/zsh") throw new Error(`must not run in tests: ${cmd.join(" ")}`);
  const r = await realRunner(cmd, o);
  fake.afterRun?.(cmd);
  return r;
};

export const relay = {
  open: (id: string, devdUrl: string) => { relayCalls.push(["open", id, devdUrl]); if (fake.relayOpenError) throw fake.relayOpenError; },
  close: (id: string) => { relayCalls.push(["close", id]); fake.relayAtClose?.(); },
  sockPath: (id: string) => join(sessionsDir, id, "ssh-agent.sock"),
};

export const makeHost = (over: Partial<ConstructorParameters<typeof MacSessionHost>[0]> = {}) =>
  new MacSessionHost({ cfg, run, repoRoot, now: () => new Date("2026-12-14T12:00:00Z"), sessionPath: async () => SESSION_PATH, relay, ...over });

export function useMacHostFixture(): void {
  beforeEach(() => {
    tmp = realpathSync(mkdtempSync(join(tmpdir(), "mac-sess-")));
    writeFileSync(join(tmp, "gitconfig"), "[user]\n\tname = T\n\temail = t@example.com\n[init]\n\tdefaultBranch = main\n");
    for (const k of ENV) saved[k] = process.env[k];
    process.env.GIT_CONFIG_GLOBAL = join(tmp, "gitconfig");
    process.env.GIT_CONFIG_NOSYSTEM = "1";
    root = join(tmp, "root"); mkdirSync(root);
    seed = join(tmp, "seed"); mkdirSync(seed);
    git(seed, "init", "-q"); git(seed, "commit", "-q", "--allow-empty", "-m", "one");
    origin = join(tmp, "origin.git");
    git(tmp, "clone", "-q", "--bare", seed, origin);
    repo = join(root, "web");
    git(tmp, "clone", "-q", origin, repo);
    wtRoot = join(root, ".devbox-worktrees");
    sessionsDir = join(tmp, "home", ".devbox", "sessions");
    claudePool = join(tmp, "claude-pool"); mkdirSync(join(claudePool, "acc1"), { recursive: true });
    codexPool = join(tmp, "codex-pool"); mkdirSync(join(codexPool, "acc1"), { recursive: true });
    writeFileSync(join(codexPool, "acc1", "auth.json"), '{"tokens":{}}');
    cfg = loadListenerConfig({ DEVBOX_LISTENER_TOKEN: "t" }, "/nonexistent", join(tmp, "home")).mac;
    Object.assign(cfg, { projectRoots: [root], worktreeRoot: wtRoot, sessionsDir, claudePoolDir: claudePool, codexPoolDir: codexPool,
      tmuxBin, claudeBin, codexBin, gitBin });
    calls = []; callOpts = []; tmuxCalls = []; relayCalls = [];
    tmuxSessions = new Set();
    Object.assign(fake, { tmuxFails: false, tmuxList: "", afterRun: null, intercept: null, relayOpenError: null, relayAtClose: null });
    host = makeHost();
  });
  afterEach(() => {
    for (const k of ENV) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
    rmSync(tmp, { recursive: true, force: true });
  });
}

export const req = (o: Partial<MacStartRequest> = {}): MacStartRequest => ({
  id: "dev-lnrt-web-2", repoPath: repo, worktreeName: "web-2", branch: "session/web-2", agent: "claude", accountId: "acc1",
  secret: "s".repeat(64), devdUrl: "http://100.64.0.1:4300", env: { OTEL_RESOURCE_ATTRIBUTES: "devbox.session.id=dev-lnrt-web-2,devbox.host=mac" },
  claude: { mcpConfig: '{"mcpServers":{}}', denyTools: [] }, ...o,
});

// new-session flags are pairs except -d; the command starts at the first word that is not a flag.
export function parseNewSession(t: string[]) {
  const env: Record<string, string> = {};
  let i = t.indexOf("new-session") + 1;
  while (i < t.length && t[i]!.startsWith("-")) {
    if (t[i] === "-d") { i++; continue; }
    if (t[i] === "-e") { const kv = t[i + 1]!; env[kv.slice(0, kv.indexOf("="))] = kv.slice(kv.indexOf("=") + 1); }
    i += 2;
  }
  return { env, command: t.slice(i) };
}
export const envOf = (t: string[]) => parseNewSession(t).env;
export const commandOf = (t: string[]) => parseNewSession(t).command;
export const newSession = () => tmuxCalls.find((c) => c.includes("new-session"));
