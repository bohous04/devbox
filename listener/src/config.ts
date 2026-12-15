import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";

export interface Mapping { from: string; to: string }
export interface MacConfig {
  projectRoots: string[];
  worktreeRoot: string;
  sessionsDir: string;
  claudePoolDir: string;
  claudeProjectsDir: string;
  codexPoolDir: string;
  tmuxBin: string;
  tmuxSocket: string;
  claudeBin: string;
  codexBin: string;
  gitBin: string;
  psBin: string;
  lsofBin: string;
  pythonBin: string;
  claudeSettingsBase: string;
  disabledPlugins: string[];
  sessionPath?: string; // absent = read from the login shell at start
}
export interface ListenerConfig { token: string; host: string; port: number; mappings: Mapping[]; dashboardUrl?: string; mac: MacConfig }
export class ListenerConfigError extends Error {}

const DEFAULT_PATH = join(homedir(), ".config", "devbox-listener", "config.json");
const DEFAULT_MAPPINGS: Mapping[] = [{ from: "/srv/dev", to: "/Volumes/dev" }];

function macDefaults(home: string): MacConfig {
  return {
    projectRoots: [join(home, "My-Repositories")],
    worktreeRoot: join(home, "My-Repositories", ".devbox-worktrees"),
    sessionsDir: join(home, ".devbox", "sessions"),
    claudePoolDir: join(home, ".claude-pool", "accounts"),
    claudeProjectsDir: join(home, ".claude", "projects"),
    codexPoolDir: join(home, ".codex-pool", "accounts"),
    tmuxBin: "/opt/homebrew/bin/tmux",
    tmuxSocket: "devbox",
    claudeBin: "/opt/homebrew/bin/claude",
    codexBin: "/opt/homebrew/bin/codex",
    gitBin: "/usr/bin/git",
    psBin: "/bin/ps",
    lsofBin: "/usr/sbin/lsof",
    pythonBin: "/usr/bin/python3",
    claudeSettingsBase: join(home, ".claude", "settings.json"),
    disabledPlugins: ["warp@claude-code-warp"],
  };
}

const PATH_FIELDS = ["worktreeRoot", "sessionsDir", "claudePoolDir", "claudeProjectsDir", "codexPoolDir", "tmuxBin", "claudeBin", "codexBin", "gitBin", "psBin", "lsofBin", "pythonBin", "claudeSettingsBase"] as const;

function validateMac(m: MacConfig): MacConfig {
  const bad = (what: string) => new ListenerConfigError(`Invalid mac config: ${what}`);
  const isAbs = (v: unknown) => typeof v === "string" && isAbsolute(v);
  if (!Array.isArray(m.projectRoots) || m.projectRoots.length === 0 || !m.projectRoots.every(isAbs)) {
    throw bad("projectRoots must be a non-empty array of absolute paths");
  }
  for (const f of PATH_FIELDS) if (!isAbs(m[f])) throw bad(`${f} must be an absolute path`);
  if (typeof m.tmuxSocket !== "string" || !m.tmuxSocket) throw bad("tmuxSocket must be a non-empty string");
  if (!Array.isArray(m.disabledPlugins) || !m.disabledPlugins.every((x) => typeof x === "string")) throw bad("disabledPlugins must be an array of strings");
  if (m.sessionPath !== undefined && typeof m.sessionPath !== "string") throw bad("sessionPath must be a string");
  return m;
}

export function loadListenerConfig(
  env: Record<string, string | undefined> = process.env,
  filePath: string = DEFAULT_PATH,
  home: string = homedir(),
): ListenerConfig {
  let file: Partial<ListenerConfig> = {};
  if (existsSync(filePath)) {
    try { file = JSON.parse(readFileSync(filePath, "utf8")) as Partial<ListenerConfig>; }
    catch { throw new ListenerConfigError(`Corrupt config: ${filePath}`); }
  }
  const token = env.DEVBOX_LISTENER_TOKEN || file.token;
  if (!token) throw new ListenerConfigError("Missing token — set DEVBOX_LISTENER_TOKEN or token in the config (fail closed).");
  const port = Number(env.DEVBOX_LISTENER_PORT || file.port || 7777);
  if (!Number.isInteger(port) || port <= 0 || port > 65535) {
    throw new ListenerConfigError(`Invalid port: ${env.DEVBOX_LISTENER_PORT || file.port}`);
  }
  return {
    token,
    host: env.DEVBOX_LISTENER_HOST || file.host || "127.0.0.1",
    port,
    mappings: Array.isArray(file.mappings) ? file.mappings : DEFAULT_MAPPINGS,
    dashboardUrl: env.DEVBOX_DASHBOARD_URL || file.dashboardUrl || undefined,
    mac: validateMac({ ...macDefaults(home), ...file.mac }),
  };
}
