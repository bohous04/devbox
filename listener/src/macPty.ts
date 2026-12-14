import { join } from "node:path";
import { macTmuxName } from "../../shared/macHost";
import { frame } from "../../shared/ptyFrame";
import type { MacConfig } from "./config";

export type PtyMsg = { t: "i"; d: string } | { t: "r"; cols: number; rows: number };

const NAME = /^web-[A-Za-z0-9_-]+$/;
const MAX_DIM = 1000;
const clampDim = (v: number) => Math.min(MAX_DIM, Math.max(1, Math.trunc(v)));

// A grouped session shares the windows of the live agent session but has its own size;
// destroy-unattached removes it when the socket goes away. devbox-pty is mode 644 in git, so it runs through python.
export function ptyArgv(cfg: MacConfig, repoRoot: string, tmuxName: string, name: string): string[] {
  return [cfg.pythonBin, join(repoRoot, "image", "devbox-pty"), cfg.tmuxBin, "-u", "-L", cfg.tmuxSocket,
    "new-session", "-t", tmuxName, "-s", name, ";", "set-option", "destroy-unattached", "on"];
}

interface PtyData { tmux: string; name: string; cols: number; rows: number }
interface PtySocket { data: unknown; send(text: string): unknown; close(code?: number, reason?: string): void }
interface PtyProc {
  stdin: { write(b: Uint8Array): unknown; flush?(): unknown; end?(): unknown };
  stdout: AsyncIterable<Uint8Array>;
  exited: Promise<unknown>;
  kill(): void;
}
interface Live { proc: PtyProc; closed: boolean }

function refuse(status: number, code: string, error: string): Response {
  return Response.json({ error, code }, { status });
}

function dim(raw: string | null, fallback: number): number | null {
  if (raw === null) return fallback;
  const n = Number(raw);
  return Number.isInteger(n) && n >= 1 ? clampDim(n) : null;
}

export function ptyHandlers(d: { cfg: MacConfig; repoRoot: string; spawn?: typeof Bun.spawn; hasSession: (tmux: string) => Promise<boolean> }) {
  const spawn = d.spawn ?? Bun.spawn;
  const live = new WeakMap<object, Live>();

  const write = (l: Live, type: "i" | "r", payload: string) => {
    if (l.closed) return;
    try { l.proc.stdin.write(frame(type, payload)); l.proc.stdin.flush?.(); } catch { /* stdin closed: the exit handler closes the socket */ }
  };
  // EOF on stdin is what tells devbox-pty to tear down its tmux client; kill is the backstop.
  const stop = (l: Live) => {
    if (l.closed) return;
    l.closed = true;
    try { l.proc.stdin.end?.(); } catch { /* already closed */ }
    try { l.proc.kill(); } catch { /* already exited */ }
  };

  return {
    async upgrade(req: Request, server: { upgrade(req: Request, o: { data: unknown }): boolean }, id: string): Promise<Response | undefined> {
      const q = new URL(req.url).searchParams;
      const name = q.get("name") ?? "";
      if (!NAME.test(name)) return refuse(400, "bad-request", "name must look like web-<id>-<n>");
      const cols = dim(q.get("cols"), 80), rows = dim(q.get("rows"), 24);
      if (cols === null || rows === null) return refuse(400, "bad-request", "cols and rows must be positive integers");
      const tmux = macTmuxName(id);
      if (!(await d.hasSession(tmux))) return refuse(404, "unknown-session", `no tmux session ${tmux} on the Mac`);
      const data: PtyData = { tmux, name, cols, rows };
      return server.upgrade(req, { data }) ? undefined : refuse(426, "upgrade-failed", "websocket upgrade failed");
    },
    websocket: {
      open(ws: PtySocket) {
        const { tmux, name, cols, rows } = ws.data as PtyData; // set by upgrade()
        const proc = spawn(ptyArgv(d.cfg, d.repoRoot, tmux, name), {
          stdin: "pipe", stdout: "pipe", stderr: "ignore",
          env: { ...process.env, TERM: "xterm-256color" },
        }) as unknown as PtyProc;
        const l: Live = { proc, closed: false };
        live.set(ws, l);
        write(l, "r", `${cols},${rows}`);
        (async () => {
          const dec = new TextDecoder();
          // stream: a multi-byte char split across two pipe chunks must not turn into two U+FFFD.
          for await (const chunk of proc.stdout) { const s = dec.decode(chunk, { stream: true }); if (s) ws.send(s); }
        })().catch(() => { /* stream closed */ });
        void proc.exited.then(() => { stop(l); ws.close(); });
      },
      message(ws: PtySocket, raw: string | Uint8Array) {
        const l = live.get(ws);
        if (!l || typeof raw !== "string") return; // the protocol is text only
        let msg: PtyMsg | undefined;
        try { msg = JSON.parse(raw) as PtyMsg; } catch { return; }
        if (!msg || typeof msg !== "object") return;
        if (msg.t === "i" && typeof msg.d === "string") write(l, "i", msg.d);
        else if (msg.t === "r" && Number.isFinite(msg.cols) && Number.isFinite(msg.rows)) write(l, "r", `${clampDim(msg.cols)},${clampDim(msg.rows)}`);
      },
      close(ws: PtySocket) {
        const l = live.get(ws);
        if (l) stop(l);
      },
    },
  };
}
