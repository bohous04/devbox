import { expect, test } from "bun:test";
import type { MirrorInfo } from "../../shared/mirror";
import { ApiError } from "./api";
import { activeTrigger, offeredTrigger } from "./composerTrigger";
import { AGENT_IMAGE_LIMIT, agentImages, agentImageUrl, MIRROR_SEND_UNCONFIRMED, mirrorAttachmentUrl, mirrorComposerProps, mirrorImages, mirrorFieldOff, mirrorMacOffline, mirrorMessageText, mirrorNotice, mirrorSendLock, mirrorUnsupported, sendToMirror, type MirrorLock } from "./mirrorView";
import { streamUrl } from "./useEventStream";

const live: MirrorInfo = { state: "live", agent: "Claude Code", conversationId: "c", activity: "idle", terminalPrompt: null, sendBlock: null, queued: [], commands: null, goal: null };

test("a refused send becomes the composer's lock; other failures stay errors", () => {
  const draft = new ApiError("terminal-has-draft", 409, { error: "terminal-has-draft", message: "Text is already typed." });
  expect(mirrorSendLock(draft)).toEqual({ code: "terminal-has-draft", message: "Text is already typed." });
  expect(mirrorSendLock(new ApiError("Commands can't be sent", 400, { error: "Commands can't be sent" }))).toBeNull();
  expect(mirrorSendLock(new ApiError("session-ending", 409, { error: "session-ending" }))).toEqual({ code: "session-ending", message: "This session is ending; nothing more can be sent to it." });
  expect(mirrorSendLock(new ApiError("unknown-session", 404, { error: "unknown-session" }))).toEqual({ code: "unknown-session", message: "devd no longer has this session." });
  expect(mirrorSendLock(new ApiError("not-a-tmux-session", 409, { error: "not-a-tmux-session" }))).toEqual({ code: "not-a-tmux-session", message: "This is no longer a terminal session; reload the page." });
  expect(mirrorSendLock(new ApiError("something-new", 409, { error: "something-new" }))).toBeNull();
  expect(mirrorSendLock(new Error("network"))).toBeNull();
});

test("an offline Mac (503 mac-offline) locks the composer with devd's reason; another 503 stays an error", () => {
  const offline = new ApiError("the Mac is offline: asleep", 503, { error: "the Mac is offline: asleep", code: "mac-offline" });
  expect(mirrorSendLock(offline)).toEqual({ code: "mac-offline", message: "the Mac is offline: asleep" });
  expect(mirrorMacOffline(offline)).toEqual({ code: "mac-offline", message: "the Mac is offline: asleep" });
  const locked = new ApiError("Mac sessions are not configured: set DEVD_MAC_URL", 503, { error: "Mac sessions are not configured: set DEVD_MAC_URL", code: "mac-unavailable" });
  expect(mirrorSendLock(locked)).toBeNull();
  expect(mirrorMacOffline(new ApiError("terminal-has-draft", 409, { error: "terminal-has-draft", message: "Text is already typed." }))).toBeNull();
  expect(mirrorMacOffline(new Error("network"))).toBeNull();
});

test("the line above the composer: the terminal's question first, then the refused send, then devd's reason", () => {
  expect(mirrorNotice(live, null)).toBeNull();
  const exited: MirrorInfo = { ...live, state: "agent-exited", sendBlock: { code: "agent-not-running", message: "No agent runs." } };
  expect(mirrorNotice(exited, null)).toEqual({ kind: "lock", text: "No agent runs.", dismissible: false });
  expect(mirrorNotice(live, { code: "terminal-has-draft", message: "Draft." })).toEqual({ kind: "lock", text: "Draft.", dismissible: true });
  const waiting: MirrorInfo = { ...live, activity: "waiting", terminalPrompt: { text: "Which file?" }, sendBlock: { code: "agent-waiting-in-terminal", message: "Answer it there." } };
  expect(mirrorNotice(waiting, { code: "terminal-has-draft", message: "Draft." })).toEqual({ kind: "prompt", text: "Which file?", dismissible: false });
});

test("only devd's standing reason turns the field off; a refused send keeps the text editable", () => {
  expect(mirrorFieldOff(live)).toBeUndefined();
  expect(mirrorFieldOff({ ...live, sendBlock: { code: "agent-not-running", message: "No agent runs." } })).toBe("No agent runs.");
});

test("a Codex conversation is read-only: the composer shows devd's lock with Open terminal and stays off", () => {
  const codex: MirrorInfo = { ...live, agent: "Codex", sendBlock: { code: "codex-send-unsupported", message: "Sending from chat isn't available for Codex yet; reply in the terminal." } };
  expect(mirrorNotice(codex, null)).toEqual({ kind: "lock", text: "Sending from chat isn't available for Codex yet; reply in the terminal.", dismissible: false });
  expect(mirrorFieldOff(codex)).toBe("Sending from chat isn't available for Codex yet; reply in the terminal.");
  expect(mirrorUnsupported(codex)).toBeNull();
});

test("an agent the mirror cannot read says so by name", () => {
  expect(mirrorUnsupported(live)).toBeNull();
  const codex: MirrorInfo = { ...live, state: "unsupported", agent: "Codex", sendBlock: { code: "unsupported-agent", message: "Chat view isn't supported for Codex yet." } };
  expect(mirrorUnsupported(codex)).toBe("Chat view isn't supported for Codex yet.");
  expect(mirrorUnsupported({ ...codex, sendBlock: null })).toBe("Chat view isn't supported for Codex yet.");
});

test("a refused send locks the composer and keeps the text; a sent one clears the lock; other failures throw", async () => {
  const locks: (MirrorLock | null)[] = [];
  const draft = new ApiError("terminal-has-draft", 409, { error: "terminal-has-draft", message: "Text is already typed." });
  let opened = 0;
  const open = () => { opened += 1; };
  expect(await sendToMirror(() => Promise.reject(draft), (l) => locks.push(l), open)).toBe(false);
  expect(await sendToMirror(() => Promise.resolve({ sent: true }), (l) => locks.push(l), open)).toBeUndefined();
  expect(locks).toEqual([{ code: "terminal-has-draft", message: "Text is already typed." }, null]);
  // A command whose answer shows only in the terminal (/status) opens it; nothing else does.
  expect(opened).toBe(0);
  expect(await sendToMirror(() => Promise.resolve({ sent: true, terminal: true }), () => {}, open)).toBeUndefined();
  expect(opened).toBe(1);
  const bad = new ApiError("Commands can't be sent", 400, { error: "Commands can't be sent" });
  await expect(sendToMirror(() => Promise.reject(bad), (l) => locks.push(l), open)).rejects.toBe(bad);
  expect(locks).toHaveLength(2);
});

test("a tmux session streams its mirror; a chat session the shared stream", () => {
  expect(streamUrl(undefined, false, undefined)).toBe("/api/stream");
  expect(streamUrl("dev-a b", false, 7)).toBe("/api/stream?session=dev-a+b&afterSeq=7");
  expect(streamUrl("dev-a b", true, 7)).toBe("/api/sessions/dev-a%20b/mirror/stream?afterSeq=7");
  expect(streamUrl("dev-a", true, undefined)).toBe("/api/sessions/dev-a/mirror/stream");
  expect(streamUrl(undefined, true, undefined)).toBe("/api/stream");
});

test("the mirror composer opens a live Claude's / menu, no @ menu, takes images; its placeholder is devd's reason when sending is off", () => {
  const withCommands = mirrorComposerProps({ ...live, commands: [{ name: "review" }] });
  const slash = activeTrigger("/rev", 4);
  expect(offeredTrigger(slash, withCommands)).toEqual(slash);
  const props = mirrorComposerProps(live);
  for (const text of ["/", "/rev", "look at @src", "@"]) {
    const found = activeTrigger(text, text.length);
    expect(found).not.toBeNull();
    expect(offeredTrigger(found, props)).toBeNull();
    // The same word in a chat session's composer does open its menu.
    expect(offeredTrigger(found, { commands: [{ name: "review" }], searchFiles: async () => ({ files: [] }) })).toEqual(found);
  }
  expect("imagesOff" in props).toBe(false);
  expect(props.imagesAlone).toBe(true);
  expect(props.placeholder).toBe("Message the agent in the terminal");
  const codex = mirrorComposerProps({ ...live, agent: "Codex", sendBlock: { code: "codex-send-unsupported", message: "Read-only." } });
  expect([codex.fieldOff, codex.placeholder]).toEqual(["Read-only.", "Read-only."]);
});

test("images reach the terminal's agent as their container paths after the text, no line starting with /", () => {
  expect(mirrorMessageText("hi", [])).toBe("hi");
  const text = mirrorMessageText("look\nhere", ["/inbox/s/a.png", "/inbox/s/b.jpg"]);
  expect(text).toBe("look\nhere\n\nAttached image: /inbox/s/a.png\nAttached image: /inbox/s/b.jpg");
  // devd refuses a command at the start of any line.
  expect(text.split("\n").some((l) => l.startsWith("/"))).toBe(false);
  // Images alone are a message: their paths, with no blank lines in front.
  expect(mirrorMessageText("", ["/inbox/s/a.png", "/inbox/s/b.jpg"])).toBe("Attached image: /inbox/s/a.png\nAttached image: /inbox/s/b.jpg");
  expect(mirrorMessageText(" \n", ["/inbox/s/a.png"])).toBe("Attached image: /inbox/s/a.png");
});

test("a mirror send with no answer (network failure) may have reached the terminal: said so, no lock", async () => {
  const locks: (MirrorLock | null)[] = [];
  await expect(sendToMirror(() => Promise.reject(new TypeError("Failed to fetch")), (l) => locks.push(l), () => {})).rejects.toThrow(MIRROR_SEND_UNCONFIRMED);
  expect(locks).toEqual([]);
});

test("a message's images are its Attached image lines that name an upload, wherever they are", () => {
  const a = "/Users/me/.devbox/sessions/dev-mac-x/inbox/37b17d5c-0fb8-4187-b0ae-f8b4d7f20ff2.png";
  const b = "/inbox/s/73287655-6041-4d50-b142-10769595ae7c.jpg";
  expect(mirrorImages(`look\n\nAttached image: ${a}\nAttached image: ${b}\nafter`)).toEqual({ text: "look\n\nafter", paths: [a, b] });
  const other = "Attached image: /tmp/shot.png\nAttached image: /inbox/s/73287655-6041-4D50-B142-10769595AE7C.png";
  expect(mirrorImages(other)).toEqual({ text: other, paths: [] });
  expect(mirrorAttachmentUrl("dev-mac-x", a)).toBe("/api/sessions/dev-mac-x/mirror/attachments/37b17d5c-0fb8-4187-b0ae-f8b4d7f20ff2.png");
});

test("the agent's images: absolute image paths in its answer (not in a URL), then a SendUserFile call's image files, each once, at most six", () => {
  const text = "Saved `/workspace/shots/a.png` and /tmp/claude-1000/-workspace/s/b.JPG.\nSee https://x.dev/c.png, docs/d.png and /workspace/shots/a.png again; /etc/notes.txt";
  expect(agentImages(text)).toEqual(["/workspace/shots/a.png", "/tmp/claude-1000/-workspace/s/b.JPG"]);
  const input = { files: ["/w/report.pdf", "/w/r.png.pdf", "/w/e.webp", "/w/my shot.png", "rel.png"], caption: "x" };
  expect(agentImages("", "SendUserFile", input)).toEqual(["/w/e.webp", "/w/my shot.png"]);
  // A long run of slashes stays quick (the path's length is bounded).
  const t0 = performance.now();
  agentImages(",/a".repeat(40_000));
  expect(performance.now() - t0).toBeLessThan(200);
  expect(agentImages("", "Bash", input)).toEqual([]);
  expect(agentImages(Array.from({ length: 9 }, (_, i) => `/w/${i}.png`).join(" "))).toHaveLength(AGENT_IMAGE_LIMIT);
  expect(agentImageUrl("dev-a b", "/w/my shot.png")).toBe("/api/sessions/dev-a%20b/mirror/files?path=%2Fw%2Fmy+shot.png");
});
