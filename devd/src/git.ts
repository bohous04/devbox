import { chownSync, closeSync, constants as fsConstants, existsSync, fchownSync, fstatSync, openSync, lstatSync, rmdirSync, type Stats, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { type DirHandle, withDir, writeFileAt } from "./noFollowFs";
import { basename, dirname, join } from "node:path";
import { redactArgv, run, timeoutFor, type RunResult } from "./proc";
import { AGENT_UID } from "./safeGit";

// Network git subcommands get a longer cap (cloning a large repo takes minutes).
const NET = new Set(["clone", "fetch", "pull", "push", "ls-remote"]);
function groupFor(cmd: string[]): "GIT_NET" | "LOCAL" {
  const sub = cmd[0] === "git" ? cmd.find((a, i) => i > 0 && !a.startsWith("-") && cmd[i - 1] !== "-c" && cmd[i - 1] !== "-C") : undefined;
  return sub && NET.has(sub) ? "GIT_NET" : "LOCAL";
}

// A timeout is an error, not a state: a nonzero code with text is returned, so today's
// `if (r.code !== 0) throw new Error(\`… failed: ${r.stderr}\`)` at the callers
// carries the cause forward unchanged.
export async function shWith(cwd: string, authEnv: Record<string, string>, ...cmd: string[]): Promise<RunResult> {
  const group = groupFor(cmd);
  const ms = timeoutFor(group);
  const r = await run(cmd, { cwd, env: Object.keys(authEnv).length ? authEnv : undefined, timeoutMs: ms });
  // redactArgv: the clone URL may carry a token in userinfo (`https://user:tok@host/…`) and
  // this message ends up persisted in the DB (clone job → results[].error), not only in the log
  // — masking it only in the slow-subprocess warning in proc.ts is not enough.
  return r.timedOut ? { ...r, code: 124, stderr: `${redactArgv(cmd).join(" ")} timed out after ${Math.round(ms / 1000)} s` } : r;
}

export async function sh(cwd: string, ...cmd: string[]): Promise<RunResult> {
  return shWith(cwd, {}, ...cmd);
}

/**
 * Git config env for authenticating clone/fetch against a private Gitea instance.
 *
 * devd runs on the host (root) and its git — unlike the container's — has NO
 * gitea credential helper: `image/git-credential-devbox` exists only in the image. Otherwise the token
 * is used only for the Gitea API (listing repos). Without these env vars,
 * `git clone` of a private gitea repo would fail non-interactively with
 * "could not read Username" (exactly the error on the Cloning page).
 *
 * Gitea git-over-HTTP accepts Basic auth username=devbox / password=token (same
 * pattern as git-credential-devbox). We inject the header via GIT_CONFIG_*
 * (not `-c`) so that the token does not appear in argv (ps), and we scope it to the instance's
 * origin so it does not leak on a possible HTTP redirect to another host. The token is not
 * persisted anywhere — not even into the .git/config of the resulting clone.
 *
 * SECURITY (accepted risk): the token travels over the transport of the given instance URL. If the
 * instance is `http://` (not https), Basic auth — and with it the token — travels in plaintext.
 * Acceptable only on the tailnet / a private network; the real fix is HTTPS on Gitea, which
 * is an infra matter, not this code's. Scoping to the origin at least guarantees that we do not send
 * the token anywhere other than that one configured instance.
 */
export function giteaAuthEnv(url: string, token: string | undefined): Record<string, string> {
  if (!token) return {};
  let base: string;
  try { const u = new URL(url); base = `${u.protocol}//${u.host}/`; }
  catch { return {}; } // unparseable URL → better without auth than throwing
  return basicAuthEnv(base, "devbox", token);
}

/** The same for github.com. Host git runs as the agent uid with no global config (safeGit.ts
 *  layer 4), so root's gh credential helper is out of reach; devd reads the token from gh itself and
 *  hands it to that one network call. */
export function githubAuthEnv(token: string | undefined): Record<string, string> {
  return token ? basicAuthEnv("https://github.com/", "x-access-token", token) : {};
}

/** An SSH remote (`ssh://…`, `git+ssh://…` or scp-form `host:path`). Host git runs as the agent
 *  uid without root's keys, so such a remote is an explicit error, never a root fallback. */
export function sshRemote(url: string): boolean {
  if (/^(ssh|git\+ssh|ssh\+git):\/\//.test(url)) return true;
  return !url.includes("://") && /^[^/:]+:/.test(url);
}

function basicAuthEnv(base: string, user: string, token: string): Record<string, string> {
  const b64 = Buffer.from(`${user}:${token}`).toString("base64");
  return {
    GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_KEY_0: `http.${base}.extraHeader`,
    GIT_CONFIG_VALUE_0: `Authorization: Basic ${b64}`,
  };
}

/** Where the clone is right now — from `git clone --progress` (see parseCloneProgress). */
export interface CloneProgress { phase: string; percent: number; detail?: string }

// A git progress line: "Receiving objects:  45% (90888/201972), 3.21 GiB | 30.12 MiB/s",
// at the end of a phase additionally ", done.". `remote: ` marks phases counted by the server.
const PROGRESS_LINE = /^(?:remote: )?(Enumerating objects|Counting objects|Compressing objects|Receiving objects|Resolving deltas|Updating files|Checking out files):\s+(\d+)%(?: \(\d+\/\d+\))?(?:, (?!done\.)(.+?))?(?:, done\.)?\s*$/;

export function parseProgressLine(line: string): CloneProgress | null {
  const m = PROGRESS_LINE.exec(line.trim());
  if (!m) return null;
  return { phase: m[1]!, percent: Number(m[2]), ...(m[3] ? { detail: m[3] } : {}) };
}

/** Sink for stderr: git rewrites the line via `\r` and chunks from the pipe can split a line
 *  — an unfinished tail is therefore held until the next chunk. */
export function cloneProgressSink(onProgress: (p: CloneProgress) => void): (chunk: string) => void {
  let rest = "";
  return (chunk) => {
    const parts = (rest + chunk).split(/[\r\n]/);
    rest = parts.pop() ?? "";
    let last: CloneProgress | null = null;
    for (const line of parts) last = parseProgressLine(line) ?? last;
    if (last) onProgress(last);
  };
}

// With `--progress` stderr is full of rewritten progress lines — only the rest belongs in the
// error message (it ends up in the DB and in the CLI).
function withoutProgress(stderr: string): string {
  return stderr.split(/[\r\n]/).filter((l) => l.trim() && !parseProgressLine(l)).join("\n").trim();
}

export async function cloneRepo(url: string, dest: string, authEnv: Record<string, string> = {}, onProgress?: (p: CloneProgress) => void): Promise<void> {
  return gitClone([], url, dest, authEnv, "git clone", onProgress);
}

// Clones into `<dest>.partial` and renames the finished clone to `dest` only at the end. Callers
// decide "clone?" by existsSync(dest) — an interrupted clone (timeout, devd restart)
// would otherwise leave a half-downloaded repo that the next open would take as finished.
async function gitClone(args: string[], url: string, dest: string, authEnv: Record<string, string>, label: string, onProgress?: (p: CloneProgress) => void): Promise<void> {
  const partial = `${dest}.partial`;
  rmSync(partial, { recursive: true, force: true }); // leftover from an earlier interruption
  agentOwnedDir(partial);
  const cmd = ["git", "clone", ...args, ...(onProgress ? ["--progress"] : []), "--", url, partial];
  const ms = timeoutFor("GIT_CLONE");
  const r = await run(cmd, {
    // The clone's own parent, not devd's cwd (its checkout, a trusted root for safeGit).
    cwd: dirname(partial),
    env: Object.keys(authEnv).length ? authEnv : undefined,
    timeoutMs: ms,
    onStderr: onProgress ? cloneProgressSink(onProgress) : undefined,
  });
  if (r.code !== 0 || r.timedOut) {
    rmSync(partial, { recursive: true, force: true });
    // redactArgv: the URL may carry a token in userinfo and the message ends up in the DB (see shWith).
    const why = r.timedOut ? `${redactArgv(cmd).join(" ")} timed out after ${Math.round(ms / 1000)} s` : withoutProgress(r.stderr);
    throw new Error(`${label} failed: ${why}`);
  }
  renameSync(partial, dest);
}

/** An empty directory for host git running as the agent uid (safeGit.ts layer 4) to fill: its
 *  parent is root-owned, so that git could not create it itself. Clone and `worktree add` accept an
 *  existing empty directory. A no-op chown when devd is not root (then git runs as devd anyway). */
export function agentOwnedDir(path: string, uid: number = process.getuid?.() ?? -1): void {
  mkdirSync(dirname(path), { recursive: true });
  mkdirSync(path);
  if (uid === 0) chownSync(path, AGENT_UID, AGENT_UID);
}

export async function cloneRepoAsync(url: string, dest: string, authEnv: Record<string, string> = {}): Promise<void> {
  return gitClone([], url, dest, authEnv, "git clone");
}

/** A clone without a working directory. It has no branch checked out, so every
 *  worktree can take any of them — including the default one. */
export async function cloneBare(url: string, dest: string, authEnv: Record<string, string> = {}, onProgress?: (p: CloneProgress) => void): Promise<void> {
  return gitClone(["--bare"], url, dest, authEnv, "git clone --bare", onProgress);
}

export async function fetchAllAsync(dir: string, authEnv: Record<string, string> = {}): Promise<void> {
  // devd runs as root over workspaces owned by uid 1000 → without safe.directory
  // git would stop at "detected dubious ownership" (see collectGitStats).
  const r = await shWith(dir, authEnv, "git", "-c", `safe.directory=${dir}`, "fetch", "--all");
  if (r.code !== 0) throw new Error("git fetch failed");
}

export type PullResult =
  | { status: "clean" }
  | { status: "conflict"; files: string[] }
  | { status: "error"; message: string };

// Parallel checkout: a full checkout of a 9.6 GB / 124k-file tree took 30 s single-threaded and
// 11 s with 8 workers (measured on the VPS, 1 Nov 2026). Not "all cores" — sessions share the host.
export const PARALLEL_CHECKOUT = ["-c", "checkout.workers=8"];

/** Refreshes `origin/*` in a bare clone before a new worktree is cut from it. A failure is not fatal:
 *  the session starts from the last fetched state and the pull reports the problem as before. */
export async function fetchBare(bare: string, authEnv: Record<string, string> = {}): Promise<void> {
  const r = await shWith(bare, authEnv, "git", "-C", bare, "-c", `safe.directory=${bare}`, "fetch", "--quiet", "origin");
  if (r.code !== 0) console.error(`git fetch in ${bare} failed: ${r.stderr.trim()}`);
}

/** Locks a session's worktree registration against `git worktree prune`. A prune — devd's own in
 *  addWorktree, a manual one on the host, or an agent's inside a container, where the host path in
 *  `gitdir` does not exist — otherwise deletes a LIVE session's registration: git in it then says
 *  "not a git repository" until someone rebuilds HEAD and the index by hand (1 Nov 2026: six
 *  sessions of one repo, four of them broken for days). The marker is the file git itself writes
 *  for `git worktree lock`; written directly because `worktree lock <path>` cannot find a
 *  registration whose gitdir holds the container path. */
export function lockWorktree(bare: string, dest: string): void {
  // The bare clone is agent-writable (mounted rw, chowned to uid 1000) and devd runs as root:
  // no symlink below `bare` is followed (noFollowFs.ts).
  try {
    withDir(bare, ["worktrees", basename(dest)], false, (d) => {
      try { writeFileAt(d, "locked", "devbox session (container path /workspace)\n", { mode: 0o644 }); }
      catch (e) { if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e; } // already locked
    });
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return; // no registration to lock
    console.error(`locking worktree ${dest} failed:`, e);
  }
}

export async function pullWithRebase(dir: string, authEnv: Record<string, string> = {}): Promise<PullResult> {
  // safe.directory: devd runs as root, but the workspace is owned by the container user
  // (uid 1000). Without it git refuses with "detected dubious ownership" (exit 128) and
  // the pull would silently fail → the session would run on old code.
  // authEnv: host git has no gitea credential helper → without it a pull of a private
  // gitea repo right after cloning would end with an auth error (see giteaAuthEnv). Only pull
  // touches the network; the local diff needs no auth.
  const safe = ["-c", `safe.directory=${dir}`];
  const r = await shWith(dir, authEnv, "git", ...safe, ...PARALLEL_CHECKOUT, "pull", "--rebase", "--autostash");
  if (r.code === 0) return { status: "clean" };
  const unmerged = await sh(dir, "git", ...safe, "diff", "--name-only", "--diff-filter=U");
  const files = unmerged.stdout.split("\n").map((l) => l.trim()).filter(Boolean);
  if (files.length > 0) return { status: "conflict", files };
  return { status: "error", message: (r.stderr || r.stdout).trim() };
}

/** Brings a bare clone up to what an ordinary clone has: tracking refs (`origin/*`) and the upstream
 *  of the default branch. `git clone --bare` sets NEITHER (no fetch refspec, no
 *  `branch.<b>.merge`) and without them the session would silently lose a piece of ordinary git compared to today:
 *  `git push` ends with "current branch has no upstream branch" and `@{u}` does not exist, so the
 *  dashboard reports zero unpushed commits. Both verified by experiment.
 *
 *  Failure is non-critical: a session without tracking refs is still usable, a session without
 *  a working directory is not. */
export async function trackRemote(bare: string, authEnv: Record<string, string> = {}): Promise<void> {
  const safe = ["-c", `safe.directory=${bare}`];
  await sh(bare, "git", ...safe, "config", "remote.origin.fetch", "+refs/heads/*:refs/remotes/origin/*");
  const fetched = await shWith(bare, authEnv, "git", "-C", bare, ...safe, "fetch", "origin");
  if (fetched.code !== 0) {
    console.error(`git fetch in ${bare} failed: ${fetched.stderr.trim()}`);
    return;
  }
  const head = await defaultBranch(bare);
  // An empty repo has nothing to track — the tracking ref appears only with the first push. It is not
  // an error, so it is not even reported.
  if ((await sh(bare, "git", ...safe, "rev-parse", "--verify", "--quiet", `refs/remotes/origin/${head}`)).code === 0) {
    await setUpstream(bare, head, head);
  }
  // `git clone --bare` copies ALL remote heads straight into `refs/heads/*`, but
  // the refspec set above then fills only `refs/remotes/origin/*` — so those local heads are
  // never updated by anyone again. An ordinary clone has only the default branch locally, so
  // `git checkout feature/x` does DWIM from a fresh `origin/feature/x`; here git would find
  // the LOCAL branch of the same name and silently land on the commit from clone time. The older the clone, the
  // older the code, and nothing would warn about it.
  //
  // Deleting is safe ONLY because of WHEN this is called: both calls (`open()` in sessions.ts
  // and the clone queue in clone.ts) sit inside the "bare clone does not exist yet" branch, right
  // after `cloneBare`. So it runs exactly once for a given repo and no
  // `session/<repo>-<n>` branch exists at that moment yet.
  // DO NOT GENERALIZE to "call this on every open" — that would delete
  // a session's work in progress.
  const frozen = (await sh(bare, "git", ...safe, "for-each-ref", "--format=%(refname:short)", "refs/heads/"))
    .stdout.split("\n").map((l) => l.trim()).filter((b) => b && b !== head);
  if (frozen.length) {
    // The default branch is protected ONLY by the `b !== head` filter one line above. In a bare repo git
    // does not protect it itself — `branch -D` on the branch HEAD points to succeeds there (unlike in a
    // non-bare repo). The filter is therefore not redundant: without it every clone would leave
    // a bare clone without a single local branch and the first session of every repo would get an empty
    // orphan workspace.
    const r = await sh(bare, "git", ...safe, "branch", "-D", ...frozen);
    // Non-critical, like the rest of this function: a session with uncleaned branches is still
    // usable, a session without a working directory is not.
    if (r.code !== 0) console.error(`cleanup of stale branches in ${bare} failed: ${r.stderr.trim()}`);
  }
}

/** Branch upstream to `origin/<remoteBranch>`. Failure is only logged: a session without
 *  an upstream is still usable, a session without a working directory is not. */
export async function setUpstream(bare: string, branch: string, remoteBranch: string): Promise<void> {
  const r = await sh(bare, "git", "-c", `safe.directory=${bare}`, "branch", `--set-upstream-to=origin/${remoteBranch}`, branch);
  if (r.code !== 0) console.error(`upstream for ${branch} not set: ${r.stderr.trim()}`);
}

/** Default branch of the bare clone — what its HEAD points to (`git clone` sets it
 *  according to the remote). The first session must check it out BY NAME: `worktree add … HEAD`
 *  would give a detached head, i.e. a session whose commits belong nowhere.
 *
 *  Without a symref (broken clone) we fall back to "main". It is a guess, not a solution: when the repo has no
 *  `main`, `addWorktree` evaluates the branch as unborn and the session gets an empty
 *  orphan branch over a non-empty repo — i.e. a workspace without files that looks like an empty
 *  repo. That is why it at least does not happen silently. */
export async function defaultBranch(bare: string): Promise<string> {
  const r = await sh(bare, "git", "-c", `safe.directory=${bare}`, "symbolic-ref", "--short", "HEAD");
  const name = r.stdout.trim();
  if (!name) console.error(`could not read HEAD in ${bare} (${r.stderr.trim() || "empty symref"}), using "main"`);
  return name || "main";
}

/** Is git alive in the working tree `dir`? The mere existence of `.git` is NOT ENOUGH: it is a file
 *  with a path into the bare clone (`gitdir: <bare>/worktrees/<id>`) and that registration may be gone
 *  (see repairWorktrees). Such a directory looks like a repo on disk, but EVERY git command
 *  in it ends with "not a git repository" — in the container this makes the entrypoint fail over and over. */
export async function worktreeHealthy(dir: string): Promise<boolean> {
  return (await sh(dir, "git", "-c", `safe.directory=${dir}`, "rev-parse", "--git-dir")).code === 0;
}

/** Branch the worktree sits on; null when git in it is dead or HEAD is detached. */
export async function worktreeBranch(dir: string): Promise<string | null> {
  const r = await sh(dir, "git", "-c", `safe.directory=${dir}`, "symbolic-ref", "--quiet", "--short", "HEAD");
  return r.code === 0 && r.stdout.trim() ? r.stdout.trim() : null;
}

/** Worktrees that agents created INSIDE a session (`/workspace/.worktrees/<x>`): git records them with
 *  the container path, which prune on the host judges dead. Each such registration is matched to the
 *  session directory that really holds it — the candidate's `.git` must point back at the same
 *  registration, so a stray `/workspace` path never adopts a worktree of another session. */
function nestedWorktrees(bare: string, sessions: string[]): string[] {
  const root = join(bare, "worktrees");
  let ids: string[];
  try { ids = readdirSync(root); } catch { return []; }
  const found: string[] = [];
  for (const id of ids) {
    const admin = join(root, id);
    let gitdir: string;
    try { gitdir = readFileSync(join(admin, "gitdir"), "utf8").trim(); } catch { continue; }
    if (!gitdir.startsWith("/workspace/")) continue;
    const rest = dirname(gitdir).slice("/workspace".length);
    for (const s of sessions) {
      const candidate = join(s, rest);
      try {
        const back = readFileSync(join(candidate, ".git"), "utf8").trim().replace(/^gitdir: /, "");
        // realpath: git writes the canonical path (on a mac /var is a symlink to /private/var).
        if (realpathSync(back) === realpathSync(admin)) { found.push(candidate); break; }
      } catch { /* not in this session */ }
    }
  }
  return found;
}

/** Aligns the worktree registrations in the bare clone with the host paths. Repairs the direction
 *  that `git worktree prune` reads: `<bare>/worktrees/<id>/gitdir`. Non-critical — failure
 *  is only logged (`repair` returns a nonzero code even when ONE of the paths cannot be repaired).
 *  Paths without `.git` are skipped: they do not represent any live session. */
export async function repairWorktrees(bare: string, paths: string[]): Promise<void> {
  const live = [...paths, ...nestedWorktrees(bare, paths)].filter((p) => existsSync(join(p, ".git")));
  if (!live.length) return;
  const r = await sh(bare, "git", "-c", `safe.directory=${bare}`, "worktree", "repair", ...live);
  if (r.code !== 0) console.error(`git worktree repair in ${bare} partially failed: ${r.stderr.trim()}`);
}

/** The ref a revived session should stand on: its own branch, otherwise the default one. Returns
 *  the content for `HEAD` (symref), or null when neither branch exists — then the
 *  registration is not fabricated and the caller resorts to addWorktree. */
async function worktreeHead(bare: string, branch: string | null, from: string): Promise<string | null> {
  const safe = ["-c", `safe.directory=${bare}`];
  const has = async (ref: string) => (await sh(bare, "git", ...safe, "rev-parse", "--verify", "--quiet", ref)).code === 0;
  for (const b of [branch, from]) if (b && await has(`refs/heads/${b}`)) return `ref: refs/heads/${b}`;
  return null;
}

/** Recreates a LOST worktree registration without touching the files. Why not simply
 *  `worktree add`: it wants an empty directory, so the session's uncommitted work would first have
 *  to be moved aside — and that is the only irreplaceable thing in that directory.
 *
 *  Minimal registration = `commondir` + `gitdir` (back to the host path, not to
 *  `/workspace`) + `HEAD`. The index is not copied, because there is none; `git reset` recomputes it
 *  from HEAD — a mixed reset without paths does NOT CHANGE the working tree, only the index, so changes show
 *  up as changes instead of the whole tree appearing as new files. */
/** Exported for tests. */
export async function reregisterWorktree(bare: string, dest: string, head: string): Promise<boolean> {
  const admin = join(bare, "worktrees", basename(dest));
  // Both the bare clone and the worktree are agent-writable and devd runs as root: written without
  // following any symlink, a planted link is replaced (noFollowFs.ts).
  // As root, everything written here belongs to the agent uid: host git runs as that uid (safeGit.ts
  // layer 4) and the `git reset` below must be able to write the index next to these files.
  const owner = process.getuid?.() === 0 ? { uid: AGENT_UID, gid: AGENT_UID } : undefined;
  const file = { mode: 0o644, replace: true, owner };
  const own = (d: DirHandle) => { if (owner) fchownSync(d.fd, owner.uid, owner.gid); };
  try {
    withDir(bare, ["worktrees"], true, own);
    withDir(bare, ["worktrees", basename(dest)], true, (d) => {
      own(d);
      writeFileAt(d, "commondir", "../..\n", file);
      writeFileAt(d, "gitdir", `${join(dest, ".git")}\n`, file);
      writeFileAt(d, "HEAD", `${head}\n`, file);
    });
    withDir(dest, [], false, (d) => writeFileAt(d, ".git", `gitdir: ${admin}\n`, file));
  } catch (e) {
    console.error(`restoring the registration of worktree ${dest} failed:`, e);
    return false;
  }
  if (!await worktreeHealthy(dest)) return false;
  const r = await sh(dest, "git", "-c", `safe.directory=${dest}`, "reset", "-q");
  if (r.code !== 0) {
    console.error(`could not rebuild the index of worktree ${dest}: ${r.stderr.trim()}`);
    return false;
  }
  return true;
}

export type WorktreeState = "ok" | "created" | "repaired";

/** Guarantees that `dest` is a USABLE worktree — not merely that a `.git` lies in it. This is the
 *  place that keeps the promise "a session never starts over dead git":
 *
 *  1. alive → nothing (the vast majority of opens),
 *  2. the directory does not exist at all → `addWorktree` as before,
 *  3. the directory exists, but git in it does not work → `worktree repair` (the registration exists, it just
 *     points elsewhere), then fabricating the registration (the registration is gone) — both keep the
 *     files,
 *  4. even that did not help → the directory is MOVED ASIDE (not deleted!) and the worktree is created from scratch; better
 *     a session that starts, plus a backup next to it, than a container in a restart loop.
 *
 *  The return value tells the caller whether git metadata was touched (for the chown to the container's
 *  uid): "ok" = nothing happened. */
export async function ensureWorktree(
  bare: string, dest: string, branch: string | null, from: string, siblings: string[] = [],
  onProgress?: (p: CloneProgress) => void,
): Promise<WorktreeState> {
  const state = await ensureWorktreeUnlocked(bare, dest, branch, from, siblings, onProgress);
  lockWorktree(bare, dest);
  return state;
}

async function ensureWorktreeUnlocked(
  bare: string, dest: string, branch: string | null, from: string, siblings: string[],
  onProgress?: (p: CloneProgress) => void,
): Promise<WorktreeState> {
  const born = async (): Promise<WorktreeState> => {
    await addWorktree(bare, dest, branch, from, siblings, onProgress);
    return "created";
  };
  if (!existsSync(join(dest, ".git"))) return await born();
  if (await worktreeHealthy(dest)) return "ok";

  console.error(`worktree ${dest} has a broken registration — trying to repair`);
  await repairWorktrees(bare, [dest]);
  if (await worktreeHealthy(dest)) return "repaired";

  const head = await worktreeHead(bare, branch, from);
  if (head && await reregisterWorktree(bare, dest, head)) {
    console.error(`worktree ${dest}: registration restored at ${head}`);
    return "repaired";
  }

  const aside = `${dest}.broken-${new Date().toISOString().replace(/[:.]/g, "-")}`;
  try {
    renameSync(dest, aside);
    console.error(`worktree ${dest} could not be revived, moved aside to ${aside}`);
  } catch (e) {
    throw new Error(`worktree ${dest} is broken and cannot even be moved aside: ${e}`);
  }
  return await born();
}

/** Worktree for a session. `branch === null` = the first session in the repo; it takes the default
 *  branch, which nobody holds in the bare clone (that is exactly why the clone is bare).
 *
 *  safe.directory: devd runs as root, but the bare clone belongs to the container user
 *  (uid 1000) — without it the operation ends with "detected dubious ownership" (exit 128),
 *  i.e. a session without a working directory. Verified by experiment: `worktree add` as root over
 *  someone else's repo fails, with safe.directory it succeeds. */
/** Sets aside the branch of an ended session under `ended/<branch>-<time>`, so that a new session with the same
 *  number starts from scratch. Returns the new name, or `null` when there was nothing to set aside (the branch
 *  does not exist) or it is not possible (another worktree holds it — then it behaves as before). */
export async function archiveBranch(bare: string, branch: string, at: Date): Promise<string | null> {
  const safe = ["-c", `safe.directory=${bare}`];
  if ((await sh(bare, "git", "-C", bare, ...safe, "rev-parse", "--verify", "--quiet", `refs/heads/${branch}`)).code !== 0) return null;
  const used = await sh(bare, "git", "-C", bare, ...safe, "worktree", "list", "--porcelain");
  if (used.stdout.split("\n").includes(`branch refs/heads/${branch}`)) return null;
  const target = endedBranch(branch, at);
  const r = await sh(bare, "git", "-C", bare, ...safe, "branch", "-m", branch, target);
  if (r.code !== 0) throw new Error(`git branch -m ${branch} failed: ${r.stderr.trim()}`);
  return target;
}

const endedBranch = (branch: string, at: Date) =>
  `ended/${branch}-${at.toISOString().slice(0, 19).replace(/[-:]/g, "").replace("T", "-")}`;

/** Creates a session's OWN bare clone `own` from the repo's bare clone `main` (DEVBOX-182): no container
 *  ever writes `main` again, so one shared or compromised session can neither block the repo's other
 *  sessions nor plant hooks/config that run in them. Objects are borrowed through
 *  `objects/info/alternates` (nothing is copied — the biggest repo is 35 GB); refs come from a local
 *  fetch of `main`'s `origin/*`; `origin` is the real upstream, so pulls and pushes from the session go
 *  there. The repo's local default branch is copied only for the session that sits on it (`branch ===
 *  null`) or when there is no `origin/<default>` to start from. Only the remote and the commit identity
 *  are taken from `main`'s config: the rest of it was written by agents. Throws on any failure — a
 *  half-made bare must not become a session. */
export async function createSessionBare(main: string, own: string, defaultBranchName: string, branch: string | null): Promise<void> {
  const inMain = (...args: string[]) => sh(main, "git", "-C", main, "-c", `safe.directory=${main}`, ...args);
  const remote = await inMain("config", "--get", "remote.origin.url");
  // 1 = the key is missing; anything else (a safeGit refusal, a broken repo) is reported as itself.
  if (remote.code !== 0 && remote.code !== 1) throw new Error(`reading the remote of ${main} failed: ${remote.stderr.trim()}`);
  const url = remote.stdout.trim();
  if (!url) throw new Error(`${main} has no remote.origin.url — cannot create a session bare clone from it`);
  agentOwnedDir(own);  // fails on a leftover directory instead of reusing its refs
  const git = async (...args: string[]) => {
    const r = await sh(own, "git", "-C", own, "-c", `safe.directory=${own}`, ...args);
    if (r.code !== 0) throw new Error(`git ${args[0]} in ${own} failed: ${r.stderr.trim()}`);
    return r.stdout;
  };
  await git("init", "--quiet", "--bare");
  // Written by devd before any container can see `own` (the session does not exist yet), so plain fs is safe.
  const agentFile = (path: string, text: string) => {
    writeFileSync(path, text);
    if (process.getuid?.() === 0) chownSync(path, AGENT_UID, AGENT_UID);
  };
  // Canonical: the container mounts the canonical path (sessions.ts gitMounts) and git resolves it as written.
  agentFile(join(own, "objects", "info", "alternates"), `${mainObjects(main)}\n`);
  const sparse = join(main, "devbox-sparse-checkout");
  if (existsSync(sparse)) agentFile(join(own, "devbox-sparse-checkout"), readFileSync(sparse, "utf8"));
  // Mount point for the repo's shared checkout-slot locks (sessions.ts sessionBareMounts).
  mkdirSync(join(own, "devbox-checkout-slots"));
  if (process.getuid?.() === 0) chownSync(join(own, "devbox-checkout-slots"), AGENT_UID, AGENT_UID);
  await git("config", "remote.origin.url", url);
  await git("config", "remote.origin.fetch", "+refs/heads/*:refs/remotes/origin/*");
  await copyConfig(main, own, IDENTITY_KEYS);
  const has = async (ref: string) => (await inMain("rev-parse", "--verify", "--quiet", ref)).code === 0;
  const tracked = await has(`refs/remotes/origin/${defaultBranchName}`);
  const copyDefault = (branch === null || !tracked) && await has(`refs/heads/${defaultBranchName}`);
  await git("fetch", "--quiet", "--no-tags", main, "+refs/remotes/origin/*:refs/remotes/origin/*",
    ...(copyDefault ? [`+refs/heads/${defaultBranchName}:refs/heads/${defaultBranchName}`] : []));
  await git("symbolic-ref", "HEAD", `refs/heads/${defaultBranchName}`);
  // As trackRemote does for the repo's bare clone: without it the default-branch session never pulls.
  if (copyDefault && tracked) await setUpstream(own, defaultBranchName, defaultBranchName);
}

const mainObjects = (main: string) => join(realpathSync(main), "objects");

// The identity commits in the repo were made under, set by an agent in the repo's bare clone (e.g. a
// shared "Codex" author). Without it a commit in the session fails ("Author identity unknown").
const IDENTITY_KEYS = ["user.name", "user.email"];
// What an adopted worktree needs to check out as it did: a per-worktree sparse checkout lives in these.
const CHECKOUT_KEYS = ["core.repositoryformatversion", "extensions.worktreeConfig", "core.sparseCheckout", "core.sparseCheckoutCone"];

async function copyConfig(main: string, own: string, keys: string[]): Promise<void> {
  for (const key of keys) {
    const r = await sh(main, "git", "-C", main, "-c", `safe.directory=${main}`, "config", "--get", key);
    if (r.code === 1) continue;  // not set
    if (r.code !== 0) throw new Error(`reading ${key} of ${main} failed: ${r.stderr.trim()}`);
    const w = await sh(own, "git", "-C", own, "-c", `safe.directory=${own}`, "config", key, r.stdout.replace(/\n$/, ""));
    if (w.code !== 0) throw new Error(`setting ${key} in ${own} failed: ${w.stderr.trim()}`);
  }
}

/** Moves an older session — a worktree of the repo's bare clone `main` — onto its own bare clone `own`
 *  (DEVBOX-182), so it can be shared and its container stops mounting `main` read-write. The session
 *  keeps what it had: its checked-out branch, index and work in progress (registrations are copied over
 *  as they are), the worktrees its agent created inside it (`.worktrees/<x>`), every branch and tag of
 *  `main`, the upstreams of its branches, the commit identity and the sparse-checkout setup. Call it
 *  only while the session's container is gone.
 *
 *  `main` keeps each moved registration, locked, detached at that worktree's HEAD and with `gitdir`
 *  pointing into `own` (so `git worktree repair` in `main` cannot switch the worktree back): until the
 *  session ends its objects (staged files, a detached HEAD, the HEAD reflog) may exist only in `main`,
 *  borrowed through alternates, and `main`'s gc keeps what a registered worktree references. Detached,
 *  they no longer hold the session's branches, so ending can fast-forward them;
 *  `releaseAdoptedRegistrations` removes them when the session ends.
 *
 *  Throws and leaves the session as it was when anything fails before the session's own worktree is
 *  switched. Resumable: a worktree that already points into `own` (devd stopped part-way) is finished.
 *  Old-shape containers can still write `main`, so nothing below it is followed through a symlink. */
export async function adoptWorktree(main: string, own: string, worktree: string, defaultBranchName: string): Promise<void> {
  const ownReal = canonicalOwn(own);
  const regs = registrationsOf(main, ownReal, worktree);
  const top = regs.find((r) => r.dotGit === join(worktree, ".git")) ?? adoptedAlready(ownReal, worktree);
  if (!top) throw new Error(`${worktree} is not a worktree registered in ${main}`);
  const owner = process.getuid?.() === 0 ? { uid: AGENT_UID, gid: AGENT_UID } : undefined;
  const pointAtOwn = (r: Registration) => withDir(worktree, r.dirs, false, (d) => {
    writeFileAt(d, ".git.devd-adopt", `gitdir: ${join(ownReal, "worktrees", r.name)}\n`, { mode: 0o644, owner, replace: true });
    renameSync(join(d.path, ".git.devd-adopt"), join(d.path, ".git"));   // atomic; no link at either name is followed
  });
  const copyIn = (r: Registration) => withDir(main, ["worktrees", r.name], false, (d) => copyPlainTree(d.path, join(own, "worktrees", r.name), join(main, "worktrees", r.name)));
  if (!top.inOwn) {
    if (existsSync(own)) throw new Error(`${own} already exists — a leftover from an earlier attempt; not reusing it`);
    try {
      await createSessionBare(main, own, defaultBranchName, null);
      const git = async (...args: string[]) => {
        const r = await sh(own, "git", "-C", own, "-c", `safe.directory=${own}`, ...args);
        if (r.code !== 0) throw new Error(`git ${args[0]} in ${own} failed: ${r.stderr.trim()}`);
      };
      await git("fetch", "--quiet", "--no-tags", main, "+refs/heads/*:refs/heads/*", "+refs/tags/*:refs/tags/*");
      await copyConfig(main, own, CHECKOUT_KEYS);
      // With per-worktree config on, a `core.bare` in the shared config applies to every worktree and
      // makes them all bare ("this operation must be run in a work tree"): it moves to the bare clone's
      // own config.worktree, as `git sparse-checkout` does in the repo's bare clone.
      const perWorktree = await sh(own, "git", "-C", own, "-c", `safe.directory=${own}`, "config", "--type=bool", "--get", "extensions.worktreeConfig");
      if (perWorktree.stdout.trim() === "true") {
        await git("config", "--file", join(own, "config.worktree"), "core.bare", "true");
        await git("config", "--unset", "core.bare");
      }
      await copyUpstreams(main, own);
      for (const r of regs) copyIn(r);
      await git("config", "--list");  // the copied config must parse, or the session comes up with git dead
      pointAtOwn(top);
    } catch (e) {
      rmSync(own, { recursive: true, force: true });
      throw e;
    }
  }
  // From here the session runs on `own`: what fails is logged, never thrown.
  const failed = (what: string, e: unknown) => console.error(`${worktree}: ${what} failed: ${(e as Error).message}`);
  for (const r of regs.filter((x) => !x.inOwn && x !== top)) {
    // A nested worktree that cannot be moved keeps its registration in `main` untouched: dead in the
    // container, but its work stays on disk.
    try { if (!existsSync(join(own, "worktrees", r.name))) copyIn(r); pointAtOwn(r); }
    catch (e) { failed(`moving its worktree ${dirname(r.dotGit)}`, e); continue; }
  }
  for (const r of registrationsOf(main, ownReal, worktree).filter((x) => x.inOwn)) {
    try {
      const dir = dirname(r.dotGit);
      const head = (await sh(own, "git", "-C", dir, "-c", `safe.directory=${dir}`, "rev-parse", "--verify", "--quiet", "HEAD")).stdout.trim();
      withDir(main, ["worktrees", r.name], false, (d) => {
        if (/^[0-9a-f]{40,64}$/.test(head)) writeFileAt(d, "HEAD", `${head}\n`, { mode: 0o644, owner, replace: true });
        writeFileAt(d, "locked", "devbox: moved into the session's own bare clone; removed when the session ends\n", { mode: 0o644, owner, replace: true });
        writeFileAt(d, "gitdir", `${join(ownReal, ADOPTED, r.name, ".git")}\n`, { mode: 0o644, owner, replace: true });
      });
    } catch (e) {
      // Its branch then stays held in `main` and comes back under ended/ when the session ends.
      failed(`detaching its old registration ${r.name} in ${main}`, e);
    }
  }
}

/** The registrations an adopted session left in `main` point their `gitdir` here — a path that never
 *  exists, so `git worktree repair` in `main` leaves the live worktree alone. */
const ADOPTED = "devbox-adopted-from-main";

/** `own` with its parent resolved — the path git writes and the container mounts — even before it exists. */
const canonicalOwn = (own: string) => join(realpathSync(dirname(own)), basename(own));

/** `dirs` = the worktree's directory as segments below the session's worktree ([] for itself). */
interface Registration { name: string; dotGit: string; dirs: string[]; inOwn: boolean }

/** The registrations in `main` of `worktree` and of the worktrees nested in it: their `gitdir` names a
 *  path in it (as a host path or, written by git in the container, under `/workspace`) whose `.git`
 *  points back at that registration — in `main`, or already in `own` (`inOwn`). Read without following
 *  links or blocking on FIFOs: old-shape containers can write `main`. */
function registrationsOf(main: string, ownReal: string, worktree: string): Registration[] {
  let names: string[];
  try { names = withDir(main, ["worktrees"], false, (d) => readdirSync(d.path)); }
  catch (e) { if ((e as NodeJS.ErrnoException).code === "ENOENT") return []; throw e; }
  const mainReal = realpathSync(main);
  const out: Registration[] = [];
  for (const name of names) {
    try {
      const gitdir = withDir(main, ["worktrees", name], false, (d) => readNoFollow(join(d.path, "gitdir")).trim());
      const rel = gitdir.startsWith("/workspace/") ? gitdir.slice("/workspace/".length)
        : gitdir.startsWith(`${worktree}/`) ? gitdir.slice(worktree.length + 1) : null;
      // Plain segments only, walked without following links: the agent writes these paths, and a `..`
      // or a symlinked directory must not reach another session's worktree.
      const dirs = rel?.split("/").slice(0, -1);
      if (!rel || !rel.endsWith(".git") || basename(rel) !== ".git" || dirs!.some((x) => !x || x === "." || x === "..")) continue;
      const back = /^gitdir: (.+)$/m.exec(withDir(worktree, dirs!, false, (d) => readNoFollow(join(d.path, ".git"))))?.[1]?.trim();
      const dotGit = join(worktree, rel);
      if (back === join(mainReal, "worktrees", name)) out.push({ name, dotGit, dirs: dirs!, inOwn: false });
      else if (back === join(ownReal, "worktrees", name)) out.push({ name, dotGit, dirs: dirs!, inOwn: true });
    } catch { /* not a readable registration of this session */ }
  }
  return out;
}

/** A worktree whose registration in `main` was already detached (adoptWorktree ran through): it points
 *  into `own`, and that registration exists. */
function adoptedAlready(ownReal: string, worktree: string): Registration | undefined {
  const dotGit = join(worktree, ".git");
  try {
    const back = /^gitdir: (.+)$/m.exec(readNoFollow(dotGit))?.[1]?.trim() ?? "";
    if (dirname(back) === join(ownReal, "worktrees") && lstatSync(back).isDirectory()) return { name: basename(back), dotGit, dirs: [], inOwn: true };
  } catch { /* not adopted */ }
  return undefined;
}

/** Did `worktree` already move onto `own` (adoptWorktree)? For a session row that does not say so yet:
 *  devd stopped between the switch and recording it. */
export function adoptedInto(own: string, worktree: string): boolean {
  return adoptedAlready(canonicalOwn(own), worktree) !== undefined;
}

/** Removes the registrations an adopted session left in `main` (adoptWorktree) once its worktree is
 *  gone — nothing needs the objects they pinned. A session that never had any has none. Cleanup only:
 *  a failure is logged, it must not stop the session from ending. */
export function releaseAdoptedRegistrations(main: string, own: string): void {
  try {
    const prefix = `${join(canonicalOwn(own), ADOPTED)}/`;
    const names = withDir(main, ["worktrees"], false, (d) => readdirSync(d.path));
    for (const name of names) {
      let gitdir: string;
      try { gitdir = withDir(main, ["worktrees", name], false, (d) => readNoFollow(join(d.path, "gitdir")).trim()); }
      catch { continue; }
      if (gitdir.startsWith(prefix)) withDir(main, ["worktrees"], false, (d) => rmSync(join(d.path, name), { recursive: true, force: true }));
    }
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") console.error(`releasing the registrations ${own} left in ${main} failed: ${(e as Error).message}`);
  }
}

const readNoFollow = (path: string): string => readNoFollowBytes(path).toString("utf8");

/** Upstreams of `main`'s branches, for `own` (adoptWorktree). Agents write `main`'s config, and these
 *  lines are copied as text — the only safe way for thousands of keys — so only plain refname-shaped
 *  names and values pass: a crafted subsection could otherwise close the section and add an executable
 *  key (`core.fsmonitor`) to `own`. */
async function copyUpstreams(main: string, own: string): Promise<void> {
  const r = await sh(main, "git", "-C", main, "-c", `safe.directory=${main}`, "config", "-z", "--get-regexp", "^branch\\..*\\.(remote|merge)$");
  if (r.code === 1) return;
  if (r.code !== 0) throw new Error(`reading the upstreams of ${main} failed: ${r.stderr.trim()}`);
  const plain = /^[A-Za-z0-9._\/@+-]+$/;
  const lines: string[] = [];
  for (const entry of r.stdout.split("\0").filter(Boolean)) {
    const nl = entry.indexOf("\n");
    const m = /^branch\.(.+)\.(remote|merge)$/.exec(nl < 0 ? entry : entry.slice(0, nl));
    const value = nl < 0 ? "" : entry.slice(nl + 1);
    if (!m || !plain.test(m[1]) || !plain.test(value)) continue;
    lines.push(`[branch "${m[1]}"]\n\t${m[2]} = ${value}\n`);
  }
  if (lines.length) writeFileSync(join(own, "config"), lines.join(""), { flag: "a" });  // `own` is not visible to any container yet
}

/** Copies a worktree's registration (`src` = a no-follow handle path of it) into `own`, which only devd
 *  can see yet. Anything but plain files and directories (a symlink to a host path, a FIFO) stops the
 *  copy; files are opened without following links and handed to the agent uid. `shown` names it in
 *  errors. */
function copyPlainTree(src: string, dst: string, shown: string): void {
  const owner = process.getuid?.() === 0;
  mkdirSync(dst, { recursive: true });
  if (owner) chownSync(dst, AGENT_UID, AGENT_UID);
  for (const name of readdirSync(src)) {
    const st = lstatSync(join(src, name));
    if (st.isDirectory()) withDir(src, [name], false, (d) => copyPlainTree(d.path, join(dst, name), join(shown, name)));
    else if (st.isFile()) {
      writeFileSync(join(dst, name), readNoFollowBytes(join(src, name)));
      if (owner) chownSync(join(dst, name), AGENT_UID, AGENT_UID);
    } else throw new Error(`${join(shown, name)} is neither a file nor a directory — not adopting the worktree`);
  }
}

const readNoFollowBytes = (path: string): Buffer => {
  // O_NONBLOCK: a FIFO planted there must not block devd's event loop; fstat then rejects it.
  const fd = openSync(path, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK);
  try {
    if (!fstatSync(fd).isFile()) throw new Error(`${path} is not a regular file`);
    return readFileSync(fd);
  } finally { closeSync(fd); }
};

/** Brings the branches of a session's own bare back into the repo's bare clone when the session ends, so
 *  ending loses no work and every session branch stays visible there (as it did when branches lived in
 *  the shared bare). A branch that `main`'s branch of the same name, or an `ended/<branch>-*` copy of it,
 *  already contains needs nothing (an untouched default branch, an end resumed after a restart).
 *  Otherwise it goes back under its own name when that is new or a fast-forward, else (diverged, or
 *  checked out by an old-shape session's worktree) under `ended/<branch>-<time>`. Nothing in `main` is
 *  overwritten.
 *
 *  Everything runs from `main`'s side: the heads are listed with `ls-remote` and fetched, so safeGit
 *  never parses `own`'s config — a shared session's own bare is restricted, and its agent may have put
 *  keys there that safeGit refuses. Either used to make the listing come back empty and the caller
 *  delete the bare with the work in it. Call it only once the session's container is gone: then
 *  nothing writes `own` while git reads it. Throws when anything cannot be brought back — the caller
 *  must then keep `own`. */
export async function fetchBackBranches(main: string, own: string, at: Date): Promise<{ branch: string; to: string }[]> {
  // The agent could point `own` at another repo's objects; fetching would then copy those into `main`.
  const altFile = join(own, "objects", "info", "alternates");
  const alternates = lstatSync(altFile).isFile() ? readFileSync(altFile, "utf8").trim() : "";
  if (alternates !== mainObjects(main)) throw new Error(`${own}: objects/info/alternates no longer points to ${mainObjects(main)} — not bringing its branches back automatically`);
  const inMain = (...args: string[]) => sh(main, "git", "-C", main, "-c", `safe.directory=${main}`, ...args);
  const listed = await inMain("ls-remote", own, "refs/heads/*");
  if (listed.code !== 0) throw new Error(`listing the branches of ${own} failed: ${listed.stderr.trim()}`);
  const heads = listed.stdout.split("\n").map((l) => l.trim().split("\t")).filter((p) => p.length === 2 && p[1].startsWith("refs/heads/"))
    .map(([sha, ref]) => ({ sha, branch: ref.slice("refs/heads/".length) }));
  // An adopted session's own bare holds every branch of `main` (adoptWorktree): one listing skips the
  // thousands nobody moved instead of a `--contains` walk for each.
  const inMainHeads = await inMain("for-each-ref", "--format=%(objectname) %(refname)", "refs/heads/");
  if (inMainHeads.code !== 0) throw new Error(`listing the branches of ${main} failed: ${inMainHeads.stderr.trim()}`);
  const same = new Set(inMainHeads.stdout.split("\n").filter(Boolean));
  const out: { branch: string; to: string }[] = [];
  for (const { sha, branch } of heads) {
    if (same.has(`${sha} refs/heads/${branch}`)) continue;
    // An unknown object makes --contains fail: that, too, means "bring it back".
    const contained = await inMain("for-each-ref", "--count=1", "--format=x", "--contains", sha, `refs/heads/${branch}`, `refs/heads/ended/${branch}-*`);
    if (contained.code === 0 && contained.stdout.trim()) continue;
    const fetch = (to: string) => inMain("fetch", "--quiet", "--no-tags", own, `refs/heads/${branch}:refs/heads/${to}`);
    if ((await fetch(branch)).code === 0) { out.push({ branch, to: branch }); continue; }
    const to = endedBranch(branch, at);
    const r = await fetch(to);
    if (r.code !== 0) throw new Error(`bringing ${branch} back from ${own} failed: ${r.stderr.trim()}`);
    out.push({ branch, to });
  }
  return out;
}

export async function addWorktree(bare: string, dest: string, branch: string | null, from: string, siblings: string[] = [], onProgress?: (p: CloneProgress) => void): Promise<void> {
  const safe = ["-c", `safe.directory=${bare}`];
  // An orphaned registration (someone deleted the worktree directory outside devd) keeps the branch occupied and
  // `worktree add` on it then fails with "already used by worktree" — i.e. a session that
  // does not start. `prune` deletes ONLY entries whose directory has vanished, so it cannot
  // endanger live sessions.
  // …except that "the directory has vanished" is judged by the path written in the registration, and that may be
  // a path from the CONTAINER (`/workspace/.git`) — that is how `git worktree repair` run
  // inside the session rewrites it. It does not exist on the host, so prune would unregister a LIVE session
  // (and its container would end up in a restart loop on "not a git
  // repository" at the next start). That is why the registrations of sibling sessions are first repaired to
  // host paths and only then pruned. Verified by a regression test, not by guesswork.
  await repairWorktrees(bare, siblings);
  await sh(bare, "git", ...safe, "worktree", "prune");
  // An empty repo (created, but without a single commit) has nothing for `from` to point to and
  // `worktree add` on it fails with "invalid reference". Today's `git clone` can open such a repo
  // (workspace on an unborn branch), so the new shape must be able to as well — otherwise
  // "create an empty repo and open a session in it right away" would stop working.
  const has = async (ref: string) => (await sh(bare, "git", ...safe, "rev-parse", "--verify", "--quiet", ref)).code === 0;
  // A session's own bare clone (createSessionBare) has no local default branch unless it sits on it —
  // `origin/<from>` alone is not an empty repo.
  const unborn = !await has(`${from}^{commit}`) && !await has(`refs/remotes/origin/${from}^{commit}`);
  // An existing branch is ADOPTED, not reset. `-B` would also not fail on repeatedly creating a session with
  // the same number (`nextSessionId` fills gaps from the bottom), but
  // it would move the branch to `from` — i.e. discard the ended session's commits into the reflog.
  // That is exactly why end() deliberately does not delete branches: an orphaned branch is an acceptable price, lost
  // work is not. A new session may thus inherit the previous one's work in progress; that is visible
  // and the user can deal with it, whereas vanished commits are seen by no one.
  // A NEW session branch starts from `origin/<from>`, not from the local `<from>`: a bare clone's
  // local heads are never fetched into (see trackRemote), so the local default branch was six
  // weeks old on the biggest repo — the session checked out that tree and the first pull then
  // rebased it onto origin through ~100k changed files. The caller fetches right before this.
  const start = branch && await has(`refs/remotes/origin/${from}^{commit}`) ? `origin/${from}` : from;
  // `worktree add` has no --progress, so the files are checked out by a separate `checkout
  // --progress` — on a 9.6 GB tree that is ~20 s the CLI would otherwise show as a frozen spinner.
  // An unborn branch has nothing to check out.
  const add = ["-C", bare, ...safe, "worktree", "add", ...(unborn ? [] : ["--no-checkout"])];
  if (!existsSync(dest)) agentOwnedDir(dest);
  const args = branch && await has(`refs/heads/${branch}`)
    ? [...add, dest, branch]
    : unborn
      ? [...add, "--orphan", "-b", branch ?? from, dest]
      : branch
        ? [...add, "--no-track", "-b", branch, dest, start]
        : [...add, dest, from];
  const r = await sh(bare, "git", ...args);
  if (r.code !== 0) throw new Error(`git worktree add failed: ${r.stderr.trim()}`);
  if (!unborn) {
    const co = await run(["git", "-C", dest, "-c", `safe.directory=${dest}`, ...PARALLEL_CHECKOUT, "checkout", "--progress", "--force"], {
      cwd: dest, timeoutMs: timeoutFor("GIT_CLONE"),
      // Without it git starts reporting only after 2 s and short checkouts show nothing at all.
      env: { GIT_PROGRESS_DELAY: "0" },
      onStderr: onProgress ? cloneProgressSink(onProgress) : undefined,
    });
    if (co.code !== 0 || co.timedOut) throw new Error(`git checkout in ${dest} failed: ${co.timedOut ? "timed out" : withoutProgress(co.stderr)}`);
  }
  // The session branch's upstream is the DEFAULT branch, not the remote of the same name (that one does not exist):
  // `pull --rebase` should rebase the session onto a fresh upstream, exactly as today in the
  // shared workspace. Without this, pull would end with "no tracking information" as soon as
  // the bare clone has a refspec set. `git push`, on the other hand, stays safely rejected
  // ("upstream branch name doesn't match"), so the session's work cannot accidentally land
  // in the default branch. The default branch itself is handled by trackRemote.
  if (branch && await has(`refs/remotes/origin/${from}`)) await setUpstream(bare, branch, from);
}

/** Uncommitted work in the worktree, as seen from the HOST. Returns the lines of `git status --porcelain`
 *  (empty array = clean tree), or `null` when the state COULD NOT be determined.
 *
 *  `null` is NOT "clean": the caller must take it as "don't know" and behave conservatively
 *  (keep the directory). It happens with a deleted directory, a broken worktree registration or
 *  when git fails for another reason.
 *
 *  Deliberately on the host and not via `docker exec`: this is asked at a moment when the session's container
 *  is often no longer running, and exec would then silently return nothing — i.e. look "clean".
 *  devd runs as root and the worktree lies on the host filesystem, so git works
 *  even for a stopped session.
 *
 *  `safe.directory` is required: without it git fails on "dubious ownership" (verified
 *  with GIT_TEST_ASSUME_DIFFERENT_OWNER=1). The worktree path is enough — the bare clone need not
 *  be listed, git takes the repository name for that check from the working tree.
 *
 *  Ignored files (node_modules, builds) are not counted — `--porcelain` does not list them without
 *  `--ignored`, which is exactly what we want: that is not work in progress. */
export async function worktreeChanges(dir: string): Promise<string[] | null> {
  const r = await sh(dir, "git", "-C", dir, "-c", `safe.directory=${dir}`, "status", "--porcelain");
  if (r.code !== 0) {
    console.error(`git status ${dir} failed: ${r.stderr.trim()}`);
    return null;
  }
  return r.stdout.split("\n").map((l) => l.trim()).filter(Boolean);
}

/** Commits on the worktree's HEAD that no remote branch has; null when git could not say. They survive an end: the
 *  branch stays (devd deletes branches only right after a clone, trackRemote). */
export async function unpushedCommits(dir: string): Promise<number | null> {
  const r = await sh(dir, "git", "-C", dir, "-c", `safe.directory=${dir}`, "rev-list", "--count", "HEAD", "--not", "--remotes");
  if (r.code !== 0) {
    console.error(`git rev-list ${dir} failed: ${r.stderr.trim()}`);
    return null;
  }
  const n = Number(r.stdout.trim());
  return Number.isSafeInteger(n) ? n : null;
}

/** What in `git worktree remove`'s stderr is a real failure, or null. Git runs as the agent uid (safeGit.ts layer 4) and
 *  cannot delete `dest` itself from the root-owned `_sessions`: it reports exactly that one line, after it has emptied
 *  the dir and while it still drops the registration. removeWorktree removes the emptied dir right after. */
export function worktreeRemoveFailure(stderr: string, dest: string): string | null {
  const text = stderr.trim();
  return text === `error: failed to delete '${dest}': Permission denied` ? null : text;
}

export async function removeWorktree(bare: string, dest: string): Promise<void> {
  // `--force`: the worktree of a running session contains uncommitted changes and git would otherwise
  // refuse to delete it. Ending a session is a conscious user step (F9 → End), so here
  // this is the correct behavior, not bypassing a safeguard.
  // Twice: a session's registration is locked (lockWorktree) and a single --force does not remove a locked one.
  const r = await sh(bare, "git", "-C", bare, "-c", `safe.directory=${bare}`, "worktree", "remove", "--force", "--force", dest);
  const failure = r.code !== 0 ? worktreeRemoveFailure(r.stderr, dest) : null;
  // Non-critical: the container is already gone, an orphaned directory must not prevent deleting the row.
  if (failure !== null) console.error(`git worktree remove ${dest} failed: ${failure}`);
  // Git runs as the agent uid (safeGit.ts layer 4) and cannot remove `dest` itself from the
  // root-owned `_sessions`; the emptied dir is removed here. rmdir only: never recursive, and a
  // symlink or a non-empty dir stays (and is logged).
  let st: Stats;
  try { st = lstatSync(dest); } catch { return; }
  if (!st.isDirectory()) { console.error(`worktree ${dest} is not a directory after remove, left alone`); return; }
  try { rmdirSync(dest); } catch (e) { console.error(`removing the emptied worktree dir ${dest} failed: ${(e as Error).message}`); }
}

// The prompt reaches a terminal agent as one argv word (Linux caps one at 128 KiB) together with a first prompt of up
// to 64000 bytes, so the list is bounded: at most 50 paths and ~8000 characters, then "and N more" (git status has them).
export function conflictPrompt(files: string[]): string {
  const shown: string[] = [];
  let length = 0;
  for (const f of files) {
    if (shown.length === 50 || length + f.length > 8000) break;
    shown.push(f);
    length += f.length + 2;
  }
  const more = files.length - shown.length;
  return (
    `A git pull resulted in a conflict (rebase in progress). ` +
    `Conflicted files: ${shown.join(", ")}${more > 0 ? ` and ${more} more (see git status)` : ""}. ` +
    `Resolve the conflicts — preserve the local work in progress while incorporating the remote changes. ` +
    `When resolved, continue the rebase and verify the project still builds.`
  );
}
