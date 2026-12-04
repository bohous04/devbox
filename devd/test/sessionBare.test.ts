import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cloneBare, createSessionBare, defaultBranch, ensureWorktree, fetchBackBranches, pullWithRebase, trackRemote } from "../src/git";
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
