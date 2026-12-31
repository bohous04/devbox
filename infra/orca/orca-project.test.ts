import { afterAll, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = mkdtempSync(join(tmpdir(), "orca-areas-"));
afterAll(() => rmSync(root, { recursive: true }));
const script = await Bun.file(join(import.meta.dir, "orca-project")).text();
const allowed = script.match(/^repo_allowed\(\) \{[\s\S]*?^\}/m)![0];

let made = 0;
/** A folder with these NAME.repos files; asks the way `worker` does, with `|| die`. */
function areas(files: Record<string, string>) {
  const dir = join(root, String(made++)); mkdirSync(dir);
  for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, `${name}.repos`), text);
  const ask = (area: string, url: string) => {
    const r = Bun.spawnSync(["bash", "-c", `set -euo pipefail; die() { echo refused; exit 3; }; ${allowed}\nrepo_allowed "$1" "$2" || die; echo opened`, "-", area, url], { env: { ...process.env, AREAS: dir, NIGHTS: dir } });
    return r.stdout.toString().trim();
  };
  return { dir, ask };
}
const WEB = "https://github.com/acme/*\nhttps://github.com/other/one.git\n", TAXES = "https://github.com/acme/taxes.git\n";

test("an area opens its repositories, and new ones of an owner it has as a whole", () => {
  const { ask } = areas({ web: WEB, money: TAXES, none: "" });
  for (const url of ["other/one", "other/one.git", "acme/brand-new.git", "ACME/Brand-New"]) expect([url, ask("web", `https://github.com/${url}`)]).toEqual([url, "opened"]);
  expect(ask("money", "https://github.com/acme/taxes")).toBe("opened");
  expect(ask("open", "https://github.com/anyone/any")).toBe("opened");
});

test("a repository of another area or another owner stays closed, however it is spelled", () => {
  const { ask } = areas({ web: WEB, money: TAXES, none: "" });
  for (const url of ["acme/taxes", "Acme/Taxes.git", "acme/taxes.GIT", "acme/taxes.git.git", "acme/taxes.Git.gIT", "other/two", "acme-evil/x"]) expect([url, ask("web", `https://github.com/${url}`)]).toEqual([url, "refused"]);
  for (const [area, url] of [["web", "https://gitlab.com/acme/new"], ["web", "http://github.com/acme/new"], ["money", "https://github.com/acme/new"], ["none", "https://github.com/acme/new"]] as const) expect(ask(area, url)).toBe("refused");
});

test("the other area's file protects its repository even when it is written untidily", () => {
  for (const line of ["https://github.com/acme/taxes.git\r\n", "https://github.com/acme/taxes.git  \n", "\t https://github.com/acme/taxes", "https://github.com/acme/taxes/\n", "https://github.com/Acme/Taxes.GIT\n", "http://github.com/acme/taxes\n"]) {
    const { ask } = areas({ web: WEB, money: line });
    expect([line, ask("web", "https://github.com/acme/taxes"), ask("web", "https://github.com/acme/new")]).toEqual([line, "refused", "opened"]);
  }
});

test("a file that cannot be understood closes the rest of the owner, not the repositories named one by one", () => {
  for (const line of ["github.com/acme/taxes\n", "git@github.com:acme/taxes.git\n", "# taxes\n", "https://github.com/acme/taxes https://github.com/acme/more\n", "https://github.com/*\n"]) {
    const { ask } = areas({ web: WEB, money: line });
    expect([line, ask("web", "https://github.com/acme/new"), ask("web", "https://github.com/other/one")]).toEqual([line, "refused", "opened"]);
  }
  const { dir, ask } = areas({ web: WEB });
  mkdirSync(join(dir, "money.repos"));
  expect(ask("web", "https://github.com/acme/new")).toBe("refused");
  expect(ask("web", "https://github.com/other/one")).toBe("opened");
});

test("another area's whole owner, a shared line and a long file", () => {
  const whole = areas({ web: WEB, money: "https://github.com/acme/*\n" });
  expect(whole.ask("web", "https://github.com/acme/new")).toBe("refused");
  const shared = areas({ web: `${WEB}${TAXES}`, money: TAXES });
  expect(shared.ask("web", "https://github.com/acme/taxes")).toBe("opened");
  const long = areas({ web: WEB, money: TAXES + "https://github.com/acme/another-repository.git\n".repeat(6000) });
  expect(long.ask("web", "https://github.com/acme/taxes")).toBe("refused");
});

// The server has GNU tar; macOS has another one without its options.
const gnuTar = Bun.spawnSync(["tar", "--version"]).stdout.toString().includes("GNU tar");
test.skipIf(!gnuTar)("the backup leaves out Orca's lock, which would stop a restored one", () => {
  const archive = script.match(/^archive\(\) \{[\s\S]*?^\}/m)![0];
  const run = Bun.spawnSync(["bash", "-c", `set -e; cd "$AREAS"; mkdir -p data/home/.config/orca; touch data/home/.config/orca/orcad.lock data/home/.config/orca/kept
    B=$PWD; HOME_GB=1; ${archive}; archive "$PWD/home.tar" home; tar -tf home.tar`], { env: { ...process.env, AREAS: areas({}).dir } });
  const files = run.stdout.toString();
  expect(files).toContain("home/.config/orca/kept");
  expect(files).not.toContain("orcad.lock");
});

test("from 1:55 to 5:00 an area with a night shift starts no worker", () => {
  const guard = script.match(/^no_night_work\(\) \{[\s\S]*?^\}/m)![0], dir = mkdtempSync(join(root, "night-")); writeFileSync(join(dir, "web.night"), "");
  const ask = (area: string, time: string) => Bun.spawnSync(["bash", "-c", `set -euo pipefail; die() { echo refused; exit 3; }; date() { echo ${time}; }; ${guard}\nno_night_work "$1"; echo starts`, "-", area], { env: { ...process.env, AREAS: dir, NIGHTS: dir } }).stdout.toString().trim();
  for (const [time, says] of [["0154", "starts"], ["0155", "refused"], ["0308", "refused"], ["0459", "refused"], ["0500", "starts"], ["2200", "starts"]] as const) expect([time, ask("web", time)]).toEqual([time, says]);
  expect(ask("other", "0300")).toBe("starts");
  writeFileSync(join(dir, "off.until"), "1"); expect(ask("off", "0300")).toBe("refused"); // turned off while it runs
  // Both ways a request can start one, and an agent's stop does not open devd.
  const request = script.match(/^request\(\) \{[\s\S]*?^\}/m)![0];
  const send = (line: string) => Bun.spawnSync(["bash", "-c", `die() { echo refused; exit 3; }; load() { :; }; detached() { echo "ran $*"; }; date() { echo 0300; }; ${guard}\n${request}\nrequest web`], { env: { ...process.env, AREAS: dir, NIGHTS: dir }, stdin: Buffer.from(`${line}\n`) }).stdout.toString().trim();
  expect(["new https://github.com/a/b", "wake web-w1", "sleep web-w1", "night-stop", "night-stop owner"].map(send)).toEqual(["refused", "refused", "ran sleep web-w1", "ran night-stop web agent", "ran night-stop web agent"]);
});

test("a worker counts as asleep only when its containers are gone", () => {
  const parts = ["sleep_worker", "gone"].map((n) => script.match(new RegExp(`^${n}\\(\\) \\{(.*\\}$|[\\s\\S]*?^\\})`, "m"))?.[0] ?? "").join("\n");
  const run = (left: string, docker = 0) => {
    const dir = mkdtempSync(join(root, "sleep-")); writeFileSync(join(dir, "down"), "#!/bin/sh\n", { mode: 0o755 });
    // systemctl and `down` say that all went well, as they do for a unit that is not active.
    const r = Bun.spawnSync(["bash", "-c", `set -euo pipefail; B=${dir}; N=orca-web-w1; die() { echo "$*"; exit 3; }; need_worker() { :; }; asleep() { [ -e "$B/asleep" ]; }; systemctl() { :; }; docker() { ${left ? `echo ${left};` : ""} return ${docker}; }
      ${parts}\nsleep_worker web-w1 now`, join(dir, "down")]);
    return [r.exitCode, existsSync(join(dir, "asleep"))];
  };
  expect(run("")).toEqual([0, true]); expect(run("4f2a")).toEqual([3, false]); expect(run("", 1)).toEqual([3, false]);
});

test("night-stop needs no NAME.night", () => {
  expect(script.match(/^  night-stop\).*$/m)![0]).not.toContain(".night");
});
