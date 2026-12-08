import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getDiscordBoardMessageIds, openDb } from "../src/db";
import type { Board } from "../src/discordBoard";
import { createBoardPublisher } from "../src/discordWebhook";

const URL = "https://discord.com/api/webhooks/123/SECRET-TOKEN";
const T0 = 1_800_000_000_000;

interface Call { url: string; method: string; body: { content: string; embeds: { description: string }[]; allowed_mentions: unknown } | null }

const board = (claude: string, codex = "cx"): Board => ({
  messages: [
    { content: "## Board", embeds: [{ description: claude, color: 0 }] },
    { content: "### Codex", embeds: [{ description: codex, color: 0 }] },
  ],
});

function setup(responses: (Response | Error)[], webhook: string | null = URL, db = openDb(":memory:")) {
  const calls: Call[] = [];
  const logs: string[] = [];
  const fakeFetch = (async (url: string, init: RequestInit) => {
    calls.push({ url, method: init.method ?? "GET", body: init.body ? JSON.parse(String(init.body)) : null });
    const r = responses.shift();
    if (!r) throw new Error("unexpected request");
    if (r instanceof Error) throw r;
    return r;
  }) as unknown as typeof fetch;
  const pub = createBoardPublisher({ db, fetch: fakeFetch, webhookUrl: () => webhook ?? undefined, log: (m) => logs.push(m) });
  return { db, calls, logs, pub };
}

const ok = (id: string) => Response.json({ id });
const gone = () => new Response("", { status: 404 });
const steps = (calls: Call[]) => calls.map((c) => `${c.method} ${c.url.replace(URL, "")}`);

test("first publish posts both messages in order with wait=true and stores their ids", async () => {
  const { db, calls, pub } = setup([ok("111"), ok("222")]);
  await pub.publish(board("a"), T0);
  expect(steps(calls)).toEqual(["POST ?wait=true", "POST ?wait=true"]);
  expect(calls[0].body!.content).toBe("## Board");
  expect(calls[0].body!.embeds[0].description).toBe("a");
  expect(calls[1].body!.content).toBe("### Codex");
  expect(getDiscordBoardMessageIds(db)).toEqual(["111", "222"]);
});

test("next publish edits only the message that changed", async () => {
  const { calls, pub } = setup([ok("111"), ok("222"), ok("222")]);
  await pub.publish(board("a"), T0);
  await pub.publish(board("a", "cx2"), T0 + 61_000);
  expect(steps(calls).slice(2)).toEqual(["PATCH /messages/222"]);
});

test("a board posted before the split keeps its message and gets the Codex one below it", async () => {
  const dir = mkdtempSync(join(tmpdir(), "board-"));
  try {
    const before = openDb(join(dir, "devd.db"));
    before.run(`INSERT INTO discord_board (id, message_id, updated_at) VALUES (1, 'old', 0)`);
    before.close();
    const { db, calls, pub } = setup([ok("old"), ok("new")], URL, openDb(join(dir, "devd.db")));
    await pub.publish(board("a"), T0);
    expect(steps(calls)).toEqual(["PATCH /messages/old", "POST ?wait=true"]);
    expect(getDiscordBoardMessageIds(db)).toEqual(["old", "new"]);
    db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("first message deleted → the Codex message is reposted too, so Codex stays below", async () => {
  const { db, calls, logs, pub } = setup([ok("111"), ok("222"), gone(), new Response(null, { status: 204 }), ok("333"), ok("444")]);
  await pub.publish(board("a"), T0);
  await pub.publish(board("b"), T0 + 61_000);
  expect(steps(calls).slice(2)).toEqual(["PATCH /messages/111", "DELETE /messages/222", "POST ?wait=true", "POST ?wait=true"]);
  expect(getDiscordBoardMessageIds(db)).toEqual(["333", "444"]);
  expect(logs.some((l) => l.includes("111"))).toBe(true);
});

test("only the Codex message deleted → only it is reposted", async () => {
  const { db, calls, pub } = setup([ok("111"), ok("222"), gone(), ok("333")]);
  await pub.publish(board("a"), T0);
  await pub.publish(board("a", "cx2"), T0 + 61_000);
  expect(steps(calls).slice(2)).toEqual(["PATCH /messages/222", "POST ?wait=true"]);
  expect(getDiscordBoardMessageIds(db)).toEqual(["111", "333"]);
});

test("same content is not sent again", async () => {
  const { calls, pub } = setup([ok("111"), ok("222")]);
  await pub.publish(board("a"), T0);
  await pub.publish(board("a"), T0 + 120_000);
  expect(calls.length).toBe(2);
});

test("two publishes within 60 s send once", async () => {
  const { calls, pub } = setup([ok("111"), ok("222")]);
  await pub.publish(board("a"), T0);
  await pub.publish(board("b"), T0 + 59_000);
  expect(calls.length).toBe(2);
});

test("mentions are disabled", async () => {
  const { calls, pub } = setup([ok("111"), ok("222"), ok("111")]);
  await pub.publish(board("@everyone"), T0);
  await pub.publish(board("@here"), T0 + 61_000);
  for (const c of calls) expect(c.body!.allowed_mentions).toEqual({ parse: [] });
});

test("errors never carry the URL", async () => {
  const a = setup([new Response("", { status: 500 })]);
  await expect(a.pub.publish(board("a"), T0)).rejects.toThrow("Discord HTTP 500");

  const b = setup([new Error(`connect failed ${URL}`)]);
  const err = await b.pub.publish(board("a"), T0).catch((e: Error) => e);
  expect(err).toBeInstanceOf(Error);
  expect((err as Error).message).not.toContain("discord.com");
  expect((err as Error).message).not.toContain("SECRET-TOKEN");
  expect([...a.logs, ...b.logs].some((l) => l.includes("SECRET-TOKEN"))).toBe(false);
});

test("a failed send is retried even with unchanged content; what already went out is not resent", async () => {
  const { calls, pub } = setup([ok("111"), new Response("", { status: 503 }), ok("222")]);
  await pub.publish(board("a"), T0).catch(() => {});
  await pub.publish(board("a"), T0 + 61_000);
  expect(steps(calls)).toEqual(["POST ?wait=true", "POST ?wait=true", "POST ?wait=true"]);
});

test("no or invalid webhook does nothing and logs once", async () => {
  for (const [hook, expected] of [[null, "no webhook configured"], ["https://evil.example/x", "webhook URL is invalid"]] as const) {
    const { calls, logs, pub } = setup([], hook);
    await pub.publish(board("a"), T0);
    await pub.publish(board("b"), T0 + 61_000);
    expect(calls.length).toBe(0);
    expect(logs).toEqual([`discord board: ${expected}`]);
  }
});

test("a request still in flight blocks the next one (no duplicate board) and has a timeout", async () => {
  const db = openDb(":memory:");
  const inits: RequestInit[] = [];
  const hanging = (async (_url: string, init: RequestInit) => {
    inits.push(init);
    return new Promise<Response>(() => {});
  }) as unknown as typeof fetch;
  const pub = createBoardPublisher({ db, fetch: hanging, webhookUrl: () => URL, log: () => {} });
  void pub.publish(board("a"), T0);
  await pub.publish(board("b"), T0 + 61_000);
  expect(inits.length).toBe(1);
  expect(inits[0].signal).toBeInstanceOf(AbortSignal);
});

test("a repost that fails half-way is finished next round, even when the content is back to what was sent before", async () => {
  const { db, calls, pub } = setup([ok("111"), ok("222"), gone(), new Response("", { status: 500 }), gone(), gone(), ok("333"), ok("444")]);
  await pub.publish(board("a"), T0);
  await expect(pub.publish(board("b"), T0 + 61_000)).rejects.toThrow("Discord HTTP 500");
  await pub.publish(board("a"), T0 + 122_000);
  expect(steps(calls).slice(4)).toEqual(["PATCH /messages/111", "DELETE /messages/222", "POST ?wait=true", "POST ?wait=true"]);
  expect(getDiscordBoardMessageIds(db)).toEqual(["333", "444"]);
});
