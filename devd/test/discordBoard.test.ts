import { expect, test } from "bun:test";
import type { AccountView } from "../src/accounts";
import { ACCOUNT_POOL_DEFAULTS } from "../src/config";
import { boardPick, renderBoard } from "../src/discordBoard";

// Tuesday 2026-12-08 11:00 in Prague (CET, UTC+1).
const NOW = Date.UTC(2026, 11, 8, 10, 0);
const HOUR = 3600_000;
const TZ = "Europe/Prague";
const S = ACCOUNT_POOL_DEFAULTS;

const acc = (id: string, five: number | null, over: Partial<AccountView> = {}): AccountView => ({
  id, label: `${id}@x.cz`, disabled: false, quarantined: false,
  fiveHourPct: five, fiveHourResetsAt: NOW + HOUR,
  sevenDayPct: 10, sevenDayResetsAt: NOW + 50 * HOUR,
  limits: [], fetchedAt: NOW - 60_000, error: null, errorCount: 0, orgId: null, observedOrgId: null, leases: [], ...over,
});

const row = (out: string, label: string) => out.split("\n").find((l) => l.startsWith(label + " ")) ?? "";

test("excluded account appears nowhere, even when it is preferred or solo", () => {
  const s = { ...S, preferredAccountId: "personal", soloAccountId: "personal", discordExcludeAccountIds: ["personal"] };
  const views = [acc("personal", 5, { label: "me@example.com" }), acc("team", 40)];
  const out = renderBoard(views, s, NOW, TZ);
  expect(out).not.toContain("personal");
  expect(out).toContain("➡️ Přepni na: **team**");
  expect(boardPick(views, s, NOW).accountId).toBe("team");
});

test("pick is the policy's pick", () => {
  const out = renderBoard([acc("a", 95), acc("b", 30), acc("c", 10)], S, NOW, TZ);
  expect(out).toContain("➡️ Přepni na: **c**");
});

test("all exhausted names the soonest-clearing account", () => {
  const out = renderBoard([
    acc("late", 95, { fiveHourResetsAt: NOW + 3 * HOUR }),
    acc("early", 99, { fiveHourResetsAt: NOW + HOUR }),
  ], S, NOW, TZ);
  expect(out).toContain("⛔ Všechny účty jsou vyčerpané – nejdřív se uvolní **early**");
});

test("no usable account says so", () => {
  const out = renderBoard([acc("a", 10, { disabled: true })], S, NOW, TZ);
  expect(out).toContain("⛔ Žádný účet k dispozici");
});

test("exhausted window is marked with !", () => {
  expect(row(renderBoard([acc("a", 95)], S, NOW, TZ), "a")).toContain("95%!");
});

test("passed reset shows 0% and —", () => {
  const r = row(renderBoard([acc("a", 95, { fiveHourResetsAt: NOW - 1000 })], S, NOW, TZ), "a");
  expect(r).not.toContain("95%");
  expect(r).toMatch(/^a\s+0%\s+—\s/);
});

test("reset today is HH:MM, later this week is weekday HH:MM, further is D.M.", () => {
  const thuNine = Date.UTC(2026, 11, 10, 8, 0);   // Thursday 09:00 Prague
  const r = row(renderBoard([acc("a", 20, { fiveHourResetsAt: NOW + 5 * HOUR + 20 * 60_000, sevenDayResetsAt: thuNine })], S, NOW, TZ), "a");
  expect(r).toContain("16:20");
  expect(r).toContain("čt 09:00");
  const far = Date.UTC(2026, 11, 20, 8, 0);
  expect(row(renderBoard([acc("a", 20, { sevenDayResetsAt: far })], S, NOW, TZ), "a")).toContain("20.12. 09:00");
});

test("unknown values are —, never 0", () => {
  const r = row(renderBoard([acc("a", 20, { sevenDayPct: null, sevenDayResetsAt: null })], S, NOW, TZ), "a");
  expect(r).toMatch(/20%\s+12:00\s+—\s+—$/);
  expect(r).not.toMatch(/\s0%/);
});

test("status notes", () => {
  const out = renderBoard([
    acc("d", 10, { disabled: true }),
    acc("q", 10, { quarantined: true }),
    acc("e", null, { sevenDayPct: null, error: "HTTP 401" }),
    acc("n", null, { sevenDayPct: null, fetchedAt: null }),
  ], S, NOW, TZ);
  expect(row(out, "d")).toContain("vypnutý");
  expect(row(out, "q")).toContain("karanténa");
  expect(row(out, "e")).toContain("chyba měření");
  expect(row(out, "n")).toContain("zatím neměřeno");
});

test("accounts are shown by id (labels are e-mails and never leave the server), without backticks", () => {
  const out = renderBoard([acc("we`ird", 10, { label: "admin@example.com (Org) (Max 20x)" })], S, NOW, TZ);
  expect(row(out, "weird")).not.toBe("");
  expect(out).not.toContain("admin");
  expect(out).not.toContain("@");
  expect(out.split("`").length - 1).toBe(6);
});

test("solo mode, pins and the preferred account don't steer the pick — they route devbox sessions, not people", () => {
  const s = { ...S, soloAccountId: "a", preferredAccountId: "a", projectAccounts: { games: "c" } };
  const out = renderBoard([acc("a", 80), acc("b", 30), acc("c", 10)], s, NOW, TZ);
  expect(out).toContain("➡️ Přepni na: **c**");
});

test("no leases in the output", () => {
  const out = renderBoard([acc("a", 10, { leases: [{ client: "devbox", sessionId: "dev-x", label: "secret/repo", createdAt: NOW }] })], S, NOW, TZ);
  expect(out).not.toContain("secret");
  expect(out).not.toContain("dev-x");
});

test("25 accounts fit Discord's 2000-char limit", () => {
  const views = Array.from({ length: 25 }, (_, i) => acc(`account-number-${i}`, 50));
  expect(renderBoard(views, S, NOW, TZ).length).toBeLessThan(2000);
});

test("measured time is the newest measurement; none measured → no timestamp", () => {
  const out = renderBoard([acc("a", 10, { fetchedAt: NOW - 120_000 }), acc("b", 10, { fetchedAt: NOW - 60_000 })], S, NOW, TZ);
  expect(out.split("\n")[0]).toBe(`**Claude účty** · měřeno <t:${Math.floor((NOW - 60_000) / 1000)}:R>`);
  expect(renderBoard([acc("n", null, { sevenDayPct: null, fetchedAt: null })], S, NOW, TZ)).not.toContain("<t:");
});
