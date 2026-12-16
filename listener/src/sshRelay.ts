import { chmodSync, lstatSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { MAX_PENDING, socketWriter } from "../../shared/socketWriter";
import { MacHostError } from "./git";

export const RELAY_SOCK = "ssh-agent.sock";
/** macOS sun_path is 104 bytes including the NUL. */
export const MAX_SOCK_PATH = 103;

export function relayUrl(devdUrl: string, id: string): string {
  let u: URL;
  try { u = new URL(devdUrl); } catch { throw new MacHostError(400, "bad-request", `the devd URL ${devdUrl} is not a URL`); }
  if (u.protocol !== "http:" && u.protocol !== "https:") throw new MacHostError(400, "bad-request", `the devd URL must be http or https, got ${u.protocol}`);
  u.protocol = u.protocol === "https:" ? "wss:" : "ws:";
  u.pathname = `${u.pathname.replace(/\/+$/, "")}/api/sessions/${id}/ssh-agent`;
  return u.toString();
}

interface Conn {
  sock: { end(): void };
  ws: WebSocket | null;
  writer: ReturnType<typeof socketWriter>;
  // Bytes the client sends before the WebSocket is open, in order; copies, since Bun reuses its read buffer.
  early: Uint8Array[];
  earlyBytes: number;
  done: boolean;
  conns: Set<Conn>;
}

interface Open { server: { stop(close?: boolean): void }; conns: Set<Conn>; path: string }

export class SshRelay {
  private open_ = new Map<string, Open>();
  constructor(private d: { sessionsDir: string; token: string; WS?: typeof WebSocket; log?: (m: string) => void }) {}

  sockPath(id: string): string { return join(this.d.sessionsDir, id, RELAY_SOCK); }
  ids(): string[] { return [...this.open_.keys()]; }

  open(id: string, devdUrl: string): void {
    if (this.open_.has(id)) return;
    const path = this.sockPath(id);
    if (Buffer.byteLength(path) > MAX_SOCK_PATH) {
      throw new MacHostError(409, "socket-path-too-long", `${path} is longer than macOS allows for a socket (${MAX_SOCK_PATH} bytes): use a shorter project or repository name (or set a shorter sessionsDir)`);
    }
    const url = relayUrl(devdUrl, id);
    const dir = join(this.d.sessionsDir, id);
    try {
      const st = lstatSync(dir);
      if (!st.isDirectory()) throw new Error("not a directory");
      // The socket is created under the process umask and only then chmod'ed: a dir only the owner can enter keeps that window closed.
      if ((st.mode & 0o777) !== 0o700) throw new Error(`mode is ${(st.mode & 0o777).toString(8)}, not 700`);
      if (st.uid !== process.getuid!()) throw new Error("it is not owned by this user");
    } catch (e) {
      throw new MacHostError(500, "fs-failed", `the session dir ${dir} is missing, not a real directory or not private to this user: ${(e as Error).message}`);
    }
    let existing: ReturnType<typeof lstatSync> | null = null;
    try { existing = lstatSync(path); } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw new MacHostError(500, "fs-failed", `cannot inspect ${path}: ${(e as Error).message}`);
    }
    if (existing) {
      // A socket is what an earlier listener process left behind; anything else is not ours to remove.
      if (!existing.isSocket()) throw new MacHostError(500, "fs-failed", `${path} exists and is not a socket`);
      unlinkSync(path);
    }
    const conns = new Set<Conn>();
    let server: Open["server"];
    try {
      server = Bun.listen<Conn>({
        unix: path,
        socket: {
          open: (s) => { s.data = this.connect(id, url, s, conns); },
          data: (s, d) => this.fromClient(id, s.data, d),
          drain: (s) => s.data.writer.drain(),
          close: (s) => this.finish(s.data),
          error: (s, e) => { this.log(`ssh relay of ${id}: the local socket failed: ${e.message}`); this.finish(s.data); },
        },
      });
      try { chmodSync(path, 0o600); } catch (e) { server.stop(true); throw e; }
    } catch (e) {
      throw new MacHostError(500, "fs-failed", `cannot listen on ${path}: ${(e as Error).message}`);
    }
    this.open_.set(id, { server, conns, path });
  }

  close(id: string): void {
    const o = this.open_.get(id);
    if (!o) return;
    this.open_.delete(id);
    o.server.stop(true);
    for (const c of [...o.conns]) this.finish(c);
    try { unlinkSync(o.path); } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw new MacHostError(500, "fs-failed", `cannot remove ${o.path}: ${(e as Error).message}`);
    }
  }

  private log(m: string): void { (this.d.log ?? ((x) => console.warn(x)))(m); }

  private connect(id: string, url: string, s: { write(d: Uint8Array): number; end(): void }, conns: Set<Conn>): Conn {
    const conn: Conn = { sock: s, ws: null, writer: socketWriter(s), early: [], earlyBytes: 0, done: false, conns };
    conns.add(conn);
    const WS = this.d.WS ?? WebSocket;
    // Bun's WebSocket takes request headers as a second-argument option.
    const ws = new (WS as unknown as new (u: string, o: unknown) => WebSocket)(url, { headers: { authorization: `Bearer ${this.d.token}` } });
    ws.binaryType = "arraybuffer";
    conn.ws = ws;
    ws.addEventListener("open", () => {
      for (const b of conn.early) ws.send(b);
      conn.early = [];
      conn.earlyBytes = 0;
    });
    ws.addEventListener("message", (ev) => {
      if (conn.done) return;
      if (typeof ev.data === "string") { this.log(`ssh relay of ${id}: devd sent a text frame, which the agent protocol never uses; closing the connection`); this.finish(conn); return; }
      if (!conn.writer.write(new Uint8Array(ev.data as ArrayBuffer))) {
        this.log(`ssh relay of ${id}: the ssh client is not reading; closing the connection`);
        this.finish(conn);
      }
    });
    ws.addEventListener("error", () => { this.log(`ssh relay of ${id}: the connection to devd failed`); });
    ws.addEventListener("close", (ev) => {
      if (conn.done) return;
      // Only a close while the ssh client still uses the relay gets here (its own close finishes the relay first), so
      // even devd's 1000 is news: the session's ssh-agent closed the connection under it (stopped, replaced, or it
      // dropped a bad message).
      this.log(`ssh relay of ${id} closed by devd: ${ev.code} ${ev.reason}`);
      this.finish(conn);
    });
    return conn;
  }

  // MAX_PENDING, the cap of the relay's socket writes here and in devd: the WebSocket buffers without a limit of its
  // own, and dropping bytes would break the agent protocol, so this much waiting for devd ends the connection instead.
  private fromClient(id: string, c: Conn, d: Uint8Array): void {
    if (c.done) return;
    const open = c.ws !== null && c.ws.readyState === 1;
    if ((open ? c.ws!.bufferedAmount : c.earlyBytes) + d.length > MAX_PENDING) {
      this.log(`ssh relay of ${id}: ${open ? "devd is not reading" : "the connection to devd is still opening"}, and more than ${MAX_PENDING} bytes wait for it; closing the connection`);
      this.finish(c);
      return;
    }
    if (open) c.ws!.send(d);
    else { c.early.push(d.slice()); c.earlyBytes += d.length; }
  }

  private finish(c: Conn): void {
    if (c.done) return;
    c.done = true;
    c.early = [];
    c.conns.delete(c);
    c.ws?.close();
    c.sock.end();
  }
}
