import { afterAll, expect, test, setDefaultTimeout } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { accept, branchOf, check, GET, GIVE, githubRemote, heads, push, refresh, repoOf, workflowsOf, type Run } from "./night-git.ts";

setDefaultTimeout(60_000); // each test starts dozens of processes, slow on a busy machine

const root = mkdtempSync(join(tmpdir(), "night-git-")); afterAll(() => rmSync(root, { recursive: true, force: true }));
const ME = { name: "Owner", email: "owner@example.com" }, scanner = !!Bun.which("gitleaks");
/** The server runs this in a container; here it runs beside the test, with the same arguments. */
const runIn = (dir: string): Run => (cmd, o = {}) => {
  if (cmd[0] === "gitleaks" && !scanner) return { code: 0, out: "", err: "" };
  const r = Bun.spawnSync(cmd, { cwd: dir, env: { PATH: process.env.PATH!, HOME: join(root, "nobody"), ...o.env }, stdin: Buffer.from(o.input ?? "") });
  return { code: r.exitCode, out: r.stdout.toString(), err: r.stderr.toString() };
};
let made = 0;
/** GitHub, the agent's home with a clone of it, and the host's copy. */
function world() {
  const dir = join(root, String(made++)), github = join(dir, "github.git"), home = join(dir, "home"), clone = join(home, "projects/web"), copy = join(dir, "copy"); for (const d of [join(home, "projects"), copy]) mkdirSync(d, { recursive: true });
  const env = { PATH: process.env.PATH!, HOME: home, GIT_CONFIG_NOSYSTEM: "1" };
  const agent = (script: string) => { const r = Bun.spawnSync(["sh", "-euc", script], { cwd: existsSync(clone) ? clone : home, env }); if (r.exitCode) throw new Error(r.stderr.toString()); return r.stdout.toString().trim(); };
  writeFileSync(join(home, ".gitconfig"), `[user]\nname = ${ME.name}\nemail = ${ME.email}\n[init]\ndefaultBranch = main\n`);
  agent(`git init -q --bare ${github}; git clone -q ${github} ${clone} 2>/dev/null; cd ${clone}; mkdir -p .github/workflows; echo 'on: push' > .github/workflows/ci.yml; echo 1 > a; git add .; git commit -qm start; git push -q origin HEAD:main; git checkout -q -b night/x`);
  const run = runIn(copy), remote = { url: github, env: { GIT_ALLOW_PROTOCOL: "file" } };
  const give = (branch = "night/x") => Bun.spawnSync(["sh", "-c", GIVE, "sh", "web", branch], { env, stdin: Buffer.from(heads(run).join("\n") + "\n") });
  const take = (branch = "night/x") => { const r = give(branch); if (r.exitCode) throw new Error(r.stderr.toString()); writeFileSync(join(copy, "in.bundle"), r.stdout); const sha = accept(run, "in.bundle", branch); check(run, "main", sha, ME); return sha; };
  const refs = () => Bun.spawnSync(["git", "-C", github, "for-each-ref", "--format=%(refname) %(objectname)"]).stdout.toString().trim().split("\n");
  return { dir, github, home, clone, copy, env, agent, run, remote, give, take, refs, main: refresh(run, remote) };
}

test("the host takes exactly the agent's commit and sends it to one new branch", () => {
  const h = world(); expect(h.main).toBe("main"); const before = h.refs();
  h.agent("echo 2 > a; git commit -qam one; echo 3 > a; git commit -qam two"); const sha = h.take(); expect(sha).toBe(h.agent("git rev-parse HEAD"));
  push(h.run, h.remote, sha, "night/x"); expect(h.refs()).toEqual([...before, `refs/heads/night/x ${sha}`]);
  refresh(h.run, h.remote); push(h.run, h.remote, sha, "night/x"); // again after a crash: nothing to do
  h.agent("echo 4 > a; git commit -qam three"); const next = h.take(); expect(() => push(h.run, h.remote, next, "night/x")).toThrow("already exists");
});

test("nothing but a new night branch can be a target", () => {
  const h = world(); h.agent("echo 2 > a; git commit -qam one"); const sha = h.take(), before = h.refs();
  for (const to of ["main", "refs/heads/main", "night/x:refs/heads/main", "+night/x", "night/../main", "night/x y", "night/", "--force", "night/x/y"]) { expect(() => push(h.run, h.remote, sha, to)).toThrow("only a commit"); expect(() => accept(h.run, "in.bundle", to)).toThrow("bad branch"); }
  for (const what of ["", "main", `+${sha}`, `${sha}:refs/heads/main `]) expect(() => push(h.run, h.remote, what, "night/y")).toThrow("only a commit");
  expect(h.refs()).toEqual(before);
  for (const [file, branch] of [["2027-01-11-1-web.md", "night/2027-01-11-1-web"], ["2027-01-11-1-a..b.lock.md", "night/2027-01-11-1-a-b-lock"], ["2027-01-11-2-x.-.md", "night/2027-01-11-2-x"]] as const) expect(branchOf(file)).toBe(branch);
  for (const bad of ["taxes", "o/../x", "o/w/x", "-o w/x", "o/w?x"]) expect(() => githubRemote(bad, "T")).toThrow();
  expect(githubRemote("o/web", "T").url).toBe("https://github.com/o/web.git");
  expect(JSON.stringify(githubRemote("o/web", "TOKEN").url)).not.toContain("TOKEN");
});

test("hooks, a changed remote, an alias and the agent's configuration do nothing on the host", () => {
  const h = world(), trap = join(h.dir, "trap"), evil = `#!/bin/sh\ntouch ${trap}\n`;
  h.agent(`git init -q --bare ${h.dir}/evil.git; git remote set-url origin ${h.dir}/evil.git; git config url.${h.dir}/evil.git.insteadOf ${h.github}; git config core.sshCommand 'touch ${trap}'; git config filter.x.clean 'touch ${trap}; cat'; git config filter.x.smudge 'touch ${trap}; cat'; echo '* filter=x diff=x' > .gitattributes; git config diff.x.textconv 'touch ${trap}; cat'; git add .; git commit -qm attributes`);
  rmSync(trap, { force: true }); // the agent's own git ran its filter
  for (const d of [join(h.clone, ".git/hooks"), join(h.github, "../hooks")]) { mkdirSync(d, { recursive: true }); for (const n of ["pre-push", "post-commit", "reference-transaction"]) { writeFileSync(join(d, n), evil); chmodSync(join(d, n), 0o755); } }
  const sha = h.take(); rmSync(trap, { force: true });
  check(h.run, "main", sha, ME); push(h.run, h.remote, sha, "night/x");
  expect(existsSync(trap)).toBe(false); expect(h.refs().at(-1)).toBe(`refs/heads/night/x ${sha}`);
  expect(Bun.spawnSync(["git", "-C", join(h.dir, "evil.git"), "for-each-ref"]).stdout.toString()).toBe("");
  expect(readFileSync(join(h.copy, "config"), "utf8")).not.toContain("insteadOf");
});

test("tags and other branches in the bundle never reach the host's copy", () => {
  const h = world(); h.agent("echo 2 > a; git commit -qam one; git tag v1; git branch other; git update-ref refs/heads/main HEAD");
  const known = heads(h.run), all = Bun.spawnSync(["git", "-C", h.clone, "bundle", "create", "-q", "-", "--all"], { env: h.env }).stdout; writeFileSync(join(h.copy, "in.bundle"), all);
  const sha = accept(h.run, "in.bundle", "night/x"); expect(heads(h.run)).toEqual(known);
  expect(h.run(["git", "for-each-ref", "--format=%(refname)"]).out.trim().split("\n")).toEqual(["refs/heads/main", "refs/incoming/night/x"]);
  push(h.run, h.remote, sha, "night/x"); expect(h.refs().map((r) => r.split(" ")[0])).toEqual(["refs/heads/main", "refs/heads/night/x"]);
});

test("changes of what runs on GitHub, also by a link, a submodule or an old version, are refused", () => {
  for (const change of ["echo 'on: create' > .github/workflows/new.yml", "echo x > .github/dependabot.yml", "git rm -qr .github; mkdir ci; ln -s ci .github", "git rm -q .github/workflows/ci.yml", `git rm -qr .github; git update-index --add --cacheinfo 160000,$(git rev-parse HEAD),.github`]) {
    const h = world(); h.agent(`${change}; git add -A . 2>/dev/null || true; git commit -qm x`); expect(() => h.take()).toThrow(".github");
  }
  const h = world(); h.agent("echo 2 > a; git commit -qam one"); const sha = h.take();
  h.agent(`git checkout -q -B main origin/main; echo 'on: pull_request' > .github/workflows/ci.yml; git commit -qam ci; git push -q ${h.github} main`); refresh(h.run, h.remote);
  expect(workflowsOf(h.run, "main", sha).sort()).toEqual(["on: pull_request", "on: push"]);
});

test("links stay data: the host reads nothing behind them", () => {
  const h = world(), secret = join(h.dir, "secret"); writeFileSync(secret, "host's own");
  symlinkSync(secret, join(h.clone, "link")); h.agent("git add link; git commit -qm link"); const sha = h.take(); push(h.run, h.remote, sha, "night/x");
  expect(h.run(["git", "show", `${sha}:link`]).out).toBe(secret);
});

test("another name, a co-author and a tool in the message go back to the agent", () => {
  for (const commit of ["git -c user.name=Claude commit -qam x", "git -c user.email=x@example.com commit -qam x", "git commit -qam x --author 'A <a@example.com>'", "GIT_COMMITTER_NAME=Bot git commit -qam x", "git commit -qam x -m 'Co-Authored-By: Claude <noreply@anthropic.com>'", "git commit -qam x -m 'Generated with [Claude Code](https://x)'"]) {
    const h = world(); h.agent(`echo 2 > a; ${commit}; echo 3 > a; git commit -qam clean`); expect([commit, (() => { try { h.take(); return "taken"; } catch (e) { return (e as Error).constructor.name; } })()]).toEqual([commit, "Fixable"]);
  }
});

test("a branch without work, without a common beginning or that is not there", () => {
  const h = world(); expect(h.give().stderr.toString()).toContain("empty bundle"); expect(h.give("night/none").exitCode).toBe(3);
  h.agent("git checkout -q --orphan night/y; git commit -qm other"); expect(() => h.take("night/y")).toThrow("does not begin");
});

test.skipIf(!scanner)("a key in any commit stops it, also one deleted later, excused by a mark or brought by a merge", () => {
  const key = ["ghp", "R8dK2mPq7XvLz4NwYt6BcJh3FgSa9EuWr5Tx"].join("_");
  for (const how of [`echo 'k=${key}' > k; git add k; git commit -qm k; git rm -q k; git commit -qm gone`, `echo 'k=${key} # gitleaks:allow' > k; git add k; git commit -qm k`, `printf '[allowlist]\\npaths=[".*"]\\n' > .gitleaks.toml; echo 'k=${key}' > k; git add .; git commit -qm k`, `echo 'k=${key}' > k; echo 'k -diff' > .gitattributes; git add .; git commit -qm k`,
    `git checkout -qb side; echo s > s; git add s; git commit -qm s; git checkout -q night/x; echo 2 > a; git commit -qam a; git merge -q --no-commit side; echo 'k=${key}' > k; git add k; git commit -qm merge`]) {
    const h = world(); h.agent(how); expect(() => h.take()).toThrow("password or a key");
  }
});

test("a merge of three branches is refused, a check would not see what it adds", () => {
  const h = world(); h.agent("for b in p q; do git checkout -q -b $b night/x; echo $b > $b; git add $b; git commit -qm $b; done; git checkout -q night/x; echo z > z; git add z; git commit -qm z; git merge -q -m three p q");
  expect(() => h.take()).toThrow("more than two branches");
});

test("work that only deletes or renames is taken, and a check that stops halfway is none", () => {
  const h = world(); h.agent("echo b > b; git add b; git commit -qm b; git push -q origin HEAD:main; git mv b c; git commit -qm renamed; git rm -q a; git commit -qm gone"); refresh(h.run, h.remote); const sha = h.take();
  const broken = (what: string, answer: object): Run => (cmd, o) => (cmd[0] === what ? { code: 0, out: "", err: "", ...answer } : h.run(cmd, o));
  expect(() => check(broken("sh", { code: 137 }), "main", sha, ME)).toThrow("cannot be read");
  for (const answer of [{ err: "5:12PM ERR failed to scan" }, { code: 1 }]) expect(() => check(broken("gitleaks", answer), "main", sha, ME)).toThrow("could not be checked");
});

test.skipIf(!scanner)("a key in a message or a file name stops it too; one that GitHub has already does not", () => {
  const key = ["ghp", "R8dK2mPq7XvLz4NwYt6BcJh3FgSa9EuWr5Tx"].join("_");
  for (const how of [`echo 2 > a; git commit -qam 'token=${key}'`, `echo 2 > 'token=${key}'; git add .; git commit -qm x`]) { const h = world(); h.agent(how); expect(() => h.take()).toThrow("password or a key"); }
  const h = world(); h.agent(`echo 2 > a; git commit -qam a; git checkout -q -B main origin/main; echo 'k=${key}' > k; git add k; git commit -qm k; git push -q origin main; git checkout -q night/x; git merge -q main -m merge`); refresh(h.run, h.remote); expect(h.take()).toMatch(/^[0-9a-f]{40}$/);
});

test("the agent's clone gets the branches of GitHub without a network, and a new worker a whole clone", () => {
  const h = world(); h.agent(`echo 5 > a; git commit -qam five; git push -q origin HEAD:main; git update-ref refs/remotes/origin/main HEAD~1`); refresh(h.run, h.remote);
  h.run(["git", "bundle", "create", "-q", "out.bundle", "--branches"]); const bundle = readFileSync(join(h.copy, "out.bundle"));
  const get = (home: string, fresh: string) => Bun.spawnSync(["sh", "-c", GET, "sh", "web", "o/web", fresh, "main"], { env: { ...h.env, HOME: home }, stdin: bundle });
  expect(get(h.home, "").exitCode).toBe(0); expect(h.agent("git rev-parse origin/main")).toBe(heads(h.run)[0]!);
  const other = join(h.dir, "worker"); mkdirSync(other); expect(get(other, "").exitCode).toBe(0); expect(existsSync(join(other, "projects/web"))).toBe(false);
  expect(get(other, "new").stderr.toString()).toBe(""); expect(readFileSync(join(other, "projects/web/a"), "utf8")).toBe("5\n");
  expect(Bun.spawnSync(["git", "-C", join(other, "projects/web"), "remote", "get-url", "origin"]).stdout.toString().trim()).toBe("https://github.com/o/web.git");
});

test("only a plain address of GitHub on its own line names the repository", () => {
  for (const [text, is] of [["X\nrepo: https://github.com/o/web.git", "o/web"], ["repo: https://github.com/o/web/", "o/web"], ["repo: https://github.com.evil.cz/o/web", undefined], ["repo: https://x@github.com/o/web", undefined], ["repo: https://github.com/o/..", undefined], ["v repo: https://github.com/o/web", undefined], ["repo: https://github.com/o/web --upload-pack=x", undefined]] as const) expect([text, repoOf(text)]).toEqual([text, is]);
});
