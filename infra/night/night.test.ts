import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// The scripts use flock, timeout and GNU date, which macOS does not have.
const linux = describe.skipIf(process.platform !== "linux");
const root = mkdtempSync(join(tmpdir(), "night-")), DAY = 86_400;
const sent: { path: string; form: Record<string, string> }[] = [];
let receipt = { acknowledged: 0, expired: 0 }, pushover = 200, noReceipt = false;
const server = Bun.serve({
  port: 0, hostname: "127.0.0.1",
  fetch: async (req) => {
    const path = new URL(req.url).pathname;
    if (path === "/up") return new Response("ok");
    if (path === "/down") return new Response("no", { status: 502 });
    if (noReceipt && path === "/messages.json") { sent.push({ path, form: {} }); return Response.json({ status: 1 }); }
    if (req.method === "GET") return Response.json({ status: 1, ...receipt });
    const form = path === "/api/notify" ? await req.json() as any : Object.fromEntries(await req.formData() as any);
    sent.push({ path, form });
    return Response.json({ status: 1, receipt: "r123" }, { status: path === "/api/notify" ? 200 : pushover });
  },
});
afterAll(() => { server.stop(true); rmSync(root, { recursive: true, force: true }); });

let dir = "", env: Record<string, string> = {}, n = 0;
const at = (...p: string[]) => join(dir, ...p);
const read = (...p: string[]) => existsSync(at(...p)) ? readFileSync(at(...p), "utf8") : "";
const program = (path: string, body: string) => { writeFileSync(path, `#!/bin/bash\n${body}\n`); chmodSync(path, 0o755); };
beforeEach(() => {
  dir = join(root, String(n++)); sent.length = 0; receipt = { acknowledged: 0, expired: 0 }; pushover = 200; noReceipt = false;
  mkdirSync(at("etc", "jobs.d"), { recursive: true }); mkdirSync(at("area")); mkdirSync(at("bin")); mkdirSync(at("steps"));
  writeFileSync(at("keys"), "PUSHOVER_TOKEN=t0ken\nPUSHOVER_USER=us3r\n");
  writeFileSync(at("etc", "signals"), `${at("area")}\n${at("nowhere*")}\n`);
  writeFileSync(at("etc", "reasons"), "wake\tupdate-broken\tServer\t%s is down.\nwake\ttest-alarm\tTest\tTest.\nmorning\tupdate-failed\tNight\t%s went back.\nmorning\tbackup-failed\tNight\t%s\nwake\tnight-crashed\tNight\t%s\nwake\tserver-dead\tServer\t%s\n");
  program(at("alarm"), `echo "$*" >> ${at("alarms")}`);
  const base = `http://127.0.0.1:${server.port}`;
  env = { ...process.env as any, PATH: `${at("bin")}:${process.env.PATH}`, NIGHT_ETC: at("etc"), NIGHT_STATE: at("state"), NIGHT_ALARM: at("alarm"), NIGHT_KEYS: at("keys"), PUSHOVER_API: base,
    NIGHT_CONTROL: `${base}/up`, DEVD_URL: base, NIGHT_STEPS: at("steps"), NIGHT_RETRY: "1", NIGHT_TZ: "UTC", NIGHT_END: "2 hours", NIGHT_MINUTE: "1", NIGHT_GRACE: "1", NIGHT_LOCK_WAIT: "1", NIGHT_RUN: at("run") };
});
async function sh(script: string, ...args: string[]) {
  const p = Bun.spawn([join(import.meta.dir, script), ...args], { env, stdout: "pipe", stderr: "pipe" });
  const [out, err] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text()]);
  return { code: await p.exited, out: out + err };
}

/** A job that writes down what it was asked and answers with the given exit codes. */
function jobs(plan: string, codes: Record<string, string> = {}) {
  writeFileSync(at("etc", "plan"), plan);
  for (const [, name] of plan.matchAll(/^(?:backup|update) (\S+)/gm))
    program(at("etc", "jobs.d", name), `echo "${name} $*" >> ${at("calls")}\nn=$(grep -c "^${name} $1" ${at("calls")})\ncase "$1" in ${codes[name] ?? "x) ;;"} esac`);
}
const calls = () => read("calls").trim().split("\n");

linux("night-conductor", () => {
  const PLAN = "backup files 1\nbackup db 1\nupdate web 1\nupdate app 1\n";
  test("backups first, then the queued updates in the order of the plan, each one checked", async () => {
    jobs(PLAN);
    await sh("night-conductor", "queue", "app", "1.2.3", "area"); await sh("night-conductor", "queue", "web", "2.0");
    expect((await sh("night-conductor", "run")).code).toBe(0);
    expect(calls()).toEqual(["files run", "files health", "db run", "db health", "web ready 2.0", "web run 2.0", "web health 2.0", "app ready 1.2.3 area", "app run 1.2.3 area", "app health 1.2.3 area"]);
    expect(read("alarms")).toBe("");
    expect(readdirSync(at("state", "queue"))).toEqual([]);
    expect(readdirSync(at("state", "good")).sort()).toEqual(["db", "files"]);
    expect(read("area", "night-window")).toMatch(/^free \d+\n$/);
  });
  test("a bad backup stops the updates, the other backups still run", async () => {
    jobs(PLAN, { files: "health) exit 1 ;;" });
    await sh("night-conductor", "queue", "web");
    await sh("night-conductor", "run");
    expect(calls()).toEqual(["files run", "files health", "db run", "db health"]);
    expect(read("alarms")).toBe("raise backup-failed files\n");
    expect(readdirSync(at("state", "queue"))).toEqual(["web"]);
  });
  test("a failed update goes back, the rest waits and nobody is woken", async () => {
    jobs(PLAN, { web: "run) exit 1 ;; health) [ $n -gt 1 ] ;;" });
    await sh("night-conductor", "queue", "web"); await sh("night-conductor", "queue", "app");
    await sh("night-conductor", "run");
    expect(calls().slice(4)).toEqual(["web ready", "web run", "web health", "web back", "web health"]);
    expect(read("alarms")).toBe("raise update-failed web\n");
    expect(readdirSync(at("state", "queue"))).toEqual(["app"]);
    expect(readdirSync(at("state", "failed"))).toEqual(["web"]);
  });
  test("an update that went back by itself is only a line for the morning", async () => {
    jobs(PLAN, { web: "run) exit 1 ;;" });
    await sh("night-conductor", "queue", "web"); await sh("night-conductor", "run");
    expect(calls()).not.toContain("web back");
    expect(read("alarms")).toBe("raise update-failed web\n");
  });
  test("it wakes the owner when the way back fails too", async () => {
    jobs(PLAN, { web: "run|back) exit 1 ;; health) exit 1 ;;" });
    await sh("night-conductor", "queue", "web"); await sh("night-conductor", "queue", "app"); await sh("night-conductor", "run");
    expect(read("alarms")).toBe("raise update-broken web\n");
    expect(calls().some((c) => c.startsWith("app"))).toBe(false);
  });
  test("a success that broke the service is not a success", async () => {
    jobs(PLAN, { web: "health) [ $n -gt 1 ] ;;" });
    await sh("night-conductor", "queue", "web"); await sh("night-conductor", "run");
    expect(calls()).toContain("web back");
    expect(read("alarms")).toBe("raise update-failed web\n");
  });
  test("after a timeout nothing touches the update again", async () => {
    jobs(PLAN, { web: "run) sleep 30 ;; health) exit 1 ;;" });
    await sh("night-conductor", "queue", "web"); await sh("night-conductor", "run");
    expect(calls()).not.toContain("web back");
    expect(read("alarms")).toBe("raise update-broken web\n");
  }, 20_000);
  test("an update that is not ready is asked again and does not hold up the others", async () => {
    jobs(PLAN, { web: "ready) [ $n -gt 2 ] ;;" });
    await sh("night-conductor", "queue", "web"); await sh("night-conductor", "queue", "app"); await sh("night-conductor", "run");
    const c = calls().slice(4);
    expect(c.indexOf("app run")).toBeLessThan(c.indexOf("web run"));
    expect(c.filter((x) => x === "web ready").length).toBe(3);
  }, 20_000);
  test("what does not fit before the end waits", async () => {
    jobs("update web 999\n"); await sh("night-conductor", "queue", "web");
    const r = await sh("night-conductor", "run");
    expect(r.out).toContain("does not fit"); expect(readdirSync(at("state", "queue"))).toEqual(["web"]);
  });
  test("nothing starts after the end, with a second conductor, or with a bad plan", async () => {
    jobs(PLAN); env.NIGHT_END = "1 minute ago";
    expect((await sh("night-conductor", "run")).out).toContain("nothing starts");
    env.NIGHT_END = "2 hours"; mkdirSync(at("state"), { recursive: true });
    const holder = Bun.spawn(["flock", at("state", "lock"), "sleep", "3"]); await Bun.sleep(300);
    expect((await sh("night-conductor", "run")).out).toContain("already running"); holder.kill(); await holder.exited; await Bun.sleep(3000);
    writeFileSync(at("etc", "plan"), "backup files 1\nupdate ../x 1\n");
    expect((await sh("night-conductor", "run")).out).toContain("bad line");
    expect(read("calls")).toBe("");
  }, 15_000);
  test("an update that a crash interrupted raises an alarm and stops the updates", async () => {
    jobs(PLAN); await sh("night-conductor", "queue", "app"); writeFileSync(at("state", "current", "web"), "\n");
    expect((await sh("night-conductor", "crashed")).code).toBe(0);
    await sh("night-conductor", "run");
    expect(read("alarms")).toBe("raise night-crashed web\n");
    expect(calls()).toEqual(["files run", "files health", "db run", "db health"]);
  });
  test("the time of a running update is its start, not when it was asked for", async () => {
    jobs(PLAN, { web: `run) stat -c %Y ${at("state", "current", "web")} > ${at("started")}; ${join(import.meta.dir, "night-conductor")} stuck ;;` });
    await sh("night-conductor", "queue", "web"); const old = Date.now() / 1000 - DAY / 2; utimesSync(at("state", "queue", "web"), old, old);
    await sh("night-conductor", "run");
    expect(Date.now() / 1000 - Number(read("started"))).toBeLessThan(60); expect(read("alarms")).toBe("");
  });
  test("an update cut off by a reboot wakes once, stops one night and lets go", async () => {
    jobs(PLAN); await sh("night-conductor", "status"); writeFileSync(at("state", "current", "web"), "\n");
    expect((await sh("night-conductor", "stuck")).code).toBe(0); await sh("night-conductor", "stuck"); expect(read("alarms")).toBe("raise night-crashed web\n");
    await sh("night-conductor", "queue", "app"); await sh("night-conductor", "run"); expect(calls().some((c) => c.startsWith("app"))).toBe(false);
    await sh("night-conductor", "run"); expect(calls()).toContain("app run"); expect(read("alarms")).toBe("raise night-crashed web\n");
  });
  test("resolved ends the alarm and frees the next night", async () => {
    jobs(PLAN); await sh("night-conductor", "status"); writeFileSync(at("state", "current", "web"), "\n"); await sh("night-conductor", "stuck");
    expect((await sh("night-conductor", "resolved", "web")).code).toBe(0); expect(read("alarms")).toContain("clear night-crashed web");
    expect((await sh("night-conductor", "resolved", "web")).code).toBe(1);
    await sh("night-conductor", "queue", "app"); await sh("night-conductor", "run"); expect(calls()).toContain("app run");
  });
  test("a timeout with a working service is unclear and the window stays taken", async () => {
    jobs(PLAN, { web: "run) sleep 30 ;;" }); await sh("night-conductor", "queue", "web"); await sh("night-conductor", "run");
    expect(read("alarms")).toBe("raise update-unclear web\n"); expect(calls()).not.toContain("web back"); expect(read("area", "night-window")).toMatch(/^taken /);
  }, 20_000);
  test("the queue takes only updates from the plan, once, and gives them back", async () => {
    jobs(PLAN);
    for (const bad of [["files"], ["nothing"], ["../web"], ["web", "$(id)"], ["web", "a;b"], [""]]) expect((await sh("night-conductor", "queue", ...bad)).code).not.toBe(0);
    expect((await sh("night-conductor", "queue", "web", "1.0")).code).toBe(0);
    expect((await sh("night-conductor", "queue", "web", "1.1")).out).toContain("already waits");
    expect((await sh("night-conductor", "has", "web")).code).toBe(0);
    expect((await sh("night-conductor", "cancel", "web")).code).toBe(0);
    expect((await sh("night-conductor", "has", "web")).code).toBe(1);
  });
});

linux("night-window", () => {
  const T = Date.UTC(2027, 0, 10) / 1000, H = 3600;
  const ask = async (hour: number, signal: string, minutes = "60") => {
    writeFileSync(at("w"), signal); env.NIGHT_SIGNAL = at("w"); env.NIGHT_NOW = String(T + hour * H);
    return (await sh("night-window", minutes)).code;
  };
  test("2:00 to 5:00 is taken until the conductor says it is done", async () => {
    expect(await ask(3, "")).toBe(1);
    expect(await ask(3, `free ${T - DAY + 4 * H}`)).toBe(1);   // the end of the previous night
    expect(await ask(3, `free ${T + 2.5 * H}`)).toBe(0);
    expect(await ask(5.5, `taken ${T + 6 * H}`)).toBe(1);
    expect(await ask(5.5, `taken ${T + 5 * H}`)).toBe(0);
    expect(await ask(5.5, "nonsense x")).toBe(0);
  });
  test("the nights when the clock changes", async () => {
    env.NIGHT_TZ = "Europe/Prague"; env.NIGHT_SIGNAL = at("none");
    const at_ = async (iso: string, minutes = "60") => { env.NIGHT_NOW = String(Date.parse(iso) / 1000); return (await sh("night-window", minutes)).code; };
    expect(await at_("2027-03-28T01:30:00+01:00", "20")).toBe(0);
    expect(await at_("2027-03-28T01:30:00+01:00")).toBe(1);
    expect(await at_("2027-03-28T04:00:00+02:00")).toBe(1);
    expect(await at_("2027-03-28T05:10:00+02:00")).toBe(0);
    expect(await at_("2027-03-27T23:00:00+01:00", "170")).toBe(0);
    expect(await at_("2027-10-31T04:30:00+01:00")).toBe(1);
    expect(await at_("2027-10-31T05:10:00+01:00")).toBe(0);
  });
  test("work that would not end before 2:00 does not start", async () => {
    expect(await ask(1.5, "")).toBe(1);
    expect(await ask(1.5, "", "20")).toBe(0);
    expect(await ask(23, "", "240")).toBe(1);
  });
});

linux("night-alarm", () => {
  test("a wake-up repeats until it is confirmed", async () => {
    await sh("night-alarm", "raise", "update-broken", "web"); await sh("night-alarm", "raise", "update-broken", "web");
    expect(sent.length).toBe(1);
    expect(sent[0]).toMatchObject({ path: "/messages.json", form: { priority: "2", retry: "60", expire: "3000", title: "Server", message: "web is down.", token: "t0ken" } });
    await sh("night-alarm", "tick"); expect(sent.length).toBe(1);
    receipt.expired = 1; await sh("night-alarm", "tick"); expect(sent.length).toBe(2);
    expect((await sh("night-alarm", "confirmed", "update-broken", "web")).code).toBe(1);
    receipt = { acknowledged: 1, expired: 1 }; await sh("night-alarm", "tick"); await sh("night-alarm", "tick"); expect(sent.length).toBe(2);
    expect((await sh("night-alarm", "confirmed", "update-broken", "web")).code).toBe(0);
    env.NIGHT_QUIET = "0"; await sh("night-alarm", "tick"); await sh("night-alarm", "raise", "update-broken", "web"); expect(sent.length).toBe(3);
  });
  test("without jq and without a receipt it does not ring every 2 minutes", async () => {
    program(at("bin", "jq"), "exit 127"); await sh("night-alarm", "raise", "server-dead", "one"); await sh("night-alarm", "tick"); await sh("night-alarm", "tick");
    expect(sent.length).toBe(1); receipt.acknowledged = 1; await sh("night-alarm", "tick"); expect((await sh("night-alarm", "confirmed", "server-dead", "one")).code).toBe(0);
    noReceipt = true; await sh("night-alarm", "raise", "server-dead", "two"); await sh("night-alarm", "tick"); expect(sent.length).toBe(2);
  });
  test("it is sent even when the state cannot be written", async () => {
    writeFileSync(at("file"), ""); env.NIGHT_STATE = at("file");
    expect((await sh("night-alarm", "raise", "server-dead", "one")).code).toBe(0); await sh("night-alarm", "tick"); await sh("night-alarm", "raise", "server-dead", "one"); expect(sent.length).toBe(1);
    writeFileSync(at("etc", "watch"), "disk-full here 1 disk / 1\n"); await sh("night-watch"); expect(read("alarms")).toContain("raise disk-full here");
  });
  test("when Pushover refuses, devd tells it once and says so", async () => {
    pushover = 400; await sh("night-alarm", "raise", "server-dead", "one"); await sh("night-alarm", "tick");
    const devd = sent.filter((s) => s.path === "/api/notify"); expect(devd.length).toBe(1); expect(devd[0].form).toEqual({ title: "Server", message: "one (Pushover did not take this alarm.)" });
    env.DEVD_URL = ""; expect((await sh("night-alarm", "raise", "server-dead", "two")).code).toBe(0);
  });
  test("what could not be sent goes out later", async () => {
    pushover = 500; expect((await sh("night-alarm", "raise", "server-dead", "one")).code).toBe(0);
    pushover = 200; await sh("night-alarm", "tick"); await sh("night-alarm", "tick"); expect(sent.filter((s) => s.path === "/messages.json").length).toBe(2);
    await sh("night-alarm", "clear", "server-dead", "one"); expect(sent.at(-1)!.path).toBe("/receipts/r123/cancel.json");
  });
  test("the rest waits for one quiet message in the morning, an unknown reason too", async () => {
    await sh("night-alarm", "raise", "update-failed", "web"); await sh("night-alarm", "raise", "typo", "x"); expect(sent.length).toBe(0);
    await sh("night-alarm", "morning"); await sh("night-alarm", "morning");
    expect(sent.length).toBe(1); expect(sent[0].form.priority).toBe("0");
    expect(sent[0].form.message).toMatch(/Night: web went back\.\n.*Unknown reason typo: x/);
  });
  test("nobody can put free text into an alarm", async () => {
    for (const d of ["a secret", "x\"y", "../x", "A".repeat(5), "x".repeat(41)]) expect((await sh("night-alarm", "raise", "update-broken", d)).code).not.toBe(0);
    expect(sent.length).toBe(0);
  });
});

linux("night-watch", () => {
  const watch = (lines: string) => writeFileSync(at("etc", "watch"), lines.replaceAll("BASE", `http://127.0.0.1:${server.port}`));
  test("raises after enough failures in a row and clears when it is over", async () => {
    watch("production-down web 2 url BASE/down\nproduction-down ok 1 url BASE/up\nserver-dead other 1 tcp 127.0.0.1:1\ndisk-full here 1 disk / 1\n");
    await sh("night-watch"); expect(read("alarms")).toBe("tick\nraise server-dead other\nraise disk-full here\n");
    await sh("night-watch"); expect(read("alarms")).toContain("raise production-down web");
    watch("production-down web 2 url BASE/up\n"); await sh("night-watch"); await sh("night-watch");
    expect(read("alarms").match(/clear production-down web/g)?.length).toBe(1);
  });
  test("an old or missing file is a failure", async () => {
    writeFileSync(at("new"), ""); writeFileSync(at("old"), ""); utimesSync(at("old"), Date.now() / 1000 - DAY, Date.now() / 1000 - DAY);
    watch(`beat-lost a 1 fresh ${at("new")} 10\nbeat-lost b 1 fresh ${at("old")} 10\nbeat-lost c 1 fresh ${at("none")} 10\n`);
    await sh("night-watch"); expect(read("alarms")).toBe("tick\nraise beat-lost b\nraise beat-lost c\n");
  });
  test("a server without a way out judges only itself, and beats when it lives", async () => {
    env.NIGHT_CONTROL = "http://127.0.0.1:1/";
    watch(`server-dead other 1 tcp 127.0.0.1:1\ndisk-full here 1 disk / 1\nbeat - 1 run touch ${at("beat")}\n`);
    await sh("night-watch"); expect(read("alarms")).toBe("tick\nraise disk-full here\n"); expect(existsSync(at("beat"))).toBe(true);
  });
});

linux("night-rehearsal", () => {
  const steps = (o: Record<string, string>) => {
    program(at("bin", "docker"), "exit 0");
    writeFileSync(at("etc", "rehearsal"), Object.keys(o).map((k) => `${k} 1 30 5\n`).join(""));
    for (const [k, v] of Object.entries(o)) program(at("steps", k), v);
  };
  test("everything works", async () => {
    steps({ orca: `touch $REHEARSAL_DIR/x; echo "RESULT age=9 items=40"`, db: `[ ! -e $REHEARSAL_DIR/x ]; echo "RESULT age=30 items=5"` });
    expect((await sh("night-rehearsal", "--without-alarm")).code).toBe(0);
    expect(sent[0]).toEqual({ path: "/api/notify", form: { title: "Rehearsal: everything works", message: "Works: orca db " } });
    expect(existsSync(at("state", "rehearsal"))).toBe(false);
  });
  test("a step is not believed for its exit code", async () => {
    steps({ old: `echo "RESULT age=31 items=9"`, empty: `echo "RESULT age=1 items=0"`, silent: "exit 0", dead: `echo "RESULT age=1 items=9"; exit 3` });
    expect((await sh("night-rehearsal", "--without-alarm")).code).toBe(1);
    expect(sent[0].form.message).toBe("old: the backup is 31 h old. empty: only 0 items. silent: gave no result. dead: failed (3). ");
  });
  test("a report that cannot be sent is not lost", async () => {
    steps({}); env.DEVD_URL = "http://127.0.0.1:1";
    await sh("night-rehearsal", "--without-alarm"); expect(read("alarms")).toBe("raise rehearsal-report\n");
  });
  test("the test alarm has to be confirmed", async () => {
    steps({ a: `echo "RESULT age=1 items=9"` }); env.NIGHT_ALARM = join(import.meta.dir, "night-alarm"); env.NIGHT_CONFIRM_WAIT = "2"; env.NIGHT_CONFIRM_EVERY = "1";
    program(at("bin", "date"), `[ "$*" = +%-H ] && echo 11 || exec /usr/bin/date "$@"`);
    expect((await sh("night-rehearsal")).code).toBe(1); expect(sent.at(-1)!.form.message).toContain("nobody confirmed it");
    receipt.acknowledged = 1; expect((await sh("night-rehearsal")).code).toBe(0); expect(sent.at(-1)!.form.message).toBe("Works: a alarm ");
    program(at("bin", "date"), `[ "$*" = +%-H ] && echo 3 || exec /usr/bin/date "$@"`); sent.length = 0;
    expect((await sh("night-rehearsal")).code).toBe(1); expect(sent.length).toBe(1); expect(sent[0].path).toBe("/api/notify");
  }, 20_000);
});

linux("rehearsal.d/restore-orca", () => {
  async function restore(live: number, inBackup: number, ready = "ready") {
    for (let i = 0; i < live; i++) mkdirSync(at("orca-shop", "data", "home", "projects", `p${i}`), { recursive: true });
    for (let i = 0; i < inBackup; i++) mkdirSync(at("copy", "home", "projects", `p${i}`), { recursive: true });
    writeFileSync(at("orca-shop", "config"), "IMAGE=orca-project:1\n"); writeFileSync(at("pass"), "x");
    const file = at("repo", "var", "lib", "devd", "orca-backup", "shop"); mkdirSync(file, { recursive: true });
    Bun.spawnSync(["tar", "-C", at("copy"), "-cf", join(file, "home.tar"), "home"]); utimesSync(join(file, "home.tar"), Date.now() / 1000 - 5 * 3600 - 60, Date.now() / 1000 - 5 * 3600 - 60);
    program(at("bin", "borg"), `echo "borg $*" >> ${at("calls")}\ncase "$*" in *--last*) echo devbox-new ;; list*) echo 1000 ;; extract*) cp -rp ${at("repo")}/. . ;; esac`);
    program(at("bin", "docker"), `echo "docker $*" >> ${at("calls")}\ncase "$*" in *"type -aP"*) echo /usr/local/bin/claude ;; *"status --json"*) echo '{"result":{"runtime":{"state":"${ready}"}}}' ;; *automations*) echo '{"result":{"automations":[1,2]}}' ;; esac`);
    program(at("bin", "sleep"), "exit 0"); mkdirSync(at("rehearsal"));
    Object.assign(env, { REHEARSAL_AREA: "shop", REHEARSAL_DIR: at("rehearsal"), ORCA_STATE: dir, DEVBOX_BORG_REPO: "repo", DEVBOX_BORG_PASSFILE: at("pass") });
    return sh("rehearsal.d/restore-orca");
  }
  test("starts the newest copy without a network and without real agents, and tells the age of the copy itself", async () => {
    const r = await restore(10, 9);
    expect(r.out).toContain("9 of 10 projects, 2 schedules\nRESULT age=5 items=9"); expect(r.code).toBe(0);
    const runs = calls().filter((c) => c.startsWith("docker run"));
    expect(runs.length).toBe(2);
    for (const c of runs) { expect(c).toContain("--network none"); expect(c).toContain("night.rehearsal=1"); expect(c).not.toContain(" -p "); expect(c).not.toContain("orca-shop/"); }
    expect(runs[1]).toContain("/nothing:/usr/local/bin/claude:ro");
    expect(calls().some((c) => /^borg (delete|prune|create|compact)/.test(c))).toBe(false);
  });
  test("fails when much is missing or Orca does not start", async () => { expect((await restore(10, 5)).code).not.toBe(0); });
  test("fails when Orca does not become ready", async () => { expect((await restore(1, 1, "starting")).code).not.toBe(0); });
});

test("every script passes shellcheck", async () => {
  if (!Bun.which("shellcheck")) return console.warn("shellcheck is missing, skipped");
  const files = ["night-conductor", "night-window", "night-alarm", "night-watch", "night-rehearsal", "rehearsal.d/way-back", "rehearsal.d/restore-orca"];
  expect(Bun.spawnSync(["shellcheck", "-S", "warning", "-e", "SC1091", ...files], { cwd: import.meta.dir }).stdout.toString()).toBe("");
});

test.skipIf(!Bun.which("systemd-analyze"))("the timer runs every night of the year once, also when the clock changes", () => {
  const lines = [...readFileSync(join(import.meta.dir, "night-conductor.timer"), "utf8").matchAll(/^OnCalendar=(.*)$/gm)].map((m) => m[1]);
  for (const [from, day, hour] of [["2027-03-27 12:00", "2027-03-28", "03:00:00"], ["2027-10-30 12:00", "2027-10-31", "02:00:00"], ["2027-03-28 12:00", "2027-03-29", "02:00:00"]]) {
    const next = lines.map((l) => Bun.spawnSync(["systemd-analyze", "calendar", `--base-time=${from}`, l], { env: { ...process.env, TZ: "Europe/Prague" } }).stdout.toString().match(/Next elapse: \w+ (\S+ \S+)/)![1]).sort();
    expect(next[0]).toBe(`${day} ${hour}`);
  }
});
