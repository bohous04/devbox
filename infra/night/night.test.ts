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
  writeFileSync(at("etc", "reasons"), "wake\tupdate-broken\tServer\t%s is down.\nwake\ttest-alarm\tTest\tTest.\nmorning\tupdate-failed\tNight\t%s went back.\nmorning\tbackup-failed\tNight\t%s\nwake\tnight-crashed\tNight\t%s\nwake\tserver-dead\tServer\t%s\nnow\trestart-soon\tServer\t%s restarts.\n");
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
  for (const [, name] of plan.matchAll(/^(?:backup|update|restart|restart-here) (\S+)/gm))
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
    const holder = Bun.spawn(["flock", "-o", at("state", "lock"), "sleep", "3"]); await Bun.sleep(300);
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

linux("night-conductor and restarts", () => {
  const PLAN = "backup files 1\nupdate web 1\nrestart other 1\nrestart-here this 1\n", ID = "proc/sys/kernel/random/boot_id";
  const booted = (id: string) => { mkdirSync(at("proc/sys/kernel/random"), { recursive: true }); writeFileSync(at(ID), `${id}\n`); env.NIGHT_PROC = at("proc"); };
  const age = (path: string, minutes: number) => utimesSync(at("state", path), Date.now() / 1000 - minutes * 60, Date.now() / 1000 - minutes * 60);
  const state = (d: string) => readdirSync(at("state", d));
  /** The night before, with a good backup. */
  const night = async () => { await sh("night-conductor", "status"); writeFileSync(at("state", "good", "files"), ""); };
  const here = () => sh("night-conductor", "here");
  beforeEach(() => { booted("one"); env.NIGHT_NOTICE = "0"; env.NIGHT_HERE = "3"; });
  test("at night only the other server restarts, after the backups and updates", async () => {
    jobs(PLAN); await sh("night-conductor", "queue", "web");
    expect((await sh("night-conductor", "run")).code).toBe(0);
    expect(calls()).toEqual(["files run", "files health", "web ready", "web run", "web health", "other ready", "other run", "other health"]);
    expect(read("alarms")).toBe("raise restart-done other\n"); expect(state("current")).toEqual([]);
  });
  test("nothing restarts after a bad backup or a failed update", async () => {
    jobs(PLAN, { files: "health) exit 1 ;;" }); await sh("night-conductor", "run"); expect(read("calls")).not.toContain("ready");
    rmSync(at("calls")); jobs(PLAN, { web: "run) exit 1 ;;" }); await sh("night-conductor", "queue", "web"); await sh("night-conductor", "run");
    expect(read("calls")).toContain("web run"); expect(read("calls")).not.toContain("other");
  });
  test("a server that needs no restart is left alone, without a word", async () => {
    jobs(PLAN, { other: "ready) exit 64 ;;", this: "ready) exit 64 ;;" }); await sh("night-conductor", "run"); await here();
    expect(read("calls")).not.toMatch(/(other|this) run/); expect(read("alarms")).toBe(""); expect(state("restarting")).toEqual([]);
  });
  test("it is asked again while something runs, and told in the morning when it did not come to it", async () => {
    jobs(PLAN, { other: "ready) [ $n -gt 2 ] || exit 75 ;;" }); await sh("night-conductor", "run");
    expect(calls().filter((c) => c === "other ready").length).toBe(3); expect(calls()).toContain("other run");
    rmSync(at("calls")); rmSync(at("alarms")); jobs("restart other 99\n", { other: "ready) exit 75 ;;" }); await sh("night-conductor", "run");
    expect(read("alarms")).toBe("raise restart-waiting other\n"); expect(calls()).toEqual(["other ready"]);
  }, 20_000);
  test("a server whose websites do not come back wakes, a smaller thing waits for the morning", async () => {
    for (const [code, alarm] of [[1, "update-broken"], [2, "restart-incomplete"]]) {
      jobs(PLAN, { other: `health) exit ${code} ;;` }); await sh("night-conductor", "run");
      expect(read("alarms")).toBe(`raise ${alarm} other\n`); expect(state("failed")).toEqual(["other"]);
      rmSync(at("alarms"));
    }
    expect((await sh("night-conductor", "resolved", "other")).code).toBe(0);
  });
  test("a server that does not come back in time wakes, one that refused does not", async () => {
    jobs(PLAN, { other: "run) sleep 30 ;;" }); await sh("night-conductor", "run"); expect(read("alarms")).toBe("raise update-broken other\n"); expect(read("calls")).not.toContain("other health");
    rmSync(at("calls")); rmSync(at("alarms")); jobs(PLAN, { other: "run) exit 75 ;;" }); await sh("night-conductor", "run");
    expect(read("alarms")).toBe("raise restart-waiting other\n"); expect(state("current")).toEqual([]);
  }, 20_000);
  test("the permission reaches the job and lasts until the restart", async () => {
    jobs(PLAN, { other: "ready) exit 64 ;;", this: "ready) exit 64 ;;" }); await night();
    for (const name of ["other", "this"]) expect((await sh("night-conductor", "queue", name)).code).toBe(0);
    await sh("night-conductor", "run"); await here();
    expect(calls()).toContain("other ready allowed"); expect(calls()).toContain("this ready allowed"); expect(state("queue").sort()).toEqual(["other", "this"]);
    jobs(PLAN); await sh("night-conductor", "run"); await here();
    expect(calls()).toContain("other run allowed"); expect(calls()).toContain("this run allowed"); expect(state("queue")).toEqual([]);
  });
  test("a permission taken back while it waits is gone", async () => {
    jobs(PLAN, { other: `ready) [ "$2" = allowed ] || exit 64; rm ${at("state", "queue", "other")}; exit 75 ;;` });
    await sh("night-conductor", "queue", "other"); await sh("night-conductor", "run"); expect(calls().slice(-2)).toEqual(["other ready allowed", "other ready"]);
  });

  test("by day the owner hears about it first, and it asks again before the restart", async () => {
    jobs(PLAN); await night(); env.NIGHT_NOTICE = "2"; const start = Date.now();
    expect((await here()).code).toBe(0); expect(Date.now() - start).toBeGreaterThan(1900);
    expect(read("alarms")).toBe("raise restart-soon this\n"); expect(calls()).toEqual(["this ready", "this ready", "this run"]); expect(read("state", "restarting", "this")).toBe("one 1\n");
  }, 20_000);
  test("when the owner cannot be told, it does not restart", async () => {
    jobs(PLAN); await night(); program(at("alarm"), `echo "$*" >> ${at("alarms")}; [ "$2" != restart-soon ]`); await here();
    expect(read("alarms")).toBe("raise restart-soon this\nraise restart-waiting this\n"); expect(read("calls")).not.toContain("this run");
  });
  test("not without a good backup of this day, nor over something half done or a running night", async () => {
    jobs(PLAN); await sh("night-conductor", "status"); const no = async (alarms: string) => { await here(); expect(read("alarms")).toBe(alarms); expect(read("calls")).not.toContain("this run"); rmSync(at("alarms"), { force: true }); };
    await no("raise restart-waiting this\n");
    await night(); age("good/files", 1500); await no("raise restart-waiting this\n");
    await night(); for (const d of ["current", "open"]) { writeFileSync(at("state", d, "web"), ""); await no("raise restart-waiting this\n"); rmSync(at("state", d, "web")); }
    const busy = Bun.spawn(["flock", "-o", at("state", "lock"), "sleep", "3"]); await Bun.sleep(300); await no(""); busy.kill(); await busy.exited;
    jobs(PLAN, { this: "ready) exit 1 ;;" }); await no("raise restart-waiting this\n");
  }, 20_000);
  test("an update that crashed or broke keeps this server running until somebody looked at it, one that went back does not", async () => {
    const PLAN2 = "backup files 1\nupdate web 1\nrestart-here this 1\n", CASES: [string, boolean][] = [["run) exit 1 ;; health|back) exit 1 ;;", false], ["run) sleep 30 ;;", false], ["run) exit 1 ;;", true]];
    for (const [web, restarts] of CASES) {
      jobs(PLAN2, { web }); await sh("night-conductor", "queue", "web"); await sh("night-conductor", "run"); await here();
      expect(read("calls").includes("this run")).toBe(restarts);
      await sh("night-conductor", "resolved", "web"); rmSync(at("calls")); await here(); expect(read("calls")).toContain("this run"); rmSync(at("calls"));
    }
    jobs(PLAN2); await night(); writeFileSync(at("state", "current", "web"), "");
    await sh("night-conductor", "run"); await sh("night-conductor", "run"); await here(); expect(read("calls")).not.toContain("this run");
  }, 30_000);
  test("a permission taken back after the message is gone, and without a line for the message nothing restarts", async () => {
    jobs(PLAN, { this: `ready) [ "$2" = allowed ] || exit 64 ;;` }); await night(); await sh("night-conductor", "queue", "this");
    program(at("alarm"), `rm ${at("state", "queue", "this")}`); await here(); expect(calls()).toEqual(["this ready allowed", "this ready"]);
    jobs(PLAN); program(at("alarm"), `echo "$*" >> ${at("alarms")}`); writeFileSync(at("etc", "reasons"), "morning\trestart-soon\tServer\t%s\n");
    await here(); expect(read("alarms")).toBe("raise restart-waiting this\n"); expect(read("calls")).not.toContain("this run");
  });
  test("the owner puts it off, before or after the message, and only once", async () => {
    jobs(PLAN); await night();
    await sh("night-conductor", "skip", "this"); await sh("night-conductor", "skip", "this"); await here(); expect(read("alarms")).toBe(""); expect(state("skip")).toEqual([]);
    program(at("alarm"), `echo "$*" >> ${at("alarms")}; touch ${at("state", "skip", "this")}`); await here();
    expect(read("alarms")).toBe("raise restart-soon this\n"); expect(read("calls")).not.toContain("this run"); expect(state("restarting")).toEqual([]);
    await sh("night-conductor", "skip", "this"); expect((await sh("night-conductor", "cancel", "this")).code).toBe(0); expect(state("skip")).toEqual([]);
    for (const bad of ["other", "web", "", "../x"]) expect((await sh("night-conductor", "skip", bad)).code).not.toBe(0);
    program(at("alarm"), ":"); await here(); expect(calls()).toContain("this run");
  });
  test("by day it waits for a quiet moment, tells once, and gives up in time", async () => {
    jobs(PLAN, { this: "ready) [ $n -gt 3 ] || exit 75 ;;" }); await night(); await here();
    expect(read("alarms")).toBe("raise restart-soon this\n"); expect(calls()).toContain("this run");
    rmSync(at("calls")); rmSync(at("alarms")); jobs(PLAN, { this: "ready) exit 75 ;;" }); await here();
    expect(read("alarms")).toBe("raise restart-soon this\nraise restart-waiting this\n"); expect(read("calls")).not.toContain("this run");
    rmSync(at("alarms")); jobs(PLAN, { this: "run) exit 75 ;;" }); await here(); expect(read("alarms")).toBe("raise restart-soon this\nraise restart-waiting this\n");
  }, 30_000);
  test("without its line in the plan this server never restarts", async () => {
    jobs("backup files 1\n"); await night(); expect((await here()).code).toBe(0); expect(read("calls")).toBe(""); expect(read("alarms")).toBe("");
  });
  test("a slow start is not reported when everything is back at the first look", async () => {
    jobs(PLAN); await night(); await here(); rmSync(at("alarms")); booted("two"); age("restarting/this", 99); await sh("night-conductor", "stuck");
    expect(read("alarms")).toBe(""); expect(state("restarting")).toEqual([]);
  });
  test("after the start it waits until everything is back, and says nothing when it is", async () => {
    jobs(PLAN, { this: "health) [ $n -gt 1 ] || exit 2 ;;" }); await night(); await here(); rmSync(at("alarms"));
    expect((await sh("night-conductor", "skip", "this")).code).not.toBe(0);
    await sh("night-conductor", "stuck"); expect(read("calls")).not.toContain("this health");   // the minute before the restart
    booted("two"); await sh("night-conductor", "stuck"); expect(state("restarting")).toEqual(["this"]);
    await sh("night-conductor", "stuck"); await sh("night-conductor", "stuck");
    expect(calls().filter((c) => c === "this health").length).toBe(2); expect(state("restarting")).toEqual([]); expect(read("alarms")).toBe("");
  });
  test("what is not back in time, and a restart that did not happen, are told in the morning", async () => {
    jobs(PLAN, { this: "health) exit 1 ;;" }); await night(); await here(); rmSync(at("alarms"));
    age("restarting/this", 11); await sh("night-conductor", "stuck"); expect(read("alarms")).toBe("raise restart-waiting this\n");
    await here(); rmSync(at("alarms")); booted("two"); age("restarting/this", 2); await sh("night-conductor", "stuck"); await sh("night-conductor", "stuck");
    expect(read("alarms")).toBe("raise restart-incomplete this\n"); expect(state("restarting")).toEqual([]);
  });
});

linux("night-restart", () => {
  const OLD = "11111111-1111-1111-1111-111111111111", NEW = "22222222-2222-2222-2222-222222222222";
  const box = { names: [] as string[], units: [] as string[] };
  const boot = (id: string, days = 40) => { writeFileSync(at("proc/sys/kernel/random/boot_id"), `${id}\n`); writeFileSync(at("proc/uptime"), `${days * DAY}.5 1.0\n`); };
  /** What runs on the server; a name with a dot is a container with a website. */
  const runs = (kernel: string, containers: string[], units: string[]) => {
    Object.assign(box, { names: containers, units });
    program(at("bin", "docker"), `case "$*" in "ps -q") echo ${containers.join(" ")} ;; *Labels*) printf '%s\n' ${containers.filter((c) => c.includes(".")).map((c) => `'{"rule":"Host(\\u0060${c}\\u0060) \&\& PathPrefix(x)"}'`.replaceAll("\\u0060", "`").replaceAll("\\&", "&")).join(" ") || "'{}'"} ;;
      *) printf '%s\n' ${containers.map((c) => `"unless-stopped healthy /${c}"`).join(" ")} "no healthy /once" "always starting /slow" ;; esac`);
    program(at("bin", "systemctl"), `case "$1" in list-units) printf '%s loaded active running x\n' ${units.join(" ")} passing.service ;; is-enabled) [ "$2" = passing.service ] && echo static || echo enabled ;; esac`);
    program(at("bin", "curl"), `case "$*" in *broken*) echo 503 ;; *) echo 302 ;; esac`);
    program(at("bin", "uname"), `echo ${kernel}`);
  };
  beforeEach(() => {
    for (const d of ["proc/sys/kernel/random", "boot", "run/systemd/shutdown"]) mkdirSync(at(d), { recursive: true });
    for (const k of ["6.12.9", "6.12.10"]) for (const f of ["vmlinuz", "initrd.img"]) writeFileSync(at("boot", `${f}-${k}`), "x");
    boot(OLD); writeFileSync(at("run", "reboot-required"), "");
    writeFileSync(at("etc", "restart"), "AFTER=00:00 UNTIL=23:59 DAYS=28\n"); program(at("etc", "restart-idle"), "exit 0");
    program(at("bin", "shutdown"), `echo "shutdown $*" >> ${at("calls")}; touch ${at("run/systemd/shutdown/scheduled")}`);
    program(at("bin", "dpkg"), "exit 0"); program(at("bin", "pgrep"), "exit 1"); program(at("bin", "incus"), "printf 'house,RUNNING\\nold,STOPPED\\n'");
    runs("6.12.9", ["shop.example.com", "db", "broken.example.com"], ["orca@a.service"]);
    Object.assign(env, { NIGHT_PROC: at("proc"), NIGHT_BOOT: at("boot"), NIGHT_RUN_ROOT: at("run"), NIGHT_ASK: "0.2", NIGHT_WAIT: "1" });
  });
  const ready = async (...a: string[]) => (await sh("night-restart", "ready", ...a)).code;
  test("it restarts only when it has to, in its hours and after its days", async () => {
    expect(await ready()).toBe(0);
    boot(OLD, 5); expect(await ready()).toBe(64); expect(await ready("allowed")).toBe(0);
    writeFileSync(at("etc", "restart"), "AFTER=00:00 UNTIL=00:00 DAYS=0\n"); expect(await ready()).toBe(75);
    rmSync(at("run", "reboot-required")); expect(await ready("allowed")).toBe(64);
  });
  test("not while something runs, with half installed packages or with a kernel that would not start", async () => {
    program(at("etc", "restart-idle"), "exit 1"); expect(await ready()).toBe(75); program(at("etc", "restart-idle"), "exit 0");
    program(at("bin", "pgrep"), "exit 0"); expect(await ready()).toBe(75); program(at("bin", "pgrep"), "exit 1");
    program(at("bin", "dpkg"), "echo linux-image"); expect(await ready()).toBe(75); program(at("bin", "dpkg"), "exit 0");
    writeFileSync(at("boot", "initrd.img-6.12.10"), ""); expect(await ready()).toBe(75);
  });
  test("the service that waits for a shutdown is no installation, a real one is", async () => {
    rmSync(at("bin", "pgrep"));
    for (const [name, code] of [["unattended-upgrade-shutdown", 0], ["unattended-upgrade", 75]] as const) {
      program(at("bin", name), "sleep 20; :"); const p = Bun.spawn([at("bin", name)]); await Bun.sleep(200);
      expect(await ready()).toBe(code); p.kill(); await p.exited;
    }
  });
  test("another server that does not answer before the restart is not a broken one", async () => {
    program(at("far"), "exit 124"); env.ON = at("far"); expect((await sh("night-restart", "run")).code).toBe(75);
  });
  test("without its settings nothing restarts", async () => {
    rmSync(at("etc", "restart-idle")); expect(await ready()).not.toBe(0);
    for (const bad of ["", "AFTER=5 UNTIL=6 DAYS=1\n", "AFTER=05:00 UNTIL=06:00\n"]) { writeFileSync(at("etc", "restart"), bad); expect(await ready()).toBe(1); }
    rmSync(at("etc", "restart")); expect(await ready()).toBe(1); expect((await sh("night-restart", "run")).code).not.toBe(0); expect(read("calls")).toBe("");
  });
  test("it writes down what works, restarts once and finds everything again", async () => {
    expect((await sh("night-restart", "run")).code).toBe(0); expect((await sh("night-restart", "run")).code).toBe(0);
    expect(read("calls")).toBe("shutdown -r +1\n");
    expect(read("state/restart/before").trim().split("\n")).toEqual(["container /broken.example.com", "container /db", "container /shop.example.com", "instance house", "kernel 6.12.10", "site shop.example.com", "unit orca@a.service"]);
    expect(Math.abs(Number(read("state/restart/quiet-until")) - Date.now() / 1000 - DAY)).toBeLessThan(60);
    expect((await sh("night-restart", "health")).code).toBe(1);   // the same boot
    boot(NEW, 0); runs("6.12.10", ["shop.example.com", "db", "broken.example.com", "new"], ["orca@a.service"]); expect((await sh("night-restart", "health")).code).toBe(0);
    for (const [kernel, containers, units, code, missing] of [
      ["6.12.9", box.names, box.units, 2, "kernel 6.12.10\n"],
      ["6.12.10", ["shop.example.com", "broken.example.com"], box.units, 2, "container /db\n"],
      ["6.12.10", box.names, [], 2, "unit orca@a.service\n"],
      ["6.12.10", ["db", "broken.example.com"], box.units, 1, "container /shop.example.com\nsite shop.example.com\n"],
    ] as [string, string[], string[], number, string][]) {
      runs(kernel, containers, units); expect((await sh("night-restart", "health")).code).toBe(code); expect(read("state/restart/missing")).toBe(missing);
      runs("6.12.10", ["shop.example.com", "db", "broken.example.com"], ["orca@a.service"]);
    }
    program(at("bin", "docker"), "exit 1"); expect((await sh("night-restart", "health")).code).toBe(1);
  });
  test("another server: it asks once, waits for a new start and then for the health", async () => {
    program(at("far"), `echo "$*" >> ${at("calls")}; n=$(grep -c "^$1" ${at("calls")})
case $1 in boot) case $n in 1|2) echo ${OLD} ;; 3|4) exit 255 ;; *) echo ${NEW} ;; esac ;; health) [ $n -gt 2 ] || exit 2 ;; esac`);
    env.ON = `${at("far")}`; env.NIGHT_WAIT = "20";
    expect((await sh("night-restart", "run", "allowed")).code).toBe(0); expect(calls()).toEqual(["boot", "boot", "run allowed", "boot", "boot", "boot"]);
    expect((await sh("night-restart", "health")).code).toBe(0); expect(calls().filter((c) => c === "health").length).toBe(3);
  });
  test("another server: a lost connection is asked again, a refusal and a bad health are passed on", async () => {
    env.ON = at("far"); env.NIGHT_WAIT = "1";
    program(at("far"), `echo "$*" >> ${at("calls")}; n=$(grep -c "^$1" ${at("calls")})
case $1 in boot) [ $n -lt 4 ] && echo ${OLD} || echo ${NEW} ;; run) [ $n -gt 1 ] || exit 255 ;; health) exit 2 ;; esac`);
    expect((await sh("night-restart", "run")).code).toBe(0); expect(calls().filter((c) => c === "run").length).toBe(2);
    expect((await sh("night-restart", "health")).code).toBe(2);
    program(at("far"), `case $1 in boot) echo ${OLD} ;; *) exit 75 ;; esac`); expect((await sh("night-restart", "run")).code).toBe(75); expect((await sh("night-restart", "ready")).code).toBe(75);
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
  test("what has to be known now is one ordinary message, and it fails when nobody got it", async () => {
    expect((await sh("night-alarm", "raise", "restart-soon", "web")).code).toBe(0); await sh("night-alarm", "tick"); await sh("night-alarm", "morning");
    expect(sent).toEqual([{ path: "/api/notify", form: { title: "Server", message: "web restarts." } as any }]);
    for (const url of ["", "http://127.0.0.1:1"]) { env.DEVD_URL = url; expect((await sh("night-alarm", "raise", "restart-soon", "web")).code).not.toBe(0); }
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
  const files = ["night-conductor", "night-restart", "night-window", "night-alarm", "night-watch", "night-rehearsal", "rehearsal.d/way-back", "rehearsal.d/restore-orca"];
  expect(Bun.spawnSync(["shellcheck", "-S", "warning", "-e", "SC1091", ...files], { cwd: import.meta.dir }).stdout.toString()).toBe("");
});

test.skipIf(!Bun.which("systemd-analyze"))("the timer runs every night of the year once, also when the clock changes", () => {
  const lines = [...readFileSync(join(import.meta.dir, "night-conductor.timer"), "utf8").matchAll(/^OnCalendar=(.*)$/gm)].map((m) => m[1]);
  for (const [from, day, hour] of [["2027-03-27 12:00", "2027-03-28", "03:00:00"], ["2027-10-30 12:00", "2027-10-31", "02:00:00"], ["2027-03-28 12:00", "2027-03-29", "02:00:00"]]) {
    const next = lines.map((l) => Bun.spawnSync(["systemd-analyze", "calendar", `--base-time=${from}`, l], { env: { ...process.env, TZ: "Europe/Prague" } }).stdout.toString().match(/Next elapse: \w+ (\S+ \S+)/)![1]).sort();
    expect(next[0]).toBe(`${day} ${hour}`);
  }
});
