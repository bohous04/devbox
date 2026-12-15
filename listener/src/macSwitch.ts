// Switches a Mac Claude session to another pool account in its own pane, keeping the conversation: /exit, read the
// conversation id from Claude's exit banner, relaunch the pane on the new profile with --resume of that id, and wait
// until the new Claude reports it. devd's account switch (devd/src/accountSwitch.ts) does the same in a VPS container.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { exactExitBannerId, exitDialogShown, resumeDialogState } from "../../shared/claudePane";
import { macTmuxName, type MacSwitchRequest, type MacSwitchResult } from "../../shared/macHost";
import { locateFrom, type PaneAgent } from "../../shared/paneAgent";
import type { MacConfig } from "./config";
import { MacHostError, type Runner } from "./git";
import { findClaudeTranscript, type MacMirror } from "./macMirror";
import { checkAgentEnv, checkClaudeLaunch, SessionEnvError, writeFileAtomic, type MacSessionHost } from "./macSessions";
import { guarded, isSafeName } from "./projects";

// Every wait is measured by the clock: each step also runs a probe (the pane probe alone may take 10 s), so a budget
// counted in steps would stretch. The whole switch stays below devd's 150 s timeout, or devd would report the Mac
// offline while the switch still ran: no wait starts after `totalMs`, and every call and sleep is cut to the time left.
export const SWITCH_WAIT = { exitMs: 30_000, returnMs: 60_000, dialogGoneMs: 15_000, stepMs: 1_000, escapeMs: 5_000, totalMs: 120_000 };
// A hung tmux or ps call must not hold the switch past its budget either.
const CALL_MS = 10_000;
// What a call still gets once the budget is spent: the few that close a switch (C-u after /exit, a key into a dialog)
// still run, each cut to this, so the switch ends within a few seconds of `totalMs`.
export const MIN_CALL_MS = 1_000;
// The agents a Mac session runs. devd's own list also names agents that never run on the Mac.
const PANE_AGENTS = ["claude", "codex"];

const isObject = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);

function checkSwitch(r: MacSwitchRequest): MacSwitchRequest {
  if (!isObject(r)) throw new MacHostError(400, "bad-request", "missing switch request");
  if (typeof r.accountId !== "string" || !isSafeName(r.accountId)) throw new MacHostError(400, "bad-request", `"${String(r.accountId)}" is not a safe account id`);
  checkAgentEnv(r.env);
  checkClaudeLaunch(r.claude);
  return r;
}

const READY_REFUSALS: Record<string, string> = {
  "terminal-has-draft": "the Terminal tab holds a half-written message; send or clear it, then switch",
  "agent-waiting-in-terminal": "Claude waits for an answer in the Terminal tab; answer it, then switch",
};

export class MacAccountSwitch {
  constructor(private readonly d: {
    cfg: MacConfig; run: Runner; sessions: MacSessionHost; mirror: Pick<MacMirror, "pane" | "paneReady">;
    sleep: (ms: number) => Promise<void>; now: () => number;
  }) {}

  async switchAccount(id: string, raw: MacSwitchRequest): Promise<MacSwitchResult> {
    try {
      return await guarded(async () => {
        const req = checkSwitch(raw);
        return this.d.sessions.asSwitch(id, () => this.doSwitch(id, req));
      });
    } catch (e) {
      throw this.withAccount(id, e);
    }
  }

  // devd records the session's account from this: a failure after the relaunch leaves the session on the new account,
  // one before it on the old. Read when the error is answered, from the same record a later switch compares against.
  private withAccount(id: string, e: unknown): unknown {
    if (!(e instanceof MacHostError)) return e;
    // Another start, end or switch of the session owns its record then: one mid-switch may write an account it later
    // rolls back, and devd would move the lease to it.
    if (/^(?:start|end|switch)-in-progress$/.test(e.code)) return e;
    let session;
    try { session = this.d.sessions.session(id); }
    catch (r) {
      e.message += `; the session's recorded account could not be read: ${(r as Error).message}`;
      return e;
    }
    if (session) e.accountId = session.accountId;
    return e;
  }

  private async doSwitch(id: string, req: MacSwitchRequest): Promise<MacSwitchResult> {
    const { cfg, sessions, now } = this.d;
    const deadline = now() + SWITCH_WAIT.totalMs;
    const session = sessions.session(id);
    if (!session) throw new MacHostError(404, "no-session", `no session ${id} on the Mac`);
    if (session.agent !== "claude") throw new MacHostError(409, "wrong-agent", "Codex account switching is not available for Mac sessions");
    const profile = sessions.claudeProfile(req.accountId);
    const pane = await this.paneAgent(id, deadline);
    if (pane.kind !== "claude") {
      throw new MacHostError(409, "no-agent", pane.kind === "no-pane" ? `${id} has no tmux pane on the Mac` : `no Claude runs in the pane of ${id}`);
    }
    if (pane.sid === null) {
      throw new MacHostError(409, "conversation-unknown", `Claude in ${id} names no conversation it is on (its session file is missing or of another process)`);
    }
    if (pane.status !== "idle") {
      throw new MacHostError(409, "agent-busy", `Claude in ${id} is ${pane.status ?? "in an unknown state"}; switch once it is idle`);
    }
    if (pane.inMode) throw new MacHostError(409, "pane-busy", `the Terminal tab of ${id} is scrolled back; leave copy mode, then switch`);
    const sid = pane.sid;
    if (session.accountId === req.accountId) return { outcome: "already-on-account", conversationId: sid };
    // --resume needs the transcript; a conversation that never had a turn has none yet.
    if (findClaudeTranscript(cfg.claudeProjectsDir, sid) === null) {
      throw new MacHostError(409, "nothing-to-resume", `conversation ${sid} has no transcript on this Mac yet; send it a message, then switch`);
    }
    // Before /exit: a relaunch on a profile that never opened this repo would otherwise stop at the trust question.
    sessions.trustClaudeRepo(profile, session.repoPath);
    // Read before /exit: once Claude exited, a relaunch that cannot run leaves the owner to resume it by hand.
    let path: string;
    try { path = await sessions.sessionPath(id, this.callMs(deadline)); }
    catch (e) { throw e instanceof MacHostError ? new MacHostError(e.status, e.code, `${e.message}; nothing was typed`) : e; }
    const settingsPath = join(cfg.sessionsDir, id, "settings.json");
    const oldSettings = readFileSync(settingsPath, "utf8");
    const before = await this.capture(id, true, deadline);
    // `idle` is Claude's state, not the prompt's: a half-written message would turn /exit into a prompt on the old account.
    const ready = await this.d.mirror.paneReady(id, { pid: pane.pid, start: pane.start, agents: PANE_AGENTS, kind: "claude", thread: "" }, this.callMs(deadline));
    if ("error" in ready) {
      throw new MacHostError(409, ready.error, `${READY_REFUSALS[ready.error] ?? `the pane of ${id} is not ready for /exit (${ready.error})`}; nothing was typed`);
    }

    await this.keys(id, deadline, "-l", "/exit");
    await this.keys(id, deadline, "Enter");
    await this.waitForExit(id, pane.pid, session.accountId, deadline);
    if (exactExitBannerId(before, await this.capture(id, true, deadline)) !== sid) {
      throw new MacHostError(409, "unknown-session",
        `Claude exited, but its exit banner did not name conversation ${sid}; nothing was relaunched. Resume it in the Terminal tab.`);
    }

    await this.relaunch(id, sid, req, profile, path, { settingsPath, settings: oldSettings, accountId: session.accountId }, deadline);
    return this.waitForReturn(id, pane.pid, sid, req.accountId, deadline);
  }

  private async paneAgent(id: string, deadline: number): Promise<PaneAgent> {
    // A Codex home is never read here; only the kind of agent counts.
    const pane = locateFrom(await this.d.mirror.pane(id, this.callMs(deadline)), () => false, PANE_AGENTS);
    if (pane === null) throw new MacHostError(502, "probe-failed", `the pane probe of ${id} printed something else than a pane`);
    return pane;
  }

  private async waitForExit(id: string, pid: number, account: string, deadline: number): Promise<void> {
    const { now } = this.d;
    const until = Math.min(now() + SWITCH_WAIT.exitMs, deadline);
    while (now() < until) {
      await this.step(until);
      if (!(await this.alive(id, pid, deadline))) return;
      // Claude asks before stopping background work; the switch never stops or backgrounds it: Esc is "Stay".
      if (exitDialogShown(await this.capture(id, false, deadline))) {
        await this.keys(id, deadline, "Escape");
        const closed = await this.waitUntil(Math.min(now() + SWITCH_WAIT.escapeMs, deadline), async () => !exitDialogShown(await this.capture(id, false, deadline)));
        throw new MacHostError(409, "did-not-exit", `Claude has background work running; it was left as it was on account ${account}`
          + (closed ? "" : ", but its exit dialog still shows in the Terminal tab"));
      }
    }
    // /exit may still sit in the prompt; clear it so it is not sent later.
    await this.keys(id, deadline, "C-u");
    throw new MacHostError(409, "did-not-exit", `Claude did not exit within ${SWITCH_WAIT.exitMs / 1000} s; it was left running on account ${account}`);
  }

  // Both files are written before the respawn, so the new Claude reads the new account's settings and the pane probe
  // reads the new profile; a respawn that fails puts them back.
  private async relaunch(id: string, sid: string, req: MacSwitchRequest, profile: string, path: string,
    old: { settingsPath: string; settings: string; accountId: string }, deadline: number): Promise<void> {
    const { sessions } = this.d;
    try {
      sessions.writeClaudeSettings(id, req.env, req.claude.denyTools);
      sessions.recordAccount(id, req.accountId);
      await sessions.relaunchClaude(id, { profile, env: req.env, mcpConfig: req.claude.mcpConfig, resume: sid, path, timeoutMs: this.callMs(deadline) });
    } catch (e) {
      if (e instanceof SessionEnvError) {
        throw new MacHostError(500, "tmux-failed", `Claude runs on account ${req.accountId} now, but new panes of ${id} would start on the old account: ${e.message}`);
      }
      const err = e instanceof MacHostError ? e : new MacHostError(500, "fs-failed", (e as Error).message);
      const failed: string[] = [];
      for (const undo of [() => writeFileAtomic(old.settingsPath, old.settings), () => sessions.recordAccount(id, old.accountId)]) {
        try { undo(); } catch (u) { failed.push((u as Error).message); }
      }
      throw new MacHostError(err.status, err.code, `${err.message}; nothing was relaunched: resume conversation ${sid} in the Terminal tab`
        + (failed.length ? `; restoring the session's files failed: ${failed.join("; ")}` : ""));
    }
  }

  // A Claude that names the conversation may still be about to show its resume dialog (its session file can come
  // first): `restarted` needs the conversation seen on the new process, then a later viewport without the dialog and
  // an idle Claude. A dialog that shows up meanwhile is answered like the first.
  private async waitForReturn(id: string, oldPid: number, sid: string, account: string, deadline: number): Promise<MacSwitchResult> {
    const { now } = this.d;
    const until = Math.min(now() + SWITCH_WAIT.returnMs, deadline);
    let seen = false;
    while (now() < until) {
      await this.step(until);
      const dialog = resumeDialogState(await this.capture(id, false, deadline));
      if (dialog.kind === "unparsed") throw this.stuck(account, "Claude's resume dialog shows options the switch does not know");
      if (dialog.kind === "ready") {
        await this.answerResume(id, dialog.steps, account, deadline);
        continue;
      }
      const pane = await this.paneAgent(id, deadline);
      const back = pane.kind === "claude" && pane.pid !== oldPid && pane.sid === sid;
      if (back && seen && pane.status === "idle") return { outcome: "restarted", conversationId: sid };
      seen = back;
    }
    throw new MacHostError(500, "did-not-return",
      `Claude was relaunched on account ${account}, but it did not come back idle on conversation ${sid} within ${SWITCH_WAIT.returnMs / 1000} s; look at the Terminal tab`);
  }

  // "Resume full session as-is", as devd's upkeep answers it: a summary would compress the conversation for good.
  private async answerResume(id: string, steps: number, account: string, deadline: number): Promise<void> {
    for (let i = 0; i < Math.abs(steps); i++) await this.keys(id, deadline, steps > 0 ? "Down" : "Up");
    // Read again before Enter: an arrow that was not delivered would confirm the summary.
    const again = resumeDialogState(await this.capture(id, false, deadline));
    if (again.kind !== "ready" || again.steps !== 0) throw this.stuck(account, "the cursor of Claude's resume dialog did not reach the full session; nothing was confirmed");
    await this.keys(id, deadline, "Enter");
    const { now } = this.d;
    const gone = await this.waitUntil(Math.min(now() + SWITCH_WAIT.dialogGoneMs, deadline),
      async () => resumeDialogState(await this.capture(id, false, deadline)).kind === "absent");
    if (!gone) throw this.stuck(account, "Claude's resume dialog stayed open after it was confirmed");
  }

  private stuck(account: string, why: string): MacHostError {
    return new MacHostError(500, "stuck-on-dialog", `Claude was relaunched on account ${account}, but ${why}; answer it in the Terminal tab`);
  }

  private async waitUntil(until: number, done: () => Promise<boolean>): Promise<boolean> {
    while (this.d.now() < until) {
      await this.step(until);
      if (await done()) return true;
    }
    return false;
  }

  private step(until: number): Promise<void> {
    return this.d.sleep(Math.min(SWITCH_WAIT.stepMs, Math.max(0, until - this.d.now())));
  }

  private callMs(deadline: number): number {
    return Math.min(CALL_MS, Math.max(MIN_CALL_MS, deadline - this.d.now()));
  }

  private tmux(...args: string[]) { return [this.d.cfg.tmuxBin, "-u", "-L", this.d.cfg.tmuxSocket, ...args]; }

  // The history (-S) for the exit banner: Claude clears the screen on /exit, so the banner lands above the viewport.
  // Dialogs are read from the viewport only, where a stale one in the history cannot count.
  private async capture(id: string, history: boolean, deadline: number): Promise<string> {
    const r = await this.d.run(this.tmux("capture-pane", "-p", "-J", ...(history ? ["-S", "-200"] : []), "-t", `=${macTmuxName(id)}:`),
      { timeoutMs: this.callMs(deadline) });
    if (r.code !== 0) throw new MacHostError(500, "tmux-failed", `tmux capture-pane of ${id} failed: ${r.stderr.trim()}`);
    return r.stdout;
  }

  private async keys(id: string, deadline: number, ...keys: string[]): Promise<void> {
    const r = await this.d.run(this.tmux("send-keys", "-t", `=${macTmuxName(id)}:`, ...keys), { timeoutMs: this.callMs(deadline) });
    if (r.code !== 0) throw new MacHostError(500, "tmux-failed", `tmux send-keys ${keys.join(" ")} to ${id} failed: ${r.stderr.trim()}`);
  }

  // ps exits 1 when no process has the pid.
  private async alive(id: string, pid: number, deadline: number): Promise<boolean> {
    const r = await this.d.run([this.d.cfg.psBin, "-o", "pid=", "-p", String(pid)], { timeoutMs: this.callMs(deadline) });
    if (r.code === 0) return true;
    if (r.code === 1) return false;
    throw new MacHostError(500, "ps-failed", `ps of Claude's pid ${pid} failed: ${r.stderr.trim()}; /exit was typed into ${id}, look at the Terminal tab`);
  }
}
