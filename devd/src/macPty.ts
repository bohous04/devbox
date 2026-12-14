import type { PtyLike, SpawnPty } from "./terminal";

type Open = (id: string, name: string, cols: number, rows: number) => { url: string; headers: Record<string, string> } | null;

// The Mac listener owns the real PTY (grouped tmux session behind devbox-pty); devd only relays: keystrokes and
// resizes go out as JSON text frames, output comes back as plain text. `container` and `target` have no meaning here —
// the listener derives the tmux session from the session id.
export function macPtyFor(open: Open, WS: typeof WebSocket = WebSocket): (sessionId: string) => SpawnPty {
  return (sessionId) => (_container, name, _target, cols, rows): PtyLike => {
    const dest = open(sessionId, name, cols, rows);
    if (!dest) throw new Error("the Mac listener is not configured (DEVD_LISTENER_URL / secrets.listenerToken)");
    // Bun's WebSocket takes request headers as a second-argument option, which lib.dom typings do not know.
    const ws = new (WS as unknown as new (url: string, o: { headers: Record<string, string> }) => WebSocket)(dest.url, { headers: dest.headers });
    const pending: string[] = []; // the bridge may send before the upgrade finishes
    let isOpen = false, exited = false;
    let onData: (d: string) => void = () => {};
    let onExit: () => void = () => {};
    const exit = () => { if (exited) return; exited = true; onExit(); };
    const send = (m: unknown) => {
      const text = JSON.stringify(m);
      if (isOpen) ws.send(text); else pending.push(text);
    };
    ws.addEventListener("open", () => { isOpen = true; for (const t of pending.splice(0)) ws.send(t); });
    ws.addEventListener("message", (e) => onData(typeof e.data === "string" ? e.data : new TextDecoder().decode(e.data as ArrayBuffer)));
    ws.addEventListener("close", exit);
    ws.addEventListener("error", exit);
    return {
      onData: (cb) => { onData = cb; },
      onExit: (cb) => { onExit = cb; },
      write: (d) => send({ t: "i", d }),
      resize: (c, r) => send({ t: "r", cols: c, rows: r }),
      kill: () => { try { ws.close(); } catch { /* already closed */ } },
    };
  };
}
