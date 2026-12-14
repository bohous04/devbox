import { lstatSync, mkdirSync, realpathSync, readdirSync, rmSync, statSync } from "node:fs";
import { join, resolve, sep } from "node:path";
import type { MacProject, MacProjectsList } from "../../shared/macHost";
import type { MacConfig } from "./config";
import { MacHostError, type Runner } from "./git";

export const SAFE_NAME = /^[A-Za-z0-9._-]+$/;

const isSafeName = (n: string) => SAFE_NAME.test(n) && n !== "." && n !== ".." && !n.startsWith(".");
const git = (cfg: MacConfig, ...args: string[]) => [cfg.gitBin, ...args];

function realRoot(root: string): string {
  try { return realpathSync(root); }
  catch { throw new MacHostError(409, "no-project-root", `the project root ${root} does not exist on the Mac`); }
}

async function originOf(cfg: MacConfig, run: Runner, dir: string): Promise<string | null> {
  const r = await run(git(cfg, "remote", "get-url", "origin"), { cwd: dir });
  return r.code === 0 ? r.stdout.trim() : null;
}

// A top-level folder counts as a project only when it is the root of its own repo; a linked
// worktree has a `.git` file and would otherwise show up as a duplicate project.
async function repoKind(cfg: MacConfig, run: Runner, dir: string): Promise<"repo" | "worktree" | "none"> {
  const r = await run(git(cfg, "rev-parse", "--show-toplevel", "--git-dir", "--git-common-dir"), { cwd: dir });
  if (r.code !== 0) return "none";
  const [top, gitDir, common] = r.stdout.trim().split("\n");
  if (!top || !gitDir || !common) return "none";
  try {
    if (realpathSync(top) !== dir) return "none";
    return realpathSync(resolve(dir, gitDir)) === realpathSync(resolve(dir, common)) ? "repo" : "worktree";
  } catch { return "none"; }
}

export async function listProjects(cfg: MacConfig, run: Runner): Promise<MacProjectsList> {
  const projects: MacProject[] = [];
  const skipped: MacProjectsList["skipped"] = [];
  const roots: string[] = [];
  for (const configured of cfg.projectRoots) {
    const root = realRoot(configured);
    roots.push(root);
    for (const name of readdirSync(root).sort()) {
      if (name.startsWith(".")) continue;
      const path = join(root, name);
      let real: string;
      try {
        if (!statSync(path).isDirectory()) continue;
        real = realpathSync(path);
      } catch { continue; } // dangling symlink
      if (!isSafeName(name)) {
        skipped.push({ path, reason: "the folder name is not a safe session name (letters, digits, . _ -)" });
        continue;
      }
      if (lstatSync(path).isSymbolicLink() && !real.startsWith(root + sep)) {
        skipped.push({ path, reason: "a symlink to outside the project root" });
        continue;
      }
      const kind = await repoKind(cfg, run, real);
      if (kind === "worktree") { skipped.push({ path, reason: "a linked worktree" }); continue; }
      if (kind === "none") continue;
      projects.push({ name, path, origin: await originOf(cfg, run, real) });
    }
  }
  return { roots, projects, skipped };
}

function checkName(name: string): void {
  if (!isSafeName(name)) throw new MacHostError(400, "bad-request", `"${name}" is not a safe project name (letters, digits, . _ -, no leading dot)`);
}

export async function createProject(cfg: MacConfig, run: Runner, name: string): Promise<MacProject> {
  checkName(name);
  const root = realRoot(cfg.projectRoots[0]!);
  const path = join(root, name);
  try { lstatSync(path); throw new MacHostError(409, "exists", `${path} already exists`); }
  catch (e) { if (e instanceof MacHostError) throw e; }
  mkdirSync(path);
  try {
    const init = await run(git(cfg, "init", "-q"), { cwd: path });
    if (init.code !== 0) throw new MacHostError(500, "git-failed", `git init failed: ${init.stderr.trim()}`);
    // useConfigOnly: never let git guess an identity from the hostname.
    const commit = await run(git(cfg, "-c", "user.useConfigOnly=true", "commit", "-q", "--allow-empty", "-m", "Initial commit"), { cwd: path });
    if (commit.code !== 0) {
      if (/tell me who you are|auto-detect|Author identity unknown/i.test(commit.stderr)) {
        throw new MacHostError(409, "git-identity", "git has no identity on the Mac: set user.name and user.email (git config --global)");
      }
      throw new MacHostError(500, "git-failed", `git commit failed: ${commit.stderr.trim()}`);
    }
  } catch (e) {
    rmSync(path, { recursive: true, force: true });
    throw e;
  }
  return { name, path, origin: null };
}

// host + path of a remote, so ssh and https forms of one repo compare equal.
function remoteKey(u: string): string {
  let host = "";
  let path = u.trim();
  const scp = path.match(/^[^@/\s]+@([^:/]+):(.*)$/);
  if (scp) { host = scp[1]!; path = scp[2]!; }
  else if (/^[a-z][a-z0-9+.-]*:\/\//i.test(path)) {
    const p = new URL(path);
    host = p.hostname; path = p.pathname;
  }
  return host.toLowerCase() + "/" + path.replace(/^\/+/, "").replace(/\/+$/, "").replace(/\.git$/, "");
}

export function sameRemote(a: string, b: string): boolean {
  return remoteKey(a) === remoteKey(b);
}

const cloning = new Map<string, Promise<{ path: string; cloned: boolean }>>();

export async function ensureClone(cfg: MacConfig, run: Runner, repo: string, cloneUrl: string): Promise<{ path: string; cloned: boolean }> {
  checkName(repo);
  const path = join(realRoot(cfg.projectRoots[0]!), repo);
  const running = cloning.get(path);
  if (running) return running;
  const p = doEnsureClone(cfg, run, path, cloneUrl).finally(() => cloning.delete(path));
  cloning.set(path, p);
  return p;
}

async function doEnsureClone(cfg: MacConfig, run: Runner, path: string, cloneUrl: string) {
  let exists = true;
  try { lstatSync(path); } catch { exists = false; }
  if (exists) {
    const origin = await originOf(cfg, run, path);
    if (origin === null || !sameRemote(origin, cloneUrl)) {
      throw new MacHostError(409, "origin-mismatch", `${path} exists but its origin is ${origin ?? "missing"}, not ${cloneUrl}`);
    }
    return { path, cloned: false };
  }
  // The owner's own git credentials do the clone; a prompt would hang the request, so refuse instead.
  const r = await run(git(cfg, "clone", "--", cloneUrl, path), { env: { GIT_TERMINAL_PROMPT: "0" } });
  if (r.code !== 0) {
    rmSync(path, { recursive: true, force: true });
    throw new MacHostError(502, "clone-failed", `git clone ${cloneUrl} failed: ${r.stderr.trim()}`);
  }
  return { path, cloned: true };
}
