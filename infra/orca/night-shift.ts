#!/usr/bin/env bun
// Night shift: in an area with /etc/orca-areas/NAME.night it hands the ideas in ~/dispatcher/night to that area's
// dispatcher, one after another, while the owner sleeps. Everything that must not depend on an agent is decided here:
// when, how many, and whether there is room in the limits. devd refuses requests of the area until the morning, and the area
// reaches hardly more than its models, above all not GitHub: the host takes the commits of a task from its worker (night-git.ts) and sends them in the morning, as the
// owner, to a new branch night/… with a draft pull request.
//   night-shift.ts tick          every 5 minutes at night, orca-night.timer
//   night-shift.ts stop AREA [agent]   ends this night. Asked for by an agent it keeps devd closed until the morning
//   night-shift.ts status
//   night-shift.ts check AREA    what would keep the shift from starting, and which repositories get their branch in the morning
//   night-shift.ts feed PROJECT REPO_URL [new]   brings the branches of GitHub into a clone that cannot fetch them
// NAME.night, one per line: `private` when nothing about its work may leave the server for the Hub; `harmless HOST` for a git
// server other than GitHub, when the owner knows that a push there deploys nothing; `reach HOST` for one more name the area needs at night.
// /etc/orca-night.env: HUB_URL and HUB_TOKEN of a source allowed to send reports; without it there is no report.
import { chmodSync, chownSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { accept, branchOf, check, Fixable, GET, GIVE, githubRemote, heads, mainOf, push, Refused, refresh, repoOf, workflowsOf, type Run } from "./night-git.ts";
import { branchDanger, otherServers, type AutoDeploy } from "./push-deploys.ts";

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
/** What the host has of a task. `trouble`: why its branch does not get to GitHub, in the owner's language. */
export interface Work { repo?: string; sha?: string; trouble?: string }
export interface Finished extends Work { title: string; result: Result; note: string; branch: string; url?: string }
export interface State {
  /** The day whose morning ends this night. */
  night: string;
  started: number;
  running?: { file: string; title: string; since: number; told?: "wrap" | "late" | "limit"; /** The last reading of the limits was missing. */ blind?: boolean; paused?: boolean; /** The message surely went out. */ sent?: boolean; /** Sent back once, because the host could not take the branch. */ returned?: boolean } & Work;
  finished: Finished[];
  /** Why ideas were left waiting, the last reason only. */
  why?: string;
  /** Highest `answered` that was read from the Hub. */
  answered: number;
  /** Workers that did not stop when they should have. */
  halt?: string[];
  /** Git servers besides GitHub where a push may deploy, and what Coolify follows. Asked once, in the evening: the vault can be locked
   *  in the morning. */
  reach?: { others: string[]; apps: AutoDeploy[] };
  /** The owner opened devd before the morning; an agent cannot. */
  cleared?: boolean;
  asked?: boolean; stopped?: boolean; closed?: boolean; told?: boolean; /** The Hub has the report. */ filed?: boolean; reported?: boolean;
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
  /** The session of the area's dispatcher. Throws NotSent when there is none or it is not clear which one it is. */
  dispatcher: (area: string) => string;
  /** Of every Claude account that agents of the area use now; `where` names the area, or the workers on that account with a comma. */
  limits: (area: string) => { where: string; limits?: Limits }[];
  /** Throws NotSent when nothing went out; after another error nobody knows. */
  tell: (area: string, text: string) => void;
  reach: (area: string) => Promise<NonNullable<State["reach"]>>;
  /** Cuts the area off GitHub, asked from inside; throws when it can still be reached. Can run again and again. */
  offline: (area: string) => void;
  /** Gives it back, with the login. */
  online: (area: string) => void;
  allowed: (area: string, repo: string) => boolean;
  /** Brings the branches of GitHub into the area's clones. */
  feed: (area: string, repo: string) => void;
  /** The checked commit of that branch, from the one worker that has it. Throws Fixable when the agent can put it right. */
  take: (area: string, repo: string, branch: string) => string;
  /** Sends it to GitHub and returns the address of the pull request. Throws Refused when it must not go there. */
  send: (area: string, f: Finished, apps: AutoDeploy[]) => Promise<string>;
  /** Stops a worker although its agent works. Its files stay. */
  halt: (worker: string) => void;
  /** Until when devd refuses requests of the area; null ends it. */
  mark: (area: string, until: number | null) => void;
  hub?: { answers: (since: number) => Promise<{ key: string; state: string; answer: string | null; answered: number }[]>; report: (key: string, item: { kind: "report"; title: string; text: string }) => Promise<void> };
  isPrivate: (area: string) => boolean;
  log: (text: string) => void;
}

export class NotSent extends Error { constructor(message: string, readonly why = "the dispatcher has no open chat") { super(message); } }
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
  const lines = s.finished.map((f) => [`${WORDS[f.result]}: ${f.title}`, f.note, f.url ?? (f.trouble && f.result !== "failed" ? `Na GitHub nešlo: ${f.trouble}. Práce zůstala u agenta.` : "")].filter(Boolean).join("\n"));
  if (waiting) lines.push(`Čeká dál: ${waiting}.${s.why ? ` Důvod: ${reason(s.why)}.` : ""}`);
  lines.push("Nic se nesloučilo ani nenasadilo. Co potřebuje tvoje schválení, je ve Schválení.");
  const text = lines.join("\n\n");
  return { title: oneLine(s.finished.length ? `Noční směna ${area}: hotovo ${done} z ${s.finished.length}` : `Noční směna ${area}: nic neběželo`, 90), text: text.length > 2000 ? `${text.slice(0, 1999)}…` : text };
}
const REASONS: Record<string, string> = {
  "the limits are not known": "nevím, kolik zbývá z předplatného", "the weekly limit runs out faster than the week": "týdenní limit ubývá rychleji než týden",
  "the five-hour limit is needed in the morning": "pětihodinový limit by ráno chyběl tobě", "somebody works in the area": "v oblasti se pracovalo",
  "the server is taken": "na serveru běžely zálohy nebo aktualizace", "enough for one night": "víc úkolů za jednu noc nedělám", "stopped": "směna byla zastavená", "too late": "na další úkol už nebyl čas",
  "the area does not answer": "oblast neodpovídala", "SSH access is open": "oblast má otevřený přístup přes SSH", "the dispatcher has no open chat": "dispečer nemá otevřený chat", "it is not clear who the dispatcher is": "není jasné, kdo je dispečer", "what the area can reach is not known": "nešlo ověřit, kam oblast dosáhne", "the vault is locked": "trezor v devd je zamčený", "the state of the shift was damaged": "stav směny byl poškozený",
  "the area could not be cut off": "oblast se nepodařilo na noc odpojit",
};
/** `room` puts the workers in front when it is their account, not the area's. */
const reason = (why: string) => { const [, who, what] = /^(\S+): (.+)$/.exec(why) ?? []; return REASONS[why] ?? (what && REASONS[what] ? `${REASONS[what]} (účet, na kterém jede ${who!.replaceAll(",", ", ")})` : why); };
const REFUSED: Record<string, string> = {
  "the branch already exists": "větev toho jména už na GitHubu je", "GitHub does not show the repository": "GitHub repozitář neukazuje", "the repository has another name now": "repozitář se mezitím přejmenoval", "the repository is archived": "repozitář je archivovaný",
  "the repository is public": "repozitář je veřejný a nikdo to ještě nečetl", "Coolify would build a preview of it": "Coolify by z ní samo nasadilo náhled", "a webhook would be told about it": "repozitář ji hlásí jiné službě",
  "something else than Coolify deploys it": "repozitář nasazuje i jiná služba než Coolify", "a workflow cannot be read": "nejde přečíst automatiku na GitHubu", "a workflow that would start uses secrets": "automatika na GitHubu by při ní použila hesla",
  "a workflow would run outside GitHub's own machines": "automatika by kód pustila na vlastním serveru", "a workflow that would start deploys to an environment": "automatika by ji nasadila", "a workflow that would start can write to the repository": "automatika by mohla zapisovat do repozitáře",
};
const czech = (why: string) => REFUSED[why] ?? why;

// Bots of the area have their own schedule; they are neither the owner's work nor the shift's.
// The dispatcher can be a bot too. Orca gives the chats of bots a place of the form folder:ID.
const work = (agents: Agent[], dispatcher: string) => agents.some((a) => a.state === "working" && (a.orcaSessionId === dispatcher || !a.worktreeId?.startsWith("folder:")));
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
  if (s.started && !s.cleared) {
    w.mark(area, morningOf(night) + HOUR);
    try { w.offline(area); } catch (e) { w.log(`${area}: ${message(e)}`); if (!s.stopped) end(w, area, s, "the area could not be cut off"); }
  }
  if (s.halt?.length && !s.cleared) stopWorkers(w, area, s, s.halt);
  // An area that does not answer must not keep the next step from its workers.
  const part = PARTS.find((p) => minute >= p.from && minute < p.to), left = part ? part.to - minute : 0;
  if (s.running) try { if (collect(w, area, s, !s.stopped && left > WRAP)) return; } catch (e) { w.log(`${area}: ${message(e)}`); }
  if (s.started && !s.cleared && (minute >= PARTS[0].to - CUT && minute < PARTS[1].from || minute >= PARTS[1].to - CUT && !s.stopped)) {
    // All of them, whatever they say and whatever this file thinks is running.
    if (s.running) { grab(w, area, s); s.running.paused = true; }
    return stopWorkers(w, area, s);
  }
  if (!s.asked) try { await answers(w, area, s); } catch (e) { w.log(`${area}: ${message(e)}`); } // tried again at the next tick
  if (s.stopped) return;

  if (s.running) return follow(w, area, s, left);

  const file = w.ideas(area)[0];
  if (!part || !file) return;
  const why = s.started >= MAX_TASKS ? "enough for one night" : left < ROOM ? "too late" : await blocked(w, area, s);
  if (s.why !== why) { s.why = why; w.save(area, s); }
  if (why) return;
  const idea = w.read(area, file) ?? "", title = oneLine(firstLine(idea) || file, 80), id = `${night}-${s.started + 1}-${file}`;
  w.mark(area, morningOf(night) + HOUR);
  if (!s.started) try { w.offline(area); } catch (e) { s.why = "the area could not be cut off"; w.save(area, s); open(w, area); throw e; }
  if (w.read(area, `done/${id}`) !== undefined) w.move(area, `done/${id}`, `archive/${now}-${id}`);
  // Stored before the move and the message: a tick that dies here must not start the task twice.
  const repo = repoOf(idea);
  s.running = { file: id, title, since: now, ...(!repo ? { trouble: "u úkolu chybí repozitář" } : w.allowed(area, repo) ? { repo } : { trouble: "repozitář nepatří této oblasti" }) }; s.started++; w.save(area, s);
  w.move(area, file, `running/${id}`);
  // Without it the agent works on what its clone has.
  if (s.running.repo) try { w.feed(area, s.running.repo); } catch (e) { w.log(`${area}: ${message(e)}`); }
  try { w.tell(area, START(id)); } catch (e) {
    if (e instanceof NotSent) {
      w.move(area, `running/${id}`, file); s.running = undefined; s.started--; s.why = e.why; w.save(area, s);
      if (!s.started) open(w, area);
    }
    throw e;
  }
  s.running.sent = true; w.save(area, s);
}

/** devd first: a login that does not return at once must not keep it closed, and orca-project tries the login again every minute. */
function open(w: World, area: string): void { w.mark(area, null); try { w.online(area); } catch (e) { w.log(`${area}: ${message(e)}`); } }

async function blocked(w: World, area: string, s: State): Promise<string | undefined> {
  const now = w.now();
  if (w.taken(ROOM)) return "the server is taken";
  let agents: Agent[], dispatcher: string;
  try { agents = w.agents(area); dispatcher = w.dispatcher(area); } catch (e) { w.log(`${area}: ${message(e)}`); return e instanceof NotSent ? e.why : "the area does not answer"; }
  if (work(agents, dispatcher)) return "somebody works in the area";
  // Later the dispatcher's chat moves because of the shift itself.
  if (!s.started && agents.some((a) => a.orcaSessionId === dispatcher && now - (a.updatedAt ?? 0) < QUIET)) return "somebody works in the area";
  const full = room(w, area, START_AT);
  if (full) return full;
  try {
    if (!s.reach) { s.reach = await w.reach(area); w.save(area, s); }
  } catch (e) { w.log(`${area}: ${message(e)}`); return e instanceof VaultLocked ? "the vault is locked" : "what the area can reach is not known"; }
  const p = s.reach.others;
  return p.length ? `push jinam než na GitHub by mohl nasadit: ${p.slice(0, 5).join(", ")}${p.length > 5 ? ` a další (${p.length - 5})` : ""}` : undefined;
}
function room(w: World, area: string, at: typeof START_AT): string | undefined {
  let all: ReturnType<World["limits"]> = [{ where: area }];
  try { all = w.limits(area); } catch (e) { w.log(`${area}: ${message(e)}`); }
  const full = all.flatMap(({ where, limits }) => { const why = noRoom(limits, w.now(), morningOf(placeOf(w.now()).night), at); return why ? [{ where, why }] : []; });
  // A limit that surely runs out counts at once, one missing reading does not.
  const first = full.find((x) => x.why !== UNKNOWN) ?? full[0];
  if (!first || first.where === area) return first?.why;
  w.log(`${area}: the account of ${first.where} holds the shift back: ${first.why}`);
  return `${first.where}: ${first.why}`;
}

/** When it is certain that nothing went out, `undo` forgets the message, so that the next tick sends it. Not for the one about the
 *  limits: after that the workers stop, whether anybody read it or not. */
function tellAgain(w: World, area: string, s: State, undo: () => void, text: string): void {
  try { w.tell(area, text); } catch (e) { if (e instanceof NotSent) { undo(); w.save(area, s); } throw e; }
}
function follow(w: World, area: string, s: State, left: number): void {
  const r = s.running!, now = w.now();
  if (r.paused) {
    // Also in the second part it has to fit into the limits and the window.
    if (left < ROOM || w.taken(ROOM) || room(w, area, START_AT)) return;
    s.running = { file: r.file, title: r.title, since: now, sent: true, returned: r.returned, repo: r.repo, trouble: r.trouble }; w.save(area, s);
    return tellAgain(w, area, s, () => { s.running = r; }, `[Night shift] Continue the task in ~/dispatcher/night/running/${r.file}. Its worker was put to sleep before 2:00: wake it and send its agent on. The same rules hold.`);
  }
  if (r.told === "limit") return giveUp(w, area, s, "Došel by limit předplatného.");
  const full = room(w, area, STOP_AT);
  // One reading can get lost, the next one is five minutes away.
  const unknown = !!full?.endsWith(UNKNOWN), lost = unknown && !r.blind;
  if (!!r.blind !== unknown) { r.blind = !r.blind; w.save(area, s); }
  if (full && !lost) {
    r.told = "limit"; s.why = full; w.save(area, s);
    return w.tell(area, `[Night shift] The limits run out: in 5 minutes the workers stop. Have the agent commit to its branch now, then write ~/dispatcher/night/done/${r.file} with "unfinished" and what is missing.`);
  }
  if (left <= WRAP && r.told !== "wrap") {
    const told = r.told; r.told = "wrap"; w.save(area, s);
    return tellAgain(w, area, s, () => { r.told = told; }, `[Night shift] In ${left - CUT} minutes the workers stop. Have the agent commit to its branch now. If the task is finished, write ~/dispatcher/night/done/${r.file}.`);
  }
  // Never sent again: the dispatcher may have it, and a task done twice is worse than one not done.
  if (!r.sent && now - r.since >= QUIET && !busy(w, area)) return giveUp(w, area, s, "Není jisté, jestli se úkol dostal k dispečerovi, a nikdo na něm nepracuje.");
  if (now - r.since > LONGEST + GRACE) return giveUp(w, area, s, "Nestihlo se to za hodinu a půl.");
  if (now - r.since > LONGEST && !r.told) {
    r.told = "late"; w.save(area, s);
    tellAgain(w, area, s, () => { r.told = undefined; }, `[Night shift] The time for this task is up. Have the agent commit what it has and write ~/dispatcher/night/done/${r.file} with "unfinished" and what is missing.`);
  }
}
function busy(w: World, area: string): boolean { try { return work(w.agents(area), w.dispatcher(area)); } catch { return true; } }

/** Each on its own: one that does not answer must not save the others. What failed is tried at every tick, only that: others awake
 *  by then can be the owner's. */
function stopWorkers(w: World, area: string, s: State, names = w.workers(area)): void {
  const awake = w.workers(area);
  s.halt = names.filter((n) => awake.includes(n)); w.save(area, s);
  for (const name of [...s.halt]) try { w.halt(name); s.halt = s.halt.filter((n) => n !== name); } catch (e) { w.log(`${name}: ${message(e)}`); }
  w.save(area, s);
}
/** What the agent has committed so far, while its worker still runs: the host cannot ask one that was stopped. */
function grab(w: World, area: string, s: State): Error | undefined {
  const r = s.running!;
  if (!r.repo || r.paused) return undefined;
  try { r.sha = w.take(area, r.repo, branchOf(r.file)); r.trouble = undefined; return undefined; } catch (e) {
    w.log(`${area}: ${message(e)}`);
    // Not an older state of the branch either: nobody would see that something is missing.
    r.sha = undefined; r.trouble = e instanceof Fixable ? e.cs : "změny se nepodařilo převzít";
    return e as Error;
  } finally { w.save(area, s); }
}
function finish(w: World, area: string, s: State, result: Result, note: string): void {
  const { title, file, repo, sha, trouble } = s.running!;
  s.finished.push({ title, result, note, branch: branchOf(file), repo, sha, trouble }); s.running = undefined; w.save(area, s);
}
/** True when the task went back to the dispatcher, once, because the host could not take its branch. */
function collect(w: World, area: string, s: State, again = false): boolean {
  const r = s.running!, text = w.read(area, `done/${r.file}`);
  if (text === undefined) return false;
  const { result, note } = resultOf(text), wrong = grab(w, area, s);
  if (again && wrong instanceof Fixable && result === "done" && !r.returned) {
    const kept = `archive/${w.now()}-${r.file}`;
    w.move(area, `done/${r.file}`, kept);
    r.returned = true; w.save(area, s);
    tellAgain(w, area, s, () => { w.move(area, kept, `done/${r.file}`); r.returned = undefined; }, `[Night shift] The host cannot take the branch ${branchOf(r.file)}: ${wrong.message}. Have the same agent put that right without changing anything else, then write ~/dispatcher/night/done/${r.file} again. It is not asked a second time.`);
    return true;
  }
  finish(w, area, s, result, note);
  return false;
}
function giveUp(w: World, area: string, s: State, note: string, workers = true): void {
  const { file } = s.running!;
  grab(w, area, s); finish(w, area, s, "unfinished", note);
  if (workers) stopWorkers(w, area, s);
  w.write(area, `done/${file}`, `unfinished\n${note}\n`);
}

/** The end of a night. Can run again: every step is remembered or changes nothing the second time. The `last` time nothing stops
 *  it, so that a Hub or an area that stays down does not take the next night too. */
async function close(w: World, area: string, s: State, last: boolean): Promise<void> {
  if (s.reported) return;
  const must = (f: () => void) => { try { f(); } catch (e) { if (!last) throw e; w.log(`${area}: ${message(e)}`); } };
  if (!s.closed) {
    // Whoever works in the area after an early stop, or in the evening after a morning without ticks, is not the shift.
    const same = placeOf(w.now()).night === s.night;
    // At 6:55 this was done already, unless the server was down.
    if (same && s.running && !s.running.paused) { grab(w, area, s); s.running.paused = true; }
    if (same && !s.cleared) { if (s.started && !s.stopped) stopWorkers(w, area, s); else if (s.halt?.length) stopWorkers(w, area, s, s.halt); }
    if (s.halt?.length && !s.cleared && !last) throw new Error("a worker did not stop, devd stays closed");
    if (s.running) must(() => collect(w, area, s));
    if (s.running) must(() => giveUp(w, area, s, "Do rána se to nestihlo.", false));
    open(w, area);
    s.closed = true; w.save(area, s);
  }
  // GitHub belongs to the area again, so what it is down for delays only this.
  let failed: unknown;
  for (const f of s.finished) if (f.sha && !f.url && !f.trouble) {
    try { f.url = await w.send(area, f, s.reach?.apps ?? []); } catch (e) {
      if (!(e instanceof Refused) && !last) { failed = e; continue; }
      w.log(`${area}: ${f.branch}: ${message(e)}`); f.trouble = e instanceof Refused ? czech(message(e)) : "GitHub ráno neodpovídal";
    }
    w.save(area, s);
  }
  if (failed) throw failed;
  let unsent: unknown;
  if (!s.told) {
    s.told = true; w.save(area, s);
    // Not in the evening: "send the requests now" would come as a surprise.
    if (s.finished.length && placeOf(w.now()).night === s.night) try { w.tell(area, END(s)); } catch (e) {
      w.log(`${area}: ${message(e)}`);
      // It surely did not go out: the next tick tries again. The report does not wait for that.
      if (e instanceof NotSent && !last) { s.told = false; w.save(area, s); unsent = e; }
    }
  }
  if (!s.filed) try {
    const report = w.isPrivate(area) ? undefined : reportOf(area, s, w.ideas(area).length);
    if (report && w.hub) await w.hub.report(`nocni-smena-${area}-${s.night}`, { kind: "report", ...report });
    s.filed = true; w.save(area, s);
  } catch (e) { if (!last) throw e; w.log(`${area}: the report was given up: ${message(e)}`); }
  if (unsent) throw unsent;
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
  } finally { if (owner) open(w, area); }
}
function end(w: World, area: string, s: State, why = "stopped"): void {
  s.stopped = true; s.why = why; w.save(area, s);
  if (s.running) giveUp(w, area, s, "Směna byla zastavená."); else if (s.started) stopWorkers(w, area, s);
}

const START = (file: string) => `[Night shift] Start the task in ~/dispatcher/night/running/${file} now, by the section "Night shift" of your rules. The owner sleeps: ask nothing, merge nothing, deploy nothing. GitHub cannot be reached; the agent commits to the branch ${branchOf(file)} and the host takes it from there. When it ends, write ~/dispatcher/night/done/${file}.`;
const END = (s: State) => `[Night shift] The night is over; GitHub and requests to production work again. ${s.finished.map((f) => (f.url ? `${f.branch} is on GitHub: ${f.url}.` : f.trouble && f.result !== "failed" ? `${f.branch} was not sent to GitHub (${f.trouble}); do not push it yourself, the owner decides.` : "")).filter(Boolean).join(" ")} For every task finished tonight whose branch is on GitHub and whose proof is ready, have its worker send the request now (coolify-deploy … --proof). Then write the owner a short summary: what is finished, what is not and why, what waits for them.`;

// ---- The real server ----

/** One bundle. A whole history of a big repository has no business in the work of a night. */
/** Of a command, because an agent can add to what its container says. */
const MAX_OUTPUT = 32 * 1024 * 1024;
const MAX_BUNDLE = 200 * 1024 * 1024;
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
  const r = Bun.spawnSync(cmd, { stdin: Buffer.from(input), timeout: seconds * 1000, maxBuffer: MAX_OUTPUT });
  if (r.exitCode !== 0) throw new Error(`${cmd.slice(0, 4).join(" ")} failed: ${r.stderr.toString().trim().slice(0, 300)}`);
  return r.stdout.toString();
}
/** In the area's container, in ~/dispatcher/night. */
const inside = (area: string, script: string, args: string[] = [], input = "") =>
  sh(["docker", "exec", "-i", `orca-${area}`, "sh", "-c", `mkdir -p ~/dispatcher/night/running ~/dispatcher/night/done ~/dispatcher/night/archive && cd ~/dispatcher/night && ${script}`, "sh", ...args], input);

/** From `orca-ide account list --json`, for the Claude account in use. A worker has none selected, its reading is of the login it started with. */
export function limitsOf(answer: string): Limits | undefined {
  const r = JSON.parse(answer).result, c = r?.rateLimits?.claude as Record<string, any> | undefined;
  if (c?.status !== "ok" || !(c.updatedAt > 0)) return undefined;
  // Right after a switch the reading is still of the account before.
  if ((c.usageMetadata?.readingAccount?.accountId ?? null) !== (r.claude?.activeAccountId ?? null)) return undefined;
  const of = (w: any): Window[] => typeof w?.usedPercent === "number" && typeof w.resetsAt === "number" ? [{ pct: w.usedPercent, resetsAt: w.resetsAt, length: (w.windowMinutes ?? 10_080) * MIN }] : [];
  const week = Object.entries(c).flatMap(([k, v]) => (/^(weekly|.+Weekly)$/.test(k) ? of(v) : []));
  return week.length ? { at: c.updatedAt, week, session: of(c.session)[0] } : undefined;
}

/** The workers whose agents use another Claude account than the one selected in the area, together those with the same one. `env` is
 *  what the host started a worker with. */
export function elsewhere(answer: string, workers: { name: string; env: string[] }[]): string[][] {
  const active = JSON.parse(answer).result?.claude?.activeAccountId, groups = new Map<string, string[]>();
  for (const { name, env } of workers) {
    // Without a shared login it has one of its own.
    const account = env.map((e) => /^CLAUDE_CONFIG_DIR=\/logins\/claude-profiles\/([^/]+)\/home$/.exec(e)?.[1]).find(Boolean) ?? name;
    if (account !== active) groups.set(account, [...groups.get(account) ?? [], name]);
  }
  return [...groups.values()];
}

/** What `orca-project login` copies into the area in the daytime. A closed area does not get the owner's GitHub login. */
function loginsOf(area: string): { host: string; token: string }[] {
  const out: { host: string; token: string }[] = [], own = join(AREAS, `${area}.git-credentials`);
  const gh = sh(["bash", "-c", '. /etc/orca-projects.env; printf %s "${GH_HOSTS:-}"']);
  if (gh && existsSync(gh) && !existsSync(join(AREAS, `${area}.closed`)) && !/^CLOSED=1$/m.test(readFileSync(`/var/lib/orca-${area}/config`, "utf8"))) {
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

const githubToken = (area: string): string => {
  const token = loginsOf(area).find((l) => l.host === "github.com")?.token;
  if (!token) throw new Error(`${area} has no login to GitHub`);
  return token;
};
/** The identity the area's commits have anyway, see `orca-project login`. */
function identityOf(area: string) {
  const own = join(AREAS, `${area}.gitconfig`), get = (key: string) => sh(["git", "config", ...(existsSync(own) ? ["-f", own] : ["-f", "/root/.gitconfig"]), key]).trim();
  return { name: get("user.name"), email: get("user.email") };
}
/** The host's own copy of a repository and a throwaway container to work on it: no rights, no login, a network only to fetch and send. */
function copyOf(area: string, repo: string): { dir: string; run: Run } {
  const dir = join(STATE, "repos", repo.toLowerCase().replace("/", "__")), image = /^IMAGE=(\S+)$/m.exec(readFileSync(`/var/lib/orca-${area}/config`, "utf8"))?.[1];
  if (!image) throw new Error(`${area} has no image`);
  mkdirSync(dir, { recursive: true, mode: 0o700 }); chownSync(dir, 1000, 1000);
  return { dir, run: (cmd, o = {}) => {
    const env = o.env ?? {};
    const r = Bun.spawnSync(["docker", "run", "--rm", "-i", "--init", "--user", "1000:1000", "--network", o.net ? "bridge" : "none", "--read-only", "--tmpfs", "/tmp", "--memory", "2g", "--cap-drop", "ALL", "--security-opt", "no-new-privileges",
      "-v", `${dir}:/repo`, "-w", "/repo", ...Object.keys(env).flatMap((k) => ["-e", k]), image, ...cmd], { stdin: Buffer.from(o.input ?? ""), env: { ...process.env, ...env }, timeout: 150_000, maxBuffer: MAX_OUTPUT });
    return { code: r.exitCode ?? 1, out: r.stdout.toString(), err: r.stderr.toString() };
  } };
}
function feed(project: string, repo: string, fresh: boolean): void {
  const area = project.replace(/-w[0-9]+$/, ""), { dir, run } = copyOf(area, repo), main = refresh(run, githubRemote(repo, githubToken(area)));
  const made = run(["git", "bundle", "create", "-q", "out.bundle", "--branches"]);
  if (made.code !== 0) throw new Error(`${repo}: no copy for ${project}: ${made.err.trim().slice(0, 200)}`);
  try { sh(["bash", "-c", 'docker exec -i "orca-$1" sh -c "$2" sh "$3" "$4" "$5" "$6" < "$7"', "-", project, GET, repo.split("/")[1]!, repo, fresh ? "new" : "", main, join(dir, "out.bundle")], "", 150); }
  finally { rmSync(join(dir, "out.bundle"), { force: true }); }
}

/** `projects`: where their folders orca-NAME are. */
export function server(projects = "/var/lib"): World {
  const env = existsSync("/etc/orca-night.env") ? Object.fromEntries(readFileSync("/etc/orca-night.env", "utf8").split("\n").flatMap((l) => { const m = /^([A-Z_]+)=(.*)$/.exec(l.trim()); return m ? [[m[1]!, m[2]!]] : []; })) : {};
  const hub = async (method: string, path: string, body?: unknown): Promise<any> => {
    const r = await fetch(`${env.HUB_URL}${path}`, { method, headers: { authorization: `Bearer ${env.HUB_TOKEN}`, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(20_000), redirect: "error" });
    // 409: the owner has already answered this report.
    if (!r.ok && !(method === "PUT" && r.status === 409)) throw new Error(`the Hub answered ${r.status}`);
    return r.json();
  };
  const agentsIn = (project: string): Agent[] => JSON.parse(sh(["docker", "exec", `orca-${project}`, "orca-ide", "agent", "list", "--json"])).result.agents;
  const dispatcherOf = (area: string): string => {
    const r = Bun.spawnSync(["docker", "exec", `orca-${area}`, "bash", "-c", readFileSync(join(LIB, "orca-dispatcher"), "utf8")], { timeout: 30_000, maxBuffer: MAX_OUTPUT });
    if (r.exitCode === 44) throw new NotSent(`${area}: ${r.stderr.toString().trim().slice(0, 300)}`);
    if (r.exitCode !== 0) throw new NotSent(`${area}: ${r.stderr.toString().trim().slice(0, 300)}`, "it is not clear who the dispatcher is");
    return r.stdout.toString().trim();
  };
  const file = (area: string) => join(STATE, `${area}.json`);
  const workers = (area: string) => readdirSync(projects).map((d) => new RegExp(`^orca-(${area}-w[0-9]+)$`).exec(d)?.[1]).filter((n): n is string => !!n && existsSync(`${projects}/orca-${n}/config`) && !existsSync(`${projects}/orca-${n}/asleep`));
  const settings = (area: string) => readFileSync(join(AREAS, `${area}.night`), "utf8").split("\n").map((l) => l.trim().split(/\s+/));
  const devd = async (area: string): Promise<{ autoDeploys: AutoDeploy[] }> => {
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
    dispatcher: dispatcherOf,
    limits: (area) => {
      const list = (project: string) => sh(["docker", "exec", `orca-${project}`, "orca-ide", "account", "list", "--json"]);
      const read = (project: string): Limits | undefined => {
        const known = limitsOf(list(project));
        if (known && Date.now() - known.at < ASK_AFTER) return known;
        // Orca answers after 10 s at the latest or not; the new reading is then in its list a moment later.
        try { sh(["docker", "exec", "-i", `orca-${project}`, "node", "-e", readFileSync(join(LIB, "orca-rpc.js"), "utf8"), "accounts.list"], '{"refreshProvider":"claude"}'); } catch (e) { console.error(`${project}: ${message(e)}`); }
        return limitsOf(list(project));
      };
      // One that does not answer is unknown, the others still count.
      const of = (project: string) => { try { return read(project); } catch (e) { console.error(`${project}: ${message(e)}`); return undefined; } };
      // The work runs in the workers, and one keeps its account until it rests (`orca-project follow`). The area's counts too: its dispatcher
      // uses it, and so does every worker that is woken. Each account is asked about once, Anthropic refuses who asks too often; another
      // worker on it is asked only when the first does not know. In one whose container is gone nobody works.
      const running = new Set(sh(["docker", "ps", "--format", "{{.Names}}"]).split("\n"));
      const envs = workers(area).sort().filter((name) => running.has(`orca-${name}`)).map((name) => {
        try { return { name, env: JSON.parse(sh(["docker", "inspect", "-f", "{{json .Config.Env}}", `orca-${name}`])) as string[] }; } catch (e) { console.error(`${name}: ${message(e)}`); return { name, env: [] }; }
      });
      const first = (names: string[]) => { for (const n of names) { const l = of(n); if (l) return l; } return undefined; };
      return [[area], ...elsewhere(list(area), envs)].map((names) => ({ where: names.join(), limits: first(names) }));
    },
    reach: async (area) => {
      const list = join(AREAS, `${area}.repos`), apps = (await devd(area)).autoDeploys;
      return { apps, others: otherServers([...new Set(loginsOf(area).map((l) => l.host))].filter((h) => h !== "github.com"), settings(area).filter(([word]) => word === "harmless").map((l) => l[1]?.toLowerCase() ?? ""),
        existsSync(list) ? readFileSync(list, "utf8").split("\n").map((l) => l.trim().toLowerCase().replace(/^https?:\/\//, "").replace(/(\.git)?\/*$/, "")).filter(Boolean) : [], apps) };
    },
    offline: (area) => { sh(["orca-project", "night-net", area, "off"], "", 240); },
    online: (area) => { sh(["orca-project", "night-net", area, "on"], "", 300); },
    allowed: (area, repo) => Bun.spawnSync(["orca-project", "repo-allowed", area, `https://github.com/${repo}`], { timeout: 20_000 }).exitCode === 0,
    feed: (area, repo) => { for (const project of [area, ...workers(area)]) feed(project, repo, false); },
    take: (area, repo, branch) => {
      const { dir, run } = copyOf(area, repo), known = run(["git", "symbolic-ref", "-q", "HEAD"]).code === 0 && heads(run).length ? mainOf(run) : refresh(run, githubRemote(repo, githubToken(area)));
      const input = heads(run).map((h) => `${h}\n`).join(""), found = new Set<string>(), file = join(dir, "in.bundle");
      for (const project of [area, ...workers(area)]) try {
        // The size is limited out here: whatever runs in there belongs to the agent.
        const r = Bun.spawnSync(["bash", "-c", 'set -o pipefail; docker exec -i "orca-$1" sh -c "$2" sh "$3" "$4" | head -c "$5" > "$6"', "-", project, GIVE, repo.split("/")[1]!, branch, String(MAX_BUNDLE), file], { stdin: Buffer.from(input), timeout: 120_000, maxBuffer: MAX_OUTPUT });
        if (r.exitCode === 3) continue;
        if (r.stderr.toString().includes("empty bundle")) throw new Fixable("the branch has no new commit", "na větvi není žádná nová změna");
        if (statSync(file).size >= MAX_BUNDLE) throw new Fixable("the new commits are too big", "změny jsou moc velké");
        if (r.exitCode !== 0) throw new Error(`${project} did not hand over ${branch}: ${r.stderr.toString().trim().slice(0, 200)}`);
        found.add(accept(run, "in.bundle", branch));
      } finally { rmSync(file, { force: true }); }
      if (!found.size) throw new Fixable(`no worker that is awake has it in ~/projects/${repo.split("/")[1]}`, "větev s prací chybí");
      if (found.size > 1) throw new Fixable("two workers have it with different commits", "stejnou větev mají dva agenti");
      const [sha] = [...found] as [string];
      check(run, known, sha, identityOf(area));
      return sha;
    },
    send: async (area, f, apps) => {
      const repo = f.repo!, token = githubToken(area), { run } = copyOf(area, repo), remote = githubRemote(repo, token), github = api(token);
      const main = refresh(run, remote), why = await branchDanger(github, repo, apps, workflowsOf(run, main, f.sha!));
      if (why) throw new Refused(why);
      push(run, remote, f.sha!, f.branch);
      return pullRequest(github, repo, main, f);
    },
    tell: (area, text) => {
      const chat = dispatcherOf(area);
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

/** Undefined for 403 and 404, also for a POST that GitHub does not accept (422). */
export type Api = (path: string, body?: object) => Promise<any>;
const api = (token: string): Api => async (path, body) => {
  const r = await fetch(`https://api.github.com/${path}`, { method: body ? "POST" : "GET", body: body && JSON.stringify(body), headers: { authorization: `Bearer ${token}`, accept: "application/vnd.github+json", "user-agent": "night-shift" }, signal: AbortSignal.timeout(20_000), redirect: body ? "error" : "follow" }); // a renamed repository answers with a redirect
  if (r.status === 404 || r.status === 403 && r.headers.get("x-ratelimit-remaining") !== "0" || body && r.status === 422) return undefined;
  if (!r.ok) throw new Error(`GitHub answered ${r.status}`);
  return r.json();
};
/** Draft, or where the plan has none for private repositories, a usual one that says so in its title. */
export async function pullRequest(github: Api, repo: string, main: string, f: Finished): Promise<string> {
  const before = await github(`repos/${repo}/pulls?state=all&head=${encodeURIComponent(`${repo.split("/")[0]}:${f.branch}`)}`);
  if (Array.isArray(before) && before[0]) return before[0].html_url;
  const text = { head: f.branch, base: main, body: `Work of the night shift${f.result === "done" ? "" : ", not finished"}. Nobody has read it yet; it is merged only by the owner.` };
  const made = await github(`repos/${repo}/pulls`, { ...text, title: f.title, draft: true }) ?? await github(`repos/${repo}/pulls`, { ...text, title: `[Koncept] ${f.title}` });
  if (typeof made?.html_url !== "string") throw new Error("GitHub did not accept the pull request");
  return made.html_url;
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
  } else if (cmd === "feed" && area && by && repoOf(`repo: ${by}`)) feed(area, repoOf(`repo: ${by}`)!, process.argv[5] === "new");
  else if (cmd === "check" && area && areas().includes(area)) {
    const { others, apps } = await w.reach(area), github = api(githubToken(area)), branches: Record<string, string> = {};
    const list = join(AREAS, `${area}.repos`);
    for (const repo of (existsSync(list) ? readFileSync(list, "utf8") : "").split("\n").flatMap((l) => repoOf(`repo: ${l.trim()}`) ?? [])) {
      const files = await github(`repos/${repo}/contents/.github/workflows`), texts: string[] = [];
      for (const f of Array.isArray(files) ? files : []) if (/\.ya?ml$/i.test(f.name)) texts.push(Buffer.from((await github(`repos/${repo}/contents/${f.path}`))?.content ?? "", "base64").toString());
      branches[repo] = await branchDanger(github, repo, apps, texts) ?? "yes";
    }
    console.log(JSON.stringify({ limits: w.limits(area).map((l) => ({ where: l.where, limits: l.limits ?? null })), otherServersMayDeploy: others, branchInTheMorning: branches }, null, 2));
  }
  else if (cmd === "status") for (const a of areas()) try { console.log(a, JSON.stringify(w.load(a) ?? {})); } catch (e) { console.log(a, message(e)); }
  else { console.error(`usage: ${LIB}/night-shift.ts tick | stop AREA [agent] | check AREA | status`); process.exit(2); }
}
