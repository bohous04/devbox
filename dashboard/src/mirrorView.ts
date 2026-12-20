import type { MirrorInfo, MirrorSendError } from "../../shared/mirror";
import { ApiError } from "./api";

export type SessionRefusal = "session-ending" | "unknown-session" | "not-a-tmux-session";
export interface MirrorLock { code: MirrorSendError | SessionRefusal | "mac-offline"; message: string }

/** devd's session-level refusals (devd/src/mirrorApi.ts) come as bare codes: what they mean for the user. */
const SESSION_REFUSALS: Record<SessionRefusal, string> = {
  "session-ending": "This session is ending; nothing more can be sent to it.",
  "unknown-session": "devd no longer has this session.",
  "not-a-tmux-session": "This is no longer a terminal session; reload the page.",
};

/** The lock a refused send (404/409, a Mac session's 503 mac-offline) puts on the composer; null for any other failure,
 *  which the composer shows as its error. */
export function mirrorSendLock(e: unknown): MirrorLock | null {
  const offline = mirrorMacOffline(e);
  if (offline) return offline;
  if (!(e instanceof ApiError) || (e.status !== 409 && e.status !== 404)) return null;
  const b = (typeof e.body === "object" && e.body !== null ? e.body : {}) as { error?: unknown; message?: unknown };
  if (typeof b.error !== "string") return null;
  if (typeof b.message === "string") return { code: b.error as MirrorSendError, message: b.message };
  return Object.hasOwn(SESSION_REFUSALS, b.error) ? { code: b.error as SessionRefusal, message: SESSION_REFUSALS[b.error as SessionRefusal] } : null;
}

/** devd's 503 mac-offline (devd/src/mirrorApi.ts, the thread image upload): a Mac session's Mac does not answer (asleep,
 *  off the tailnet). The session is fine and nothing was typed, so it locks the composer with devd's reason ("the Mac is
 *  offline: <reason>") rather than failing the send. Other 503s (mac-unavailable) stay the composer's error. */
export function mirrorMacOffline(e: unknown): MirrorLock | null {
  if (!(e instanceof ApiError) || e.status !== 503) return null;
  const b = (typeof e.body === "object" && e.body !== null ? e.body : {}) as { error?: unknown; code?: unknown };
  return b.code === "mac-offline" && typeof b.error === "string" ? { code: "mac-offline", message: b.error } : null;
}

/** The mirror composer's props. What is typed goes into the pane: a live Claude's `/` commands (MirrorInfo.commands;
 *  devd takes a message that starts with one), no `@` files; images go as files (mirrorMessageText), also with nothing
 *  typed. devd's standing reason turns the empty field off and says it. */
export function mirrorComposerProps(info: MirrorInfo) {
  const fieldOff = mirrorFieldOff(info);
  // An older devd sends no commands.
  return { commands: info.commands ?? undefined, searchFiles: undefined, fieldOff, imagesAlone: true, placeholder: fieldOff ?? "Message the agent in the terminal" } as const;
}

const IMAGE_LEAD = "Attached image: ";
// shared/macHost.ts THREAD_IMAGE_NAME: devd serves no other name.
const UPLOAD_NAME = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.(png|jpg|webp|gif)$/;

/** The images a terminal message names (mirrorMessageText's "Attached image: …" lines, wherever the agent's transcript
 *  put them) and its text without those lines. Only a name devd gave an upload counts. */
export function mirrorImages(text: string): { text: string; paths: string[] } {
  const paths: string[] = [];
  const kept = text.split("\n").filter((line) => {
    if (!line.startsWith(IMAGE_LEAD)) return true;
    const path = line.slice(IMAGE_LEAD.length).trim();
    if (!UPLOAD_NAME.test(path.slice(path.lastIndexOf("/") + 1))) return true;
    paths.push(path);
    return false;
  });
  return { text: kept.join("\n").trim(), paths };
}

/** A tmux session's image, named in its message's text (devd/src/mirrorApi.ts). */
export function mirrorAttachmentUrl(sessionId: string, path: string): string {
  return `/api/sessions/${encodeURIComponent(sessionId)}/mirror/attachments/${encodeURIComponent(path.slice(path.lastIndexOf("/") + 1))}`;
}

export const AGENT_IMAGE_LIMIT = 6;
// An absolute path ending in an image's extension, not part of a URL or a longer word; at most 512 characters, so a long
// run of slashes cannot make the search slow.
const IMAGE_PATH = /(?<![\w/:.~-])(\/[^\s`'"()<>[\]{}*|]{1,512}\.(?:png|jpe?g|gif|webp))(?![\w/])/gi;
const IMAGE_FILE = /^\/.*\.(?:png|jpe?g|gif|webp)$/i;

/** The images an agent's answer names by absolute path (`/…/shot.png`) and the files a SendUserFile call sends that
 *  are images, in order, each once, at most AGENT_IMAGE_LIMIT. devd reads them where the agent runs (`/mirror/files`)
 *  and refuses any outside the session's folders. */
export function agentImages(text: string, tool?: string | null, input?: unknown): string[] {
  const files = tool === "SendUserFile" && typeof input === "object" && input !== null && Array.isArray((input as { files?: unknown }).files)
    ? ((input as { files: unknown[] }).files).filter((f): f is string => typeof f === "string" && IMAGE_FILE.test(f)) : [];
  const named = [...text.matchAll(IMAGE_PATH)].map((m) => m[1]!);
  return [...new Set([...files, ...named])].slice(0, AGENT_IMAGE_LIMIT);
}

/** An image a tmux session's agent names by path, read where it runs (devd/src/mirrorApi.ts). */
export function agentImageUrl(sessionId: string, path: string): string {
  return `/api/sessions/${encodeURIComponent(sessionId)}/mirror/files?${new URLSearchParams({ path })}`;
}

/** The text typed into the pane: the images, uploaded as a chat's are (a container path `/inbox/<id>/…` on the VPS, a path on the Mac for a Mac session),
 *  follow as their paths, one per line, for the agent to read. devd refuses a `/` command among other lines.
 *  Images alone are their paths, with no blank lines in front. */
export function mirrorMessageText(text: string, imagePaths: string[]): string {
  if (imagePaths.length === 0) return text;
  const lines = imagePaths.map((p) => `Attached image: ${p}`).join("\n");
  return text.trim() === "" ? lines : `${text}\n\n${lines}`;
}

/** A mirror send devd never answered (the network failed or dropped): it may have been typed into the pane. */
export const MIRROR_SEND_UNCONFIRMED = "The message may have reached the terminal — check it before sending again.";

/** The mirror composer's onSend: a refusal becomes the lock and keeps the text (`false`); a sent message clears it,
 *  and a command whose answer shows only in the terminal (devd's `terminal`) opens it. No answer at all is said as
 *  possibly sent, never retried. */
export async function sendToMirror(send: () => Promise<{ sent: boolean; terminal?: boolean }>, setLock: (lock: MirrorLock | null) => void, openTerminal: () => void): Promise<void | false> {
  try {
    const sent = await send();
    setLock(null);
    if (sent.terminal) openTerminal();
  } catch (e) {
    if (!(e instanceof ApiError)) throw new Error(MIRROR_SEND_UNCONFIRMED, { cause: e });
    const lock = mirrorSendLock(e);
    if (!lock) throw e;
    setLock(lock);
    return false;
  }
}

/** The one line above the composer, both with an Open terminal button: the agent waiting for an answer only the
 *  terminal can give, or why a message cannot go in now (the last refused send wins over devd's own reason). */
export function mirrorNotice(info: MirrorInfo, sendLock: MirrorLock | null): { kind: "prompt" | "lock"; text: string; dismissible: boolean } | null {
  if (info.terminalPrompt) return { kind: "prompt", text: info.terminalPrompt.text, dismissible: false };
  if (sendLock) return { kind: "lock", text: sendLock.message, dismissible: true };
  return info.sendBlock ? { kind: "lock", text: info.sendBlock.message, dismissible: false } : null;
}

/** Why the composer field is off while empty: only devd's standing reason. A refused send leaves the text in the
 *  field, so it can be sent again once the terminal is sorted out. */
export function mirrorFieldOff(info: MirrorInfo): string | undefined {
  return info.sendBlock?.message;
}

/** The Chat view of an agent the mirror cannot read yet (Codex, Grok, Antigravity). */
export function mirrorUnsupported(info: MirrorInfo): string | null {
  if (info.state !== "unsupported") return null;
  return info.sendBlock?.message ?? (info.agent ? `Chat view isn't supported for ${info.agent} yet.` : "Chat view isn't supported for this session yet.");
}
