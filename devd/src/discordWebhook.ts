// Posts the usage board (discordBoard.ts) to a Discord webhook and afterwards keeps editing
// those messages (one per section), so the channel holds one always-current board.
//
// The webhook URL carries its token: it must never reach a log line or an error message —
// errors here say only the HTTP status, and a rejected fetch (whose message may quote the URL)
// is replaced by a generic one.

import type { Database } from "bun:sqlite";
import { getDiscordBoardMessageIds, setDiscordBoardMessageId } from "./db";
import type { Board } from "./discordBoard";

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

export function createBoardPublisher(d: BoardPublisherDeps): { publish(board: Board, now: number): Promise<void> } {
  // What each slot's message last showed; null = unknown (after a start or a failed send).
  const lastSent: (string | null)[] = [];
  let lastAttemptAt = Number.NEGATIVE_INFINITY;
  // A slow first POST must not let the next round POST a second board.
  let inFlight = false;
  const loggedOnce = new Set<string>();
  const logOnce = (msg: string) => {
    if (loggedOnce.has(msg)) return;
    loggedOnce.add(msg);
    d.log(msg);
  };

  async function send(url: string, method: "POST" | "PATCH" | "DELETE", body?: string): Promise<Response> {
    try {
      return await d.fetch(url, {
        method,
        headers: { "Content-Type": "application/json" },
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        body,
      });
    } catch {
      throw new Error("Discord request failed");
    }
  }

  async function post(webhook: string, slot: number, body: string, now: number): Promise<void> {
    const res = await send(`${webhook}?wait=true`, "POST", body);
    if (!res.ok) throw new Error(`Discord HTTP ${res.status}`);
    const { id } = await res.json() as { id?: unknown };
    if (typeof id !== "string") throw new Error("Discord response has no message id");
    setDiscordBoardMessageId(d.db, slot, id, now);
    lastSent[slot] = body;
  }

  async function sendBoard(webhook: string, bodies: string[], now: number): Promise<void> {
    const ids = getDiscordBoardMessageIds(d.db);
    // Discord orders messages by posting time, so a section that must be posted anew also takes
    // every section after it along — otherwise Codex would end up above Claude.
    let repostFrom = bodies.length;
    for (let slot = 0; slot < bodies.length; slot++) {
      const id = ids[slot];
      if (id === undefined) { repostFrom = slot; break; }
      if (bodies[slot] === lastSent[slot]) continue;
      // Unknown until this PATCH succeeds: a 404 or a failure must not let a later round skip it.
      lastSent[slot] = null;
      const res = await send(`${webhook}/messages/${id}`, "PATCH", bodies[slot]);
      if (res.status === 404) {
        d.log(`discord board: message ${id} is gone, posting it again`);
        repostFrom = slot;
        break;
      }
      if (!res.ok) throw new Error(`Discord HTTP ${res.status}`);
      lastSent[slot] = bodies[slot];
    }
    for (let slot = repostFrom + 1; slot < ids.length; slot++) {
      const id = ids[slot];
      if (id === undefined) continue;
      const res = await send(`${webhook}/messages/${id}`, "DELETE");
      if (!res.ok && res.status !== 404) throw new Error(`Discord HTTP ${res.status}`);
    }
    for (let slot = repostFrom; slot < bodies.length; slot++) {
      lastSent[slot] = null;
      await post(webhook, slot, bodies[slot], now);
    }
  }

  return {
    async publish(board, now) {
      const webhook = d.webhookUrl();
      if (!webhook) return logOnce("discord board: no webhook configured");
      if (!webhook.startsWith(WEBHOOK_PREFIX)) return logOnce("discord board: webhook URL is invalid");
      // No pings, whatever an account name or the title says (`@everyone`).
      const bodies = board.messages.map((m) =>
        JSON.stringify({ content: m.content, embeds: m.embeds, allowed_mentions: { parse: [] } }));
      if (inFlight || bodies.every((b, i) => b === lastSent[i]) || now - lastAttemptAt < MIN_INTERVAL_MS) return;
      lastAttemptAt = now;
      inFlight = true;
      try {
        await sendBoard(webhook, bodies, now);
      } finally {
        inFlight = false;
      }
    },
  };
}
