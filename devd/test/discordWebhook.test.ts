import { expect, test } from "bun:test";
import { getDiscordBoardMessageId, openDb } from "../src/db";
import type { BoardMessage } from "../src/discordBoard";
import { createBoardPublisher } from "../src/discordWebhook";

const URL = "https://discord.com/api/webhooks/123/SECRET-TOKEN";
const T0 = 1_800_000_000_000;

interface Call { url: string; method: string; body: { content: string; embeds: BoardMessage["embeds"]; allowed_mentions: unknown } }

const msg = (d: string): BoardMessage => ({ embeds: [{ description: d, color: 0, fields: [] }] });

function setup(responses: (Response | Error)[], webhook: string | null = URL) {
  const db = openDb(":memory:");
  const calls: Call[] = [];
  const logs: string[] = [];
  const fakeFetch = (async (url: string, init: RequestInit) => {
    calls.push({ url, method: init.method ?? "GET", body: JSON.parse(String(init.body)) });
    const r = responses.shift();
    if (!r) throw new Error("unexpected request");
    if (r instanceof Error) throw r;
    return r;
  }) as unknown as typeof fetch;
  const pub = createBoardPublisher({ db, fetch: fakeFetch, webhookUrl: () => webhook ?? undefined, log: (m) => logs.push(m) });
  return { db, calls, logs, pub };
}

const ok = (id: string) => Response.json({ id });

test("first publish posts with wait=true and stores the id", async () => {
  const { db, calls, pub } = setup([ok("111")]);
  await pub.publish(msg("a"), T0);
  expect(calls.length).toBe(1);
  expect(calls[0].method).toBe("POST");
  expect(calls[0].url).toBe(`${URL}?wait=true`);
  expect(calls[0].body.embeds[0].description).toBe("a");
  // An empty content clears the old text board when the message is edited into an embed.
  expect(calls[0].body.content).toBe("");
  expect(getDiscordBoardMessageId(db)).toBe("111");
});

test("next publish edits the stored message", async () => {
  const { calls, pub } = setup([ok("111"), ok("111")]);
  await pub.publish(msg("a"), T0);
  await pub.publish(msg("b"), T0 + 61_000);
  expect(calls[1].method).toBe("PATCH");
  expect(calls[1].url).toBe(`${URL}/messages/111`);
});

test("same content is not sent again", async () => {
  const { calls, pub } = setup([ok("111")]);
  await pub.publish(msg("a"), T0);
  await pub.publish(msg("a"), T0 + 120_000);
  expect(calls.length).toBe(1);
});

test("two publishes within 60 s send once", async () => {
  const { calls, pub } = setup([ok("111")]);
  await pub.publish(msg("a"), T0);
  await pub.publish(msg("b"), T0 + 59_000);
  expect(calls.length).toBe(1);
});

test("deleted message → posts a new one and stores its id", async () => {
  const { db, calls, logs, pub } = setup([ok("111"), new Response("", { status: 404 }), ok("222")]);
  await pub.publish(msg("a"), T0);
  await pub.publish(msg("b"), T0 + 61_000);
  expect(calls.map((c) => c.method)).toEqual(["POST", "PATCH", "POST"]);
  expect(getDiscordBoardMessageId(db)).toBe("222");
  expect(logs.some((l) => l.includes("111"))).toBe(true);
});

test("mentions are disabled", async () => {
  const { calls, pub } = setup([ok("111"), ok("111")]);
  await pub.publish(msg("@everyone"), T0);
  await pub.publish(msg("@here"), T0 + 61_000);
  for (const c of calls) expect(c.body.allowed_mentions).toEqual({ parse: [] });
});

test("errors never carry the URL", async () => {
  const a = setup([new Response("", { status: 500 })]);
  await expect(a.pub.publish(msg("a"), T0)).rejects.toThrow("Discord HTTP 500");

  const b = setup([new Error(`connect failed ${URL}`)]);
  const err = await b.pub.publish(msg("a"), T0).catch((e: Error) => e);
  expect(err).toBeInstanceOf(Error);
  expect((err as Error).message).not.toContain("discord.com");
  expect((err as Error).message).not.toContain("SECRET-TOKEN");
  expect([...a.logs, ...b.logs].some((l) => l.includes("SECRET-TOKEN"))).toBe(false);
});

test("a failed send is retried even with unchanged content", async () => {
  const { calls, pub } = setup([new Response("", { status: 503 }), ok("111")]);
  await pub.publish(msg("a"), T0).catch(() => {});
  await pub.publish(msg("a"), T0 + 61_000);
  expect(calls.length).toBe(2);
});

test("no or invalid webhook does nothing and logs once", async () => {
  for (const [hook, expected] of [[null, "no webhook configured"], ["https://evil.example/x", "webhook URL is invalid"]] as const) {
    const { calls, logs, pub } = setup([], hook);
    await pub.publish(msg("a"), T0);
    await pub.publish(msg("b"), T0 + 61_000);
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
  void pub.publish(msg("a"), T0);
  await pub.publish(msg("b"), T0 + 61_000);
  expect(inits.length).toBe(1);
  expect(inits[0].signal).toBeInstanceOf(AbortSignal);
});
