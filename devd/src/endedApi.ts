import type { Context, Hono } from "hono";
import type { Database } from "bun:sqlite";
import type { EndedRemoved, EndedSession } from "../../shared/ended";
import { endedImagesDir, getEnded, hideEnded, listEnded, openTranscript, toEnded, TranscriptGone, type EndedRow } from "./endedSessions";
import type { EventBus } from "./eventBus";
import { imageInDir } from "./threadImages";

/** `macTrusted`: the request comes from the owner's device (api.ts), the one reader of what a Mac session wrote. */
export interface EndedApiDeps { db: Database; bus: EventBus; macTrusted: (c: Context) => boolean; now?: () => number }

/** What a caller sees of an ended session: a Mac session's topic and last text come from the transcript the owner's Mac
 *  wrote, so only the owner's devices (`trusted`) get them. */
export function endedShown(e: EndedSession, trusted: boolean): EndedSession {
  return e.host === "mac" && !trusted ? { ...e, topic: null, lastText: null } : e;
}

/** A non-negative integer from a query value; null when it is anything else. */
function nonNegInt(raw: string): number | null {
  if (!/^\d+$/.test(raw)) return null;
  const n = Number(raw);
  return Number.isSafeInteger(n) ? n : null;
}

/** Ended sessions' transcripts (endedSessions.ts): the list, a read-only snapshot, its images and hiding one.
 *  `POST /api/ended/:id/continue` is in api.ts, next to the session open it shares.
 *  A Mac session's transcript was read from the owner's Mac, which its live Chat view serves only to the owner's devices
 *  (mirrorApi.ts): the same holds once it ended. Anyone else gets 403 for its transcript and images, and its entry
 *  without the topic and last text taken from it. */
export function registerEndedRoutes(app: Hono, d: EndedApiDeps): void {
  const row = (c: Context): EndedRow | Response => getEnded(d.db, c.req.param("id")!) ?? c.json({ error: "unknown ended session" }, 404);
  /** The row whose transcript the request may read, or why not. */
  const readable = (c: Context): EndedRow | Response => {
    const r = row(c);
    if (r instanceof Response || r.host !== "mac" || d.macTrusted(c)) return r;
    return c.json({ error: "a Mac session's transcript opens only from the dashboard or a trusted device" }, 403);
  };

  app.get("/api/ended", (c) => {
    const trusted = d.macTrusted(c);
    return c.json({ items: listEnded(d.db).map((e) => endedShown(e, trusted)) });
  });

  /** One transcript's EndedSession, a hidden one too (the transcript page opened from a link). */
  app.get("/api/ended/:id", (c) => {
    const r = row(c);
    return r instanceof Response ? r : c.json(endedShown(toEnded(r), d.macTrusted(c)));
  });

  /** The same ThreadSnapshot as GET /api/sessions/:id/thread, with the same paging. */
  app.get("/api/ended/:id/transcript", (c) => {
    const r = readable(c);
    if (r instanceof Response) return r;
    const opts: { afterSeq?: number; beforeSeq?: number; limit?: number } = {};
    for (const key of ["afterSeq", "beforeSeq", "limit"] as const) {
      const raw = c.req.query(key);
      if (raw === undefined) continue;
      const n = nonNegInt(raw);
      if (n === null) return c.json({ error: `${key} must be a non-negative integer` }, 400);
      opts[key] = n;
    }
    let store;
    try { store = openTranscript(r); }
    catch (e) {
      // Gone, not a server fault: the session ended without one, or it was removed from the archive.
      if (e instanceof TranscriptGone) return c.json({ error: e.message }, 410);
      throw e;
    }
    try { return c.json(store.snapshotWithTopic(opts)); } finally { store.close(); }
  });

  // The transcript's images by the name in their `/inbox/<session>/<name>` path; uuid names, cached for good.
  app.get("/api/ended/:id/attachments/:name", (c) => {
    const r = readable(c);
    if (r instanceof Response) return r;
    const img = imageInDir(endedImagesDir(r), c.req.param("name"));
    if (!img) return c.json({ error: "unknown attachment" }, 404);
    return new Response(Bun.file(img.file), {
      headers: { "content-type": img.type, "x-content-type-options": "nosniff", "cache-control": "private, max-age=31536000, immutable" },
    });
  });

  /** Out of the inbox for good (an ended transcript is never unsettled); it is still purged on schedule. */
  app.post("/api/ended/:id/hide", (c) => {
    const r = readable(c);
    if (r instanceof Response) return r;
    if (hideEnded(d.db, r.id, d.now?.() ?? Date.now())) {
      const removed: EndedRemoved = { id: r.id, removed: true };
      d.bus.publish("inbox-ended", removed);
    }
    return c.body(null, 204);
  });
}
