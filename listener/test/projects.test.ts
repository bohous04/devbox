import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadListenerConfig } from "../src/config";
import { MacHostError, realRunner, type Runner } from "../src/git";
import { createProject, ensureClone, listProjects, sameRemote } from "../src/projects";

let tmp: string, root: string, realRoot: string, outside: string, cfg: ReturnType<typeof loadListenerConfig>;
const saved: Record<string, string | undefined> = {};
const ENV = ["GIT_CONFIG_GLOBAL", "GIT_CONFIG_NOSYSTEM", "HOME", "GIT_AUTHOR_NAME", "GIT_AUTHOR_EMAIL", "GIT_COMMITTER_NAME", "GIT_COMMITTER_EMAIL", "EMAIL"];

beforeEach(() => {
  tmp = realpathSync(mkdtempSync(join(tmpdir(), "mac-proj-")));
  root = join(tmp, "root"); outside = join(tmp, "outside");
  mkdirSync(root); mkdirSync(outside);
  realRoot = realpathSync(root);
  // CI has no global git identity: give the runs their own.
  writeFileSync(join(tmp, "gitconfig"), "[user]\n\tname = T\n\temail = t@example.com\n[init]\n\tdefaultBranch = main\n");
  for (const k of ENV) saved[k] = process.env[k];
  process.env.GIT_CONFIG_GLOBAL = join(tmp, "gitconfig");
  process.env.GIT_CONFIG_NOSYSTEM = "1";
  cfg = loadListenerConfig({ DEVBOX_LISTENER_TOKEN: "t" }, "/nonexistent", tmp);
  cfg.mac.projectRoots = [root];
  cfg.mac.gitBin = "git";
});
afterEach(() => {
  for (const k of ENV) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
  rmSync(tmp, { recursive: true, force: true });
});

const git = (cwd: string, ...args: string[]) => {
  const r = Bun.spawnSync(["git", ...args], { cwd, env: process.env });
  if (r.exitCode !== 0) throw new Error(r.stderr.toString());
  return r.stdout.toString();
};
const gitInit = (p: string) => { mkdirSync(p, { recursive: true }); git(p, "init", "-q"); };

test("listing returns top-level git repos with origin and skips unsafe names, symlinks out of the root, dot-folders and linked worktrees with reasons", async () => {
  gitInit(join(root, "notes"));
  git(root + "/notes", "commit", "-q", "--allow-empty", "-m", "i");
  git(root + "/notes", "worktree", "add", "-q", join(root, "notes-1"), "-b", "side");
  gitInit(join(root, "web")); git(root + "/web", "remote", "add", "origin", "https://github.com/o/web.git");
  mkdirSync(join(root, "plain"));
  gitInit(join(root, "My Notes"));
  mkdirSync(join(root, ".devbox-worktrees", "web-1"), { recursive: true });
  gitInit(join(outside, "x")); symlinkSync(join(outside, "x"), join(root, "escape"));
  const l = await listProjects(cfg.mac, realRunner);
  expect(l.roots).toEqual([realRoot]);
  expect(l.projects).toEqual([
    { name: "notes", path: join(realRoot, "notes"), origin: null },
    { name: "web", path: join(realRoot, "web"), origin: "https://github.com/o/web.git" },
  ]);
  expect(l.skipped).toEqual([
    { path: join(realRoot, "My Notes"), reason: "the folder name is not a safe session name (letters, digits, . _ -)" },
    { path: join(realRoot, "escape"), reason: "a symlink to outside the project root" },
    { path: join(realRoot, "notes-1"), reason: "a linked worktree" },
  ]);
});

test("listing refuses a project root that does not exist", async () => {
  cfg.mac.projectRoots = [join(tmp, "missing")];
  await expect(listProjects(cfg.mac, realRunner)).rejects.toMatchObject({ status: 409, code: "no-project-root" });
});

test("createProject makes a repo with one empty commit and no remote", async () => {
  const p = await createProject(cfg.mac, realRunner, "male-ja");
  expect(p).toEqual({ name: "male-ja", path: join(realRoot, "male-ja"), origin: null });
  expect(git(p.path, "rev-list", "--count", "HEAD").trim()).toBe("1");
  expect(git(p.path, "remote").trim()).toBe("");
});

test("createProject refuses an existing folder (409 exists) and an unsafe name (400)", async () => {
  mkdirSync(join(root, "taken"));
  await expect(createProject(cfg.mac, realRunner, "taken")).rejects.toMatchObject({ status: 409, code: "exists" });
  for (const bad of ["a b", "..", ".hidden", "a/b", ""]) {
    await expect(createProject(cfg.mac, realRunner, bad)).rejects.toMatchObject({ status: 400, code: "bad-request" });
  }
});

test("createProject refuses without a git identity instead of inventing one, and leaves no folder", async () => {
  process.env.GIT_CONFIG_GLOBAL = "/dev/null";
  process.env.HOME = tmp;
  for (const k of ["GIT_AUTHOR_NAME", "GIT_AUTHOR_EMAIL", "GIT_COMMITTER_NAME", "GIT_COMMITTER_EMAIL", "EMAIL"]) delete process.env[k];
  const err = await createProject(cfg.mac, realRunner, "noid").catch((e) => e);
  expect(err).toBeInstanceOf(MacHostError);
  expect(err).toMatchObject({ status: 409, code: "git-identity" });
  expect(err.message).toContain("user.email");
  expect(await listProjects(cfg.mac, realRunner)).toMatchObject({ projects: [] });
  expect(Bun.spawnSync(["ls", root]).stdout.toString()).toBe("");
});

test("ensureClone clones into the first root, reuses a matching clone and refuses a different origin", async () => {
  const src = join(tmp, "src"); gitInit(src);
  git(src, "commit", "-q", "--allow-empty", "-m", "i");
  const bareUrl = join(tmp, "web.git");
  git(tmp, "clone", "-q", "--bare", src, bareUrl);
  expect(await ensureClone(cfg.mac, realRunner, "web", bareUrl)).toEqual({ path: join(realRoot, "web"), cloned: true });
  expect(await ensureClone(cfg.mac, realRunner, "web", bareUrl)).toEqual({ path: join(realRoot, "web"), cloned: false });
  await expect(ensureClone(cfg.mac, realRunner, "web", "https://github.com/x/other.git")).rejects.toMatchObject({ status: 409, code: "origin-mismatch" });
});

test("ensureClone removes a failed clone and runs parallel requests for one repo once", async () => {
  const calls: string[][] = [];
  const failing: Runner = async (cmd, o) => {
    calls.push(cmd);
    if (cmd.includes("clone")) { mkdirSync(cmd[cmd.length - 1]!); return { code: 128, stdout: "", stderr: "auth failed" }; }
    return realRunner(cmd, o);
  };
  const both = await Promise.allSettled([
    ensureClone(cfg.mac, failing, "web", "https://github.com/o/web.git"),
    ensureClone(cfg.mac, failing, "web", "https://github.com/o/web.git"),
  ]);
  expect(both.map((r) => r.status)).toEqual(["rejected", "rejected"]);
  expect(calls.filter((c) => c.includes("clone"))).toHaveLength(1);
  expect(Bun.spawnSync(["ls", root]).stdout.toString()).toBe("");
});

test("ensureClone refuses an unsafe repo name", async () => {
  await expect(ensureClone(cfg.mac, realRunner, "../x", "https://github.com/o/x.git")).rejects.toMatchObject({ status: 400 });
});

test("sameRemote treats ssh and https forms of one repo as equal", () => {
  expect(sameRemote("git@github.com:o/web.git", "https://github.com/o/web")).toBe(true);
  expect(sameRemote("ssh://git@GitHub.com/o/web.git/", "https://github.com/o/web")).toBe(true);
  expect(sameRemote("https://github.com/o/web.git", "https://github.com/o/web2.git")).toBe(false);
  expect(sameRemote("https://github.com/o/web.git", "https://gitlab.com/o/web.git")).toBe(false);
});

test("ensureClone refuses an existing target that is a symlink out, a linked worktree or a plain folder inside a repo", async () => {
  const url = "https://github.com/o/web.git";
  gitInit(join(outside, "web")); git(join(outside, "web"), "remote", "add", "origin", url);
  symlinkSync(join(outside, "web"), join(root, "web"));
  await expect(ensureClone(cfg.mac, realRunner, "web", url)).rejects.toMatchObject({ status: 409, code: "outside-root" });

  gitInit(join(root, "main")); git(join(root, "main"), "remote", "add", "origin", url); git(join(root, "main"), "commit", "-q", "--allow-empty", "-m", "i");
  git(join(root, "main"), "worktree", "add", "-q", join(root, "wt"), "-b", "side");
  await expect(ensureClone(cfg.mac, realRunner, "wt", url)).rejects.toMatchObject({ status: 409, code: "not-a-repo" });

  mkdirSync(join(root, "main", "inner"));
  cfg.mac.projectRoots = [join(root, "main")];
  await expect(ensureClone(cfg.mac, realRunner, "inner", url)).rejects.toMatchObject({ status: 409, code: "not-a-repo" });
});

test("ensureClone refuses a concurrent clone of the same path from a different url", async () => {
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  const slow: Runner = async (cmd, o) => (cmd.includes("clone") ? (await gate, { code: 128, stdout: "", stderr: "x" }) : realRunner(cmd, o));
  const first = ensureClone(cfg.mac, slow, "web", "https://github.com/o/web.git").catch((e) => e);
  await Bun.sleep(10);
  await expect(ensureClone(cfg.mac, slow, "web", "https://github.com/o/other.git")).rejects.toMatchObject({ code: "clone-in-progress" });
  release();
  expect(await first).toMatchObject({ code: "clone-failed" });
});

test("fs errors surface as MacHostError fs-failed", async () => {
  cfg.mac.projectRoots = [realRoot];
  Bun.spawnSync(["chmod", "500", realRoot]);
  try {
    if (process.getuid?.() !== 0) await expect(createProject(cfg.mac, realRunner, "x")).rejects.toMatchObject({ status: 500, code: "fs-failed" });
  } finally { Bun.spawnSync(["chmod", "700", realRoot]); }
});
