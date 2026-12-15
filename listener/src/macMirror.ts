// The Chat view of a Mac session, for devd's tmux mirror: the pane probe, typing into the pane, and reading the
// conversation's transcript. devd decides what to do with the answers; the listener only resolves ids into its own
// directories and runs the shared probes (shared/mirrorProbes.ts) the way devd runs them in a VPS container.
import { closeSync, constants as C, fstatSync, lstatSync, openSync, readdirSync, realpathSync } from "node:fs";
import { join } from "node:path";
import {
  macTmuxName, type MacTranscriptChunk, type MacTranscriptCursor, type MacTranscriptRequest, type MacTypeRequest, type MacTypeResult,
} from "../../shared/macHost";
import { MAC_MIRROR_LOCATE, MAC_MIRROR_READY, MAC_MIRROR_SEND, MAC_PROBE_ENV, MIRROR_CODEX_READ, type MacProbeConfig } from "../../shared/mirrorProbes";
import { HEAD_BYTES, headHash, LINE_CAP, readChunk, rewritten } from "../../shared/transcriptChunk";
import type { MacConfig } from "./config";
import { MacHostError, type Runner } from "./git";
import type { MacSessionInfo } from "./macSessions";
import { guarded, isSafeName } from "./projects";

// devd's docker exec timeouts for the same scripts; their own alarms (locate and Codex read 8 s, send 12 s) fire
// first, so a hung tmux never leaves a send running to type later.
const LOCATE_MS = 10_000;
const SEND_MS = 15_000;
const CODEX_READ_MS = 10_000;
export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
// The send probe gets the agent names joined by "," on argv.
const AGENT_NAME = /^[A-Za-z0-9._-]+$/;
// devd's own limit (MAX_MESSAGE_CHARS in devd/src/transcriptMirror.ts); the listener holds it too, since the text goes
// through a tmux buffer.
const MAX_TEXT = 100_000;

const bad = (m: string) => new MacHostError(400, "bad-request", m);
const isObject = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);
const isCount = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= 0;
const isPositive = (v: unknown): v is number => isCount(v) && v > 0;

function probeFailed(what: string, r: { code: number; stderr: string }, more = ""): MacHostError {
  const why = r.stderr.trim();
  return new MacHostError(502, "probe-failed", `the ${what} exited ${r.code}${why ? `: ${why}` : ""}${more}`);
}

function parsed(what: string, stdout: string, more = ""): unknown {
  try { return JSON.parse(stdout); }
  catch { throw new MacHostError(502, "probe-failed", `the ${what} printed no JSON${more}`); }
}

function checkType(r: MacTypeRequest): MacTypeRequest {
  if (!isObject(r)) throw bad("missing type request");
  if (!isPositive(r.pid)) throw bad("pid must be a positive integer");
  if (typeof r.start !== "string" || !r.start) throw bad("missing start");
  if (!Array.isArray(r.agents) || r.agents.length === 0 || !r.agents.every((a) => typeof a === "string" && AGENT_NAME.test(a))) {
    throw bad("agents must be a non-empty list of process names");
  }
  if (r.kind !== "claude" && r.kind !== "codex") throw bad(`kind ${String(r.kind)} is not claude or codex`);
  // Claude's send checks no conversation; Codex's checks that the pane's title names this thread.
  if (r.kind === "claude" ? r.thread !== "" : typeof r.thread !== "string" || !UUID.test(r.thread)) {
    throw bad(r.kind === "claude" ? "thread must be empty for claude" : "thread must be the Codex thread id");
  }
  if (typeof r.text !== "string" || !r.text) throw bad("missing text");
  if (r.text.length > MAX_TEXT) throw bad(`text is over ${MAX_TEXT} characters`);
  return r;
}

function checkCursor(c: MacTranscriptCursor): MacTranscriptCursor {
  if (!isObject(c)) throw bad("missing cursor");
  if (c.sid !== null && typeof c.sid !== "string") throw bad("cursor.sid must be a string or null");
  if (!isCount(c.offset) || !isCount(c.ino) || !isCount(c.headLen)) throw bad("cursor offset, ino and headLen must be counts");
  if (typeof c.headHash !== "string") throw bad("cursor.headHash must be a string");
  if (c.home !== undefined && (typeof c.home !== "string" || !isSafeName(c.home))) throw bad("cursor.home must be an account id");
  return c;
}

function checkTranscript(r: MacTranscriptRequest): MacTranscriptRequest {
  if (!isObject(r)) throw bad("missing transcript request");
  if (r.agent !== "claude" && r.agent !== "codex") throw bad(`agent ${String((r as { agent: unknown }).agent)} is not claude or codex`);
  if (typeof r.conversationId !== "string" || !UUID.test(r.conversationId)) throw bad("conversationId must be a UUID");
  checkCursor(r.cursor);
  if (!isPositive(r.budget)) throw bad("budget must be a positive integer");
  if (!isPositive(r.lineCap) || r.lineCap > LINE_CAP) throw bad(`lineCap must be a positive integer up to ${LINE_CAP}`);
  if (r.agent === "codex" && (typeof r.accountId !== "string" || !isSafeName(r.accountId))) throw bad("accountId must be an account id");
  return r;
}

// Every pool profile's `projects` resolves into claudeProjectsDir, so the conversation id is looked up in each of
// Claude's per-folder directories there. Only real directories and a regular file count: the agent can write here
// and must not point the read anywhere else.
/** The transcript of Claude conversation `id` under `projectsDir`; null when there is none (yet). */
export function findClaudeTranscript(projectsDir: string, id: string): string | null {
  let root: string;
  try { root = realpathSync(projectsDir); }
  catch (e) {
    // The first Claude start on this Mac creates it: no transcript can exist yet.
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw e;
  }
  const name = `${id}.jsonl`;
  const found = readdirSync(root, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => join(root, d.name, name)).filter((p) => {
    try { return lstatSync(p).isFile(); }
    catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return false;
      throw e;
    }
  });
  if (found.length > 1) throw new MacHostError(409, "transcript-ambiguous", `conversation ${id} has a transcript in ${found.length} project folders`);
  return found[0] ?? null;
}

export class MacMirror {
  constructor(private readonly d: { cfg: MacConfig; run: Runner; session: (id: string) => MacSessionInfo | null; switching: (id: string) => boolean }) {}

  /** MAC_MIRROR_LOCATE's output for the session's pane. `timeoutMs`: a caller with less time left cuts the probe short. */
  pane(id: string, timeoutMs = LOCATE_MS): Promise<unknown> {
    return guarded(async () => {
      const r = await this.d.run([this.d.cfg.pythonBin, "-I", "-c", MAC_MIRROR_LOCATE, macTmuxName(id)], { env: this.probeEnv(id), timeoutMs: Math.min(timeoutMs, LOCATE_MS) });
      if (r.code !== 0) throw probeFailed("pane probe", r);
      return parsed("pane probe", r.stdout);
    });
  }

  /** Types `text` into the session's pane when it still runs the process devd expects; MAC_MIRROR_SEND's answer. */
  type(id: string, req: MacTypeRequest): Promise<MacTypeResult> {
    return guarded(async () => {
      const t = checkType(req);
      // The switch types /exit and relaunches the pane: a message typed meanwhile would land in the shell or the old Claude.
      if (this.d.switching(id)) throw new MacHostError(409, "switch-in-progress", `${id} is switching its Claude account; send the message once it is back`);
      const env = this.probeEnv(id);
      const r = await this.d.run([this.d.cfg.pythonBin, "-I", "-c", MAC_MIRROR_SEND, macTmuxName(id), String(t.pid), t.agents.join(","), t.start, t.kind, t.thread],
        { env, stdin: t.text, timeoutMs: SEND_MS });
      // The script may have died after the paste: whether the text reached the terminal is unknown.
      const unknown = "; whether the text reached the terminal is unknown";
      if (r.code !== 0) throw probeFailed("send probe", r, unknown);
      const out = parsed("send probe", r.stdout, unknown);
      if (isObject(out) && out.ok === true) return { ok: true };
      if (isObject(out) && typeof out.error === "string") return { error: out.error };
      throw new MacHostError(502, "probe-failed", `the send probe printed neither ok nor an error${unknown}`);
    });
  }

  /** The send's checks without the send (MAC_MIRROR_READY): whether the pane still runs that process, shows its empty
   *  prompt and waits for nobody; `{error}` names why not. */
  paneReady(id: string, x: Omit<MacTypeRequest, "text">, timeoutMs = LOCATE_MS): Promise<MacTypeResult> {
    return guarded(async () => {
      const r = await this.d.run([this.d.cfg.pythonBin, "-I", "-c", MAC_MIRROR_READY, macTmuxName(id), String(x.pid), x.agents.join(","), x.start, x.kind, x.thread],
        { env: this.probeEnv(id), timeoutMs: Math.min(timeoutMs, LOCATE_MS) });
      if (r.code !== 0) throw probeFailed("ready probe", r);
      const out = parsed("ready probe", r.stdout);
      if (isObject(out) && out.ok === true) return { ok: true };
      if (isObject(out) && typeof out.error === "string") return { error: out.error };
      throw new MacHostError(502, "probe-failed", "the ready probe printed neither ok nor an error");
    });
  }

  transcript(req: MacTranscriptRequest): Promise<MacTranscriptChunk> {
    return guarded(async () => {
      const r = checkTranscript(req);
      return r.agent === "claude" ? this.claude(r) : this.codex(r);
    });
  }

  private probeEnv(id: string): Record<string, string> {
    const s = this.d.session(id);
    if (!s) throw new MacHostError(404, "no-session", `${id} is not a Mac session on this Mac`);
    const { cfg } = this.d;
    const probe: MacProbeConfig = {
      tmux: [cfg.tmuxBin, "-u", "-L", cfg.tmuxSocket], ps: cfg.psBin, lsof: cfg.lsofBin,
      claudeConfig: s.agent === "claude" ? join(cfg.claudePoolDir, s.accountId) : null,
      codexHome: s.agent === "codex" ? join(cfg.codexPoolDir, s.accountId) : null,
      account: s.accountId,
    };
    return { [MAC_PROBE_ENV]: JSON.stringify(probe) };
  }

  private async claude(r: Extract<MacTranscriptRequest, { agent: "claude" }>): Promise<MacTranscriptChunk> {
    const found = findClaudeTranscript(this.d.cfg.claudeProjectsDir, r.conversationId);
    if (found === null) return { id: null };
    let fd: number;
    try { fd = openSync(found, C.O_RDONLY | C.O_NOFOLLOW | C.O_NONBLOCK); }
    catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return { id: null }; // removed since the listing
      throw e;
    }
    try {
      const st = fstatSync(fd);
      if (!st.isFile()) throw new Error(`the transcript of ${r.conversationId} is not a regular file`);
      const own = r.cursor.sid === r.conversationId;
      const again = own && rewritten(st, r.cursor, fd);
      const chunk = await readChunk(fd, own && !again ? r.cursor.offset : 0, st.size, r.budget, r.lineCap);
      const headLen = Math.min(HEAD_BYTES, st.size);
      return { id: r.conversationId, ino: st.ino, size: st.size, headLen, headHash: headHash(fd, headLen), next: chunk.next, skipped: chunk.skipped,
        rewritten: again, lines: chunk.lines };
    } finally { closeSync(fd); }
  }

  // The script refuses any symlink on its way down from /, so it gets the home's realpath; the cursor's home is an
  // account id too, and the script compares it with the home it reads, so it gets that account's realpath.
  private async codex(r: Extract<MacTranscriptRequest, { agent: "codex" }>): Promise<MacTranscriptChunk> {
    const home = this.codexHome(r.accountId);
    const cursor = r.cursor.home === undefined ? r.cursor : { ...r.cursor, home: this.codexHome(r.cursor.home) };
    const out = await this.d.run([this.d.cfg.pythonBin, "-I", "-c", MIRROR_CODEX_READ, home, r.conversationId, JSON.stringify(cursor), String(r.budget), String(r.lineCap)],
      { timeoutMs: CODEX_READ_MS });
    if (out.code !== 0) throw probeFailed("Codex read", out);
    const o = parsed("Codex read", out.stdout);
    if (isObject(o) && typeof o.error === "string") throw new MacHostError(502, "probe-failed", `the Codex read refused the rollout: ${o.error}`);
    if (!isObject(o) || (o.id !== null && typeof o.id !== "string")) throw new MacHostError(502, "probe-failed", "the Codex read printed no chunk");
    return o as MacTranscriptChunk;
  }

  private codexHome(accountId: string): string {
    try { return realpathSync(join(this.d.cfg.codexPoolDir, accountId)); }
    catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") throw new MacHostError(404, "no-profile", `Codex account ${accountId} has no profile on this Mac`);
      throw e;
    }
  }
}
