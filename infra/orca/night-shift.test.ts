import { expect, test } from "bun:test";
import { FILE, limitsOf, morningOf, noRoom, NotSent, placeOf, resultOf, stateOf, stop, VaultLocked, tick, type Agent, type Limits, type State, type World } from "./night-shift.ts";

const MIN = 60_000, HOUR = 60 * MIN, DAY = 24 * HOUR;
/** Prague winter time is UTC+1. */
const at = (day: number, time: string) => Date.parse(`2027-01-${String(day).padStart(2, "0")}T${time}:00+01:00`);
const item = (area: string, day: string) => `nocni-smena-${area}-${day}`;
const roomy = (now: number): Limits => ({ at: now, week: [{ pct: 10, resetsAt: now + 3 * DAY, length: 7 * DAY }], session: { pct: 5, resetsAt: now + 4 * HOUR, length: 5 * HOUR } });

function night(files: Record<string, string> = { "a.md": "Hledání na webu\nowner's words" }) {
  const s = { now: at(10, "22:00"), taken: undefined as string | undefined, agents: [] as (Agent & { where: string })[], limits: undefined as Limits | null | undefined, chat: true, lost: false, awake: [] as string[], stuck: [] as string[], areaDown: false, enabled: true, ssh: false, pushes: [] as string[], hubDown: false, private: false, answers: [] as { key: string; state: string; answer: string | null; answered: number }[] };
  const told: string[] = [], halted: string[] = [], reports: { key: string; title: string; text: string }[] = [], marks: (number | null)[] = [];
  let state: string | undefined;
  const w: World = {
    now: () => s.now, enabled: () => s.enabled, log: () => {}, load: () => (state ? stateOf(state) : undefined), save: (_a, x) => { state = JSON.stringify(x); },
    taken: () => s.taken, ideas: () => Object.keys(files).filter((f) => FILE.test(f)).sort(), read: (_a, f) => { if (s.areaDown) throw new Error("down"); return files[f]; }, write: (_a, f, t) => { files[f] = t; },
    move: (_a, from, to) => { files[to] = files[from]!; delete files[from]; }, agents: () => { if (s.areaDown) throw new Error("down"); return s.agents; }, workers: () => s.awake, ssh: async () => s.ssh, pushes: async () => s.pushes, limits: () => (s.limits === null ? undefined : s.limits ?? roomy(s.now)),
    tell: (_a, t) => { if (!s.chat) throw new NotSent("no open chat"); told.push(t); if (s.lost) throw new Error("timed out"); }, halt: (n) => { if (s.stuck.includes(n)) throw new Error("no answer"); halted.push(n); s.awake = s.awake.filter((x) => x !== n); }, mark: (_a, u) => { marks.push(u); }, isPrivate: () => s.private,
    hub: { answers: async () => s.answers, report: async (key, i) => { if (s.hubDown) throw new Error("down"); reports.push({ key, title: i.title, text: i.text }); } },
  };
  const to = async (day: number, time: string) => { s.now = at(day, time); await tick(w, "apps"); };
  /** The name under which the n-th task of the night runs. */
  const id = (n: number, file: string, day = "2027-01-11") => `${day}-${n}-${file}`;
  const damage = (text: string) => { state = text; };
  return { id, damage, s, w, files, told, halted, reports, marks, to, state: () => JSON.parse(state!) as State };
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
  expect(h.reports).toEqual([{ key: item("apps", "2027-01-11"), title: "Noční směna apps: hotovo 1 z 2", text: expect.stringContaining("Hotovo: Hledání\nNáhled je na větvi hledani.\n\nNedokončeno: Patička") }]);
});

test("nothing starts after 1:15, between 2:00 and 5:00, or after 6:15", async () => {
  for (const [day, time, starts] of [[11, "01:15", true], [11, "01:20", false], [11, "02:00", false], [11, "04:55", false], [11, "05:00", true], [11, "06:15", true], [11, "06:20", false], [11, "12:00", false]] as const) {
    const h = night(); await h.to(day, time); expect([time, h.told.length === 1]).toEqual([time, starts]);
  }
});

test("it waits while somebody works, the server is taken, or the limits have no room", async () => {
  const chat = (updatedAt: number): Agent & { where: string } => ({ where: "apps", kind: "chat", state: "idle", worktreeId: "x::/home/dev/dispatcher", updatedAt });
  for (const [name, set] of Object.entries({
    works: (h) => { h.s.agents = [{ where: "apps-w1", state: "working" }]; }, wrote: (h) => { h.s.agents = [chat(at(10, "21:50"))]; }, taken: (h) => { h.s.taken = "taken until 05:00"; },
    unknown: (h) => { h.s.limits = null; }, old: (h) => { h.s.limits = { ...roomy(h.s.now), at: h.s.now - 21 * MIN }; },
  } satisfies Record<string, (h: ReturnType<typeof night>) => void>)) {
    const h = night(); set(h); await h.to(10, "22:00");
    expect([name, h.told, h.marks, !!h.state().why]).toEqual([name, [], [], true]);
  }
  const h = night(); h.s.agents = [chat(at(10, "21:20"))]; await h.to(10, "22:00"); expect(h.told.length).toBe(1);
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

test("nothing starts with SSH access or where a push may deploy, and the report says which", async () => {
  const h = night(); h.s.ssh = true; await h.to(10, "22:00"); expect([h.told, h.state().why]).toEqual([[], "SSH access is open"]);
  h.s.ssh = false; h.s.pushes = ["o/shop"]; await h.to(10, "22:05"); expect(h.told).toEqual([]); await h.to(11, "07:00"); expect(h.reports[0]!.text).toContain("o/shop");
  const down = night(); down.w.pushes = async () => { throw new Error("GitHub answered 500"); }; await down.to(10, "22:00"); expect(down.told).toEqual([]);
  delete (down.w as Partial<World>).pushes; down.w.pushes = async () => []; await down.to(10, "22:05"); expect(down.told.length).toBe(1);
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
  const h = night(); h.w.ssh = async () => { throw new VaultLocked("423"); }; await h.to(10, "22:00"); await h.to(11, "07:00");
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
  const h = night(); h.s.agents = [{ where: "apps", state: "working", worktreeId: "x::/home/dev/.orca/bots/uptime" }]; await h.to(10, "22:00"); expect(h.told.length).toBe(1);
});
