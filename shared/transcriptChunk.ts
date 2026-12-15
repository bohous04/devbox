// Reading a Claude transcript chunk by chunk, shared by devd's tmux mirror (VPS sessions, transcriptMirror.ts) and the
// listener (Mac sessions, macMirror.ts), so both read lines and detect a rewritten file the same way.
import { read as readFd, readSync } from "node:fs";
import { createHash } from "node:crypto";
import { promisify } from "node:util";

/** Bytes read per chunk; a backlog is read chunk by chunk within one poll. */
export const CHUNK_BYTES = 8 * 1024 * 1024;
/** A transcript line longer than this is skipped unparsed (a huge tool result); its tool then stays open. */
export const LINE_CAP = 16 * 1024 * 1024;
/** How much of the file's start the cursor hashes, to tell a rewritten file from a grown one. */
export const HEAD_BYTES = 256;

const readFdAsync = promisify(readFd);

export interface Chunk { lines: string[]; next: number; skipped: number }

/** Complete lines from `offset` (at most `budget` bytes, or one line up to `lineCap`); an unfinished last line is left
 *  for the next read. A line longer than `lineCap` is skipped unparsed (`skipped` counts them). */
export async function readChunk(fd: number, offset: number, size: number, budget = CHUNK_BYTES, lineCap = LINE_CAP): Promise<Chunk> {
  // Async (the thread pool reads it): a transcript never mirrored before is read whole before an end.
  const read = async (at: number, n: number): Promise<Buffer> => {
    const b = Buffer.alloc(n);
    const { bytesRead } = await readFdAsync(fd, b, 0, n, at);
    return b.subarray(0, bytesRead);
  };
  if (offset >= size) return { lines: [], next: offset, skipped: 0 };
  let buf = await read(offset, Math.min(size - offset, budget));
  let nl = buf.lastIndexOf(0x0a);
  if (nl === -1) {
    // One line longer than the budget: read it whole while it fits the cap.
    if (size - offset <= budget) return { lines: [], next: offset, skipped: 0 }; // still being written
    buf = await read(offset, Math.min(size - offset, lineCap + 1));
    nl = buf.indexOf(0x0a);
    if (nl === -1) {
      if (buf.length <= lineCap) return { lines: [], next: offset, skipped: 0 }; // still being written
      // Over the cap: find its end without keeping it.
      let at = offset + buf.length;
      while (at < size) {
        const part = await read(at, Math.min(size - at, 1024 * 1024));
        const i = part.indexOf(0x0a);
        if (i !== -1) return { lines: [], next: at + i + 1, skipped: 1 };
        at += part.length;
      }
      return { lines: [], next: offset, skipped: 0 }; // its end is not written yet
    }
  }
  const lines = buf.subarray(0, nl).toString("utf8").split("\n").filter((l) => l.trim() !== "");
  return { lines, next: offset + nl + 1, skipped: 0 };
}

/** sha256 (hex) of the file's first `n` bytes. */
export function headHash(fd: number, n: number): string {
  const b = Buffer.alloc(n);
  readSync(fd, b, 0, n, 0);
  return createHash("sha256").update(b).digest("hex");
}

/** Whether the open file is no longer the one the cursor read up to its offset: another inode, shorter than the
 *  offset, or another head. A cursor at 0 has read nothing, so nothing can have been rewritten under it. */
export function rewritten(st: { ino: number; size: number }, cursor: { offset: number; ino: number; headLen: number; headHash: string }, fd: number): boolean {
  return cursor.offset > 0 && (st.ino !== cursor.ino || st.size < cursor.offset || headHash(fd, cursor.headLen) !== cursor.headHash);
}
