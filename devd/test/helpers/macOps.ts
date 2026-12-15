import type { Database } from "bun:sqlite";
import type { MacAgent, MacConversationCheck, MacConversationFound, MacEndResult, MacStartRequest, MacStartResult } from "../../../shared/macHost";
import { insertLease } from "../../src/db";
import type { MacOps } from "../../src/macHost";

/** Where FakeOps puts every worktree, as the listener's worktreeRoot. */
export const FAKE_WORKTREE_ROOT = "/Users/o/My-Repositories/.devbox-worktrees";

/** A MacOps that records every call and leases like the real one (a lease row keyed by the session id). A continue
 *  start answers like a current listener: the kept worktree when asked to adopt it, the ended branch otherwise. */
export class FakeOps implements MacOps {
  leased: unknown[][] = []; ensured: [string, string][] = []; started: MacStartRequest[] = [];
  ended: [string, { force: boolean; keepWorktree: boolean }][] = [];
  /** Every conversation check, and what it answers. */
  asked: MacConversationCheck[] = []; found: MacConversationFound = { found: true };
  /** The account `lease` hands out. */
  account = { accountId: "acc1", label: "a@x.cz" };
  notReady?: Error; startError?: unknown; endError?: unknown; conversationError?: unknown;
  /** Replaces the start's answer (an older listener, a set-aside copy). */
  startAnswer?: (req: MacStartRequest) => MacStartResult;
  /** Replaces the end's answer (a kept worktree, a head). */
  endAnswer?: (id: string, o: { force: boolean; keepWorktree: boolean }) => MacEndResult;
  /** Held until released, to read the open's progress in the middle of a step. */
  ensureGate?: Promise<void>; startGate?: Promise<void>;
  constructor(private db: Database) {}
  requireReady() { if (this.notReady) throw this.notReady; }
  requireOnline() {}
  async ensureRepo(repo: string, cloneUrl: string) {
    this.ensured.push([repo, cloneUrl]);
    await this.ensureGate;
    return { path: `/Users/o/My-Repositories/${repo}`, cloned: true };
  }
  lease(agent: MacAgent, sessionId: string, label: string, project: string, repo: string) {
    this.leased.push([agent, sessionId, label, project, repo]);
    insertLease(this.db, { account_id: this.account.accountId, client: "mac", session_id: sessionId, label, created_at: 1, released_at: null });
    return this.account;
  }
  startRequest(x: Parameters<MacOps["startRequest"]>[0]): MacStartRequest {
    return { id: x.id, repoPath: x.repoPath, worktreeName: x.worktreeName, branch: x.branch, agent: x.agent, accountId: x.accountId,
      secret: x.secret, devdUrl: "http://100.64.0.1:4300", env: {}, ...(x.prompt !== undefined ? { prompt: x.prompt } : {}),
      ...(x.continue !== undefined ? { continue: x.continue } : {}) };
  }
  async start(req: MacStartRequest): Promise<MacStartResult> {
    this.started.push(req);
    await this.startGate;
    if (this.startError) throw this.startError;
    if (this.startAnswer) return this.startAnswer(req);
    const c = req.continue;
    if (c === undefined) return { worktree: `${FAKE_WORKTREE_ROOT}/${req.worktreeName}`, branch: req.branch, base: "origin/main", archivedBranch: null, tmux: req.id };
    return { worktree: `${FAKE_WORKTREE_ROOT}/${c.branch.slice("session/".length)}`, branch: c.branch, base: c.head, archivedBranch: null, tmux: req.id,
      continued: c.adoptWorktree ? "kept-worktree" : "branch" };
  }
  async end(id: string, o: { force: boolean; keepWorktree: boolean }): Promise<MacEndResult> {
    this.ended.push([id, o]);
    if (this.endError) throw this.endError;
    if (this.endAnswer) return this.endAnswer(id, o);
    return { keptWorktree: null, head: null };
  }
  async changes() { return []; }
  async conversation(req: MacConversationCheck): Promise<MacConversationFound> {
    this.asked.push(req);
    if (this.conversationError) throw this.conversationError;
    return this.found;
  }
}
