import type { NotifyExtra } from "./agentEvents";
import type { MacConversationCheck, MacConversationFound, MacEndResult, MacInboxResult, MacListenerError, MacProject, MacProjectsList, MacSessionsList, MacStartRequest, MacStartResult, MacSwitchRequest, MacSwitchResult, MacTranscriptRequest, MacTypeRequest, MacTypeResult } from "../../shared/macHost";
import { httpError, permanentError, sendWithRetry } from "./sendRetry";
import { parseGrantDuration, type SshApprovalRow } from "./sshApprovals";

export interface SshApprovalAnswer {
  decision: "approve" | "deny";
  grantMinutes: number;
  grantPermanent?: true;
}

/** Ignore malformed answers, including ambiguous permanent/timed choices. */
function parseSshApprovalAnswer(body: unknown): SshApprovalAnswer | null {
  if (!body || typeof body !== "object" || Array.isArray(body)) return null;
  const decision = (body as Record<string, unknown>).decision;
  if (decision !== "approve" && decision !== "deny") return null;
  if (decision === "deny") return { decision, grantMinutes: 0 };
  const duration = parseGrantDuration(body);
  if (!duration) return null;
  return { decision, grantMinutes: duration.grantMinutes,
    ...(duration.grantPermanent ? { grantPermanent: true as const } : {}) };
}

/** An error answered by the listener's Mac routes: the HTTP status plus its `{error, code, files, accountId}` body.
 *  `status` makes sendWithRetry treat it like any other HTTP error (4xx is permanent). `accountId`: a switch-account
 *  error only, the account the session's record names when the error was answered. */
export class ListenerError extends Error {
  constructor(public status: number, message: string, public code?: string, public files?: string[], public accountId?: string) { super(message); }
}

export interface ClipboardResult { status: number; contentType: string | null; filename?: string; body: Uint8Array }

export interface ListenerClient {
  open(hostPath: string): Promise<void>;
  openUrl(url: string): Promise<void>;
  notify(title: string, message: string, extra?: NotifyExtra): void;
  clipboard(kind: string): Promise<ClipboardResult>;
  /** Tell the Mac to open 127.0.0.1:1455 for `ttlSec` and forward the proxy login's OAuth
   *  callback to this devd's relay (`/api/auth/proxy/relay`, port `relayPort`).
   *  The listener derives the host from the source address of this request. */
  proxyBridge(ttlSec: number, relayPort: number): Promise<void>;
  /** Shows a blocking dialog on the Mac and writes the decision straight via `decide`.
   *  Failed delivery is fail-closed: the request simply stays pending. */
  /** `shared` = the request came from a shared/tainted session — the dialog must say so. */
  sshApproval(row: SshApprovalRow & { shared?: boolean }, decide: (d: SshApprovalAnswer) => void): Promise<void>;
  dbRequest(row: { id: number; wanted: string; why: string; project: string | null; session: string | null; shared?: boolean }, decide: (d: { decision: "deny" }) => void): Promise<void>;
  // Local-Mac sessions. Every method throws ListenerError for an HTTP error answer and a permanent
  // error when the listener is not configured; none of them swallows anything.
  macProjects(): Promise<MacProjectsList>;
  macCreateProject(name: string): Promise<MacProject>;
  macClone(repo: string, cloneUrl: string): Promise<{ path: string; cloned: boolean }>;
  macStart(req: MacStartRequest): Promise<MacStartResult>;
  macSessions(): Promise<MacSessionsList>;
  macEnd(id: string, o: { force: boolean; keepWorktree: boolean }): Promise<MacEndResult>;
  macChanges(id: string): Promise<string[] | null>;
  macCopyModeCancel(id: string, name: string): Promise<void>;
  /** The pane probe's answer as the listener gives it; the mirror validates the shape. */
  macPane(id: string): Promise<unknown>;
  /** One chunk of a conversation's transcript, as the listener gives it; the mirror validates the shape. */
  macTranscript(req: MacTranscriptRequest): Promise<unknown>;
  macType(id: string, req: MacTypeRequest): Promise<MacTypeResult>;
  macInboxImage(id: string, name: string, bytes: Uint8Array): Promise<MacInboxResult>;
  /** An image the session's agent names by path, read from the session's folders on the Mac (MacSessionHost.agentImage). */
  macAgentImage(id: string, path: string): Promise<{ type: string; bytes: Uint8Array }>;
  /** Moves a Claude session to another pool account in its pane; answers once Claude is back on its conversation. */
  macSwitchAccount(id: string, req: MacSwitchRequest): Promise<MacSwitchResult>;
  /** Whether the Mac still has a conversation to resume, as the listener answers it. */
  macConversationCheck(req: MacConversationCheck): Promise<MacConversationFound>;
  /** WebSocket target for the session's tmux pane; null when the listener is not configured. */
  macPty(id: string, name: string, cols: number, rows: number): { url: string; headers: Record<string, string> } | null;
}

export function createListenerClient(url: string | undefined, token: string | undefined, timeoutMs = 3000): ListenerClient {
  const base = url?.replace(/\/+$/, "");
  const post = async (path: string, body: unknown, tmo = timeoutMs): Promise<void> => {
    // Missing configuration and 4xx are both marked as PERMANENT — retrying them is pointless
    // and notify would keep bringing them back into the log for eight minutes (see sendRetry.ts).
    if (!base || !token) throw permanentError("listener is not configured (DEVD_LISTENER_URL / secrets.listenerToken)");
    const res = await fetch(`${base}${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(tmo),
    });
    if (!res.ok) {
      // Keep the listener's own explanation (e.g. "SMB share not mounted") — "listener returned 404"
      // alone sends the user hunting in the wrong place.
      const detail = await res.json().then((b) => (b as { error?: unknown }).error).catch(() => undefined);
      throw httpError(res.status, `listener returned ${res.status}${typeof detail === "string" && detail ? `: ${detail.slice(0, 300)}` : ""}`);
    }
  };
  // The Mac routes answer JSON errors `{error, code, files?}`. Kept apart from `post` so open/openUrl/
  // notify keep their error type and sendWithRetry's classification.
  const unconfigured = () => permanentError("listener is not configured (DEVD_LISTENER_URL / secrets.listenerToken)");
  const call = async <T>(method: "GET" | "POST", path: string, body: unknown, tmo: number): Promise<T> => {
    // Before any await: the call rejects at once, as it did before `answer` was split out of it.
    if (!base || !token) throw unconfigured();
    const res = await answer(method, path, body, tmo);
    return res.status === 204 ? undefined as T : await res.json() as T;
  };
  const answer = async (method: "GET" | "POST", path: string, body: unknown, tmo: number): Promise<Response> => {
    if (!base || !token) throw unconfigured();
    const res = await fetch(`${base}${path}`, {
      method,
      headers: { authorization: `Bearer ${token}`, ...(body === undefined ? {} : { "content-type": body instanceof Uint8Array ? "application/octet-stream" : "application/json" }) },
      ...(body === undefined ? {} : { body: body instanceof Uint8Array ? new Blob([new Uint8Array(body)]) : JSON.stringify(body) }),
      signal: AbortSignal.timeout(tmo),
    });
    if (!res.ok) {
      const b = await res.json().catch(() => null) as Partial<MacListenerError> | null;
      throw new ListenerError(res.status, typeof b?.error === "string" && b.error ? b.error : `listener returned ${res.status}`,
        typeof b?.code === "string" ? b.code : undefined, Array.isArray(b?.files) ? b.files : undefined,
        typeof b?.accountId === "string" ? b.accountId : undefined);
    }
    return res;
  };
  return {
    macProjects: () => call("GET", "/projects", undefined, timeoutMs),
    macCreateProject: (name) => call("POST", "/projects", { name }, 30_000),
    macClone: (repo, cloneUrl) => call("POST", "/projects/clone", { repo, cloneUrl }, 900_000),
    macStart: (req) => call("POST", "/sessions", req, 120_000),
    macSessions: () => call("GET", "/sessions", undefined, 5_000),
    macEnd: (id, o) => call("POST", `/sessions/${encodeURIComponent(id)}/end`, o, 60_000),
    macChanges: async (id) => (await call<{ files: string[] | null }>("GET", `/sessions/${encodeURIComponent(id)}/changes`, undefined, 15_000)).files,
    macCopyModeCancel: (id, name) => call("POST", `/sessions/${encodeURIComponent(id)}/copy-mode-cancel`, { name }, timeoutMs),
    macPane: (id) => call("GET", `/sessions/${encodeURIComponent(id)}/pane`, undefined, 12_000),
    macTranscript: (req) => call("POST", "/transcripts/read", req, 15_000),
    macType: (id, req) => call("POST", `/sessions/${encodeURIComponent(id)}/type`, req, 17_000),
    macInboxImage: (id, name, bytes) => call("POST", `/sessions/${encodeURIComponent(id)}/inbox/${encodeURIComponent(name)}`, bytes, 30_000),
    async macAgentImage(id, path) {
      const res = await answer("GET", `/sessions/${encodeURIComponent(id)}/image?${new URLSearchParams({ path })}`, undefined, 15_000);
      return { type: res.headers.get("content-type") ?? "", bytes: new Uint8Array(await res.arrayBuffer()) };
    },
    // The listener's switch ends within a few seconds of its 120 s budget; a shorter wait would report the Mac offline
    // while Claude is relaunched. One attempt: a repeat would /exit the conversation the first one just resumed.
    macSwitchAccount: (id, req) => call("POST", `/sessions/${encodeURIComponent(id)}/switch-account`, req, 150_000),
    macConversationCheck: (req) => call("POST", "/conversations/check", req, 10_000),
    macPty(id, name, cols, rows) {
      if (!base || !token) return null;
      const q = new URLSearchParams({ name, cols: String(cols), rows: String(rows) });
      return { url: `${base.replace(/^http/, "ws")}/sessions/${encodeURIComponent(id)}/pty?${q}`, headers: { authorization: `Bearer ${token}` } };
    },
    // /open blocks the listener for the duration of `open` on the Mac (spawnSync) — an app cold launch
    // easily takes 3–10 s, so we give a longer cap than notify (otherwise a spurious 502 even though the
    // file opens; see DEVBOX-10).
    open: (hostPath) => post("/open", { path: hostPath }, 12_000),
    // the same longer cap as /open — browser cold launch on the Mac
    openUrl: (url) => post("/open-url", { url }, 12_000),
    proxyBridge: (ttlSec, relayPort) => post("/proxy-bridge", { ttlSec, relayPort }),
    // The only path in this client that nobody waits for and nobody requests
    // again — that is why it is the only one that retries. `open`/`clipboard` have a person behind them
    // who will press it again; a dropped notification never comes back (see sendRetry.ts).
    notify(title, message, extra) {
      void sendWithRetry("listener notify", () => post("/notify", {
        title, message,
        ...(extra?.sound ? { sound: true } : {}),
        ...(extra?.session ? { session: extra.session } : {}),
      }));
    },
    async sshApproval(row, decide) {
      if (!base || !token) return;                       // Mac not configured → other surfaces
      try {
        const res = await fetch(`${base}/ssh-approval`, {
          method: "POST",
          headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
          body: JSON.stringify({
            id: row.id, title: row.title, why: row.why, target: row.target, server: row.server,
            cwd: row.cwd, project: row.project, repo: row.repo,
            ...(row.shared ? { shared: true } : {}),
          }),
          // The dialog closes itself after 85 s — the HTTP cap is just a hair longer.
          signal: AbortSignal.timeout(90_000),
        });
        if (res.status === 200) {
          const ans = parseSshApprovalAnswer(await res.json().catch(() => null));
          if (ans) decide(ans);
        }
      } catch { /* Mac unreachable → decided from the phone or the dashboard */ }
    },
    async dbRequest(row, decide) {
      if (!base || !token) return;                       // Mac not configured → dashboard
      try {
        const res = await fetch(`${base}/db-request`, {
          method: "POST",
          headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
          body: JSON.stringify(row),
          signal: AbortSignal.timeout(90_000),
        });
        if (res.status !== 200) return;
        const ans = (await res.json().catch(() => null)) as { decision?: string } | null;
        // Only a denial changes anything; the Mac handles "Open" itself by opening the dashboard.
        if (ans?.decision === "deny") decide({ decision: "deny" });
      } catch { /* Mac unreachable → decided in the dashboard */ }
    },
    async clipboard(kind) {
      if (!base || !token) throw new Error("listener is not configured (DEVD_LISTENER_URL / secrets.listenerToken)");
      // A large PNG (fullscreen Retina) needs more than the 3 s notify/open budget;
      // the file also travels over the tailnet, so it has its own more generous cap.
      const tmo = kind === "file" ? 60_000 : Math.max(timeoutMs, 12_000);
      const res = await fetch(`${base}/clipboard/${kind}`, {
        headers: { authorization: `Bearer ${token}` },
        signal: AbortSignal.timeout(tmo),
      });
      const fn = res.headers.get("x-devbox-filename");
      return {
        status: res.status,
        contentType: res.headers.get("content-type"),
        filename: fn ? decodeURIComponent(fn) : undefined,
        body: new Uint8Array(await res.arrayBuffer()),
      };
    },
  };
}
