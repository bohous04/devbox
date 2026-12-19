import { existsSync } from "node:fs";
import type { DbRequestReq } from "./dbPrompt";
import { mapPath, type Actions, type NotifySession } from "./actions";
import type { ListenerConfig } from "./config";
import { MacHostError, type Runner } from "./git";
import { checkConversation } from "./macContinue";
import type { MacMirror } from "./macMirror";
import type { ptyHandlers } from "./macPty";
import type { MacSessionHost } from "./macSessions";
import type { MacAccountSwitch } from "./macSwitch";
import { createProject, ensureClone, listProjects } from "./projects";
import type { SshApprovalReq } from "./sshPrompt";
import { MAX_THREAD_IMAGE_BYTES, type MacConversationCheck, type MacStartRequest, type MacSwitchRequest, type MacTranscriptRequest, type MacTypeRequest } from "../../shared/macHost";

// Allowed target for /open-url: only http(s) to a tailnet/private/loopback host
// (the devbox tailscale IP is in CGNAT 100.64.0.0/10). Blocks file:, javascript:
// and opening an arbitrary public URL if devd were compromised.
export function allowedPreviewUrl(raw: string): string | null {
  let u: URL;
  try { u = new URL(raw); } catch { return null; }
  if (u.protocol !== "http:" && u.protocol !== "https:") return null;
  const h = u.hostname;
  if (h === "localhost") return u.href;
  const m = h.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (m) {
    const a = Number(m[1]), b = Number(m[2]);
    if (a === 127) return u.href;                        // loopback
    if (a === 10) return u.href;                         // 10/8
    if (a === 192 && b === 168) return u.href;           // 192.168/16
    if (a === 172 && b >= 16 && b <= 31) return u.href;  // 172.16/12
    if (a === 100 && b >= 64 && b <= 127) return u.href; // tailscale CGNAT 100.64/10
    return null;
  }
  if (h.endsWith(".ts.net")) return u.href;              // MagicDNS
  return null;
}

// userInfo/session from devd: only safe segments are allowed (it goes into AppleScript
// and the launch config yaml in actions).
export function parseSession(v: unknown): NotifySession | undefined {
  const s = v as { id?: unknown; project?: unknown; repo?: unknown; runtime?: unknown; host?: unknown } | null;
  const ok = (x: unknown): x is string => typeof x === "string" && /^[A-Za-z0-9._-]+$/.test(x);
  return s && ok(s.id) && ok(s.project) && ok(s.repo) ? { id: s.id, project: s.project, repo: s.repo, ...(s.runtime === "chat" || s.runtime === "tmux" ? { runtime: s.runtime } : {}),
      ...(s.host === "mac" || s.host === "vps" ? { host: s.host } : {}) }
    : undefined;
}

// Bun.serve also passes the server object to the handler — the source address of the
// request can be read from it (requestIP). The type is narrowed to the one thing we need from it, so it can
// be faked in tests without a whole Bun server.
export interface RequestSource { requestIP?(req: Request): { address: string } | null; timeout?(req: Request, seconds: number): void; upgrade?(req: Request, o: { data: unknown }): boolean }

const SESSION_CHANGES = /^\/sessions\/([A-Za-z0-9_-]+)\/changes$/;
const SESSION_PTY = /^\/sessions\/([A-Za-z0-9_-]+)\/pty$/;
const SESSION_ACTION = /^\/sessions\/([A-Za-z0-9_-]+)\/(end|copy-mode-cancel|switch-account)$/;
const SESSION_PANE = /^\/sessions\/([A-Za-z0-9_-]+)\/pane$/;
const SESSION_INBOX = /^\/sessions\/([A-Za-z0-9_-]+)\/inbox\/([^/]+)$/;
const SESSION_TYPE = /^\/sessions\/([A-Za-z0-9_-]+)\/type$/;
const SESSION_IMAGE = /^\/sessions\/([A-Za-z0-9_-]+)\/image$/;

export interface MacOps { run: Runner; sessions?: MacSessionHost; pty?: ReturnType<typeof ptyHandlers>; mirror?: MacMirror; switcher?: MacAccountSwitch }

// Bun wants the fetch handler to return nothing once the socket is upgraded; callers see Response.
const UPGRADED = undefined as unknown as Response;

function macError(e: unknown): Response {
  if (e instanceof MacHostError) {
    return Response.json({ error: e.message, code: e.code, ...(e.files ? { files: e.files } : {}), ...(e.accountId !== undefined ? { accountId: e.accountId } : {}) }, { status: e.status });
  }
  throw e;
}

export function createListener(cfg: ListenerConfig, actions: Actions, mac?: MacOps) {
  const notConfigured = () => Response.json({ error: "Mac sessions are not configured on this listener", code: "not-configured" }, { status: 503 });
  return {
    websocket: mac?.pty?.websocket,
    async fetch(req: Request, server?: RequestSource): Promise<Response> {
      const url = new URL(req.url);
      if (req.method === "GET" && url.pathname === "/health") return Response.json({ ok: true });
      // Clipboard bridge for cc in containers: GET with a token (the only non-POST API).
      if (req.method === "GET" && url.pathname.startsWith("/clipboard/")) {
        if (req.headers.get("authorization") !== `Bearer ${cfg.token}`) {
          return Response.json({ error: "unauthorized" }, { status: 401 });
        }
        const kind = url.pathname.slice("/clipboard/".length);
        if (kind === "targets") {
          const t = actions.clipboardTargets();
          return t.length > 0
            ? new Response(t.join("\n") + "\n", { headers: { "content-type": "text/plain; charset=utf-8" } })
            : new Response(null, { status: 204 });
        }
        if (kind === "image") {
          const img = actions.clipboardImage();
          return img ? new Response(img, { headers: { "content-type": "image/png" } }) : new Response(null, { status: 204 });
        }
        if (kind === "text") {
          const t = actions.clipboardText();
          return t ? new Response(t, { headers: { "content-type": "text/plain; charset=utf-8" } }) : new Response(null, { status: 204 });
        }
        if (kind === "file") {
          const f = actions.clipboardFile();
          if (f === null) return new Response(null, { status: 204 });
          if ("tooBig" in f) return new Response("file is too large (>25 MB)", { status: 413 });
          return new Response(f.bytes, {
            headers: {
              "content-type": "application/octet-stream",
              "x-devbox-filename": encodeURIComponent(f.name),
            },
          });
        }
        return new Response(null, { status: 404 });
      }
      if (req.method === "GET" && (url.pathname === "/projects" || url.pathname === "/sessions" || url.pathname.startsWith("/sessions/"))) {
        if (req.headers.get("authorization") !== `Bearer ${cfg.token}`) {
          return Response.json({ error: "unauthorized" }, { status: 401 });
        }
        if (url.pathname === "/projects") {
          if (!mac) return notConfigured();
          try { return Response.json(await listProjects(cfg.mac, mac.run)); } catch (e) { return macError(e); }
        }
        const pty = url.pathname.match(SESSION_PTY);
        if (pty) {
          if (!mac?.pty) return notConfigured();
          if (!server?.upgrade) return Response.json({ error: "websocket upgrade is not available", code: "upgrade-failed" }, { status: 426 });
          try { return (await mac.pty.upgrade(req, { upgrade: (r, o) => server.upgrade!(r, o) }, pty[1]!)) ?? UPGRADED; } catch (e) { return macError(e); }
        }
        const pane = url.pathname.match(SESSION_PANE);
        if (pane) {
          if (!mac?.mirror) return notConfigured();
          try { return Response.json(await mac.mirror.pane(pane[1]!)); } catch (e) { return macError(e); }
        }
        if (!mac?.sessions) return notConfigured();
        const changes = url.pathname.match(SESSION_CHANGES);
        const image = url.pathname.match(SESSION_IMAGE);
        try {
          if (changes) return Response.json({ files: await mac.sessions.changes(changes[1]!) });
          if (image) {
            const path = url.searchParams.get("path");
            if (!path) throw new MacHostError(400, "bad-request", "missing path");
            const img = mac.sessions.agentImage(image[1]!, path);
            return new Response(img.bytes, { headers: { "content-type": img.type } });
          }
          if (url.pathname !== "/sessions") return new Response(null, { status: 404 });
          return Response.json(await mac.sessions.list());
        } catch (e) { return macError(e); }
      }
      if (req.method !== "POST") return new Response(null, { status: 405 });
      if (req.headers.get("authorization") !== `Bearer ${cfg.token}`) {
        return Response.json({ error: "unauthorized" }, { status: 401 });
      }
      const inbox = url.pathname.match(SESSION_INBOX);
      if (inbox) {
        if (!mac?.sessions) return notConfigured();
        if (!(req.headers.get("content-type") ?? "").startsWith("application/octet-stream")) {
          return Response.json({ error: "the image is sent as application/octet-stream", code: "bad-content-type" }, { status: 415 });
        }
        try {
          // Refused before the body is read; the host checks the real length again.
          if (Number(req.headers.get("content-length")) > MAX_THREAD_IMAGE_BYTES) {
            throw new MacHostError(413, "too-large", `the image is over ${MAX_THREAD_IMAGE_BYTES} bytes`);
          }
          return Response.json(mac.sessions.saveInboxImage(inbox[1]!, inbox[2]!, new Uint8Array(await req.arrayBuffer())), { status: 201 });
        } catch (e) { return macError(e); }
      }
      const body = (await req.json().catch(() => null)) as Record<string, unknown> | null;
      if (url.pathname === "/projects" || url.pathname === "/projects/clone") {
        if (!mac) return notConfigured();
        try {
          if (url.pathname === "/projects") {
            if (typeof body?.name !== "string") throw new MacHostError(400, "bad-request", "missing name");
            return Response.json(await createProject(cfg.mac, mac.run, body.name), { status: 201 });
          }
          if (typeof body?.repo !== "string" || typeof body.cloneUrl !== "string") {
            throw new MacHostError(400, "bad-request", "missing repo or cloneUrl");
          }
          server?.timeout?.(req, 0); // a first clone can outlast Bun's idle timeout
          return Response.json(await ensureClone(cfg.mac, mac.run, body.repo, body.cloneUrl));
        } catch (e) { return macError(e); }
      }
      if (url.pathname === "/sessions") {
        if (!mac?.sessions) return notConfigured();
        try {
          if (!body) throw new MacHostError(400, "bad-request", "missing start request");
          server?.timeout?.(req, 0); // the fetch and worktree checkout can outlast Bun's idle timeout
          // req.signal fires when devd stops waiting; the start then rolls back instead of leaving an agent nobody recorded.
          return Response.json(await mac.sessions.start(body as unknown as MacStartRequest, req.signal), { status: 201 });
        } catch (e) { return macError(e); }
      }
      if (url.pathname === "/conversations/check") {
        if (!mac) return notConfigured();
        try { return Response.json(checkConversation(cfg.mac, body as unknown as MacConversationCheck)); } catch (e) { return macError(e); }
      }
      const typeInto = url.pathname.match(SESSION_TYPE);
      if (typeInto || url.pathname === "/transcripts/read") {
        if (!mac?.mirror) return notConfigured();
        try {
          if (typeInto) return Response.json(await mac.mirror.type(typeInto[1]!, body as unknown as MacTypeRequest));
          return Response.json(await mac.mirror.transcript(body as unknown as MacTranscriptRequest));
        } catch (e) { return macError(e); }
      }
      const sessionAction = url.pathname.match(SESSION_ACTION);
      if (sessionAction) {
        if (!mac?.sessions) return notConfigured();
        const [, id, action] = sessionAction as unknown as [string, string, "end" | "copy-mode-cancel" | "switch-account"];
        try {
          if (action === "switch-account") {
            if (!mac.switcher) return notConfigured();
            // A missing body is refused by the switcher itself, so its error carries the session's account too.
            server?.timeout?.(req, 0); // waiting for Claude to exit and come back can outlast Bun's idle timeout
            return Response.json(await mac.switcher.switchAccount(id, body as unknown as MacSwitchRequest));
          }
          if (action === "copy-mode-cancel") {
            if (typeof body?.name !== "string") throw new MacHostError(400, "bad-request", "missing name");
            await mac.sessions.copyModeCancel(id, body.name);
            return new Response(null, { status: 204 });
          }
          for (const k of ["force", "keepWorktree"]) {
            if (body?.[k] !== undefined && typeof body[k] !== "boolean") throw new MacHostError(400, "bad-request", `${k} must be a boolean`);
          }
          server?.timeout?.(req, 0); // removing a large worktree can outlast Bun's idle timeout
          return Response.json(await mac.sessions.end(id, { force: body?.force === true, keepWorktree: body?.keepWorktree === true }));
        } catch (e) { return macError(e); }
      }
      if (url.pathname === "/open") {
        if (!body || typeof body.path !== "string") return Response.json({ error: "missing path" }, { status: 400 });
        const mapped = mapPath(cfg.mappings, body.path);
        if (!mapped) return Response.json({ error: "path outside the allowed mappings" }, { status: 403 });
        if (actions.open(mapped).code === 0) return new Response(null, { status: 204 });
        // The usual cause is not `open` itself but a dropped SMB share: the file exists on the devbox,
        // yet /Volumes/dev is an empty mountpoint (10 Nov 2026 — the mount agent hung for 5 days).
        // Say so instead of a bare "open failed", the agent in the session relays it to the user.
        if (!existsSync(mapped)) {
          const root = cfg.mappings.find((m) => mapped.startsWith(m.to + "/") || mapped === m.to)?.to ?? mapped;
          return Response.json({ error: `not visible on the Mac: ${mapped} — is the devbox SMB share mounted at ${root}?` }, { status: 404 });
        }
        return Response.json({ error: "open failed" }, { status: 500 });
      }
      // Bridge for the proxy login OAuth callback (CLIProxyAPI on the devbox): open
      // 127.0.0.1:1455 for 15 minutes and forward to the devd relay. The relay host is taken
      // from the body (`relayHost`), otherwise from the SOURCE address of the request — the path
      // devd used to get here works on the tailnet in the other direction too. Wherever it comes from,
      // it must pass the same filter as /open-url: a compromised devd must not use the mac
      // as a relay to an arbitrary public host.
      if (url.pathname === "/proxy-bridge") {
        const relayPort = typeof body?.relayPort === "number" && Number.isInteger(body.relayPort)
          && (body.relayPort as number) > 0 && (body.relayPort as number) <= 65535 ? body.relayPort as number : 4300;
        const ttlSec = typeof body?.ttlSec === "number" && (body.ttlSec as number) > 0
          ? Math.min(body.ttlSec as number, 1800) : 900;
        const host = typeof body?.relayHost === "string" && body.relayHost
          ? body.relayHost as string
          : server?.requestIP?.(req)?.address ?? null;
        if (!host) return Response.json({ error: "missing relayHost and the source address is unknown" }, { status: 400 });
        // An IPv6 address needs square brackets in a URL.
        const hostForUrl = host.includes(":") ? `[${host}]` : host;
        const base = `http://${hostForUrl}:${relayPort}`;
        if (!allowedPreviewUrl(`${base}/`)) return Response.json({ error: "relay host not allowed" }, { status: 400 });
        return actions.startProxyBridge(base, ttlSec * 1000).ok
          ? new Response(null, { status: 204 })
          : Response.json({ error: "could not bind port 1455 (is codex login running on the Mac?)" }, { status: 409 });
      }
      if (url.pathname === "/open-url") {
        if (!body || typeof body.url !== "string") return Response.json({ error: "missing url" }, { status: 400 });
        const target = allowedPreviewUrl(body.url);
        if (!target) return Response.json({ error: "url not allowed" }, { status: 400 });
        return actions.openUrl(target).code === 0
          ? new Response(null, { status: 204 })
          : Response.json({ error: "open failed" }, { status: 500 });
      }
      if (url.pathname === "/notify") {
        if (!body || typeof body.title !== "string" || typeof body.message !== "string") {
          return Response.json({ error: "missing title or message" }, { status: 400 });
        }
        const opts = { sound: body.sound === true, session: parseSession(body.session) };
        return actions.notify(body.title, body.message, opts).code === 0
          ? new Response(null, { status: 204 })
          : Response.json({ error: "notification failed" }, { status: 500 });
      }
      // SSH key approval: a blocking dialog on the mac, the answer is returned to devd.
      // A notification goes out concurrently too (devd calls /notify separately) — in case the mac
      // is locked and the dialog is not visible.
      if (url.pathname === "/ssh-approval") {
        if (!body || typeof body.id !== "string" || typeof body.title !== "string" || typeof body.why !== "string") {
          return Response.json({ error: "missing id, title or why" }, { status: 400 });
        }
        const answer = await actions.askSshApproval(body as unknown as SshApprovalReq);
        return answer ? Response.json(answer) : new Response(null, { status: 204 });
      }
      // Notification click (forwarded by the notifier app): session → focus/attach, otherwise dashboard.
      // Always 204 — the click is best-effort, errors go only to the log.
      // Database request: the dialog offers deny or open dashboard.
      if (url.pathname === "/db-request") {
        if (!body || typeof body.wanted !== "string") {
          return Response.json({ error: "missing wanted" }, { status: 400 });
        }
        const answer = await actions.askDbRequest(body as unknown as DbRequestReq);
        return answer ? Response.json(answer) : new Response(null, { status: 204 });
      }
      if (url.pathname === "/clicked") {
        try {
          const session = parseSession(body);
          if (session?.runtime === "chat" || session?.host === "mac") {
            actions.openThread(session.id);
          } else if (session) {
            if (!actions.focusWarp(session.repo)) actions.openWarpAttach(session.id);
          } else {
            actions.openDashboard();
          }
        } catch (e) { console.error("clicked handler failed:", (e as Error).message); }
        return new Response(null, { status: 204 });
      }
      return new Response(null, { status: 404 });
    },
  };
}
