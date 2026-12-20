import type { Context, Hono } from "hono";
import type { MirrorResponse } from "../../shared/mirror";
import type { LoggedEvent } from "../../shared/thread";
import { SSE_PING_MS, sseFrame } from "./threadApi";
import { isMacSession } from "./macGate";
import { MacOfflineError, MacUnavailableError } from "./macHost";
import { threadImageByName } from "./threadImages";
import type { ThreadStore } from "./threadStore";
import { AgentImageError, MirrorSendRefused, type TranscriptMirror } from "./transcriptMirror";

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

function nonNegInt(raw: string): number | null {
  if (!/^\d+$/.test(raw)) return null;
  const n = Number(raw);
  return Number.isSafeInteger(n) ? n : null;
}

/** The Chat view of a tmux session (transcriptMirror.ts). Additive: `/thread` keeps answering 409 not-a-chat-session
 *  for tmux sessions, so clients that predate the mirror are unchanged.
 *  - `GET /api/sessions/:id/mirror` (afterSeq, beforeSeq, limit as for `/thread`) → MirrorResponse;
 *  - `GET /api/sessions/:id/mirror/stream`: the `/api/stream?session=` contract for the mirror's store (`thread-snapshot`
 *    on Last-Event-ID/afterSeq, then `thread` and `thread-notice`), plus `mirror` events with the MirrorInfo;
 *  - `POST /api/sessions/:id/mirror/messages` {text} → 202 {sent, terminal?: true} (`terminal`: a command whose answer
 *    shows only in the terminal, for the client to open it), 400 (a command the chat does not offer, an empty text),
 *    409 {error, message};
 *    a Mac session also 503 {error, code: "mac-offline" | "mac-unavailable"} before anything is typed;
 *  - `POST /api/sessions/:id/mirror/requests/:requestId` {answer} → 202 once typed into Claude's question dialog
 *    (the chat thread's answer, for a question the mirror opened), 400, 409 {error, message}.
 *  - `GET /api/sessions/:id/mirror/files?path=` → an image the agent names by path (a SendUserFile file, a path in
 *    its answer), read where it runs from the session's own folders (TranscriptMirror.agentImage); 400, 403 outside
 *    them, 404, 413, 415 not an image, 502 unreadable, 503 Mac offline.
 *  - `GET /api/sessions/:id/mirror/attachments/:name`: an image uploaded for the session (`?for=thread`), whose path a
 *    message names ("Attached image: …"), from devd's copy (`o.root`); 404 for any other name.
 *  A Mac session's chat reads and types into a pane on the owner's Mac: every route answers it 403 unless
 *  `o.macTrusted` says the request comes from the owner's device, before anything asks the Mac. */
export function registerMirrorRoutes(app: Hono, mirror: TranscriptMirror, o: { macTrusted?: (c: Context) => boolean; root?: string } = {}): void {
  const session = (c: Context, id: string): Response | null => {
    const r = mirror.session(id);
    if (!("error" in r)) {
      if (isMacSession(r.s) && o.macTrusted?.(c) !== true) return c.json({ error: "a Mac session's chat opens only from the dashboard or a trusted device" }, 403);
      return null;
    }
    return c.json({ error: r.error }, r.error === "unknown-session" ? 404 : 409);
  };

  /** store() refuses a session that started ending after the check above: the same 409 as session(). */
  const openStore = (c: Context, id: string): ThreadStore | Response => {
    try { return mirror.store(id); }
    catch (e) {
      if ("error" in mirror.session(id)) return session(c, id)!;
      throw e;
    }
  };

  app.get("/api/sessions/:id/mirror", async (c) => {
    const id = c.req.param("id");
    const bad = session(c, id);
    if (bad) return bad;
    const opts: { afterSeq?: number; beforeSeq?: number; limit?: number } = {};
    for (const key of ["afterSeq", "beforeSeq", "limit"] as const) {
      const raw = c.req.query(key);
      if (raw === undefined) continue;
      const n = nonNegInt(raw);
      if (n === null) return c.json({ error: `${key} must be a non-negative integer` }, 400);
      opts[key] = n;
    }
    // A pane read is a docker exec (~0.5 s): the answer does not wait for it once the mirror has read the pane before.
    // What this read finds reaches the client over the stream it opens next (a replay from the seq answered here, or a
    // live frame). The first read since devd started is awaited: without it the info would be a made-up "no-pane".
    const read = mirror.refresh(id);
    if (!mirror.hasRead(id)) {
      await read;
      // The session may have started ending while the pane was read.
      const after = session(c, id);
      if (after) return after;
    }
    const store = openStore(c, id);
    if (store instanceof Response) return store;
    return c.json({ snapshot: store.snapshotWithTopic(opts), mirror: mirror.info(id) } satisfies MirrorResponse);
  });

  app.post("/api/sessions/:id/mirror/messages", async (c) => {
    const id = c.req.param("id");
    const bad = session(c, id);
    if (bad) return bad;
    const body = await c.req.json().catch(() => null);
    if (!isRecord(body) || Object.keys(body).some((k) => k !== "text") || typeof body.text !== "string") {
      return c.json({ error: "body must be {text}" }, 400);
    }
    let terminal: boolean;
    try { ({ terminal } = await mirror.send(id, body.text)); }
    catch (e) {
      if (e instanceof MacOfflineError || e instanceof MacUnavailableError) return c.json({ error: e.message, code: e.code }, 503);
      if (!(e instanceof MirrorSendRefused)) throw e;
      return e.status === 400 ? c.json({ error: e.message }, 400) : c.json({ error: e.code, message: e.message }, e.status);
    }
    return c.json({ sent: true, ...(terminal ? { terminal: true } : {}) }, 202);
  });

  app.post("/api/sessions/:id/mirror/requests/:requestId", async (c) => {
    const id = c.req.param("id");
    const bad = session(c, id);
    if (bad) return bad;
    const body = await c.req.json().catch(() => null);
    if (!isRecord(body) || Object.keys(body).some((k) => k !== "answer") || typeof body.answer !== "string" || body.answer === "") {
      return c.json({ error: "body must be {answer} with a non-empty string" }, 400);
    }
    try { await mirror.answer(id, c.req.param("requestId"), body.answer); }
    catch (e) {
      if (!(e instanceof MirrorSendRefused)) throw e;
      return e.status === 400 ? c.json({ error: e.message }, 400) : c.json({ error: e.code, message: e.message }, e.status);
    }
    return c.json({ sent: true }, 202);
  });

  // uuid names, so a cached copy never goes stale (the chat thread's route, threadApi).
  app.get("/api/sessions/:id/mirror/attachments/:name", (c) => {
    const id = c.req.param("id");
    const bad = session(c, id);
    if (bad) return bad;
    const img = o.root === undefined ? null : threadImageByName(o.root, id, c.req.param("name"));
    if (!img) return c.json({ error: "unknown attachment" }, 404);
    return new Response(Bun.file(img.file), {
      headers: { "content-type": img.type, "x-content-type-options": "nosniff", "cache-control": "private, max-age=31536000, immutable" },
    });
  });

  // Briefly cached: each read is a docker exec (or a listener call), and the agent may write the same path again (a
  // screenshot taken anew), which shows within half a minute.
  app.get("/api/sessions/:id/mirror/files", async (c) => {
    const id = c.req.param("id");
    const bad = session(c, id);
    if (bad) return bad;
    const path = c.req.query("path");
    if (!path) return c.json({ error: "path required" }, 400);
    try {
      const img = await mirror.agentImage(id, path);
      return new Response(img.bytes, { headers: { "content-type": img.type, "x-content-type-options": "nosniff", "cache-control": "private, max-age=30" } });
    } catch (e) {
      if (e instanceof AgentImageError) return c.json({ error: e.message }, e.status);
      if (e instanceof MirrorSendRefused) return c.json({ error: e.code }, e.status);
      if (e instanceof MacOfflineError || e instanceof MacUnavailableError) return c.json({ error: e.message, code: e.code }, 503);
      throw e;
    }
  });

  app.get("/api/sessions/:id/mirror/stream", (c) => {
    const id = c.req.param("id");
    const bad = session(c, id);
    if (bad) return bad;
    let replayAfter: number | null = null;
    for (const [what, raw] of [["Last-Event-ID", c.req.header("last-event-id")], ["afterSeq", c.req.query("afterSeq")]] as const) {
      if (raw === undefined) continue;
      const n = nonNegInt(raw);
      if (n === null) return c.json({ error: `${what} must be a non-negative integer` }, 400);
      replayAfter ??= n; // the header (checked first) wins
    }
    const store = openStore(c, id);
    if (store instanceof Response) return store;
    const enc = new TextEncoder();
    let stop = () => {};
    const body = new ReadableStream<Uint8Array>({
      start(ctrl) {
        let closed = false;
        const send = (s: string) => {
          if (closed) return;
          try { ctrl.enqueue(enc.encode(s)); }
          catch { stop(); }
        };
        let sentSeq = -1;
        // Subscribed BEFORE the store is read, so nothing published in between is lost.
        const unsubscribe = mirror.subscribe(id, (data) => {
          if (isRecord(data) && "notice" in data) { send(sseFrame("thread-notice", data.notice)); return; }
          if (isRecord(data) && "mirror" in data) { send(sseFrame("mirror", data.mirror)); return; }
          // The session stopped or ended: close, so the client reconnects (and gets a 409/404 or a fresh poller).
          if (isRecord(data) && "released" in data) { stop(); try { ctrl.close(); } catch { /* already closed */ } return; }
          const e = data as LoggedEvent;
          if (e.seq <= sentSeq) return;
          sentSeq = e.seq;
          send(sseFrame("thread", e, e.seq));
        });
        const unwatch = mirror.watch(id);
        const ping = setInterval(() => send(sseFrame("ping", {})), SSE_PING_MS);
        stop = () => {
          if (closed) return;
          closed = true;
          clearInterval(ping);
          unsubscribe();
          unwatch();
        };
        c.req.raw.signal.addEventListener("abort", stop);
        send(": open\n\n");
        if (replayAfter !== null) {
          const snapshot = store.snapshot({ afterSeq: replayAfter });
          sentSeq = Math.max(sentSeq, snapshot.lastSeq);
          send(sseFrame("thread-snapshot", { afterSeq: replayAfter, snapshot }, snapshot.lastSeq));
        }
        send(sseFrame("mirror", mirror.info(id)));
        void mirror.refresh(id);
      },
      cancel() { stop(); },
    });
    return new Response(body, {
      headers: { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-cache, no-transform", "x-accel-buffering": "no" },
    });
  });
}
