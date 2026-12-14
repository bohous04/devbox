// Protocol frame for the PTY bridge `devbox-pty` (image/devbox-pty), shared by devd (docker exec)
// and the Mac listener (local tmux): [type:1B][len:4B big-endian][payload].
// 'i' = keystrokes into the PTY, 'r' = "cols,rows".
export function frame(type: "i" | "r", payload: string): Uint8Array {
  const body = new TextEncoder().encode(payload);
  const out = new Uint8Array(5 + body.length);
  out[0] = type.charCodeAt(0);
  new DataView(out.buffer).setUint32(1, body.length, false); // big-endian
  out.set(body, 5);
  return out;
}
