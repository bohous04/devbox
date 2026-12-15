// Continuing an ended Mac session on the Mac (POST /api/ended/:id/continue): on its branch at the commit it ended on,
// resuming its conversation when the Mac still has it, handing the transcript off otherwise. The listener finds where
// that branch is now (listener/src/macContinue.ts); devd decides between resume and handoff here.
import { basename } from "node:path";
import type { ContinueMode } from "../../shared/ended";
import { HANDOFF_PATH_TOKEN, type MacAgent, type MacConversationCheck, type MacStartContinue } from "../../shared/macHost";
import { handoffPrompt, handoffTranscript, resumeBlock, TranscriptGone, type EndedRow } from "./endedSessions";
import { ListenerError } from "./listener";
import { MacUnavailableError, type MacOps } from "./macHost";

/** This ended session cannot be continued on the Mac, for the reason given (409). */
export class ContinueRefused extends Error {
  readonly status = 409;
  constructor(message: string) { super(message); this.name = "ContinueRefused"; }
}

/** How the start continues: `start` is MacStartRequest.continue, `prompt` the handoff's first message (none on a
 *  resume). `reason`: why a conversation that should have resumed is handed off; null when it resumes or another agent
 *  takes over. */
export interface MacContinuePlan { mode: ContinueMode; reason: string | null; start: MacStartContinue; prompt?: string }

const NO_HEAD = "devd has no record of the commit this session's branch ended on: it ended before devd recorded it, "
  + "the branch was already gone, or the Mac listener did not report it (update the listener). Its branch cannot be found safely; start a new session instead";

/** `accountId`: the account the new session was leased; a Codex conversation resumes only in the account whose home
 *  holds it. Asks the Mac only where a resume is in question. */
export async function macContinuePlan(mac: Pick<MacOps, "conversation">, row: EndedRow, agent: MacAgent, accountId: string): Promise<MacContinuePlan> {
  if (row.branch === null || !row.branch.startsWith("session/")) {
    throw new ContinueRefused(`this session's branch ${row.branch ?? "(none)"} is not a session branch (session/...), so it is not continued on; start a new session instead`);
  }
  if (row.branch_head === null) throw new ContinueRefused(NO_HEAD);
  // The listener keeps a worktree at <worktreeRoot>/<branch without session/>; one of another name is not this branch's.
  const adoptWorktree = row.kept_worktree !== null && basename(row.kept_worktree) === row.branch.slice("session/".length);
  const on = { branch: row.branch, head: row.branch_head, adoptWorktree };

  let reason: string | null = null;
  // Another agent hands off with no reason: a native conversation is only its own agent's to resume.
  if (agent === row.agent) {
    const block = resumeBlock(row);
    if (block !== null) reason = block.wired ? block.reason : null;
    else if (row.native_harness === "codex" && row.native_account !== accountId) {
      reason = `the Codex conversation is in account ${row.native_account}, and this session got ${accountId}`;
    } else {
      const thread = row.native_thread!;
      const check: MacConversationCheck = row.native_harness === "codex" ? { agent: "codex", accountId, conversationId: thread } : { agent: "claude", conversationId: thread };
      // The listener's answer as it came: one that is neither must not read as either.
      let answer: { found?: unknown; reason?: unknown } | null;
      try { answer = await mac.conversation(check); }
      catch (e) {
        // A listener without the route answers a bare 404 (no code): it predates continuing a session.
        if (e instanceof ListenerError && e.status === 404 && e.code === undefined) throw new MacUnavailableError("the Mac listener predates continuing a session; update it");
        throw e;
      }
      if (answer?.found === true) return { mode: "resume", reason: null, start: { ...on, resume: thread } };
      if (answer?.found !== false || typeof answer.reason !== "string" || answer.reason === "") {
        throw new Error(`the Mac listener answered the conversation check with ${JSON.stringify(answer)}, which is neither found nor a reason`);
      }
      reason = answer.reason;
    }
  }
  let transcript: string;
  try { transcript = handoffTranscript(row); }
  catch (e) {
    if (e instanceof TranscriptGone) throw new ContinueRefused(`there is nothing to hand off: ${e.message}${reason ? `, and ${reason}` : ""}`);
    throw new Error(`the transcript of ${row.id} could not be read: ${(e as Error).message}`);
  }
  return { mode: "handoff", reason, start: { ...on, handoff: transcript }, prompt: handoffPrompt(row, reason, agent, HANDOFF_PATH_TOKEN) };
}
