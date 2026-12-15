import { expect, test } from "bun:test";
import { openDb } from "../src/db";
import { ListenerError, type ListenerClient } from "../src/listener";
import { MacHost, MacOfflineError } from "../src/macHost";

const REQ = { pid: 42, start: "Mon Dec 14 10:00:00 2026", agents: ["claude"], kind: "claude" as const, thread: "c1", text: "hi" };
const TREQ = { agent: "claude" as const, conversationId: "c1", cursor: { sid: null, offset: 0, ino: 0, headLen: 0, headHash: "" }, budget: 1, lineCap: 1 };
const PNG = new Uint8Array([1, 2, 3]);

function setup() {
  const calls: string[] = [];
  const listener = {
    macSessions: async () => { calls.push("macSessions"); return { sessions: [] }; },
    macPane: async () => { calls.push("macPane"); return { pid: 1 }; },
    macTranscript: async () => { calls.push("macTranscript"); return { id: null }; },
    macType: async () => { calls.push("macType"); return { ok: true as const }; },
    macInboxImage: async () => { calls.push("macInboxImage"); return { path: "/mac/x" }; },
  } as unknown as ListenerClient & Record<string, (...a: never[]) => Promise<unknown>>;
  const host = new MacHost({
    db: openDb(":memory:"), listener, devdUrl: "http://100.64.0.1:7711", listenerConfigured: () => true,
    vaultReady: () => true, mcpServers: () => ({}),
    claudeLease: () => ({ accountId: "acc1", label: "acc1" }), codexSelect: () => ({ accountId: "acc1", label: "acc1" }),
  });
  return { calls, listener, host };
}

test("pane, transcript, type and inboxImage refuse with MacOfflineError before any request while the Mac is known offline", async () => {
  const { calls, listener, host } = setup();
  listener.macSessions = async () => { calls.push("macSessions"); throw new Error("connect refused"); };
  await host.poll(() => false);
  const refusal = { code: "mac-offline", message: "the Mac is offline: connect refused" };
  await expect(host.pane("dev-mac-notes")).rejects.toMatchObject(refusal);
  await expect(host.transcript(TREQ)).rejects.toMatchObject(refusal);
  await expect(host.type("dev-mac-notes", REQ)).rejects.toMatchObject(refusal);
  await expect(host.inboxImage("dev-mac-notes", "a.png", PNG)).rejects.toMatchObject(refusal);
  expect(calls).toEqual(["macSessions"]);
});

test("while the Mac is online (or not yet known) the four calls reach the listener", async () => {
  const { calls, host } = setup();
  expect(await host.pane("dev-mac-notes")).toEqual({ pid: 1 });
  expect(await host.transcript(TREQ)).toEqual({ id: null });
  expect(await host.type("dev-mac-notes", REQ)).toEqual({ ok: true });
  expect(await host.inboxImage("dev-mac-notes", "a.png", PNG)).toEqual({ path: "/mac/x" });
  expect(calls).toEqual(["macPane", "macTranscript", "macType", "macInboxImage"]);
});

test("a network failure becomes MacOfflineError; a listener refusal passes through as ListenerError", async () => {
  const { listener, host } = setup();
  listener.macType = async () => { throw new Error("fetch failed"); };
  await expect(host.type("dev-mac-notes", REQ)).rejects.toBeInstanceOf(MacOfflineError);
  await expect(host.type("dev-mac-notes", REQ)).rejects.toMatchObject({ message: "the Mac is offline: fetch failed" });
  const refusal = new ListenerError(404, "no profile", "no-profile");
  listener.macTranscript = async () => { throw refusal; };
  await expect(host.transcript(TREQ)).rejects.toBe(refusal);
  listener.macInboxImage = async () => { throw new ListenerError(413, "too large", "too-large"); };
  await expect(host.inboxImage("dev-mac-notes", "a.png", PNG)).rejects.toMatchObject({ status: 413, code: "too-large" });
});
