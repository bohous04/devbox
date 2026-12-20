import { afterEach, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Hono } from "hono";
import type { MacTypeResult } from "../../shared/macHost";
import type { MirrorInfo, MirrorResponse } from "../../shared/mirror";
import type { ThreadItem } from "../../shared/thread";
import { CODEX_CHUNK_BYTES, CODEX_LINE_CAP } from "../src/codexMirror";
import { EventBus } from "../src/eventBus";
import { ListenerError } from "../src/listener";
import { MacOfflineError } from "../src/macHost";
import { registerMirrorRoutes } from "../src/mirrorApi";
import { AGENT_RUNTIMES } from "../src/agents";
import { CLAUDE_MENU_COMMANDS, CODEX_TICK_CHUNKS, LINE_CAP, SEEN_TIMEOUT_MS, SEND_MESSAGES, TranscriptMirror } from "../src/transcriptMirror";
import { ACCOUNT, cleanupMacs, MAC, setupMac, VPS } from "./helpers/fakeMac";

afterEach(cleanupMacs);

const FIXTURE = join(import.meta.dir, "../../shared/fixtures/mirror/claude-transcript.jsonl");
const fixtureLines = () => readFileSync(FIXTURE, "utf8").split("\n").filter((l) => l.trim() !== "");
const SID = "11111111-2222-4333-8444-555555555555";
const TID = "01aaaaaa-0000-7000-8000-000000000001";
const CODEX_TITLE = "work | 01aaaaaa-0000-7000-8000-00000...";

const brief = (i: ThreadItem) =>
  i.kind === "tool" ? `tool ${i.tool} ${i.status}${i.isError ? " error" : ""}: ${i.output ?? ""}` : `${i.kind}: ${i.text}`;
const userLine = (uuid: string, text: string) => JSON.stringify({ type: "user", uuid, origin: { kind: "human" }, message: { content: text } });
const ev = (payload: Record<string, unknown>) => JSON.stringify({ timestamp: "2026-01-01T00:01:00Z", type: "event_msg", payload });
const codexUser = (id: string, text: string) => ev({ type: "item_completed", item: { type: "UserMessage", id, content: [{ type: "text", text }] } });

type T = ReturnType<typeof setupMac>;
const items = (t: T) => t.mirror.store(MAC.id).snapshot().items.map(brief);
const transcriptCalls = (t: T) => t.mac.calls.filter((c) => c[0] === "transcript");

test("a Mac session's Claude transcript is mirrored through the listener and gives the same items as on the VPS", async () => {
  const t = setupMac({ sid: SID, status: "idle" });
  t.write(SID, fixtureLines());
  await t.mirror.refresh(MAC.id);
  expect(t.mirror.info(MAC.id)).toEqual({ state: "live", agent: "Claude Code", conversationId: SID, activity: "idle", terminalPrompt: null, sendBlock: null, queued: [],
    commands: CLAUDE_MENU_COMMANDS, goal: null });
  const shown = items(t);
  expect(shown.slice(0, 4)).toEqual(["notice: Ran /model", "notice: Set model to test", "user: List the files in the repository", "assistant: I'll list them."]);
  expect(shown).toContain("user: What is in this screenshot?\n[image]"); // previews stay "[image]"
  expect(t.mac.calls[0]).toEqual(["pane", MAC.id]);
  expect(t.mac.calls[1]).toMatchObject(["transcript", { agent: "claude", conversationId: SID, budget: CODEX_CHUNK_BYTES, lineCap: LINE_CAP }]);
  expect(t.mirror.store(MAC.id).snapshot({ limit: 0 }).native).toMatchObject({ harness: "claude", nativeThreadId: SID });
});

test("appended lines follow from the cursor without duplicates; a rewritten transcript is read again with its notice", async () => {
  const t = setupMac({ sid: SID, status: "busy" });
  t.write(SID, fixtureLines());
  await t.mirror.refresh(MAC.id);
  const before = items(t);
  await t.mirror.refresh(MAC.id);
  expect(items(t)).toEqual(before);
  t.write(SID, [userLine("n1", "One more"), userLine("n2", "And another")]);
  await t.mirror.refresh(MAC.id);
  expect(items(t)).toEqual([...before, "user: One more", "user: And another"]);
  // The second read continued where the first stopped.
  expect((transcriptCalls(t).at(-1)![1] as { cursor: { offset: number } }).cursor.offset).toBeGreaterThan(0);
  t.rewrite(SID, [userLine("r1", "Rewritten")]);
  await t.mirror.refresh(MAC.id);
  expect(items(t).slice(-2)).toEqual(["notice: The transcript was rewritten; it is read again from the start", "user: Rewritten"]);
});

test("after an account switch the Chat view follows the same conversation from its cursor, without a rewritten notice", async () => {
  const t = setupMac({ sid: SID, status: "idle" });
  t.write(SID, fixtureLines());
  await t.mirror.refresh(MAC.id);
  const before = items(t);
  // The switch relaunched Claude in the same pane: another process, the same conversation and transcript.
  t.pane = { sid: SID, status: "idle", pid: 30 };
  t.write(SID, [userLine("s1", "After the switch")]);
  await t.mirror.refresh(MAC.id);
  expect(items(t)).toEqual([...before, "user: After the switch"]);
  expect(items(t).filter((i) => i.includes("rewritten"))).toEqual([]);
  expect(t.mirror.info(MAC.id)).toMatchObject({ state: "live", conversationId: SID });
});

test("an idle agent closes a turn whose end entry never came, as on the VPS", async () => {
  const t = setupMac({ sid: SID, status: "busy" });
  t.write(SID, [userLine("u1", "Work")]);
  await t.mirror.refresh(MAC.id);
  expect(t.mirror.store(MAC.id).snapshot().runs.map((r) => r.status)).toEqual(["running"]);
  t.pane.status = "idle";
  await t.mirror.refresh(MAC.id);
  expect(t.mirror.store(MAC.id).snapshot().runs.map((r) => r.status)).toEqual(["completed"]);
});

test("a conversation with no transcript yet reads nothing and announces the conversation", async () => {
  const t = setupMac({ sid: SID, status: "idle" });
  await t.mirror.refresh(MAC.id);
  expect(t.mirror.info(MAC.id)).toMatchObject({ state: "live", conversationId: SID });
  expect(items(t)).toEqual([]);
  expect(t.mirror.store(MAC.id).snapshot({ limit: 0 }).native).toMatchObject({ nativeThreadId: SID });
});

test("a Mac that does not answer keeps the stored transcript and locks the composer with the reason", async () => {
  const t = setupMac({ sid: SID, status: "idle" });
  t.write(SID, fixtureLines());
  await t.mirror.refresh(MAC.id);
  const before = t.mirror.store(MAC.id).snapshot().items.length;
  t.mac.fail = new MacOfflineError("connect timed out");
  await t.mirror.refresh(MAC.id);
  expect(t.mirror.info(MAC.id)).toEqual({ state: "no-pane", agent: null, conversationId: null, activity: null, terminalPrompt: null,
    sendBlock: { code: "agent-not-running", message: "the Mac is offline: connect timed out" }, queued: [], commands: null, goal: null });
  expect(t.mirror.store(MAC.id).snapshot().items.length).toBe(before);
  t.mac.fail = null;
  t.write(SID, [userLine("n1", "Back online")]);
  await t.mirror.refresh(MAC.id);
  expect(t.mirror.info(MAC.id)).toMatchObject({ state: "live", sendBlock: null });
  expect(t.mirror.store(MAC.id).snapshot().items.length).toBe(before + 1);
});

test("an unreadable pane probe answer and an unconfigured Mac lock the composer with their reasons", async () => {
  const t = setupMac({ sid: SID });
  t.mac.locate = () => ({ pane: { pid: "20" }, procs: [] });
  await t.mirror.refresh(MAC.id);
  expect(t.mirror.info(MAC.id)).toMatchObject({ state: "no-pane", sendBlock: { code: "agent-not-running", message: "the Mac's pane probe gave an unreadable answer" } });
  // A Codex home that is no account id is not read either.
  t.mac.locate = () => ({ pane: { pid: 10, inMode: false, title: CODEX_TITLE }, procs: [[10, 1, "zsh", "s"], [20, 10, "codex", "s"]], claude: {}, codex: { "20": { home: "../acc1", open: [TID] } } });
  t.hook(TID);
  await t.mirror.refresh(MAC.id);
  expect(t.mirror.info(MAC.id)).toMatchObject({ state: "unresolved", agent: "Codex" });
  expect(transcriptCalls(t)).toEqual([]);

  const bare = new TranscriptMirror({ db: t.db, root: t.root, bus: new EventBus(), exec: async () => { throw new Error("no docker"); },
    containerState: async () => { throw new Error("no docker"); }, isEnding: () => false, live: () => null });
  await bare.refresh(MAC.id);
  expect(bare.info(MAC.id)).toMatchObject({ state: "no-pane", sendBlock: { code: "agent-not-running", message: "Mac sessions are not configured: set DEVD_MAC_URL" } });
  bare.release(MAC.id);
});

test("a session file the probe did not trust leaves the conversation unresolved and reads nothing", async () => {
  const t = setupMac({});
  await t.mirror.refresh(MAC.id);
  expect(t.mirror.info(MAC.id)).toMatchObject({ state: "unresolved", sendBlock: { code: "conversation-unknown" } });
  expect(transcriptCalls(t)).toEqual([]);
});

test.skipIf(!Bun.which("python3"))("a Mac Codex pane reads its rollout by account id and announces that account", async () => {
  const t = setupMac({ title: CODEX_TITLE, codex: { home: ACCOUNT, open: [TID] } });
  t.writeRollout(ACCOUNT, TID, [ev({ type: "task_started", turn_id: "a1" }), codexUser("u1", "List the files"), ev({ type: "task_complete", turn_id: "a1" })]);
  t.hook(TID);
  await t.mirror.refresh(MAC.id);
  expect(transcriptCalls(t)[0]![1]).toMatchObject({ agent: "codex", accountId: ACCOUNT, conversationId: TID, budget: CODEX_CHUNK_BYTES, lineCap: CODEX_LINE_CAP });
  expect(t.mirror.info(MAC.id)).toMatchObject({ state: "live", agent: "Codex", conversationId: TID, activity: "idle", sendBlock: null });
  expect(items(t)).toEqual(["user: List the files"]);
  expect(t.mirror.store(MAC.id).snapshot({ limit: 0 }).native).toMatchObject({ harness: "codex", nativeThreadId: TID, account: ACCOUNT });
});

test.skipIf(!Bun.which("python3"))("a Codex thread only an earlier session with the same id had hooks for is not this pane's conversation", async () => {
  const t = setupMac({ title: CODEX_TITLE, codex: { home: ACCOUNT, open: [TID] } });
  t.writeRollout(ACCOUNT, TID, [ev({ type: "task_started", turn_id: "a1" }), codexUser("u1", "List the files"), ev({ type: "task_complete", turn_id: "a1" })]);
  const started = t.startedNow();
  t.hook(TID, "user_prompt_submit", started - 60_000);
  await t.mirror.refresh(MAC.id);
  expect(t.mirror.info(MAC.id)).toMatchObject({ state: "unresolved", conversationId: null });
  expect(transcriptCalls(t)).toEqual([]);
  // This session's own prompt names it.
  t.hook(TID);
  await t.mirror.refresh(MAC.id);
  expect(t.mirror.info(MAC.id)).toMatchObject({ state: "live", conversationId: TID });
  expect(items(t)).toEqual(["user: List the files"]);
});

test.skipIf(!Bun.which("python3"))("a Codex account whose profile is gone: the cursor drops it once and reads on; the pane's own missing profile is no loop", async () => {
  const lines = [ev({ type: "task_started", turn_id: "a1" }), codexUser("u1", "List the files"), ev({ type: "task_complete", turn_id: "a1" })];
  const t = setupMac({ title: CODEX_TITLE, codex: { home: ACCOUNT, open: [TID] } });
  t.writeRollout(ACCOUNT, TID, lines);
  t.hook(TID);
  await t.mirror.refresh(MAC.id);
  // The thread now runs on acc2 (switched), and acc1 left the pool: the listener refuses the cursor's home.
  t.writeRollout("acc2", TID, lines);
  t.removeProfile(ACCOUNT);
  t.pane.codex = { home: "acc2", open: [TID] };
  const asked = transcriptCalls(t).length;
  await t.mirror.refresh(MAC.id);
  const retried = transcriptCalls(t).slice(asked).map((c) => (c[1] as { cursor: { home?: string } }).cursor.home);
  expect(retried).toEqual([ACCOUNT, undefined]);
  expect(t.logs.some((l) => l.includes("Codex account acc1 has no profile on this Mac"))).toBe(true);
  expect(items(t)).toEqual(["user: List the files"]);
  expect(t.mirror.store(MAC.id).snapshot({ limit: 0 }).native).toMatchObject({ nativeThreadId: TID, account: "acc2" });
  // The pane's own account gone too: one refused read per refresh, the reason logged.
  t.removeProfile("acc2");
  for (const _ of [1, 2]) {
    const n = transcriptCalls(t).length;
    await t.mirror.refresh(MAC.id);
    expect(transcriptCalls(t).length).toBe(n + 1);
  }
  expect(t.logs.at(-1)).toBe(`mirror ${MAC.id}: the Codex rollout could not be read: Codex account acc2 has no profile on this Mac`);
  expect(t.mirror.info(MAC.id)).toMatchObject({ state: "unresolved" });
});

test.skipIf(!Bun.which("python3"))("a mirror released while the listener refuses the cursor's account leaves the stored cursor alone", async () => {
  const t = setupMac({ title: CODEX_TITLE, codex: { home: ACCOUNT, open: [TID] } });
  t.writeRollout(ACCOUNT, TID, [codexUser("u1", "List the files")]);
  t.hook(TID);
  await t.mirror.refresh(MAC.id);
  t.pane.codex = { home: "acc2", open: [TID] };
  const asked = transcriptCalls(t).length;
  t.mac.transcriptAnswer = () => {
    t.mirror.release(MAC.id); // the session stopped while the request was out
    throw new ListenerError(404, "Codex account acc1 has no profile on this Mac", "no-profile");
  };
  await t.mirror.refresh(MAC.id);
  expect(transcriptCalls(t).length).toBe(asked + 1);
  expect(t.logs.filter((l) => l.includes("refresh failed"))).toEqual([]);
  expect(JSON.parse(t.mirror.store(MAC.id).mirrorCursor()!).home).toBe(ACCOUNT);
});

test("a Codex chunk the listener sends malformed is a failed read with its reason, not a missing rollout", async () => {
  const t = setupMac({ title: CODEX_TITLE, codex: { home: ACCOUNT, open: [TID] } });
  t.hook(TID);
  t.mac.transcriptAnswer = () => ({ id: TID });
  expect(await t.mirror.finalRefresh(MAC.id)).toEqual({ truncated: true });
  expect(t.logs).toContain(`mirror ${MAC.id}: the Codex rollout could not be read: the listener's answer is not a rollout chunk`);
  // `{id: null}` is the listener saying there is no rollout yet: nothing failed.
  t.mac.transcriptAnswer = () => ({ id: null });
  const logged = t.logs.length;
  expect(await t.mirror.finalRefresh(MAC.id)).toEqual({ truncated: false });
  expect(t.logs.length).toBe(logged);
});

test("a malformed Claude chunk fails the read; the last read before an end is then cut short", async () => {
  const t = setupMac({ sid: SID, status: "idle" });
  t.mac.transcriptAnswer = () => ({ id: SID, lines: "not a list" });
  expect(await t.mirror.finalRefresh(MAC.id)).toEqual({ truncated: true });
  expect(t.logs.at(-1)).toContain("the listener's answer is not a transcript chunk");
});

test("a transcript the Mac keeps failing to give is no live chat: the composer is locked with the reason until a read works", async () => {
  const t = setupMac({ sid: SID, status: "idle" });
  t.write(SID, fixtureLines());
  await t.mirror.refresh(MAC.id);
  expect(t.mirror.info(MAC.id).state).toBe("live");
  const infos: unknown[] = [];
  t.mirror.subscribe(MAC.id, (d) => { if (typeof d === "object" && d !== null && "mirror" in d) infos.push((d as { mirror: unknown }).mirror); });
  t.mac.transcriptAnswer = () => ({ id: SID, lines: "not a list" });
  await t.mirror.refresh(MAC.id);
  await t.mirror.refresh(MAC.id);
  const failed: MirrorInfo = { state: "unresolved", agent: "Claude Code", conversationId: null, activity: "idle", terminalPrompt: null,
    sendBlock: { code: "conversation-unknown", message: "devd could not read the conversation from the Mac: the listener's answer is not a transcript chunk. Use the terminal." }, queued: [], commands: null, goal: null };
  expect(t.mirror.info(MAC.id)).toEqual(failed);
  // Each failed refresh says it once, never live in between.
  expect(infos).toEqual([failed]);
  t.mac.transcriptAnswer = null;
  await t.mirror.refresh(MAC.id);
  expect(t.mirror.info(MAC.id)).toMatchObject({ state: "live", conversationId: SID, sendBlock: null });
});

test("a question asked in a Mac pane points to the terminal: the chat cannot answer it there yet", async () => {
  const t = setupMac({ sid: SID, status: "waiting" });
  t.write(SID, [userLine("u1", "ask me"), JSON.stringify({ type: "assistant", uuid: "a1", message: { content: [{ type: "tool_use", id: "toolu_q",
    name: "AskUserQuestion", input: { questions: [{ question: "Pick a fruit?", header: "Fruit", options: [{ label: "Apple" }, { label: "Pear" }], multiSelect: false }] } }] } })]);
  await t.mirror.refresh(MAC.id);
  expect(t.mirror.store(MAC.id).snapshot({ limit: 0 }).pending).toHaveLength(1);
  expect(t.mirror.info(MAC.id).sendBlock).toEqual({ code: "agent-waiting-in-terminal", message: SEND_MESSAGES["agent-waiting-in-terminal"] });
});

test("a prompt waiting in the terminal stays shown while the Mac fails to give the transcript", async () => {
  const t = setupMac({ sid: SID, status: "waiting" });
  t.mac.transcriptAnswer = () => ({ id: SID, lines: "not a list" });
  await t.mirror.refresh(MAC.id);
  expect(t.mirror.info(MAC.id)).toMatchObject({ state: "unresolved", conversationId: null, activity: "waiting",
    terminalPrompt: { text: "The agent is waiting for an answer in the terminal." }, sendBlock: { code: "conversation-unknown" } });
});

const until = async (done: () => boolean) => { for (let i = 0; i < 400 && !done(); i++) await Bun.sleep(5); };

test("a hook event reads a Mac session's transcript with nobody watching, and a backlog to its end; a VPS session waits for a watcher", async () => {
  const t = setupMac({ sid: SID, status: "busy" }, { backgroundReadMs: 5 });
  t.write(SID, [userLine("u1", "Work through the night")]);
  // Several events before the read is due are one read.
  for (let i = 0; i < 3; i++) t.mirror.poke(MAC.id);
  expect(t.mac.calls).toEqual([]);
  await until(() => items(t).length > 0);
  expect(items(t)).toEqual(["user: Work through the night"]);
  expect(transcriptCalls(t)).toHaveLength(1);
  // More than a read takes: the reads go on to the end without another event.
  const pad = (i: number) => JSON.stringify({ type: "progress", uuid: `b${i}`, data: "x".repeat(1000) });
  t.write(SID, [...Array.from({ length: Math.ceil(((CODEX_TICK_CHUNKS + 1.5) * CODEX_CHUNK_BYTES) / 1050) }, (_, i) => pad(i)), userLine("end", "The last prompt")]);
  t.mirror.poke(MAC.id);
  await until(() => items(t).at(-1) === "user: The last prompt");
  expect(items(t).at(-1)).toBe("user: The last prompt");
  // At the end the reads stop until the next event.
  let reads = t.mac.calls.length;
  await Bun.sleep(40);
  expect(t.mac.calls).toHaveLength(reads);
  // A chat that opened on a backlog and closed again (one read): the rest is read without it, and without an event.
  t.write(SID, [...Array.from({ length: Math.ceil(((CODEX_TICK_CHUNKS + 1.5) * CODEX_CHUNK_BYTES) / 1050) }, (_, i) => pad(i + 10_000)), userLine("end2", "After the night")]);
  await t.mirror.refresh(MAC.id);
  expect(items(t).at(-1)).toBe("user: The last prompt");
  await until(() => items(t).at(-1) === "user: After the night");
  expect(items(t).at(-1)).toBe("user: After the night");
  reads = t.mac.calls.length;
  // A container's transcript is devd's own file, read whole when the chat opens: no docker exec per event.
  t.mirror.poke(VPS.id);
  await Bun.sleep(40);
  expect(t.docker).toEqual([]);
  // A released session's read is not due any more.
  t.write(SID, [userLine("late", "After the release")]);
  t.mirror.poke(MAC.id);
  t.mirror.release(MAC.id);
  await Bun.sleep(40);
  expect(t.mac.calls).toHaveLength(reads);
});

test("a long backlog is read a few chunks per refresh; the last read before an end reads it all, within its time", async () => {
  const pad = (i: number) => JSON.stringify({ type: "progress", uuid: `p${i}`, data: "x".repeat(1000) });
  const backlog = Array.from({ length: Math.ceil(((CODEX_TICK_CHUNKS + 1.5) * CODEX_CHUNK_BYTES) / 1050) }, (_, i) => pad(i));
  const t = setupMac({ sid: SID, status: "idle" });
  t.write(SID, [...backlog, userLine("end", "The last prompt")]);
  await t.mirror.refresh(MAC.id);
  expect(transcriptCalls(t)).toHaveLength(CODEX_TICK_CHUNKS);
  expect(items(t)).toEqual([]);
  await t.mirror.refresh(MAC.id);
  expect(items(t)).toEqual(["user: The last prompt"]);

  const all = setupMac({ sid: SID, status: "idle" });
  all.write(SID, [...backlog, userLine("end", "The last prompt")]);
  expect(await all.mirror.finalRefresh(MAC.id)).toEqual({ truncated: false });
  expect(transcriptCalls(all).length).toBeGreaterThan(CODEX_TICK_CHUNKS);
  expect(items(all)).toEqual(["user: The last prompt"]);

  const capped = setupMac({ sid: SID, status: "idle" }, { finalReadMs: 0 });
  capped.write(SID, backlog);
  expect(await capped.mirror.finalRefresh(MAC.id)).toEqual({ truncated: true });
  expect(transcriptCalls(capped)).toHaveLength(1);
  expect(capped.logs.at(-1)).toMatch(/the last read stopped after 1 chunks .*: the transcript is cut short$/);
});

test("a final read the Mac does not answer is cut short without asking docker", async () => {
  const t = setupMac({ sid: SID, status: "idle" });
  t.mac.fail = new MacOfflineError("connect timed out");
  expect(await t.mirror.finalRefresh(MAC.id)).toEqual({ truncated: true });
  expect(t.logs).toContain(`mirror ${MAC.id}: the final read could not reach the pane`);
});

const MAC_UNTRUSTED = { error: "a Mac session's chat opens only from the dashboard or a trusted device" };

test("the Chat view of a Mac session is served to a trusted device and refused to a container address, without asking the Mac", async () => {
  const t = setupMac({ sid: SID, status: "idle" });
  let trusted = false;
  const app = new Hono();
  registerMirrorRoutes(app, t.mirror, { macTrusted: () => trusted });
  for (const [method, suffix] of [["GET", "/mirror"], ["GET", "/mirror/stream"], ["POST", "/mirror/messages"]] as const) {
    const r = await app.request(`/api/sessions/${MAC.id}${suffix}`, { method, ...(method === "POST" ? { body: '{"text":"hi"}' } : {}) });
    expect([r.status, await r.json()]).toEqual([403, MAC_UNTRUSTED]);
  }
  expect(t.mac.calls).toEqual([]);
  // Without the option (a caller that did not wire the check) the Mac row is refused too.
  const unwired = new Hono();
  registerMirrorRoutes(unwired, t.mirror);
  expect((await unwired.request(`/api/sessions/${MAC.id}/mirror`)).status).toBe(403);
  trusted = true;
  expect(((await (await app.request(`/api/sessions/${MAC.id}/mirror`)).json()) as MirrorResponse).mirror.state).toBe("live");
});

test("a VPS session's Chat view does not ask macTrusted", async () => {
  const t = setupMac({ sid: SID });
  const app = new Hono();
  registerMirrorRoutes(app, t.mirror, { macTrusted: () => { throw new Error("macTrusted asked for a VPS session"); } });
  const r = await app.request(`/api/sessions/${VPS.id}/mirror`);
  expect(r.status).toBe(200);
  expect(((await r.json()) as MirrorResponse).mirror.state).toBe("no-pane");
  expect(t.mac.calls).toEqual([]);
});

const UNKNOWN = "devd could not confirm the message reached the terminal. Check the terminal before sending again.";
/** The composer's route for the Mac row, from a trusted device. */
const sendTo = (mirror: TranscriptMirror, text: unknown) => {
  const app = new Hono();
  registerMirrorRoutes(app, mirror, { macTrusted: () => true });
  return app.request(`/api/sessions/${MAC.id}/mirror/messages`, { method: "POST", body: JSON.stringify({ text }), headers: { "content-type": "application/json" } });
};
const warns = (t: T) => t.mirror.store(MAC.id).snapshot().items.filter((i) => i.tone === "warn");

test("a message goes to the Mac pane with the process the last read saw, and is confirmed when the transcript shows it", async () => {
  const t = setupMac({ sid: SID, status: "idle" });
  const r = await sendTo(t.mirror, "hello");
  expect([r.status, await r.json()]).toEqual([202, { sent: true }]);
  expect(t.mac.typed).toEqual([[MAC.id, { pid: 20, start: "Mon Dec 14 22:08:57 2026", agents: AGENT_RUNTIMES, kind: "claude", thread: "", text: "hello" }]]);
  expect(t.docker).toEqual([]);
  // A second message that never shows up: the warn notice still comes for it alone.
  expect((await sendTo(t.mirror, "lost")).status).toBe(202);
  await t.mirror.refresh(MAC.id);
  t.write(SID, [userLine("q1", "hello")]);
  t.advance(SEEN_TIMEOUT_MS);
  await t.mirror.refresh(MAC.id);
  expect(warns(t).map((i) => i.text)).toEqual(["A sent message has not shown up in the conversation yet. Check the terminal."]);
  expect(t.docker).toEqual([]);
});

test("the pane script's refusal becomes the composer's lock; a code devd does not know is pane-changed", async () => {
  const t = setupMac({ sid: SID, status: "idle" });
  t.mac.typeResult = { error: "terminal-has-draft" };
  const r = await sendTo(t.mirror, "hello");
  expect([r.status, await r.json()]).toEqual([409, { error: "terminal-has-draft", message: SEND_MESSAGES["terminal-has-draft"] }]);
  t.mac.typeResult = { error: "not-submitted" };
  expect(await (await sendTo(t.mirror, "hello")).json()).toEqual({ error: "not-submitted", message: SEND_MESSAGES["not-submitted"] });
  t.mac.typeResult = { error: "from-a-newer-listener" };
  expect(await (await sendTo(t.mirror, "hello")).json()).toEqual({ error: "pane-changed", message: SEND_MESSAGES["pane-changed"] });
  expect(t.mac.typed.length).toBe(3);
  // Refused: nothing pending, so no warn notice later.
  t.advance(SEEN_TIMEOUT_MS);
  await t.mirror.refresh(MAC.id);
  expect(warns(t)).toEqual([]);
});

test("a send whose answer never came is said as unknown and never retried", async () => {
  for (const lost of [
    new MacOfflineError("timed out"),
    // The pane probe after the paste failed (the pane went away mid-send), or the listener answered something unreadable.
    new ListenerError(502, "the pane probe failed after typing: the outcome at the terminal is unknown"),
    new ListenerError(502, "listener returned 502"),
  ]) {
    const t = setupMac({ sid: SID, status: "idle" });
    t.mac.typeThrows = lost;
    const r = await sendTo(t.mirror, "hello");
    expect([r.status, await r.json()]).toEqual([409, { error: "pane-changed", message: UNKNOWN }]);
    expect(t.mac.typed.length).toBe(1);
  }
  // An answer that is neither ok nor a refusal says nothing about the pane either.
  const t = setupMac({ sid: SID, status: "idle" });
  t.mac.typeResult = {} as MacTypeResult;
  expect(await (await sendTo(t.mirror, "hello")).json()).toEqual({ error: "pane-changed", message: UNKNOWN });
  expect(t.logs.at(-1)).toBe(`mirror ${MAC.id}: a message sent to the Mac pane has an unknown outcome: the listener's answer is neither ok nor a refusal`);
});

test("a Mac known offline refuses the send with 503 mac-offline before the pane is read or anything typed", async () => {
  const t = setupMac({ sid: SID, status: "idle" });
  t.mac.fail = new MacOfflineError("asleep");
  const r = await sendTo(t.mirror, "hello");
  expect([r.status, await r.json()]).toEqual([503, { error: "the Mac is offline: asleep", code: "mac-offline" }]);
  expect(t.mac.calls).toEqual([]);
});

test("a stopped Mac row answers agent-not-running even when the Mac is offline, with no Mac call", async () => {
  const t = setupMac({ sid: SID, status: "idle" });
  t.db.query(`UPDATE sessions SET status='stopped' WHERE id=?`).run(MAC.id);
  t.mac.fail = new MacOfflineError("asleep");
  const r = await sendTo(t.mirror, "hello");
  expect([r.status, await r.json()]).toEqual([409, { error: "agent-not-running", message: "The session is not running." }]);
  expect(t.mac.calls).toEqual([]);
});

test("a Mac that goes offline after the pane was read is a 503 with nothing typed, not an unknown outcome", async () => {
  const t = setupMac({ sid: SID, status: "idle" });
  t.write(SID, fixtureLines());
  // The fresh read in send() is the last Mac call before the type request; the Mac sleeps right after it.
  const read = t.mac.transcript.bind(t.mac);
  t.mac.transcript = async (req) => { const v = await read(req); t.mac.fail = new MacOfflineError("asleep"); return v; };
  const r = await sendTo(t.mirror, "hello");
  expect([r.status, await r.json()]).toEqual([503, { error: "the Mac is offline: asleep", code: "mac-offline" }]);
  expect(t.mac.typed).toEqual([]);
});

test("a send to a Mac row while Mac sessions are not configured answers 503 mac-unavailable with the reason", async () => {
  const t = setupMac({ sid: SID, status: "idle" });
  const bare = new TranscriptMirror({ db: t.db, root: t.root, bus: new EventBus(), exec: async () => { throw new Error("no docker"); },
    containerState: async () => { throw new Error("no docker"); }, isEnding: () => false, live: () => null });
  const r = await sendTo(bare, "hello");
  expect([r.status, await r.json()]).toEqual([503, { error: "Mac sessions are not configured: set DEVD_MAC_URL", code: "mac-unavailable" }]);
  bare.release(MAC.id);
});

test("a session the Mac no longer knows locks the composer as not running", async () => {
  const t = setupMac({ sid: SID, status: "idle" });
  t.mac.typeThrows = new ListenerError(404, "no session dev-mac-notes on the Mac", "no-session");
  const r = await sendTo(t.mirror, "hello");
  expect([r.status, await r.json()]).toEqual([409, { error: "agent-not-running", message: SEND_MESSAGES["agent-not-running"] }]);
});

test("commands, control characters and an over-long text are refused before the Mac is asked", async () => {
  const t = setupMac({ sid: SID, status: "idle" });
  for (const text of ["!ls", "more\n/clear", "/clear\n!ls", "a\u001bb", "x".repeat(100_001)]) expect((await sendTo(t.mirror, text)).status).toBe(400);
  expect(t.mac.calls).toEqual([]);
});

test.skipIf(!Bun.which("python3"))("a Codex pane on the Mac takes a message only while its title names the mirrored thread", async () => {
  const t = setupMac({ title: CODEX_TITLE, codex: { home: ACCOUNT, open: [TID] } });
  t.writeRollout(ACCOUNT, TID, [codexUser("u1", "List the files")]);
  t.hook(TID);
  expect((await sendTo(t.mirror, "hello")).status).toBe(202);
  expect(t.mac.typed[0]![1]).toMatchObject({ kind: "codex", thread: TID, text: "hello" });

  const untitled = setupMac({ title: "work", codex: { home: ACCOUNT, open: [TID] } });
  untitled.writeRollout(ACCOUNT, TID, [codexUser("u1", "List the files")]);
  untitled.hook(TID);
  const r = await sendTo(untitled.mirror, "hello");
  expect([r.status, await r.json()]).toEqual([409, { error: "codex-send-unsupported", message: SEND_MESSAGES["codex-send-unsupported"] }]);
  expect(untitled.mac.typed).toEqual([]);
});

test("a send to a VPS row never asks the Mac, not even whether it is online", async () => {
  const t = setupMac({ sid: SID });
  t.mac.fail = new MacOfflineError("asleep");
  const app = new Hono();
  registerMirrorRoutes(app, t.mirror);
  const r = await app.request(`/api/sessions/${VPS.id}/mirror/messages`, { method: "POST", body: JSON.stringify({ text: "hello" }) });
  // The VPS row is stopped: refused as before, not with the Mac's 503.
  expect([r.status, await r.json()]).toEqual([409, { error: "agent-not-running", message: "The session is not running." }]);
  expect(t.mac.calls).toEqual([]);
});

test("the read after a Mac end leaves a Codex session to its live read, as on the VPS", async () => {
  const t = setupMac({ title: CODEX_TITLE, codex: { home: ACCOUNT, open: [TID] } });
  t.db.query(`UPDATE sessions SET agent='codex' WHERE id=?`).run(MAC.id);
  t.hook(TID);
  expect(await t.mirror.finalTail(MAC.id)).toBeNull();
  expect(t.mac.calls).toEqual([]);
});

test("the read after a Mac end that the Mac does not answer is cut short, never a throw", async () => {
  const t = setupMac({ sid: SID, status: "idle" });
  t.write(SID, [userLine("u1", "Work")]);
  await t.mirror.refresh(MAC.id);
  t.mac.fail = new MacOfflineError("connect timed out");
  expect(await t.mirror.finalTail(MAC.id)).toEqual({ truncated: true });
  expect(t.logs.at(-1)).toBe(`mirror ${MAC.id}: the read after the stop failed, the transcript ends where the last read got to: the Mac is offline: connect timed out`);
  // The tail read asked for the pinned conversation only.
  expect(transcriptCalls(t).at(-1)).toMatchObject(["transcript", { agent: "claude", conversationId: SID }]);
});

test("an image the agent names comes from the Mac's listener, only if its bytes are an image; its refusal and an offline Mac pass through", async () => {
  const t = setupMac({ sid: SID, status: "idle" });
  const app = new Hono();
  registerMirrorRoutes(app, t.mirror, { macTrusted: () => true });
  const get = (path: string) => app.request(`/api/sessions/${MAC.id}/mirror/files?${new URLSearchParams({ path })}`);
  const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);
  t.mac.image = { type: "image/png", bytes: pngBytes };
  const got = await get("/w/notes/shot.png");
  expect([got.status, got.headers.get("content-type")]).toEqual([200, "image/png"]);
  expect(new Uint8Array(await got.arrayBuffer())).toEqual(pngBytes);
  expect(t.mac.calls).toEqual([["agentImage", MAC.id, "/w/notes/shot.png"]]);
  // The listener's claim is not trusted: devd checks the bytes itself.
  t.mac.image = { type: "image/png", bytes: new TextEncoder().encode("hello") };
  expect((await get("/w/notes/shot.png")).status).toBe(415);
  t.mac.image = new ListenerError(403, "/etc/hosts is not in the session's worktree, inbox or scratchpad", "outside-session");
  const refused = await get("/etc/hosts");
  expect([refused.status, await refused.json()]).toEqual([403, { error: "/etc/hosts is not in the session's worktree, inbox or scratchpad" }]);
  // Any other answer of the listener (an fs error on the Mac) is a 502, not devd's own 500.
  t.mac.image = new ListenerError(500, "EPERM: operation not permitted", "fs-failed");
  expect((await get("/w/notes/shot.png")).status).toBe(502);
  t.mac.fail = new MacOfflineError("asleep");
  expect((await get("/w/notes/shot.png")).status).toBe(503);
  // A VPS row never asks the Mac.
  expect(t.mac.calls.filter((c) => c[1] === VPS.id)).toEqual([]);
  // A device the Mac does not trust gets nothing, and the Mac is not asked.
  const untrusted = new Hono();
  registerMirrorRoutes(untrusted, t.mirror, { macTrusted: () => false });
  const before = t.mac.calls.length;
  expect((await untrusted.request(`/api/sessions/${MAC.id}/mirror/files?path=%2Fw%2Fnotes%2Fshot.png`)).status).toBe(403);
  expect(t.mac.calls.length).toBe(before);
});
