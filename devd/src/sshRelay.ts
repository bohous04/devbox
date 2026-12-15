import { timingSafeEqual } from "node:crypto";
import { MAX_PENDING, socketWriter } from "../../shared/socketWriter";

/** Each ssh the session runs holds one relay while it talks to the agent; more than this at once is a runaway loop. */
export const MAX_RELAYS_PER_SESSION = 8;

export interface AgentConn { write(data: Uint8Array): boolean; close(): void }

/** Bun.connect({ unix }) with socketWriter; rejects when nothing listens at the path. */
export function connectAgent(path: string, on: { data(d: Uint8Array): void; close(): void }): Promise<AgentConn> {
  let writer: ReturnType<typeof socketWriter> | null = null;
  return Bun.connect({
    unix: path,
    socket: {
      open(s) { writer = socketWriter(s); },
      data(_s, d) { on.data(d); },
      drain() { writer?.drain(); },
      // Only a connection that opened has a close to report; a failed connect is the rejected promise.
      close() { if (writer) on.close(); },
      error(_s, e) { console.warn(`ssh-agent relay: the agent socket ${path} failed: ${e.message}`); },
    },
  }).then((s) => ({ write: (d: Uint8Array) => writer!.write(d), close: () => { s.end(); } }));
}

/** Timing-safe `Bearer <token>` check; false when either side is missing. */
export function bearerMatches(header: string | undefined, token: string | undefined): boolean {
  if (!header || !token) return false;
  const got = Buffer.from(header);
  const want = Buffer.from(`Bearer ${token}`);
  return got.length === want.length && timingSafeEqual(got, want);
}

/** The relay's WebSocket. `send` returns Bun's ServerWebSocket result: 0 means the message was dropped.
 *  `bufferedAmount`: the bytes it holds unsent (ServerWebSocket.getBufferedAmount). */
export interface RelaySocket { send(data: Uint8Array): number; bufferedAmount(): number; close(code: number, reason: string): void }

/** Connects `ws` to the session's ssh-agent at `path` and returns what the WebSocket's binary frames and its close
 *  call. Any byte that cannot be delivered closes both sides with the reason: a lost byte breaks the agent protocol. */
export function relayAgent(id: string, path: string, ws: RelaySocket): { message(data: Uint8Array): void; closed(): void } {
  let agent: AgentConn | null = null;
  // Frames the listener sends before the agent connection is up, in order; copies, since the caller owns the frame.
  const early: Uint8Array[] = [];
  let earlyBytes = 0;
  let done = false;
  const end = (code: number, reason: string) => {
    if (done) return;
    done = true;
    agent?.close();
    ws.close(code, reason);
  };
  connectAgent(path, {
    data(d) {
      if (done) return;
      // MAX_PENDING, as for every other direction of the relay (and the listener's): Bun's own limit for the WebSocket
      // is the server's backpressureLimit (16 MB by default), far more than a few agent messages ever need.
      if (ws.bufferedAmount() + d.length > MAX_PENDING || ws.send(d) === 0) {
        console.warn(`ssh-agent relay ${id}: the listener is not reading, ${d.length} agent bytes cannot be sent; closing the relay`);
        end(1011, "the listener is not reading");
      }
    },
    close() { end(1000, "the ssh-agent closed the connection"); },
  }).then((conn) => {
    if (done) { conn.close(); return; }
    agent = conn;
    for (const f of early.splice(0)) if (!conn.write(f)) { end(1009, "the agent is not reading"); return; }
  }, () => end(1011, "no ssh key is active for this session: run srv first"));
  return {
    message(data) {
      if (done) return;
      if (agent) { if (!agent.write(data)) end(1009, "the agent is not reading"); return; }
      earlyBytes += data.length;
      if (earlyBytes > MAX_PENDING) { end(1009, "the agent is not reading"); return; }
      early.push(data.slice());
    },
    // The WebSocket is already closed: only the agent side is left to end.
    closed() { if (done) return; done = true; agent?.close(); },
  };
}
