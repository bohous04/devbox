import { afterAll, expect, test, setDefaultTimeout } from "bun:test";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

setDefaultTimeout(60_000); // each test starts dozens of processes, slow on a busy machine

const root = mkdtempSync(join(tmpdir(), "orca-areas-"));
const leftovers = [root]; afterAll(() => { for (const d of leftovers) rmSync(d, { recursive: true }); });
const script = await Bun.file(join(import.meta.dir, "orca-project")).text();
/** Functions of the script, with the projects' folder moved into `lib`. */
const take = (lib: string, ...names: string[]) => names.map((n) => script.match(new RegExp(`^${n}\\(\\) \\{(.*\\}$|[\\s\\S]*?^\\})`, "m"))![0]).join("\n").replaceAll("/var/lib/orca-", `${lib}/orca-`);

let made = 0;
/** A folder with these NAME.repos files; asks the way `worker` does, with `|| die`. */
function areas(files: Record<string, string>) {
  const dir = join(root, String(made++)); mkdirSync(dir);
  for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, `${name}.repos`), text);
  const ask = (area: string, url: string) => {
    const r = Bun.spawnSync(["bash", "-c", `set -euo pipefail; die() { echo refused; exit 3; }; ${take(dir, "marked", "closed", "repo_allowed")}\nrepo_allowed "$1" "$2" || die; echo opened`, "-", area, url], { env: { ...process.env, AREAS: dir } });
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
  const dir = mkdtempSync(join(root, "night-")), guard = take(dir, "no_night_work", "early_morning"); writeFileSync(join(dir, "web.night"), "");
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

test("login gives a closed area only what its own files hold", () => {
  const dir = join(root, String(made++)), bin = join(dir, "bin"); mkdirSync(bin, { recursive: true });
  // Notes what would go into the container, with its input.
  writeFileSync(join(bin, "docker"), `#!/bin/bash\n[ "$2" != -i ] || in=$(cat)\necho "docker $* <$in>" >> "${dir}/log"\n`, { mode: 0o755 });
  writeFileSync(join(bin, "timeout"), '#!/bin/sh\nshift; exec "$@"\n', { mode: 0o755 });
  mkdirSync(join(dir, "rules")); writeFileSync(join(dir, "rules/.claude.json"), JSON.stringify({ mcpServers: { tasks: { command: "tasks" }, browser: { command: "browser" } } }));
  writeFileSync(join(dir, "hosts.yml"), "owner-login");
  const run = () => {
    writeFileSync(join(dir, "log"), "");
    const r = Bun.spawnSync(["bash", "-c", `set -euo pipefail; die() { echo "$*"; exit 3; }; load() { N=orca-lab; AREA=lab; }; rpc() { if [ "$1" = mcpServers.list ]; then echo '{}'; else cat >> "$LOG"; fi; }; NIGHTS=$AREAS/none; ${take(dir, "marked", "closed", "cut_off", "login")}\nlogin lab`],
      { env: { PATH: `${bin}:${process.env.PATH}`, HOME: dir, AREAS: dir, LOG: join(dir, "log"), GH_HOSTS: join(dir, "hosts.yml"), MCP_SERVERS: "tasks", RULES_DIR: join(dir, "rules") } });
    return { code: r.exitCode, log: readFileSync(join(dir, "log"), "utf8") };
  };
  expect(run()).toMatchObject({ code: 0, log: expect.stringMatching(/owner-login[\s\S]*tasks/) });
  writeFileSync(join(dir, "lab.closed"), "");
  expect(run()).toEqual({ code: 0, log: "" });
  writeFileSync(join(dir, "lab.git-credentials"), "https://x:own-token@github.com"); writeFileSync(join(dir, "lab.gitconfig"), "[user]\nname = Lab\nemail = lab@example.com\n"); writeFileSync(join(dir, "lab.mcp"), "browser\n");
  const { code, log } = run();
  expect(code).toBe(0);
  for (const own of ["own-token", "user.name Lab", "lab@example.com", "browser"]) expect(log).toContain(own);
  for (const other of ["owner-login", "tasks"]) expect(log).not.toContain(other);
  // The file is gone or leads nowhere, as after a restore.
  for (const f of ["closed", "git-credentials", "gitconfig", "mcp"]) rmSync(join(dir, `lab.${f}`));
  symlinkSync(join(dir, "nowhere"), join(dir, "lab.closed"));
  expect(run()).toEqual({ code: 0, log: "" });
  rmSync(join(dir, "lab.closed")); mkdirSync(join(dir, "orca-lab")); writeFileSync(join(dir, "orca-lab/config"), "PORT=1\nCLOSED=1\n");
  expect(run()).toEqual({ code: 0, log: "" });
});

test("a closed area without a list of repositories opens none", () => {
  const { dir, ask } = areas({ web: WEB });
  expect(ask("lab", "https://github.com/acme/x")).toBe("opened");
  mkdirSync(join(dir, "orca-lab")); writeFileSync(join(dir, "orca-lab/config"), "CLOSED=1\n");
  expect(ask("lab", "https://github.com/acme/x")).toBe("refused");
  writeFileSync(join(dir, "lab.repos"), "https://github.com/lab/own\n");
  expect([ask("lab", "https://github.com/lab/own"), ask("lab", "https://github.com/acme/x")]).toEqual(["opened", "refused"]);
});

test("create notes that an area is closed and gives it no gate; up starts it without the owner's tools and with its own rules", () => {
  const dir = join(root, String(made++)); mkdirSync(join(dir, "orca-lab"), { recursive: true });
  for (const d of ["tools", "backup"]) mkdirSync(join(dir, d));
  writeFileSync(join(dir, "image"), "IMAGE=i\n");
  const stubs = `die() { echo "DIED $*"; exit 3; }; timeout() { echo "timeout $1" >&2; [ -z "\${HANGS:-}" ] || return 124; shift; "$@"; }; lock() { :; }; flock() { :; }; asleep() { false; }; mountpoint() { :; }; install() { :; }; share() { :; }; share_logins() { :; }
    stage_rules() { :; }; stage_plugins() { echo "plugins $PLUGINS"; }; install_rules() { :; }; isolate() { :; }; remove() { echo "removed $*"; }; notify() { echo "$*"; }; wait_for() { :; }; systemctl() { :; }; rpc() { cat >/dev/null; }; login() { :; }; mktemp() { echo "$AREAS/stage"; }
    docker() {
      echo "docker $*" >&2
      # The check of the managed folder runs for real, only outside a container and as the user of the test.
      case "$*" in *"--user 1000:1000"*) local c="\${!#}"; c=\${c//\\/etc\\/claude-code\\/managed-settings.d\\/area.json/$AREAS\\/lab.managed\\/settings.json}; sh -c "\${c//\\/opt\\/orca-area/$AREAS\\/lab.managed}" ;; esac; }; gate() { echo "gate $*"; }; new_project() { echo "new $*"; shift 2; printf '%s\\n' "$@" > "$AREAS/orca-lab/config"; }
    load() { N=orca-lab; AREA=lab; WORKER_OF=\${AS_WORKER:-}; B=$AREAS/orca-lab; H=$B/home; LOGINS=$B/logins; PORT=1; PREVIEW=2; IMAGE=i; DOCKER_IMAGE=d; }; worker_logins() { :; }; link_codex() { :; }`.replaceAll("\\$", "$");
  // Without -u: the bash of macOS takes an empty array for an unset one.
  const run = (call: string, env: Record<string, string> = {}) => {
    const r = Bun.spawnSync(["bash", "-c", `set -eo pipefail; ${stubs}\n${take(dir, "marked", "closed", "managed_args", "managed_ok", "up", "create")}\n${call}`],
      { env: { PATH: process.env.PATH!, AREAS: dir, BIND_IP: "ip", GATE_DIR: join(dir, "gate"), REQUEST_DIR: join(dir, "req"), BACKUP_DIR: join(dir, "backup"), IMAGE_FILE: join(dir, "image"), PLUGINS: "all@owner", MCP_DIR: join(dir, "tools"), ...env } });
    return r.stdout.toString() + r.stderr.toString();
  };
  const open = run("create lab; up lab");
  for (const has of ["gate ", "plugins all@owner", `${dir}/tools:`]) expect(open).toContain(has);
  expect(open).not.toContain("/opt/orca-area");

  writeFileSync(join(dir, "lab.closed"), ""); mkdirSync(join(dir, "lab.managed")); writeFileSync(join(dir, "lab.managed/settings.json"), '{"model":"m"}');
  expect(run("create lab")).toContain("new lab 40 CLOSED=1 MANAGED=1\n");
  expect(run("create lab")).not.toContain("gate ");
  rmSync(join(dir, "lab.closed"));
  for (const env of [{}, { AS_WORKER: "lab" }] as Record<string, string>[]) {
    const closed = run("up lab", env);
    expect(closed).toContain(`${dir}/lab.managed:/opt/orca-area:ro`);
    expect(closed).toContain("/etc/claude-code/managed-settings.d/area.json:ro");
    expect(closed).toContain("/home/dev/.config/orca/claude-profiles".slice(0, env.AS_WORKER ? 9 : undefined));
    for (const no of ["plugins ", `${dir}/tools:`]) expect(closed).not.toContain(no);
  }
  const hung = run("up lab", { HANGS: "1" });
  expect(hung).toContain("timeout 60"); expect(hung).toContain("or Docker failed"); expect(hung).not.toContain("docker run -d");
  writeFileSync(join(dir, "lab.plugins"), "design@shop\n");
  expect(run("up lab")).toContain("plugins design@shop");
  rmSync(join(dir, "lab.managed"), { recursive: true });
  const lost = run("up lab");
  expect(lost).toContain("DIED"); expect(lost).toContain("removed orca-lab-docker orca-lab"); expect(lost).not.toContain("docker run");
  // Files that Claude Code would skip. Nothing may start, and what runs is stopped.
  mkdirSync(join(dir, "lab.managed")); const settings = join(dir, "lab.managed/settings.json"), gate = join(dir, "lab.managed/gate.ts");
  const cases: [string, string, number, number][] = [["empty", "", 0o644, 0o644], ["blank", "\n", 0o644, 0o644], ["nothing in it", "{}", 0o644, 0o644], ["a list", "[1]", 0o644, 0o644], ["broken", "{", 0o644, 0o644], ["two", '{"a":1}{"b":1}', 0o644, 0o644],
    ["secret", '{"model":"m"}', 0o000, 0o644], ["gate secret", '{"model":"m"}', 0o644, 0o000], ["fine", '{"model":"m"}', 0o644, 0o644]];
  for (const [name, text, mode, gateMode] of cases) {
    if (mode * gateMode === 0 && process.getuid!() === 0) continue; // root reads everything
    rmSync(settings, { force: true }); rmSync(gate, { force: true });
    writeFileSync(settings, text); chmodSync(settings, mode); writeFileSync(gate, "x"); chmodSync(gate, gateMode);
    const out = run("up lab"), fine = name === "fine";
    expect([name, out.includes("docker run -d"), out.includes("DIED")]).toEqual([name, fine, !fine]);
  }
});

test("create on a new server takes the marks from the backup when the areas' files are not back yet", () => {
  const dir = join(root, String(made++)); for (const d of ["orca-lab", "backup/lab", "bin"]) mkdirSync(join(dir, d), { recursive: true });
  writeFileSync(join(dir, "image"), "IMAGE=i\n");
  const run = () => Bun.spawnSync(["bash", "-c", `set -eo pipefail; die() { echo "DIED $*"; exit 3; }; timeout() { echo "timeout $1" >&2; [ -z "\${HANGS:-}" ] || return 124; shift; "$@"; }; docker() { :; }; systemctl() { :; }; rpc() { cat >/dev/null; }; login() { echo login; }; load() { :; }; gate() { echo gate; }; new_project() { echo "new $*"; }
    ${take(dir, "marked", "closed", "managed_args", "managed_ok", "create")}\ncreate lab`], { env: { PATH: process.env.PATH!, AREAS: join(dir, "none"), BACKUP_DIR: join(dir, "backup"), IMAGE_FILE: join(dir, "image") } }).stdout.toString();
  expect(run()).toContain("new lab 40\ngate");
  writeFileSync(join(dir, "backup/lab/config"), "PORT=1\nCLOSED=1\n");
  expect(run()).toStartWith("new lab 40 CLOSED=1\nlogin");
  writeFileSync(join(dir, "backup/lab/config"), "PORT=1\nCLOSED=1\nMANAGED=1\n");
  expect(run()).toStartWith("DIED"); expect(run()).not.toContain("new ");
});

/** An area `web` with a worker that is awake and one that sleeps, at night. Notes every call to docker and nft. */
function atNight(state: string, until?: number) {
  const dir = join(root, String(made++)), bin = join(dir, "bin"), log = join(dir, "log"); for (const d of ["bin", "areas", "nights", "orca-web", "orca-web-w1", "orca-web-w2"]) mkdirSync(join(dir, d), { recursive: true });
  for (const p of ["web", "web-w1", "web-w2"]) writeFileSync(join(dir, `orca-${p}/config`), "");
  writeFileSync(join(dir, "orca-web-w2/asleep"), ""); writeFileSync(join(dir, "areas/web.hosts"), "100.64.1.2:22\n"); writeFileSync(join(dir, "hosts.yml"), "owner-login"); writeFileSync(join(dir, "areas/web.git-credentials"), "https://x:one@github.com\nhttps://x:two@git.example.com\n");
  if (state) writeFileSync(join(dir, "nights/web.cut"), state); if (until !== undefined) writeFileSync(join(dir, "nights/web.until"), String(until));
  writeFileSync(join(bin, "docker"), `#!/bin/bash\n[ "$2" != -i ] || in=$(cat)\necho "docker $* <$in>" >> "${log}"\ncase "$*" in "network inspect"*) echo 0123456789abcdef;; "inspect -f "*IPAddress*) echo 172.27.0.9;; "inspect -f"*-gate*) [ -e "${dir}/gate" ] && echo true;; "start "*) touch "${dir}/gate";; "rm -f "*) rm -f "${dir}/gate";; "inspect -f"*) echo true;; "run --rm --network"*) printf '%s' "$SAYS";; esac\n`, { mode: 0o755 });
  writeFileSync(join(bin, "nft"), `#!/bin/bash\ncat >> "${log}"\n`, { mode: 0o755 }); writeFileSync(join(bin, "ip"), "#!/bin/sh\n", { mode: 0o755 }); writeFileSync(join(bin, "timeout"), '#!/bin/sh\nshift; exec "$@"\n', { mode: 0o755 });
  writeFileSync(join(dir, "self"), `#!/bin/bash\necho "self $*" >> "${log}"\n[ "$1 $2" != "login $BROKEN" ]\n`, { mode: 0o755 });
  writeFileSync(join(bin, "socat"), `#!/bin/bash\necho "asked \${4##*/}: $(cat)" >> "${log}"\necho "$HELPER"\n`, { mode: 0o755 });
  // A path for a socket may not be long. Left behind like the one of a service that was killed.
  const requests = mkdtempSync("/tmp/orca-req-"); leftovers.push(requests); mkdirSync(join(requests, "web"));
  for (const n of ["ops", "worker"]) Bun.spawnSync(["python3", "-c", "import socket,sys; socket.socket(socket.AF_UNIX).bind(sys.argv[1])", join(requests, `web/${n}.sock`)]);
  const run = (call: string, env: Record<string, string> = {}) => {
    writeFileSync(log, "");
    const r = Bun.spawnSync(["bash", "-c", `set -eo pipefail; die() { echo "$*"; exit 3; }; load() { N=orca-$1; AREA=web; WORKER_OF=; [ "$1" = web ] || WORKER_OF=web; B=${dir}/$N; IMAGE=i; }; rpc() { :; }
      ${script.match(/^isolate\(\) \{[\s\S]*?^NFT\n\}/m)![0]}
      ${take(dir, "marked", "closed", "projects", "cut_off", "night_over", "awake_of", "night_logout", "cut_mark", "helpers_rest", "night_gate", "night_net", "login").replaceAll("/run/orca-projects", `${dir}/run`)}
      ${script.match(/^NIGHT_NAMES=.*\nGATE_IMAGE=.*$/m)![0]}; flock() { :; }\n${call}`, join(dir, "self")],
      { env: { PATH: `${bin}:${process.env.PATH}`, HOME: dir, AREAS: join(dir, "areas"), NIGHTS: join(dir, "nights"), REQUEST_DIR: requests, GH_HOSTS: join(dir, "hosts.yml"), SAYS: "model\nasked\n", HELPER: "refused: a night shift runs", BROKEN: "", ...env } });
    return { code: r.exitCode, out: r.stdout.toString() + r.stderr.toString(), log: readFileSync(log, "utf8") };
  };
  return { dir, run, mark: () => { try { return readFileSync(join(dir, "nights/web.cut"), "utf8"); } catch { return undefined; } } };
}

test("at night everything an area opens is refused, also what was open already; the one way out is a gate in another network", () => {
  const h = atNight(""), day = h.run("load web; isolate").log; expect(day).not.toContain("ct direction"); expect(day).not.toContain("to_gate"); expect(day).toContain("ip daddr 100.64.1.2 tcp dport 22 accept");
  const r = h.run("night_net web off"); expect([r.out, r.code, h.mark()]).toEqual(["", 0, "off"]);
  const sets = r.log.split("add table inet").slice(1); expect(sets.length).toBe(2); expect(r.log.indexOf("add table")).toBeLessThan(r.log.indexOf("docker create")); // closed before anything else
  for (const s of sets) {
    const chain = s.slice(s.indexOf("chain forward")), no = 'iifname "br-0123456789ab" oifname != "br-0123456789ab" counter reject\n';
    expect(chain.indexOf(no)).toBeGreaterThan(0); expect(chain.indexOf(no)).toBeLessThan(chain.indexOf("ct state established,related")); expect(chain.slice(0, chain.indexOf(no)).match(/accept$/gm)).toHaveLength(1); expect(chain).toContain("ct direction reply ct state established accept"); expect(chain).not.toContain("dport 22 accept"); expect(chain).not.toContain("saddr");
  }
  expect(r.log).toContain("dnat ip to 172.27.0.9:443"); expect(r.log).toMatch(/docker create --name orca-web-gate --network orca-web [\s\S]*docker network connect --gw-priority 100 bridge orca-web-gate/);
  // A service that installs updates without asking anybody has to refuse by itself; asked at every tick, one that restarts is none.
  expect(r.log).toContain("asked ops.sock: night\n"); expect(r.log).not.toContain("worker.sock");
  for (const [HELPER, code] of [["refused: unknown request\nstatus: failed", 3], ["", 3], ["status: ok", 3], ["E connect(, AF=1 ops.sock): Connection refused", 0]] as const) expect([HELPER, h.run("night_net web off", { HELPER }).code]).toEqual([HELPER, code]);
  for (const p of ["web", "web-w1"]) expect(r.log).toMatch(new RegExp(`docker exec orca-${p} .*hosts.yml`)); expect(r.log).not.toContain("orca-web-w2"); // the login leaves everybody who is awake
  expect(h.run("night_net web off").log).not.toContain("docker create"); // the next tick changes nothing
  expect(h.run("night_net web off", { SAYS: "asked\n" }).code).toBe(0); expect(atNight("").run("night_net web off", { SAYS: "asked\n" }).code).toBe(3);
  for (const SAYS of ["model\nhttps://1.1.1.1\nasked\n", "https://github.com\nasked\n", "model\n", ""]) expect([SAYS, h.run("night_net web off", { SAYS }).code]).toEqual([SAYS, 3]);
  writeFileSync(join(h.dir, "areas/web.egress"), "172.30.1.1"); expect(h.run("night_net web off").out).toContain("gate of its own");
});

test("the gate lets through the listed names and the area's own, never GitHub", () => {
  const h = atNight(""), conf = () => readFileSync(join(h.dir, "nights/web.gate.conf"), "utf8"); h.run("night_net web off");
  const names = [...conf().matchAll(/^    (\S+) (\S+):443;$/gm)].map((m) => [m[1], m[2]]); expect(names).toContainEqual(["api.anthropic.com", "api.anthropic.com"]); expect(names.every(([a, b]) => a === b)).toBe(true); expect(conf()).toContain("default blocked;"); expect(conf()).not.toContain("github");
  for (const shared of ["google", "gstatic", "pypi", "pythonhosted"]) expect(conf()).not.toContain(shared); // behind these names a Host header reaches anybody's site
  writeFileSync(join(h.dir, "areas/web.night"), "private\nreach CDN.example.com\n"); expect(h.run("night_net web off").log).toContain("docker create"); expect(conf()).toContain("    cdn.example.com cdn.example.com:443;\n");
  for (const bad of ["github.com", "api.github.com", "raw.githubusercontent.com", "x;y.com", "*.example.com", "localhost"]) { writeFileSync(join(h.dir, "areas/web.night"), `reach ${bad}\n`); expect([bad, h.run("night_net web off").code]).toEqual([bad, 3]); }
});

test("a login at night leaves GitHub out, in the morning everybody gets it back and a failure is tried again", () => {
  const h = atNight("off", Date.now() - 1000), at = h.run("login web-w1").log; expect(at).not.toContain("owner-login"); expect(at).not.toContain("one@github.com"); expect(at).toContain("two@git.example.com");
  expect(h.run("night_net web on", { BROKEN: "web-w1" }).code).toBe(3); expect(h.mark()).toBe("back");
  expect(h.run("load web; isolate").log).not.toContain("ct direction"); // the network is open again
  const day = h.run("login web").log; expect(day).toContain("owner-login"); expect(day).toContain("one@github.com");
  const r = h.run("night_net web on"); expect([r.code, h.mark()]).toEqual([0, undefined]); expect(r.log).toContain("self login web\n"); expect(r.log).toContain("self login web-w1"); expect(h.run("night_net web on").log).toBe("");
  const early = atNight("off", Date.now() + 60_000); expect(early.run("night_net web on").out).toContain("not over"); expect(early.mark()).toBe("off"); // a late call must not open a new night
});

test("the night is over only after the time in root's file; what cannot be read is night", () => {
  for (const [until, is] of [[Date.now() + 60_000, 1], [Date.now() - 60_000, 0], [undefined, 0], [NaN, 1]] as const) expect([until, atNight("off", until).run("night_over web").code]).toEqual([until, is]);
  expect([...["off", "", "x"].map((s) => { const h = atNight("off"); writeFileSync(join(h.dir, "nights/web.cut"), s); return h.run("cut_off web").code; }), atNight("back").run("cut_off web").code, atNight("").run("cut_off web").code]).toEqual([0, 0, 0, 1, 1]);
});

/** The worker `web-w1` of the area `web`, started half an hour ago with `a1` while the area uses `b2` by now. */
function moved() {
  const dir = join(root, String(made++)), log = join(dir, "log"); for (const d of ["nights", "run", "orca-web-w1"]) mkdirSync(join(dir, d), { recursive: true });
  const s = { selected: "b2" as string | null, codex: "c3" as string | null, env: ["CLAUDE_CONFIG_DIR=/logins/claude-profiles/a1/home", "CODEX_LOGIN=/logins/codex-accounts/c3/home"], started: 30, agents: [] as object[] | null, later: undefined as object[] | undefined, git: 1 as number | null, inner: "", areaUp: true, time: "1200", locked: false, setup: false, push: true };
  const ago = (minutes: number) => Date.now() - minutes * 60_000;
  const run = () => {
    const agents = (a: object[] | null) => (a ? JSON.stringify({ result: { agents: a } }) : "");
    writeFileSync(log, ""); writeFileSync(join(dir, "agents"), agents(s.agents)); writeFileSync(join(dir, "later"), agents(s.later ?? s.agents));
    writeFileSync(join(dir, "accounts"), JSON.stringify({ result: { claude: { activeAccountId: s.selected }, codex: { activeAccountId: s.codex } } }));
    writeFileSync(join(dir, "inspect"), JSON.stringify([{ Config: { Env: ["PATH=/bin", ...s.env] }, State: { StartedAt: new Date(ago(s.started)).toISOString().replace("Z", "123456Z") } }]));
    const r = Bun.spawnSync(["bash", "-c", `set -eo pipefail; die() { echo "$*"; exit 3; }; load() { N=orca-$1; AREA=web; WORKER_OF=web; B=${dir}/$N; LOGINS=/l; }; timeout() { shift; "$@"; }; date() { echo ${s.time}; }; notify() { echo "told $*" >> ${log}; ${s.push}; }
      orca_ready() { [ "$N" != orca-web ] || ${s.areaUp}; }; lock() { :; }; flock() { case "$*" in "-n 7") ${!s.setup};; "-n 8") ${!s.locked};; *) exit 9;; esac; }
      docker() { case "$*" in *"account list"*) cat ${dir}/accounts;; inspect*) cat ${dir}/inspect;; *"agent list"*) if [ -e ${dir}/asked ]; then cat ${dir}/later; else cat ${dir}/agents; fi;; *pgrep*) ${s.git === null ? "return 1" : `echo ${s.git}`};; *"docker ps"*) printf '%s' "${s.inner}";; *) exit 9;; esac; }
      up() { touch ${dir}/asked; ${script.match(/^  if \[ "\$\{2:-\}" = resting \].*$/m)![0]}; echo "up $* \${RUN_ARGS[*]}" >> ${log}; }
      ${take(dir, "need_worker", "asleep", "night_over", "night_shift", "early_morning", "worker_logins", "resting", "follow").replaceAll("/run/orca-projects", `${dir}/run`)}\nfollow web-w1`], { env: { PATH: process.env.PATH!, NIGHTS: join(dir, "nights") } });
    rmSync(join(dir, "asked"), { force: true });
    return { code: r.exitCode, out: r.stdout.toString() + r.stderr.toString(), log: readFileSync(log, "utf8") };
  };
  return { dir, s, run, ago };
}

test("a worker at rest starts again when its area has moved to another account", () => {
  const h = moved(), again = { code: 0, log: expect.stringContaining("up web-w1 resting") }, stays = { code: 0, log: "" };
  expect(h.run()).toMatchObject(again); expect(h.run().log).toContain("/claude-profiles/b2/home");
  h.s.agents = [{ state: "done", updatedAt: h.ago(3) }, { state: "idle", updatedAt: h.ago(60) }]; expect(h.run()).toMatchObject(again);
  h.s.selected = "a1"; expect(h.run()).toMatchObject(stays); h.s.codex = "d4"; expect(h.run()).toMatchObject(again);
  // Nobody selected is not another account.
  h.s.codex = null; expect(h.run()).toMatchObject(stays); h.s.selected = null; expect(h.run()).toMatchObject(stays);
});

test("Codex in a worker uses the area's login through a link, in the home that Orca uses too", () => {
  const dir = join(root, String(made++)), home = join(dir, "home"), file = join(home, ".codex/auth.json"); mkdirSync(home, { recursive: true });
  const link = (login: string) => Bun.spawnSync(["bash", "-c", `set -euo pipefail; docker() { while [ "$1" != image ]; do shift; done; shift; "$@"; }; ${take(dir, "link_codex")}\nlink_codex || exit 4`], { env: { PATH: process.env.PATH!, HOME: home, H: home, IMAGE: "image", CODEX_LOGIN: login } }).exitCode;
  const c3 = "/logins/codex-accounts/c3/home", d4 = "/logins/codex-accounts/d4/home";
  expect([link(""), existsSync(join(home, ".codex"))]).toEqual([0, false]);
  for (const login of [c3, c3, d4]) expect([link(login), readlinkSync(file)]).toEqual([0, `${login}/auth.json`]);
  expect(link("")).toBe(0); expect(() => lstatSync(file)).toThrow(); // the area has no Codex account any more
  // What the worker has of its own stays, and is reported when it hides the area's login.
  writeFileSync(file, "own"); expect([link(""), link(c3), readFileSync(file, "utf8")]).toEqual([0, 4, "own"]);
  rmSync(file); symlinkSync("/elsewhere/auth.json", file); expect([link(c3), readlinkSync(file)]).toEqual([4, "/elsewhere/auth.json"]);
  // Any other CODEX_HOME than the image's makes Orca copy the login. The old containers must be gone before the link changes.
  expect(script).not.toMatch(/-e "?CODEX_HOME=/);
  expect(take(dir, "up")).toMatch(/\n  remove "\$N-docker" "\$N" "\$N-net"\n[\s\S]*\n  if \[ -z "\$WORKER_OF" \] \|\| link_codex; [\s\S]*\n  docker run -d/);
});

test("a worker with a Codex login of its own is reported once, not at every start", () => {
  const dir = join(root, String(made++)); mkdirSync(dir);
  const start = (links: boolean, push = true) => Bun.spawnSync(["bash", "-c", `set -eo pipefail; WORKER_OF=web; AREA=web; link_codex() { ${links}; }; notify() { echo told; ${push}; }; part() { ${script.match(/^  if \[ -z "\$WORKER_OF" \] \|\| link_codex[\s\S]*?; fi$/m)![0].replaceAll("/run/orca-projects", dir)}\n}; part web-w1; echo up`]).stdout.toString();
  // A message that did not get through is tried again; once the link works, the next failure is news.
  expect([start(false, false), start(false), start(false), start(true), start(false)]).toEqual(["told\nup\n", "told\nup\n", "up\n", "up\n", "told\nup\n"]);
});

test("a worker started before CODEX_LOGIN, with the login as CODEX_HOME, starts again", () => {
  const h = moved(); h.s.selected = "a1"; h.s.env[1] = "CODEX_HOME=/logins/codex-accounts/c3/home";
  const { log } = h.run(); expect(log).toContain("up web-w1 resting"); expect(log).toContain("CODEX_LOGIN=/logins/codex-accounts/c3/home"); expect(log).not.toContain("CODEX_HOME=");
});

test("a worker is left alone while anybody works in it, at night, and right after a start", () => {
  const cases: Record<string, (h: ReturnType<typeof moved>) => void> = {
    works: (h) => { h.s.agents = [{ state: "working", updatedAt: h.ago(60) }]; }, asks: (h) => { h.s.agents = [{ state: "waiting", updatedAt: h.ago(60) }]; }, "asks too": (h) => { h.s.agents = [{ state: "blocked", updatedAt: h.ago(60) }]; },
    "just finished": (h) => { h.s.agents = [{ state: "done", updatedAt: h.ago(1) }]; }, "no time given": (h) => { h.s.agents = [{ state: "done" }]; }, "no answer": (h) => { h.s.agents = null; },
    // A new worker clones its repository without any agent; 1 of docker itself says nothing.
    "git runs": (h) => { h.s.git = 0; }, "pgrep fails": (h) => { h.s.git = 2; }, "docker fails": (h) => { h.s.git = null; }, "being made or woken": (h) => { h.s.setup = true; },
    "begins meanwhile": (h) => { h.s.later = [{ state: "working", updatedAt: h.ago(0) }]; }, "being started": (h) => { h.s.locked = true; }, "area down": (h) => { h.s.areaUp = false; },
    "started now": (h) => { h.s.started = 9; }, backups: (h) => { h.s.time = "0155"; }, updates: (h) => { h.s.time = "0459"; },
    sleeps: (h) => writeFileSync(join(h.dir, "orca-web-w1/asleep"), ""), "night shift": (h) => writeFileSync(join(h.dir, "nights/web.until"), String(h.ago(-60))), "cut off": (h) => writeFileSync(join(h.dir, "nights/web.cut"), "back"),
  };
  for (const [name, set] of Object.entries(cases)) { const h = moved(); set(h); const r = h.run(); expect([name, r.code, r.log]).toEqual([name, 0, ""]); }
  const h = moved(); h.s.time = "0500"; expect(h.run().log).toContain("up ");
});

test("containers in a worker keep it on its account, the owner hears of it once per change", () => {
  const h = moved(); h.s.inner = "4f2a\n";
  expect(h.run().log).toMatch(/^told web-w1: .*containers run in it.*\n$/); expect(h.run().log).toBe("");
  h.s.selected = "e5"; expect(h.run().log).toContain("told "); h.s.selected = "a1"; expect(h.run().log).toBe(""); h.s.selected = "e5"; expect(h.run().log).toContain("told "); h.s.inner = ""; expect(h.run().log).toContain("up ");
  const lost = moved(); lost.s.inner = "4f2a\n"; lost.s.push = false; lost.run(); lost.s.push = true; expect(lost.run().log).toContain("told "); // a push that failed is tried again
});

test("new and wake hold the lock of the area's workers, which follow does not wait for, until the worker is set up", () => {
  const body = (n: string) => take(root, n);
  expect(body("worker")).toMatch(/exec 7> "\/run\/orca-projects\/\$N\.workers"; flock 7\n[\s\S]*worker-setup "\$w" 7>&-[\s\S]*is ready/); expect(body("wake")).toMatch(/exec 7> .*\.workers"; flock 7\n[\s\S]*systemctl enable[\s\S]*login/);
  for (const n of ["worker", "wake"]) expect(body(n)).not.toMatch(/flock -u 7|exec 7>&-/);
  expect(body("follow")).toMatch(/orca-\$AREA\.workers"; flock -n 7 \|\| return 0\n  resting/);
});

test("check has every worker follow its area, starts one again that a failure took down, and tells the owner only when it lasts", () => {
  const dir = join(root, String(made++)), log = join(dir, "log"), self = join(dir, "self"); for (const d of ["run", "orca-web", "orca-web-w1"]) mkdirSync(join(dir, d), { recursive: true });
  for (const p of ["web", "web-w1"]) writeFileSync(join(dir, `orca-${p}/config`), "");
  const run = (o: { fails?: boolean; containers?: string; active?: boolean; push?: boolean; trouble?: string; ps?: number } = {}) => {
    writeFileSync(log, ""); writeFileSync(self, `#!/bin/sh\necho "self $*" >> ${log}\nexit ${o.fails ? 1 : 0}\n`, { mode: 0o755 });
    const r = Bun.spawnSync(["bash", "-c", `set -eo pipefail; load() { N=orca-$1; B=${dir}/$N; AREA=web; WORKER_OF=; [ "$1" = web ] || WORKER_OF=web; }; lock() { :; }; flock() { echo "flock $*" >> ${log}; }; nft() { :; }; paste() { cat; }; timeout() { shift; "$@"; }; problems() { printf '%s' "${o.trouble ?? ""}"; }
      docker() { [ "$1" = ps ] || return 9; printf '%s' "${o.containers ?? "4f2a"}"; return ${o.ps ?? 0}; }; systemctl() { case "$1" in is-active) ${o.active ?? true};; *) echo "systemctl $*" >> ${log};; esac; }; notify() { echo "told $*" >> ${log}; ${o.push ?? true}; }
      ${take(dir, "projects", "follow_failed", "check").replaceAll("/run/orca-projects", `${dir}/run`)}\ncheck`, self], { env: { PATH: process.env.PATH!, NIGHTS: join(dir, "nights") } });
    expect([r.exitCode, r.stderr.toString()]).toEqual([0, ""]); return readFileSync(log, "utf8");
  };
  const fine = run(); expect(fine.match(/^self .*$/gm)).toEqual(["self follow web-w1"]); expect(fine).toContain("flock -u 8\nself follow"); expect(run({ trouble: "down" })).not.toContain("follow");
  const full = "disk data is over 85 % full"; // alone it does not hold the worker back, and is reported as before
  const filled = run({ trouble: full }); expect(filled).toContain("self follow web-w1"); expect(filled).toContain(`told web-w1: ${full}`);
  for (const t of ["Orca does not answer", "Docker does not answer", "disk data is not mounted"]) expect([t, run({ trouble: `${t}\n${full}` })]).toEqual([t, expect.not.stringContaining("follow")]); run();
  expect(run({ fails: true })).not.toMatch(/cannot|restart/); // its containers run, somebody may work there
  const again = "systemctl restart --no-block orca@web-w1.service";
  expect(run({ fails: true, containers: "" })).toContain(again);
  expect(run({ fails: true, containers: "", active: false })).not.toContain(again); expect(run({ fails: true, containers: "", ps: 1 })).not.toContain(again);
  for (let i = 5; i < 10; i++) expect([i, run({ fails: true })]).toEqual([i, expect.not.stringContaining("told web-w1: it cannot")]);
  expect(run({ fails: true, push: false })).toContain("told web-w1: it cannot"); expect(run({ fails: true })).toContain("told web-w1: it cannot"); expect(run({ fails: true })).not.toContain("told web-w1");
});
