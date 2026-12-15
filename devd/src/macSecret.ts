import { timingSafeEqual } from "node:crypto";
import type { Database } from "bun:sqlite";
import { getMacSessionSecret, type SessionRow } from "./db";
import { isMacSession } from "./macGate";

export const SESSION_SECRET_HEADER = "x-devbox-session-secret";

/** Why a hook event or an srv request (ssh-approvals create and activate) of a Mac session is refused, or null when it may pass. VPS rows (and unknown ids, which the route answers with 404) need no secret. */
export function macHookRefusal(db: Database, s: SessionRow | null, header: string | undefined): string | null {
  if (!s || !isMacSession(s)) return null;
  const stored = getMacSessionSecret(db, s.id);
  if (!stored) return `Mac session ${s.id} has no stored secret`;
  if (!header) return "missing session secret";
  const a = Buffer.from(header);
  const b = Buffer.from(stored);
  if (a.length !== b.length || !timingSafeEqual(a, b)) return "invalid session secret";
  return null;
}
