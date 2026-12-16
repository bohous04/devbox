#!/usr/bin/env bun
// devbox-update — deploys exactly what is on origin/main, and only once CI passed on it.
//
// Run by devbox-update.timer every day at 14:00 or by hand
// (`devbox-update`). It never deploys another branch and never touches a checkout with local
// changes: those runs stop and notify instead, so "deployed something that is not main"
// cannot happen. Steps:
//
//   1. fetch origin/main; nothing new → done
//   2. refuse a dirty tree, another branch or diverged history (notify)
//   3. wait until every CI check on the new commit succeeded
//   4. fast-forward; when the Bun that runs devd is not the one in .bun-version, install the
//      pinned release (checksum-verified); then rebuild only what changed: dependencies,
//      dashboard, session image
//   5. restart devd only if devd/ or shared/ changed or Bun was replaced, then require
//      /api/health to report the new commit; otherwise roll back to the previous commit (and
//      Bun) and restart again
//
// Changes under infra/ (systemd units, setup.sh, storage guard) are not applied
// automatically: the run notifies that they need a review and `setup.sh`.
//
// Notifications go through devd /api/notify before a restart and through Pushover
// (/etc/devd/watch.env, like devd-watch) after it, because a restart locks the vault.

import { createHash } from "node:crypto";
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

export interface Proc { code: number; stdout: string; stderr: string }
export type Run = (cmd: string[], opts?: { cwd?: string; timeoutMs?: number }) => Promise<Proc>;
export type CiState = "success" | "pending" | "failure" | "none";

export interface Deps {
  run: Run;
  ciState: (sha: string) => Promise<CiState>;
  health: () => Promise<{ ok: boolean; commit: string | null } | null>;
  notify: (message: string, opts?: { afterRestart?: boolean }) => Promise<void>;
  log: (line: string) => void;
  sleep: (ms: number) => Promise<void>;
  writeState: (state: DeployState) => void;
  download: (url: string) => Promise<Uint8Array>;
}

export interface Config {
  repoDir: string;
  branch: string;          // always "main" in production; tests may override
  image: string;           // devbox:latest
  healthTimeoutMs: number;
  endsWaitMs: number;      // how long a deploy that restarts devd waits for running end backups
  bunPath: string;         // the Bun binary devd.service runs
  hostArch: string;        // `${process.platform}-${process.arch}`; picks the Bun build (BUN_BUILDS)
}

export interface DeployState { commit: string; previous: string | null; at: string; restarted: boolean; rolledBack?: boolean }

export interface Plan {
  install: boolean; dashboard: boolean; image: boolean; restart: boolean; infra: string[];
  /** Set by update() when the installed Bun is not the one .bun-version pins. */
  bun?: { from: string; to: string };
}

/** What a set of changed paths requires. Pure, so it is easy to test. */
export function planFor(changed: string[]): Plan {
  const any = (re: RegExp) => changed.some((f) => re.test(f));
  return {
    install: any(/(^|\/)(package\.json|bun\.lock)$/),
    dashboard: any(/^(dashboard|shared)\//),
    image: any(/^image\//),
    // .bun-version: a devd started before Bun was replaced by hand still runs the old one.
    restart: any(/^(devd|shared)\//) || any(/(^|\/)(package\.json|bun\.lock)$/) || changed.includes(".bun-version"),
    infra: changed.filter((f) => f.startsWith("infra/") && !/(\.test\.ts|\.md)$/.test(f) && !/(^|\/)test[-_]/.test(f)),
  };
}

export type Outcome =
  | { kind: "up-to-date" }
  | { kind: "blocked"; reason: string }
  | { kind: "waiting-for-ci"; commit: string; ci: CiState }
  | { kind: "deployed"; commit: string; previous: string; plan: Plan }
  | { kind: "rolled-back"; commit: string; previous: string; reason: string }
  | { kind: "failed"; reason: string };

const short = (sha: string) => sha.slice(0, 7);

export async function update(d: Deps, cfg: Config): Promise<Outcome> {
  const git = (...args: string[]) => d.run(["git", "-C", cfg.repoDir, ...args]);
  const out = async (...args: string[]) => {
    const r = await git(...args);
    if (r.code !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr.trim() || `exit ${r.code}`}`);
    return r.stdout.trim();
  };

  const fetched = await git("fetch", "--quiet", "origin", cfg.branch);
  if (fetched.code !== 0) return { kind: "failed", reason: `git fetch failed: ${fetched.stderr.trim()}` };
  const head = await out("rev-parse", "HEAD");
  const target = await out("rev-parse", `origin/${cfg.branch}`);
  if (head === target) {
    // Bun can drift between deploys (DEVBOX-357: replaced or left behind by hand). Only report it here: installing
    // means a devd restart, which locks the vault at a time nobody expects.
    const bun = await bunVersions(d, cfg, git, head);
    if ("error" in bun) await d.notify(`devbox: cannot check the Bun that runs devd: ${bun.error}`);
    else if (bun.from !== bun.to)
      await d.notify(`devbox: devd runs Bun ${bun.from} but .bun-version pins ${bun.to}. The next deploy installs ${bun.to} and restarts devd; to fix it now, install it by hand and restart devd.`);
    return { kind: "up-to-date" };
  }

  const branch = await out("rev-parse", "--abbrev-ref", "HEAD");
  if (branch !== cfg.branch) return blocked(d, `the server checkout is on "${branch}", not ${cfg.branch}`);
  const dirty = await out("status", "--porcelain", "--untracked-files=no");
  if (dirty) return blocked(d, `the server checkout has local changes:\n${dirty}`);
  if ((await git("merge-base", "--is-ancestor", head, target)).code !== 0)
    return blocked(d, `the server checkout has commits that are not on ${cfg.branch}`);

  const ci = await d.ciState(target);
  if (ci !== "success") {
    d.log(`CI on ${short(target)} is ${ci}; not deploying yet`);
    return { kind: "waiting-for-ci", commit: target, ci };
  }

  const changed = (await out("diff", "--name-only", `${head}..${target}`)).split("\n").filter(Boolean);
  const plan = planFor(changed);
  // The pin of the commit being deployed, read before the merge so a Bun change can make the deploy wait for end
  // backups like any other restart.
  const bun = await bunVersions(d, cfg, git, target);
  if ("error" in bun) {
    const reason = `${bun.error}; not deploying`;
    await d.notify(`devbox update failed: ${reason}`);
    return { kind: "failed", reason };
  }
  if (bun.from !== bun.to) Object.assign(plan, { bun, restart: true });
  d.log(`deploying ${short(head)} → ${short(target)} (${changed.length} files): ${JSON.stringify(plan)}`);
  // Before the merge: a run killed while it waits has changed nothing, and no new dashboard meets the old devd.
  if (plan.restart) await waitForEndBackups(d, cfg);
  await out("merge", "--ff-only", "--quiet", target);

  const run: RunState = { previousTagged: false, bunBackup: null };
  try {
    if (plan.bun) await installBun(d, cfg, plan.bun, run);
    await rebuild(d, cfg, plan, run);
  } catch (e) {
    // Nothing restarted yet: go back to the code (and Bun) the running devd was started from.
    await out("reset", "--hard", "--quiet", head);
    const bunBack = await restoreBun(d, cfg, run);
    await rebuild(d, cfg, { ...plan, image: false }, run).catch(() => {});
    await restoreImage(d, cfg, run);
    const reason = `build failed: ${(e as Error).message}${bunBack ? "" : `; the previous Bun could not be put back from ${run.bunBackup}`}`;
    await d.notify(`devbox update to ${short(target)} failed and was reverted. ${reason}`);
    return { kind: "rolled-back", commit: target, previous: head, reason };
  }

  if (plan.infra.length)
    await d.notify(`devbox ${short(target)}: infra changed (${plan.infra.join(", ")}). Review and re-run infra/setup.sh if needed.`);

  if (!plan.restart) {
    d.writeState({ commit: target, previous: head, at: new Date().toISOString(), restarted: false });
    await d.notify(`devbox updated to ${short(target)} (no devd restart needed).`);
    return { kind: "deployed", commit: target, previous: head, plan };
  }

  await d.notify(`devbox updating to ${short(target)}; devd restarts now and the vault will need unlocking.`);
  if (await restartAndCheck(d, cfg, target)) {
    d.writeState({ commit: target, previous: head, at: new Date().toISOString(), restarted: true });
    await d.notify(`devbox updated to ${short(target)}. Unlock the vault in the dashboard.`, { afterRestart: true });
    return { kind: "deployed", commit: target, previous: head, plan };
  }

  // New devd did not come up healthy on the new commit: put the previous one back.
  await out("reset", "--hard", "--quiet", head);
  const bunBack = await restoreBun(d, cfg, run);
  await rebuild(d, cfg, { ...plan, image: false }, run).catch(() => {});
  await restoreImage(d, cfg, run);
  const back = await restartAndCheck(d, cfg, head);
  d.writeState({ commit: head, previous: target, at: new Date().toISOString(), restarted: true, rolledBack: true });
  const reason = `devd did not report healthy on ${short(target)}${bunBack ? "" : `; the previous Bun could not be put back from ${run.bunBackup}`}${back ? "" : "; the rollback did not come up healthy either"}`;
  await d.notify(`devbox update rolled back to ${short(head)}: ${reason}.`, { afterRestart: true });
  return { kind: "rolled-back", commit: target, previous: head, reason };
}

async function blocked(d: Deps, reason: string): Promise<Outcome> {
  await d.notify(`devbox auto-update paused: ${reason}`);
  return { kind: "blocked", reason };
}

/** What this run changed outside the checkout, so a rollback undoes exactly that. */
interface RunState { previousTagged: boolean; bunBackup: string | null }

/** Put back the image this run moved aside — never an older :previous from another run. */
async function restoreImage(d: Deps, cfg: Config, run: RunState) {
  if (run.previousTagged) await d.run(["docker", "tag", `${cfg.image.split(":")[0]}:previous`, cfg.image]);
}

async function rebuild(d: Deps, cfg: Config, plan: Plan, run: RunState) {
  const step = async (label: string, cmd: string[], timeoutMs: number) => {
    d.log(label);
    const r = await d.run(cmd, { cwd: cfg.repoDir, timeoutMs });
    if (r.code !== 0) throw new Error(`${label}: ${(r.stderr || r.stdout).trim().split("\n").slice(-3).join(" | ")}`);
  };
  if (plan.install) await step("bun install", ["bun", "install", "--frozen-lockfile"], 10 * 60_000);
  if (plan.dashboard) await step("dashboard build", ["bun", "run", "build:dashboard"], 10 * 60_000);
  if (plan.image) {
    const repo = cfg.image.split(":")[0];
    // Keep the running image as :previous for rollback, and pin the Claude Code version it
    // has (the nightly upkeep owns Claude Code upgrades, not this updater).
    if ((await d.run(["docker", "tag", cfg.image, `${repo}:previous`])).code === 0) run.previousTagged = true;
    const cc = await d.run(["docker", "run", "--rm", "--entrypoint", "claude", cfg.image, "--version"]);
    const ccVersion = cc.stdout.match(/^(\d+\.\d+\.\d+)/)?.[1] ?? "latest";
    const tz = (await d.run(["timedatectl", "show", "-p", "Timezone", "--value"])).stdout.trim() || "UTC";
    await step("image build", ["docker", "build", "--build-arg", `CC_VERSION=${ccVersion}`, "--build-arg", `TZ=${tz}`,
      "-t", cfg.image, `${cfg.repoDir}/image`], 90 * 60_000);
  }
}

/** The Bun pinned at `ref` and the one installed at cfg.bunPath, or why either could not be read. */
async function bunVersions(d: Deps, cfg: Config, git: (...args: string[]) => Promise<Proc>, ref: string):
    Promise<{ from: string; to: string } | { error: string }> {
  const pinned = await git("show", `${ref}:.bun-version`);
  const to = pinned.stdout.trim();
  if (pinned.code !== 0 || !/^\d+\.\d+\.\d+$/.test(to))
    return { error: `${short(ref)} has no valid .bun-version (${pinned.code !== 0 ? pinned.stderr.trim() : JSON.stringify(to)})` };
  const installed = await d.run([cfg.bunPath, "--version"]);
  const from = installed.stdout.trim();
  // `from` names the backup file, so it must be a plain version.
  if (installed.code !== 0 || !/^\d+\.\d+\.\d+([-+][\w.+-]*)?$/.test(from))
    return { error: `could not read the installed Bun version (${cfg.bunPath} --version: ${installed.code !== 0 ? installed.stderr.trim() || `exit ${installed.code}` : JSON.stringify(from)})` };
  return { from, to };
}

/** Release asset (without .zip) per host; it is also the directory inside the zip. */
const BUN_BUILDS: Record<string, string> = { "linux-x64": "bun-linux-x64", "linux-arm64": "bun-linux-aarch64" };

// The running devd and this updater execute the installed file, so it is never written in place (ETXTBSY, and a
// crash mid-copy would leave no Bun): the new file is written next to it and renamed over it, which is atomic and
// leaves running processes on the old inode.
const placeBinary = (cfg: Config, src: string) => [
  ["install", "-m", "0755", src, `${cfg.bunPath}.new`],
  ["mv", "-f", `${cfg.bunPath}.new`, cfg.bunPath],
];

/** Installs the pinned Bun release over cfg.bunPath, keeping the old binary as <bunPath>-<old>.bak. Throws (and leaves
 *  the old binary in place) on any download, checksum, unpack or version problem. */
async function installBun(d: Deps, cfg: Config, bun: { from: string; to: string }, run: RunState) {
  const must = async (cmd: string[]) => {
    const r = await d.run(cmd);
    if (r.code !== 0) throw new Error(`Bun ${bun.to}: ${cmd.join(" ")}: ${(r.stderr || r.stdout).trim() || `exit ${r.code}`}`);
  };
  const build = BUN_BUILDS[cfg.hostArch];
  if (!build) throw new Error(`Bun ${bun.to}: no Bun build is known for ${cfg.hostArch} (only ${Object.keys(BUN_BUILDS).join(", ")})`);
  d.log(`installing Bun ${bun.to} over ${bun.from} at ${cfg.bunPath}`);
  const release = `https://github.com/oven-sh/bun/releases/download/bun-v${bun.to}`;
  const [zip, sums] = await Promise.all([d.download(`${release}/${build}.zip`), d.download(`${release}/SHASUMS256.txt`)]);
  const expected = new TextDecoder().decode(sums).match(new RegExp(`^([0-9a-f]{64}) [ *]${build}\\.zip$`, "m"))?.[1];
  if (!expected) throw new Error(`Bun ${bun.to}: SHASUMS256.txt has no entry for ${build}.zip`);
  const actual = createHash("sha256").update(zip).digest("hex");
  if (actual !== expected) throw new Error(`Bun ${bun.to}: ${build}.zip has sha256 ${actual}, SHASUMS256.txt says ${expected}; refusing to install it`);

  // Next to the installed binary rather than in /tmp: same filesystem as the final rename, and /tmp may be noexec
  // or small.
  const binDir = dirname(cfg.bunPath);
  // A killed updater (systemd timeout, OOM) skips the cleanup below. Only one updater runs at a time (oneshot unit),
  // so a leftover is never in use.
  for (const e of readdirSync(binDir, { withFileTypes: true })) {
    if (!e.isDirectory() || !e.name.startsWith(".devbox-bun-")) continue;
    rmSync(join(binDir, e.name), { recursive: true, force: true });
    d.log(`removed ${join(binDir, e.name)}, left behind by an interrupted Bun install`);
  }
  const dir = mkdtempSync(join(binDir, ".devbox-bun-"));
  try {
    writeFileSync(join(dir, `${build}.zip`), zip);
    await must(["unzip", "-q", join(dir, `${build}.zip`), "-d", dir]);
    const fresh = join(dir, build, "bun");
    const version = await d.run([fresh, "--version"]);
    if (version.code !== 0 || version.stdout.trim() !== bun.to)
      throw new Error(`Bun ${bun.to}: the downloaded binary reports "${version.stdout.trim() || version.stderr.trim()}", not ${bun.to}`);
    const backup = `${cfg.bunPath}-${bun.from}.bak`;
    await must(["cp", "-p", cfg.bunPath, backup]);
    for (const cmd of placeBinary(cfg, fresh)) await must(cmd);
    run.bunBackup = backup;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Put back the Bun this run replaced. false only when that failed. */
async function restoreBun(d: Deps, cfg: Config, run: RunState): Promise<boolean> {
  if (!run.bunBackup) return true;
  for (const cmd of placeBinary(cfg, run.bunBackup)) if ((await d.run(cmd)).code !== 0) return false;
  return true;
}

// An end's offsite backup (devbox-storage prepare-end) takes minutes to tens of minutes. It runs in its own unit
// (devd storageGuard.ts) and survives a devd restart, after which devd only resumes the rest of the end. The deploy
// still waits a short while, bounded, so a usual deploy does not cut ends short; past the bound it goes on and says so.
// A devd from before 2026-11-23 ran the backup inside devd.service, where this does not see it and a restart kills it.
async function waitForEndBackups(d: Deps, cfg: Config): Promise<void> {
  const deadline = Date.now() + cfg.endsWaitMs;
  for (;;) {
    const r = await d.run(["systemctl", "list-units", "--plain", "--no-legend", "--state=activating,active,deactivating", "devbox-storage-end-*"]);
    if (r.code !== 0) {
      await d.notify(`devbox update: could not list running end backups (systemctl exit ${r.code}: ${r.stderr.trim()}); deploying anyway.`);
      return;
    }
    const units = r.stdout.trim().split("\n").filter(Boolean).map((l) => l.trim().split(/\s+/)[0]);
    if (!units.length) return;
    const what = `${units.length} end backup${units.length === 1 ? "" : "s"}`;
    if (Date.now() >= deadline) {
      await d.notify(`devbox update: ${what} still running (${units.join(", ")}) after ${Math.round(cfg.endsWaitMs / 60_000)} min; deploying anyway, devd resumes those ends.`);
      return;
    }
    d.log(`waiting for ${what} before deploying: ${units.join(", ")}`);
    await d.sleep(30_000);
  }
}

async function restartAndCheck(d: Deps, cfg: Config, commit: string): Promise<boolean> {
  await d.run(["systemctl", "restart", "devd"]);
  const deadline = Date.now() + cfg.healthTimeoutMs;
  while (Date.now() < deadline) {
    await d.sleep(3_000);
    const h = await d.health().catch(() => null);
    if (h?.ok && h.commit === commit) return true;
  }
  return false;
}

/* ------------------------------- production wiring ------------------------------- */

async function realRun(cmd: string[], opts: { cwd?: string; timeoutMs?: number } = {}): Promise<Proc> {
  const p = Bun.spawn(cmd, { cwd: opts.cwd, stdout: "pipe", stderr: "pipe" });
  const timer = setTimeout(() => p.kill(), opts.timeoutMs ?? 120_000);
  const [stdout, stderr] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text()]);
  const code = await p.exited;
  clearTimeout(timer);
  return { code, stdout, stderr };
}

function readEnvFile(path: string): Record<string, string> {
  try {
    const text = require("node:fs").readFileSync(path, "utf8") as string;
    return Object.fromEntries(text.split("\n").map((l) => l.match(/^\s*([A-Z_][A-Z0-9_]*)=(.*)$/)).filter(Boolean)
      .map((m) => [m![1], m![2].replace(/^["']|["']$/g, "")]));
  } catch {
    return {};
  }
}

export interface CheckRun { name: string; status: string; conclusion: string | null }

/** The verdict of a commit's check runs. Dependabot's update jobs are left out: they are not CI of the commit, only
 *  attach to main's head when a manifest changes, and fail on every such push because Dependabot cannot read bun.lock
 *  ("dependency_file_not_supported"), which blocked the 2026-12-14 deploy of the InstaBox removal. */
export function ciVerdict(all: CheckRun[]): CiState {
  const runs = all.filter((r) => r.name !== "Dependabot");
  if (!runs.length) return "none";
  if (runs.some((r) => r.status !== "completed")) return "pending";
  return runs.every((r) => ["success", "skipped", "neutral"].includes(r.conclusion ?? "")) ? "success" : "failure";
}

/** All check runs on the commit, via the GitHub API (token from `gh` when the repo is private). */
async function githubCi(repoDir: string, sha: string): Promise<CiState> {
  const remote = (await realRun(["git", "-C", repoDir, "remote", "get-url", "origin"])).stdout.trim();
  const slug = remote.match(/github\.com[:/]([^/]+\/[^/.]+)(\.git)?$/)?.[1];
  if (!slug) return "none";
  const token = (await realRun(["gh", "auth", "token"]).catch(() => null))?.stdout.trim();
  const res = await fetch(`https://api.github.com/repos/${slug}/commits/${sha}/check-runs?per_page=100`, {
    headers: { accept: "application/vnd.github+json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
  });
  if (!res.ok) return "none";
  return ciVerdict(((await res.json()) as { check_runs: CheckRun[] }).check_runs);
}

if (import.meta.main) {
  const repoDir = process.env.DEVBOX_REPO_DIR ?? "/opt/vps-dev-infra";
  const devd = process.env.DEVD_URL ?? "http://127.0.0.1:4300";
  const watch = readEnvFile("/etc/devd/watch.env");
  const pushover = async (message: string) => {
    if (!watch.PUSHOVER_TOKEN || !watch.PUSHOVER_USER) return;
    await fetch("https://api.pushover.net/1/messages.json", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ token: watch.PUSHOVER_TOKEN, user: watch.PUSHOVER_USER, title: "devbox update", message }),
    }).catch(() => {});
  };
  const outcome = await update({
    run: realRun,
    ciState: (sha) => githubCi(repoDir, sha),
    health: async () => {
      const r = await fetch(`${devd}/api/health`, { signal: AbortSignal.timeout(5_000) });
      return r.ok ? ((await r.json()) as { ok: boolean; commit: string | null }) : null;
    },
    notify: async (message, opts) => {
      console.log(`notify: ${message}`);
      if (opts?.afterRestart) return pushover(message);
      const r = await fetch(`${devd}/api/notify`, {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ title: "devbox update", message }),
      }).catch(() => null);
      if (!r?.ok) await pushover(message);
    },
    log: (line) => console.log(line),
    sleep: (ms) => Bun.sleep(ms),
    writeState: (state) => require("node:fs").writeFileSync("/var/lib/devd/deployed.json", JSON.stringify(state, null, 2) + "\n"),
    download: async (url) => {
      const r = await fetch(url, { signal: AbortSignal.timeout(5 * 60_000) });
      if (!r.ok) throw new Error(`GET ${url}: HTTP ${r.status}`);
      return new Uint8Array(await r.arrayBuffer());
    },
  }, { repoDir, branch: "main", image: process.env.DEVD_IMAGE ?? "devbox:latest", healthTimeoutMs: 120_000, endsWaitMs: 15 * 60_000,
    // Fixed: devd.service and this unit's ExecStart name the same path.
    bunPath: "/usr/local/bin/bun", hostArch: `${process.platform}-${process.arch}` });
  console.log(JSON.stringify(outcome));
  process.exit(outcome.kind === "failed" ? 1 : 0);
}
