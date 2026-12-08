// The Discord usage board: which Claude account the team can switch to and when the busy ones
// reset. A pure function over AccountView — the webhook side lives in discordWebhook.ts.
//
// Discord has no tables, so the rows go into a code block (monospace keeps columns aligned on
// phones too). `<t:…>` timestamps do not render inside a code block, hence absolute times in
// devd's timezone. Leases are deliberately never shown: their labels are `project/repo`.

import { chooseAccount, effPct, windowOver, type AccountCandidate, type PolicyDecision } from "./accountPolicy";
import { permanentlyUnmeasured, type AccountView } from "./accounts";
import type { AccountPoolSettings } from "./config";

const LABEL_WIDTH = 12;
const DAY = 24 * 3600_000;

function shown(views: AccountView[], s: AccountPoolSettings): AccountView[] {
  const excluded = new Set(s.discordExcludeAccountIds);
  return views.filter((v) => !excluded.has(v.id));
}

/** The account a person should switch to: the pool's own ranking (threshold, effective %,
 *  soonest reset when all are spent), run only over the accounts the board shows, so an
 *  excluded account can never be recommended. Solo mode, project pins and the preferred account
 *  are dropped: they route devbox sessions, and the board answers people, not leases. */
export function boardPick(views: AccountView[], s: AccountPoolSettings, now: number): PolicyDecision {
  const candidates: AccountCandidate[] = shown(views, s)
    .filter((v) => !permanentlyUnmeasured(v))
    .map((v) => ({
      id: v.id, label: v.label, disabled: v.disabled, quarantined: v.quarantined,
      fiveHourPct: v.fiveHourPct, fiveHourResetsAt: v.fiveHourResetsAt,
      sevenDayPct: v.sevenDayPct, sevenDayResetsAt: v.sevenDayResetsAt,
    }));
  return chooseAccount({
    candidates, current: null, lastSwitchAt: null, now, force: false, project: null, repo: null,
    settings: { ...s, soloAccountId: null, projectAccounts: {}, preferredAccountId: null },
  });
}

/** Accounts are named by id (e.g. `team-3`), the name `dev switch` uses too. Labels are e-mails
 *  plus organization and must not reach Discord. Backticks would close the code block early. */
function shortName(id: string): string {
  return id.replaceAll("`", "").slice(0, LABEL_WIDTH);
}

function formatReset(resetsAt: number | null, now: number, tz: string): string {
  if (resetsAt === null || resetsAt <= now) return "—";
  const parts = (t: number) => Object.fromEntries(
    new Intl.DateTimeFormat("cs-CZ", {
      timeZone: tz, year: "numeric", month: "numeric", day: "numeric",
      hour: "2-digit", minute: "2-digit", hourCycle: "h23", weekday: "short",
    }).formatToParts(t).map((p) => [p.type, p.value]),
  );
  const r = parts(resetsAt);
  const n = parts(now);
  const time = `${r.hour}:${r.minute}`;
  if (r.year === n.year && r.month === n.month && r.day === n.day) return time;
  if (resetsAt - now < 6 * DAY) return `${r.weekday} ${time}`;
  return `${r.day}.${r.month}. ${time}`;
}

function formatPct(pct: number | null, resetsAt: number | null, now: number, s: AccountPoolSettings): string {
  if (pct === null) return "—".padStart(4) + " ";
  const mark = windowOver(pct, resetsAt, now, s.thresholdPct) ? "!" : " ";
  return `${Math.round(effPct(pct, resetsAt, now))}%`.padStart(4) + mark;
}

function statusNote(v: AccountView): string | null {
  if (v.disabled) return "vypnutý";
  if (v.quarantined) return "karanténa";
  if (permanentlyUnmeasured(v)) return "chyba měření";
  if (v.fetchedAt === null) return "zatím neměřeno";
  return null;
}

function pickLine(d: PolicyDecision): string {
  if (d.accountId === null) return "⛔ Žádný účet k dispozici";
  if (d.reason === "all-exhausted") return `⛔ Všechny účty jsou vyčerpané – nejdřív se uvolní **${shortName(d.accountId)}**`;
  return `➡️ Přepni na: **${shortName(d.accountId)}**`;
}

export function renderBoard(views: AccountView[], s: AccountPoolSettings, now: number, tz: string): string {
  const accounts = shown(views, s);
  const measured = accounts.map((v) => v.fetchedAt).filter((t): t is number => t !== null);
  const header = measured.length
    ? `**Claude účty** · měřeno <t:${Math.floor(Math.max(...measured) / 1000)}:R>`
    : "**Claude účty**";

  const cols = (label: string, p5: string, r5: string, p7: string, r7: string) =>
    `${label.padEnd(LABEL_WIDTH)} ${p5}  ${r5.padEnd(8)}  ${p7}  ${r7}`.trimEnd();
  const rows = accounts.map((v) => {
    const label = shortName(v.id);
    const note = statusNote(v);
    if (note) return `${label.padEnd(LABEL_WIDTH)} ${note}`;
    return cols(
      label,
      formatPct(v.fiveHourPct, v.fiveHourResetsAt, now, s), formatReset(v.fiveHourResetsAt, now, tz),
      formatPct(v.sevenDayPct, v.sevenDayResetsAt, now, s), formatReset(v.sevenDayResetsAt, now, tz),
    );
  });

  return [
    header,
    pickLine(boardPick(views, s, now)),
    "```",
    cols("Účet", "  5h ", "reset", "týden", "reset"),
    ...rows,
    "```",
  ].join("\n");
}
