// A Mac session's chat mirror in tests: a real TranscriptMirror whose Mac calls go to a FakeMac, which answers the pane
// probe from a test-set pane and the transcript reads with the listener's own MacMirror over tmp directories.
import { appendFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { MacTranscriptRequest, MacTypeRequest, MacTypeResult } from "../../../shared/macHost";
import { loadListenerConfig, type MacConfig } from "../../../listener/src/config";
import { MacHostError, realRunner } from "../../../listener/src/git";
import { MacMirror } from "../../../listener/src/macMirror";
import { EventBus } from "../../src/eventBus";
import { insertNotifyLog, insertSession, openDb, type SessionRow } from "../../src/db";
import { ListenerError } from "../../src/listener";
import { TranscriptMirror, type MacMirrorOps } from "../../src/transcriptMirror";

export const MAC: SessionRow = {
  id: "dev-mac-notes", folder: "mac", project: "mac", repo: "notes", container: "", port_base: -1, status: "running", solo: 0,
  created_at: 0, last_active_at: 0, important: 0, agent: "claude", host: "mac", runtime: "tmux", branch: "session/notes-1",
};
/** A stopped VPS row next to the Mac one: the mirror never reaches its container. */
export const VPS: SessionRow = {
  id: "dev-acme-web", folder: "acme", project: "portal", repo: "web", container: "dev-acme-web", port_base: 40100,
  status: "stopped", solo: 0, created_at: 0, last_active_at: 0, important: 0, agent: "claude", runtime: "tmux",
};
export const ACCOUNT = "acc1";

/** What the Mac pane runs (agent process `pid`, 20 unless set, under the pane's shell, pid 10). `sid` set: Claude's session
 *  file named it and the probe trusted it; unset: no session file the probe trusted. `codex` set: a codex runs instead. */
export interface MacPane {
  sid?: string; status?: string; inMode?: boolean; title?: string; pid?: number;
  codex?: { home: string; open: string[] };
}

/** What MAC_MIRROR_LOCATE prints for `p` (the Linux probe's keys; a Codex `home` is the account id). */
export function macLocate(p: MacPane): unknown {
  const agent = p.codex ? "codex" : "claude";
  const pid = p.pid ?? 20;
  return {
    pane: { pid: 10, inMode: p.inMode ?? false, title: p.title ?? "" },
    procs: [[10, 1, "zsh", "Mon Dec 14 22:00:00 2026"], [pid, 10, agent, "Mon Dec 14 22:08:57 2026"]],
    claude: p.sid !== undefined ? { [pid]: { sid: p.sid, status: p.status ?? "idle" } } : {},
    codex: p.codex ? { [pid]: p.codex } : {},
  };
}

/** MacHost's mirror calls, recorded. Errors come back as devd sees them: the listener's own as ListenerError. */
export class FakeMac implements MacMirrorOps {
  calls: unknown[][] = [];
  /** Every call throws this (a MacOfflineError: the Mac does not answer). */
  fail: Error | null = null;
  /** Replaces the transcript read's answer (what a listener of another version might send). */
  transcriptAnswer: ((req: MacTranscriptRequest) => unknown) | null = null;
  typeResult: MacTypeResult = { ok: true };
  /** Thrown by `type` after the request was recorded: the listener may have typed before the answer was lost. */
  typeThrows: Error | null = null;

  constructor(private readonly listener: MacMirror, public locate: () => unknown) {}

  requireOnline(): void {
    if (this.fail) throw this.fail;
  }

  async pane(id: string): Promise<unknown> {
    this.calls.push(["pane", id]);
    if (this.fail) throw this.fail;
    return wire(this.locate());
  }

  async transcript(req: MacTranscriptRequest): Promise<unknown> {
    this.calls.push(["transcript", req]);
    if (this.fail) throw this.fail;
    if (this.transcriptAnswer) return wire(this.transcriptAnswer(req));
    return wire(await this.listener.transcript(req).catch((e) => {
      throw e instanceof MacHostError ? new ListenerError(e.status, e.message, e.code, e.files) : e;
    }));
  }

  async type(id: string, req: MacTypeRequest): Promise<MacTypeResult> {
    this.calls.push(["type", id, req]);
    if (this.fail) throw this.fail;
    if (this.typeThrows) throw this.typeThrows;
    return this.typeResult;
  }

  /** What `agentImage` answers; an Error is thrown (a ListenerError: the listener's refusal). */
  image: { type: string; bytes: Uint8Array } | Error = new ListenerError(404, "no such file", "not-found");

  async agentImage(id: string, path: string): Promise<{ type: string; bytes: Uint8Array }> {
    this.calls.push(["agentImage", id, path]);
    if (this.fail) throw this.fail;
    if (this.image instanceof Error) throw this.image;
    return this.image;
  }

  /** The `type` requests, as [session id, request]. */
  get typed(): unknown[][] { return this.calls.filter((c) => c[0] === "type").map((c) => c.slice(1)); }
}

/** The answer as it arrives over HTTP. */
const wire = (v: unknown): unknown => JSON.parse(JSON.stringify(v));

const cleanups: (() => void)[] = [];
/** For afterEach: releases the mirrors and removes the tmp directories setupMac made. */
export function cleanupMacs(): void { while (cleanups.length) cleanups.pop()!(); }

/** A TranscriptMirror over a tmp root with the MAC row (and the stopped VPS row), whose `exec` and `containerState`
 *  throw: a Mac session never reaches docker. The listener's directories are tmp ones under `home`. */
export function setupMac(pane: MacPane, o: { finalReadMs?: number; backgroundReadMs?: number; isEnding?: (id: string) => boolean } = {}) {
  const root = mkdtempSync(join(tmpdir(), "mac-mirror-root-"));
  // Real path: the Codex read script walks from / without following symlinks (macOS's tmpdir is below one).
  const home = realpathSync(mkdtempSync(join(tmpdir(), "mac-mirror-home-")));
  cleanups.push(() => { rmSync(root, { recursive: true, force: true }); rmSync(home, { recursive: true, force: true }); });
  const cfg: MacConfig = { ...loadListenerConfig({ DEVBOX_LISTENER_TOKEN: "t" }, "/nonexistent", home).mac, pythonBin: "python3" };
  const listener = new MacMirror({ cfg, run: realRunner, session: (id) => (id === MAC.id ? { repoPath: "/r/notes", worktree: "/w/notes", branch: "session/notes-1", agent: "claude", accountId: ACCOUNT } : null), switching: () => false });
  const t = { pane };
  const mac = new FakeMac(listener, () => macLocate(t.pane));
  const db = openDb(":memory:");
  insertSession(db, MAC);
  insertSession(db, VPS);
  const logs: string[] = [];
  /** What reached docker: a Mac session never does. */
  const docker: string[] = [];
  const never = (what: string) => () => { docker.push(what); throw new Error(`a Mac session must not reach ${what}`); };
  let now = Date.now();
  const mirror = new TranscriptMirror({
    db, root, bus: new EventBus(), mac, exec: never("docker exec"), containerState: never("docker"),
    isEnding: o.isEnding ?? (() => false), live: () => null, now: () => now, log: (m) => logs.push(m), finalReadMs: o.finalReadMs, backgroundReadMs: o.backgroundReadMs,
  });
  cleanups.push(() => { mirror.release(MAC.id); mirror.release(VPS.id); });
  // Claude's folder for the worktree under the shared projects dir (every pool profile's `projects` links to it).
  const projects = join(cfg.claudeProjectsDir, "-w-notes");
  mkdirSync(projects, { recursive: true });
  const transcript = (sid: string) => join(projects, `${sid}.jsonl`);
  const text = (lines: string[]) => lines.map((l) => `${l}\n`).join("");
  const rollouts = (account: string) => {
    const day = join(cfg.codexPoolDir, account, "sessions", "2026", "01", "01");
    mkdirSync(day, { recursive: true });
    return day;
  };
  return Object.assign(t, {
    mirror, mac, db, cfg, logs, root, docker,
    advance: (ms: number) => { now += ms; },
    /** Writes (appends) lines to Claude's transcript of conversation `sid`. */
    write: (sid: string, lines: string[]) => appendFileSync(transcript(sid), text(lines)),
    /** Replaces the transcript's content in place (same inode). */
    rewrite: (sid: string, lines: string[]) => writeFileSync(transcript(sid), text(lines)),
    /** Appends lines to `thread`'s rollout in `account`'s Codex home. */
    writeRollout: (account: string, thread: string, lines: string[]) =>
      appendFileSync(join(rollouts(account), `rollout-2026-01-01T00-00-00-${thread}.jsonl`), text(lines)),
    /** The MAC row started now: hook rows from before are an earlier session's with the same id. Returns the time. */
    startedNow: () => { const at = Date.now(); db.query(`UPDATE sessions SET created_at=? WHERE id=?`).run(at, MAC.id); return at; },
    removeProfile: (account: string) => rmSync(join(cfg.codexPoolDir, account), { recursive: true, force: true }),
    /** A hook event of the Mac session naming agent thread `thread` (what Codex's hooks record), at `ts`. */
    hook: (thread: string, event = "user_prompt_submit", ts = Date.now()) => insertNotifyLog(db, { ts, session_id: MAC.id, event, decision: "sent", reason: null, inflight: 0, teammates: 0, agent_session_id: thread, detail: null }),
  });
}
