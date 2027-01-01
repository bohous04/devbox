// Keys of the owner's phones. A trusted address is not proof of the owner: agents run on trusted machines too. So each phone has
// two keys of its own and signs with them: the quiet one for reading, and the one behind Face ID for what only the owner may do.
// Used by the assistant (assistant.ts) and by rules (rules.ts); it works without the assistant.
import { createHash, createPublicKey, randomUUID, verify as verifySignature } from "node:crypto";
import type { Database } from "bun:sqlite";
import type { Context, Hono } from "hono";
import type { NotifyFn } from "./agentEvents";
import { createRateLimiter } from "./rateLimit";

/** The body and the phone's name, or the refusal. */
export type Signed = (c: Context, key: "chat_key" | "confirm_key") => Promise<{ body: Record<string, unknown>; phone: string } | Response>;
export interface PhoneKeysDeps {
  db: Database;
  notify: NotifyFn;
  /** Is this the passphrase of the vault? Undefined without a vault: then no phone can be added. */
  passphrase?: (phrase: string) => boolean;
  /** Address of a trusted device; the same gate as for approvals. */
  approvalGate: (c: Context) => Response | null;
  /** The name of the assistant's chat; undefined without an assistant. */
  chat?: string;
  now?: () => number;
}
const SKEW = 2 * 60_000;
const sha = (s: string) => createHash("sha256").update(s).digest("hex");

/** Adds the routes for phones and returns the check of their signatures. */
export function registerPhones(app: Hono, d: PhoneKeysDeps): Signed {
  const now = d.now ?? Date.now, seen = new Map<string, number>(), adding = createRateLimiter(5, 10 * 60_000, now);
  /** A trusted address and a signature by one of the owner's phones. Returns the body, or the refusal. */
  const signed: Signed = async (c, key) => {
    const denied = d.approvalGate(c); if (denied) return denied;
    const refuse = (why: string) => c.json({ error: why, code: "device_not_verified" }, 401);
    const raw = await c.req.text(), at = Number(c.req.header("x-hub-time")), sig = c.req.header("x-hub-signature") ?? "";
    const row = d.db.query("SELECT name, chat_key, confirm_key FROM assistant_devices WHERE id=?").get(c.req.header("x-hub-device") ?? "") as Record<string, string> | null;
    if (!row) return refuse("this phone is not connected");
    if (!Number.isFinite(at) || Math.abs(now() - at) > SKEW) return refuse("the time of this request is off");
    const url = new URL(c.req.url), message = ["hub1", key === "chat_key" ? "chat" : "confirm", c.req.method, url.pathname + url.search, String(at), sha(raw)].join("\n");
    const bytes = Buffer.from(sig, "base64");
    if (bytes.length !== 64 || !verifySignature("sha256", Buffer.from(message), { key: publicKey(row[key]!), dsaEncoding: "ieee-p1363" }, bytes)) return refuse("the signature does not match");
    // By message, not by signature: ECDSA lets a stranger turn one valid signature into another for the same message.
    const once = `${c.req.header("x-hub-device")}\n${message}`;
    for (const [k, t] of seen) if (now() - t > 2 * SKEW) seen.delete(k);
    if (c.req.method !== "GET" && seen.has(once)) return refuse("this request was already used");
    seen.set(once, now());
    try { const body = raw ? JSON.parse(raw) : {}; return body && typeof body === "object" && !Array.isArray(body) ? { body, phone: row.name! } : c.json({ error: "expected an object" }, 400); }
    catch { return c.json({ error: "invalid JSON" }, 400); }
  };

  app.post("/api/assistant/devices", async (c) => {
    const denied = d.approvalGate(c); if (denied) return denied;
    if (!adding.take("all").ok) return c.json({ error: "too many attempts, try again later" }, 429);
    const b = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
    if (typeof b.name !== "string" || !b.name.trim() || b.name.length > 60 || /[\p{C}\p{Zl}\p{Zp}]/u.test(b.name)) return c.json({ error: "name is required" }, 400);
    try { publicKey(String(b.chatKey)); publicKey(String(b.confirmKey)); } catch { return c.json({ error: "chatKey and confirmKey must be P-256 public keys" }, 400); }
    if (b.chatKey === b.confirmKey) return c.json({ error: "the two keys must differ" }, 400);
    if (!d.passphrase) return c.json({ error: "vault is not configured" }, 503);
    if (typeof b.passphrase !== "string" || !d.passphrase(b.passphrase)) return c.json({ error: "wrong passphrase" }, 401);
    const id = randomUUID();
    d.db.query("INSERT INTO assistant_devices (id, name, chat_key, confirm_key, created_at) VALUES (?,?,?,?,?)").run(id, b.name, String(b.chatKey), String(b.confirmKey), now());
    // Not `important`: that repeats every half a minute until it is acknowledged, and the Hub cannot acknowledge.
    d.notify("A phone was connected", `${b.name}: it can confirm in your name.`, { needsOwner: true });
    return c.json({ id, ...(d.chat ? { chat: d.chat } : {}) });
  });
  // Without an assistant there is no list: the Hub takes 404 here as "no assistant" and hides its chat.
  app.get("/api/assistant/devices", (c) => d.approvalGate(c) ?? (d.chat === undefined ? c.json({ error: "no assistant" }, 404) : c.json(d.db.query("SELECT id, name, created_at FROM assistant_devices ORDER BY created_at").all())));
  // Taking access away is always allowed from a trusted device; giving it is not.
  app.delete("/api/assistant/devices/:id", (c) => {
    const denied = d.approvalGate(c); if (denied) return denied;
    return d.db.query("DELETE FROM assistant_devices WHERE id=?").run(c.req.param("id")).changes ? c.body(null, 204) : c.json({ error: "unknown device" }, 404);
  });
  return signed;
}

/** 64 bytes, x and y, base64: what CryptoKit calls rawRepresentation. */
function publicKey(raw: string) {
  const b = Buffer.from(raw, "base64");
  if (b.length !== 64) throw new Error("bad key");
  return createPublicKey({ key: { kty: "EC", crv: "P-256", x: b.subarray(0, 32).toString("base64url"), y: b.subarray(32).toString("base64url") }, format: "jwk" });
}
