import { expect, test } from "bun:test";
import type { AccountView } from "../src/accounts";
import type { CodexAccountView } from "../src/codexAccounts";
import { ACCOUNT_POOL_DEFAULTS } from "../src/config";
import { renderBoard, type BoardMessage } from "../src/discordBoard";

const NOW = Date.UTC(2026, 11, 8, 10, 0);
const HOUR = 3600_000;
const S = ACCOUNT_POOL_DEFAULTS;
const sec = (ms: number) => Math.floor(ms / 1000);

const acc = (id: string, five: number | null, over: Partial<AccountView> = {}): AccountView => ({
  id, label: `${id}@example.com (${id}@example.com's Organization) (Max 20x)`, disabled: false, quarantined: false,
  fiveHourPct: five, fiveHourResetsAt: NOW + HOUR,
  sevenDayPct: 10, sevenDayResetsAt: NOW + 50 * HOUR,
  limits: [], fetchedAt: NOW - 60_000, error: null, errorCount: 0, orgId: null, observedOrgId: null, leases: [], ...over,
});

const codex = (label: string, usedPct: number | null, over: Partial<CodexAccountView> = {}): CodexAccountView => ({
  id: `cx-${label}`, label, isDefault: false, disabled: false, sharedUsageWith: [],
  usage: {
    state: "ok", planType: "prolite", credits: null, limitReached: null, fetchedAt: NOW - 30_000, error: null,
    windows: [{ kind: "primary", usedPct, windowMinutes: 10080, resetsAt: NOW + 70 * HOUR }],
  },
  ...over,
});

const fields = (m: BoardMessage) => m.embeds.flatMap((e) => e.fields);
const fieldOf = (m: BoardMessage, name: string) => fields(m).find((f) => f.name.includes(name));
const text = (m: BoardMessage) => JSON.stringify(m);

test("title from config, Claude accounts named by e-mail, no switch recommendation", () => {
  const m = renderBoard([acc("admin", 20)], [], { ...S, discordBoardTitle: "Team AI Accounts" }, NOW);
  expect(m.embeds[0].title).toBe("Team AI Accounts");
  expect(renderBoard([], [], S, NOW).embeds[0].title).toBe("AI Accounts");
  expect(fieldOf(m, "admin@example.com")).toBeDefined();
  expect(text(m)).not.toContain("Organization");
  expect(text(m)).not.toContain("Přepni");
});

test("each window shows its percentage and reset as Discord timestamps", () => {
  const f = fieldOf(renderBoard([acc("a", 18)], [], S, NOW), "a@example.com")!;
  expect(f.value).toContain("**5h**");
  expect(f.value).toContain("18 %");
  expect(f.value).toContain(`<t:${sec(NOW + HOUR)}:R>`);
  expect(f.value).toContain("**Týden**");
  expect(f.value).toContain(`<t:${sec(NOW + 50 * HOUR)}:f>`);
});

test("excluded accounts appear nowhere (Claude and Codex)", () => {
  const s = { ...S, discordExcludeAccountIds: ["personal", "cx-Mine"] };
  const m = renderBoard([acc("personal", 5), acc("team", 40)], [codex("Mine", 10), codex("Team", 10)], s, NOW);
  expect(text(m)).not.toContain("personal");
  expect(text(m)).not.toContain("Mine");
  expect(fields(m).length).toBe(2);
});

test("exhausted window is red with ⛔, past spillover is yellow, otherwise green", () => {
  const m = renderBoard([acc("full", 95), acc("busy", 70), acc("free", 10)], [], S, NOW);
  expect(fieldOf(m, "full@")!.name.startsWith("🔴")).toBe(true);
  expect(fieldOf(m, "full@")!.value).toContain("⛔");
  expect(fieldOf(m, "busy@")!.name.startsWith("🟡")).toBe(true);
  expect(fieldOf(m, "free@")!.name.startsWith("🟢")).toBe(true);
});

test("passed reset shows 0 % and no reset time", () => {
  const f = fieldOf(renderBoard([acc("a", 95, { fiveHourResetsAt: NOW - 1000 })], [], S, NOW), "a@")!;
  expect(f.value).toContain("**5h** `▱▱▱▱▱▱▱▱▱▱` 0 %");
  expect(f.value).not.toContain(`<t:${sec(NOW - 1000)}`);
  expect(f.name.startsWith("🟢")).toBe(true);
});

test("unknown values are —, never 0", () => {
  const f = fieldOf(renderBoard([acc("a", null)], [], S, NOW), "a@")!;
  expect(f.value).toContain("**5h** —");
});

test("status notes", () => {
  const m = renderBoard([
    acc("d", 10, { disabled: true }),
    acc("q", 10, { quarantined: true }),
    acc("e", null, { sevenDayPct: null, error: "HTTP 401" }),
    acc("n", null, { sevenDayPct: null, fetchedAt: null }),
  ], [codex("Out", null, { usage: { ...codex("x", 1).usage!, state: "signed-out" } })], S, NOW);
  expect(fieldOf(m, "d@")!.value).toBe("vypnutý");
  expect(fieldOf(m, "q@")!.value).toBe("karanténa");
  expect(fieldOf(m, "e@")!.value).toBe("chyba měření");
  expect(fieldOf(m, "n@")!.value).toBe("zatím neměřeno");
  expect(fieldOf(m, "Out")!.value).toBe("odhlášený");
});

test("Codex accounts get their own embed with their windows", () => {
  const m = renderBoard([acc("a", 10)], [codex("Team", 45)], S, NOW);
  expect(m.embeds.length).toBe(2);
  expect(m.embeds[1].description).toBe("**Codex**");
  const f = fieldOf(m, "Team")!;
  expect(f.value).toContain("**Týden**");
  expect(f.value).toContain("45 %");
  expect(f.value).toContain(`<t:${sec(NOW + 70 * HOUR)}:R>`);
});

test("Codex limit reported by the API is red even under our threshold", () => {
  const c = codex("Hit", 40);
  const f = fieldOf(renderBoard([], [{ ...c, usage: { ...c.usage!, limitReached: "rate_limit" } }], S, NOW), "Hit")!;
  expect(f.name.startsWith("🔴")).toBe(true);
  expect(f.value).toContain("limit vyčerpán");
});

test("names are markdown-escaped; leases never appear", () => {
  const m = renderBoard([acc("a_b", 10, { label: "a_b*c@example.com", leases: [{ client: "devbox", sessionId: "dev-x", label: "secret/repo", createdAt: NOW }] })], [], S, NOW);
  expect(fields(m)[0].name).toContain("a\\_b\\*c@example.com");
  expect(text(m)).not.toContain("secret");
  expect(text(m)).not.toContain("dev-x");
});

test("footer timestamp is the newest measurement, on the last embed; none measured → none", () => {
  const m = renderBoard([acc("a", 10, { fetchedAt: NOW - 120_000 })], [codex("C", 5)], S, NOW);
  expect(m.embeds[0].timestamp).toBeUndefined();
  expect(m.embeds[1].timestamp).toBe(new Date(NOW - 30_000).toISOString());
  expect(m.embeds[1].footer?.text).toBe("Aktualizováno");
  expect(renderBoard([acc("n", null, { sevenDayPct: null, fetchedAt: null })], [], S, NOW).embeds[0].timestamp).toBeUndefined();
});

test("fits Discord's embed limits with 25 accounts", () => {
  const m = renderBoard(Array.from({ length: 25 }, (_, i) => acc(`account-number-${i}`, 50)), [codex("C", 5)], S, NOW);
  for (const e of m.embeds) expect(e.fields.length).toBeLessThanOrEqual(25);
  expect(text(m).length).toBeLessThan(6000);
});

test("the Codex default (host) login is never shown — the pool skips it too", () => {
  const m = renderBoard([], [codex("Host", 10, { id: "default", isDefault: true }), codex("Team", 10)], S, NOW);
  expect(text(m)).not.toContain("Host");
  expect(fieldOf(m, "Team")).toBeDefined();
});

test("more than 25 accounts: 24 tiles and a '+N dalších' tile, so Discord never rejects the board", () => {
  const m = renderBoard(Array.from({ length: 30 }, (_, i) => acc(`a${i}`, 10)), [], S, NOW);
  expect(m.embeds[0].fields.length).toBe(25);
  expect(m.embeds[0].fields[24].value).toContain("+6 dalších");
});
