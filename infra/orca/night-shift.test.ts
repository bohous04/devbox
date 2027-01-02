import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Fixable, Refused } from "./night-git.ts";
import { elsewhere, FILE, limitsOf, morningOf, noRoom, NotSent, placeOf, pullRequest, resultOf, stateOf, stop, VaultLocked, tick, type Agent, type Finished, type Limits, type State, type World } from "./night-shift.ts";

const MIN = 60_000, HOUR = 60 * MIN, DAY = 24 * HOUR;
/** Prague winter time is UTC+1. */
const at = (day: number, time: string) => Date.parse(`2027-01-${String(day).padStart(2, "0")}T${time}:00+01:00`);
const item = (area: string, day: string) => `nocni-smena-${area}-${day}`;
const roomy = (now: number): Limits => ({ at: now, week: [{ pct: 10, resetsAt: now + 3 * DAY, length: 7 * DAY }], session: { pct: 5, resetsAt: now + 4 * HOUR, length: 5 * HOUR } });

function night(ideas: Record<string, string> = { "a.md": "Hledání na webu\nowner's words" }) {
  const files = { ...ideas };
  const s = { now: at(10, "22:00"), taken: undefined as string | undefined, agents: [] as (Agent & { where: string })[], limits: undefined as Limits | null | undefined, workersLimits: [] as (Limits | undefined)[], chat: true, unclear: false, lost: false, awake: [] as string[], stuck: [] as string[], areaDown: false, enabled: true, others: [] as string[], online: true, leaky: false, take: (() => "a".repeat(40)) as () => string, send: (async () => "https://github.com/o/web/pull/1") as () => Promise<string>, hubDown: false, private: false, answers: [] as { key: string; state: string; answer: string | null; answered: number }[] };
  const log: string[] = [], told: string[] = [], halted: string[] = [], reports: { key: string; title: string; text: string }[] = [], marks: (number | null)[] = [];
  let state: string | undefined;
  const w: World = {
    now: () => s.now, enabled: () => s.enabled, log: () => {}, load: () => (state ? stateOf(state) : undefined), save: (_a, x) => { state = JSON.stringify(x); },
    taken: () => s.taken, ideas: () => Object.keys(files).filter((f) => FILE.test(f)).sort(), read: (_a, f) => { if (s.areaDown) throw new Error("down"); return files[f]; }, write: (_a, f, t) => { files[f] = t; },
    move: (_a, from, to) => { files[to] = files[from]!; delete files[from]; }, agents: () => { if (s.areaDown) throw new Error("down"); return s.agents; }, dispatcher: () => { if (s.unclear) throw new NotSent("two chats", "it is not clear who the dispatcher is"); return "chat"; }, workers: () => s.awake, reach: async () => ({ others: s.others, apps: [] }),
    offline: () => { log.push("off"); if (s.leaky) throw new Error("reachable"); s.online = false; }, online: () => { log.push("on"); s.online = true; }, allowed: (_a, repo) => repo.startsWith("o/"),
    feed: (_a, repo) => { log.push(`feed ${repo}`); }, take: (_a, _r, branch) => { log.push(`take ${branch}`); return s.take(); }, send: async (_a, f) => { log.push(`send ${f.branch} ${s.online ? "online" : "offline"}`); return s.send(); },
    limits: (a) => [{ where: a, limits: s.limits === null ? undefined : s.limits ?? roomy(s.now) }, ...s.workersLimits.map((limits, i) => ({ where: `${a}-w${i + 1}`, limits }))],
    tell: (_a, t) => { if (!s.chat) throw new NotSent("no open chat"); told.push(t); if (s.lost) throw new Error("timed out"); }, halt: (n) => { log.push(`halt ${n}`); if (s.stuck.includes(n)) throw new Error("no answer"); halted.push(n); s.awake = s.awake.filter((x) => x !== n); }, mark: (_a, u) => { marks.push(u); }, isPrivate: () => s.private,
    hub: { answers: async () => s.answers, report: async (key, i) => { if (s.hubDown) throw new Error("down"); reports.push({ key, title: i.title, text: i.text }); } },
  };
  const to = async (day: number, time: string) => { s.now = at(day, time); await tick(w, "apps"); };
  /** The name under which the n-th task of the night runs. */
  const id = (n: number, file: string, day = "2027-01-11") => `${day}-${n}-${file}`;
  const damage = (text: string) => { state = text; };
  return { id, log, damage, s, w, files, told, halted, reports, marks, to, state: () => JSON.parse(state!) as State };
}

test("the night runs from 22:00 to 7:00 in Prague, also in summer", () => {
  expect(placeOf(at(10, "22:00"))).toEqual({ minute: 1320, night: "2027-01-11" });
  expect(placeOf(at(11, "01:15"))).toEqual({ minute: 1515, night: "2027-01-11" });
  expect(placeOf(Date.parse("2027-07-10T20:00:00Z"))).toEqual({ minute: 1320, night: "2027-07-11" });
});

test("one task after another, devd closed until 7:00, one report in the morning", async () => {
  const h = night({ "a.md": "# Hledání\nx", "b.md": "Patička" });
  await h.to(10, "21:55"); expect(h.told).toEqual([]);
  await h.to(10, "22:00");
  expect(h.told.length).toBe(1); expect(h.told[0]).toContain(`night/running/${h.id(1, "a.md")}`); expect(h.marks).toEqual([at(11, "08:00")]);
  await h.to(10, "22:05"); expect(h.told.length).toBe(1);
  h.files[`done/${h.id(1, "a.md")}`] = "done\nNáhled je na větvi hledani.";
  await h.to(10, "22:40"); expect(h.told.at(-1)).toContain(`night/running/${h.id(2, "b.md")}`);
  h.files[`done/${h.id(2, "b.md")}`] = "something else entirely";
  await h.to(10, "23:00"); await h.to(11, "07:00"); await h.to(11, "07:05");
  expect(h.marks.at(-1)).toBeNull(); expect(h.told.at(-1)).toContain("night is over");
  expect(h.reports).toEqual([{ key: item("apps", "2027-01-11"), title: "Noční směna apps: hotovo 1 z 2", text: expect.stringContaining("Hotovo: Hledání\nNáhled je na větvi hledani.\nNa GitHub nešlo: u úkolu chybí repozitář. Práce zůstala u agenta.\n\nNedokončeno: Patička") }]);
});

test("nothing starts after 1:15, between 2:00 and 5:00, or after 6:15", async () => {
  for (const [day, time, starts] of [[11, "01:15", true], [11, "01:20", false], [11, "02:00", false], [11, "04:55", false], [11, "05:00", true], [11, "06:15", true], [11, "06:20", false], [11, "12:00", false]] as const) {
    const h = night(); await h.to(day, time); expect([time, h.told.length === 1]).toEqual([time, starts]);
  }
});

test("it waits while somebody works, the server is taken, or the limits have no room", async () => {
  const chat = (updatedAt: number): Agent & { where: string } => ({ where: "apps", kind: "chat", state: "idle", orcaSessionId: "chat", worktreeId: "folder:b0", updatedAt });
  for (const [name, set] of Object.entries({
    works: (h) => { h.s.agents = [{ where: "apps-w1", state: "working" }]; }, wrote: (h) => { h.s.agents = [chat(at(10, "21:50"))]; }, taken: (h) => { h.s.taken = "taken until 05:00"; },
    unknown: (h) => { h.s.limits = null; }, old: (h) => { h.s.limits = { ...roomy(h.s.now), at: h.s.now - 21 * MIN }; },
  } satisfies Record<string, (h: ReturnType<typeof night>) => void>)) {
    const h = night(); set(h); await h.to(10, "22:00");
    expect([name, h.told, h.marks, !!h.state().why]).toEqual([name, [], [], true]);
  }
  const h = night(); h.s.agents = [chat(at(10, "21:20"))]; await h.to(10, "22:00"); expect(h.told.length).toBe(1);
});

test("nothing starts and nothing is cut off while it is not clear who the dispatcher is", async () => {
  const h = night(); h.s.unclear = true; await h.to(10, "22:00");
  expect([h.told, h.marks, h.log, h.files["a.md"] !== undefined, h.state().why]).toEqual([[], [], [], true, "it is not clear who the dispatcher is"]);
  h.s.unclear = false; await h.to(10, "22:05"); expect(h.told.length).toBe(1);
});

test("the week may not run out early and the morning keeps its five hours", () => {
  const now = at(11, "05:00"), seven = at(11, "07:00"), week = (pct: number, left: number) => ({ at: now, week: [{ pct, resetsAt: now + left * DAY, length: 7 * DAY }] });
  expect(noRoom(week(50, 3.4), now, seven)).toBeUndefined(); expect(noRoom(week(52, 3.5), now, seven)).toContain("weekly");
  expect(noRoom(week(99, -1), now, seven)).toBeUndefined();
  const five = (pct: number, ends: string) => ({ ...week(1, 3), session: { pct, resetsAt: at(11, ends), length: 5 * HOUR } });
  expect(noRoom(five(31, "09:00"), now, seven)).toContain("five-hour"); expect(noRoom(five(30, "09:00"), now, seven)).toBeUndefined(); expect(noRoom(five(70, "06:30"), now, seven)).toBeUndefined();
  const orca = (c: object) => limitsOf(JSON.stringify({ result: { rateLimits: { claude: c } } }));
  expect(orca({ status: "error" })).toBeUndefined();
  expect(orca({ status: "ok", updatedAt: 5, session: { usedPercent: 3, windowMinutes: 300, resetsAt: 9 }, weekly: { usedPercent: 4, windowMinutes: 10_080, resetsAt: 8 }, fableWeekly: { usedPercent: 6, resetsAt: 7 }, extra: { usedPercent: 99, resetsAt: 7 } })?.week.map((x) => x.pct)).toEqual([4, 6]);
});

test("four tasks a night", async () => {
  const h = night(Object.fromEntries([1, 2, 3, 4, 5].map((n) => [`${n}.md`, `Úkol ${n}`])));
  for (let i = 0; i < 6; i++) { await h.to(10, `22:${i}5`); const r = h.state().running; if (r) h.files[`done/${r.file}`] = "done\nx"; }
  expect(h.told.length).toBe(4); await h.to(11, "07:00"); expect(h.reports[0]!.text).toContain("Čeká dál: 1. Důvod: víc úkolů za jednu noc nedělám.");
});

test("before 2:00 the workers stop, at 5:00 the task goes on, at 7:00 it ends", async () => {
  const h = night(); await h.to(11, "01:10"); h.s.awake = ["apps-w1", "apps-w2"];
  await h.to(11, "01:45"); expect(h.told.at(-1)).toContain("workers stop"); expect(h.halted).toEqual([]);
  await h.to(11, "01:55"); expect(h.halted).toEqual(["apps-w1", "apps-w2"]);
  const n = h.told.length; await h.to(11, "03:00"); expect(h.told.length).toBe(n);
  h.s.taken = "taken until 06:00"; await h.to(11, "05:00"); expect(h.told.length).toBe(n);
  h.s.taken = undefined; await h.to(11, "05:05"); expect(h.told.at(-1)).toContain("Continue");
  await h.to(11, "07:00"); expect(h.reports[0]!.text).toContain("Nedokončeno: Hledání na webu"); expect(h.files[`done/${h.id(1, "a.md")}`]).toStartWith("unfinished");
});

test("a message that certainly did not go out is sent at the next tick, with a path that holds in any folder", async () => {
  const h = night(); await h.to(11, "01:10"); h.s.awake = ["apps-w1"];
  h.s.chat = false; await expect(h.to(11, "01:45")).rejects.toThrow(); const n = h.told.length;
  h.s.chat = true; await h.to(11, "01:50"); expect(h.told.length).toBe(n + 1); expect(h.told.at(-1)).toContain(`write ~/dispatcher/night/done/${h.id(1, "a.md")}`);
  await h.to(11, "01:55"); h.s.chat = false; await expect(h.to(11, "05:00")).rejects.toThrow(); expect(h.state().running!.paused).toBe(true);
  h.s.chat = true; await h.to(11, "05:05"); expect(h.told.at(-1)).toContain(`Continue the task in ~/dispatcher/night/running/`);
});

test("the message in the morning waits for a dispatcher that can get it, the report goes out once and at once", async () => {
  const h = night(); await h.to(11, "01:10"); h.files[`done/${h.id(1, "a.md")}`] = "done\nHotovo"; await h.to(11, "01:15");
  const over = () => h.told.filter((t) => t.includes("is over")).length;
  h.s.unclear = true; h.s.chat = false; await expect(h.to(11, "07:00")).rejects.toThrow(); await expect(h.to(11, "07:05")).rejects.toThrow();
  expect([over(), h.reports.length, h.s.online]).toEqual([0, 1, true]);
  h.s.unclear = false; h.s.chat = true; await h.to(11, "07:10"); await h.to(11, "07:15"); expect([over(), h.reports.length, h.state().reported]).toEqual([1, 1, true]);
});

test("a task that hangs ends after an hour and a half", async () => {
  const h = night(); await h.to(10, "22:00"); await h.to(10, "23:35"); expect(h.told.at(-1)).toContain("time for this task is up");
  h.s.awake = ["apps-w1"]; await h.to(10, "23:45"); expect([h.state().running, h.halted]).toEqual([undefined, ["apps-w1"]]);
});

test("the owner can stop it, and nothing more starts that night", async () => {
  const h = night({ "a.md": "A", "b.md": "B" }); await h.to(10, "22:00"); stop(h.w, "apps", "owner");
  expect(h.marks.at(-1)).toBeNull(); const n = h.told.length; await h.to(10, "22:30"); await h.to(11, "05:00"); expect(h.told.length).toBe(n);
  await h.to(11, "22:00"); expect(h.told.at(-1)).toContain("b.md");
});

test("a message that did not get through starts nothing, and a report that failed is sent again", async () => {
  const h = night(); h.s.chat = false; await expect(h.to(10, "22:00")).rejects.toThrow(); expect([h.files["a.md"] !== undefined, h.state().started]).toEqual([true, 0]);
  h.s.chat = true; await h.to(10, "22:05"); h.files[`done/${h.id(1, "a.md")}`] = "failed\nNejde to."; h.s.hubDown = true;
  await expect(h.to(11, "07:00")).rejects.toThrow(); expect(h.marks.at(-1)).toBeNull();
  h.s.hubDown = false; await h.to(11, "07:05"); await h.to(11, "07:10"); expect(h.reports.length).toBe(1); expect(h.told.filter((t) => t.includes("is over")).length).toBe(1);
});

test("an answer to a report is work for the next night; a private area says nothing outside", async () => {
  const h = night({}); h.s.answers = [{ key: item("apps", "2027-01-09"), state: "wanted", answer: "Ještě patičku.", answered: 7 }, { key: item("money", "2027-01-09"), state: "wanted", answer: "x", answered: 8 }, { key: item("apps", "2027-01-08"), state: "later", answer: "ne", answered: 9 }];
  await h.to(10, "22:00"); expect(Object.keys(h.files)).toEqual([`running/${h.id(1, "0-odpoved-2027-01-09.md")}`]); expect(h.state().answered).toBe(9);
  const p = night(); p.s.private = true; await p.to(10, "22:00"); p.files[`done/${p.id(1, "a.md")}`] = "done"; await p.to(11, "07:00"); expect(p.reports).toEqual([]);
});

test("only plain file names are ideas, and an unclear result is unfinished", () => {
  for (const f of ["a.md", "2027-web.md"]) expect(FILE.test(f)).toBe(true);
  for (const f of ["../a.md", "-rf.md", ".x.md", "a b.md", "a.txt"]) expect(FILE.test(f)).toBe(false);
  expect(resultOf("DONE\nok")).toEqual({ result: "done", note: "ok" }); expect(resultOf("done, I think").result).toBe("unfinished");
});

test("the lock is written at every tick, so a restart of the server does not lift it, and an agent cannot", async () => {
  const h = night({ "a.md": "A", "b.md": "B" }); await h.to(10, "22:00"); await h.to(10, "22:05"); await h.to(11, "03:00");
  expect(h.marks).toEqual([1, 2, 3].map(() => at(11, "08:00")));
  h.s.awake = ["apps-w1"]; stop(h.w, "apps", "agent"); expect(h.halted).toContain("apps-w1"); expect(h.marks).not.toContain(null);
  const n = h.told.length; await h.to(11, "05:00"); expect([h.told.length, h.marks.at(-1)]).toEqual([n, at(11, "08:00")]);
  stop(h.w, "apps", "owner"); expect(h.marks.at(-1)).toBeNull(); await h.to(11, "05:05"); expect(h.marks.at(-1)).toBeNull();
});

test("a result left from another night does not end a new task of the same name", async () => {
  const h = night(); h.files["done/a.md"] = "done\nstarý"; h.files[`done/${h.id(1, "a.md")}`] = "done\npodvržený";
  await h.to(10, "22:00"); h.s.awake = ["apps-w1"]; await h.to(10, "22:05"); expect(h.state().running?.file).toBe(h.id(1, "a.md"));
  expect(Object.keys(h.files).some((f) => f.startsWith("archive/"))).toBe(true);
});

test("workers stop at 1:55, through the window and at 7:00 even when no task runs, and one that hangs saves nobody", async () => {
  const h = night(); await h.to(11, "00:30"); h.files[`done/${h.id(1, "a.md")}`] = "done\nx";
  h.s.awake = ["apps-w1", "apps-w2"]; h.s.stuck = ["apps-w1"];
  await h.to(11, "01:55"); expect([h.state().running, h.halted]).toEqual([undefined, ["apps-w2"]]);
  h.s.stuck = []; await h.to(11, "02:00"); expect(h.halted).toEqual(["apps-w2", "apps-w1"]);
  h.s.awake = ["apps-w3"]; await h.to(11, "04:55"); expect(h.halted.at(-1)).toBe("apps-w3");
  h.s.awake = ["apps-w4"]; h.s.stuck = ["apps-w4"]; await expect(h.to(11, "07:00")).rejects.toThrow("devd stays closed"); expect(h.marks).not.toContain(null);
  h.s.stuck = []; await h.to(11, "07:05"); expect([h.halted.at(-1), h.marks.at(-1)]).toEqual(["apps-w4", null]);
  // The area itself hangs: its workers stop all the same.
  const d = night(); await d.to(11, "01:10"); d.s.awake = ["apps-w1"]; d.s.areaDown = true; await d.to(11, "01:55"); expect(d.halted).toEqual(["apps-w1"]);
  // Nothing was started, so whoever works there is not the shift.
  const idle = night({}); idle.s.awake = ["apps-w1"]; await idle.to(11, "01:55"); await idle.to(11, "07:00"); expect(idle.halted).toEqual([]);
});

test("a task ends when the limits run out while it works, or when nobody knows them any more", async () => {
  const over = (now: number): Limits => ({ at: now, week: [{ pct: 1, resetsAt: now + 3 * DAY, length: 7 * DAY }], session: { pct: 46, resetsAt: at(11, "09:00"), length: 5 * HOUR } });
  for (const limits of [null, over(at(11, "05:30")), { ...roomy(at(11, "05:30")), at: at(11, "05:05") }]) {
    const h = night(); await h.to(11, "05:00"); h.s.awake = ["apps-w1"]; h.s.limits = limits;
    if (limits?.session?.pct !== 46) { await h.to(11, "05:26"); expect(h.told.length).toBe(1); } // one reading can get lost
    await h.to(11, "05:30"); expect(h.told.at(-1)).toContain("limits run out"); expect(h.halted).toEqual([]);
    await h.to(11, "05:35"); expect([h.halted, h.state().finished[0]?.result]).toEqual([["apps-w1"], "unfinished"]);
  }
  const h = night(); await h.to(11, "05:00"); h.s.limits = { ...over(at(11, "05:30")), session: { pct: 45, resetsAt: at(11, "09:00"), length: 5 * HOUR } }; await h.to(11, "05:30"); expect(h.told.length).toBe(1);
});

test("nothing starts where a push to another server may deploy, and the report says which", async () => {
  const h = night(); h.s.others = ["git.example.com"]; await h.to(10, "22:05"); expect(h.told).toEqual([]); await h.to(11, "07:00"); expect(h.reports[0]!.text).toContain("git.example.com");
  const down = night(); down.w.reach = async () => { throw new Error("devd answered 500"); }; await down.to(10, "22:00"); expect(down.told).toEqual([]);
  down.w.reach = async () => ({ others: [], apps: [] }); await down.to(10, "22:05"); expect(down.told.length).toBe(1);
});

test("two readings lost one by one do not end a task", async () => {
  const h = night(); await h.to(11, "05:00");
  for (const [time, limits] of [["05:05", null], ["05:10", undefined], ["05:15", null], ["05:20", undefined]] as const) { h.s.limits = limits; await h.to(11, time); }
  expect([h.told.length, !!h.state().running]).toEqual([1, true]);
});

test("a shift that is turned off while it runs still ends, keeps the window free and devd closed", async () => {
  const h = night({ "a.md": "A", "b.md": "B" }); await h.to(11, "00:30"); h.s.enabled = false; h.s.awake = ["apps-w1"];
  await h.to(11, "00:35"); expect([h.halted, h.state().running]).toEqual([["apps-w1"], undefined]);
  h.s.awake = ["apps-w2"]; await h.to(11, "03:00"); expect(h.halted.at(-1)).toBe("apps-w2"); expect(h.marks).not.toContain(null);
  await h.to(11, "07:00"); expect(h.marks.at(-1)).toBeNull();
  const n = h.told.length; await h.to(11, "22:00"); expect([h.told.length, h.state().night]).toEqual([n, "2027-01-11"]);
  const s = night(); await s.to(10, "22:00"); s.s.enabled = false; stop(s.w, "apps", "owner"); expect(s.marks.at(-1)).toBeNull();
});

test("the owner's workers are left alone after an agent ended the night, and in the evening after a morning without ticks", async () => {
  const h = night(); await h.to(10, "22:00"); h.s.awake = ["apps-w1", "apps-w2"]; h.s.stuck = ["apps-w1"]; stop(h.w, "apps", "agent");
  h.s.stuck = []; h.s.awake.push("apps-w3"); await h.to(10, "22:05"); expect(h.halted).toEqual(["apps-w2", "apps-w1"]); // what failed, not what the owner woke since
  for (const time of ["06:55", "07:00"]) await h.to(11, time);
  expect(h.halted).toEqual(["apps-w2", "apps-w1"]); expect(h.marks.at(-1)).toBeNull();
  const off = night({ "a.md": "A" }); await off.to(10, "22:00"); off.s.awake = ["apps-w1"]; await off.to(11, "22:00"); expect(off.halted).toEqual([]);
});

test("a damaged state stops the workers and keeps devd closed, but not to the owner, and costs one night", async () => {
  for (const text of ['{"night":"2027-0', "null", "{}"]) {
    const h = night(); await h.to(10, "22:00"); h.damage(text); h.s.awake = ["apps-w1"]; await h.to(10, "22:05");
    expect([h.halted, h.told.length, h.marks.at(-1)]).toEqual([["apps-w1"], 1, at(11, "08:00")]);
    h.files["b.md"] = "B"; await h.to(11, "07:00"); await h.to(11, "22:00"); expect(h.told.at(-1)).toContain("b.md");
    const o = night(); await o.to(10, "22:00"); o.damage(text); stop(o.w, "apps", "owner"); expect(o.marks.at(-1)).toBeNull();
  }
  // A night from a clock that ran years ahead.
  const far = night(); await far.to(10, "22:00"); far.damage(JSON.stringify({ ...far.state(), night: "2031-05-05" })); stop(far.w, "apps", "owner"); expect(far.marks.at(-1)).toBeNull();
});

test("a locked vault is the reason in the report", async () => {
  const h = night(); h.w.reach = async () => { throw new VaultLocked("423"); }; await h.to(10, "22:00"); await h.to(11, "07:00");
  expect(h.told).toEqual([]); expect(h.reports[0]!.text).toContain("trezor v devd je zamčený");
});

test("7:00 is 7:00 also when the clocks change", () => {
  expect(new Date(morningOf("2027-03-28")).toISOString()).toBe("2027-03-28T05:00:00.000Z");
  expect(new Date(morningOf("2027-10-31")).toISOString()).toBe("2027-10-31T06:00:00.000Z");
});

test("a Hub that stays down is given up at 7:55 and neither blocks the next night nor sends the end in the evening", async () => {
  const h = night({ "a.md": "A", "b.md": "B" }); await h.to(10, "22:00"); h.files[`done/${h.id(1, "a.md")}`] = "done\nx"; h.s.hubDown = true;
  await expect(h.to(11, "07:00")).rejects.toThrow(); await expect(h.to(11, "07:50")).rejects.toThrow(); await h.to(11, "07:55"); expect(h.state().reported).toBe(true);
  // The server was off in the morning.
  const off = night({ "a.md": "A", "b.md": "B" }); await off.to(10, "22:00"); off.s.hubDown = true; await off.to(11, "22:00");
  expect(off.told.some((t) => t.includes("is over"))).toBe(false); expect(off.told.at(-1)).toContain(off.id(1, "b.md", "2027-01-12"));
  // Its answers cannot be read either; the night begins without them.
  const deaf = night(); deaf.w.hub!.answers = async () => { throw new Error("down"); }; await deaf.to(10, "22:00"); expect(deaf.told.length).toBe(1);
});

test("a start whose delivery is unknown is never sent twice", async () => {
  const h = night(); h.s.lost = true; await expect(h.to(10, "22:00")).rejects.toThrow(); h.s.lost = false;
  await h.to(10, "22:05"); expect([h.told.length, "a.md" in h.files]).toEqual([1, false]);
  h.s.agents = [{ where: "apps-w1", state: "working" }]; await h.to(10, "22:35"); expect(h.state().running).toBeDefined(); // it did arrive
  h.s.agents = []; await h.to(10, "22:40"); expect([h.state().running, h.state().finished[0]?.result, h.told.length]).toEqual([undefined, "unfinished", 1]);
});

test("a bot of the area is not the owner at work", async () => {
  const h = night(); h.s.agents = [{ where: "apps", state: "working", orcaSessionId: "uptime", worktreeId: "folder:b1" }]; await h.to(10, "22:00"); expect(h.told.length).toBe(1);
  const d = night(); d.s.agents = [{ where: "apps", state: "working", orcaSessionId: "chat", worktreeId: "folder:b0" }]; await d.to(10, "22:00"); expect(d.told).toEqual([]);
});

const IDEA = { "a.md": "Hledání\nrepo: https://github.com/o/web\nslova majitele" }, BRANCH = "night/2027-01-11-1-a";
test("GitHub is gone before the first task starts and comes back at 7:00; only then the host sends what it took at night", async () => {
  const h = night(IDEA); await h.to(10, "22:00");
  expect(h.log).toEqual(["off", "feed o/web"]); expect(h.told[0]).toContain(BRANCH);
  h.s.awake = ["apps-w1"]; h.files[`done/${h.id(1, "a.md")}`] = "done\nx"; await h.to(10, "22:30"); await h.to(11, "03:00");
  expect(h.log.filter((l) => l !== "off")).toEqual(["feed o/web", `take ${BRANCH}`, "halt apps-w1"]); expect(h.s.online).toBe(false);
  await h.to(11, "07:00"); expect(h.log.slice(-2)).toEqual(["on", `send ${BRANCH} online`]);
  expect(h.told.at(-1)).toContain("pull/1"); expect(h.reports[0]!.text).toContain("Hotovo: Hledání\nx\nhttps://github.com/o/web/pull/1");
});

test("an area that can still reach GitHub starts nothing, and one that can again loses its workers", async () => {
  const h = night(IDEA); h.s.leaky = true; await expect(h.to(10, "22:00")).rejects.toThrow("reachable");
  expect([h.told, h.state().started, h.marks.at(-1), h.s.online]).toEqual([[], 0, null, true]);
  h.s.leaky = false; await h.to(10, "22:05"); h.s.awake = ["apps-w1"]; h.s.leaky = true; await h.to(10, "22:10");
  expect([h.halted, h.state().running, h.state().stopped]).toEqual([["apps-w1"], undefined, true]); expect(h.marks.at(-1)).toBe(at(11, "08:00"));
});

test("an agent's stop opens neither devd nor GitHub, the owner's opens both", async () => {
  const h = night(IDEA); await h.to(10, "22:00"); stop(h.w, "apps", "agent"); expect([h.s.online, h.marks.at(-1)]).toEqual([false, at(11, "08:00")]);
  stop(h.w, "apps", "owner"); expect([h.s.online, h.marks.at(-1)]).toEqual([true, null]); await h.to(10, "22:10"); expect(h.s.online).toBe(true);
});

test("a branch the host cannot take goes back once, then the work stays where it is and the report says why", async () => {
  const h = night(IDEA), done = `done/${h.id(1, "a.md")}`; h.s.take = () => { throw new Fixable("commit abc is not by X", "změny nejsou podepsané tvým jménem"); };
  await h.to(10, "22:00"); h.files[done] = "done\nx"; await h.to(10, "22:20");
  expect(h.told.at(-1)).toContain("commit abc is not by X"); expect([done in h.files, !!h.state().running]).toEqual([false, true]);
  h.files[done] = "done\nx"; await h.to(10, "22:40"); expect(h.state().running).toBeUndefined(); await h.to(11, "07:00");
  expect(h.log.some((l) => l.startsWith("send"))).toBe(false); expect(h.reports[0]!.text).toContain("změny nejsou podepsané tvým jménem. Práce zůstala u agenta");
  // No time is left to put it right: the workers stop first.
  const late = night(IDEA); late.s.take = h.s.take; await late.to(11, "01:10"); late.s.awake = ["apps-w1"]; late.files[done] = "done\nx"; await late.to(11, "01:55"); expect(late.halted).toEqual(["apps-w1"]);
});

test("unfinished work is taken before its worker stops, and the repository stays known after the break", async () => {
  const h = night(IDEA); await h.to(11, "01:10"); h.s.awake = ["apps-w1"]; await h.to(11, "01:55"); expect(h.log.slice(-2)).toEqual([`take ${BRANCH}`, "halt apps-w1"]);
  await h.to(11, "05:00"); expect(h.state().running).toMatchObject({ repo: "o/web" }); h.s.awake = ["apps-w1"]; h.s.take = () => "b".repeat(40);
  await h.to(11, "06:55"); await h.to(11, "07:00"); expect(h.state().finished[0]).toMatchObject({ result: "unfinished", sha: "b".repeat(40), url: expect.any(String) });
});

test("what must not go to GitHub is not tried again, an outage is, until 7:55", async () => {
  const run = async (send: () => Promise<string>) => { const h = night(IDEA); h.s.send = send; await h.to(10, "22:00"); h.files[`done/${h.id(1, "a.md")}`] = "done\nx"; await h.to(10, "22:30"); return h; };
  const no = await run(async () => { throw new Refused("the repository is public"); }); await no.to(11, "07:00"); await no.to(11, "07:05");
  expect(no.log.filter((l) => l.startsWith("send")).length).toBe(1); expect(no.reports[0]!.text).toContain("repozitář je veřejný");
  const down = await run(async () => { throw new Error("502"); }); await expect(down.to(11, "07:00")).rejects.toThrow("502"); expect([down.s.online, down.marks.at(-1), down.reports]).toEqual([true, null, []]);
  down.s.send = async () => "https://github.com/o/web/pull/2"; await down.to(11, "07:05"); expect(down.reports[0]!.text).toContain("pull/2");
  const gone = await run(async () => { throw new Error("502"); }); await gone.to(11, "07:55"); expect(gone.reports[0]!.text).toContain("GitHub ráno neodpovídal");
});

test("one branch GitHub does not take holds up neither the others nor, when it never will, the report", async () => {
  const h = night({ "a.md": IDEA["a.md"], "b.md": "B\nrepo: https://github.com/o/web" }); await h.to(10, "22:00"); h.files[`done/${h.id(1, "a.md")}`] = "done\nx"; await h.to(10, "22:20"); h.files[`done/${h.id(2, "b.md")}`] = "done\nx"; await h.to(10, "22:40");
  let n = 0; h.s.send = async () => { if (n++ === 0) throw new Error("502"); return "https://github.com/o/web/pull/3"; };
  await expect(h.to(11, "07:00")).rejects.toThrow("502"); expect(h.state().finished.map((f) => !!f.url)).toEqual([false, true]); await h.to(11, "07:05"); expect([n, h.reports.length]).toEqual([3, 1]);
});

test("a repository of another area is neither copied nor sent, and a task without one says so", async () => {
  for (const [line, says] of [["repo: https://github.com/taxes/books", "nepatří této oblasti"], ["v tom webu", "chybí repozitář"]] as const) {
    const h = night({ "a.md": `X\n${line}` }); await h.to(10, "22:00"); h.files[`done/${h.id(1, "a.md")}`] = "done\nx"; await h.to(10, "22:30"); await h.to(11, "07:00");
    expect(h.log.filter((l) => l !== "off")).toEqual(["on"]); expect(h.reports[0]!.text).toContain(says);
  }
});

test("a pull request is a draft, where there are none it says so in the title, and there is only one", async () => {
  const f: Finished = { title: "Hledání", result: "done", note: "", branch: BRANCH, repo: "o/web" }, sent: any[] = [];
  const api = (drafts: boolean, before: unknown[] = []) => async (_p: string, body?: any) => { if (!body) return before; sent.push(body); return body.draft && !drafts ? undefined : { html_url: "u" }; };
  await pullRequest(api(true), "o/web", "main", f); expect(sent.splice(0)).toMatchObject([{ draft: true, head: BRANCH, base: "main", title: "Hledání" }]);
  await pullRequest(api(false), "o/web", "main", f); expect(sent.splice(0)[1]).toMatchObject({ title: "[Koncept] Hledání" });
  expect(await pullRequest(api(true, [{ html_url: "old" }]), "o/web", "main", f)).toBe("old"); expect(sent).toEqual([]);
});

test("a worker on another account counts with that account", async () => {
  const full = (now: number): Limits => ({ at: now, week: [{ pct: 100, resetsAt: now + 3 * DAY, length: 7 * DAY }] });
  const h = night(); h.s.workersLimits = [full(at(10, "22:00"))]; await h.to(10, "22:00"); expect([h.told, h.state().why]).toEqual([[], "apps-w1: the weekly limit runs out faster than the week"]);
  h.s.workersLimits = [undefined]; await h.to(10, "22:05"); expect([h.told, h.state().why]).toEqual([[], "apps-w1: the limits are not known"]);
  h.s.workersLimits = [roomy(at(10, "22:10"))]; await h.to(10, "22:10"); expect(h.told.length).toBe(1);
  // Known to be full outweighs a reading that got lost, which would get one more tick.
  h.s.limits = null; h.s.workersLimits = [full(at(10, "22:15"))]; await h.to(10, "22:15"); expect(h.told.at(-1)).toContain("limits run out");
  const told = night(); told.s.workersLimits = [full(at(10, "22:00"))]; await told.to(10, "22:00"); await told.to(11, "07:00");
  expect(told.reports[0]!.text).toContain("Důvod: týdenní limit ubývá rychleji než týden (účet, na kterém jede apps-w1).");
  // One lost reading of a worker does not end a task either.
  const lost = night(); await lost.to(10, "22:00"); lost.s.workersLimits = [undefined]; await lost.to(10, "22:05"); expect(lost.told.length).toBe(1); await lost.to(10, "22:10"); expect(lost.told.at(-1)).toContain("limits run out");
});

test("the limits of the area and of every other account its running workers use, each asked about once", () => {
  const dir = mkdtempSync(join(tmpdir(), "night-limits-")), log = join(dir, "log"); mkdirSync(join(dir, "bin"));
  for (const n of [1, 2, 3, 4, 5, 6]) { mkdirSync(join(dir, `orca-web-w${n}`)); writeFileSync(join(dir, `orca-web-w${n}/config`), ""); }
  writeFileSync(join(dir, "orca-web-w6/asleep"), ""); // and w4 has lost its container
  const answer = (active: string | null, pct: number, status = "ok") => JSON.stringify({ result: { claude: { activeAccountId: active }, rateLimits: { claude: { status, updatedAt: Date.now(), weekly: { usedPercent: pct, resetsAt: 8 }, usageMetadata: { readingAccount: { accountId: active } } } } } });
  const env = (id: string) => JSON.stringify([`CLAUDE_CONFIG_DIR=/logins/claude-profiles/${id}/home`]);
  const says: Record<string, string> = { "list orca-web": answer("b2", 1), "list orca-web-w2": answer(null, 2, "error"), "list orca-web-w3": answer(null, 3), "env orca-web-w1": env("b2"), "env orca-web-w2": env("a1"), "env orca-web-w3": env("a1"), "env orca-web-w5": env("c3") };
  for (const [name, text] of Object.entries(says)) writeFileSync(join(dir, name), text);
  writeFileSync(join(dir, "bin/docker"), `#!/bin/bash\ncase "$*" in "ps "*) printf 'orca-web\\norca-web-w1\\norca-web-w2\\norca-web-w3\\norca-web-w5\\n';; *"account list"*) echo "$2" >> "${log}"; cat "${dir}/list $2";; inspect*) cat "${dir}/env \${!#}";; *) exit 1;; esac\n`, { mode: 0o755 });
  const r = Bun.spawnSync(["bun", "-e", `const { server } = await import(${JSON.stringify(join(import.meta.dir, "night-shift.ts"))}); console.log(JSON.stringify(server(${JSON.stringify(dir)}).limits("web").map((l) => [l.where, l.limits?.week[0].pct])))`], { env: { ...process.env, PATH: `${join(dir, "bin")}:${process.env.PATH}` } });
  const asked = readFileSync(log, "utf8"); rmSync(dir, { recursive: true });
  // w5 does not answer, which makes only its own account unknown.
  expect(JSON.parse(r.stdout.toString())).toEqual([["web", 1], ["web-w2,web-w3", 3], ["web-w5", null]]); expect(asked).not.toContain("web-w1\n");
});

test("which account a reading is of", () => {
  const of = (active: string | null, reading: string | null | undefined) => limitsOf(JSON.stringify({ result: { claude: { activeAccountId: active }, rateLimits: { claude: { status: "ok", updatedAt: 5, weekly: { usedPercent: 4, resetsAt: 8 }, usageMetadata: reading === undefined ? {} : { readingAccount: { accountId: reading } } } } } })) !== undefined;
  expect([of("b2", "b2"), of(null, null), of("b2", "a1"), of("b2", undefined)]).toEqual([true, true, false, false]);
  const workers = [{ name: "web-w1", env: ["A=1", "CLAUDE_CONFIG_DIR=/logins/claude-profiles/a1/home"] }, { name: "web-w2", env: ["CLAUDE_CONFIG_DIR=/logins/claude-profiles/b2/home"] }];
  const asks = (active: string | null) => elsewhere(JSON.stringify({ result: { claude: { activeAccountId: active } } }), workers);
  expect([asks("b2"), asks("a1"), asks(null)]).toEqual([[["web-w1"]], [["web-w2"]], [["web-w1"], ["web-w2"]]]);
});
