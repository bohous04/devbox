// The Discord usage board: every pooled Claude account plus the Codex accounts, their usage and
// when each window resets. A pure function over the account views — the webhook side lives in
// discordWebhook.ts.
//
// One embed ("card") per account, stacked: the colour bar shows its state and the gaps between
// cards separate them. Claude and Codex are two messages, so the sections get a real gap and a
// heading between them (embeds inside one message cannot be spaced apart). `<t:…>` timestamps render in every viewer's own timezone and count down by
// themselves. Cards follow the dashboard's order (shared/accountOrder.ts). Leases are
// deliberately never shown: their labels are `project/repo`.

import { weeklyResetOrder } from "../../shared/accountOrder";
import { effPct, windowOver } from "./accountPolicy";
import { permanentlyUnmeasured, type AccountView } from "./accounts";
import { codexLimitLive, type CodexAccountView } from "./codexAccounts";
import type { AccountPoolSettings } from "./config";

export interface Embed {
  author?: { name: string }; title?: string; description: string; color: number;
  footer?: { text: string }; timestamp?: string;
}
export interface BoardMessage { content: string; embeds: Embed[] }
/** In posting order: Claude, then Codex. */
export interface Board { messages: BoardMessage[] }

const LEGEND = "-# Procenta = vyčerpaná část limitu (100 % = nic nezbývá)\n"
  + "-# Nahoře = používat přednostně (má volno a týdenní limit se mu resetuje nejdřív)";

const BAR_SEGMENTS = 10;
// Discord allows 10 embeds per message; past that the whole message is rejected.
const MAX_EMBEDS = 10;
const COLOR = { ok: 0x57f287, busy: 0xfee75c, full: 0xed4245, none: 0x99aab5 } as const;
type Tone = keyof typeof COLOR;
const DOT: Record<Tone, string> = { ok: "🟢", busy: "🟡", full: "🔴", none: "⚪" };

interface Window { name: string; pct: number | null; resetsAt: number | null }

/** Claude labels read `admin@example.com (admin@example.com's Organization) (Max 20x)`:
 *  the e-mail is the part before the first ` (`. */
function accountName(label: string): string {
  const i = label.indexOf(" (");
  return i > 0 ? label.slice(0, i) : label;
}

function escapeMd(s: string): string {
  return s.replace(/[\\`*_~|>#[\]()<]/g, "\\$&");
}

function bar(pct: number): string {
  const filled = Math.max(0, Math.min(BAR_SEGMENTS, Math.round(pct / 100 * BAR_SEGMENTS)));
  return "▰".repeat(filled) + "▱".repeat(BAR_SEGMENTS - filled);
}

function windowLines(w: Window, now: number, s: AccountPoolSettings): string {
  if (w.pct === null) return `**${w.name}** —`;
  const pct = Math.round(effPct(w.pct, w.resetsAt, now));
  const over = windowOver(w.pct, w.resetsAt, now, s.thresholdPct);
  const head = `**${w.name}** \`${bar(pct)}\` ${pct} %${over ? " ⛔" : ""}`;
  if (w.resetsAt === null || w.resetsAt <= now) return head;
  const t = Math.floor(w.resetsAt / 1000);
  return `${head}\n↻ <t:${t}:R> · <t:${t}:f>`;
}

/** The worst window decides: exhausted → red, past the spillover threshold → yellow. */
function tone(windows: Window[], now: number, s: AccountPoolSettings): Tone {
  if (windows.some((w) => windowOver(w.pct, w.resetsAt, now, s.thresholdPct))) return "full";
  if (windows.some((w) => w.pct !== null && effPct(w.pct, w.resetsAt, now) >= s.spilloverPct)) return "busy";
  return "ok";
}

function card(provider: string, name: string, t: Tone, description: string): Embed {
  return { author: { name: provider }, title: `${DOT[t]} ${escapeMd(name)}`, description, color: COLOR[t] };
}

function claudeCard(v: AccountView, now: number, s: AccountPoolSettings): Embed {
  const name = accountName(v.label);
  const note = v.disabled ? "vypnutý" : v.quarantined ? "karanténa"
    : permanentlyUnmeasured(v) ? "chyba měření" : v.fetchedAt === null ? "zatím neměřeno" : null;
  if (note) return card("Claude", name, "none", note);
  const windows: Window[] = [
    { name: "5h", pct: v.fiveHourPct, resetsAt: v.fiveHourResetsAt },
    { name: "Týden", pct: v.sevenDayPct, resetsAt: v.sevenDayResetsAt },
  ];
  return card("Claude", name, tone(windows, now, s), windows.map((w) => windowLines(w, now, s)).join("\n"));
}

function windowName(minutes: number | null): string {
  if (minutes === 10080) return "Týden";
  if (minutes !== null && minutes > 0 && minutes % 60 === 0) return `${minutes / 60}h`;
  return "Okno";
}

function codexCard(a: CodexAccountView, now: number, s: AccountPoolSettings): Embed {
  const u = a.usage;
  if (a.disabled) return card("Codex", a.label, "none", "vypnutý");
  if (u === null) return card("Codex", a.label, "none", "zatím neměřeno");
  if (u.state === "signed-out") return card("Codex", a.label, "none", "odhlášený");
  if (u.state === "stale-login") return card("Codex", a.label, "none", "přihlášení vypršelo");
  const measured = u.windows.filter((w) => w.usedPct !== null);
  if (u.state === "error" && measured.length === 0) return card("Codex", a.label, "none", "chyba měření");

  const windows: Window[] = u.windows.map((w) => ({ name: windowName(w.windowMinutes), pct: w.usedPct, resetsAt: w.resetsAt }));
  // Codex can report its limit as hit before any window crosses our threshold.
  const limitLive = codexLimitLive(a, now);
  const lines = windows.length ? windows.map((w) => windowLines(w, now, s)).join("\n") : "—";
  return card("Codex", a.label, limitLive ? "full" : tone(windows, now, s), limitLive ? `${lines}\n⛔ limit vyčerpán` : lines);
}

const codexWeekly = (a: CodexAccountView) => a.usage?.windows.find((w) => w.windowMinutes === 10080) ?? null;

/** One section's message: capped cards and the newest measurement on the last card. */
function section(heading: string, cards: Embed[], names: string[], fetchedAt: (number | null)[]): BoardMessage {
  if (cards.length === 0) return { content: `${heading}\n-# žádný účet`, embeds: [] };
  let embeds = cards;
  if (embeds.length > MAX_EMBEDS) {
    // The overflow card names what it hides, so no account silently disappears.
    const hidden = names.slice(MAX_EMBEDS - 1);
    const description = `+${hidden.length} dalších: ${hidden.join(", ")}`.slice(0, 4000);
    embeds = [...embeds.slice(0, MAX_EMBEDS - 1), { description, color: COLOR.none }];
  }
  const measured = fetchedAt.filter((t): t is number => t !== null);
  if (measured.length) {
    const last = embeds[embeds.length - 1];
    last.footer = { text: "Aktualizováno" };
    last.timestamp = new Date(Math.max(...measured)).toISOString();
  }
  return { content: heading, embeds };
}

export function renderBoard(
  claude: AccountView[], codex: CodexAccountView[], s: AccountPoolSettings, now: number,
): Board {
  const excluded = new Set(s.discordExcludeAccountIds);
  const claudeShown = weeklyResetOrder(claude.filter((v) => !excluded.has(v.id)), (v) => ({
    id: v.id, weeklyPct: v.sevenDayPct, weeklyResetsAt: v.sevenDayResetsAt, usable: !v.disabled && !v.quarantined,
  }), now, s.thresholdPct);
  // The default Codex account is the host's own login, which the pool never hands out either.
  const codexShown = weeklyResetOrder(codex.filter((a) => !a.isDefault && !excluded.has(a.id)), (a) => ({
    id: a.id, weeklyPct: codexWeekly(a)?.usedPct ?? null, weeklyResetsAt: codexWeekly(a)?.resetsAt ?? null,
    usable: !a.disabled && a.usage !== null && a.usage.state === "ok",
  }), now, s.thresholdPct);

  return {
    messages: [
      section(`## ${s.discordBoardTitle}\n${LEGEND}\n### Claude`,
        claudeShown.map((v) => claudeCard(v, now, s)),
        claudeShown.map((v) => escapeMd(accountName(v.label))),
        claudeShown.map((v) => v.fetchedAt)),
      section("### Codex",
        codexShown.map((a) => codexCard(a, now, s)),
        codexShown.map((a) => escapeMd(a.label)),
        codexShown.map((a) => a.usage?.fetchedAt ?? null)),
    ],
  };
}
