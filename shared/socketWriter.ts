// Bun sockets do not buffer: write() may take fewer bytes than given, and the rest must be written from the drain
// handler. Shared by devd's ssh-agent relay and the Mac listener's relay socket, where a lost byte breaks the agent protocol.

export interface WritableSocket { write(data: Uint8Array): number }

export const MAX_PENDING = 1 << 20; // ssh-agent messages are at most 256 KiB

export function socketWriter(sock: WritableSocket, maxPending = MAX_PENDING): {
  write(data: Uint8Array): boolean;
  drain(): void;
  pending(): number;
} {
  const queue: Uint8Array[] = [];
  let pending = 0;
  // A closed socket returns -1: nothing was taken, and its close handler ends the relay.
  const take = (data: Uint8Array) => Math.max(sock.write(data), 0);
  return {
    /** false: more than maxPending would wait; the caller closes both sides. */
    write(data: Uint8Array): boolean {
      const n = queue.length === 0 ? take(data) : 0;
      if (n >= data.length) return true;
      if (pending + data.length - n > maxPending) return false;
      // A copy: the caller may reuse its buffer (a socket's read buffer, a WebSocket frame) once write returns.
      queue.push(data.slice(n));
      pending += data.length - n;
      return true;
    },
    /** Call from the socket's drain handler. */
    drain(): void {
      while (queue.length > 0) {
        const head = queue[0]!;
        const n = take(head);
        pending -= n;
        if (n < head.length) { queue[0] = head.subarray(n); return; }
        queue.shift();
      }
    },
    pending: (): number => pending,
  };
}
