// The owner's assistant in an Orca project (infra/orca): talking to it from the owner's phone, and handing work from it to
// the agents of another project. Off unless DEVD_ASSISTANT names the project and the chat.
//
// The assistant knows the owner's private life, so two things differ from every other route here:
//  - The address is not enough to read the chat or to speak as the owner. Agents run on trusted machines too, so each phone
//    has keys of its own and signs every request (`signed`). Adding a phone takes the vault passphrase.
//  - The assistant can never send anything itself. It files a text, the owner sees exactly that text, and only the key
//    behind Face ID lets it out. Back comes one word of state, never what the other agent wrote.
// Texts are never logged and never go into a notification. A text that was refused or expired is deleted.
import { createHash, createPublicKey, randomUUID, verify as verifySignature } from "node:crypto";
import type { Database } from "bun:sqlite";
import type { Context, Hono } from "hono";
import type { NotifyFn } from "./agentEvents";
import { orcaCaller, orcaSession, type OrcaProject } from "./orcaGate";
import { createRateLimiter } from "./rateLimit";
import type { RunOpts, RunResult } from "./proc";

export interface AssistantConfig { project: string; chat: string }
/** `project:Chat name`. Anything else is a mistake in the configuration, not "off". */
export function parseAssistant(raw: string | undefined): AssistantConfig | undefined {
  if (!raw) return undefined;
  const m = /^([a-z][a-z0-9-]{0,30}):(\S(?:.{0,58}\S)?)$/u.exec(raw);
  if (!m) throw new Error("DEVD_ASSISTANT must be PROJECT:CHAT NAME");
  return { project: m[1]!, chat: m[2]! };
}

export interface AssistantDeps {
  db: Database;
  config: AssistantConfig;
  project: (name: string) => OrcaProject | undefined;
  run: (cmd: string[], o: RunOpts) => Promise<RunResult>;
  notify: NotifyFn;
  /** Is this the passphrase of the vault? Undefined without a vault: then no phone can be added. */
  passphrase?: (phrase: string) => boolean;
  /** Address of a trusted device; the same gate as for approvals. */
  approvalGate: (c: Context) => Response | null;
  now?: () => number;
  sweepMs?: number;
}

export interface Handoff {
  id: number; ts: number; session_id: string; kind: "task" | "watch"; target: string; title: string; text: string | null;
  digest: string; status: "pending" | "delivering" | "delivered" | "rejected" | "expired" | "failed" | "unknown"; decided_at: number | null; error: string | null;
}
const sha = (s: string) => createHash("sha256").update(s).digest("hex");
export const handoffDigest = (h: Pick<Handoff, "kind" | "target" | "title" | "text">): string => sha(JSON.stringify([h.kind, h.target, h.title, h.text]));

const LIFETIME = 24 * 3_600_000, SKEW = 2 * 60_000, MAX_TEXT = 4000, MAX_WAITING = 10, DAY = 24 * 3_600_000, KEEP = 30 * 24 * 3_600_000;
// The owner approves what they see, so only characters that look like themselves may pass: ASCII, Latin letters with accents
// and the punctuation of Czech text. A list of what is allowed, because lists of look-alikes never end (Cyrillic а, U+2010, …).
const PLAIN = /[\n -~\u00a0-\u017f\u01a0\u01a1\u01af\u01b0\u01cd-\u01dc\u0218-\u021b\u1e00-\u1eff„“”‚‘’‹›–—…•€™→←↑↓≤≥≠≈✓✗]/u;
// Inside those ranges: spaces and signs nobody sees or could take for another, and letters that are another one in disguise.
const NOT_PLAIN = /[\u00a0\u00ad\u00a8\u00aa\u00af\u00b4\u00b7\u00b8\u00ba\u0131-\u0133\u0138\u013f\u0140\u0149\u017f\u1e9a-\u1e9d\u1efa-\u1eff]/u;
const MAX_LINES = 120;
const SCRIPTS_SEEN = ["Cyrillic", "Greek", "Hebrew", "Arabic", "Armenian", "Cherokee"].map((n) => [n, new RegExp(`\\p{Script=${n}}`, "u")] as const);
function describe(ch: string): string {
  const code = `U+${ch.codePointAt(0)!.toString(16).toUpperCase().padStart(4, "0")}`;
  if (/\p{M}/u.test(ch)) return `${code}, a combining mark; write the letter with its accent as one character (NFC)`;
  if (/\p{Default_Ignorable_Code_Point}|\p{C}|\u2800/u.test(ch)) return `${code}, an invisible character`;
  if (/\p{Z}/u.test(ch)) return `${code}, a space that is not the ordinary one`;
  if (/\p{Pd}|\u2212/u.test(ch)) return `${code} "${ch}", a kind of dash; use - or –`;
  const script = SCRIPTS_SEEN.find(([, re]) => re.test(ch))?.[0];
  return `${code} "${ch}", ${script ? `a ${script} character` : /\p{L}|\p{N}/u.test(ch) ? "not an ordinary Latin letter or digit" : "a sign that is not on the list of ordinary ones"}`;
}
/** Why this may not be shown for approval, precise enough for the assistant to correct it; null when it may. */
export function unclear(v: unknown, max: number, lines: boolean): string | null {
  if (typeof v !== "string" || !v.trim()) return "a text is required";
  if (v.length > max) return `at most ${max} characters, this has ${v.length}`;
  let line = 1, column = 0;
  for (const ch of v) {
    column++;
    if (ch === "\n" && !lines) return "one line only";
    if (!PLAIN.test(ch) || NOT_PLAIN.test(ch)) return `line ${line}, character ${column}: ${describe(ch)}`;
    if (ch === "\n") { line++; column = 0; }
  }
  const at = v.search(/ (?=\n|$)/);
  if (at >= 0) return `line ${v.slice(0, at).split("\n").length}: a space at the end of the line`;
  if (/\n{4}/.test(v)) return "at most two blank lines in a row";
  return line > MAX_LINES ? `at most ${MAX_LINES} lines, this has ${line}` : null;
}

/** What usually is private. It only draws the owner's attention; the text itself is what gets approved. */
export function privateHints(s: string): string[] {
  const hints: string[] = [];
  if (/[^\s@]+@[^\s@]+\.[^\s@]+/.test(s)) hints.push("e-mail address");
  if (/(?:\+\d{1,3}[ -]?)?(?<!\d)\d{3}[ -]?\d{3}[ -]?\d{3}(?!\d)/.test(s)) hints.push("phone number");
  if (/(?<!\d)\d{6}\/\d{3,4}(?!\d)/.test(s)) hints.push("birth number");
  if (/(?<!\d)(?:\d{1,6}-)?\d{2,10}\/\d{4}(?!\d)|\b[A-Z]{2}\d{2}(?: ?[A-Z0-9]{4}){3,}/.test(s)) hints.push("bank account");
  if (/(?<!\d)\d[\d ]{0,9}\s?(?:Kč|CZK|EUR|€)/.test(s)) hints.push("amount of money");
  return hints;
}

// Scripts for the containers. Every text comes on stdin; nothing from outside is ever part of a command.
const FROM_PHONE = "[Z telefonu]", FROM_ASSISTANT = "[Předáno od asistenta, text schválil majitel]";
const pickByTitle = `id=$(orca-ide agent list --json </dev/null | jq -r --arg t "$1" '[.result.agents[]|select(.kind=="chat" and .title==$t)]|sort_by(.updatedAt)|last|.orcaSessionId // empty'); [ -n "$id" ] || exit 44; `;
const pickDispatcher = `id=$(orca-ide agent list --json </dev/null | jq -r '[.result.agents[]|select(.kind=="chat" and (.worktreeId|endswith("::/home/dev/dispatcher")))]|sort_by(.updatedAt)|last|.orcaSessionId // empty'); [ -n "$id" ] || exit 44; `;
const SEND = `text=$(cat); orca-ide agent send "$id" "$text" --json </dev/null`;
const SCRIPTS = {
  say: `${pickByTitle}${SEND}`,
  read: `${pickByTitle}orca-ide agent read "$id" --limit 60 --json </dev/null`,
  wait: `orca-ide agent wait "$1" --timeout 600 --json </dev/null`,
  hand: `${pickDispatcher}${SEND}`,
  state: `${pickDispatcher}orca-ide agent list --json </dev/null | jq -r --arg id "$id" '.result.agents[]|select(.orcaSessionId==$id)|.state'`,
  watch: `orca-watch add`,
};

/** It is not known whether the text arrived; only the owner can find out. */
class Unsure extends Error { constructor(message: string, readonly timedOut = false) { super(message); } }

export interface ChatEntry { from: "owner" | "assistant"; phone: boolean; text: string }

export function registerAssistant(app: Hono, d: AssistantDeps): void {
  const now = d.now ?? Date.now, seen = new Map<string, number>();
  const adding = createRateLimiter(5, 10 * 60_000, now), saying = createRateLimiter(30, 10 * 60_000, now);
  // Unknown whether it arrived; sending again on its own could do the work twice.
  d.db.query("UPDATE handoffs SET status='unknown', error='devd was restarted meanwhile' WHERE status='delivering'").run();

  const inside = async (project: string, script: string, args: string[], stdin = "", timeoutMs = 30_000): Promise<string> => {
    const r = await d.run(["docker", "exec", "-i", "-u", "dev", `orca-${project}`, "bash", "-lc", script, "bash", ...args], { stdin, timeoutMs, maxStdout: 2_000_000 });
    // The output may hold private text, so an error carries only a code.
    if (r.code === 44) throw new Error("the chat is not open in Orca");
    if (r.code === 45) throw new Error("a watch with this id already exists");
    if (r.timedOut) throw new Unsure("Orca did not answer in time", true);
    if (r.code !== 0) throw new Unsure(`the command in the container failed (code ${r.code})`);
    return r.stdout;
  };
  const sent = (out: string): string => {
    let r: { ok?: boolean; result?: { requestId?: string } } | null;
    try { r = JSON.parse(out); } catch { throw new Unsure("Orca sent an answer that makes no sense"); }
    if (typeof r?.ok !== "boolean") throw new Unsure("Orca sent an answer that makes no sense");
    if (!r.ok) throw new Error("Orca did not accept the message");
    return r.result?.requestId ?? "";
  };
  const failure = (c: Context, e: unknown) => c.json({ error: e instanceof SyntaxError ? "Orca sent an answer that makes no sense" : (e as Error).message }, 502);

  /** A trusted address and a signature by one of the owner's phones. Returns the body, or the refusal. */
  const signed = async (c: Context, key: "chat_key" | "confirm_key"): Promise<{ body: Record<string, unknown> } | Response> => {
    const denied = d.approvalGate(c); if (denied) return denied;
    const refuse = (why: string) => c.json({ error: why, code: "device_not_verified" }, 401);
    const raw = await c.req.text(), at = Number(c.req.header("x-hub-time")), sig = c.req.header("x-hub-signature") ?? "";
    const row = d.db.query("SELECT chat_key, confirm_key FROM assistant_devices WHERE id=?").get(c.req.header("x-hub-device") ?? "") as Record<string, string> | null;
    if (!row) return refuse("this phone is not connected to the assistant");
    if (!Number.isFinite(at) || Math.abs(now() - at) > SKEW) return refuse("the time of this request is off");
    const url = new URL(c.req.url), message = ["hub1", key === "chat_key" ? "chat" : "confirm", c.req.method, url.pathname + url.search, String(at), sha(raw)].join("\n");
    const bytes = Buffer.from(sig, "base64");
    if (bytes.length !== 64 || !verifySignature("sha256", Buffer.from(message), { key: publicKey(row[key]!), dsaEncoding: "ieee-p1363" }, bytes)) return refuse("the signature does not match");
    // By message, not by signature: ECDSA lets a stranger turn one valid signature into another for the same message.
    const once = `${c.req.header("x-hub-device")}\n${message}`;
    for (const [k, t] of seen) if (now() - t > 2 * SKEW) seen.delete(k);
    if (c.req.method !== "GET" && seen.has(once)) return refuse("this request was already used");
    seen.set(once, now());
    try { const body = raw ? JSON.parse(raw) : {}; return body && typeof body === "object" && !Array.isArray(body) ? { body } : c.json({ error: "expected an object" }, 400); }
    catch { return c.json({ error: "invalid JSON" }, 400); }
  };

  // --- phones -------------------------------------------------------------------------------------------------------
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
    d.notify("A phone was connected to the assistant", b.name, { important: true, needsOwner: true });
    return c.json({ id, chat: d.config.chat });
  });
  app.get("/api/assistant/devices", (c) => d.approvalGate(c) ?? c.json(d.db.query("SELECT id, name, created_at FROM assistant_devices ORDER BY created_at").all()));
  // Taking access away is always allowed from a trusted device; giving it is not.
  app.delete("/api/assistant/devices/:id", (c) => {
    const denied = d.approvalGate(c); if (denied) return denied;
    return d.db.query("DELETE FROM assistant_devices WHERE id=?").run(c.req.param("id")).changes ? c.body(null, 204) : c.json({ error: "unknown device" }, 404);
  });

  // --- the chat -----------------------------------------------------------------------------------------------------
  app.post("/api/assistant/messages", async (c) => {
    const s = await signed(c, "chat_key"); if (s instanceof Response) return s;
    // The owner's own words: emoji need the joiners that a hand-over may not contain.
    if (typeof s.body.text !== "string" || !s.body.text.trim() || s.body.text.length > MAX_TEXT || /[^\P{Cc}\n\t]/u.test(s.body.text)) return c.json({ error: `text: 1 to ${MAX_TEXT} characters` }, 400);
    if (!saying.take("all").ok) return c.json({ error: "too many messages, try again later" }, 429);
    try {
      // The first line says where it comes from, and a text can never start as an option or a command of the chat.
      const request = sent(await inside(d.config.project, SCRIPTS.say, [d.config.chat], `${FROM_PHONE}\n${s.body.text}`));
      if (request) void inside(d.config.project, SCRIPTS.wait, [request], "", 620_000).then(
        () => d.notify(`${d.config.chat} replied`, "Open the Hub to read it.", { target: { kind: "assistant", id: "chat" } }),
        () => d.notify(`${d.config.chat} has not answered yet`, "Look into the chat.", { target: { kind: "assistant", id: "chat" } }));
      return c.json({ request }, 202);
    } catch (e) { return failure(c, e); }
  });
  app.get("/api/assistant/messages", async (c) => {
    const s = await signed(c, "chat_key"); if (s instanceof Response) return s;
    try {
      const r = (JSON.parse(await inside(d.config.project, SCRIPTS.read, [d.config.chat])) as { result?: { state?: string; entries?: { kind?: string; role?: string; text?: string }[] } }).result;
      if (!Array.isArray(r?.entries)) throw new SyntaxError();
      const entries = r.entries.filter((e) => e.kind === "message" && typeof e.text === "string").map((e): ChatEntry => {
        const phone = e.role === "user" && e.text!.startsWith(`${FROM_PHONE}\n`);
        return { from: e.role === "user" ? "owner" : "assistant", phone, text: phone ? e.text!.slice(FROM_PHONE.length + 1) : e.text! };
      });
      return c.json({ chat: d.config.chat, working: r.state === "working", entries }, 200, { "cache-control": "no-store" });
    } catch (e) { return failure(c, e); }
  });

  // --- handing work over --------------------------------------------------------------------------------------------
  const expire = () => {
    d.db.query("UPDATE handoffs SET status='expired', text=NULL, decided_at=? WHERE status='pending' AND ts<?").run(now(), now() - LIFETIME);
    // The dispatcher's chat has the text; here only the fact stays.
    d.db.query("UPDATE handoffs SET title='', text=NULL, digest='' WHERE digest<>'' AND status NOT IN ('pending','delivering') AND decided_at<?").run(now() - KEEP);
  };
  // Also when nobody asks for anything.
  const sweep = setInterval(() => {
    try { expire(); } catch (e) { if (e instanceof RangeError && /closed database/.test(e.message)) clearInterval(sweep); else console.error("hand-over sweep failed:", (e as Error).message); }
  }, d.sweepMs ?? 3_600_000);
  sweep.unref();
  expire();
  const get = (id: number) => { expire(); return d.db.query("SELECT * FROM handoffs WHERE id=?").get(id) as Handoff | null; };

  // From the assistant's own socket only (orcaGuard); the project's list says where it may hand work to.
  app.post("/api/handoffs", async (c) => {
    const caller = orcaCaller(c), targets = caller === null ? undefined : d.project(caller)?.handoff;
    if (caller !== d.config.project || !targets?.length) return c.json({ error: "this project may not hand work over" }, 403);
    const b = (await c.req.json().catch(() => ({}))) as Record<string, unknown>, kind = b.kind ?? "task";
    if (kind !== "task" && kind !== "watch") return c.json({ error: "kind: task or watch" }, 400);
    if (typeof b.to !== "string" || !targets.includes(b.to)) return c.json({ error: `to: one of ${targets.join(", ")}` }, 400);
    const title = unclear(b.title, 90, false); if (title) return c.json({ error: `title: ${title}` }, 400);
    let body = b.text;
    if (kind === "watch") {
      // Stored the way it is shown and run: no field can hide in formatting. orca-watch checks the meaning.
      try { const v = JSON.parse(String(b.text)); if (!v || typeof v !== "object" || Array.isArray(v)) throw 0; body = JSON.stringify(v, null, 1); } catch { return c.json({ error: "text: criteria as a JSON object" }, 400); }
    }
    const problem = unclear(body, MAX_TEXT, true); if (problem) return c.json({ error: `text: ${problem}` }, 400);
    expire();
    const session = orcaSession(caller), h = { kind, target: b.to, title: b.title as string, text: body as string } as const, digest = handoffDigest(h);
    const same = d.db.query("SELECT id, status FROM handoffs WHERE session_id=? AND digest=? AND status='pending'").get(session, digest);
    if (same) return c.json(same);
    const unsure = d.db.query("SELECT id, status FROM handoffs WHERE digest=? AND status='unknown' ORDER BY id DESC").get(digest) as { id: number } | null;
    if (unsure && b.again !== true) return c.json({ ...unsure, error: "the same hand-over may have been delivered already; ask the owner, then file it with again: true" }, 409);
    if ((d.db.query("SELECT COUNT(*) n FROM handoffs WHERE status='pending'").get() as { n: number }).n >= MAX_WAITING) return c.json({ error: "too many hand-overs already wait for the owner" }, 429);
    const id = Number(d.db.query("INSERT INTO handoffs (ts, session_id, kind, target, title, text, digest, status) VALUES (?,?,?,?,?,?,?,'pending')")
      .run(now(), session, h.kind, h.target, h.title, h.text, digest).lastInsertRowid);
    d.notify(`${d.config.chat} wants to hand work over`, `To: ${h.target}. Read the text in the Hub.`, { target: { kind: "assistant", id: String(id) }, blocked: true });
    return c.json({ id, status: "pending" });
  });
  /** One word about the hand-over and one about the dispatcher. Never an error text or anything the other side wrote. */
  app.get("/api/handoffs/:id", async (c) => {
    const caller = orcaCaller(c), h = get(Number(c.req.param("id")));
    if (caller === null || !h || h.session_id !== orcaSession(caller)) return c.json({ error: "unknown hand-over" }, 404);
    let agent = "unknown";
    if (h.status === "delivered" && h.kind === "task") {
      const word = await inside(h.target, SCRIPTS.state, []).then((s) => s.trim(), () => "");
      agent = { working: "working", blocked: "waits for the owner", waiting: "waits for the owner", done: "idle" }[word] ?? "unknown";
    }
    return c.json({ id: h.id, status: h.status, agent });
  });

  app.get("/api/assistant/handoffs", async (c) => {
    const s = await signed(c, "chat_key"); if (s instanceof Response) return s;
    expire();
    const rows = d.db.query("SELECT * FROM handoffs ORDER BY status IN ('pending','delivering','unknown') DESC, id DESC LIMIT 100").all() as Handoff[];
    // Also a reworded one, but only for a day: a warning that never ends is one nobody reads. The very same text always.
    const lost = rows.filter((h) => h.status === "unknown");
    const repeats = (h: Handoff) => lost.some((u) => u.digest === h.digest || (u.kind === h.kind && u.target === h.target && (u.decided_at ?? u.ts) > now() - DAY));
    return c.json(rows.map((h) => ({ ...h, repeats: h.status === "pending" && repeats(h), hints: privateHints(`${h.title}\n${h.text ?? ""}`) })), 200, { "cache-control": "no-store" });
  });
  app.post("/api/assistant/handoffs/:id/approve", async (c) => {
    const s = await signed(c, "confirm_key"); if (s instanceof Response) return s;
    const h = get(Number(c.req.param("id")));
    if (!h) return c.json({ error: "unknown hand-over" }, 404);
    if (h.status !== "pending" || h.text === null) return c.json({ error: `hand-over is ${h.status}` }, 409);
    // The phone signs the digest of what it showed, and what goes out is checked against it once more.
    if (s.body.digest !== h.digest || handoffDigest(h) !== h.digest) return c.json({ error: "this is not the text you were shown" }, 409);
    // The owner may have taken the permission away since.
    if (!d.project(d.config.project)?.handoff?.includes(h.target)) return c.json({ error: "handing work to this project is no longer allowed" }, 403);
    if (!d.db.query("UPDATE handoffs SET status='delivering', decided_at=? WHERE id=? AND status='pending'").run(now(), h.id).changes) return c.json({ error: "already decided" }, 409);
    const end = (status: Handoff["status"], error: string | null) => d.db.query("UPDATE handoffs SET status=?, error=? WHERE id=?").run(status, error, h.id);
    try {
      if (h.kind === "watch") await inside(h.target, SCRIPTS.watch, [], h.text);
      else sent(await inside(h.target, SCRIPTS.hand, [], `${FROM_ASSISTANT}\n${h.title}\n\n${h.text}`));
      end("delivered", null);
    } catch (e) {
      // A watch is written at the very end, so any refusal but a timeout means that nothing happened.
      const status = e instanceof Unsure && (h.kind === "task" || e.timedOut) ? "unknown" : "failed";
      end(status, (e as Error).message);
      return c.json({ id: h.id, status, error: (e as Error).message }, 502);
    }
    return c.json({ id: h.id, status: "delivered" });
  });
  app.post("/api/assistant/handoffs/:id/reject", async (c) => {
    const s = await signed(c, "chat_key"); if (s instanceof Response) return s;
    expire();
    return d.db.query("UPDATE handoffs SET status='rejected', text=NULL, decided_at=? WHERE id=? AND status='pending'").run(now(), Number(c.req.param("id"))).changes
      ? c.body(null, 204) : c.json({ error: "nothing to reject" }, 409);
  });
}

/** 64 bytes, x and y, base64: what CryptoKit calls rawRepresentation. */
function publicKey(raw: string) {
  const b = Buffer.from(raw, "base64");
  if (b.length !== 64) throw new Error("bad key");
  return createPublicKey({ key: { kty: "EC", crv: "P-256", x: b.subarray(0, 32).toString("base64url"), y: b.subarray(32).toString("base64url") }, format: "jwk" });
}
