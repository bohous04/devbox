import { beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { HANDOFF_PATH_TOKEN, type MacStartContinue, type MacStartRequest } from "../../shared/macHost";
import { checkConversation, findCodexRollout } from "../src/macContinue";
import { CODEX_TITLE } from "../src/macSessions";
import {
  callOpts, calls, cfg, claudeBin, codexBin, codexPool, commandOf, envOf, fake, git, host, launcher, makeHost, newSession, relayCalls, repo, repoRoot, req,
  SESSION_PATH, sessionsDir, tmuxCalls, tmuxSessions, useMacHostFixture, wtRoot,
} from "./helpers/macHostFixture";

useMacHostFixture();

const SID = "11111111-2222-4333-8444-555555555555";
const SID2 = "66666666-7777-4888-9999-aaaaaaaaaaaa";
const TID = "019b2c3d-4e5f-7a00-8b11-223344556677";
const ENDED_COPY = "ended/session/web-2-20261214-120000";
let head: string;

const cont = (o: Partial<MacStartContinue> = {}): MacStartContinue => ({ branch: "session/web-2", head, adoptWorktree: false, resume: SID, ...o });
const next = (o: Partial<MacStartRequest> = {}) => req({ id: "dev-lnrt-web-3", worktreeName: "web-3", branch: "session/web-3", continue: cont(), ...o });
const sessionRecord = (id: string) => JSON.parse(readFileSync(join(sessionsDir, id, "session.json"), "utf8"));
const added = () => calls.find((c) => c[3] === "worktree" && c[4] === "add")?.slice(3);
const cwdOf = (t: string[]) => t[t.indexOf("-c") + 1];
const forget = () => { calls.length = 0; callOpts.length = 0; tmuxCalls.length = 0; };

// The ended session: the default start (worktree web-2, branch session/web-2), one commit, an end.
async function endSession(o: { keepWorktree: boolean; untracked?: string } = { keepWorktree: false }): Promise<string> {
  await host.start(req());
  const wt = join(wtRoot, "web-2");
  git(wt, "commit", "-q", "--allow-empty", "-m", "work");
  if (o.untracked) writeFileSync(join(wt, o.untracked), "draft");
  const r = await host.end("dev-lnrt-web-2", { force: false, keepWorktree: o.keepWorktree });
  forget();
  return r.head!;
}

// A later session of the same id reuses the branch name: its start sets the ended branch aside as ENDED_COPY.
async function laterSessionOnTheSameName(): Promise<string> {
  await host.start(req());
  expect(git(repo, "rev-parse", ENDED_COPY).trim()).toBe(head);
  git(join(wtRoot, "web-2"), "commit", "-q", "--allow-empty", "-m", "later");
  const r = await host.end("dev-lnrt-web-2", { force: false, keepWorktree: false });
  forget();
  return r.head!;
}

describe("a continue of an ended session", () => {
  beforeEach(async () => { head = await endSession(); });

  test("a continue takes the ended branch at its recorded commit into a worktree of its old name and resumes the conversation", async () => {
    const r = await host.start(next());
    expect(r).toEqual({ worktree: join(wtRoot, "web-2"), branch: "session/web-2", base: head, archivedBranch: null, tmux: "dev-lnrt-web-3", continued: "branch" });
    expect(git(join(wtRoot, "web-2"), "symbolic-ref", "--short", "HEAD").trim()).toBe("session/web-2");
    expect(git(join(wtRoot, "web-2"), "rev-parse", "HEAD").trim()).toBe(head);
    expect(calls.find((c) => c.includes("worktree") && c.includes("add"))!.slice(3)).toEqual(["worktree", "add", join(wtRoot, "web-2"), "session/web-2"]);
    expect(commandOf(newSession()!)).toEqual(["/bin/sh", launcher, claudeBin, "--dangerously-skip-permissions",
      "--settings", join(sessionsDir, "dev-lnrt-web-3", "settings.json"), "--mcp-config", '{"mcpServers":{}}', "--resume", SID]);
    expect(cwdOf(newSession()!)).toBe(join(wtRoot, "web-2"));
    expect(calls.some((c) => c.includes("fetch"))).toBe(false); // no network on a continue
    expect(sessionRecord("dev-lnrt-web-3")).toMatchObject({ worktree: join(wtRoot, "web-2"), branch: "session/web-2" });
    expect(existsSync(join(wtRoot, "web-3"))).toBe(false);
    expect(git(repo, "branch", "--list", "session/web-3").trim()).toBe("");
  });

  test("a continue opens the session's ssh relay like a start: its socket and srv on PATH, devdUrl recorded", async () => {
    relayCalls.length = 0;
    await host.start(next());
    expect(relayCalls).toEqual([["open", "dev-lnrt-web-3", "http://100.64.0.1:4300"]]);
    const env = envOf(newSession()!);
    expect(env.SRV_AGENT_SOCK).toBe(join(sessionsDir, "dev-lnrt-web-3", "ssh-agent.sock"));
    expect(env.PATH).toBe(`${join(repoRoot, "listener", "session-bin")}:${SESSION_PATH}`);
    expect(callOpts[calls.indexOf(newSession()!)]!.env).toEqual({ PATH: env.PATH });
    expect(sessionRecord("dev-lnrt-web-3").devdUrl).toBe("http://100.64.0.1:4300");
  });

  test("a branch name a later session reused is not taken: the set-aside copy at the recorded commit is continued on the new session's branch", async () => {
    const laterHead = await laterSessionOnTheSameName();
    const r = await host.start(next());
    expect(r).toEqual({ worktree: join(wtRoot, "web-3"), branch: "session/web-3", base: head, archivedBranch: null, tmux: "dev-lnrt-web-3", continued: "set-aside-copy" });
    expect(git(repo, "rev-parse", "session/web-3").trim()).toBe(head);
    expect(git(join(wtRoot, "web-3"), "symbolic-ref", "--short", "HEAD").trim()).toBe("session/web-3");
    expect(git(repo, "rev-parse", "session/web-2").trim()).toBe(laterHead); // the later session's branch is untouched
    expect(git(repo, "rev-parse", ENDED_COPY).trim()).toBe(head);
    expect(() => git(join(wtRoot, "web-3"), "rev-parse", "--abbrev-ref", "session/web-3@{upstream}")).toThrow("no upstream");
    expect(sessionRecord("dev-lnrt-web-3")).toMatchObject({ worktree: join(wtRoot, "web-3"), branch: "session/web-3" });
  });

  test("a continue that gets the ended session's own id sets the later session's branch aside and says so", async () => {
    const laterHead = await laterSessionOnTheSameName();
    const later = makeHost({ now: () => new Date("2026-12-15T09:30:00Z") });
    const r = await later.start(req({ continue: cont() }));
    expect(r).toEqual({ worktree: join(wtRoot, "web-2"), branch: "session/web-2", base: head, archivedBranch: "ended/session/web-2-20261215-093000",
      tmux: "dev-lnrt-web-2", continued: "set-aside-copy" });
    expect(git(repo, "rev-parse", "session/web-2").trim()).toBe(head);
    // The later session's work stays reachable at the name the start reported.
    expect(git(repo, "rev-parse", "ended/session/web-2-20261215-093000").trim()).toBe(laterHead);
    expect(git(repo, "rev-parse", ENDED_COPY).trim()).toBe(head);
  });

  test("a branch that moved with no set-aside copy at the commit is refused branch-gone and nothing is created", async () => {
    await expect(host.start(next({ continue: cont({ head: "f".repeat(40) }) }))).rejects.toMatchObject({ status: 409, code: "branch-gone",
      message: `session/web-2 is at ${head.slice(0, 7)} and no ended/session/web-2-* copy is at fffffff, the commit the session ended on; nothing to continue on` });
    expect(existsSync(join(wtRoot, "web-3"))).toBe(false);
    expect(existsSync(join(wtRoot, "web-2"))).toBe(false);
    expect(existsSync(join(sessionsDir, "dev-lnrt-web-3"))).toBe(false);
    expect(newSession()).toBeUndefined();
    expect(git(repo, "rev-parse", "session/web-2").trim()).toBe(head);
  });

  test("a branch that is gone with no set-aside copy is refused branch-gone naming it gone", async () => {
    git(repo, "branch", "-D", "session/web-2");
    await expect(host.start(next())).rejects.toMatchObject({ status: 409, code: "branch-gone",
      message: `session/web-2 is gone and no ended/session/web-2-* copy is at ${head.slice(0, 7)}, the commit the session ended on; nothing to continue on` });
    expect(existsSync(join(wtRoot, "web-2"))).toBe(false);
    expect(existsSync(join(sessionsDir, "dev-lnrt-web-3"))).toBe(false);
  });

  test("a branch at the commit that cannot be taken is refused with why, not as gone", async () => {
    git(repo, "worktree", "add", "-q", join(wtRoot, "elsewhere"), "session/web-2");
    await expect(host.start(next())).rejects.toMatchObject({ status: 409, code: "branch-in-use",
      message: `session/web-2 is checked out in another worktree of ${repo}` });
    git(repo, "worktree", "remove", join(wtRoot, "elsewhere"));
    mkdirSync(join(wtRoot, "web-2"));
    writeFileSync(join(wtRoot, "web-2", "mine.txt"), "x");
    await expect(host.start(next())).rejects.toMatchObject({ status: 409, code: "worktree-exists", message: `${join(wtRoot, "web-2")} already exists` });
    expect(readFileSync(join(wtRoot, "web-2", "mine.txt"), "utf8")).toBe("x");
    expect(existsSync(join(sessionsDir, "dev-lnrt-web-3"))).toBe(false);
    expect(newSession()).toBeUndefined();
  });

  test("codex continues with codex resume <id> --cd <worktree> and the start's flags", async () => {
    await host.start(next({ agent: "codex", claude: undefined, codex: { configOverrides: ['mcp_servers.plane={command="uvx"}'] }, continue: cont({ resume: TID }) }));
    expect(commandOf(newSession()!)).toEqual(["/bin/sh", launcher, codexBin, "resume", TID, "--cd", join(wtRoot, "web-2"),
      "-c", "check_for_update_on_startup=false", "-c", CODEX_TITLE, "--dangerously-bypass-approvals-and-sandbox", "--dangerously-bypass-hook-trust",
      "-c", 'mcp_servers.plane={command="uvx"}']);
    // The session runs in a linked worktree; Codex keys its trust question by the main repo root.
    expect(readFileSync(join(codexPool, "acc1", "config.toml"), "utf8")).toBe(`[projects."${repo}"]\ntrust_level = "trusted"\n`);
  });

  test("a handoff writes the transcript 0600 into the session dir and the prompt names it", async () => {
    await host.start(next({ prompt: `Read ${HANDOFF_PATH_TOKEN} ($& stays).`, continue: cont({ resume: undefined, handoff: "# t" }) }));
    const file = join(sessionsDir, "dev-lnrt-web-3", "ended-transcript.md");
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(readFileSync(file, "utf8")).toBe("# t");
    const command = commandOf(newSession()!);
    expect(command.slice(-2)).toEqual(["--", `Read ${file} ($& stays).`]);
    expect(command).not.toContain("--resume");
  });

  test("a codex handoff starts a fresh codex with the prompt", async () => {
    await host.start(next({ agent: "codex", claude: undefined, codex: { configOverrides: [] }, prompt: `Read ${HANDOFF_PATH_TOKEN}.`,
      continue: cont({ resume: undefined, handoff: "# t" }) }));
    const command = commandOf(newSession()!);
    expect(command.slice(0, 4)).toEqual(["/bin/sh", launcher, codexBin, "-c"]);
    expect(command.slice(-2)).toEqual(["--", `Read ${join(sessionsDir, "dev-lnrt-web-3", "ended-transcript.md")}.`]);
    expect(readFileSync(join(codexPool, "acc1", "config.toml"), "utf8")).toBe(`[projects."${repo}"]\ntrust_level = "trusted"\n`);
  });

  test("a malformed continue is 400 and nothing runs; a handoff over 16 MiB is 413", async () => {
    const bad: Partial<MacStartRequest>[] = [
      { continue: cont({ handoff: "# t" }), prompt: HANDOFF_PATH_TOKEN },         // both resume and handoff
      { continue: cont({ resume: undefined }) },                                    // neither
      { continue: cont(), prompt: "go on" },                                        // resume with a prompt
      { continue: cont({ resume: undefined, handoff: "# t" }) },                    // handoff without a prompt
      { continue: cont({ resume: undefined, handoff: "# t" }), prompt: "no token" },
      { continue: cont({ resume: undefined, handoff: "# t" }), prompt: `${HANDOFF_PATH_TOKEN} ${HANDOFF_PATH_TOKEN}` },
      { continue: cont({ resume: undefined, handoff: 5 as never }), prompt: HANDOFF_PATH_TOKEN },
      { continue: cont({ resume: "not-a-uuid" }) },
      { continue: cont({ head: "abc" }) }, { continue: cont({ head: "F".repeat(40) }) }, { continue: cont({ head: "a".repeat(63) }) },
      { continue: cont({ branch: "feature/x" }) }, { continue: cont({ branch: "session/../main" }) },
      { continue: cont({ branch: "session/a/b" }) }, { continue: cont({ branch: "session/.hidden" }) },
      { continue: cont({ adoptWorktree: "yes" as never }) }, { continue: "session/web-2" as never },
    ];
    for (const b of bad) await expect(host.start(next(b))).rejects.toMatchObject({ status: 400, code: "bad-request" });
    await expect(host.start(next({ prompt: HANDOFF_PATH_TOKEN, continue: cont({ resume: undefined, handoff: "é".repeat(8 * 1024 * 1024 + 1) }) })))
      .rejects.toMatchObject({ status: 413, code: "too-large" });
    expect(calls).toEqual([]);
    // A SHA-256 repo's commit is taken as a head: this repo has no such commit, so git, not the check, refuses it.
    await expect(host.start(next({ continue: cont({ head: "a".repeat(64) }) }))).rejects.toMatchObject({ status: 409, code: "branch-gone" });
  });
});

describe("a kept worktree", () => {
  beforeEach(async () => { head = await endSession({ keepWorktree: true, untracked: "a.txt" }); });

  test("is taken over in place with its uncommitted files", async () => {
    const r = await host.start(next({ continue: cont({ adoptWorktree: true }) }));
    expect(r).toEqual({ worktree: join(wtRoot, "web-2"), branch: "session/web-2", base: head, archivedBranch: null, tmux: "dev-lnrt-web-3", continued: "kept-worktree" });
    expect(readFileSync(join(wtRoot, "web-2", "a.txt"), "utf8")).toBe("draft");
    expect(calls.some((c) => c.includes("worktree") && c.includes("add"))).toBe(false);
    expect(cwdOf(newSession()!)).toBe(join(wtRoot, "web-2"));
    expect(sessionRecord("dev-lnrt-web-3")).toMatchObject({ worktree: join(wtRoot, "web-2"), branch: "session/web-2" });
  });

  test("one the owner committed on since is taken over, and the start reports the commit it is on as its base", async () => {
    const wt = join(wtRoot, "web-2");
    git(wt, "commit", "-q", "--allow-empty", "-m", "by hand");
    const now = git(wt, "rev-parse", "HEAD").trim();
    const r = await host.start(next({ continue: cont({ adoptWorktree: true }) }));
    expect(r).toEqual({ worktree: wt, branch: "session/web-2", base: now, archivedBranch: null, tmux: "dev-lnrt-web-3", continued: "kept-worktree" });
  });

  test("one whose branch no longer follows the commit the session ended on is refused kept-worktree-changed, naming both", async () => {
    const wt = join(wtRoot, "web-2");
    git(wt, "commit", "-q", "--amend", "--allow-empty", "-m", "rewritten");
    const now = git(wt, "rev-parse", "HEAD").trim();
    await expect(host.start(next({ continue: cont({ adoptWorktree: true }) }))).rejects.toMatchObject({ status: 409, code: "kept-worktree-changed",
      message: `the kept worktree ${wt} is at ${now.slice(0, 7)}, which does not follow ${head.slice(0, 7)}, the commit the session ended on` });
    expect(existsSync(join(sessionsDir, "dev-lnrt-web-3"))).toBe(false);
    expect(newSession()).toBeUndefined();
    expect(readFileSync(join(wt, "a.txt"), "utf8")).toBe("draft");
  });

  test("one whose recorded commit the repo does not have, SHA-1 or SHA-256 long, is refused kept-worktree-changed as one it does not follow", async () => {
    const wt = join(wtRoot, "web-2");
    for (const unknown of ["a".repeat(40), "a".repeat(64)]) {
      await expect(host.start(next({ continue: cont({ adoptWorktree: true, head: unknown }) }))).rejects.toMatchObject({ status: 409, code: "kept-worktree-changed",
        message: `the kept worktree ${wt} is at ${head.slice(0, 7)}, which does not follow ${unknown.slice(0, 7)}, the commit the session ended on` });
    }
    expect(newSession()).toBeUndefined();
  });

  test("git failing on the recorded commit is git-failed, never read as a commit the worktree does not follow", async () => {
    git(join(wtRoot, "web-2"), "commit", "-q", "--allow-empty", "-m", "by hand");
    for (const sub of ["rev-parse", "merge-base"]) {
      fake.intercept = (cmd) => (cmd.includes(sub) && cmd.some((a) => a.startsWith(head)) ? { code: 128, stdout: "", stderr: "fatal: unable to read the object store" } : undefined);
      await expect(host.start(next({ continue: cont({ adoptWorktree: true }) }))).rejects.toMatchObject({ status: 500, code: "git-failed",
        message: expect.stringContaining("unable to read the object store") });
    }
    expect(newSession()).toBeUndefined();
  });

  test("one no longer on the branch, gone, or no longer a worktree of the repo is refused kept-worktree-changed", async () => {
    const wt = join(wtRoot, "web-2");
    git(wt, "checkout", "-q", "-b", "other");
    await expect(host.start(next({ continue: cont({ adoptWorktree: true }) }))).rejects.toMatchObject({ status: 409, code: "kept-worktree-changed",
      message: `the kept worktree ${wt} is no longer on session/web-2 (it is on other)` });
    git(wt, "checkout", "-q", "session/web-2");
    git(repo, "worktree", "remove", "--force", wt);
    await expect(host.start(next({ continue: cont({ adoptWorktree: true }) }))).rejects.toMatchObject({ status: 409, code: "kept-worktree-changed",
      message: `the kept worktree ${wt} is gone` });
    mkdirSync(wt);
    await expect(host.start(next({ continue: cont({ adoptWorktree: true }) }))).rejects.toMatchObject({ status: 409, code: "kept-worktree-changed",
      message: `the kept worktree ${wt} is no longer a worktree of ${repo}` });
    expect(existsSync(join(sessionsDir, "dev-lnrt-web-3"))).toBe(false);
    expect(newSession()).toBeUndefined();
  });
});

describe("a continue whose tmux start fails leaves the ended branch and an adopted worktree with its files in place", () => {
  test("branch: only the worktree it added goes; the ended branch stays at its commit", async () => {
    head = await endSession();
    fake.tmuxFails = true;
    relayCalls.length = 0;
    const dirThere: boolean[] = [];
    fake.relayAtClose = () => { dirThere.push(existsSync(join(sessionsDir, "dev-lnrt-web-3"))); };
    await expect(host.start(next())).rejects.toMatchObject({ status: 500, code: "tmux-failed" });
    // The relay opened for it is closed before its session dir goes, as on a start.
    expect(relayCalls).toEqual([["open", "dev-lnrt-web-3", "http://100.64.0.1:4300"], ["close", "dev-lnrt-web-3"]]);
    expect(dirThere).toEqual([true]);
    expect(added()).toEqual(["worktree", "add", join(wtRoot, "web-2"), "session/web-2"]);
    expect(git(repo, "rev-parse", "session/web-2").trim()).toBe(head);
    expect(existsSync(join(wtRoot, "web-2"))).toBe(false);
    expect(git(repo, "worktree", "list", "--porcelain")).not.toContain("web-2");
    expect(existsSync(join(sessionsDir, "dev-lnrt-web-3"))).toBe(false);
  });

  test("kept-worktree: the folder and its files remain, still registered on the branch", async () => {
    head = await endSession({ keepWorktree: true, untracked: "a.txt" });
    fake.tmuxFails = true;
    await expect(host.start(next({ continue: cont({ adoptWorktree: true }) }))).rejects.toMatchObject({ status: 500, code: "tmux-failed" });
    expect(added()).toBeUndefined();
    expect(cwdOf(newSession()!)).toBe(join(wtRoot, "web-2"));
    expect(readFileSync(join(wtRoot, "web-2", "a.txt"), "utf8")).toBe("draft");
    expect(git(repo, "worktree", "list", "--porcelain")).toContain(`worktree ${join(wtRoot, "web-2")}`);
    expect(git(join(wtRoot, "web-2"), "symbolic-ref", "--short", "HEAD").trim()).toBe("session/web-2");
    expect(git(repo, "rev-parse", "session/web-2").trim()).toBe(head);
    expect(existsSync(join(sessionsDir, "dev-lnrt-web-3"))).toBe(false);
  });

  test("set-aside-copy: the branch this start made is deleted, the ended/ copy and the later branch are untouched", async () => {
    head = await endSession();
    const laterHead = await laterSessionOnTheSameName();
    fake.tmuxFails = true;
    await expect(host.start(next())).rejects.toMatchObject({ status: 500, code: "tmux-failed" });
    expect(added()).toEqual(["worktree", "add", "--no-track", "-b", "session/web-3", join(wtRoot, "web-3"), `refs/heads/${ENDED_COPY}`]);
    expect(git(repo, "branch", "--list", "session/web-3").trim()).toBe("");
    expect(existsSync(join(wtRoot, "web-3"))).toBe(false);
    expect(git(repo, "rev-parse", ENDED_COPY).trim()).toBe(head);
    expect(git(repo, "rev-parse", "session/web-2").trim()).toBe(laterHead);
  });

  test("set-aside-copy on the ended session's own id: the later session's branch is put back under its name", async () => {
    head = await endSession();
    const laterHead = await laterSessionOnTheSameName();
    fake.tmuxFails = true;
    await expect(makeHost({ now: () => new Date("2026-12-15T09:30:00Z") }).start(req({ continue: cont() }))).rejects.toMatchObject({ code: "tmux-failed" });
    expect(added()).toEqual(["worktree", "add", "--no-track", "-b", "session/web-2", join(wtRoot, "web-2"), `refs/heads/${ENDED_COPY}`]);
    expect(git(repo, "rev-parse", "session/web-2").trim()).toBe(laterHead);
    expect(git(repo, "branch", "--list", "ended/*").trim()).toBe(ENDED_COPY);
    expect(git(repo, "rev-parse", ENDED_COPY).trim()).toBe(head);
    expect(tmuxSessions.size).toBe(0);
  });
});

describe("checkConversation", () => {
  const claudeFolder = (name: string) => { const d = join(cfg.claudeProjectsDir, name); mkdirSync(d, { recursive: true }); return d; };
  const rollout = (account: string, id: string, day = "2026/12/15") => {
    const d = join(codexPool, account, "sessions", day);
    mkdirSync(d, { recursive: true });
    const f = join(d, `rollout-2026-12-15T01-36-09-${id}.jsonl`);
    writeFileSync(f, "{}\n");
    return f;
  };

  test("a Claude conversation is found by id under the shared projects dir; a missing or doubled one is found:false with the reason", () => {
    expect(checkConversation(cfg, { agent: "claude", conversationId: SID })).toEqual({ found: false, reason: `the Claude conversation ${SID} is not on the Mac` });
    writeFileSync(join(claudeFolder("-tmp-web-2"), `${SID}.jsonl`), "{}\n");
    expect(checkConversation(cfg, { agent: "claude", conversationId: SID })).toEqual({ found: true });
    expect(checkConversation(cfg, { agent: "claude", conversationId: SID2 })).toEqual({ found: false, reason: `the Claude conversation ${SID2} is not on the Mac` });
    writeFileSync(join(claudeFolder("-tmp-web-3"), `${SID}.jsonl`), "{}\n");
    expect(checkConversation(cfg, { agent: "claude", conversationId: SID })).toEqual({ found: false,
      reason: `the Claude conversation ${SID} has its transcript file in more than one Claude projects folder on the Mac, so it is not resumed` });
  });

  test("a Codex rollout is found only in the named account's home; a symlinked rollout is not", () => {
    mkdirSync(join(codexPool, "acc2"), { recursive: true });
    const file = rollout("acc1", TID);
    expect(findCodexRollout(join(codexPool, "acc1"), TID)).toBe(file);
    expect(checkConversation(cfg, { agent: "codex", accountId: "acc1", conversationId: TID })).toEqual({ found: true });
    const notInAcc2 = { found: false, reason: `the Codex conversation ${TID} is not in Codex account acc2 on the Mac` };
    expect(checkConversation(cfg, { agent: "codex", accountId: "acc2", conversationId: TID })).toEqual(notInAcc2);
    // A link to acc1's rollout, or a date folder linked to acc1's, does not put the conversation in acc2.
    mkdirSync(join(codexPool, "acc2", "sessions", "2026", "12", "15"), { recursive: true });
    symlinkSync(file, join(codexPool, "acc2", "sessions", "2026", "12", "15", `rollout-2026-12-15T01-36-09-${TID}.jsonl`));
    expect(checkConversation(cfg, { agent: "codex", accountId: "acc2", conversationId: TID })).toEqual(notInAcc2);
    symlinkSync(join(codexPool, "acc1", "sessions", "2026", "12", "15"), join(codexPool, "acc2", "sessions", "2026", "12", "16"));
    expect(findCodexRollout(join(codexPool, "acc2"), TID)).toBeNull();
    expect(checkConversation(cfg, { agent: "codex", accountId: "acc9", conversationId: TID })).toEqual({ found: false,
      reason: `the Codex conversation ${TID} is not in Codex account acc9 on the Mac` });
  });

  test("a Codex conversation with two rollouts in the account is found:false", () => {
    rollout("acc1", TID);
    rollout("acc1", TID, "2026/12/16");
    expect(checkConversation(cfg, { agent: "codex", accountId: "acc1", conversationId: TID })).toEqual({ found: false,
      reason: `the Codex conversation ${TID} has more than one rollout in Codex account acc1 on the Mac` });
  });

  test("a malformed check is 400", () => {
    for (const r of [null, {}, { agent: "grok", conversationId: SID }, { agent: "claude", conversationId: "x" }, { agent: "codex", conversationId: TID },
      { agent: "codex", accountId: "../acc1", conversationId: TID }]) {
      expect(() => checkConversation(cfg, r as never)).toThrow(expect.objectContaining({ status: 400, code: "bad-request" }));
    }
  });
});
