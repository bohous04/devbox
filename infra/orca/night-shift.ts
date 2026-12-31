#!/usr/bin/env bun
// Night shift: in an area with /etc/orca-areas/NAME.night it hands the ideas in ~/dispatcher/night to that area's
// dispatcher, one after another, while the owner sleeps. Everything that must not depend on an agent is decided here:
// when, how many, and whether there is room in the limits. devd refuses requests of the area until the morning.
//   night-shift.ts tick          every 5 minutes at night, orca-night.timer
//   night-shift.ts stop AREA     the owner works after all; ends this night
//   night-shift.ts status
// NAME.night: empty, or the word `private` when nothing about its work may leave the server for the Hub.
// /etc/orca-night.env: HUB_URL and HUB_TOKEN of a source allowed to send reports; without it there is no report.
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const MIN = 60_000, HOUR = 60 * MIN;
const MAX_TASKS = 4;
/** A task gets this long, and none starts with less time than ROOM before the end of its part of the night. */
const LONGEST = 90 * MIN, GRACE = 10 * MIN, ROOM = 45;
/** In minutes of the Prague day. 2:00 to 5:00 belongs to backups and updates. */
const PARTS = [{ name: "evening", from: 22 * 60, to: 26 * 60 }, { name: "morning", from: 29 * 60, to: 31 * 60 }] as const;
const WRAP = 15, CUT = 5;
/** How old a reading of the limits may be. Orca asks only while somebody works in it, and usage only grows. */
const OLDEST = 12 * HOUR;
const QUIET = 30 * MIN;

export interface Agent { state?: string; kind?: string; worktreeId?: string; orcaSessionId?: string; updatedAt?: number }
export interface Window { pct: number; resetsAt: number; length: number }
export interface Limits { at: number; week: Window[]; session?: Window }
export type Result = "done" | "failed" | "unfinished";
export interface State {
  /** The day whose morning ends this night. */
  night: string;
  started: number;
  running?: { file: string; title: string; since: number; told?: "wrap" | "late"; paused?: boolean };
  finished: { title: string; result: Result; note: string }[];
  /** Why ideas were left waiting, the last reason only. */
  why?: string;
  /** Highest `answered` that was read from the Hub. */
  answered: number;
  asked?: boolean; stopped?: boolean; closed?: boolean; reported?: boolean;
}
/** Everything outside this file. All of it may throw; the next tick then continues from the stored state. */
export interface World {
  now: () => number;
  load: (area: string) => State | undefined;
  save: (area: string, s: State) => void;
  /** Undefined when the server is free for that many minutes, otherwise why not. */
  taken: (minutes: number) => string | undefined;
  ideas: (area: string) => string[];
  read: (area: string, file: string) => string | undefined;
  write: (area: string, file: string, text: string) => void;
  move: (area: string, from: string, to: string) => void;
  /** Of the area and of its workers that are awake; `where` is the project's name. */
  agents: (area: string) => (Agent & { where: string })[];
  limits: (area: string) => Limits | undefined;
  tell: (area: string, text: string) => void;
  /** Stops a worker although its agent works. Its files stay. */
  halt: (worker: string) => void;
  /** Until when devd refuses requests of the area; null ends it. */
  mark: (area: string, until: number | null) => void;
  hub?: { answers: (since: number) => Promise<{ key: string; state: string; answer: string | null; answered: number }[]>; report: (key: string, item: { kind: "report"; title: string; text: string }) => Promise<void> };
  isPrivate: (area: string) => boolean;
  log: (text: string) => void;
}

const clock = new Intl.DateTimeFormat("sv-SE", { timeZone: "Europe/Prague", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
/** Minutes since midnight of the evening, so a night runs from 22:00 (1320) to 7:00 (1860), and the date of its morning. */
export function placeOf(now: number): { minute: number; night: string } {
  const at = clock.format(now), hour = Number(at.slice(11, 13)), minute = hour * 60 + Number(at.slice(14, 16));
  const morning = hour >= 12 ? clock.format(now + 12 * HOUR) : at;
  return { minute: hour < 12 ? minute + 24 * 60 : minute, night: morning.slice(0, 10) };
}

/** Undefined when the subscription has room for another task tonight. The owner's day goes first. */
export function noRoom(l: Limits | undefined, now: number, morning: number): string | undefined {
  if (!l || now - l.at > OLDEST) return "the limits are not known";
  for (const w of l.week) {
    if (w.resetsAt <= now) continue; // a new week began since the reading
    const elapsed = 100 * (1 - (w.resetsAt - now) / w.length);
    if (w.pct > elapsed) return "the weekly limit runs out faster than the week";
  }
  const s = l.session;
  if (s && s.resetsAt > now && s.pct > (s.resetsAt > morning ? 30 : 80)) return "the five-hour limit is needed in the morning";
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
};

const work = (agents: Agent[]) => agents.some((a) => a.state === "working");
const isDispatcher = (a: Agent) => a.kind === "chat" && !!a.worktreeId?.endsWith("::/home/dev/dispatcher");

export async function tick(w: World, area: string): Promise<void> {
  const now = w.now(), { minute, night } = placeOf(now), isNight = minute >= PARTS[0].from && minute < PARTS[1].to;
  let s = w.load(area);
  if (s && (!isNight || s.night !== night)) { await close(w, area, s); if (!s.reported) return; }
  if (!isNight) return;
  if (!s || s.night !== night) { s = { night, started: 0, finished: [], answered: s?.answered ?? 0 }; w.save(area, s); }
  if (!s.asked) await answers(w, area, s);
  if (s.stopped) return;

  const part = PARTS.find((p) => minute >= p.from && minute < p.to), left = part ? part.to - minute : 0;
  if (s.running) {
    const text = w.read(area, `done/${s.running.file}`);
    if (text !== undefined) { s.finished.push({ title: s.running.title, ...resultOf(text) }); s.running = undefined; w.save(area, s); }
  }
  if (s.running) return follow(w, area, s, left);

  const file = w.ideas(area)[0];
  if (!part || !file) return;
  const why = s.started >= MAX_TASKS ? "enough for one night" : left < ROOM ? "too late" : blocked(w, area, s, now, now + (PARTS[1].to - minute) * MIN);
  if (s.why !== why) { s.why = why; w.save(area, s); }
  if (why) return;
  const title = oneLine(firstLine(w.read(area, file) ?? "") || file, 80);
  w.mark(area, now + (PARTS[1].to - minute) * MIN);
  w.move(area, file, `running/${file}`);
  // Stored before the message: a tick that dies here must not start the task twice.
  s.running = { file, title, since: now }; s.started++; w.save(area, s);
  try { w.tell(area, START(file)); } catch (e) {
    w.move(area, `running/${file}`, file); s.running = undefined; s.started--; s.why = "the dispatcher has no open chat"; w.save(area, s);
    throw e;
  }
}

function blocked(w: World, area: string, s: State, now: number, morning: number): string | undefined {
  if (w.taken(ROOM)) return "the server is taken";
  const agents = w.agents(area);
  if (work(agents)) return "somebody works in the area";
  // Later the dispatcher's chat moves because of the shift itself.
  if (!s.started && agents.some((a) => isDispatcher(a) && now - (a.updatedAt ?? 0) < QUIET)) return "somebody works in the area";
  return noRoom(w.limits(area), now, morning);
}

function follow(w: World, area: string, s: State, left: number): void {
  const r = s.running!, now = w.now();
  if (r.paused) {
    // Also in the second part it has to fit into the limits and the window.
    if (left < ROOM || w.taken(ROOM) || noRoom(w.limits(area), now, now + left * MIN)) return;
    s.running = { file: r.file, title: r.title, since: now }; w.save(area, s);
    return w.tell(area, `[Night shift] Continue the task in night/running/${r.file}. Its worker was put to sleep at 2:00: wake it and send its agent on. The same rules hold.`);
  }
  if (left <= CUT) { halt(w, area); r.paused = true; return w.save(area, s); }
  if (left <= WRAP && r.told !== "wrap") {
    r.told = "wrap"; w.save(area, s);
    return w.tell(area, `[Night shift] In ${left - CUT} minutes the workers stop. Have the agent commit and push to its branch now. If the task is finished, write night/done/${r.file}.`);
  }
  if (now - r.since > LONGEST + GRACE) return giveUp(w, area, s, "Nestihlo se to za hodinu a půl.");
  if (now - r.since > LONGEST && !r.told) {
    r.told = "late"; w.save(area, s);
    w.tell(area, `[Night shift] The time for this task is up. Have the agent push what it has and write night/done/${r.file} with "unfinished" and what is missing.`);
  }
}
function halt(w: World, area: string): void {
  // Nobody worked here when the shift began, so what works now belongs to it. The area itself stays up.
  for (const name of new Set(w.agents(area).filter((a) => a.where !== area && a.state === "working").map((a) => a.where))) w.halt(name);
}
function giveUp(w: World, area: string, s: State, note: string): void {
  const r = s.running!;
  halt(w, area);
  w.write(area, `done/${r.file}`, `unfinished\n${note}\n`);
  s.finished.push({ title: r.title, result: "unfinished", note }); s.running = undefined; w.save(area, s);
}

/** The end of a night. Can run again: every step is remembered or changes nothing the second time. */
async function close(w: World, area: string, s: State): Promise<void> {
  if (s.reported) return;
  if (!s.closed) {
    if (s.running) {
      const text = w.read(area, `done/${s.running.file}`);
      if (text !== undefined) { s.finished.push({ title: s.running.title, ...resultOf(text) }); s.running = undefined; w.save(area, s); } else giveUp(w, area, s, "Do rána se to nestihlo.");
    }
    w.mark(area, null);
    s.closed = true; w.save(area, s);
    if (s.finished.length) try { w.tell(area, END); } catch (e) { w.log(`${area}: ${(e as Error).message}`); }
  }
  const report = w.isPrivate(area) ? undefined : reportOf(area, s, w.ideas(area).length);
  if (report && w.hub) await w.hub.report(`nocni-smena-${area}-${s.night}`, { kind: "report", ...report });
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

export function stop(w: World, area: string): void {
  const s = w.load(area);
  if (!s || s.closed) { w.mark(area, null); return; }
  if (s.running) giveUp(w, area, s, "Směna byla zastavená.");
  s.stopped = true; s.why = "stopped"; w.save(area, s);
  w.mark(area, null);
}

const START = (file: string) => `[Night shift] Start the task in night/running/${file} now, by the section "Night shift" of your rules. The owner sleeps: ask nothing, merge nothing, deploy nothing. When it ends, write night/done/${file}.`;
const END = `[Night shift] The night is over and requests to production work again. For every task finished tonight whose proof is ready, have its worker send the request now (coolify-deploy … --proof). Then write the owner a short summary: what is finished, what is not and why, what waits for them.`;

// ---- The real server ----

const LIB = import.meta.dir, AREAS = "/etc/orca-areas", STATE = "/var/lib/orca-night", GATE = "/run/devd-orca";
export const FILE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,80}\.md$/;
const areas = () => (existsSync(AREAS) ? readdirSync(AREAS) : []).map((f) => /^([a-z][a-z0-9-]{0,30})\.night$/.exec(f)?.[1]).filter((n): n is string => !!n);

function sh(cmd: string[], input = "", seconds = 30): string {
  const r = Bun.spawnSync(cmd, { stdin: Buffer.from(input), timeout: seconds * 1000 });
  if (r.exitCode !== 0) throw new Error(`${cmd.slice(0, 4).join(" ")} failed: ${r.stderr.toString().trim().slice(0, 300)}`);
  return r.stdout.toString();
}
/** In the area's container, in ~/dispatcher/night. */
const inside = (area: string, script: string, args: string[] = [], input = "") =>
  sh(["docker", "exec", "-i", `orca-${area}`, "sh", "-c", `mkdir -p ~/dispatcher/night/running ~/dispatcher/night/done && cd ~/dispatcher/night && ${script}`, "sh", ...args], input);

/** From `orca-ide account list --json`, for the Claude account in use. */
export function limitsOf(answer: string): Limits | undefined {
  const c = JSON.parse(answer).result?.rateLimits?.claude as Record<string, any> | undefined;
  if (c?.status !== "ok" || !(c.updatedAt > 0)) return undefined;
  const of = (w: any): Window[] => typeof w?.usedPercent === "number" && typeof w.resetsAt === "number" ? [{ pct: w.usedPercent, resetsAt: w.resetsAt, length: (w.windowMinutes ?? 10_080) * MIN }] : [];
  const week = Object.entries(c).flatMap(([k, v]) => (/^(weekly|.+Weekly)$/.test(k) ? of(v) : []));
  return week.length ? { at: c.updatedAt, week, session: of(c.session)[0] } : undefined;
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
  return {
    now: Date.now, log: (t) => console.error(t),
    load: (area) => (existsSync(file(area)) ? JSON.parse(readFileSync(file(area), "utf8")) as State : undefined),
    save: (area, s) => { mkdirSync(STATE, { recursive: true, mode: 0o700 }); writeFileSync(`${file(area)}.new`, JSON.stringify(s)); renameSync(`${file(area)}.new`, file(area)); },
    taken: (minutes) => { const r = Bun.spawnSync(["/usr/local/sbin/night-window", String(minutes)], { timeout: 10_000 }); return r.exitCode === 0 ? undefined : r.stdout.toString().trim() || "night-window does not answer"; },
    ideas: (area) => inside(area, "ls -1").split("\n").filter((f) => FILE.test(f)).sort(),
    read: (area, f) => { const t = inside(area, '[ ! -f "$1" ] || { echo +; head -c 20000 "$1"; }', [f]); return t.startsWith("+\n") ? t.slice(2) : undefined; },
    write: (area, f, text) => { inside(area, 'cat > "$1.new" && mv "$1.new" "$1"', [f], text); },
    move: (area, from, to) => { inside(area, 'mv -- "$1" "$2"', [from, to]); },
    agents: (area) => [area, ...sh(["orca-project", "list"]).split("\n").map((l) => l.split("\t")[0]!).filter((n) => new RegExp(`^${area}-w[0-9]+$`).test(n) && !existsSync(`/var/lib/orca-${n}/asleep`))]
      .flatMap((where) => agentsIn(where).map((a) => ({ ...a, where }))),
    limits: (area) => limitsOf(sh(["docker", "exec", `orca-${area}`, "orca-ide", "account", "list", "--json"])),
    tell: (area, text) => {
      const chat = agentsIn(area).filter(isDispatcher).sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0))[0]?.orcaSessionId;
      if (!chat) throw new Error(`${area}: the dispatcher has no open chat`);
      if (JSON.parse(sh(["docker", "exec", `orca-${area}`, "orca-ide", "agent", "send", chat, text, "--json"])).ok !== true) throw new Error(`${area}: the message did not reach the dispatcher`);
    },
    halt: (worker) => { sh(["orca-project", "sleep", worker, "now"], "", 120); },
    mark: (area, until) => {
      const f = join(GATE, area, "night");
      if (until === null) return rmSync(f, { force: true });
      if (!existsSync(join(GATE, area))) return; // no gate to production, so nothing to refuse
      writeFileSync(`${f}.new`, String(until)); chmodSync(`${f}.new`, 0o644); renameSync(`${f}.new`, f);
    },
    isPrivate: (area) => readFileSync(join(AREAS, `${area}.night`), "utf8").split(/\s+/).includes("private"),
    hub: env.HUB_URL && env.HUB_TOKEN ? {
      answers: async (since) => (await hub("GET", `/api/inbox/items?changed=${since}`)).items,
      report: async (key, item) => { await hub("PUT", `/api/inbox/items/${key}`, item); },
    } : undefined,
  };
}

if (import.meta.main) {
  const [cmd, area] = process.argv.slice(2), w = server();
  if (cmd === "tick") {
    let failed = false;
    for (const a of areas()) try { await tick(w, a); } catch (e) { failed = true; console.error(`${a}: ${(e as Error).message}`); }
    if (failed) process.exit(1);
  } else if (cmd === "stop" && area && areas().includes(area)) { stop(w, area); console.log("The night shift is over for this night."); }
  else if (cmd === "status") for (const a of areas()) console.log(a, JSON.stringify(w.load(a) ?? {}));
  else { console.error(`usage: ${LIB}/night-shift.ts tick | stop AREA | status`); process.exit(2); }
}
