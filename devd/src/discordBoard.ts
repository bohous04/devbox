// The Discord usage board: every pooled Claude account plus the Codex accounts, their usage and
// when each window resets. A pure function over the account views — the webhook side lives in
// discordWebhook.ts.
//
// It is a Discord embed: one field per account, so it stacks cleanly on phones, and `<t:…>`
// timestamps render in every viewer's own timezone and count down by themselves. Leases are
// deliberately never shown: their labels are `project/repo`.

import { effPct, windowOver } from "./accountPolicy";
import { permanentlyUnmeasured, type AccountView } from "./accounts";
import { codexLimitLive, type CodexAccountView } from "./codexAccounts";
import type { AccountPoolSettings } from "./config";

export interface EmbedField { name: string; value: string; inline: boolean }
export interface Embed {
  title?: string; description?: string; color: number; fields: EmbedField[];
  footer?: { text: string }; timestamp?: string;
}
export interface BoardMessage { embeds: Embed[] }

const BAR_SEGMENTS = 10;
// Discord allows 25 fields per embed; past that the whole message is rejected.
const MAX_FIELDS = 25;
const COLOR = { ok: 0x57f287, busy: 0xfee75c, full: 0xed4245, none: 0x99aab5 } as const;
type Tone = keyof typeof COLOR;
const DOT: Record<Tone, string> = { ok: "🟢", busy: "🟡", full: "🔴", none: "⚪" };

interface Window { name: string; pct: number | null; resetsAt: number | null }
interface Rendered { field: EmbedField; tone: Tone }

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

function rendered(name: string, t: Tone, value: string): Rendered {
  return { field: { name: `${DOT[t]} ${escapeMd(name)}`, value, inline: true }, tone: t };
}

function claudeField(v: AccountView, now: number, s: AccountPoolSettings): Rendered {
  const name = accountName(v.label);
  const note = v.disabled ? "vypnutý" : v.quarantined ? "karanténa"
    : permanentlyUnmeasured(v) ? "chyba měření" : v.fetchedAt === null ? "zatím neměřeno" : null;
  if (note) return rendered(name, "none", note);
  const windows: Window[] = [
    { name: "5h", pct: v.fiveHourPct, resetsAt: v.fiveHourResetsAt },
    { name: "Týden", pct: v.sevenDayPct, resetsAt: v.sevenDayResetsAt },
  ];
  return rendered(name, tone(windows, now, s), windows.map((w) => windowLines(w, now, s)).join("\n"));
}

function windowName(minutes: number | null): string {
  if (minutes === 10080) return "Týden";
  if (minutes !== null && minutes > 0 && minutes % 60 === 0) return `${minutes / 60}h`;
  return "Okno";
}

function codexField(a: CodexAccountView, now: number, s: AccountPoolSettings): Rendered {
  const u = a.usage;
  if (a.disabled) return rendered(a.label, "none", "vypnutý");
  if (u === null) return rendered(a.label, "none", "zatím neměřeno");
  if (u.state === "signed-out") return rendered(a.label, "none", "odhlášený");
  if (u.state === "stale-login") return rendered(a.label, "none", "přihlášení vypršelo");
  const measured = u.windows.filter((w) => w.usedPct !== null);
  if (u.state === "error" && measured.length === 0) return rendered(a.label, "none", "chyba měření");

  const windows: Window[] = u.windows.map((w) => ({ name: windowName(w.windowMinutes), pct: w.usedPct, resetsAt: w.resetsAt }));
  // Codex can report its limit as hit before any window crosses our threshold.
  const limitLive = codexLimitLive(a, now);
  const lines = windows.length ? windows.map((w) => windowLines(w, now, s)).join("\n") : "—";
  return rendered(a.label, limitLive ? "full" : tone(windows, now, s), limitLive ? `${lines}\n⛔ limit vyčerpán` : lines);
}

function capped(fields: EmbedField[]): EmbedField[] {
  if (fields.length <= MAX_FIELDS) return fields;
  const rest = fields.length - (MAX_FIELDS - 1);
  return [...fields.slice(0, MAX_FIELDS - 1), { name: "…", value: `+${rest} dalších`, inline: true }];
}

/** Embed colour: green while some account is still under the spillover threshold, yellow while
 *  some is merely busy, red when every measured account is exhausted. */
function embedColor(tones: Tone[]): number {
  for (const t of ["ok", "busy", "full"] as const) if (tones.includes(t)) return COLOR[t];
  return COLOR.none;
}

export function renderBoard(
  claude: AccountView[], codex: CodexAccountView[], s: AccountPoolSettings, now: number,
): BoardMessage {
  const excluded = new Set(s.discordExcludeAccountIds);
  const claudeShown = claude.filter((v) => !excluded.has(v.id));
  // The default Codex account is the host's own login, which the pool never hands out either.
  const codexShown = codex.filter((a) => !a.isDefault && !excluded.has(a.id));
  const c = claudeShown.map((v) => claudeField(v, now, s));
  const x = codexShown.map((a) => codexField(a, now, s));

  const embeds: Embed[] = [{
    title: s.discordBoardTitle, description: "**Claude**", color: embedColor(c.map((r) => r.tone)), fields: capped(c.map((r) => r.field)),
  }];
  if (x.length) embeds.push({ description: "**Codex**", color: embedColor(x.map((r) => r.tone)), fields: capped(x.map((r) => r.field)) });

  const measured = [...claudeShown.map((v) => v.fetchedAt), ...codexShown.map((a) => a.usage?.fetchedAt ?? null)]
    .filter((t): t is number => t !== null);
  if (measured.length) {
    const last = embeds[embeds.length - 1];
    last.footer = { text: "Aktualizováno" };
    last.timestamp = new Date(Math.max(...measured)).toISOString();
  }
  return { embeds };
}
