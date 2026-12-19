import { accessSync, closeSync, constants, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import {
  HANDOFF_PATH_TOKEN, MAX_AGENT_IMAGE_BYTES, MAX_THREAD_IMAGE_BYTES, sniffImage, THREAD_IMAGE_NAME, THREAD_IMAGE_TYPES, macTmuxName, type MacAgent, type MacEndResult, type MacInboxResult, type MacSessionsList,
  type MacStartRequest, type MacStartResult,
} from "../../shared/macHost";
import { buildClaudeSettings } from "./claudeSettings";
import type { MacConfig } from "./config";
import { branchHead, MacHostError, mustGit, registered, type Runner } from "./git";
import { lstatOrNull, resolveContinue } from "./macContinue";
import { UUID } from "./macMirror";
import { guarded, isSafeName, repoKind } from "./projects";
import type { SshRelay } from "./sshRelay";

// fetch and `remote set-head --auto` are the only network calls of a start. Together they stay at
// 90 s, below devd's 120 s start timeout, and never wait on a credential prompt nobody can answer.
const NETWORK = { env: { GIT_TERMINAL_PROMPT: "0" }, timeoutMs: 45_000 };
const BRANCH = /^[A-Za-z0-9._/-]+$/;
const ENV_KEY = /^[A-Za-z_][A-Za-z0-9_]*$/;
// Set by the listener from the request's own fields; devd's `env` must not replace them.
const OWN_ENV = new Set(["PATH", "LANG", "CLAUDE_CONFIG_DIR", "CODEX_HOME", "DEVD_SESSION_ID", "DEVD_URL", "DEVBOX_SESSION_SECRET", "SRV_AGENT_SOCK",
  "CLAUDE_CODE_EVEN_MORE_DANGEROUSLY_SKIP_PERMISSIONS"]);
// Only a socket that is missing or has no server behind it means "no sessions"; any other connect error
// (Permission denied, …) is a broken tmux that must not read as every session gone.
const NO_SERVER = /no server running|error connecting to .*\((No such file or directory|Connection refused)\)/;
const GROUPED_NAME = /^web-[A-Za-z0-9._-]+$/;
// SHA-1, or SHA-256 in a repo that uses it: devd records either (endMacLocked).
const COMMIT = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const MAX_HANDOFF_BYTES = 16 * 1024 * 1024;

type Undo = () => unknown;

// The same value image/co passes to Codex: devd reads the thread id back from the pane title.
export const CODEX_TITLE = 'tui.terminal_title=["activity","project-name","thread-id"]';

export interface MacSessionInfo { repoPath: string; worktree: string; branch: string; agent: MacAgent; accountId: string }

// Same form as devd's endedBranch (devd/src/git.ts).
const endedBranch = (branch: string, at: Date) =>
  `ended/${branch}-${at.toISOString().slice(0, 19).replace(/[-:]/g, "").replace("T", "-")}`;

const isObject = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);

// launchd starts the listener with a bare PATH; the agent needs the owner's (Homebrew, node, uvx).
export async function loginShellPath(run: Runner): Promise<string> {
  const r = await run(["/bin/zsh", "-l", "-c", 'printf %s "$PATH"']);
  if (r.code !== 0) throw new Error(`zsh -l exited ${r.code}: ${r.stderr.trim()}`);
  const path = r.stdout.trim();
  if (!path) throw new Error("zsh -l printed an empty PATH");
  return path;
}

const bad = (m: string) => new MacHostError(400, "bad-request", m);

/** devd's environment for the agent: variable names with string values, none of those the listener sets itself. */
export function checkAgentEnv(env: unknown): asserts env is Record<string, string> {
  if (!isObject(env)) throw bad("env must be an object");
  for (const [k, v] of Object.entries(env)) {
    if (!ENV_KEY.test(k) || typeof v !== "string") throw bad(`env ${k} must be a variable name with a string value`);
    if (OWN_ENV.has(k)) throw bad(`env ${k} is set by the listener itself`);
  }
}

export function checkClaudeLaunch(c: unknown): asserts c is NonNullable<MacStartRequest["claude"]> {
  if (!isObject(c) || typeof c.mcpConfig !== "string") throw bad("missing claude.mcpConfig");
  try { JSON.parse(c.mcpConfig); } catch { throw bad("claude.mcpConfig is not JSON"); }
  if (!Array.isArray(c.denyTools) || !c.denyTools.every((t) => typeof t === "string")) throw bad("claude.denyTools must be a list of tool names");
}

/** Replaces `path` whole or not at all, 0600: written next to it, then renamed over it. */
export function writeFileAtomic(path: string, text: string): void {
  const next = `${path}.next`;
  // A leftover of an interrupted write goes first: "wx" never writes through whatever sits at the name.
  rmSync(next, { force: true });
  writeFileSync(next, text, { mode: 0o600, flag: "wx" });
  renameSync(next, path);
}

// JSON's string escapes are TOML's too, but TOML also wants DEL escaped in a basic string.
const tomlString = (s: string) => JSON.stringify(s).replace(/\x7f/g, "\\u007F");

/** A tmux call that failed after the pane was already relaunched: the pane runs, only the session's own environment
 *  was not updated. */
export class SessionEnvError extends MacHostError {
  constructor(message: string) { super(500, "tmux-failed", message); }
}

const safeBranch = (b: unknown): b is string => typeof b === "string" && BRANCH.test(b) && !b.includes("..") && !b.startsWith("-");

function validate(r: MacStartRequest): MacStartRequest {
  if (!isObject(r)) throw bad("missing start request");
  for (const k of ["id", "repoPath", "worktreeName", "branch", "accountId", "secret", "devdUrl"] as const) {
    if (typeof r[k] !== "string" || !r[k]) throw bad(`missing ${k}`);
  }
  // tmux reads "." in a `-t =<name>` target as a window/pane separator, so such a session could
  // never be found or killed again.
  if (!isSafeName(r.id) || !r.id.startsWith("dev-") || r.id.includes(".")) {
    throw bad(`"${r.id}" is not a usable session id: dev- followed by letters, digits, _ and - only`);
  }
  if (!isSafeName(r.worktreeName)) throw bad(`"${r.worktreeName}" is not a safe worktree name (letters, digits, . _ -, no leading dot)`);
  if (!safeBranch(r.branch)) throw bad(`"${r.branch}" is not a safe branch name`);
  // The start renames a leftover branch of the same name (setAsideBranch), so it must never be the owner's own.
  if (!r.branch.startsWith("session/")) throw bad(`"${r.branch}" is not a session branch (session/...)`);
  if (r.agent !== "claude" && r.agent !== "codex") throw bad(`agent ${String(r.agent)} cannot run on the Mac (claude or codex)`);
  if (!isSafeName(r.accountId)) throw bad(`"${r.accountId}" is not a safe account id`);
  checkAgentEnv(r.env);
  if (r.agent === "claude") checkClaudeLaunch(r.claude);
  if (r.agent === "codex" && !(Array.isArray(r.codex?.configOverrides) && r.codex.configOverrides.every((o) => typeof o === "string"))) {
    throw bad("missing codex.configOverrides");
  }
  if (r.prompt !== undefined && typeof r.prompt !== "string") throw bad("prompt must be a string");
  if (r.continue !== undefined) checkContinue(r);
  return r;
}

function checkContinue(r: MacStartRequest): void {
  const c = r.continue;
  if (!isObject(c)) throw bad("continue must be an object");
  if (!safeBranch(c.branch) || !c.branch.startsWith("session/")) throw bad(`continue.branch ${String(c.branch)} is not a safe session branch (session/...)`);
  // Its worktree is <worktreeRoot>/<name>: a name of more than one path segment would put it where no end can find it.
  if (!isSafeName(c.branch.slice("session/".length))) throw bad(`continue.branch ${c.branch} is not session/ followed by a safe worktree name`);
  if (typeof c.head !== "string" || !COMMIT.test(c.head)) throw bad("continue.head must be a 40- or 64-hex commit");
  if (typeof c.adoptWorktree !== "boolean") throw bad("continue.adoptWorktree must be a boolean");
  if ((c.resume === undefined) === (c.handoff === undefined)) throw bad("a continue either resumes a conversation or hands off a transcript, not both or neither");
  if (c.resume !== undefined) {
    if (typeof c.resume !== "string" || !UUID.test(c.resume)) throw bad("continue.resume must be a conversation id (a UUID)");
    if (r.prompt !== undefined) throw bad("a resumed conversation takes no prompt");
    return;
  }
  if (typeof c.handoff !== "string") throw bad("continue.handoff must be a string");
  const bytes = Buffer.byteLength(c.handoff, "utf8");
  if (bytes > MAX_HANDOFF_BYTES) throw new MacHostError(413, "too-large", `the handoff transcript is ${bytes} bytes; at most ${MAX_HANDOFF_BYTES} are taken`);
  if (typeof r.prompt !== "string" || r.prompt.split(HANDOFF_PATH_TOKEN).length !== 2) {
    throw bad(`a handoff prompt names the transcript with ${HANDOFF_PATH_TOKEN} exactly once`);
  }
}

// A missing base file is an owner without settings; anything else unreadable refuses, so a session
// never starts with silently different settings than the owner's.
function readSettingsBase(path: string): Record<string, unknown> {
  const unreadable = (why: string) => new MacHostError(500, "settings-unreadable", `the Claude settings base ${path} is unreadable: ${why}`);
  let text: string;
  try { text = readFileSync(path, "utf8"); }
  catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw unreadable((e as Error).message);
  }
  let v: unknown;
  try { v = JSON.parse(text); } catch (e) { throw unreadable((e as Error).message); }
  if (!isObject(v) || (v.env !== undefined && !isObject(v.env)) || (v.enabledPlugins !== undefined && !isObject(v.enabledPlugins))) {
    throw unreadable("not a settings object");
  }
  const p = v.permissions;
  if (p !== undefined && (!isObject(p) || (p.deny !== undefined && !(Array.isArray(p.deny) && p.deny.every((d) => typeof d === "string"))))) {
    throw unreadable("permissions is not an object with a list of deny rules");
  }
  return v;
}

// `quoted` is the hook path as seed-codex-hooks.sh quotes it (printf %q); the command mirrors its cmd(). Only this
// checkout's hook counts: a stale entry of another checkout would report to nothing.
function hasDevdStopHook(file: string, quoted: string): boolean {
  let v: { hooks?: { Stop?: { hooks?: { command?: string }[] }[] } };
  try { v = JSON.parse(readFileSync(file, "utf8")); } catch { return false; } // missing or corrupt: the caller refuses
  const own = `[ -x ${quoted} ] && ${quoted} stop || true`;
  return (v.hooks?.Stop ?? []).some((g) => (g.hooks ?? []).some((h) => h.command === own));
}

type Busy = "start" | "end" | "switch";

export class MacSessionHost {
  // What runs on a session right now. A start or end devd gave up on keeps running here; an end waits for it. A switch
  // types into the pane, relaunches it and rewrites the session's files, so nothing else may run on the session then.
  private readonly busy = new Map<string, { kind: Busy; done: Promise<unknown> }>();

  constructor(private readonly d: { cfg: MacConfig; run: Runner; repoRoot: string; now?: () => Date; sessionPath: () => Promise<string>; relay: Pick<SshRelay, "open" | "close" | "sockPath"> }) {}

  private tmux(...args: string[]) { return [this.d.cfg.tmuxBin, "-u", "-L", this.d.cfg.tmuxSocket, ...args]; }
  private get hook() { return join(this.d.repoRoot, "image", "vendor", "devd-hooks", "devd-hook.sh"); }
  private get launcher() { return join(this.d.repoRoot, "listener", "bin", "mac-agent-launch.sh"); }
  // The start and a relaunch run the same Claude; a relaunch, and a continue that resumes, add --resume.
  private claudeArgv(settings: string, mcpConfig: string, resume?: string) {
    return [this.d.cfg.claudeBin, "--dangerously-skip-permissions", "--settings", settings, "--mcp-config", mcpConfig,
      ...(resume !== undefined ? ["--resume", resume] : [])];
  }

  private refuseBusy(id: string): void {
    const b = this.busy.get(id);
    if (b) throw new MacHostError(409, `${b.kind}-in-progress`, `a ${b.kind} of ${id} is already running on the Mac`);
  }

  private hold<T>(id: string, kind: Busy, p: Promise<T>): Promise<T> {
    const entry = { kind, done: p };
    this.busy.set(id, entry);
    const clear = () => { if (this.busy.get(id) === entry) this.busy.delete(id); };
    p.then(clear, clear);
    return p;
  }

  /** Runs `fn` as the session's account switch: refused while a start, end or switch of it runs; an end and a typed
   *  message are refused while it runs. */
  asSwitch<T>(id: string, fn: () => Promise<T>): Promise<T> {
    try { this.refuseBusy(id); } catch (e) { return Promise.reject(e); }
    return this.hold(id, "switch", guarded(fn));
  }

  switching(id: string): boolean { return this.busy.get(id)?.kind === "switch"; }

  private git(repo: string, ...args: string[]) { return [this.d.cfg.gitBin, "-C", repo, ...args]; }

  private mustGit(repo: string, ...args: string[]): Promise<string> { return mustGit(this.d, repo, ...args); }

  has(id: string): Promise<boolean> {
    return guarded(async () => {
      const r = await this.d.run(this.tmux("has-session", "-t", `=${macTmuxName(id)}`));
      if (r.code === 0) return true;
      if (NO_SERVER.test(r.stderr) || r.stderr.includes("can't find session")) return false;
      throw new MacHostError(500, "tmux-failed", `tmux has-session failed: ${r.stderr.trim()}`);
    });
  }

  list(): Promise<MacSessionsList> {
    return guarded(async () => {
      const r = await this.d.run(this.tmux("list-sessions", "-F", "#{session_name}"));
      if (r.code !== 0) {
        if (NO_SERVER.test(r.stderr)) return { sessions: [] };
        throw new MacHostError(500, "tmux-failed", `tmux list-sessions failed: ${r.stderr.trim()}`);
      }
      return { sessions: r.stdout.split("\n").filter((n) => n.startsWith("dev-")).map((n) => ({ id: n, tmux: n })) };
    });
  }

  start(req: MacStartRequest, signal?: AbortSignal): Promise<MacStartResult> {
    const id = isObject(req) && typeof req.id === "string" ? req.id : null;
    if (id === null) return guarded(() => this.doStart(req, signal));
    try { this.refuseBusy(id); } catch (e) { return Promise.reject(e); }
    return this.hold(id, "start", guarded(() => this.doStart(req, signal)));
  }

  // The id comes from a URL and ends up in `rm -rf <sessionsDir>/<id>`, so it gets the start's id check.
  private checkId(id: string): void {
    if (!isSafeName(id) || !id.startsWith("dev-") || id.includes(".")) {
      throw new MacHostError(400, "bad-request", `"${id}" is not a Mac session id`);
    }
  }

  // null: the session was never recorded here (or is already gone).
  private readSession(id: string): MacSessionInfo | null {
    const file = join(this.d.cfg.sessionsDir, id, "session.json");
    const unreadable = (why: string) => new MacHostError(500, "session-unreadable", `${file} is unreadable: ${why}`);
    let text: string;
    try { text = readFileSync(file, "utf8"); }
    catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw unreadable((e as Error).message);
    }
    let v: unknown;
    try { v = JSON.parse(text); } catch (e) { throw unreadable((e as Error).message); }
    if (!isObject(v) || typeof v.repoPath !== "string" || typeof v.worktree !== "string") throw unreadable("repoPath or worktree is missing");
    if (typeof v.branch !== "string" || !v.branch) throw unreadable("branch is missing");
    if ((v.agent !== "claude" && v.agent !== "codex") || typeof v.accountId !== "string" || !v.accountId) throw unreadable("agent or accountId is missing");
    // `worktree remove --force` deletes the folder, so it only ever targets one this listener made.
    if (dirname(v.worktree) !== this.d.cfg.worktreeRoot) throw unreadable(`${v.worktree} is not directly inside ${this.d.cfg.worktreeRoot}`);
    return { repoPath: v.repoPath, worktree: v.worktree, branch: v.branch, agent: v.agent, accountId: v.accountId };
  }

  // null: the session was never recorded here (or is already gone).
  session(id: string): MacSessionInfo | null {
    this.checkId(id);
    return this.readSession(id);
  }

  // Where devd puts a composer image so the agent can read it by path. Sync like `session`, so fs errors are
  // mapped here (what `guarded` does for the async methods).
  saveInboxImage(id: string, name: string, bytes: Uint8Array): MacInboxResult {
    const bad = (m: string) => new MacHostError(400, "bad-request", m);
    this.checkId(id);
    if (!THREAD_IMAGE_NAME.test(name)) throw bad(`"${name}" is not <uuid>.<png|jpg|webp|gif>`);
    if (bytes.length === 0) throw bad("the image is empty");
    // The cap is devd's, from shared/macHost.ts: devd refuses larger images before it sends one.
    if (bytes.length > MAX_THREAD_IMAGE_BYTES) {
      throw new MacHostError(413, "too-large", `the image is ${bytes.length} bytes; at most ${MAX_THREAD_IMAGE_BYTES} are taken`);
    }
    try {
      if (!this.readSession(id)) throw new MacHostError(404, "no-session", `no session ${id} on the Mac`);
      const inbox = join(this.d.cfg.sessionsDir, id, "inbox");
      try { mkdirSync(inbox, { mode: 0o700 }); }
      catch (e) { if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e; }
      // lstat does not follow: a symlink here would send the image wherever it points.
      if (!lstatSync(inbox).isDirectory()) throw new Error(`${inbox} must be a directory, not a symlink or file`);
      const path = join(inbox, name);
      try { writeFileSync(path, bytes, { flag: "wx", mode: 0o600 }); }
      catch (e) {
        if ((e as NodeJS.ErrnoException).code === "EEXIST") throw new MacHostError(409, "exists", `${name} is already in the inbox of ${id}`);
        throw e;
      }
      return { path };
    } catch (e) {
      if (e instanceof MacHostError) throw e;
      throw new MacHostError(500, "fs-failed", (e as Error).message);
    }
  }

  /** An image the session's agent names by path (a SendUserFile file, a path in its answer), for the chat's preview.
   *  Only from the session's own folders: its worktree, its inbox, and Claude's temporary folder for the worktree
   *  (`/tmp/claude-<uid>/<worktree path with every other character a dash>`, where its scratchpad is; named after the
   *  path as given and as resolved, since Claude's cwd is the resolved one), after symlinks are resolved; only a
   *  png/jpeg/webp/gif by its bytes, at most MAX_AGENT_IMAGE_BYTES. Read through one descriptor opened without
   *  blocking, so a file swapped for a FIFO or grown after the check holds nothing up. */
  agentImage(id: string, path: string): { type: string; bytes: Uint8Array } {
    this.checkId(id);
    if (!path.startsWith("/") || path.includes("\0")) throw new MacHostError(400, "bad-request", "the path must be absolute");
    const code = (e: unknown) => (e as NodeJS.ErrnoException).code ?? "";
    const missing = (e: unknown) => ["ENOENT", "ENOTDIR"].includes(code(e));
    try {
      const s = this.readSession(id);
      if (!s) throw new MacHostError(404, "no-session", `no session ${id} on the Mac`);
      const tmpOf = (wt: string) => join("/tmp", `claude-${process.getuid!()}`, wt.replace(/[^A-Za-z0-9]/g, "-"));
      const candidates = [s.worktree, join(this.d.cfg.sessionsDir, id, "inbox"), tmpOf(s.worktree)];
      try { candidates.push(tmpOf(realpathSync(s.worktree))); } catch (e) { if (!missing(e)) throw e; }
      const roots: string[] = [];
      for (const root of candidates) {
        // A folder that does not exist (no inbox yet, no scratchpad), or one the listener may not open (macOS privacy
        // rules), holds nothing it could serve: the file is looked for in the others.
        try { roots.push(realpathSync(root)); } catch (e) { if (!missing(e) && !["EACCES", "EPERM"].includes(code(e))) throw e; }
      }
      let file: string;
      try { file = realpathSync(path); } catch (e) {
        if (missing(e)) throw new MacHostError(404, "not-found", `${path} does not exist`);
        throw e;
      }
      if (!roots.some((r) => file === r || file.startsWith(r + "/"))) {
        throw new MacHostError(403, "outside-session", `${path} is not in the session's worktree, inbox or scratchpad`);
      }
      let fd: number;
      try { fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); } catch (e) {
        if (missing(e) || code(e) === "ELOOP") throw new MacHostError(404, "not-found", `${path} does not exist`);
        throw e;
      }
      let bytes: Uint8Array;
      try {
        const st = fstatSync(fd);
        if (!st.isFile()) throw new MacHostError(404, "not-found", `${path} is not a file`);
        if (st.size > MAX_AGENT_IMAGE_BYTES) throw new MacHostError(413, "too-large", `${path} is over ${MAX_AGENT_IMAGE_BYTES} bytes`);
        // One byte past the cap tells a file that grew since the fstat.
        const buf = new Uint8Array(MAX_AGENT_IMAGE_BYTES + 1);
        let n = 0;
        for (let r; n < buf.length && (r = readSync(fd, buf, n, buf.length - n, null)) > 0;) n += r;
        if (n > MAX_AGENT_IMAGE_BYTES) throw new MacHostError(413, "too-large", `${path} is over ${MAX_AGENT_IMAGE_BYTES} bytes`);
        bytes = buf.slice(0, n);
      } finally { closeSync(fd); }
      const ext = sniffImage(bytes);
      if (!ext) throw new MacHostError(415, "not-an-image", `${path} is not a png, jpeg, webp or gif`);
      return { type: THREAD_IMAGE_TYPES[ext], bytes };
    } catch (e) {
      if (e instanceof MacHostError) throw e;
      throw new MacHostError(500, "fs-failed", (e as Error).message);
    }
  }

  // null: git could not read the status.
  private async porcelain(wt: string): Promise<string[] | null> {
    const r = await this.d.run(this.git(wt, "status", "--porcelain", "--untracked-files=all"));
    return r.code === 0 ? r.stdout.split("\n").filter(Boolean) : null;
  }

  private async killTmux(name: string): Promise<void> {
    const r = await this.d.run(this.tmux("kill-session", "-t", `=${name}`));
    if (r.code !== 0 && !NO_SERVER.test(r.stderr) && !r.stderr.includes("can't find session")) {
      throw new MacHostError(500, "tmux-failed", `tmux kill-session failed: ${r.stderr.trim()}`);
    }
  }

  end(id: string, o: { force: boolean; keepWorktree: boolean }): Promise<MacEndResult> {
    return guarded(async () => {
      this.checkId(id);
      // A start or end devd gave up on keeps running; ending before it finishes would orphan what it creates.
      // Its own outcome (success or refusal) is not this call's concern: either way what exists is ended below.
      for (let b = this.busy.get(id); b && b.kind !== "switch"; b = this.busy.get(id)) await b.done.catch(() => undefined);
      // A switch rewrites the session's files and relaunches its pane: removing them under it would break both.
      this.refuseBusy(id);
      return this.hold(id, "end", this.doEnd(id, o));
    });
  }

  private async doEnd(id: string, o: { force: boolean; keepWorktree: boolean }): Promise<MacEndResult> {
    const session = this.readSession(id);
    const dir = join(this.d.cfg.sessionsDir, id);
    if (!session) {
      if (await this.has(id)) await this.killTmux(macTmuxName(id));
      this.d.relay.close(id);
      rmSync(dir, { recursive: true, force: true });
      return { keptWorktree: null, head: null };
    }
    const wt = session.worktree;
    const present = existsSync(wt);
    if (present && !o.keepWorktree && !o.force) {
      const files = await this.porcelain(wt);
      if (files === null) throw new MacHostError(409, "status-unknown", `git could not read the status of ${wt}; end with force to discard it anyway`);
      if (files.length > 0) throw new MacHostError(409, "uncommitted", `${wt} has uncommitted changes`, files);
    }
    await this.killTmux(macTmuxName(id));
    // Read after the agent stopped, so a commit it made last is included; before the worktree goes. A failure is
    // retryable: a second end finds no tmux and comes here again.
    // A repo folder the owner deleted or moved has no branch to read; the end still has to clean up what is left.
    const head = existsSync(session.repoPath) ? await branchHead(this.d, session.repoPath, session.branch) : null;
    // A folder the owner deleted by hand is still registered with its branch, which would refuse every later start on
    // this slot (branch-in-use); remove clears it. Never `worktree prune`: that drops the owner's other missing worktrees.
    if (!o.keepWorktree && (present || (existsSync(session.repoPath) && (await registered(this.d, session.repoPath, wt))))) {
      const r = await this.d.run(this.git(session.repoPath, "worktree", "remove", "--force", wt));
      // Never fall back to rm: a worktree git still tracks must not be deleted behind its back.
      if (r.code !== 0) throw new MacHostError(500, "worktree-remove-failed", `git worktree remove ${wt} failed: ${r.stderr.trim()}`);
    }
    this.d.relay.close(id);
    rmSync(dir, { recursive: true, force: true });
    return { keptWorktree: present && o.keepWorktree ? wt : null, head };
  }

  // After a listener restart the relay sockets are gone while their sessions live on. It never asks tmux: a session
  // dir exists from start to end, and a relay for a session whose tmux is gone is harmless until its end.
  restoreRelays(): { opened: string[]; skipped: { id: string; reason: string }[] } {
    const opened: string[] = [];
    const skipped: { id: string; reason: string }[] = [];
    let names: string[];
    try { names = readdirSync(this.d.cfg.sessionsDir); }
    catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return { opened, skipped };
      throw new MacHostError(500, "fs-failed", `${this.d.cfg.sessionsDir} could not be listed: ${(e as Error).message}`);
    }
    for (const id of names.sort()) {
      if (!isSafeName(id) || !id.startsWith("dev-") || id.includes(".")) continue;
      try {
        const devdUrl = this.readDevdUrl(id);
        if (devdUrl === null) {
          skipped.push({ id, reason: "started before srv was available on the Mac: srv needs a new session" });
          continue;
        }
        this.d.relay.open(id, devdUrl);
        opened.push(id);
      } catch (e) { skipped.push({ id, reason: (e as Error).message }); }
    }
    return { opened, skipped };
  }

  // null: the session was recorded before session.json carried devdUrl.
  private readDevdUrl(id: string): string | null {
    const file = join(this.d.cfg.sessionsDir, id, "session.json");
    const unreadable = (why: string) => new MacHostError(500, "session-unreadable", `${file} is unreadable: ${why}`);
    let v: unknown;
    try { v = JSON.parse(readFileSync(file, "utf8")); } catch (e) { throw unreadable((e as Error).message); }
    if (!isObject(v)) throw unreadable("not an object");
    if (v.devdUrl === undefined) return null;
    if (typeof v.devdUrl !== "string" || !v.devdUrl) throw unreadable("devdUrl is not a string");
    return v.devdUrl;
  }

  changes(id: string): Promise<string[] | null> {
    return guarded(async () => {
      this.checkId(id);
      const session = this.readSession(id);
      if (!session) throw new MacHostError(404, "no-session", `no session ${id} on the Mac`);
      return existsSync(session.worktree) ? this.porcelain(session.worktree) : null;
    });
  }

  copyModeCancel(id: string, name: string): Promise<void> {
    return guarded(async () => {
      this.checkId(id);
      if (!GROUPED_NAME.test(name)) throw new MacHostError(400, "bad-request", `"${name}" is not a grouped tmux session name (web-...)`);
      const r = await this.d.run(this.tmux("send-keys", "-t", `=${name}`, "-X", "cancel"));
      if (r.code !== 0) throw new MacHostError(500, "tmux-failed", `tmux send-keys -X cancel failed: ${r.stderr.trim()}`);
    });
  }

  private async checkRepo(repoPath: string): Promise<string> {
    const bad = (why: string) => new MacHostError(400, "bad-request", `${repoPath} ${why}`);
    let real: string;
    try { real = realpathSync(repoPath); } catch { throw bad("does not exist on the Mac"); }
    // A configured root that does not exist holds no project, so it simply never matches.
    const roots = this.d.cfg.projectRoots.flatMap((r) => (existsSync(r) ? [realpathSync(r)] : []));
    if (!roots.includes(dirname(real))) throw bad(`is not a folder directly inside a project root (${this.d.cfg.projectRoots.join(", ")})`);
    if (!isSafeName(basename(real))) throw bad("does not have a safe project name (letters, digits, . _ -, no leading dot)");
    const kind = await repoKind(this.d.cfg, this.d.run, real);
    if (kind !== "repo") throw bad(kind === "worktree" ? "is a linked worktree, not a project" : "is not the root of a git repo");
    return real;
  }

  /** The account's Claude pool profile, refused when it is missing or its `projects` is not the shared link. */
  claudeProfile(accountId: string): string {
    return this.checkProfile("claude", accountId);
  }

  /** Marks `repoPath` trusted in the Claude profile, so Claude does not stop at "do you trust this folder?" in the
   *  Terminal tab: it asks once per profile and repo, keyed by the repo's main worktree (a linked worktree too), and
   *  the owner picked the repo. Claude saves this file under its own lock and re-reads it first, so a running Claude
   *  keeps the mark; only a save of its that lands between this read and rename is lost. An unreadable file, or a link
   *  that does not resolve, is never replaced. */
  trustClaudeRepo(profile: string, repoPath: string): void {
    this.fsSync(() => {
      const link = join(profile, ".claude.json");
      // Claude reads a legacy .config.json instead when there is one: a mark here would not reach it.
      if (existsSync(join(profile, ".config.json"))) {
        throw new MacHostError(500, "profile-unreadable", `${profile} has a legacy .config.json, which Claude reads instead of .claude.json; move it aside, then retry`);
      }
      const st = lstatOrNull(link);
      let file = link;
      const unreadable = (why: string) => new MacHostError(500, "profile-unreadable", `${file} is unreadable: ${why}; fix or remove it, then retry`);
      if (st?.isSymbolicLink()) {
        try { file = realpathSync(link); } catch (e) { throw unreadable(`it is a link that does not resolve (${(e as Error).message})`); }
      }
      let v: unknown = {};
      if (st !== null) {
        try { v = JSON.parse(readFileSync(file, "utf8")); } catch (e) { throw unreadable((e as Error).message); }
        if (!isObject(v)) throw unreadable("not an object");
      }
      const config = v as Record<string, unknown>;
      const projects = Object.hasOwn(config, "projects") ? config.projects : {};
      if (!isObject(projects)) throw unreadable("its projects is not an object");
      const entry = Object.hasOwn(projects, repoPath) ? projects[repoPath] : {};
      if (!isObject(entry)) throw unreadable(`its entry for ${repoPath} is not an object`);
      if (entry.hasTrustDialogAccepted === true) return;
      writeFileAtomic(file, JSON.stringify({ ...config, projects: { ...projects, [repoPath]: { ...entry, hasTrustDialogAccepted: true } } }, null, 2) + "\n");
    });
  }

  /** Marks `repoPath` trusted in the Codex profile's config.toml, so Codex does not stop at "do you trust the contents of
   *  this directory?" in the Terminal tab: it asks once per CODEX_HOME and repo, keyed by the repo's main worktree (a
   *  linked worktree too), and the owner picked the repo. There is no TOML writer here, so the owner's text is only
   *  appended to, or the mark inserted right under the repo's own table header; the result must parse back to the same
   *  config plus the mark. A trust_level already there is the owner's and stays as it is. As with Claude, a save of a
   *  running Codex that lands between this read and rename is lost. */
  trustCodexRepo(profile: string, repoPath: string): void {
    this.fsSync(() => {
      const link = join(profile, "config.toml");
      const st = lstatOrNull(link);
      let file = link;
      const unreadable = (why: string) => new MacHostError(500, "profile-unreadable", `${file} is unreadable: ${why}; fix or remove it, then retry`);
      if (st?.isSymbolicLink()) {
        try { file = realpathSync(link); } catch (e) { throw unreadable(`it is a link that does not resolve (${(e as Error).message})`); }
      }
      let text = "";
      let config: Record<string, unknown> = {};
      if (st !== null) {
        try { text = readFileSync(file, "utf8"); config = Bun.TOML.parse(text) as Record<string, unknown>; }
        catch (e) { throw unreadable((e as Error).message); }
      }
      const projects = Object.hasOwn(config, "projects") ? config.projects : {};
      if (!isObject(projects)) throw unreadable("its projects is not a table");
      const header = `[projects.${tomlString(repoPath)}]`;
      const mark = 'trust_level = "trusted"';
      const unsafe = (why: string) => new MacHostError(500, "profile-unreadable",
        `${file} cannot be marked safely: ${why}; give the entry for ${repoPath} ${mark} there yourself, then retry`);
      const eol = text.includes("\r\n") ? "\r\n" : "\n";
      let entry: Record<string, unknown> = {};
      let next: string;
      if (!Object.hasOwn(projects, repoPath)) {
        next = `${text}${text === "" || text.endsWith("\n") ? "" : eol}${header}${eol}${mark}${eol}`;
      } else {
        const v = projects[repoPath];
        if (!isObject(v)) throw unreadable(`its entry for ${repoPath} is not a table`);
        entry = v;
        // Codex asks only when there is no trust_level; "untrusted" starts without the question too.
        if (Object.hasOwn(entry, "trust_level")) return;
        const lines = text.split("\n");
        const at = lines.flatMap((l, i) => {
          const t = l.trimStart();
          return t.startsWith(header) && /^\s*(#.*)?\r?$/.test(t.slice(header.length)) ? [i] : [];
        });
        if (at.length !== 1) throw unsafe(`the header of its entry for ${repoPath} is not in the form [projects."<path>"] that the listener can edit safely`);
        lines.splice(at[0]! + 1, 0, mark + eol.slice(0, -1));
        next = lines.join("\n");
      }
      // Catches what text edits cannot see, e.g. an inline `projects = {…}` that a table header may not extend.
      let after: unknown;
      try { after = Bun.TOML.parse(next); }
      catch (e) { throw unsafe(`the mark would make it invalid (${(e as Error).message})`); }
      if (!Bun.deepEquals(after, { ...config, projects: { ...projects, [repoPath]: { ...entry, trust_level: "trusted" } } }, true)) {
        throw unsafe("the mark would change more than the repo's entry");
      }
      writeFileAtomic(file, next);
    });
  }

  // Sync like `session`, so fs errors are mapped here (what `guarded` does for the async methods).
  private fsSync<T>(fn: () => T): T {
    try { return fn(); }
    catch (e) {
      if (e instanceof MacHostError) throw e;
      throw new MacHostError(500, "fs-failed", (e as Error).message);
    }
  }

  /** Writes the session's Claude settings (the owner's base, devd's env and denied tools, the devd hooks); returns the path. */
  writeClaudeSettings(id: string, env: Record<string, string>, denyTools: string[]): string {
    this.checkId(id);
    return this.fsSync(() => {
      const path = join(this.d.cfg.sessionsDir, id, "settings.json");
      const settings = buildClaudeSettings(readSettingsBase(this.d.cfg.claudeSettingsBase), { hook: this.hook, env, disabledPlugins: this.d.cfg.disabledPlugins, denyTools });
      writeFileAtomic(path, JSON.stringify(settings, null, 2) + "\n");
      return path;
    });
  }

  /** Records the session's account in session.json. Only `accountId` changes: every other key, known or not, stays. */
  recordAccount(id: string, accountId: string): void {
    this.checkId(id);
    if (!isSafeName(accountId)) throw new MacHostError(400, "bad-request", `"${accountId}" is not a safe account id`);
    this.fsSync(() => {
      const file = join(this.d.cfg.sessionsDir, id, "session.json");
      let text: string;
      try { text = readFileSync(file, "utf8"); }
      catch (e) {
        if ((e as NodeJS.ErrnoException).code === "ENOENT") throw new MacHostError(404, "no-session", `no session ${id} on the Mac`);
        throw e;
      }
      let v: unknown;
      try { v = JSON.parse(text); } catch (e) { throw new MacHostError(500, "session-unreadable", `${file} is unreadable: ${(e as Error).message}`); }
      if (!isObject(v)) throw new MacHostError(500, "session-unreadable", `${file} is unreadable: not an object`);
      writeFileAtomic(file, JSON.stringify({ ...v, accountId }, null, 2) + "\n");
    });
  }

  /** The PATH the session's tmux environment holds (the start's), which a relaunch runs with. */
  sessionPath(id: string, timeoutMs: number): Promise<string> {
    return guarded(async () => {
      this.checkId(id);
      const p = await this.d.run(this.tmux("show-environment", "-t", `=${macTmuxName(id)}`, "PATH"), { timeoutMs });
      const path = p.code === 0 && p.stdout.startsWith("PATH=") ? p.stdout.slice("PATH=".length).replace(/\n$/, "") : "";
      if (!path) throw new MacHostError(500, "tmux-failed", `the PATH of ${id} could not be read from tmux: ${(p.stderr || p.stdout).trim() || "it is empty"}`);
      return path;
    });
  }

  /** Replaces the pane's process with Claude on `profile`, resuming conversation `resume`, then makes the session's own
   *  environment match, so a later pane of the session starts on the same account. `path`: the session's PATH
   *  (`sessionPath`). `timeoutMs`: per tmux call, so a hung tmux cannot hold the session's switch (and its busy entry) open. */
  relaunchClaude(id: string, x: { profile: string; env: Record<string, string>; mcpConfig: string; resume: string; path: string; timeoutMs: number }): Promise<void> {
    return guarded(async () => {
      this.checkId(id);
      const session = this.readSession(id);
      if (!session) throw new MacHostError(404, "no-session", `no session ${id} on the Mac`);
      const env = { ...x.env, CLAUDE_CONFIG_DIR: x.profile };
      const settings = join(this.d.cfg.sessionsDir, id, "settings.json");
      // respawn-pane, not a command typed into the pane's shell: that shell is the owner's login zsh, where `claude` may
      // be an alias, and the MCP config would land in the shell's history. -e carries what changes; everything else (the
      // session id, its secret, SRV_AGENT_SOCK) the new process takes from the session's environment. PATH is the
      // exception: tmux gives the new process the calling client's PATH, so the listener runs the client with the session's.
      const r = await this.d.run(this.tmux("respawn-pane", "-k", "-t", `=${macTmuxName(id)}:`, "-c", session.worktree,
        ...Object.entries(env).flatMap(([k, v]) => ["-e", `${k}=${v}`]),
        "/bin/sh", this.launcher, ...this.claudeArgv(settings, x.mcpConfig, x.resume)), { timeoutMs: x.timeoutMs, env: { PATH: x.path } });
      if (r.code !== 0) throw new MacHostError(500, "tmux-failed", `tmux respawn-pane failed: ${r.stderr.trim()}`);
      // Only after the respawn: a failed one leaves the session's environment as it was.
      for (const [k, v] of Object.entries(env)) {
        const e = await this.d.run(this.tmux("set-environment", "-t", `=${macTmuxName(id)}`, k, v), { timeoutMs: x.timeoutMs });
        if (e.code !== 0) throw new SessionEnvError(`tmux set-environment ${k} failed: ${e.stderr.trim()}`);
      }
    });
  }

  private checkProfile(agent: MacStartRequest["agent"], accountId: string): string {
    const profile = join(agent === "claude" ? this.d.cfg.claudePoolDir : this.d.cfg.codexPoolDir, accountId);
    const missing = (path: string) =>
      new MacHostError(409, "profile-missing", `account ${accountId} is not logged in on this Mac: expected ${path} (docs/mac.md, section 8)`);
    if (!existsSync(profile) || !statSync(profile).isDirectory()) throw missing(profile);
    // Claude keeps its credentials in the Keychain, so only Codex has a file to check.
    const auth = join(profile, "auth.json");
    if (agent === "codex" && (!existsSync(auth) || statSync(auth).size === 0)) throw missing(auth);
    if (agent === "claude") this.linkProjects(profile);
    return profile;
  }

  // Every Claude profile shares one transcripts folder, so a conversation stays readable after an account switch.
  // Not rolled back: the profile is shared with the owner's other sessions. Nothing is moved or merged here.
  private linkProjects(profile: string): void {
    const shared = this.d.cfg.claudeProjectsDir;
    const link = join(profile, "projects");
    try { mkdirSync(shared, { recursive: true }); }
    catch (e) { throw new MacHostError(500, "fs-failed", `${shared} could not be created: ${(e as Error).message}`); }
    let st;
    try { st = lstatSync(link); }
    catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw new MacHostError(500, "fs-failed", `${link} could not be read: ${(e as Error).message}`);
      try { symlinkSync(shared, link); }
      catch (e2) { throw new MacHostError(500, "fs-failed", `${link} could not be linked to ${shared}: ${(e2 as Error).message}`); }
      return;
    }
    // A link elsewhere that dangles has no realpath: it is a link to another place all the same.
    const target = st.isSymbolicLink() ? (() => {
      try { return realpathSync(link); }
      catch (e) {
        if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
        throw new MacHostError(500, "fs-failed", `${link} could not be resolved: ${(e as Error).message}`);
      }
    })() : null;
    if (target !== null && target === realpathSync(shared)) return;
    throw new MacHostError(409, "profile-projects",
      `${link} must be a link to ${shared}, so a conversation survives an account switch: move what it holds there, then ln -s ${shared} ${link} (docs/mac.md, section 8)`);
  }

  private async base(repo: string): Promise<string> {
    const { run } = this.d;
    const noDefault = (why: string) => new MacHostError(409, "no-default-branch", `${repo}: ${why}`);
    const origin = await run(this.git(repo, "remote", "get-url", "origin"));
    if (origin.code === 2) { // no such remote: a local-only project starts from its checked-out branch
      const head = await run(this.git(repo, "symbolic-ref", "--short", "HEAD"));
      if (head.code !== 0) throw noDefault("there is no origin and HEAD is detached; check out the default branch");
      return head.stdout.trim();
    }
    if (origin.code !== 0) throw new MacHostError(500, "git-failed", `git remote get-url origin failed: ${origin.stderr.trim()}`);
    const fetch = await run(this.git(repo, "fetch", "origin"), NETWORK);
    if (fetch.code !== 0) throw new MacHostError(502, "fetch-failed", `git fetch origin failed in ${repo}: ${fetch.stderr.trim()}`);
    const originHead = () => run(this.git(repo, "symbolic-ref", "--short", "refs/remotes/origin/HEAD"));
    let head = await originHead();
    if (head.code !== 0) {
      const set = await run(this.git(repo, "remote", "set-head", "origin", "--auto"), NETWORK);
      if (set.code !== 0) throw noDefault(`origin/HEAD is unknown and git remote set-head origin --auto failed: ${set.stderr.trim()}`);
      head = await originHead();
      if (head.code !== 0) throw noDefault("origin has no default branch (origin/HEAD)");
    }
    return head.stdout.trim();
  }

  // A local branch left by an ended session with the same number would otherwise be reused.
  private async setAsideBranch(repo: string, branch: string, undos: Undo[]): Promise<string | null> {
    if ((await this.d.run(this.git(repo, "rev-parse", "--verify", "--quiet", `refs/heads/${branch}`))).code !== 0) return null;
    const used = await this.mustGit(repo, "worktree", "list", "--porcelain");
    if (used.split("\n").includes(`branch refs/heads/${branch}`)) {
      throw new MacHostError(409, "branch-in-use", `${branch} is checked out in another worktree of ${repo}`);
    }
    const target = endedBranch(branch, (this.d.now ?? (() => new Date()))());
    await this.mustGit(repo, "branch", "-m", branch, target);
    undos.push(() => this.mustGit(repo, "branch", "-m", target, branch));
    return target;
  }

  // --no-track: a plain `git push` from the session must not target the default branch.
  private async cutBranch(repo: string, branch: string, wt: string, from: string, undos: Undo[]): Promise<void> {
    await this.mustGit(repo, "worktree", "add", "--no-track", "-b", branch, wt, from);
    undos.push(async () => {
      await this.mustGit(repo, "worktree", "remove", "--force", wt);
      await this.mustGit(repo, "branch", "-D", branch);
    });
  }

  private async seedCodexHooks(profile: string, hook: string): Promise<void> {
    const r = await this.d.run(["/bin/bash", join(this.d.repoRoot, "image", "seed-codex-hooks.sh")],
      { env: { CODEX_HOME: profile, DEVD_HOOK: hook, WARP_HOOK: "/nonexistent" } });
    const q = await this.d.run(["/bin/bash", "-c", 'printf %q "$1"', "quote", hook]);
    if (q.code !== 0) throw new MacHostError(500, "hooks-failed", `quoting the hook path ${hook} failed: ${q.stderr.trim()}`);
    const file = join(profile, "hooks.json");
    // The seed script exits 0 without writing when jq is missing or the hook is not executable.
    if (r.code !== 0 || !hasDevdStopHook(file, q.stdout)) {
      throw new MacHostError(500, "hooks-failed",
        `the devd hooks were not written to ${file} (is jq on the listener's PATH and ${hook} executable?) ${r.stderr.trim()}`.trim());
    }
  }

  private async doStart(raw: MacStartRequest, signal?: AbortSignal): Promise<MacStartResult> {
    const { cfg, run } = this.d;
    const req = validate(raw);
    const repo = await this.checkRepo(req.repoPath);
    const profile = this.checkProfile(req.agent, req.accountId);
    if (req.agent === "claude") this.trustClaudeRepo(profile, repo);
    else this.trustCodexRepo(profile, repo);
    const tmuxName = macTmuxName(req.id);
    if (await this.has(req.id)) throw new MacHostError(409, "tmux-exists", `a tmux session ${tmuxName} already runs on the Mac`);
    // A continue runs where the ended session's work is now: its kept worktree, its branch in a worktree of its old name,
    // or a set-aside copy of it on the request's own branch and worktree.
    const source = req.continue ? await resolveContinue(this.d, repo, req.continue) : null;
    const own = source === null || source.kind === "set-aside-copy";
    const wt = own ? join(cfg.worktreeRoot, req.worktreeName) : source.worktree;
    const branch = own ? req.branch : source.branch;
    const taken = (p: string) => { try { lstatSync(p); return true; } catch { return false; } };
    if (source?.kind !== "kept-worktree" && taken(wt)) throw new MacHostError(409, "worktree-exists", `${wt} already exists`);
    const dir = join(cfg.sessionsDir, req.id);
    if (taken(dir)) throw new MacHostError(409, "session-exists", `${dir} is left from an earlier session ${req.id}`);
    const hook = this.hook;
    // Both agents' hooks run it; without it the session would never report to the Inbox.
    try { accessSync(hook, constants.X_OK); }
    catch (e) { throw new MacHostError(500, "hooks-failed", `the devd hook ${hook} is not executable: ${(e as Error).message}`); }
    // Once devd stopped waiting, nothing may start: it can no longer record the session. 499 is nginx's "client closed
    // request": devd already hung up, so no client reads this answer, and no real HTTP status says "the caller left".
    const live = () => {
      if (signal?.aborted) throw new MacHostError(499, "aborted", `devd cancelled the start of ${req.id}; nothing was started`);
    };

    const undos: Undo[] = [];
    try {
      live();
      let base: string;
      let archivedBranch: string | null = null;
      if (source === null) {
        base = await this.base(repo);
        if (req.branch === base || `origin/${req.branch}` === base) {
          throw new MacHostError(409, "default-branch", `${req.branch} is the base branch of ${repo}; a session never works on it`);
        }
        live();
        archivedBranch = await this.setAsideBranch(repo, req.branch, undos);
        live();
        await this.cutBranch(repo, req.branch, wt, base, undos);
      } else {
        // No fetch: the ended work is on this Mac, and the commit it ended on is what the session continues from (a kept
        // worktree: the commit it is on now).
        base = source.kind === "kept-worktree" ? source.head : req.continue!.head;
        if (source.kind === "set-aside-copy") {
          archivedBranch = await this.setAsideBranch(repo, req.branch, undos);
          live();
          await this.cutBranch(repo, req.branch, wt, source.ref, undos);
        } else if (source.kind === "branch") {
          await this.mustGit(repo, "worktree", "add", wt, source.branch);
          // The branch is the ended session's work: a rollback removes only the worktree made here.
          undos.push(() => this.mustGit(repo, "worktree", "remove", "--force", wt));
        }
        // A kept worktree holds the ended session's uncommitted files: nothing is made there and a rollback never removes it.
      }
      live();

      mkdirSync(cfg.sessionsDir, { recursive: true, mode: 0o700 });
      mkdirSync(dir, { mode: 0o700 });
      undos.push(() => rmSync(dir, { recursive: true, force: true }));
      const write = (name: string, v: unknown) => writeFileSync(join(dir, name), JSON.stringify(v, null, 2) + "\n", { mode: 0o600, flag: "wx" });
      write("session.json", { id: req.id, repoPath: repo, worktree: wt, branch, tmux: tmuxName, agent: req.agent, accountId: req.accountId, devdUrl: req.devdUrl });
      let prompt = req.prompt;
      if (req.continue?.handoff !== undefined) {
        const transcript = join(dir, "ended-transcript.md");
        writeFileSync(transcript, req.continue.handoff, { mode: 0o600, flag: "wx" });
        prompt = req.prompt!.split(HANDOFF_PATH_TOKEN).join(transcript);
      }
      const resume = req.continue?.resume;
      let agent: string[];
      if (req.agent === "claude") {
        agent = this.claudeArgv(this.writeClaudeSettings(req.id, req.env, req.claude!.denyTools), req.claude!.mcpConfig, resume);
      } else {
        // Not rolled back: the account profile is shared with the owner's other Codex sessions, and the seed only
        // replaces devd's own entries.
        await this.seedCodexHooks(profile, hook);
        const flags = ["-c", "check_for_update_on_startup=false", "-c", CODEX_TITLE, "--dangerously-bypass-approvals-and-sandbox", "--dangerously-bypass-hook-trust",
          ...req.codex!.configOverrides.flatMap((o) => ["-c", o])];
        // --cd: a thread resumed in another folder than it ran in would otherwise ask which one to use.
        agent = resume ? [cfg.codexBin, "resume", resume, "--cd", wt, ...flags] : [cfg.codexBin, ...flags];
      }
      live();
      // The dir is 0700 (mkdirSync above), so only the owner can reach the socket the relay puts in it.
      this.d.relay.open(req.id, req.devdUrl);
      undos.push(() => this.d.relay.close(req.id));
      live();

      let path = cfg.sessionPath;
      if (path === undefined) {
        try { path = await this.d.sessionPath(); }
        catch (e) { throw new MacHostError(500, "path-unavailable", `the session PATH could not be read from the login shell: ${(e as Error).message}`); }
      }
      const env: Record<string, string> = {
        ...req.env,
        PATH: `${join(this.d.repoRoot, "listener", "session-bin")}:${path}`,
        LANG: process.env.LANG ?? "en_US.UTF-8",
        ...(req.agent === "claude"
          ? { CLAUDE_CONFIG_DIR: profile, CLAUDE_CODE_EVEN_MORE_DANGEROUSLY_SKIP_PERMISSIONS: "1" }
          : { CODEX_HOME: profile }),
        DEVD_SESSION_ID: req.id,
        DEVD_URL: req.devdUrl,
        DEVBOX_SESSION_SECRET: req.secret,
        // Not SSH_AUTH_SOCK: git over SSH in the session keeps the owner's own agent. `srv` hands this socket to the
        // ssh it runs after a grant.
        SRV_AGENT_SOCK: this.d.relay.sockPath(req.id),
      };
      live();
      // tmux gives a pane started from a command client that client's PATH, over -e and the session's environment
      // (spawn.c): the tmux client itself runs with the session's PATH.
      const t = await run(this.tmux("new-session", "-d", "-s", tmuxName, "-c", wt, "-x", "200", "-y", "50",
        ...Object.entries(env).flatMap(([k, v]) => ["-e", `${k}=${v}`]),
        "/bin/sh", this.launcher, ...agent, ...(prompt ? ["--", prompt] : [])), { env: { PATH: env.PATH } });
      if (t.code !== 0) throw new MacHostError(500, "tmux-failed", `tmux new-session failed: ${t.stderr.trim()}`);
      undos.push(async () => {
        const k = await run(this.tmux("kill-session", "-t", `=${tmuxName}`));
        if (k.code !== 0 && !NO_SERVER.test(k.stderr) && !k.stderr.includes("can't find session")) throw new Error(`tmux kill-session failed: ${k.stderr.trim()}`);
      });
      if (!(await this.has(req.id))) throw new MacHostError(500, "tmux-failed", `the tmux session ${tmuxName} was gone right after its start`);
      return { worktree: wt, branch, base, archivedBranch, tmux: tmuxName, ...(source ? { continued: source.kind } : {}) };
    } catch (e) {
      const failed: string[] = [];
      for (const undo of undos.reverse()) {
        try { await undo(); } catch (u) { failed.push((u as Error).message); }
      }
      if (failed.length === 0) throw e;
      const err = e instanceof MacHostError ? e : new MacHostError(500, "fs-failed", (e as Error).message);
      console.error(`rollback of ${req.id} incomplete: ${failed.join("; ")}`);
      throw new MacHostError(err.status, err.code, `${err.message}; rollback incomplete: ${failed.join("; ")}`, err.files);
    }
  }
}
