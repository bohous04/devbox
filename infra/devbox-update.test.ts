import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, writeFileSync, mkdirSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { ciVerdict, planFor, update, type CiState, type DeployState, type Deps, type Proc } from "./devbox-update";

const sh = (cmd: string[], cwd?: string): Proc => {
  const r = Bun.spawnSync(cmd, { cwd, stdout: "pipe", stderr: "pipe", env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com" } });
  return { code: r.exitCode ?? 1, stdout: r.stdout.toString(), stderr: r.stderr.toString() };
};

/** origin (bare) + a "server" clone on main, and a helper to push a new commit to origin. */
function fixture() {
  const root = mkdtempSync(join(tmpdir(), "devbox-update-"));
  const origin = join(root, "origin.git"), work = join(root, "work"), server = join(root, "server");
  sh(["git", "init", "-q", "--bare", "-b", "main", origin]);
  sh(["git", "clone", "-q", origin, work]);
  writeFileSync(join(work, "README.md"), "v1\n");
  writeFileSync(join(work, ".bun-version"), "1.4.2\n");
  sh(["git", "add", "-A"], work); sh(["git", "commit", "-q", "-m", "v1"], work); sh(["git", "push", "-q", "origin", "HEAD:main"], work);
  sh(["git", "clone", "-q", "-b", "main", origin, server]);
  /** null deletes the file. */
  const push = (files: Record<string, string | null>) => {
    for (const [f, c] of Object.entries(files)) {
      if (c === null) { rmSync(join(work, f)); continue; }
      mkdirSync(join(work, f, ".."), { recursive: true }); writeFileSync(join(work, f), c);
    }
    sh(["git", "add", "-A"], work); sh(["git", "commit", "-q", "-m", "change"], work); sh(["git", "push", "-q", "origin", "HEAD:main"], work);
    return sh(["git", "rev-parse", "HEAD"], work).stdout.trim();
  };
  const head = () => sh(["git", "rev-parse", "HEAD"], server).stdout.trim();
  return { server, push, head };
}

// A real directory: the updater unpacks a new Bun next to the installed one. The binary itself is never touched,
// since `run` is faked.
const BUN = join(mkdtempSync(join(tmpdir(), "devbox-update-bin-")), "bun");
const RELEASE = "https://github.com/oven-sh/bun/releases/download/bun-v1.4.2";
const sha256 = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");
/** The two release files the updater downloads; `hash` is what SHASUMS256.txt claims for the zip. */
function release(zip = new TextEncoder().encode("bun 1.4.2 zip"), hash = sha256(zip), asset = "bun-linux-x64"): Record<string, Uint8Array> {
  const sums = `${"0".repeat(64)}  ${asset}-baseline.zip\n${hash}  ${asset}.zip\n`;
  return { [`${RELEASE}/${asset}.zip`]: zip, [`${RELEASE}/SHASUMS256.txt`]: new TextEncoder().encode(sums) };
}

/** Real git; bun/docker/systemctl/timedatectl are recorded and succeed unless told otherwise. The installed Bun
 *  (BUN) reports `bunVersion` (default: the pinned 1.4.2) and a downloaded one reports 1.4.2; `--version` calls
 *  are not recorded. Downloads come only from `release`. */
function deps(over: Partial<Deps> & { ci?: CiState; healthyCommit?: () => string | null; fail?: RegExp; backups?: string[]; onBackupLook?: () => void;
  bunVersion?: string; release?: Record<string, Uint8Array> } = {}) {
  const calls: string[] = [], notes: string[] = [], states: DeployState[] = [], downloads: string[] = [];
  const d: Deps = {
    run: async (cmd, opts) => {
      if (cmd[0] === "git") return sh(cmd, opts?.cwd);
      if (cmd[0].endsWith("/bun") && cmd[1] === "--version") return { code: 0, stdout: `${cmd[0] === BUN ? over.bunVersion ?? "1.4.2" : "1.4.2"}\n`, stderr: "" };
      const line = cmd.join(" ");
      calls.push(line);
      if (over.fail?.test(line)) return { code: 1, stdout: "", stderr: "boom" };
      // One entry of `backups` per look (the running end-backup units), then none.
      if (cmd[0] === "systemctl" && cmd[1] === "list-units") { over.onBackupLook?.(); return { code: 0, stdout: over.backups?.shift() ?? "", stderr: "" }; }
      if (cmd[0] === "docker" && cmd[1] === "run") return { code: 0, stdout: "2.1.316 (Claude Code)\n", stderr: "" };
      if (cmd[0] === "timedatectl") return { code: 0, stdout: "Europe/Prague\n", stderr: "" };
      return { code: 0, stdout: "", stderr: "" };
    },
    ciState: async () => over.ci ?? "success",
    health: async () => ({ ok: true, commit: over.healthyCommit ? over.healthyCommit() : null }),
    notify: async (m) => { notes.push(m); },
    log: () => {},
    sleep: async () => {},
    writeState: (s) => { states.push(s); },
    download: async (url) => {
      downloads.push(url);
      const body = over.release?.[url];
      if (!body) throw new Error(`unexpected download ${url}`);
      return body;
    },
    ...over,
  };
  return { d, calls, notes, states, downloads };
}
const cfg = (repoDir: string) => ({ repoDir, branch: "main", image: "devbox:latest", healthTimeoutMs: 50, endsWaitMs: 50, bunPath: BUN, hostArch: "linux-x64" });

test("planFor rebuilds only what changed", () => {
  expect(planFor(["dashboard/src/App.tsx"])).toMatchObject({ dashboard: true, image: false, restart: false, install: false });
  expect(planFor(["devd/src/api.ts"])).toMatchObject({ restart: true, dashboard: false, image: false });
  expect(planFor(["shared/usage.ts"])).toMatchObject({ restart: true, dashboard: true });
  expect(planFor(["image/Dockerfile"])).toMatchObject({ image: true, restart: false });
  expect(planFor(["bun.lock"])).toMatchObject({ install: true, restart: true });
  expect(planFor([".bun-version"])).toMatchObject({ restart: true, install: false, dashboard: false, image: false });
  expect(planFor(["infra/setup.sh", "infra/devd-watch.test.ts", "infra/README.md"]).infra).toEqual(["infra/setup.sh"]);
});

test("nothing new on main: no work at all", async () => {
  const f = fixture(); const t = deps();
  expect(await update(t.d, cfg(f.server))).toEqual({ kind: "up-to-date" });
  expect(t.calls).toEqual([]);
});

test("waits while CI on the new commit is pending or failed", async () => {
  const f = fixture(); const before = f.head(); f.push({ "devd/src/a.ts": "x" });
  for (const ci of ["pending", "failure", "none"] as const) {
    const t = deps({ ci });
    expect((await update(t.d, cfg(f.server))).kind).toBe("waiting-for-ci");
    expect(f.head()).toBe(before);
    expect(t.calls).toEqual([]);
  }
});

test("a dashboard-only change rebuilds the dashboard and does not restart devd", async () => {
  const f = fixture(); const target = f.push({ "dashboard/src/x.ts": "x" }); const t = deps();
  const r = await update(t.d, cfg(f.server));
  expect(r.kind).toBe("deployed");
  expect(f.head()).toBe(target);
  expect(t.calls).toEqual(["bun run build:dashboard"]);
  expect(t.states.at(-1)).toMatchObject({ commit: target, restarted: false });
  // The installed Bun already is the pinned one: nothing is downloaded.
  expect(t.downloads).toEqual([]);
});

test("a devd change restarts devd and requires the new commit in /api/health", async () => {
  const f = fixture(); const target = f.push({ "devd/src/api.ts": "x" });
  const t = deps({ healthyCommit: () => f.head() });
  expect((await update(t.d, cfg(f.server))).kind).toBe("deployed");
  expect(t.calls).toContain("systemctl restart devd");
  expect(t.states.at(-1)).toMatchObject({ commit: target, restarted: true });
  expect(t.notes.some((n) => n.includes("restarts now"))).toBe(true);
});

// 2026-11-23: a deploy restarted devd under four ends' backups and killed them (prepare-end ran in devd's cgroup).
// Backups now run in their own units and survive a restart, but the rest of the end is then only resumed: a deploy
// waits a short while for them. Before the merge (review of #145): a run killed while waiting has changed nothing,
// and the new dashboard is not served against the old devd meanwhile.
const unit = (id: string) => `devbox-storage-end-${id}.service loaded activating start /usr/local/bin/devbox-storage prepare-end dev-x\n`;
test("a deploy that restarts devd first waits for running end backups, before it merges anything", async () => {
  const f = fixture(); const before = f.head(); f.push({ "devd/src/api.ts": "x" });
  const log: string[] = [], headsWhileWaiting: string[] = [];
  const t = deps({ healthyCommit: () => f.head(), backups: [unit("aaaaaaaaaaaa") + unit("bbbbbbbbbbbb"), unit("bbbbbbbbbbbb")],
    log: (l) => log.push(l), onBackupLook: () => headsWhileWaiting.push(f.head()) });
  expect((await update(t.d, cfg(f.server))).kind).toBe("deployed");
  expect(headsWhileWaiting).toEqual([before, before, before]);
  expect(t.calls.filter((c) => c.includes("list-units")).length).toBe(3);
  expect(log.filter((l) => l.startsWith("waiting"))).toEqual([
    "waiting for 2 end backups before deploying: devbox-storage-end-aaaaaaaaaaaa.service, devbox-storage-end-bbbbbbbbbbbb.service",
    "waiting for 1 end backup before deploying: devbox-storage-end-bbbbbbbbbbbb.service"]);
});

test("a deploy that does not restart devd does not wait for end backups", async () => {
  const f = fixture(); f.push({ "dashboard/src/x.ts": "x" });
  const t = deps({ backups: [unit("aaaaaaaaaaaa")] });
  expect((await update(t.d, cfg(f.server))).kind).toBe("deployed");
  expect(t.calls.some((c) => c.includes("list-units"))).toBe(false);
});

test("the wait for end backups is bounded: past it the deploy goes on and says how many were still running", async () => {
  const f = fixture(); f.push({ "devd/src/api.ts": "x" });
  const t = deps({ healthyCommit: () => f.head(), backups: Array(10_000).fill(unit("aaaaaaaaaaaa")), sleep: () => Bun.sleep(1) });
  expect((await update(t.d, cfg(f.server))).kind).toBe("deployed");
  expect(t.calls).toContain("systemctl restart devd");
  expect(t.notes.some((n) => n.includes("1 end backup still running (devbox-storage-end-aaaaaaaaaaaa.service)"))).toBe(true);
});

test("unhealthy after restart: rolls back to the previous commit and restarts again", async () => {
  const f = fixture(); const before = f.head(); f.push({ "devd/src/api.ts": "x", "image/Dockerfile": "FROM x" });
  // The old commit comes up healthy, the new one never does.
  const t = deps({ healthyCommit: () => (f.head() === before ? before : null) });
  const r = await update(t.d, cfg(f.server));
  expect(r.kind).toBe("rolled-back");
  expect(f.head()).toBe(before);
  expect(t.calls.filter((c) => c === "systemctl restart devd")).toHaveLength(2);
  // The image this run built is replaced by the one it moved aside.
  expect(t.calls).toContain("docker tag devbox:latest devbox:previous");
  expect(t.calls.at(-2)).toBe("docker tag devbox:previous devbox:latest");
  expect(t.states.at(-1)).toMatchObject({ commit: before, rolledBack: true });
});

test("a failed build reverts the code before anything restarts", async () => {
  const f = fixture(); const before = f.head(); f.push({ "dashboard/src/x.ts": "x", "devd/src/a.ts": "y" });
  const t = deps({ fail: /build:dashboard/ });
  const r = await update(t.d, cfg(f.server));
  expect(r.kind).toBe("rolled-back");
  expect(f.head()).toBe(before);
  expect(t.calls).not.toContain("systemctl restart devd");
  // No image was moved aside in this run, so no older :previous is put back.
  expect(t.calls.some((c) => c.startsWith("docker tag"))).toBe(false);
});

test("never deploys over local changes, another branch or diverged history", async () => {
  const dirty = fixture(); dirty.push({ "devd/src/a.ts": "x" });
  writeFileSync(join(dirty.server, "README.md"), "edited on the server\n");
  let t = deps();
  expect(await update(t.d, cfg(dirty.server))).toMatchObject({ kind: "blocked" });
  expect(t.notes[0]).toContain("local changes");

  const other = fixture(); other.push({ "devd/src/a.ts": "x" });
  sh(["git", "checkout", "-q", "-b", "experiment"], other.server);
  t = deps();
  expect(await update(t.d, cfg(other.server))).toMatchObject({ kind: "blocked" });
  expect(t.notes[0]).toContain('"experiment"');

  const diverged = fixture(); diverged.push({ "devd/src/a.ts": "x" });
  writeFileSync(join(diverged.server, "local.txt"), "x");
  sh(["git", "add", "-A"], diverged.server);
  sh(["git", "-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-q", "-m", "local"], diverged.server);
  t = deps();
  expect(await update(t.d, cfg(diverged.server))).toMatchObject({ kind: "blocked" });
  expect(t.notes[0]).toContain("not on main");
});

test("an image change pins the Claude Code version of the running image", async () => {
  const f = fixture(); f.push({ "image/Dockerfile": "FROM y" }); const t = deps();
  expect((await update(t.d, cfg(f.server))).kind).toBe("deployed");
  expect(t.calls.find((c) => c.startsWith("docker build"))).toContain("CC_VERSION=2.1.316");
  expect(t.calls.find((c) => c.startsWith("docker build"))).toContain("TZ=Europe/Prague");
});

test("infra changes are reported, not applied", async () => {
  const f = fixture(); f.push({ "infra/setup.sh": "#!/bin/sh" }); const t = deps();
  expect((await update(t.d, cfg(f.server))).kind).toBe("deployed");
  expect(t.notes.some((n) => n.includes("infra changed (infra/setup.sh)"))).toBe(true);
  expect(t.calls).toEqual([]);
});

test("ciVerdict leaves Dependabot's update jobs out of the CI verdict", () => {
  const ok = { name: "test", status: "completed", conclusion: "success" };
  const dependabot = { name: "Dependabot", status: "completed", conclusion: "failure" };
  expect(ciVerdict([ok, dependabot])).toBe("success");
  expect(ciVerdict([ok, { ...dependabot, status: "in_progress", conclusion: null }])).toBe("success");
  expect(ciVerdict([dependabot])).toBe("none");
  expect(ciVerdict([ok, { name: "secrets", status: "completed", conclusion: "failure" }])).toBe("failure");
  expect(ciVerdict([ok, { name: "privacy", status: "queued", conclusion: null }])).toBe("pending");
});

// DEVBOX-357: production ran a hand-installed Bun 1.3.14 for months while CI tested 1.4.2, and a 1.3.14 SQLite bug
// broke ending Mac sessions in production only. The deploy now keeps the Bun that runs devd at .bun-version.
const installSteps = (calls: string[]) => calls.filter((c) => /^(unzip|cp|install|mv) /.test(c));

test("a Bun that differs from .bun-version is replaced by the pinned release and devd restarts, even with no devd change", async () => {
  const f = fixture(); const target = f.push({ "dashboard/src/x.ts": "x" });
  const t = deps({ bunVersion: "1.3.14", release: release(), healthyCommit: () => f.head() });
  const r = await update(t.d, cfg(f.server));
  expect(r).toMatchObject({ kind: "deployed", plan: { restart: true, bun: { from: "1.3.14", to: "1.4.2" } } });
  expect(t.downloads.sort()).toEqual([`${RELEASE}/SHASUMS256.txt`, `${RELEASE}/bun-linux-x64.zip`]);
  const steps = installSteps(t.calls);
  // Unpacked next to the installed Bun (same filesystem as the rename), not in /tmp.
  const tmp = steps[0].match(/^unzip -q (\S+)\/bun-linux-x64\.zip -d (\S+)$/);
  expect(tmp?.[1]).toBe(tmp?.[2]);
  expect(dirname(tmp![1])).toBe(dirname(BUN));
  expect(steps.slice(1)).toEqual([
    `cp -p ${BUN} ${BUN}-1.3.14.bak`,
    `install -m 0755 ${tmp![1]}/bun-linux-x64/bun ${BUN}.new`,
    `mv -f ${BUN}.new ${BUN}`,
  ]);
  // The new Bun is in place before anything is built with it, and devd restarts onto it.
  expect(t.calls.indexOf(`mv -f ${BUN}.new ${BUN}`)).toBeLessThan(t.calls.indexOf("bun run build:dashboard"));
  expect(t.calls.at(-1)).toBe("systemctl restart devd");
  expect(t.states.at(-1)).toMatchObject({ commit: target, restarted: true });
});

test("temp dirs a killed Bun install left behind are removed and logged; unrelated entries stay", async () => {
  const binDir = dirname(BUN);
  const stale = join(binDir, ".devbox-bun-old"), otherDir = join(binDir, "other-dir"), otherFile = join(binDir, ".devbox-bun-file");
  mkdirSync(join(stale, "bun-linux-x64"), { recursive: true });
  mkdirSync(otherDir);
  writeFileSync(otherFile, "x");
  try {
    const f = fixture(); f.push({ "dashboard/src/x.ts": "x" });
    const log: string[] = [];
    const t = deps({ bunVersion: "1.3.14", release: release(), healthyCommit: () => f.head(), log: (l) => log.push(l) });
    expect(await update(t.d, cfg(f.server))).toMatchObject({ kind: "deployed" });
    expect(existsSync(stale)).toBe(false);
    expect(log.filter((l) => l.includes(stale))).toHaveLength(1);
    expect(existsSync(otherDir)).toBe(true);
    expect(existsSync(otherFile)).toBe(true);
  } finally {
    rmSync(otherDir, { recursive: true, force: true }); rmSync(otherFile, { force: true });
  }
});

test("a Bun release whose zip does not match SHASUMS256.txt is refused: old Bun and old commit stay, nothing restarts", async () => {
  const f = fixture(); const before = f.head(); f.push({ "dashboard/src/x.ts": "x" });
  const t = deps({ bunVersion: "1.3.14", release: release(undefined, "f".repeat(64)) });
  const r = await update(t.d, cfg(f.server));
  expect(r).toMatchObject({ kind: "rolled-back" });
  expect((r as { reason: string }).reason).toContain("sha256");
  expect(f.head()).toBe(before);
  expect(installSteps(t.calls)).toEqual([]);
  expect(t.calls).not.toContain("systemctl restart devd");
  expect(t.notes.some((n) => n.includes("failed and was reverted") && n.includes("sha256"))).toBe(true);
});

test("a downloaded Bun that does not report the pinned version is not installed", async () => {
  const f = fixture(); const before = f.head(); f.push({ ".bun-version": "1.4.3\n" });
  // The release URL is 1.4.3's; the fake binary in it reports 1.4.2.
  const r143 = Object.fromEntries(Object.entries(release()).map(([u, b]) => [u.replace("bun-v1.4.2", "bun-v1.4.3"), b]));
  const t = deps({ release: r143 });
  const r = await update(t.d, cfg(f.server));
  expect(r).toMatchObject({ kind: "rolled-back" });
  expect((r as { reason: string }).reason).toContain('reports "1.4.2", not 1.4.3');
  expect(f.head()).toBe(before);
  expect(installSteps(t.calls).filter((c) => !c.startsWith("unzip"))).toEqual([]);
});

test("an arm64 host gets the aarch64 build of the pinned release", async () => {
  const f = fixture(); f.push({ "dashboard/src/x.ts": "x" });
  const t = deps({ bunVersion: "1.3.14", release: release(undefined, undefined, "bun-linux-aarch64"), healthyCommit: () => f.head() });
  expect((await update(t.d, { ...cfg(f.server), hostArch: "linux-arm64" })).kind).toBe("deployed");
  expect(t.downloads.sort()).toEqual([`${RELEASE}/SHASUMS256.txt`, `${RELEASE}/bun-linux-aarch64.zip`]);
  expect(t.calls.some((c) => /^install -m 0755 \S+\/bun-linux-aarch64\/bun /.test(c))).toBe(true);
});

test("a host with no known Bun build fails the deploy before downloading anything", async () => {
  const f = fixture(); const before = f.head(); f.push({ "dashboard/src/x.ts": "x" });
  const t = deps({ bunVersion: "1.3.14", release: release() });
  const r = await update(t.d, { ...cfg(f.server), hostArch: "linux-ia32" });
  expect(r).toMatchObject({ kind: "rolled-back" });
  expect((r as { reason: string }).reason).toContain("no Bun build is known for linux-ia32");
  expect(f.head()).toBe(before);
  expect(t.downloads).toEqual([]);
});

test("a build that fails after Bun was replaced puts the previous Bun back before the old code is rebuilt, and devd never restarts", async () => {
  const f = fixture(); const before = f.head(); f.push({ "dashboard/src/x.ts": "x" });
  const t = deps({ bunVersion: "1.3.14", release: release(), fail: /build:dashboard/ });
  expect((await update(t.d, cfg(f.server))).kind).toBe("rolled-back");
  expect(f.head()).toBe(before);
  const builds = t.calls.flatMap((c, i) => (c === "bun run build:dashboard" ? [i] : []));
  expect(builds).toHaveLength(2);
  const back = t.calls.indexOf(`install -m 0755 ${BUN}-1.3.14.bak ${BUN}.new`);
  expect(back).toBeGreaterThan(builds[0]);
  expect(t.calls[back + 1]).toBe(`mv -f ${BUN}.new ${BUN}`);
  expect(back + 1).toBeLessThan(builds[1]);
  expect(t.calls).not.toContain("systemctl restart devd");
});

test("Bun drift with nothing new on main is only reported: no install, no restart", async () => {
  const f = fixture(); const t = deps({ bunVersion: "1.3.14", release: release() });
  expect(await update(t.d, cfg(f.server))).toEqual({ kind: "up-to-date" });
  expect(t.calls).toEqual([]);
  expect(t.downloads).toEqual([]);
  expect(t.notes).toHaveLength(1);
  expect(t.notes[0]).toContain("devd runs Bun 1.3.14 but .bun-version pins 1.4.2");
  expect(t.notes[0]).toContain("next deploy");
});

test("an unreadable installed Bun version fails the deploy loudly", async () => {
  const f = fixture(); const before = f.head(); f.push({ "devd/src/a.ts": "x" });
  const t = deps({ bunVersion: "error: ../../etc" });
  const r = await update(t.d, cfg(f.server));
  expect(r).toMatchObject({ kind: "failed" });
  expect((r as { reason: string }).reason).toContain('"error: ../../etc"');
  expect(f.head()).toBe(before);
  expect(t.calls).toEqual([]);
  expect(t.notes.some((n) => n.includes("could not read the installed Bun version"))).toBe(true);
});

test("rolling back after an unhealthy restart also puts the previous Bun back before devd restarts again", async () => {
  const f = fixture(); const before = f.head(); f.push({ "devd/src/api.ts": "x" });
  const t = deps({ bunVersion: "1.3.14", release: release(), healthyCommit: () => (f.head() === before ? before : null) });
  expect((await update(t.d, cfg(f.server))).kind).toBe("rolled-back");
  expect(f.head()).toBe(before);
  const restarts = t.calls.flatMap((c, i) => (c === "systemctl restart devd" ? [i] : []));
  expect(restarts).toHaveLength(2);
  const back = t.calls.indexOf(`install -m 0755 ${BUN}-1.3.14.bak ${BUN}.new`);
  expect(back).toBeGreaterThan(restarts[0]);
  expect(t.calls[back + 1]).toBe(`mv -f ${BUN}.new ${BUN}`);
  expect(back).toBeLessThan(restarts[1]);
});

test("a target commit without a valid .bun-version is not deployed", async () => {
  for (const content of [null, "latest\n"]) {
    const f = fixture(); const before = f.head(); f.push({ ".bun-version": content, "devd/src/a.ts": "x" });
    const t = deps();
    const r = await update(t.d, cfg(f.server));
    expect(r).toMatchObject({ kind: "failed" });
    expect((r as { reason: string }).reason).toContain(".bun-version");
    expect(f.head()).toBe(before);
    expect(t.calls).toEqual([]);
    expect(t.notes.some((n) => n.includes(".bun-version"))).toBe(true);
  }
});
