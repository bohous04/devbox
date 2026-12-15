import { beforeEach, expect, test } from "bun:test";
import { mkdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { MacSwitchRequest, MacTypeRequest, MacTypeResult } from "../../shared/macHost";
import { MacAccountSwitch, MIN_CALL_MS, SWITCH_WAIT } from "../src/macSwitch";
import {
  callOpts, calls, cfg, claudeBin, claudePool, envOf, fake, host, launcher, newSession, repoRoot, req, run, SESSION_PATH, sessionsDir, tmuxBin, tmuxCalls,
  useMacHostFixture, wtRoot,
} from "./helpers/macHostFixture";

useMacHostFixture();

const ID = "dev-mac-notes";
const SID = "5f0c2a8e-1b7d-4c3e-9a01-2b3c4d5e6f70";
const OTHER = "5f0c2a8e-1b7d-4c3e-9a01-2b3c4d5e6f71";
const START = "Mon Dec 14 22:08:57 2026";
const PANE = (pid: number, status = "idle", sid = SID) => ({ pane: { pid: 10, inMode: false, title: "dev" },
  procs: [[10, 1, "sh", START], [pid, 10, "claude", START]], claude: { [String(pid)]: { sid, status } }, codex: {} });
const NO_CLAUDE = { pane: { pid: 10, inMode: false, title: "dev" }, procs: [[10, 1, "sh", START]], claude: {}, codex: {} };
const BANNER = `Resume this session with:\nclaude --resume ${SID}\n`;
const reqFor = (accountId: string): MacSwitchRequest => ({ accountId, env: { OTEL_RESOURCE_ATTRIBUTES: `devbox.session.id=${ID},devbox.account=${accountId}` },
  claude: { mcpConfig: '{"mcpServers":{"plane":{}}}', denyTools: ["mcp__plane__delete_work_item"] } });
const REQ_ACC1 = reqFor("acc1"), REQ_ACC2 = reqFor("acc2");
const DIALOG = (cursorOnFull: boolean) => [
  "Resuming the full session will consume about 180k tokens.",
  `  ${cursorOnFull ? "  " : "❯ "}1. Resume from summary (recommended)`,
  `  ${cursorOnFull ? "❯ " : "  "}2. Resume full session as-is`,
  "    3. Don't ask me again",
  "Enter to confirm · Esc to cancel",
].join("\n");
const EXIT_DIALOG = "Background tasks are still running.\n❯ 1. Exit and stop tasks\n  2. Move to background and exit\n  3. Stay\nEnter to confirm · Esc to cancel\n";

let clock: number, sleeps: number;
let mirror: { answers: unknown[]; paneMs: number; gate: Promise<void> | null; ready: MacTypeResult; readyCalls: [string, Omit<MacTypeRequest, "text">][];
  paneTimeouts: number[]; pane(id: string, timeoutMs: number): Promise<unknown>; paneReady(id: string, x: Omit<MacTypeRequest, "text">): Promise<MacTypeResult> };
// How long each tmux or ps call takes on the fake clock (cut to the call's timeout, as the runner kills it then).
let callCost: number;
// The pane: the history (-S) capture shows `before` until Claude exited and `after` once it did; a viewport capture takes
// the next of `viewport` (the last one stays). `exits`: whether /exit + Enter ends Claude.
let screens: { before: string; after: string; viewport: string[] };
let tmux: { sent: string[][]; exits: boolean; exited: boolean; respawnFails: boolean; setEnvFails: boolean; showEnvFails: boolean };
// The environment the start gave the tmux session; show-environment answers from it.
let sessionEnv: Record<string, string>;
let sw: MacAccountSwitch;

const sessionJson = () => JSON.parse(readFileSync(join(sessionsDir, ID, "session.json"), "utf8"));
const settingsText = () => readFileSync(join(sessionsDir, ID, "settings.json"), "utf8");
const respawned = () => tmuxCalls.some((c) => c.includes("respawn-pane"));

function answerTmux(cmd: string[]) {
  const ok = (stdout = "") => ({ code: 0, stdout, stderr: "" });
  const sub = cmd[4];
  if (sub === "capture-pane") {
    if (cmd.includes("-S")) return ok(tmux.exited ? screens.after : screens.before);
    return ok(screens.viewport.length > 1 ? screens.viewport.shift()! : (screens.viewport[0] ?? ""));
  }
  if (sub === "send-keys") {
    const keys = cmd.slice(cmd.indexOf("-t") + 2);
    tmux.sent.push(keys);
    if (keys[0] === "Enter" && tmux.sent.at(-2)?.[1] === "/exit" && tmux.exits) tmux.exited = true;
    return ok();
  }
  if (sub === "show-environment") {
    if (tmux.showEnvFails) return { code: 1, stdout: "", stderr: "no server\n" };
    const k = cmd.at(-1)!;
    return k in sessionEnv ? ok(`${k}=${sessionEnv[k]}\n`) : { code: 1, stdout: "", stderr: `unknown variable: ${k}\n` };
  }
  if (sub === "respawn-pane") return tmux.respawnFails ? { code: 1, stdout: "", stderr: "can't find pane\n" } : ok();
  if (sub === "set-environment") return tmux.setEnvFails ? { code: 1, stdout: "", stderr: "no server\n" } : ok();
  return undefined;
}

beforeEach(async () => {
  clock = 1_000_000; sleeps = 0; callCost = 0;
  mirror = {
    answers: [PANE(20), PANE(30)], paneMs: 0, gate: null, ready: { ok: true }, readyCalls: [], paneTimeouts: [],
    async pane(_id, timeoutMs) {
      if (this.gate) await this.gate;
      this.paneTimeouts.push(timeoutMs);
      clock += Math.min(this.paneMs, timeoutMs);
      return this.answers.length > 1 ? this.answers.shift() : this.answers[0];
    },
    async paneReady(id, x) { this.readyCalls.push([id, x]); return this.ready; },
  };
  screens = { before: "prompt", after: `prompt\n${BANNER}$ `, viewport: [""] };
  tmux = { sent: [], exits: true, exited: false, respawnFails: false, setEnvFails: false, showEnvFails: false };
  await host.start(req({ id: ID, worktreeName: "notes-1", branch: "session/notes-1", accountId: "acc1" }));
  sessionEnv = envOf(newSession()!);
  mkdirSync(join(claudePool, "acc2"));
  symlinkSync(cfg.claudeProjectsDir, join(claudePool, "acc2", "projects"));
  mkdirSync(join(cfg.claudeProjectsDir, "-wt"), { recursive: true });
  writeFileSync(join(cfg.claudeProjectsDir, "-wt", `${SID}.jsonl`), '{"type":"user"}\n');
  tmuxCalls.length = 0;
  fake.intercept = (cmd, o) => {
    // Only the switch times its calls; the host's own (an end's kill-session) take no time here.
    if (o?.timeoutMs !== undefined) clock += Math.min(callCost, o.timeoutMs);
    if (cmd[0] === tmuxBin) return answerTmux(cmd);
    if (cmd[0] === cfg.psBin) return tmux.exited ? { code: 1, stdout: "", stderr: "" } : { code: 0, stdout: "   20\n", stderr: "" };
    return undefined;
  };
  sw = new MacAccountSwitch({ cfg, run, sessions: host, mirror, sleep: async (ms) => { sleeps++; clock += ms; }, now: () => clock });
});

test("switch exits Claude, relaunches it on the target profile with --resume of the same conversation and confirms it", async () => {
  mirror.answers = [PANE(20), PANE(30)]; screens.before = "prompt"; screens.after = `prompt\n${BANNER}$ `;
  const before = sessionJson();
  expect(await sw.switchAccount(ID, REQ_ACC2)).toEqual({ outcome: "restarted", conversationId: SID });
  expect(tmux.sent).toEqual([["-l", "/exit"], ["Enter"]]);
  // The draft check ran on the very process /exit then went to.
  expect(mirror.readyCalls).toEqual([[ID, { pid: 20, start: START, agents: ["claude", "codex"], kind: "claude", thread: "" }]]);
  const respawn = tmuxCalls.find((c) => c.includes("respawn-pane"))!;
  expect(respawn.slice(0, 9)).toEqual([tmuxBin, "-u", "-L", "devbox", "respawn-pane", "-k", "-t", `=${ID}:`, "-c"]);
  expect(respawn[9]).toBe(join(wtRoot, "notes-1"));
  expect(respawn).toContain(`CLAUDE_CONFIG_DIR=${join(claudePool, "acc2")}`);
  expect(respawn).toContain(`OTEL_RESOURCE_ATTRIBUTES=${REQ_ACC2.env.OTEL_RESOURCE_ATTRIBUTES}`);
  expect(respawn.slice(respawn.indexOf("/bin/sh"))).toEqual(["/bin/sh", launcher, claudeBin, "--dangerously-skip-permissions",
    "--settings", join(sessionsDir, ID, "settings.json"), "--mcp-config", REQ_ACC2.claude.mcpConfig, "--resume", SID]);
  expect(respawn.slice(-2)).toEqual(["--resume", SID]);
  // The session's own environment follows only after the respawn (a failed one leaves it as it was).
  const setEnv = tmuxCalls.filter((c) => c.includes("set-environment"));
  expect(setEnv).toEqual([
    [tmuxBin, "-u", "-L", "devbox", "set-environment", "-t", `=${ID}`, "OTEL_RESOURCE_ATTRIBUTES", REQ_ACC2.env.OTEL_RESOURCE_ATTRIBUTES!],
    [tmuxBin, "-u", "-L", "devbox", "set-environment", "-t", `=${ID}`, "CLAUDE_CONFIG_DIR", join(claudePool, "acc2")],
  ]);
  expect(tmuxCalls.indexOf(respawn)).toBeLessThan(tmuxCalls.indexOf(setEnv[0]!));
  // The relaunched Claude keeps the start's srv socket and PATH: tmux takes the pane's PATH from its client, so the
  // respawn runs with the session's; neither is replaced in the session's environment.
  expect(sessionEnv.SRV_AGENT_SOCK).toBe(join(sessionsDir, ID, "ssh-agent.sock"));
  expect(callOpts[calls.indexOf(respawn)]!.env).toEqual({ PATH: `${join(repoRoot, "listener", "session-bin")}:${SESSION_PATH}` });
  expect(respawn.some((a) => a.startsWith("PATH=") || a.startsWith("SRV_AGENT_SOCK="))).toBe(false);
  // The PATH is read before anything is typed.
  expect(tmuxCalls.findIndex((c) => c.includes("show-environment"))).toBeLessThan(tmuxCalls.findIndex((c) => c.includes("send-keys")));
  expect(host.session(ID)!.accountId).toBe("acc2");
  expect(sessionJson()).toEqual({ ...before, accountId: "acc2" });
  const settings = JSON.parse(settingsText());
  expect(settings.env.OTEL_RESOURCE_ATTRIBUTES).toBe(REQ_ACC2.env.OTEL_RESOURCE_ATTRIBUTES);
  expect(settings.permissions.deny).toEqual(["mcp__plane__delete_work_item"]);
  expect(statSync(join(sessionsDir, ID, "settings.json")).mode & 0o777).toBe(0o600);
  expect(statSync(join(sessionsDir, ID, "session.json")).mode & 0o777).toBe(0o600);
  expect(host.switching(ID)).toBe(false);
  // The relaunch on a profile that never opened this repo does not stop at Claude's trust question.
  expect(JSON.parse(readFileSync(join(claudePool, "acc2", ".claude.json"), "utf8"))).toEqual({ projects: { [before.repoPath]: { hasTrustDialogAccepted: true } } });
});

test("recordAccount rewrites only accountId: every other key of session.json stays, an unknown one too", () => {
  const file = join(sessionsDir, ID, "session.json");
  const withExtra = { ...sessionJson(), devdUrl: "http://100.64.0.1:4300", future: { nested: [1, 2] } };
  writeFileSync(file, JSON.stringify(withExtra, null, 2) + "\n", { mode: 0o600 });
  host.recordAccount(ID, "acc2");
  const after = sessionJson();
  expect(after.accountId).toBe("acc2");
  for (const k of Object.keys(withExtra).filter((k) => k !== "accountId")) expect(JSON.stringify(after[k])).toBe(JSON.stringify(withExtra[k as keyof typeof withExtra]));
  expect(Object.keys(after).sort()).toEqual(Object.keys(withExtra).sort());
  expect(statSync(file).mode & 0o777).toBe(0o600);
  expect(() => host.recordAccount("dev-none", "acc2")).toThrow(expect.objectContaining({ status: 404, code: "no-session" }));
  expect(() => host.recordAccount(ID, "../acc2")).toThrow(expect.objectContaining({ status: 400, code: "bad-request" }));
});

test("a busy or waiting agent refuses the switch before anything is typed", async () => {
  for (const status of ["busy", "waiting"]) {
    mirror.answers = [PANE(20, status)];
    // Refused before /exit: the session is still on its old account, and the error says so.
    await expect(sw.switchAccount(ID, REQ_ACC2)).rejects.toMatchObject({ status: 409, code: "agent-busy", accountId: "acc1" });
  }
  expect(tmux.sent).toEqual([]);
  expect(mirror.readyCalls).toEqual([]);
});

test("a missing or unlinked target profile, a Codex session, an unknown session or a pane in copy mode refuses before anything is typed", async () => {
  const refused = async (id: string, r: MacSwitchRequest, status: number, code: string, message?: string) => {
    await expect(sw.switchAccount(id, r)).rejects.toMatchObject({ status, code, ...(message ? { message } : {}) });
    expect(tmux.sent).toEqual([]);
    expect(respawned()).toBe(false);
    expect(sessionJson().accountId).toBe("acc1");
  };
  await refused(ID, reqFor("acc3"), 409, "profile-missing");

  mkdirSync(join(claudePool, "acc4", "projects"), { recursive: true });
  await refused(ID, reqFor("acc4"), 409, "profile-projects");

  writeFileSync(join(claudePool, "acc2", ".claude.json"), "{not json");
  await refused(ID, REQ_ACC2, 500, "profile-unreadable");
  expect(readFileSync(join(claudePool, "acc2", ".claude.json"), "utf8")).toBe("{not json");
  rmSync(join(claudePool, "acc2", ".claude.json"));

  const codexDir = join(sessionsDir, "dev-mac-codex");
  mkdirSync(codexDir, { mode: 0o700 });
  writeFileSync(join(codexDir, "session.json"), JSON.stringify({ id: "dev-mac-codex", repoPath: "/r", worktree: join(wtRoot, "codex-1"),
    branch: "session/codex-1", tmux: "dev-mac-codex", agent: "codex", accountId: "acc1" }));
  await refused("dev-mac-codex", REQ_ACC2, 409, "wrong-agent", "Codex account switching is not available for Mac sessions");

  await refused("dev-none", REQ_ACC2, 404, "no-session");

  mirror.answers = [{ ...PANE(20), pane: { pid: 10, inMode: true, title: "dev" } }];
  await refused(ID, REQ_ACC2, 409, "pane-busy");

  mirror.answers = [NO_CLAUDE];
  await refused(ID, REQ_ACC2, 409, "no-agent");

  mirror.answers = [{ ...PANE(20), claude: {} }];
  await refused(ID, REQ_ACC2, 409, "conversation-unknown");

  mirror.answers = [PANE(20)];
  rmSync(join(cfg.claudeProjectsDir, "-wt", `${SID}.jsonl`));
  await refused(ID, REQ_ACC2, 409, "nothing-to-resume");
  expect(mirror.readyCalls).toEqual([]);
});

test("a request the start would refuse is a 400 before anything is read or typed", async () => {
  for (const bad of [
    { ...REQ_ACC2, accountId: "../acc2" },
    { ...REQ_ACC2, env: { DEVD_SESSION_ID: "dev-other" } },
    { ...REQ_ACC2, claude: { mcpConfig: "not json", denyTools: [] } },
    { ...REQ_ACC2, claude: undefined },
    null,
  ]) {
    await expect(sw.switchAccount(ID, bad as MacSwitchRequest)).rejects.toMatchObject({ status: 400, code: "bad-request", accountId: "acc1" });
  }
  expect(mirror.readyCalls).toEqual([]);
  expect(tmux.sent).toEqual([]);
});

test("a half-written message or a question in the Terminal tab refuses before /exit is typed", async () => {
  for (const error of ["terminal-has-draft", "agent-waiting-in-terminal"]) {
    mirror.answers = [PANE(20)]; mirror.ready = { error };
    await expect(sw.switchAccount(ID, REQ_ACC2)).rejects.toMatchObject({ status: 409, code: error });
  }
  expect(tmux.sent).toEqual([]);
  expect(sessionJson().accountId).toBe("acc1");
});

test("already on the target account: nothing is typed", async () => {
  mirror.answers = [PANE(20)];
  expect(await sw.switchAccount(ID, REQ_ACC1)).toEqual({ outcome: "already-on-account", conversationId: SID });
  expect(tmux.sent).toEqual([]);
  // Checked before the transcript: a conversation with no turn yet is still on that account.
  rmSync(join(cfg.claudeProjectsDir, "-wt", `${SID}.jsonl`));
  expect(await sw.switchAccount(ID, REQ_ACC1)).toEqual({ outcome: "already-on-account", conversationId: SID });
  expect(tmux.sent).toEqual([]);
});

test("an exit banner that names another conversation leaves the pane at the shell and relaunches nothing", async () => {
  screens.after = `prompt\nResume this session with:\nclaude --resume ${OTHER}\n$ `;
  await expect(sw.switchAccount(ID, REQ_ACC2)).rejects.toMatchObject({ status: 409, code: "unknown-session",
    message: `Claude exited, but its exit banner did not name conversation ${SID}; nothing was relaunched. Resume it in the Terminal tab.` });
  expect(respawned()).toBe(false);
  expect(host.session(ID)!.accountId).toBe("acc1");
  // A banner already in the history before /exit is not this exit's.
  screens.before = `prompt\n${BANNER}$ `; screens.after = `prompt\n${BANNER}$ `; tmux.exited = false;
  await expect(sw.switchAccount(ID, REQ_ACC2)).rejects.toMatchObject({ status: 409, code: "unknown-session" });
  expect(respawned()).toBe(false);
});

test("Claude that does not exit in time is left running; a background-work dialog is cancelled with Escape", async () => {
  tmux.exits = false;
  await expect(sw.switchAccount(ID, REQ_ACC2)).rejects.toMatchObject({ status: 409, code: "did-not-exit",
    message: `Claude did not exit within ${SWITCH_WAIT.exitMs / 1000} s; it was left running on account acc1` });
  expect(tmux.sent).toEqual([["-l", "/exit"], ["Enter"], ["C-u"]]);
  expect(respawned()).toBe(false);
  expect(sessionJson().accountId).toBe("acc1");

  tmux.sent = [];
  screens.viewport = [EXIT_DIALOG, EXIT_DIALOG, "prompt"];
  await expect(sw.switchAccount(ID, REQ_ACC2)).rejects.toMatchObject({ status: 409, code: "did-not-exit",
    message: "Claude has background work running; it was left as it was on account acc1" });
  expect(tmux.sent).toEqual([["-l", "/exit"], ["Enter"], ["Escape"]]);
  expect(respawned()).toBe(false);

  tmux.sent = [];
  screens.viewport = [EXIT_DIALOG];
  await expect(sw.switchAccount(ID, REQ_ACC2)).rejects.toMatchObject({ status: 409, code: "did-not-exit",
    message: "Claude has background work running; it was left as it was on account acc1, but its exit dialog still shows in the Terminal tab" });
  expect(tmux.sent.at(-1)).toEqual(["Escape"]);
});

test("the resume dialog is answered with the full session, read again before Enter", async () => {
  screens.viewport = [DIALOG(false), DIALOG(true), ""];
  expect(await sw.switchAccount(ID, REQ_ACC2)).toEqual({ outcome: "restarted", conversationId: SID });
  expect(tmux.sent).toEqual([["-l", "/exit"], ["Enter"], ["Down"], ["Enter"]]);
});

test("a resume dialog that cannot be parsed is stuck-on-dialog, with nothing pressed", async () => {
  screens.viewport = ["Resuming the full session will consume about 180k tokens.\nsomething else\nEnter to confirm · Esc to cancel"];
  await expect(sw.switchAccount(ID, REQ_ACC2)).rejects.toMatchObject({ status: 500, code: "stuck-on-dialog" });
  expect(tmux.sent).toEqual([["-l", "/exit"], ["Enter"]]);
  // The account is the one the pane was launched on.
  expect(sessionJson().accountId).toBe("acc2");
});

test("an arrow that did not move the cursor is never confirmed", async () => {
  screens.viewport = [DIALOG(false), DIALOG(false)];
  await expect(sw.switchAccount(ID, REQ_ACC2)).rejects.toMatchObject({ status: 500, code: "stuck-on-dialog" });
  expect(tmux.sent).toEqual([["-l", "/exit"], ["Enter"], ["Down"]]);
});

test("a confirmed dialog that stays on screen is stuck-on-dialog", async () => {
  screens.viewport = [DIALOG(false), DIALOG(true), DIALOG(true)];
  await expect(sw.switchAccount(ID, REQ_ACC2)).rejects.toMatchObject({ status: 500, code: "stuck-on-dialog" });
  expect(tmux.sent).toEqual([["-l", "/exit"], ["Enter"], ["Down"], ["Enter"]]);
});

test("a relaunch that never reports the conversation from a new process is did-not-return", async () => {
  mirror.answers = [PANE(20), NO_CLAUDE];
  await expect(sw.switchAccount(ID, REQ_ACC2)).rejects.toMatchObject({ status: 500, code: "did-not-return", accountId: "acc2" });
  // session.json says acc2: the pane was launched on it.
  expect(sessionJson().accountId).toBe("acc2");

  // A Claude on the old pid, or one on another conversation, is not the relaunch.
  for (const answer of [PANE(20), PANE(30, "idle", OTHER)]) {
    host.recordAccount(ID, "acc1");
    tmux.exited = false; mirror.answers = [PANE(20), answer];
    await expect(sw.switchAccount(ID, REQ_ACC2)).rejects.toMatchObject({ status: 500, code: "did-not-return" });
  }
});

test("a failed respawn restores session.json and settings.json and says nothing was relaunched", async () => {
  const settings = settingsText();
  tmux.respawnFails = true;
  const failed = sw.switchAccount(ID, REQ_ACC2);
  await expect(failed).rejects.toMatchObject({ status: 500, code: "tmux-failed", accountId: "acc1" });
  await expect(failed).rejects.toThrow(/respawn-pane failed: can't find pane.*nothing was relaunched/);
  expect(sessionJson().accountId).toBe("acc1");
  expect(settingsText()).toBe(settings);
  expect(tmuxCalls.some((c) => c.includes("set-environment"))).toBe(false);
});

test("a session PATH tmux cannot answer, or an unset one, refuses the switch before /exit with nothing typed", async () => {
  tmux.showEnvFails = true;
  const failed = sw.switchAccount(ID, REQ_ACC2);
  await expect(failed).rejects.toMatchObject({ status: 500, code: "tmux-failed", accountId: "acc1" });
  await expect(failed).rejects.toThrow(`the PATH of ${ID} could not be read from tmux: no server; nothing was typed`);
  tmux.showEnvFails = false;
  delete sessionEnv.PATH;
  await expect(sw.switchAccount(ID, REQ_ACC2)).rejects.toMatchObject({ status: 500, code: "tmux-failed", accountId: "acc1",
    message: `the PATH of ${ID} could not be read from tmux: unknown variable: PATH; nothing was typed` });
  expect(tmux.sent).toEqual([]);
  expect(respawned()).toBe(false);
  expect(sessionJson().accountId).toBe("acc1");
});

test("a set-environment that fails after the respawn keeps the new account and says new panes would start on the old one", async () => {
  tmux.setEnvFails = true;
  const failed = sw.switchAccount(ID, REQ_ACC2);
  await expect(failed).rejects.toMatchObject({ status: 500, code: "tmux-failed", accountId: "acc2" });
  await expect(failed).rejects.toThrow(`Claude runs on account acc2 now, but new panes of ${ID} would start on the old account`);
  expect(sessionJson().accountId).toBe("acc2");
  expect(JSON.parse(settingsText()).env.OTEL_RESOURCE_ATTRIBUTES).toBe(REQ_ACC2.env.OTEL_RESOURCE_ATTRIBUTES);
});

test("every wait is measured by the clock: a slow pane probe ends in did-not-return before the whole switch's budget", async () => {
  mirror.answers = [PANE(20), NO_CLAUDE]; mirror.paneMs = 10_000;
  const t0 = clock;
  await expect(sw.switchAccount(ID, REQ_ACC2)).rejects.toMatchObject({ status: 500, code: "did-not-return" });
  expect(clock - t0).toBeLessThanOrEqual(SWITCH_WAIT.totalMs);
  // Counted in steps, 60 waits of 11 s each would have run for 11 minutes.
  expect(sleeps).toBeLessThan(SWITCH_WAIT.returnMs / SWITCH_WAIT.stepMs);
});

test("a resume dialog that shows up after the new Claude named the conversation is answered before restarted", async () => {
  screens.viewport = ["", DIALOG(false), DIALOG(true), ""];
  expect(await sw.switchAccount(ID, REQ_ACC2)).toEqual({ outcome: "restarted", conversationId: SID });
  expect(tmux.sent).toEqual([["-l", "/exit"], ["Enter"], ["Down"], ["Enter"]]);
});

test("a resume dialog that shows up after the conversation was named and never clears is stuck-on-dialog, never restarted", async () => {
  screens.viewport = ["", DIALOG(false), DIALOG(true)];
  await expect(sw.switchAccount(ID, REQ_ACC2)).rejects.toMatchObject({ status: 500, code: "stuck-on-dialog" });
  expect(tmux.sent).toEqual([["-l", "/exit"], ["Enter"], ["Down"], ["Enter"]]);
});

test("restarted needs the conversation seen first, then an idle Claude and no dialog in a later viewport", async () => {
  mirror.answers = [PANE(20), PANE(30, "busy"), PANE(30, "busy"), PANE(30)];
  expect(await sw.switchAccount(ID, REQ_ACC2)).toEqual({ outcome: "restarted", conversationId: SID });
  // Pre-check, then busy, busy, idle: restarted only on the fourth probe.
  expect(mirror.paneTimeouts.length).toBe(4);
  expect(tmux.sent).toEqual([["-l", "/exit"], ["Enter"]]);
});

test("a switch whose calls are slow stops at its budget: every call and sleep is cut to the time left", async () => {
  callCost = 9_000; mirror.paneMs = 10_000; mirror.answers = [PANE(20), NO_CLAUDE];
  const t0 = clock, from = calls.length;
  await expect(sw.switchAccount(ID, REQ_ACC2)).rejects.toMatchObject({ status: 500, code: "did-not-return" });
  // At most two calls (a capture and a probe) can start in the last moment, each cut to MIN_CALL_MS.
  expect(clock - t0).toBeLessThanOrEqual(SWITCH_WAIT.totalMs + 2 * MIN_CALL_MS);
  const own = calls.map((c, i) => [c, callOpts[i]] as const).slice(from).filter(([c]) => c[0] === tmuxBin || c[0] === cfg.psBin);
  // Every tmux and ps call of the switch, the respawn and set-environment included, has a timeout.
  expect(own.every(([, o]) => typeof o?.timeoutMs === "number")).toBe(true);
  expect(own.some(([c]) => c.includes("respawn-pane"))).toBe(true);
  const timeouts = [...own.map(([, o]) => o!.timeoutMs!), ...mirror.paneTimeouts];
  expect(Math.max(...timeouts)).toBeLessThanOrEqual(10_000);
  expect(Math.min(...timeouts)).toBeLessThan(10_000);
});

test("a second switch of the same session is refused while one runs; an end and a start are refused too, and the session reads as switching", async () => {
  let open!: () => void;
  mirror.gate = new Promise((r) => { open = r; });
  const first = sw.switchAccount(ID, REQ_ACC2);
  await Promise.resolve();
  expect(host.switching(ID)).toBe(true);
  // A busy refusal names no account: the running switch may still roll back what the session's record says now.
  const busy = await sw.switchAccount(ID, REQ_ACC2).catch((e: unknown) => e);
  expect(busy).toMatchObject({ status: 409, code: "switch-in-progress" });
  expect((busy as { accountId?: string }).accountId).toBeUndefined();
  await expect(host.end(ID, { force: true, keepWorktree: false })).rejects.toMatchObject({ status: 409, code: "switch-in-progress" });
  await expect(host.start(req({ id: ID, worktreeName: "notes-2", branch: "session/notes-2" }))).rejects.toMatchObject({ status: 409, code: "switch-in-progress" });
  mirror.gate = null; open();
  expect(await first).toEqual({ outcome: "restarted", conversationId: SID });
  expect(host.switching(ID)).toBe(false);
  expect(sessionJson().accountId).toBe("acc2");
});

test("a switch while the session ends is refused (end-in-progress)", async () => {
  const end = host.end(ID, { force: true, keepWorktree: false });
  const busy = await sw.switchAccount(ID, REQ_ACC2).catch((e: unknown) => e);
  expect(busy).toMatchObject({ status: 409, code: "end-in-progress" });
  expect((busy as { accountId?: string }).accountId).toBeUndefined();
  expect(await end).toMatchObject({ keptWorktree: null });
  expect(tmux.sent).toEqual([]);
});

test("a tmux call that fails before /exit answers the old account; one that fails after the relaunch the new one", async () => {
  const realIntercept = fake.intercept!;
  // capture-pane of the history fails before anything is typed.
  fake.intercept = (cmd, o) => cmd[0] === tmuxBin && cmd[4] === "capture-pane" ? { code: 1, stdout: "", stderr: "no server\n" } : realIntercept(cmd, o);
  await expect(sw.switchAccount(ID, REQ_ACC2)).rejects.toMatchObject({ status: 500, code: "tmux-failed", accountId: "acc1" });
  expect(tmux.sent).toEqual([]);

  // A viewport capture fails while waiting for the relaunched Claude.
  fake.intercept = (cmd, o) => cmd[0] === tmuxBin && cmd[4] === "capture-pane" && !cmd.includes("-S") && respawned()
    ? { code: 1, stdout: "", stderr: "no server\n" } : realIntercept(cmd, o);
  await expect(sw.switchAccount(ID, REQ_ACC2)).rejects.toMatchObject({ status: 500, code: "tmux-failed", accountId: "acc2" });
  expect(sessionJson().accountId).toBe("acc2");
});

test("a switch error of a session the listener has no record of carries no account", async () => {
  const err = await sw.switchAccount("dev-none", REQ_ACC2).catch((e) => e);
  expect(err).toMatchObject({ status: 404, code: "no-session" });
  expect(err.accountId).toBeUndefined();
});

test("a session record that cannot be read when the error is answered is named in the error, with no account", async () => {
  // The pane probe runs after the first read of session.json; break the record before the refusal is answered.
  mirror.pane = async () => { writeFileSync(join(sessionsDir, ID, "session.json"), "{"); return PANE(20, "busy"); };
  const err = await sw.switchAccount(ID, REQ_ACC2).catch((e) => e);
  expect(err).toMatchObject({ status: 409, code: "agent-busy" });
  expect(err.accountId).toBeUndefined();
  expect(err.message).toContain("; the session's recorded account could not be read: ");
});
