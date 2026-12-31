#!/usr/bin/env bun
// Night shift: in an area with /etc/orca-areas/NAME.night it hands the ideas in ~/dispatcher/night to that area's
// dispatcher, one after another, while the owner sleeps. Everything that must not depend on an agent is decided here:
// when, how many, and whether there is room in the limits. devd refuses requests of the area until the morning.
//   night-shift.ts tick          every 5 minutes at night, orca-night.timer
//   night-shift.ts stop AREA [agent]   ends this night. Asked for by an agent it keeps devd closed until the morning
//   night-shift.ts status
//   night-shift.ts check AREA    what would keep the shift from starting
// NAME.night, one per line: `private` when nothing about its work may leave the server for the Hub; `harmless HOST/OWNER/REPO`
// (or `harmless HOST`, for a server other than GitHub) when the owner knows that a push there deploys nothing.
// /etc/orca-night.env: HUB_URL and HUB_TOKEN of a source allowed to send reports; without it there is no report.
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { deployingRepos, type AutoDeploy } from "./push-deploys.ts";

const MIN = 60_000, HOUR = 60 * MIN;
const MAX_TASKS = 4;
/** A task gets this long, and none starts with less time than ROOM before the end of its part of the night. */
const LONGEST = 90 * MIN, GRACE = 10 * MIN, ROOM = 45;
/** In minutes of the Prague day. 2:00 to 5:00 belongs to backups and updates. */
const PARTS = [{ name: "evening", from: 22 * 60, to: 26 * 60 }, { name: "morning", from: 29 * 60, to: 31 * 60 }] as const;
const WRAP = 15, CUT = 5;
/** From here the end of a night is not tried again: the timer's last tick. */
const LAST = 31 * 60 + 55;
/** How old a reading of the limits may be. Orca asks Anthropic every 15 minutes at most, more often it gets refused; in 20 minutes
 *  one task cannot use up the space between the START and STOP thresholds below. */
const OLDEST = 20 * MIN, ASK_AFTER = 10 * MIN;
/** Percent. `week`: over the share of the week that has passed. `late`: of a five-hour window that lasts past 7:00, so the rest
 *  is there for the owner until 10:00. `early`: of one that ends sooner. */
const START_AT = { week: 0, late: 30, early: 80 }, STOP_AT = { week: 3, late: 45, early: 90 };
const QUIET = 30 * MIN;

export interface Agent { state?: string; kind?: string; worktreeId?: string; orcaSessionId?: string; updatedAt?: number }
export interface Window { pct: number; resetsAt: number; length: number }
export interface Limits { at: number; week: Window[]; session?: Window }
export type Result = "done" | "failed" | "unfinished";
export interface State {
  /** The day whose morning ends this night. */
  night: string;
  started: number;
  running?: { file: string; title: string; since: number; told?: "wrap" | "late" | "limit"; /** The last reading of the limits was missing. */ blind?: boolean; paused?: boolean; /** The message surely went out. */ sent?: boolean };
  finished: { title: string; result: Result; note: string }[];
  /** Why ideas were left waiting, the last reason only. */
  why?: string;
  /** Highest `answered` that was read from the Hub. */
  answered: number;
  /** Workers that did not stop when they should have. */
  halt?: string[];
  /** Repositories where a push deploys, looked up once a night. */
  pushes?: string[];
  /** The owner opened devd before the morning; an agent cannot. */
  cleared?: boolean;
  asked?: boolean; stopped?: boolean; closed?: boolean; reported?: boolean;
}
/** Everything outside this file. All of it may throw; the next tick then continues from the stored state. */
export interface World {
  now: () => number;
  /** Whether the area may have a night shift; one that already runs ends without it. */
  enabled: (area: string) => boolean;
  /** Throws when the stored state cannot be read. */
  load: (area: string) => State | undefined;
  save: (area: string, s: State) => void;
  /** Undefined when the server is free for that many minutes, otherwise why not. */
  taken: (minutes: number) => string | undefined;
  ideas: (area: string) => string[];
  read: (area: string, file: string) => string | undefined;
  write: (area: string, file: string, text: string) => void;
  move: (area: string, from: string, to: string) => void;
  /** Names of the area's workers that are awake, known without asking them. */
  workers: (area: string) => string[];
  /** Of the area and of its workers that are awake; `where` is the project's name. */
  agents: (area: string) => (Agent & { where: string })[];
  limits: (area: string) => Limits | undefined;
  /** Throws NotSent when nothing went out; after another error nobody knows. */
  tell: (area: string, text: string) => void;
  /** An SSH key in the area's agent, or access granted for longer: with it the area reaches servers past devd. */
  ssh: (area: string) => Promise<boolean>;
  /** Repositories where a push of this area may deploy. */
  pushes: (area: string) => Promise<string[]>;
  /** Stops a worker although its agent works. Its files stay. */
  halt: (worker: string) => void;
  /** Until when devd refuses requests of the area; null ends it. */
  mark: (area: string, until: number | null) => void;
  hub?: { answers: (since: number) => Promise<{ key: string; state: string; answer: string | null; answered: number }[]>; report: (key: string, item: { kind: "report"; title: string; text: string }) => Promise<void> };
  isPrivate: (area: string) => boolean;
  log: (text: string) => void;
}

export class NotSent extends Error {}
export class VaultLocked extends Error {}
const UNKNOWN = "the limits are not known";

const clock = new Intl.DateTimeFormat("sv-SE", { timeZone: "Europe/Prague", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
/** Minutes since midnight of the evening, so a night runs from 22:00 (1320) to 7:00 (1860), and the date of its morning. */
export function placeOf(now: number): { minute: number; night: string } {
  const at = clock.format(now), hour = Number(at.slice(11, 13)), minute = hour * 60 + Number(at.slice(14, 16));
  const morning = hour >= 12 ? clock.format(now + 12 * HOUR) : at;
  return { minute: hour < 12 ? minute + 24 * 60 : minute, night: morning.slice(0, 10) };
}

/** 7:00 in Prague on that day, also when the clocks change during the night. */
export function morningOf(night: string): number {
  const utc = Date.parse(`${night}T07:00:00Z`);
  return [1, 2].map((h) => utc - h * HOUR).find((t) => clock.format(t).slice(11) === "07:00")!;
}

/** Undefined when the subscription has room for work tonight. The owner's day goes first. */
export function noRoom(l: Limits | undefined, now: number, morning: number, at: typeof START_AT = START_AT): string | undefined {
  if (!l || Math.abs(now - l.at) > OLDEST) return UNKNOWN;
  for (const w of l.week) {
    if (w.resetsAt <= now) continue; // a new week began since the reading
    const elapsed = 100 * (1 - (w.resetsAt - now) / w.length);
    if (w.pct > elapsed + at.week) return "the weekly limit runs out faster than the week";
  }
  const s = l.session;
  if (s && s.resetsAt > now && s.pct > (s.resetsAt > morning ? at.late : at.early)) return "the five-hour limit is needed in the morning";
  // A window that opens now would last into the morning, but starts empty; the next task is asked again.
  return undefined;
}

const firstLine = (text: string) => text.split("\n").map((l) => l.replace(/^#+\s*/, "").trim()).find(Boolean) ?? "";
const oneLine = (text: string, max: number) => { const t = text.replace(/\s+/g, " ").trim(); return t.length > max ? `${t.slice(0, max - 1)}…` : t; };
/** Written by an agent, so anything unclear counts as unfinished. */
export function resultOf(text: string): { result: Result; note: string } {
  const [first = "", ...rest] = text.trim().split("\n"), word = first.trim().toLowerCase();
  return word === "done" || word === "failed" || word === "unfinished" ? { result: word, note: oneLine(rest.join(" "), 300) } : { result: "unfinished", note: oneLine(text, 300) };
}

const WORDS: Record<Result, string> = { done: "Hotovo", failed: "Nevyšlo", unfinished: "Nedokončeno" };
export function reportOf(area: string, s: State, waiting: number): { title: string; text: string } | undefined {
  if (!s.finished.length && !(waiting && s.why)) return undefined;
  const done = s.finished.filter((f) => f.result === "done").length;
  const lines = s.finished.map((f) => `${WORDS[f.result]}: ${f.title}${f.note ? `\n${f.note}` : ""}`);
  if (waiting) lines.push(`Čeká dál: ${waiting}.${s.why ? ` Důvod: ${REASONS[s.why] ?? s.why}.` : ""}`);
  lines.push("Nic se nesloučilo ani nenasadilo. Co potřebuje tvoje schválení, je ve Schválení.");
  const text = lines.join("\n\n");
  return { title: oneLine(s.finished.length ? `Noční směna ${area}: hotovo ${done} z ${s.finished.length}` : `Noční směna ${area}: nic neběželo`, 90), text: text.length > 2000 ? `${text.slice(0, 1999)}…` : text };
}
const REASONS: Record<string, string> = {
  "the limits are not known": "nevím, kolik zbývá z předplatného", "the weekly limit runs out faster than the week": "týdenní limit ubývá rychleji než týden",
  "the five-hour limit is needed in the morning": "pětihodinový limit by ráno chyběl tobě", "somebody works in the area": "v oblasti se pracovalo",
  "the server is taken": "na serveru běžely zálohy nebo aktualizace", "enough for one night": "víc úkolů za jednu noc nedělám", "stopped": "směna byla zastavená", "too late": "na další úkol už nebyl čas",
  "the area does not answer": "oblast neodpovídala", "SSH access is open": "oblast má otevřený přístup přes SSH", "the dispatcher has no open chat": "dispečer nemá otevřený chat", "what the area can reach is not known": "nešlo ověřit, kam oblast dosáhne", "the vault is locked": "trezor v devd je zamčený", "the state of the shift was damaged": "stav směny byl poškozený",
};

// Bots of the area have their own schedule; they are neither the owner's work nor the shift's.
const work = (agents: Agent[]) => agents.some((a) => a.state === "working" && !a.worktreeId?.includes("/.orca/bots/"));
const isDispatcher = (a: Agent) => a.kind === "chat" && !!a.worktreeId?.endsWith("::/home/dev/dispatcher");
const message = (e: unknown) => (e as Error).message;

export async function tick(w: World, area: string): Promise<void> {
  const now = w.now(), { minute, night } = placeOf(now), isNight = minute >= PARTS[0].from && minute < PARTS[1].to;
  let s: State | undefined;
  try { s = w.load(area); } catch (e) {
    // Whether something runs is not known, so what is awake stops and nothing more starts. The next night is a new one.
    w.log(`${area}: the state was damaged, answers given before now are not read: ${message(e)}`);
    s = { night, started: 1, finished: [], stopped: true, asked: true, why: "the state of the shift was damaged", answered: now };
    stopWorkers(w, area, s);
  }
  if (s && (!isNight || s.night !== night)) await close(w, area, s, s.night !== night || minute >= LAST);
  if (!isNight) return;
  if (!w.enabled(area)) {
    if (!s || s.night !== night || s.closed) return;
    if (!s.stopped) end(w, area, s);
  }
  if (!s || s.night !== night) { s = { night, started: 0, finished: [], answered: s?.answered ?? 0 }; w.save(area, s); }
  // Before anything that can fail: a restart of the server empties /run. An hour longer, so that at 7:00 the workers stop first.
  if (s.started && !s.cleared) w.mark(area, morningOf(night) + HOUR);
  if (s.halt?.length && !s.cleared) stopWorkers(w, area, s, s.halt);
  // An area that does not answer must not keep the next step from its workers.
  if (s.running) try { collect(w, area, s); } catch (e) { w.log(`${area}: ${message(e)}`); }
  if (s.started && !s.cleared && (minute >= PARTS[0].to - CUT && minute < PARTS[1].from || minute >= PARTS[1].to - CUT && !s.stopped)) {
    // All of them, whatever they say and whatever this file thinks is running.
    if (s.running) s.running.paused = true;
    return stopWorkers(w, area, s);
  }
  if (!s.asked) try { await answers(w, area, s); } catch (e) { w.log(`${area}: ${message(e)}`); } // tried again at the next tick
  if (s.stopped) return;

  const part = PARTS.find((p) => minute >= p.from && minute < p.to), left = part ? part.to - minute : 0;
  if (s.running) return follow(w, area, s, left);

  const file = w.ideas(area)[0];
  if (!part || !file) return;
  const why = s.started >= MAX_TASKS ? "enough for one night" : left < ROOM ? "too late" : await blocked(w, area, s);
  if (s.why !== why) { s.why = why; w.save(area, s); }
  if (why) return;
  const title = oneLine(firstLine(w.read(area, file) ?? "") || file, 80), id = `${night}-${s.started + 1}-${file}`;
  w.mark(area, morningOf(night) + HOUR);
  if (w.read(area, `done/${id}`) !== undefined) w.move(area, `done/${id}`, `archive/${now}-${id}`);
  // Stored before the move and the message: a tick that dies here must not start the task twice.
  s.running = { file: id, title, since: now }; s.started++; w.save(area, s);
  w.move(area, file, `running/${id}`);
  try { w.tell(area, START(id)); } catch (e) {
    if (e instanceof NotSent) {
      w.move(area, `running/${id}`, file); s.running = undefined; s.started--; s.why = "the dispatcher has no open chat"; w.save(area, s);
      if (!s.started) w.mark(area, null);
    }
    throw e;
  }
  s.running.sent = true; w.save(area, s);
}

async function blocked(w: World, area: string, s: State): Promise<string | undefined> {
  const now = w.now();
  if (w.taken(ROOM)) return "the server is taken";
  let agents: Agent[];
  try { agents = w.agents(area); } catch (e) { w.log(`${area}: ${message(e)}`); return "the area does not answer"; }
  if (work(agents)) return "somebody works in the area";
  // Later the dispatcher's chat moves because of the shift itself.
  if (!s.started && agents.some((a) => isDispatcher(a) && now - (a.updatedAt ?? 0) < QUIET)) return "somebody works in the area";
  const full = room(w, area, START_AT);
  if (full) return full;
  try {
    if (await w.ssh(area)) return "SSH access is open";
    if (!s.pushes) { s.pushes = await w.pushes(area); w.save(area, s); }
  } catch (e) { w.log(`${area}: ${message(e)}`); return e instanceof VaultLocked ? "the vault is locked" : "what the area can reach is not known"; }
  const p = s.pushes;
  return p.length ? `push do hlavní větve by mohl nasadit: ${p.slice(0, 5).join(", ")}${p.length > 5 ? ` a další (${p.length - 5})` : ""}` : undefined;
}
function room(w: World, area: string, at: typeof START_AT): string | undefined {
  let l: Limits | undefined;
  try { l = w.limits(area); } catch (e) { w.log(`${area}: ${message(e)}`); }
  return noRoom(l, w.now(), morningOf(placeOf(w.now()).night), at);
}

function follow(w: World, area: string, s: State, left: number): void {
  const r = s.running!, now = w.now();
  if (r.paused) {
    // Also in the second part it has to fit into the limits and the window.
    if (left < ROOM || w.taken(ROOM) || room(w, area, START_AT)) return;
    s.running = { file: r.file, title: r.title, since: now, sent: true }; w.save(area, s);
    return w.tell(area, `[Night shift] Continue the task in night/running/${r.file}. Its worker was put to sleep before 2:00: wake it and send its agent on. The same rules hold.`);
  }
  if (r.told === "limit") return giveUp(w, area, s, "Došel by limit předplatného.");
  const full = room(w, area, STOP_AT);
  // One reading can get lost, the next one is five minutes away.
  const lost = full === UNKNOWN && !r.blind;
  if (!!r.blind !== (full === UNKNOWN)) { r.blind = !r.blind; w.save(area, s); }
  if (full && !lost) {
    r.told = "limit"; s.why = full; w.save(area, s);
    return w.tell(area, `[Night shift] The limits run out: in 5 minutes the workers stop. Have the agent commit and push to its branch now, then write night/done/${r.file} with "unfinished" and what is missing.`);
  }
  if (left <= WRAP && r.told !== "wrap") {
    r.told = "wrap"; w.save(area, s);
    return w.tell(area, `[Night shift] In ${left - CUT} minutes the workers stop. Have the agent commit and push to its branch now. If the task is finished, write night/done/${r.file}.`);
  }
  // Never sent again: the dispatcher may have it, and a task done twice is worse than one not done.
  if (!r.sent && now - r.since >= QUIET && !busy(w, area)) return giveUp(w, area, s, "Není jisté, jestli se úkol dostal k dispečerovi, a nikdo na něm nepracuje.");
  if (now - r.since > LONGEST + GRACE) return giveUp(w, area, s, "Nestihlo se to za hodinu a půl.");
  if (now - r.since > LONGEST && !r.told) {
    r.told = "late"; w.save(area, s);
    w.tell(area, `[Night shift] The time for this task is up. Have the agent push what it has and write night/done/${r.file} with "unfinished" and what is missing.`);
  }
}
function busy(w: World, area: string): boolean { try { return work(w.agents(area)); } catch { return true; } }

/** Each on its own: one that does not answer must not save the others. What failed is tried at every tick, only that: others awake
 *  by then can be the owner's. */
function stopWorkers(w: World, area: string, s: State, names = w.workers(area)): void {
  const awake = w.workers(area);
  s.halt = names.filter((n) => awake.includes(n)); w.save(area, s);
  for (const name of [...s.halt]) try { w.halt(name); s.halt = s.halt.filter((n) => n !== name); } catch (e) { w.log(`${name}: ${message(e)}`); }
  w.save(area, s);
}
function collect(w: World, area: string, s: State): void {
  const text = w.read(area, `done/${s.running!.file}`);
  if (text !== undefined) { s.finished.push({ title: s.running!.title, ...resultOf(text) }); s.running = undefined; w.save(area, s); }
}
function giveUp(w: World, area: string, s: State, note: string, workers = true): void {
  const r = s.running!;
  s.finished.push({ title: r.title, result: "unfinished", note }); s.running = undefined; w.save(area, s);
  if (workers) stopWorkers(w, area, s);
  w.write(area, `done/${r.file}`, `unfinished\n${note}\n`);
}

/** The end of a night. Can run again: every step is remembered or changes nothing the second time. The `last` time nothing stops
 *  it, so that a Hub or an area that stays down does not take the next night too. */
async function close(w: World, area: string, s: State, last: boolean): Promise<void> {
  if (s.reported) return;
  const must = (f: () => void) => { try { f(); } catch (e) { if (!last) throw e; w.log(`${area}: ${message(e)}`); } };
  if (!s.closed) {
    // Whoever works in the area after an early stop, or in the evening after a morning without ticks, is not the shift.
    const same = placeOf(w.now()).night === s.night;
    if (same && !s.cleared) { if (s.started && !s.stopped) stopWorkers(w, area, s); else if (s.halt?.length) stopWorkers(w, area, s, s.halt); }
    if (s.halt?.length && !s.cleared && !last) throw new Error("a worker did not stop, devd stays closed");
    if (s.running) must(() => collect(w, area, s));
    if (s.running) must(() => giveUp(w, area, s, "Do rána se to nestihlo.", false));
    w.mark(area, null);
    s.closed = true; w.save(area, s);
    // Not in the evening: "send the requests now" would come as a surprise.
    if (s.finished.length && !last) try { w.tell(area, END); } catch (e) { w.log(`${area}: ${message(e)}`); }
  }
  try {
    const report = w.isPrivate(area) ? undefined : reportOf(area, s, w.ideas(area).length);
    if (report && w.hub) await w.hub.report(`nocni-smena-${area}-${s.night}`, { kind: "report", ...report });
  } catch (e) { if (!last) throw e; w.log(`${area}: the report was given up: ${message(e)}`); }
  s.reported = true; w.save(area, s);
}

/** What the owner answered to earlier reports is the first work of the next night. */
async function answers(w: World, area: string, s: State): Promise<void> {
  if (w.hub && !w.isPrivate(area)) {
    const mine = new RegExp(`^nocni-smena-${area}-(\\d{4}-\\d{2}-\\d{2})$`);
    for (const i of (await w.hub.answers(s.answered)).sort((a, b) => a.answered - b.answered)) {
      const day = mine.exec(i.key)?.[1];
      if (day && i.state === "wanted" && i.answer?.trim()) w.write(area, `0-odpoved-${day}.md`, `Odpověď na noční směnu ${day}\n\nThe owner answered the report of that night (its results are in night/done). Their words:\n\n${i.answer.trim()}\n`);
      s.answered = Math.max(s.answered, i.answered); w.save(area, s);
    }
  }
  s.asked = true; w.save(area, s);
}

/** An agent may end the work, but devd stays closed to its area: otherwise the lock would open for whoever it holds. */
export function stop(w: World, area: string, by: "owner" | "agent"): void {
  const owner = by === "owner";
  try {
    let s: State | undefined;
    try { s = w.load(area); } catch (e) {
      w.log(`${area}: the state was damaged: ${message(e)}`);
      s = { night: placeOf(w.now()).night, started: 1, finished: [], asked: true, answered: w.now() };
    }
    if (!s || s.closed) return;
    if (owner) s.cleared = true;
    end(w, area, s);
  } finally { if (owner) w.mark(area, null); }
}
function end(w: World, area: string, s: State): void {
  s.stopped = true; s.why = "stopped"; w.save(area, s);
  if (s.running) giveUp(w, area, s, "Směna byla zastavená."); else if (s.started) stopWorkers(w, area, s);
}

const START = (file: string) => `[Night shift] Start the task in night/running/${file} now, by the section "Night shift" of your rules. The owner sleeps: ask nothing, merge nothing, deploy nothing. When it ends, write night/done/${file}.`;
const END = `[Night shift] The night is over and requests to production work again. For every task finished tonight whose proof is ready, have its worker send the request now (coolify-deploy … --proof). Then write the owner a short summary: what is finished, what is not and why, what waits for them.`;

// ---- The real server ----

const LIB = import.meta.dir, AREAS = "/etc/orca-areas", STATE = "/var/lib/orca-night", GATE = "/run/devd-orca";
export const FILE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,80}\.md$/;
const NAME = /^[a-z][a-z0-9-]{0,30}$/;
/** Also areas where the shift was turned off: what already ran there has to end. */
const areas = () => [...new Set([[AREAS, ".night"], [STATE, ".json"]].flatMap(([dir, end]) => (existsSync(dir!) ? readdirSync(dir!) : []).filter((f) => f.endsWith(end!)).map((f) => f.slice(0, -end!.length))))].filter((n) => NAME.test(n));
/** Half a file or another shape throws. */
export function stateOf(text: string): State {
  const s = JSON.parse(text);
  if (typeof s?.night !== "string" || typeof s.started !== "number" || typeof s.answered !== "number" || !Array.isArray(s.finished)) throw new Error("not a state of the night shift");
  return s;
}

function sh(cmd: string[], input = "", seconds = 30): string {
  const r = Bun.spawnSync(cmd, { stdin: Buffer.from(input), timeout: seconds * 1000 });
  if (r.exitCode !== 0) throw new Error(`${cmd.slice(0, 4).join(" ")} failed: ${r.stderr.toString().trim().slice(0, 300)}`);
  return r.stdout.toString();
}
/** In the area's container, in ~/dispatcher/night. */
const inside = (area: string, script: string, args: string[] = [], input = "") =>
  sh(["docker", "exec", "-i", `orca-${area}`, "sh", "-c", `mkdir -p ~/dispatcher/night/running ~/dispatcher/night/done ~/dispatcher/night/archive && cd ~/dispatcher/night && ${script}`, "sh", ...args], input);

/** From `orca-ide account list --json`, for the Claude account in use. */
export function limitsOf(answer: string): Limits | undefined {
  const c = JSON.parse(answer).result?.rateLimits?.claude as Record<string, any> | undefined;
  if (c?.status !== "ok" || !(c.updatedAt > 0)) return undefined;
  const of = (w: any): Window[] => typeof w?.usedPercent === "number" && typeof w.resetsAt === "number" ? [{ pct: w.usedPercent, resetsAt: w.resetsAt, length: (w.windowMinutes ?? 10_080) * MIN }] : [];
  const week = Object.entries(c).flatMap(([k, v]) => (/^(weekly|.+Weekly)$/.test(k) ? of(v) : []));
  return week.length ? { at: c.updatedAt, week, session: of(c.session)[0] } : undefined;
}

/** What `orca-project login` copies into the area. A closed area (feat/orca-restricted-area) does not get the owner's GitHub login. */
function loginsOf(area: string): { host: string; token: string }[] {
  const out: { host: string; token: string }[] = [], own = join(AREAS, `${area}.git-credentials`);
  const gh = sh(["bash", "-c", '. /etc/orca-projects.env; printf %s "${GH_HOSTS:-}"']);
  if (gh && existsSync(gh) && !/^CLOSED=1$/m.test(readFileSync(`/var/lib/orca-${area}/config`, "utf8"))) {
    const tokens = [...readFileSync(gh, "utf8").matchAll(/oauth_token:\s*["']?([^\s"']+)/g)].map((m) => m[1]!);
    if (!tokens.length) throw new Error(`no login found in ${gh}`);
    out.push(...[...new Set(tokens)].map((token) => ({ host: "github.com", token })));
  }
  if (existsSync(own)) for (const line of readFileSync(own, "utf8").split("\n").filter((l) => l.trim())) {
    // The error of `new URL` would write the token to the log.
    if (!URL.canParse(line.trim())) throw new Error(`${own} has a line that is not an address`);
    const u = new URL(line.trim()); out.push({ host: u.host.toLowerCase(), token: decodeURIComponent(u.password) });
  }
  return out;
}

function server(): World {
  const env = existsSync("/etc/orca-night.env") ? Object.fromEntries(readFileSync("/etc/orca-night.env", "utf8").split("\n").flatMap((l) => { const m = /^([A-Z_]+)=(.*)$/.exec(l.trim()); return m ? [[m[1]!, m[2]!]] : []; })) : {};
  const hub = async (method: string, path: string, body?: unknown): Promise<any> => {
    const r = await fetch(`${env.HUB_URL}${path}`, { method, headers: { authorization: `Bearer ${env.HUB_TOKEN}`, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(20_000), redirect: "error" });
    // 409: the owner has already answered this report.
    if (!r.ok && !(method === "PUT" && r.status === 409)) throw new Error(`the Hub answered ${r.status}`);
    return r.json();
  };
  const agentsIn = (project: string): Agent[] => JSON.parse(sh(["docker", "exec", `orca-${project}`, "orca-ide", "agent", "list", "--json"])).result.agents;
  const file = (area: string) => join(STATE, `${area}.json`);
  const workers = (area: string) => readdirSync("/var/lib").map((d) => new RegExp(`^orca-(${area}-w[0-9]+)$`).exec(d)?.[1]).filter((n): n is string => !!n && existsSync(`/var/lib/orca-${n}/config`) && !existsSync(`/var/lib/orca-${n}/asleep`));
  const settings = (area: string) => readFileSync(join(AREAS, `${area}.night`), "utf8").split("\n").map((l) => l.trim().split(/\s+/));
  const devd = async (area: string): Promise<{ ssh: boolean; autoDeploys: AutoDeploy[] }> => {
    const r = await fetch(`${env.DEVD_URL ?? "http://127.0.0.1:4300"}/api/orca-night/${area}`, { signal: AbortSignal.timeout(120_000), redirect: "error" });
    if (r.status === 423) throw new VaultLocked("the vault is locked");
    if (!r.ok) throw new Error(`devd answered ${r.status}`);
    return await r.json() as any;
  };
  return {
    now: Date.now, enabled: (area) => existsSync(join(AREAS, `${area}.night`)), log: (t) => console.error(t),
    load: (area) => (existsSync(file(area)) ? stateOf(readFileSync(file(area), "utf8")) : undefined),
    save: (area, s) => { mkdirSync(STATE, { recursive: true, mode: 0o700 }); writeFileSync(`${file(area)}.new`, JSON.stringify(s)); renameSync(`${file(area)}.new`, file(area)); },
    taken: (minutes) => { const r = Bun.spawnSync(["/usr/local/sbin/night-window", String(minutes)], { timeout: 10_000 }); return r.exitCode === 0 ? undefined : r.stdout.toString().trim() || "night-window does not answer"; },
    ideas: (area) => inside(area, "ls -1").split("\n").filter((f) => FILE.test(f)).sort(),
    read: (area, f) => { const t = inside(area, '[ ! -f "$1" ] || { echo +; head -c 20000 "$1"; }', [f]); return t.startsWith("+\n") ? t.slice(2) : undefined; },
    write: (area, f, text) => { inside(area, 'cat > "$1.new" && mv "$1.new" "$1"', [f], text); },
    move: (area, from, to) => { inside(area, 'mv -- "$1" "$2"', [from, to]); },
    workers,
    agents: (area) => [area, ...workers(area)].flatMap((where) => agentsIn(where).map((a) => ({ ...a, where }))),
    limits: (area) => {
      const read = () => limitsOf(sh(["docker", "exec", `orca-${area}`, "orca-ide", "account", "list", "--json"]));
      const known = read();
      if (known && Date.now() - known.at < ASK_AFTER) return known;
      // Orca answers after 10 s at the latest or not; the new reading is then in its list a moment later.
      try { sh(["docker", "exec", "-i", `orca-${area}`, "node", "-e", readFileSync(join(LIB, "orca-rpc.js"), "utf8"), "accounts.list"], '{"refreshProvider":"claude"}'); } catch (e) { console.error(`${area}: ${message(e)}`); }
      return read();
    },
    ssh: async (area) => {
      const sock = join(GATE, area, "agent", "ssh-agent.sock");
      // 1: it holds nothing, 2: nobody listens there any more.
      if (existsSync(sock)) { const r = Bun.spawnSync(["ssh-add", "-l"], { env: { ...process.env, SSH_AUTH_SOCK: sock }, timeout: 10_000 }); if (r.exitCode !== 1 && r.exitCode !== 2) return true; }
      return (await devd(area)).ssh !== false;
    },
    pushes: async (area) => {
      const list = join(AREAS, `${area}.repos`), logins = loginsOf(area);
      return deployingRepos({
        allowed: existsSync(list) ? readFileSync(list, "utf8").split("\n").map((l) => l.trim().toLowerCase().replace(/^https?:\/\//, "").replace(/(\.git)?\/*$/, "")).filter(Boolean) : undefined,
        logins, harmless: settings(area).filter(([word]) => word === "harmless").map((l) => l[1]?.toLowerCase() ?? ""), autoDeploys: (await devd(area)).autoDeploys,
        github: async (token, path) => {
          const r = await fetch(`https://api.github.com/${path}`, { headers: { authorization: `Bearer ${token}`, accept: "application/vnd.github+json", "user-agent": "night-shift" }, signal: AbortSignal.timeout(20_000), redirect: "follow" }); // a renamed repository answers with a redirect
          if (r.status === 404 || r.status === 403 && r.headers.get("x-ratelimit-remaining") !== "0") return undefined;
          if (!r.ok) throw new Error(`GitHub answered ${r.status}`);
          return r.json();
        },
      });
    },
    tell: (area, text) => {
      const chat = agentsIn(area).filter(isDispatcher).sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0))[0]?.orcaSessionId;
      if (!chat) throw new NotSent(`${area}: the dispatcher has no open chat`);
      if (JSON.parse(sh(["docker", "exec", `orca-${area}`, "orca-ide", "agent", "send", chat, text, "--json"])).ok !== true) throw new Error(`${area}: the message did not reach the dispatcher`);
    },
    halt: (worker) => { sh(["orca-project", "sleep", worker, "now"], "", 120); },
    mark: (area, until) => {
      const run = join(GATE, area, "night"), kept = join(STATE, `${area}.until`); // devd reads both, /run does not outlive a restart
      if (until === null) { rmSync(run, { force: true }); return rmSync(kept, { force: true }); }
      mkdirSync(STATE, { recursive: true, mode: 0o700 });
      for (const f of existsSync(join(GATE, area)) ? [kept, run] : [kept]) { writeFileSync(`${f}.new`, String(until)); chmodSync(`${f}.new`, 0o644); renameSync(`${f}.new`, f); }
    },
    // Without the file nobody says that a report may go out.
    isPrivate: (area) => !existsSync(join(AREAS, `${area}.night`)) || settings(area).some(([word]) => word === "private"),
    hub: env.HUB_URL && env.HUB_TOKEN ? {
      answers: async (since) => (await hub("GET", `/api/inbox/items?changed=${since}`)).items,
      report: async (key, item) => { await hub("PUT", `/api/inbox/items/${key}`, item); },
    } : undefined,
  };
}

if (import.meta.main) {
  const [cmd, area, by] = process.argv.slice(2), w = server();
  if (cmd === "tick") {
    let failed = false;
    for (const a of areas()) try { await tick(w, a); } catch (e) { failed = true; console.error(`${a}: ${(e as Error).message}`); }
    if (failed) process.exit(1);
  } else if (cmd === "stop" && area && NAME.test(area)) {
    stop(w, area, by === "agent" ? "agent" : "owner");
    console.log(by === "agent" ? "The night shift is over. Requests to production stay refused until the morning; only the owner can open them, with `orca-project night-stop` on the host." : "The night shift is over and requests to production work again.");
  } else if (cmd === "check" && area && areas().includes(area)) console.log(JSON.stringify({ ssh: await w.ssh(area), limits: w.limits(area) ?? null, pushMayDeploy: await w.pushes(area) }, null, 2));
  else if (cmd === "status") for (const a of areas()) try { console.log(a, JSON.stringify(w.load(a) ?? {})); } catch (e) { console.log(a, message(e)); }
  else { console.error(`usage: ${LIB}/night-shift.ts tick | stop AREA [agent] | check AREA | status`); process.exit(2); }
}
