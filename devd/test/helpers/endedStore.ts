import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BridgeEvent } from "../../../shared/thread";
import { ThreadStore } from "../../src/threadStore";

/** An archived store as archiveChats leaves it: `<dir>/<file>` with a short conversation. */
export function archivedStore(dir: string, file: string, events: BridgeEvent[]) {
  mkdirSync(dir, { recursive: true });
  const tmpRoot = mkdtempSync(join(tmpdir(), "ended-store-"));
  try {
    const store = ThreadStore.open(tmpRoot, "x");
    events.forEach((event, i) => store.apply({ seq: i + 1, ts: 1000 * (i + 1), event }));
    store.close();
    for (const x of ["", "-wal", "-shm"]) {
      const from = join(tmpRoot, "_threads", `x.sqlite${x}`);
      if (existsSync(from)) writeFileSync(join(dir, `${file}${x}`), readFileSync(from));
    }
  } finally { rmSync(tmpRoot, { recursive: true, force: true }); }
}
