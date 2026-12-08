// Posts the usage board (discordBoard.ts) to a Discord webhook and afterwards keeps editing
// that one message, so the channel holds a single pinned, always-current board.
//
// The webhook URL carries its token: it must never reach a log line or an error message —
// errors here say only the HTTP status, and a rejected fetch (whose message may quote the URL)
// is replaced by a generic one.

import type { Database } from "bun:sqlite";
import { getDiscordBoardMessageId, setDiscordBoardMessageId } from "./db";

const WEBHOOK_PREFIX = "https://discord.com/api/webhooks/";
const MIN_INTERVAL_MS = 60_000;
// Shorter than MIN_INTERVAL_MS, so a hung request cannot outlive the throttle window.
const REQUEST_TIMEOUT_MS = 20_000;

export interface BoardPublisherDeps {
  db: Database;
  fetch: typeof fetch;
  // A function, not a value: the vault can be unlocked after devd starts.
  webhookUrl: () => string | undefined;
  log: (msg: string) => void;
}

export function createBoardPublisher(d: BoardPublisherDeps): { publish(content: string, now: number): Promise<void> } {
  let lastSent: string | null = null;
  let lastAttemptAt = Number.NEGATIVE_INFINITY;
  // A slow first POST must not let the next round POST a second board message.
  let inFlight = false;
  const loggedOnce = new Set<string>();
  const logOnce = (msg: string) => {
    if (loggedOnce.has(msg)) return;
    loggedOnce.add(msg);
    d.log(msg);
  };

  async function send(url: string, method: "POST" | "PATCH", content: string): Promise<Response> {
    try {
      return await d.fetch(url, {
        method,
        headers: { "Content-Type": "application/json" },
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        // No pings, whatever an account label says (`@everyone`).
        body: JSON.stringify({ content, allowed_mentions: { parse: [] } }),
      });
    } catch {
      throw new Error("Discord request failed");
    }
  }

  async function post(webhook: string, content: string, now: number): Promise<void> {
    const res = await send(`${webhook}?wait=true`, "POST", content);
    if (!res.ok) throw new Error(`Discord HTTP ${res.status}`);
    const { id } = await res.json() as { id?: unknown };
    if (typeof id !== "string") throw new Error("Discord response has no message id");
    setDiscordBoardMessageId(d.db, id, now);
  }

  async function sendBoard(webhook: string, content: string, now: number): Promise<void> {
    const messageId = getDiscordBoardMessageId(d.db);
    if (messageId === null) {
      await post(webhook, content, now);
    } else {
      const res = await send(`${webhook}/messages/${messageId}`, "PATCH", content);
      if (res.status === 404) {
        d.log(`discord board: message ${messageId} is gone, posting a new one`);
        await post(webhook, content, now);
      } else if (!res.ok) {
        throw new Error(`Discord HTTP ${res.status}`);
      }
    }
    lastSent = content;
  }

  return {
    async publish(content, now) {
      const webhook = d.webhookUrl();
      if (!webhook) return logOnce("discord board: no webhook configured");
      if (!webhook.startsWith(WEBHOOK_PREFIX)) return logOnce("discord board: webhook URL is invalid");
      if (inFlight || content === lastSent || now - lastAttemptAt < MIN_INTERVAL_MS) return;
      lastAttemptAt = now;
      inFlight = true;
      try {
        await sendBoard(webhook, content, now);
      } finally {
        inFlight = false;
      }
    },
  };
}
