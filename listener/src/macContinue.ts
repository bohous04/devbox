// Continuing an ended Mac session: where its work is now (resolveContinue), and whether the Mac still has its
// conversation to resume (checkConversation, which devd asks before it chooses between a resume and a handoff).
import { lstatSync, readdirSync, realpathSync } from "node:fs";
import { join } from "node:path";
import type { MacConversationCheck, MacConversationFound, MacStartContinue } from "../../shared/macHost";
import type { MacConfig } from "./config";
import { branchHead, MacHostError, mustGit, registered, type Runner } from "./git";
import { findClaudeTranscript, UUID } from "./macMirror";
import { isSafeName } from "./projects";

/** Where a continue runs. `set-aside-copy`: the worktree and branch are the request's own, cut from `ref`.
 *  `kept-worktree`: `head` is the commit it is on, the recorded one or a later one the owner committed there. */
export type ContinueSource =
  | { kind: "kept-worktree"; worktree: string; branch: string; head: string }
  | { kind: "branch"; worktree: string; branch: string }
  | { kind: "set-aside-copy"; ref: string };

type Deps = { cfg: MacConfig; run: Runner };

const conflict = (code: string, m: string) => new MacHostError(409, code, m);
const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
// lstat: a link is never the folder it points to. Only a missing path reads as absent; anything else is a failure.
export function lstatOrNull(p: string) {
  try { return lstatSync(p); }
  catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT" || (e as NodeJS.ErrnoException).code === "ENOTDIR") return null;
    throw new MacHostError(500, "fs-failed", `${p} could not be read: ${(e as Error).message}`);
  }
}
const isDir = (p: string) => lstatOrNull(p)?.isDirectory() === true;
const exists = (p: string) => lstatOrNull(p) !== null;

/** The ended session's work at `c.head`, first match wins. A session number is reused by a later session of the repo,
 *  which then owns `c.branch`; the ended work is only ever taken at the commit it ended on. */
export async function resolveContinue(d: Deps, repo: string, c: MacStartContinue): Promise<ContinueSource> {
  const name = c.branch.slice("session/".length);
  const wt = join(d.cfg.worktreeRoot, name);
  if (c.adoptWorktree) {
    const changed = (why: string) => conflict("kept-worktree-changed", `the kept worktree ${wt} ${why}`);
    if (!isDir(wt)) throw changed("is gone");
    if (!(await registered(d, repo, wt))) throw changed(`is no longer a worktree of ${repo}`);
    // -q: a detached HEAD exits 1 without a message; anything else is git failing.
    const r = await d.run([d.cfg.gitBin, "-C", wt, "symbolic-ref", "-q", "--short", "HEAD"]);
    if (r.code !== 0 && r.code !== 1) throw new MacHostError(500, "git-failed", `git symbolic-ref HEAD in ${wt} failed: ${r.stderr.trim()}`);
    const on = r.code === 0 ? r.stdout.trim() : null;
    if (on !== c.branch) throw changed(`is no longer on ${c.branch} (${on === null ? "its HEAD is detached" : `it is on ${on}`})`);
    const at = (await mustGit(d, wt, "rev-parse", "--verify", "HEAD^{commit}")).trim();
    if (at !== c.head) {
      const notFollowing = () => changed(`is at ${at.slice(0, 7)}, which does not follow ${c.head.slice(0, 7)}, the commit the session ended on`);
      // A commit the repo does not have (rev-parse exits 1, for either hash length) is one the worktree does not follow;
      // merge-base would exit 128 on it, as it does when git fails.
      const known = await d.run([d.cfg.gitBin, "-C", wt, "rev-parse", "--verify", "--quiet", `${c.head}^{commit}`]);
      if (known.code === 1) throw notFollowing();
      if (known.code !== 0) throw new MacHostError(500, "git-failed", `git rev-parse of ${c.head} in ${wt} failed: ${known.stderr.trim()}`);
      // 1: not an ancestor; anything else is git failing, never read as either answer.
      const a = await d.run([d.cfg.gitBin, "-C", wt, "merge-base", "--is-ancestor", c.head, at]);
      if (a.code === 1) throw notFollowing();
      if (a.code !== 0) throw new MacHostError(500, "git-failed", `git merge-base --is-ancestor in ${wt} failed: ${a.stderr.trim()}`);
    }
    return { kind: "kept-worktree", worktree: wt, branch: c.branch, head: at };
  }
  const at = await branchHead(d, repo, c.branch);
  const inUse = (await mustGit(d, repo, "worktree", "list", "--porcelain")).split("\n").includes(`branch refs/heads/${c.branch}`);
  if (at === c.head && !inUse && !exists(wt)) return { kind: "branch", worktree: wt, branch: c.branch };
  // setAsideBranch's names (ended/<branch>-YYYYMMDD-HHMMSS); the pattern alone would also take another branch's copies.
  const own = new RegExp(`^refs/heads/ended/${escapeRe(c.branch)}-\\d{8}-\\d{6}$`);
  const copies = (await mustGit(d, repo, "for-each-ref", "--format=%(refname) %(objectname)", `refs/heads/ended/${c.branch}-*`))
    .split("\n").filter(Boolean).map((l) => l.split(" ") as [string, string])
    .filter(([ref, sha]) => own.test(ref) && sha === c.head).map(([ref]) => ref).sort();
  // Copies at one commit hold the same content, so any of them will do.
  if (copies.length > 0) return { kind: "set-aside-copy", ref: copies[0]! };
  if (at === c.head) {
    if (inUse) throw conflict("branch-in-use", `${c.branch} is checked out in another worktree of ${repo}`);
    throw conflict("worktree-exists", `${wt} already exists`);
  }
  throw conflict("branch-gone", `${c.branch} is ${at === null ? "gone" : `at ${at.slice(0, 7)}`} and no ended/${c.branch}-* copy is at ${c.head.slice(0, 7)}, `
    + "the commit the session ended on; nothing to continue on");
}

const DATE_PART = { year: /^\d{4}$/, part: /^\d{2}$/ };

/** The rollout of Codex thread `threadId` in `home`: `<home>/sessions/YYYY/MM/DD/rollout-*-<id>.jsonl`; null when there
 *  is none. Only real folders and a regular file count (the agent writes here; a link would make another account's
 *  conversation look like this one's), as in MIRROR_CODEX_READ. More than one throws 409 transcript-ambiguous. */
export function findCodexRollout(home: string, threadId: string): string | null {
  let root: string;
  try { root = realpathSync(home); }
  catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw e;
  }
  const dirs = (parent: string, re: RegExp) => {
    if (!isDir(parent)) return [];
    return readdirSync(parent).filter((n) => re.test(n)).map((n) => join(parent, n)).filter(isDir);
  };
  const name = new RegExp(`^rollout-.+-${escapeRe(threadId)}\\.jsonl$`);
  const found = dirs(join(root, "sessions"), DATE_PART.year).flatMap((y) => dirs(y, DATE_PART.part)).flatMap((m) => dirs(m, DATE_PART.part))
    .flatMap((day) => readdirSync(day).filter((n) => name.test(n)).map((n) => join(day, n)))
    .filter((p) => lstatOrNull(p)?.isFile() === true);
  if (found.length > 1) throw conflict("transcript-ambiguous", `Codex thread ${threadId} has ${found.length} rollouts in ${root}`);
  return found[0] ?? null;
}

const bad = (m: string) => new MacHostError(400, "bad-request", m);

function checkRequest(r: MacConversationCheck): MacConversationCheck {
  if (r === null || typeof r !== "object" || Array.isArray(r)) throw bad("missing conversation check");
  if (r.agent !== "claude" && r.agent !== "codex") throw bad(`agent ${String((r as { agent: unknown }).agent)} is not claude or codex`);
  if (typeof r.conversationId !== "string" || !UUID.test(r.conversationId)) throw bad("conversationId must be a UUID");
  if (r.agent === "codex" && (typeof r.accountId !== "string" || !isSafeName(r.accountId))) throw bad("accountId must be an account id");
  return r;
}

/** Whether the conversation is where a resume on this Mac will look for it: Claude's under the shared projects dir
 *  (every pool profile links it), Codex's in the named account's home only. */
export function checkConversation(cfg: MacConfig, req: MacConversationCheck): MacConversationFound {
  const r = checkRequest(req);
  const ambiguous = (e: unknown) => e instanceof MacHostError && e.code === "transcript-ambiguous";
  try {
    if (r.agent === "claude") {
      try {
        if (findClaudeTranscript(cfg.claudeProjectsDir, r.conversationId) !== null) return { found: true };
      } catch (e) {
        // The mirror refuses a conversation in two folders, so a resume would run on one nobody can read.
        if (ambiguous(e)) return { found: false, reason: `the Claude conversation ${r.conversationId} has its transcript file in more than one Claude projects folder on the Mac, so it is not resumed` };
        throw e;
      }
      return { found: false, reason: `the Claude conversation ${r.conversationId} is not on the Mac` };
    }
    try {
      if (findCodexRollout(join(cfg.codexPoolDir, r.accountId), r.conversationId) !== null) return { found: true };
    } catch (e) {
      if (ambiguous(e)) return { found: false, reason: `the Codex conversation ${r.conversationId} has more than one rollout in Codex account ${r.accountId} on the Mac` };
      throw e;
    }
    return { found: false, reason: `the Codex conversation ${r.conversationId} is not in Codex account ${r.accountId} on the Mac` };
  } catch (e) {
    if (e instanceof MacHostError) throw e;
    throw new MacHostError(500, "fs-failed", (e as Error).message);
  }
}
