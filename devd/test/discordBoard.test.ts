import { expect, test } from "bun:test";
import type { AccountView } from "../src/accounts";
import type { CodexAccountView } from "../src/codexAccounts";
import { ACCOUNT_POOL_DEFAULTS } from "../src/config";
import { renderBoard, type Board } from "../src/discordBoard";

const NOW = Date.UTC(2026, 11, 8, 10, 0);
const HOUR = 3600_000;
const S = ACCOUNT_POOL_DEFAULTS;
const sec = (ms: number) => Math.floor(ms / 1000);

const acc = (id: string, five: number | null, over: Partial<AccountView> = {}): AccountView => ({
  id, label: `${id}@example.com (${id}@example.com's Organization) (Max 20x)`, disabled: false, quarantined: false,
  fiveHourPct: five, fiveHourResetsAt: NOW + HOUR,
  sevenDayPct: 10, sevenDayResetsAt: NOW + 50 * HOUR,
  limits: [], fetchedAt: NOW - 60_000, error: null, errorCount: 0, orgId: null, observedOrgId: null, leases: [], subscription: null, ...over,
});

const codex = (label: string, usedPct: number | null, over: Partial<CodexAccountView> = {}): CodexAccountView => ({
  id: `cx-${label}`, label, isDefault: false, disabled: false, sharedUsageWith: [],
  usage: {
    state: "ok", planType: "prolite", credits: null, limitReached: null, fetchedAt: NOW - 30_000, error: null,
    windows: [{ kind: "primary", usedPct, windowMinutes: 10080, resetsAt: NOW + 70 * HOUR }],
  },
  ...over,
});

const all = (b: Board) => b.messages.flatMap((m) => m.embeds);
const card = (b: Board, name: string) => all(b).find((e) => e.title?.includes(name));
const titles = (b: Board) => all(b).map((e) => e.title?.replace(/^\S+ /, ""));
const text = (b: Board) => JSON.stringify(b);

test("title from config heads the Claude message with a legend; Codex is a separate message below", () => {
  const m = renderBoard([acc("admin", 20)], [codex("Team", 5)], { ...S, discordBoardTitle: "Team AI Accounts" }, NOW);
  expect(m.messages.length).toBe(2);
  expect(m.messages[0].content).toBe("## Team AI Accounts\n-# Procenta = vyčerpaná část limitu (100 % = nic nezbývá)\n-# Nahoře = používat přednostně (má volno a týdenní limit se mu resetuje nejdřív)\n### Claude");
  expect(m.messages[1].content).toBe("### Codex");
  expect(m.messages[1].embeds.map((e) => e.title)).toEqual(["🟢 Team"]);
  expect(renderBoard([], [], S, NOW).messages[0].content.startsWith("## AI Accounts\n")).toBe(true);
  expect(card(m, "admin@example.com")!.author).toEqual({ name: "Claude" });
  expect(text(m)).not.toContain("Organization");
  expect(text(m)).not.toContain("Přepni");
});

test("cards are ordered: soonest weekly reset with room first, weekly-exhausted after, Claude before Codex", () => {
  const m = renderBoard([
    acc("late", 10, { sevenDayResetsAt: NOW + 100 * HOUR }),
    acc("full", 10, { sevenDayPct: 95, sevenDayResetsAt: NOW + 10 * HOUR }),
    acc("soon", 10, { sevenDayResetsAt: NOW + 20 * HOUR }),
  ], [codex("Team", 5)], S, NOW);
  expect(titles(m)).toEqual(["soon@example.com", "late@example.com", "full@example.com", "Team"]);
  expect(m.messages[1].embeds[0].author).toEqual({ name: "Codex" });
});

test("each window shows its percentage and reset as Discord timestamps", () => {
  const c = card(renderBoard([acc("a", 18)], [], S, NOW), "a@example.com")!;
  expect(c.description).toContain("**5h** `▰▰▱▱▱▱▱▱▱▱` 18 %");
  expect(c.description).toContain(`<t:${sec(NOW + HOUR)}:R>`);
  expect(c.description).toContain("**Týden**");
  expect(c.description).toContain(`<t:${sec(NOW + 50 * HOUR)}:f>`);
});

test("excluded accounts and the Codex host login appear nowhere", () => {
  const s = { ...S, discordExcludeAccountIds: ["personal", "cx-Mine"] };
  const m = renderBoard([acc("personal", 5), acc("team", 40)],
    [codex("Mine", 10), codex("Host", 10, { id: "default", isDefault: true }), codex("Team", 10)], s, NOW);
  expect(text(m)).not.toContain("personal");
  expect(text(m)).not.toContain("Mine");
  expect(text(m)).not.toContain("Host");
  expect(all(m).length).toBe(2);
});

test("card colour and dot follow the worst window; exhausted shows ⛔", () => {
  const m = renderBoard([acc("full", 95), acc("busy", 70), acc("free", 10)], [], S, NOW);
  expect(card(m, "full@")!.title!.startsWith("🔴")).toBe(true);
  expect(card(m, "full@")!.color).toBe(0xed4245);
  expect(card(m, "full@")!.description).toContain("⛔");
  expect(card(m, "busy@")!.title!.startsWith("🟡")).toBe(true);
  expect(card(m, "free@")!.color).toBe(0x57f287);
});

test("passed reset shows 0 % and no reset time; unknown is —, never 0", () => {
  const c = card(renderBoard([acc("a", 95, { fiveHourResetsAt: NOW - 1000 })], [], S, NOW), "a@")!;
  expect(c.description).toContain("**5h** `▱▱▱▱▱▱▱▱▱▱` 0 %");
  expect(c.description).not.toContain(`<t:${sec(NOW - 1000)}`);
  expect(card(renderBoard([acc("b", null)], [], S, NOW), "b@")!.description).toContain("**5h** —");
});

test("status notes", () => {
  const m = renderBoard([
    acc("d", 10, { disabled: true }),
    acc("q", 10, { quarantined: true }),
    acc("e", null, { sevenDayPct: null, error: "HTTP 401" }),
    acc("n", null, { sevenDayPct: null, fetchedAt: null }),
  ], [codex("Out", null, { usage: { ...codex("x", 1).usage!, state: "signed-out" } })], S, NOW);
  expect(card(m, "d@")!.description).toBe("vypnutý");
  expect(card(m, "q@")!.description).toBe("karanténa");
  expect(card(m, "e@")!.description).toBe("chyba měření");
  expect(card(m, "n@")!.description).toBe("zatím neměřeno");
  expect(card(m, "Out")!.description).toBe("odhlášený");
});

test("Codex limit reported by the API is red even under our threshold", () => {
  const c = codex("Hit", 40);
  const e = card(renderBoard([], [{ ...c, usage: { ...c.usage!, limitReached: "rate_limit" } }], S, NOW), "Hit")!;
  expect(e.title!.startsWith("🔴")).toBe(true);
  expect(e.description).toContain("limit vyčerpán");
});

test("names are markdown-escaped; leases never appear", () => {
  const m = renderBoard([acc("a_b", 10, { label: "a_b*c@example.com", leases: [{ client: "devbox", sessionId: "dev-x", label: "secret/repo", createdAt: NOW }] })], [], S, NOW);
  expect(m.messages[0].embeds[0].title).toContain("a\\_b\\*c@example.com");
  expect(text(m)).not.toContain("secret");
  expect(text(m)).not.toContain("dev-x");
});

test("each section's last card carries its newest measurement; none measured → none", () => {
  const m = renderBoard([acc("a", 10, { fetchedAt: NOW - 120_000 }), acc("b", 10, { fetchedAt: NOW - 200_000 })], [codex("C", 5)], S, NOW);
  expect(m.messages[0].embeds[0].timestamp).toBeUndefined();
  expect(m.messages[0].embeds[1].footer?.text).toBe("Aktualizováno");
  expect(m.messages[0].embeds[1].timestamp).toBe(new Date(NOW - 120_000).toISOString());
  expect(m.messages[1].embeds[0].timestamp).toBe(new Date(NOW - 30_000).toISOString());
  expect(renderBoard([acc("n", null, { sevenDayPct: null, fetchedAt: null })], [], S, NOW).messages[0].embeds[0].timestamp).toBeUndefined();
});

test("a section with no account says so instead of an empty message", () => {
  const m = renderBoard([acc("a", 10)], [], S, NOW);
  expect(m.messages[1]).toEqual({ content: "### Codex\n-# žádný účet", embeds: [] });
});

test("more than 10 accounts in a section: 9 cards and a '+N dalších' card naming the rest, within Discord's limits", () => {
  const m = renderBoard(Array.from({ length: 14 }, (_, i) => acc(`account-number-${i}`, 50)), [codex("C", 5)], S, NOW);
  const claude = m.messages[0].embeds;
  expect(claude.length).toBe(10);
  expect(claude[9].description.startsWith("+5 dalších: ")).toBe(true);
  expect(claude[9].description.split(", ").length).toBe(5);
  expect(claude[9].footer?.text).toBe("Aktualizováno");
  expect(m.messages[1].embeds.length).toBe(1);
  for (const msg of m.messages) expect(JSON.stringify(msg).length).toBeLessThan(6000);
});
