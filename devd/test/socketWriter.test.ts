import { expect, test } from "bun:test";
import { MAX_PENDING, socketWriter } from "../../shared/socketWriter";

test("a partial socket write is completed on drain, in order", () => {
  const out: number[] = []; let room = 3;
  const w = socketWriter({ write: (d) => { const n = Math.min(room, d.length); out.push(...d.subarray(0, n)); room -= n; return n; } });
  expect(w.write(new Uint8Array([1, 2, 3, 4, 5]))).toBe(true);
  expect(w.write(new Uint8Array([6]))).toBe(true);
  expect([out, w.pending()]).toEqual([[1, 2, 3], 3]);
  room = 10; w.drain();
  expect([out, w.pending()]).toEqual([[1, 2, 3, 4, 5, 6], 0]);
});

test("more than maxPending waiting is refused", () => {
  const w = socketWriter({ write: () => 0 }, 4);
  expect(w.write(new Uint8Array([1, 2, 3, 4]))).toBe(true);
  expect(w.pending()).toBe(4);
  expect(w.write(new Uint8Array([5]))).toBe(false);
  expect(socketWriter({ write: () => 0 }, 4).write(new Uint8Array(5))).toBe(false);
});

test("the default cap holds the largest ssh-agent message with room to spare", () => {
  const w = socketWriter({ write: () => 0 });
  expect(w.write(new Uint8Array(256 * 1024))).toBe(true);
  expect(w.write(new Uint8Array(MAX_PENDING - 256 * 1024))).toBe(true);
  expect(w.write(new Uint8Array(1))).toBe(false);
});

// The caller may reuse its buffer right after write() returns (a socket's read buffer, a WebSocket frame).
test("the unwritten remainder is a copy: mutating the source after a partial write does not change what is sent", () => {
  const out: number[] = []; let room = 2;
  const w = socketWriter({ write: (d) => { const n = Math.min(room, d.length); out.push(...d.subarray(0, n)); room -= n; return n; } });
  const src = new Uint8Array([1, 2, 3, 4]);
  expect(w.write(src)).toBe(true);
  src.fill(9);
  room = 10; w.drain();
  expect(out).toEqual([1, 2, 3, 4]);
});

test("while bytes wait, a new write queues behind them instead of overtaking", () => {
  const out: number[] = []; let room = 1;
  const w = socketWriter({ write: (d) => { const n = Math.min(room, d.length); out.push(...d.subarray(0, n)); room -= n; return n; } });
  w.write(new Uint8Array([1, 2]));
  room = 5; // the socket has room again but drain has not fired yet
  w.write(new Uint8Array([3]));
  expect(out).toEqual([1]);
  w.drain();
  expect(out).toEqual([1, 2, 3]);
});

test("a closed socket (write returns -1) takes nothing; the bytes stay pending", () => {
  const w = socketWriter({ write: () => -1 });
  expect(w.write(new Uint8Array([1, 2]))).toBe(true);
  expect(w.pending()).toBe(2);
});
