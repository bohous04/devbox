import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { adoptWorktree, cloneBare, releaseAdoptedRegistrations, createSessionBare, defaultBranch, ensureWorktree, fetchBackBranches, pullWithRebase, trackRemote } from "../src/git";
import { setUntrustedGitRoots } from "../src/safeGit";
import { sessionBareMounts } from "../src/sessions";
import { sh } from "./helpers/sh";

// DEVBOX-182: every new worktree session gets its own bare clone, so no container can write the repo's
// shared one. Real git throughout: what matters is what git in the session can and cannot do.
async function repo(): Promise<{ root: string; url: string; seed: string; main: string }> {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "devd-sb-")));
  const url = join(root, "origin.git");
  sh(root, "git", "init", "--bare", "-b", "main", url);
  const seed = join(root, "seed");
  sh(root, "git", "init", "-b", "main", seed);
  sh(seed, "git", "config", "user.email", "t@t"); sh(seed, "git", "config", "user.name", "t");
  writeFileSync(join(seed, "f.txt"), "x\n");
  sh(seed, "git", "add", "."); sh(seed, "git", "commit", "-m", "init");
  sh(seed, "git", "push", url, "HEAD:main");
  const main = join(root, "acme", "app.git");
  mkdirSync(join(root, "acme"));
  await cloneBare(url, main);
  await trackRemote(main);
  return { root, url, seed, main };
}

const commit = (dir: string, file: string, msg: string) => {
  sh(dir, "git", "config", "user.email", "t@t"); sh(dir, "git", "config", "user.name", "t");
  writeFileSync(join(dir, file), `${msg}\n`);
  sh(dir, "git", "add", "."); sh(dir, "git", "commit", "-m", msg);
};
const rev = (dir: string, ref: string) => sh(dir, "git", "rev-parse", "--verify", "--quiet", ref).stdout.trim();
const looseObjects = (bare: string) =>
  readdirSync(join(bare, "objects")).filter((d) => /^[0-9a-f]{2}$/.test(d)).flatMap((d) => readdirSync(join(bare, "objects", d)));

test("a session's own bare borrows the repo's objects and starts from its origin refs", async () => {
  const { root, url, main } = await repo();
  writeFileSync(join(main, "devbox-sparse-checkout"), "/*\n!/assets/\n");
  const own = join(root, "_sessions", "dev-acme-app-2.git");

  await createSessionBare(main, own, "main", "session/app-2");

  // Nothing copied: the objects come through the alternate (a 35 GB repo must not be duplicated per session).
  expect(readFileSync(join(own, "objects", "info", "alternates"), "utf8").trim()).toBe(join(main, "objects"));
  expect(looseObjects(own)).toEqual([]);
  expect(readdirSync(join(own, "objects", "pack"))).toEqual([]);
  // Upstream, not the repo's bare clone: pulls and pushes from the session go to the real remote.
  expect(sh(own, "git", "config", "remote.origin.url").stdout.trim()).toBe(url);
  expect(rev(own, "refs/remotes/origin/main")).toBe(rev(main, "refs/remotes/origin/main"));
  // A session on its own branch gets no copy of the repo's local default branch: ending would only
  // bring it back again, and its unpushed commits would show once per session in the report.
  expect(rev(own, "refs/heads/main")).toBe("");
  expect(await defaultBranch(own)).toBe("main");
  // The storage guard client reads these from the session's common dir.
  expect(readFileSync(join(own, "devbox-sparse-checkout"), "utf8")).toBe("/*\n!/assets/\n");
  expect(existsSync(join(own, "devbox-checkout-slots"))).toBe(true);
});

test("a worktree of the own bare sits on its branch and pulls from upstream", async () => {
  const { root, seed, url, main } = await repo();
  const own = join(root, "_sessions", "dev-acme-app-2.git");
  const wt = join(root, "_sessions", "dev-acme-app-2");
  await createSessionBare(main, own, "main", "session/app-2");
  expect(await ensureWorktree(own, wt, "session/app-2", "main")).not.toBe("ok");
  expect(sh(wt, "git", "rev-parse", "--abbrev-ref", "HEAD").stdout.trim()).toBe("session/app-2");
  expect(sh(wt, "git", "rev-parse", "--path-format=absolute", "--git-common-dir").stdout.trim()).toBe(own);

  commit(seed, "g.txt", "remote");
  sh(seed, "git", "push", url, "HEAD:main");
  commit(wt, "local.txt", "session work");
  expect((await pullWithRebase(wt)).status).toBe("clean");
  expect(existsSync(join(wt, "g.txt"))).toBe(true);
  expect(existsSync(join(wt, "local.txt"))).toBe(true);
  // New objects land in the session's bare, never in the repo's.
  expect(sh(main, "git", "cat-file", "-e", `${rev(wt, "HEAD")}^{commit}`).code).not.toBe(0);
});

test("the base session's default branch starts at the repo's, tracks origin and pulls", async () => {
  const { root, seed, url, main } = await repo();
  const own = join(root, "_sessions", "dev-acme-app.git");
  const wt = join(root, "_sessions", "dev-acme-app");
  await createSessionBare(main, own, "main", null);
  await ensureWorktree(own, wt, null, "main");
  expect(sh(wt, "git", "rev-parse", "--abbrev-ref", "HEAD").stdout.trim()).toBe("main");
  expect(rev(wt, "HEAD")).toBe(rev(main, "refs/heads/main"));
  expect(sh(wt, "git", "rev-parse", "--abbrev-ref", "@{u}").stdout.trim()).toBe("origin/main");
  commit(seed, "new.txt", "upstream moved");
  sh(seed, "git", "push", url, "HEAD:main");
  expect((await pullWithRebase(wt)).status).toBe("clean");
  expect(existsSync(join(wt, "new.txt"))).toBe(true);
});

test("end brings every branch back: fast-forward under its name, anything else under ended/", async () => {
  const { root, main } = await repo();
  const own = join(root, "_sessions", "dev-acme-app-2.git");
  const wt = join(root, "_sessions", "dev-acme-app-2");
  await createSessionBare(main, own, "main", "session/app-2");
  await ensureWorktree(own, wt, "session/app-2", "main");
  sh(wt, "git", "checkout", "-q", "-b", "fix/side");       // a branch the agent made itself
  commit(wt, "side.txt", "side work");
  const side = rev(wt, "HEAD");
  sh(wt, "git", "checkout", "-q", "session/app-2");
  commit(wt, "a.txt", "work");
  // The repo already has an unrelated `session/app-2` (diverged): it must not be overwritten.
  const other = sh(main, "git", "commit-tree", "-p", "main", "-m", "other", `${rev(main, "main")}^{tree}`).stdout.trim();
  sh(main, "git", "update-ref", "refs/heads/session/app-2", other);

  const moved = await fetchBackBranches(main, own, new Date(Date.UTC(2026, 11, 4, 17, 30, 5)));

  expect(rev(main, "refs/heads/session/app-2")).toBe(other);
  expect(rev(main, "refs/heads/ended/session/app-2-20261204-173005")).toBe(rev(wt, "HEAD"));
  expect(rev(main, "refs/heads/fix/side")).toBe(side);
  expect(moved).toEqual([
    { branch: "fix/side", to: "fix/side" },
    { branch: "session/app-2", to: "ended/session/app-2-20261204-173005" },
  ]);
  // An end resumed after a devd restart runs this again: what is already back is not duplicated.
  expect(await fetchBackBranches(main, own, new Date(Date.UTC(2026, 11, 4, 18, 0, 0)))).toEqual([]);
});

afterEach(() => setUntrustedGitRoots(null));

// The review's data-loss case: a shared (tainted) session's own bare is refused by safeGit, and an agent
// can put keys safeGit refuses into its config. The branches must still come back — they are read from
// the repo's side, whose config devd trusts.
// A session that made no commits still leaves its branch in the repo's bare clone, as before DEVBOX-182.
test("a session branch without commits of its own comes back under its name", async () => {
  const { root, main } = await repo();
  const own = join(root, "_sessions", "dev-acme-app-2.git");
  const wt = join(root, "_sessions", "dev-acme-app-2");
  await createSessionBare(main, own, "main", "session/app-2");
  await ensureWorktree(own, wt, "session/app-2", "main");
  expect(await fetchBackBranches(main, own, new Date())).toEqual([{ branch: "session/app-2", to: "session/app-2" }]);
  expect(rev(main, "refs/heads/session/app-2")).toBe(rev(wt, "HEAD"));
});

test("branches come back from a restricted own bare with a hostile config", async () => {
  const { root, main } = await repo();
  const own = join(root, "_sessions", "dev-acme-app-2.git");
  const wt = join(root, "_sessions", "dev-acme-app-2");
  await createSessionBare(main, own, "main", "session/app-2");
  await ensureWorktree(own, wt, "session/app-2", "main");
  commit(wt, "a.txt", "work");
  sh(own, "git", "config", "url.git@example.com:.insteadOf", "https://example.com/");
  setUntrustedGitRoots(() => [own, wt]);

  expect(await fetchBackBranches(main, own, new Date())).toEqual([{ branch: "session/app-2", to: "session/app-2" }]);
  expect(rev(main, "refs/heads/session/app-2")).toBe(rev(wt, "HEAD"));
});

test("a branch named like a remote-tracking ref comes back under its full name", async () => {
  const { root, main } = await repo();
  const own = join(root, "_sessions", "dev-acme-app-2.git");
  const wt = join(root, "_sessions", "dev-acme-app-2");
  await createSessionBare(main, own, "main", "session/app-2");
  await ensureWorktree(own, wt, "session/app-2", "main");
  commit(wt, "a.txt", "work");
  sh(wt, "git", "branch", "origin/main");                   // ambiguous with refs/remotes/origin/main

  const moved = await fetchBackBranches(main, own, new Date());
  expect(moved).toContainEqual({ branch: "origin/main", to: "origin/main" });
  expect(rev(main, "refs/heads/origin/main")).toBe(rev(wt, "HEAD"));
});

test("an own bare whose alternates were redirected is refused, not fetched from", async () => {
  const { root, main } = await repo();
  const own = join(root, "_sessions", "dev-acme-app-2.git");
  await createSessionBare(main, own, "main", "session/app-2");
  writeFileSync(join(own, "objects", "info", "alternates"), "/srv/dev/other/repo.git/objects\n");
  await expect(fetchBackBranches(main, own, new Date())).rejects.toThrow(/alternates/);
});

test("a branch an old-shape session has checked out in the repo's bare is kept under ended/", async () => {
  const { root, main } = await repo();
  const oldWt = join(root, "_sessions", "dev-acme-app");
  sh(main, "git", "worktree", "add", oldWt, "main");
  const own = join(root, "_sessions", "dev-acme-app-3.git");
  const wt = join(root, "_sessions", "dev-acme-app-3");
  await createSessionBare(main, own, "main", null);
  await ensureWorktree(own, wt, null, "main");
  // Unchanged: nothing to bring back (git would refuse the checked-out branch even at the same commit).
  expect(await fetchBackBranches(main, own, new Date())).toEqual([]);
  commit(wt, "b.txt", "on main");

  const moved = await fetchBackBranches(main, own, new Date(Date.UTC(2026, 11, 4, 9, 0, 0)));

  expect(moved).toEqual([{ branch: "main", to: "ended/main-20261204-090000" }]);
  expect(rev(main, "refs/heads/ended/main-20261204-090000")).toBe(rev(wt, "HEAD"));
});

test("an own-bare session mounts its bare rw and the repo's objects read-only", () => {
  expect(sessionBareMounts("/srv/dev/acme/app.git", "/srv/dev/_sessions/dev-acme-app-2.git", "/srv/dev/_sessions/dev-acme-app-2")).toEqual([
    "/srv/dev/_sessions/dev-acme-app-2.git:/srv/dev/_sessions/dev-acme-app-2.git",
    "/srv/dev/_sessions/dev-acme-app-2:/srv/dev/_sessions/dev-acme-app-2",
    "/srv/dev/acme/app.git/objects:/srv/dev/acme/app.git/objects:ro",
    // The per-repo checkout limit (storage guard client) must still span every session of the repo.
    "/srv/dev/acme/app.git/devbox-checkout-slots:/srv/dev/_sessions/dev-acme-app-2.git/devbox-checkout-slots",
  ]);
});

// An older session (a worktree of the repo's bare clone) moves onto its own bare clone when its container
// is rebuilt, so it can be shared and stops mounting the repo's bare rw. Nothing the agent had may change.
async function oldSession() {
  const r = await repo();
  const wt = join(r.root, "_sessions", "dev-acme-app-2");
  await ensureWorktree(r.main, wt, "session/app-2", "main");
  commit(wt, "a.txt", "session work");
  sh(wt, "git", "checkout", "-q", "-b", "fix/agent-branch");         // the agent moved to a branch of its own
  sh(wt, "git", "branch", "--set-upstream-to=origin/main");
  commit(wt, "b.txt", "fix work");
  writeFileSync(join(wt, "dirty.txt"), "uncommitted\n");              // and has work in progress
  writeFileSync(join(wt, "f.txt"), "changed\n");
  writeFileSync(join(wt, "staged.txt"), "staged only\n");             // a blob that exists only in the index
  sh(wt, "git", "add", "staged.txt");
  // After the commits: `commit` sets an identity, and a worktree's config is the repo's bare config.
  sh(r.main, "git", "config", "user.name", "Codex"); sh(r.main, "git", "config", "user.email", "codex@example.com");
  return { ...r, wt, own: `${wt}.git` };
}

test("adopting an older session keeps its branch, its work in progress and every branch it could see", async () => {
  const { main, wt, own } = await oldSession();
  const head = rev(wt, "HEAD");
  const status = sh(wt, "git", "status", "--porcelain").stdout;
  const admin = readFileSync(join(wt, ".git"), "utf8").trim().slice("gitdir: ".length);

  await adoptWorktree(main, own, wt, "main");

  expect(readFileSync(join(wt, ".git"), "utf8").trim()).toBe(`gitdir: ${join(own, "worktrees", "dev-acme-app-2")}`);
  expect(sh(wt, "git", "rev-parse", "--git-common-dir").stdout.trim()).toBe(own);
  expect(sh(wt, "git", "rev-parse", "--abbrev-ref", "HEAD").stdout.trim()).toBe("fix/agent-branch");
  expect(rev(wt, "HEAD")).toBe(head);
  expect(sh(wt, "git", "status", "--porcelain").stdout).toBe(status);
  expect(rev(wt, "refs/heads/session/app-2")).toBe(rev(main, "refs/heads/session/app-2"));
  expect(sh(wt, "git", "rev-parse", "--abbrev-ref", "@{upstream}").stdout.trim()).toBe("origin/main");
  expect(sh(wt, "git", "config", "user.name").stdout.trim()).toBe("Codex");
  // The repo's bare keeps the registration, locked and detached: it pins the objects the session still
  // borrows, and no longer holds the session's branch.
  expect(readFileSync(join(admin, "HEAD"), "utf8").trim()).toBe(head);
  expect(existsSync(join(admin, "locked"))).toBe(true);
  expect(sh(main, "git", "worktree", "list", "--porcelain").stdout).not.toContain("branch refs/heads/fix/agent-branch");
  // A gc in the repo's bare (old-shape containers still run one) must not take the staged blob away.
  expect(sh(main, "git", "gc", "--quiet", "--prune=now").code).toBe(0);
  expect(sh(wt, "git", "diff", "--cached", "--name-only").stdout).toContain("staged.txt");
  expect(sh(wt, "git", "fsck", "--no-dangling", "--no-progress").code).toBe(0);
  // Committing still works and lands in the own bare; ending brings it back.
  sh(wt, "git", "add", "."); sh(wt, "git", "commit", "-q", "-m", "after adoption");
  expect(await fetchBackBranches(main, own, new Date(Date.UTC(2026, 11, 5)))).toEqual([{ branch: "fix/agent-branch", to: "fix/agent-branch" }]);
  expect(rev(main, "refs/heads/fix/agent-branch")).toBe(rev(wt, "HEAD"));
  // Once the session's worktree is gone, its pin goes too.
  releaseAdoptedRegistrations(main, own);
  expect(existsSync(admin)).toBe(false);
});

test("adopting again after devd stopped right after the switch finishes instead of refusing", async () => {
  const { main, wt, own } = await oldSession();
  await adoptWorktree(main, own, wt, "main");
  await adoptWorktree(main, own, wt, "main");
  expect(sh(wt, "git", "rev-parse", "--git-common-dir").stdout.trim()).toBe(own);
});

// Agents write the repo's bare config; its branch sections are copied as text, so a crafted name must not
// smuggle an executable key into the adopted session's own bare.
test("adopting copies only plain upstreams, never a key smuggled in through a branch name", async () => {
  const { main, wt, own } = await oldSession();
  // (A key with "=" in it already makes safeGit refuse all host git on the repo; this one gets past it.)
  sh(main, "git", "config", 'branch.x"][alias]y.remote', "origin");
  sh(main, "git", "config", "branch.y.merge", "refs/heads/y\\");
  await adoptWorktree(main, own, wt, "main");
  expect(sh(own, "git", "config", "--list").stdout).not.toMatch(/^alias\./m);
  expect(sh(own, "git", "config", "--list").code).toBe(0);
  expect(sh(own, "git", "config", "--get", "branch.fix/agent-branch.merge").stdout.trim()).toBe("refs/heads/main");
});

test("adopting keeps a sparse checkout sparse", async () => {
  const { main, wt, own } = await oldSession();
  sh(wt, "git", "stash", "-q", "-u");
  sh(wt, "git", "sparse-checkout", "set", "--no-cone", "/f.txt");
  expect(existsSync(join(wt, "a.txt"))).toBe(false);
  await adoptWorktree(main, own, wt, "main");
  // A sparse checkout turns on per-worktree config, where `core.bare` of a shared config would make
  // every worktree of the clone a bare repository ("this operation must be run in a work tree").
  expect(sh(wt, "git", "rev-parse", "--is-inside-work-tree").stdout.trim()).toBe("true");
  expect(sh(wt, "git", "status", "--porcelain").code).toBe(0);
  expect(sh(own, "git", "rev-parse", "--is-bare-repository").stdout.trim()).toBe("true");
  expect(sh(wt, "git", "checkout", "-q", "session/app-2").code).toBe(0);
  expect(existsSync(join(wt, "a.txt"))).toBe(false);
  expect(existsSync(join(wt, "f.txt"))).toBe(true);
});

test("an adoption that cannot finish leaves the older session exactly as it was", async () => {
  const { main, wt, own } = await oldSession();
  const before = readFileSync(join(wt, ".git"), "utf8");
  const admin = before.trim().slice("gitdir: ".length);
  symlinkSync("/etc/passwd", join(admin, "planted"));               // written by the agent through the rw mount

  await expect(adoptWorktree(main, own, wt, "main")).rejects.toThrow(/planted/);

  expect(readFileSync(join(wt, ".git"), "utf8")).toBe(before);
  expect(existsSync(own)).toBe(false);
  expect(existsSync(join(admin, "HEAD"))).toBe(true);
  expect(sh(wt, "git", "status", "--porcelain").code).toBe(0);
});

test("a new session's own bare takes the commit identity the repo's bare clone had", async () => {
  const { root, main } = await repo();
  sh(main, "git", "config", "user.name", "Codex"); sh(main, "git", "config", "user.email", "codex@example.com");
  const own = join(root, "_sessions", "dev-acme-app.git");
  await createSessionBare(main, own, "main", null);
  expect(sh(own, "git", "config", "user.name").stdout.trim()).toBe("Codex");
  expect(sh(own, "git", "config", "user.email").stdout.trim()).toBe("codex@example.com");
});

test("adopting moves the worktrees the agent made inside the session along with it", async () => {
  const { main, wt, own } = await oldSession();
  // As in the container: git writes the container path into the registration.
  sh(wt, "git", "worktree", "add", "-q", "-b", "nested/work", join(wt, ".worktrees", "nested"), "session/app-2");
  writeFileSync(join(main, "worktrees", "nested", "gitdir"), "/workspace/.worktrees/nested/.git\n");
  commit(join(wt, ".worktrees", "nested"), "n.txt", "nested work");
  writeFileSync(join(wt, ".worktrees", "nested", "wip.txt"), "w\n");
  const nestedHead = rev(join(wt, ".worktrees", "nested"), "HEAD");

  await adoptWorktree(main, own, wt, "main");

  const nested = join(wt, ".worktrees", "nested");
  expect(sh(nested, "git", "rev-parse", "--git-common-dir").stdout.trim()).toBe(own);
  expect(rev(nested, "HEAD")).toBe(nestedHead);
  expect(sh(nested, "git", "status", "--porcelain").stdout).toContain("wip.txt");
  expect(readFileSync(join(main, "worktrees", "nested", "HEAD"), "utf8").trim()).toBe(nestedHead);
  // Both pins go when the session ends.
  releaseAdoptedRegistrations(main, own);
  expect(existsSync(join(main, "worktrees", "nested"))).toBe(false);
  expect(existsSync(join(main, "worktrees", "dev-acme-app-2"))).toBe(false);
});

// `git worktree repair` in the repo's bare clone is the documented fix for broken registrations; it must
// not switch an adopted session back onto the stale registration it left there.
test("a repair in the repo's bare clone leaves an adopted session on its own bare", async () => {
  const { main, wt, own } = await oldSession();
  await adoptWorktree(main, own, wt, "main");
  sh(main, "git", "worktree", "repair");
  sh(main, "git", "worktree", "prune");
  expect(sh(wt, "git", "rev-parse", "--git-common-dir").stdout.trim()).toBe(own);
  expect(existsSync(join(main, "worktrees", "dev-acme-app-2", "HEAD"))).toBe(true);    // still pinned
});

// Old-shape containers can write the repo's bare clone: a FIFO there must not freeze devd.
test("a FIFO planted among the repo's registrations neither blocks adoption nor its release", async () => {
  const { main, wt, own } = await oldSession();
  mkdirSync(join(main, "worktrees", "trap"));
  sh(main, "mkfifo", join(main, "worktrees", "trap", "gitdir"));
  await adoptWorktree(main, own, wt, "main");
  releaseAdoptedRegistrations(main, own);
  expect(existsSync(join(main, "worktrees", "trap"))).toBe(true);
});

// The agent writes the registrations' paths: one aimed out of its session must not drag another
// session's worktree into this adoption.
test("adopting never takes a worktree outside the session, however its registration is written", async () => {
  const { main, wt, own, root } = await oldSession();
  const other = join(root, "_sessions", "dev-acme-app-3");
  await ensureWorktree(main, other, "session/app-3", "main");
  const before = readFileSync(join(other, ".git"), "utf8");
  writeFileSync(join(main, "worktrees", "dev-acme-app-3", "gitdir"), `${wt}/../dev-acme-app-3/.git\n`);
  mkdirSync(join(wt, ".worktrees"));
  symlinkSync(other, join(wt, ".worktrees", "link"));
  sh(main, "git", "worktree", "add", "-q", "--detach", join(root, "x"), "main");     // a registration to aim through the link
  writeFileSync(join(main, "worktrees", "x", "gitdir"), "/workspace/.worktrees/link/.git\n");

  await adoptWorktree(main, own, wt, "main");

  expect(readFileSync(join(other, ".git"), "utf8")).toBe(before);
  expect(existsSync(join(own, "worktrees", "dev-acme-app-3"))).toBe(false);
  expect(existsSync(join(own, "worktrees", "x"))).toBe(false);
});
