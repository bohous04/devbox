import { existsSync, realpathSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import type { MacConfig } from "./config";

export type Runner = (cmd: string[], o?: { cwd?: string; env?: Record<string, string>; timeoutMs?: number; stdin?: string }) => Promise<{ code: number; stdout: string; stderr: string }>;

export const realRunner: Runner = async (cmd, o) => {
  const p = Bun.spawn(cmd, {
    cwd: o?.cwd,
    env: { ...process.env, ...o?.env },
    stdin: o?.stdin === undefined ? "ignore" : Buffer.from(o.stdin),
    stdout: "pipe",
    stderr: "pipe",
    timeout: o?.timeoutMs,
  });
  const [stdout, stderr, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  // A killed process has no stderr of its own explaining why; say it, so the refusal names the cause.
  const timedOut = o?.timeoutMs !== undefined && p.killed;
  return { code, stdout, stderr: timedOut ? `${stderr}timed out after ${o!.timeoutMs! / 1000} s` : stderr };
};

export class MacHostError extends Error {
  /** A switch-account error: the account the session's session.json records when the error is answered. */
  accountId?: string;
  constructor(public status: number, public code: string, message: string, public files?: string[]) {
    super(message);
  }
}

type GitDeps = { cfg: MacConfig; run: Runner };

export async function mustGit(d: GitDeps, repo: string, ...args: string[]): Promise<string> {
  const r = await d.run([d.cfg.gitBin, "-C", repo, ...args]);
  if (r.code !== 0) throw new MacHostError(500, "git-failed", `git ${args.join(" ")} failed: ${r.stderr.trim()}`);
  return r.stdout;
}

/** Whether `wt` is a worktree of `repo`. git records the canonical path, so a worktree root reached through a symlink
 *  is resolved first. */
export async function registered(d: GitDeps, repo: string, wt: string): Promise<boolean> {
  const canonical = existsSync(dirname(wt)) ? join(realpathSync(dirname(wt)), basename(wt)) : wt;
  return (await mustGit(d, repo, "worktree", "list", "--porcelain")).split("\n").includes(`worktree ${canonical}`);
}

/** The commit of local branch `branch`; null when there is no such branch (git exits 1 for an unknown ref; anything
 *  else is a failure). */
export async function branchHead(d: GitDeps, repo: string, branch: string): Promise<string | null> {
  const r = await d.run([d.cfg.gitBin, "-C", repo, "rev-parse", "--verify", "--quiet", `refs/heads/${branch}^{commit}`]);
  if (r.code === 0) return r.stdout.trim();
  if (r.code === 1) return null;
  throw new MacHostError(500, "git-failed", `git rev-parse of ${branch} failed: ${r.stderr.trim()}`);
}
