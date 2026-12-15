// What a session's tmux pane runs, from the pane probe's output (MIRROR_LOCATE / MAC_MIRROR_LOCATE in mirrorProbes.ts):
// parsed by devd's mirror (devd/src/transcriptMirror.ts) and the Mac listener's account switch (listener/src/macSwitch.ts),
// so both pick the same process as the pane's agent.
import { UUID } from "./claudePane";

const UUID_ONLY = new RegExp(`^${UUID}$`);

export interface Proc { pid: number; ppid: number; etimes: number; comm: string }

// Processes with the given names in the pane's subtree. Searched transitively (pane → bash →
// agent → …); `seen` keeps the traversal finite even over a corrupted process table
// (ppid cycle). Names = runtimes from devd's AGENTS_TABLE (claude/codex/grok) — the agent
// swap (devd/src/agentSwitch.ts) needs to find non-claude agents too.
export function agentProcsUnder(pid: number, procs: Proc[], comms: readonly string[]): Proc[] {
  const found: Proc[] = [];
  const self = procs.find((p) => p.pid === pid);
  if (self && comms.includes(self.comm)) found.push(self);
  const byParent = new Map<number, Proc[]>();
  for (const p of procs) {
    const arr = byParent.get(p.ppid);
    if (arr) arr.push(p); else byParent.set(p.ppid, [p]);
  }
  const seen = new Set<number>([pid]);
  const queue = [...(byParent.get(pid) ?? [])];
  while (queue.length) {
    const p = queue.shift()!;
    if (seen.has(p.pid)) continue;
    seen.add(p.pid);
    if (comms.includes(p.comm)) found.push(p);
    queue.push(...(byParent.get(p.pid) ?? []));
  }
  return found;
}

/** What the pane runs, from MIRROR_LOCATE's output. */
export type PaneAgent =
  | { kind: "no-pane" }
  | { kind: "no-agent"; inMode: boolean }
  | { kind: "other"; runtime: string; inMode: boolean }
  | { kind: "claude"; pid: number; start: string; inMode: boolean; sid: string | null; status: "idle" | "busy" | "waiting" | null }
  /** `open`: thread ids of the rollouts the process has open. `titleThread`: the thread id (a prefix of it) the pane's
   *  title shows (codexTitleThread), null when it shows none. */
  | { kind: "codex"; pid: number; start: string; inMode: boolean; home: string | null; open: string[]; titleThread: string | null };

// agent-launch has Codex put its thread id in the terminal title (image/co, `tui.terminal_title` item "thread-id"),
// truncated by Codex to 29 characters and "..." (verified on 0.172.0). Unlike its rollouts and hooks, the title
// changes the moment `/new` or `/resume` switches the conversation, so it tells whether a message typed in now lands in
// the conversation the chat shows. 24 characters (up to the fourth group) is the least taken as an id.
const TITLE_THREAD = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{0,12}/g;

/** The one thread id (or its truncated prefix) in a Codex pane's title; null for none, a short one, or several. */
export function codexTitleThread(title: string): string | null {
  const ids = title.match(TITLE_THREAD) ?? [];
  return ids.length === 1 && ids[0]!.length >= 24 ? ids[0]! : null;
}

/** null when `raw` is not what MIRROR_LOCATE (or MAC_MIRROR_LOCATE) prints. A Codex `home` that `homeOk` refuses is
 *  never read (null). `runtimes`: the process names that are agents; the nearest one under the pane is its agent. */
export function locateFrom(raw: unknown, homeOk: (home: string) => boolean, runtimes: readonly string[]): PaneAgent | null {
  if (typeof raw !== "object" || raw === null) return null;
  const o = raw as { pane?: unknown; procs?: unknown; claude?: unknown; codex?: unknown };
  if (o.pane === null) return { kind: "no-pane" };
  const pane = o.pane as { pid?: unknown; inMode?: unknown; title?: unknown } | undefined;
  if (typeof pane?.pid !== "number" || typeof pane.inMode !== "boolean" || !Array.isArray(o.procs) || typeof o.claude !== "object" || o.claude === null
    || typeof o.codex !== "object" || o.codex === null) return null;
  const procs: Proc[] = [];
  const starts = new Map<number, string>();
  for (const p of o.procs) {
    if (!Array.isArray(p) || typeof p[0] !== "number" || typeof p[1] !== "number" || typeof p[2] !== "string" || typeof p[3] !== "string") return null;
    procs.push({ pid: p[0], ppid: p[1], etimes: 0, comm: p[2] });
    starts.set(p[0], p[3]);
  }
  const nearest = agentProcsUnder(pane.pid, procs, runtimes)[0];
  if (!nearest) return { kind: "no-agent", inMode: pane.inMode };
  if (nearest.comm === "codex") {
    const info = (o.codex as Record<string, { home?: unknown; open?: unknown }>)[String(nearest.pid)];
    const home = typeof info?.home === "string" && homeOk(info.home) ? info.home : null;
    const open = Array.isArray(info?.open) ? info.open.filter((t): t is string => typeof t === "string" && UUID_ONLY.test(t)) : [];
    const titleThread = typeof pane.title === "string" ? codexTitleThread(pane.title) : null;
    return { kind: "codex", pid: nearest.pid, start: starts.get(nearest.pid)!, inMode: pane.inMode, home, open, titleThread };
  }
  if (nearest.comm !== "claude") return { kind: "other", runtime: nearest.comm, inMode: pane.inMode };
  const info = (o.claude as Record<string, { sid?: unknown; status?: unknown }>)[String(nearest.pid)];
  const sid = typeof info?.sid === "string" && UUID_ONLY.test(info.sid) ? info.sid : null;
  const status = info?.status === "idle" || info?.status === "busy" || info?.status === "waiting" ? info.status : null;
  return { kind: "claude", pid: nearest.pid, start: starts.get(nearest.pid)!, inMode: pane.inMode, sid, status };
}
