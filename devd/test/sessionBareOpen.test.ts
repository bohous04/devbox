import { afterEach, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_CONFIG } from "../src/config";
import { getSession, insertSession, openDb } from "../src/db";
import { adoptWorktree, ensureWorktree } from "../src/git";
import { setUntrustedGitRoots } from "../src/safeGit";
import { SessionManager } from "../src/sessions";
import { sh } from "./helpers/sh";

// DEVBOX-182 through SessionManager: real git, a fake `docker` in PATH that only logs its argv.
const savedPath = process.env.PATH;
afterEach(() => { process.env.PATH = savedPath; });

function fakeDocker(opts: { noContainers?: boolean } = {}): () => string[] {
  const dir = mkdtempSync(join(tmpdir(), "fake-docker-"));
  const log = join(dir, "log");
  writeFileSync(log, "");
  // noContainers: `inspect` finds nothing, as after devd stopped part-way through a rebuild.
  const inspect = opts.noContainers ? `inspect) echo "Error: No such object" >&2; exit 1;; ` : "";
  writeFileSync(join(dir, "docker"), `#!/bin/sh\necho "$*" >> "${log}"\ncase "$1" in ${inspect}exec) echo 27.0;; esac\nexit 0\n`);
  chmodSync(join(dir, "docker"), 0o755);
  process.env.PATH = `${dir}:${savedPath}`;
  return () => readFileSync(log, "utf8").trim().split("\n").filter(Boolean);
}

function setup() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "devd-own-bare-")));
  const origin = join(root, "origin.git");
  sh(root, "git", "init", "--bare", "-b", "main", origin);
  const seed = mkdtempSync(join(tmpdir(), "seed-"));
  sh(seed, "git", "init", "-b", "main"); sh(seed, "git", "config", "user.email", "t@t"); sh(seed, "git", "config", "user.name", "t");
  writeFileSync(join(seed, "f.txt"), "x\n");
  sh(seed, "git", "add", "."); sh(seed, "git", "commit", "-m", "init"); sh(seed, "git", "push", origin, "HEAD:main");
  const db = openDb(":memory:");
  const mgr = new SessionManager({ db, cfg: structuredClone(DEFAULT_CONFIG), root, image: "alpine:3", extraMounts: [], cmd: ["sleep", "infinity"], controlRoot: join(root, "ctl"), dind: false });
  return { db, mgr, root, origin, main: join(root, "acme", "app.git") };
}

const runOf = (lines: string[], id: string) => lines.find((l) => l.startsWith("run ") && l.includes(`--name ${id} `)) ?? "";

test("each new session gets its own bare clone; the repo's is mounted only read-only", async () => {
  const log = fakeDocker();
  const { db, mgr, root, origin, main } = setup();
  await mgr.open({ folder: "acme", project: "acme", repo: "app", cloneUrl: origin });
  await mgr.open({ folder: "acme", project: "acme", repo: "app", cloneUrl: origin, fresh: true });

  for (const id of ["dev-acme-app", "dev-acme-app-2"]) {
    const own = join(root, "_sessions", `${id}.git`);
    expect(getSession(db, id)?.bare).toBe(own);
    const run = runOf(log(), id);
    expect(run).toContain(`-v ${own}:${own} `);
    expect(run).toContain(`-v ${main}/objects:${main}/objects:ro `);
    expect(run).toContain(`-v ${main}/devbox-checkout-slots:${own}/devbox-checkout-slots `);
    expect(run).not.toContain(`-v ${main}:${main}`);
  }
  // Both sessions sit on their usual branches, each in its own bare clone.
  expect(sh(join(root, "_sessions", "dev-acme-app"), "git", "rev-parse", "--abbrev-ref", "HEAD").stdout.trim()).toBe("main");
  expect(sh(join(root, "_sessions", "dev-acme-app-2"), "git", "rev-parse", "--abbrev-ref", "HEAD").stdout.trim()).toBe("session/app-2");
});

test("end brings the session's branch back to the repo and removes its own bare clone", async () => {
  fakeDocker();
  const { mgr, root, origin, main } = setup();
  await mgr.open({ folder: "acme", project: "acme", repo: "app", cloneUrl: origin });
  await mgr.open({ folder: "acme", project: "acme", repo: "app", cloneUrl: origin, fresh: true });
  const wt = join(root, "_sessions", "dev-acme-app-2");
  sh(wt, "git", "config", "user.email", "t@t"); sh(wt, "git", "config", "user.name", "t");
  writeFileSync(join(wt, "work.txt"), "w\n");
  sh(wt, "git", "add", "."); sh(wt, "git", "commit", "-m", "session work");
  const head = sh(wt, "git", "rev-parse", "HEAD").stdout.trim();

  await mgr.end("dev-acme-app-2");

  expect(sh(main, "git", "rev-parse", "refs/heads/session/app-2").stdout.trim()).toBe(head);
  expect(existsSync(`${wt}.git`)).toBe(false);
  expect(existsSync(wt)).toBe(false);
});

test("a kept worktree keeps its own bare clone, and its branch is still brought back", async () => {
  fakeDocker();
  const { mgr, root, origin, main } = setup();
  await mgr.open({ folder: "acme", project: "acme", repo: "app", cloneUrl: origin });
  const wt = join(root, "_sessions", "dev-acme-app");
  writeFileSync(join(wt, "dirty.txt"), "uncommitted\n");

  await mgr.end("dev-acme-app", "keep", { keepWorktree: true });

  expect(existsSync(wt)).toBe(true);
  expect(sh(wt, "git", "status", "--porcelain").stdout).toContain("dirty.txt");  // git in it still works
  expect(sh(main, "git", "rev-parse", "refs/heads/main").code).toBe(0);
});

// The review's data-loss case end to end: a shared session's own bare stays restricted for safeGit after
// its container is gone, and its agent set a key safeGit refuses. Ending must still keep the work.
test("ending a shared session with a hostile own-bare config keeps its commits", async () => {
  fakeDocker();
  const { mgr, root, origin, main } = setup();
  await mgr.open({ folder: "acme", project: "acme", repo: "app", cloneUrl: origin });
  await mgr.open({ folder: "acme", project: "acme", repo: "app", cloneUrl: origin, fresh: true });
  const wt = join(root, "_sessions", "dev-acme-app-2");
  sh(wt, "git", "config", "user.email", "t@t"); sh(wt, "git", "config", "user.name", "t");
  writeFileSync(join(wt, "work.txt"), "w\n");
  sh(wt, "git", "add", "."); sh(wt, "git", "commit", "-m", "session work");
  const head = sh(wt, "git", "rev-parse", "HEAD").stdout.trim();
  sh(`${wt}.git`, "git", "config", "url.git@example.com:.insteadOf", "https://example.com/");
  setUntrustedGitRoots(() => [wt, `${wt}.git`]);
  try { await mgr.end("dev-acme-app-2"); }
  finally { setUntrustedGitRoots(null); }

  expect(sh(main, "git", "rev-parse", "refs/heads/session/app-2").stdout.trim()).toBe(head);
  expect(existsSync(`${wt}.git`)).toBe(false);
  expect(existsSync(wt)).toBe(false);
});

test("recreating a session whose own bare clone vanished fails loudly instead of mounting an empty one", async () => {
  fakeDocker();
  const { mgr, root, origin } = setup();
  await mgr.open({ folder: "acme", project: "acme", repo: "app", cloneUrl: origin });
  rmSync(join(root, "_sessions", "dev-acme-app.git"), { recursive: true });
  await expect(mgr.recreate("dev-acme-app")).rejects.toThrow(/own bare clone .* is missing/);
});

// An older session (row without `bare`, a worktree of the repo's bare clone) moves onto its own bare clone
// when it is rebuilt — that is what makes it shareable.
async function olderSession(mgr: SessionManager, db: ReturnType<typeof openDb>, root: string, origin: string, main: string) {
  await mgr.open({ folder: "acme", project: "acme", repo: "app", cloneUrl: origin });   // creates the repo's bare
  const id = "dev-acme-app-5";
  const wt = join(root, "_sessions", id);
  await ensureWorktree(main, wt, "session/app-5", "main");
  insertSession(db, { id, folder: "acme", project: "acme", repo: "app", container: id, port_base: 41000, status: "running", solo: 0, created_at: 1, last_active_at: 1, important: 0, worktree: wt, branch: "session/app-5", bare: null });
  return { id, wt };
}

test("rebuilding an older session moves it onto its own bare clone", async () => {
  const log = fakeDocker();
  const { db, mgr, root, origin, main } = setup();
  const { id, wt } = await olderSession(mgr, db, root, origin, main);
  writeFileSync(join(wt, "wip.txt"), "w\n");

  await mgr.recreate(id);

  expect(getSession(db, id)?.bare).toBe(`${wt}.git`);
  const run = runOf(log(), id);
  expect(run).toContain(`-v ${main}/objects:${main}/objects:ro `);
  expect(run).not.toContain(`-v ${main}:${main}`);
  expect(sh(wt, "git", "status", "--porcelain").stdout).toContain("wip.txt");
  expect(sh(wt, "git", "rev-parse", "--git-common-dir").stdout.trim()).toBe(`${wt}.git`);

  // Ending it brings the branch back and drops the registration it left pinned in the repo's bare.
  await mgr.end(id);
  expect(sh(main, "git", "rev-parse", "--verify", "--quiet", "refs/heads/session/app-5").code).toBe(0);
  expect(existsSync(join(main, "worktrees", id))).toBe(false);
});

test("an older session that cannot be adopted is rebuilt in its old shape, not left down", async () => {
  const log = fakeDocker();
  const { db, mgr, root, origin, main } = setup();
  const { id, wt } = await olderSession(mgr, db, root, origin, main);
  mkdirSync(`${wt}.git`);                                             // a leftover blocks the own bare's path

  await mgr.recreate(id);

  expect(getSession(db, id)?.bare ?? null).toBeNull();
  expect(runOf(log(), id)).toContain(`-v ${main}:${main} `);
  expect(sh(wt, "git", "status", "--porcelain").code).toBe(0);
});

test("a session adopted just before devd stopped is recorded as such when it is next opened", async () => {
  fakeDocker();
  const { db, mgr, root, origin, main } = setup();
  const { id, wt } = await olderSession(mgr, db, root, origin, main);
  await adoptWorktree(main, `${wt}.git`, wt, "main");              // …and devd stopped before setSessionBare,
  const log = fakeDocker({ noContainers: true });                   // with the old container already removed

  await mgr.open({ folder: "acme", project: "acme", repo: "app", cloneUrl: origin, sessionId: id } as Parameters<typeof mgr.open>[0]);

  expect(getSession(db, id)?.bare).toBe(`${wt}.git`);
  expect(runOf(log(), id)).not.toContain(`-v ${main}:${main} `);
});

test("a rebuild reports where it is while it runs", async () => {
  fakeDocker();
  const { db, root, origin, main } = setup();
  let release!: () => void;
  const backup = new Promise<void>((r) => { release = r; });
  let backingUp!: () => void;
  const started = new Promise<void>((r) => { backingUp = r; });
  const mgr = new SessionManager({ db, cfg: structuredClone(DEFAULT_CONFIG), root, image: "alpine:3", extraMounts: [], cmd: ["sleep", "infinity"], controlRoot: join(root, "ctl"), dind: false,
    preserveForEnd: async () => { backingUp(); await backup; } });
  const { id } = await olderSession(mgr, db, root, origin, main);
  expect(mgr.rebuildProgressFor(id)).toBeNull();

  const rebuild = mgr.recreate(id);
  await started;
  expect(mgr.rebuildProgressFor(id)?.phases.map((p) => p.step)).toEqual(["backup"]);
  release();
  await rebuild;

  expect(mgr.rebuildProgressFor(id)?.outcome).toEqual({ ok: true, bare: `${join(root, "_sessions", id)}.git` });
  expect(mgr.rebuildProgressFor(id)?.phases.map((p) => p.step)).toEqual(["backup", "adopt", "container"]);
});

test("a rebuild started in the background reports its outcome, and a second one is refused meanwhile", async () => {
  fakeDocker();
  const { db, root, origin, main } = setup();
  let release!: () => void;
  const backup = new Promise<void>((r) => { release = r; });
  const mgr = new SessionManager({ db, cfg: structuredClone(DEFAULT_CONFIG), root, image: "alpine:3", extraMounts: [], cmd: ["sleep", "infinity"], controlRoot: join(root, "ctl"), dind: false,
    preserveForEnd: () => backup });
  const { id } = await olderSession(mgr, db, root, origin, main);
  let done!: () => void;
  const finished = new Promise<void>((r) => { done = r; });

  expect(mgr.startRebuild(id, done)).toBe(true);
  expect(mgr.startRebuild(id)).toBe(false);
  expect(mgr.rebuildProgressFor(id)?.outcome).toBeUndefined();
  release();
  await finished;
  expect(mgr.rebuildProgressFor(id)?.outcome?.ok).toBe(true);
  expect(mgr.startRebuild("dev-nope")).toBe(true);
  await new Promise((r) => setTimeout(r, 50));
  expect(mgr.rebuildProgressFor("dev-nope")?.outcome).toEqual({ ok: false, error: "Unknown session dev-nope" });
});
