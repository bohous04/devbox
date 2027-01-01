// The host's side of git for the night shift. An agent commits in its worker to a branch night/…; the host takes the commits as
// a bundle into its own bare copy, checks them there and in the morning sends exactly that commit to a new branch.
// Nothing from a repository runs here: there is no checkout, the copy has only the host's configuration, and the files an agent
// wrote are read as data. Every command runs in `run`, on the server a throwaway container without rights.

export interface Ran { code: number; out: string; err: string }
/** In the bare copy. `net`: with a network. `env` must not show up in a list of processes. */
export type Run = (cmd: string[], o?: { net?: boolean; env?: Record<string, string>; input?: string }) => Ran;
export interface Identity { name: string; email: string }
/** Must not go to GitHub; trying again changes nothing. */
export class Refused extends Error {}
/** Something the agent can put right itself; `cs` is for the owner's report. */
export class Fixable extends Error { constructor(text: string, readonly cs: string) { super(text); } }

const ENV = { GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_TERMINAL_PROMPT: "0", GIT_NO_REPLACE_OBJECTS: "1", GIT_ATTR_NOSYSTEM: "1" };
const SHA = /^[0-9a-f]{40}$/, BRANCH = /^night\/[A-Za-z0-9-]{1,120}$/, REPO = /^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/;
const MAX_COMMITS = 200;
/** Where the agent's commits lie in the copy. Not under refs/heads, which mean "GitHub has this". */
const INCOMING = "refs/incoming/";

export const branchOf = (file: string) => `night/${file.replace(/\.md$/, "").replace(/[^A-Za-z0-9-]+/g, "-").replace(/-+$/, "")}`;
/** `repo: https://github.com/OWNER/REPO` on a line of its own. */
export function repoOf(idea: string): string | undefined {
  const m = /^repo:[ \t]*https:\/\/github\.com\/([A-Za-z0-9-]+\/[A-Za-z0-9._-]+?)(?:\.git)?\/?[ \t]*$/im.exec(idea);
  return m && !/\/\.{1,2}$/.test(m[1]!) ? m[1] : undefined;
}

const raw = (run: Run, args: string[], o: { net?: boolean; env?: Record<string, string>; input?: string } = {}) =>
  run(["git", "-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", "-c", "gc.auto=0", "-c", "maintenance.auto=false", ...args], { ...o, env: { ...ENV, GIT_ALLOW_PROTOCOL: "file", ...o.env } });
function git(run: Run, args: string[], o = {}): string {
  const r = raw(run, args, o);
  if (r.code !== 0) throw new Error(`git ${args[0]} failed: ${r.err.trim().slice(0, 300)}`);
  return r.out.trim();
}
/** Address and login of GitHub. The address is made here, never read from a repository. */
export interface Remote { url: string; env: Record<string, string> }
export function githubRemote(repo: string, token: string): Remote {
  if (!REPO.test(repo)) throw new Error("not a repository on GitHub");
  return { url: `https://github.com/${repo}.git`, env: { GIT_ALLOW_PROTOCOL: "https", GIT_CONFIG_COUNT: "2",
    GIT_CONFIG_KEY_0: "http.https://github.com/.extraheader", GIT_CONFIG_VALUE_0: `Authorization: Basic ${Buffer.from(`x-access-token:${token}`).toString("base64")}`,
    GIT_CONFIG_KEY_1: "http.followRedirects", GIT_CONFIG_VALUE_1: "false" } };
}

/** The branches of GitHub as they are now; returns the main one. */
export function refresh(run: Run, remote: Remote): string {
  git(run, ["init", "-q", "--bare", "."]);
  const main = /^ref: refs\/heads\/([\w./-]+)\tHEAD$/m.exec(git(run, ["ls-remote", "--symref", remote.url, "HEAD"], { net: true, env: remote.env }))?.[1];
  if (!main) throw new Error("GitHub does not say which branch is the main one");
  git(run, ["fetch", "-q", "--prune", "--no-tags", "--no-write-fetch-head", remote.url, "+refs/heads/*:refs/heads/*"], { net: true, env: remote.env });
  git(run, ["symbolic-ref", "HEAD", `refs/heads/${main}`]);
  return main;
}
/** The main branch as `refresh` last saw it. */
export const mainOf = (run: Run) => git(run, ["symbolic-ref", "--short", "HEAD"]);
export const heads = (run: Run) => git(run, ["for-each-ref", "--format=%(objectname)", "refs/heads"]).split("\n").filter((l) => SHA.test(l));

/** Runs in the agent's container, in its clone: the commit of the branch, then what the host does not have. The output is data. */
export const GIVE = `set -eu
cd ~/projects/"$1" 2>/dev/null || exit 3
git rev-parse --verify -q "refs/heads/$2^{commit}" >/dev/null 2>&1 || exit 3
known=$(while read -r sha; do git cat-file -e "$sha^{commit}" 2>/dev/null && printf '^%s\\n' "$sha"; done; true)
printf '%s\\n' "$known" "refs/heads/$2" | sed '/^$/d' | git bundle create -q - --stdin`;
/** The same way back: the branches of GitHub, for a clone that cannot fetch. */
export const GET = `set -eu
mkdir -p ~/projects; f=$(mktemp); trap 'rm -f "$f"' EXIT; cat > "$f"; d=~/projects/$1
if [ ! -e "$d/.git" ]; then [ "$3" = new ] || exit 0; git init -q "$d"; git -C "$d" remote add origin "https://github.com/$2.git"; fi
git -C "$d" fetch -q "$f" '+refs/heads/*:refs/remotes/origin/*'
git -C "$d" remote set-head origin "$4"
[ "$3" != new ] || git -C "$d" checkout -q -b "$4" --track "origin/$4"`;

/** Takes the bundle `file`, which lies in the copy, and returns the commit. */
export function accept(run: Run, file: string, branch: string): string {
  if (!BRANCH.test(branch)) throw new Error("bad branch");
  const ref = INCOMING + branch, r = raw(run, ["-c", "transfer.fsckObjects=true", "fetch", "-q", "--no-tags", "--no-write-fetch-head", "--no-recurse-submodules", `./${file}`, `+refs/heads/${branch}:${ref}`]);
  if (r.code !== 0) throw new Error(`the commits cannot be taken: ${r.err.trim().slice(0, 200)}`);
  return git(run, ["rev-parse", "--verify", `${ref}^{commit}`]);
}

const AI = /^\s*(co-authored-by|claude-session|assisted-by|generated-by)\s*:|generated (with|by) \W*(claude|codex|gpt|gemini|grok|ai\b)/im;
/** Everything a person would want to know before these commits get the owner's name on GitHub. */
export function check(run: Run, main: string, sha: string, who: Identity): void {
  const fresh = [sha, "--not", "--branches"];
  const log = git(run, ["log", "--no-show-signature", "--format=%H%x00%an%x00%ae%x00%cn%x00%ce%x00%B%x01", ...fresh, "--"]).split("\x01").map((l) => l.trimStart()).filter(Boolean).map((l) => l.split("\0"));
  if (!log.length) throw new Fixable("the branch has no new commit", "na větvi není žádná nová změna");
  if (log.length > MAX_COMMITS) throw new Fixable(`the branch has ${log.length} new commits, it does not seem to begin at the main branch`, "větev nezačíná na hlavní větvi");
  for (const [id, an, ae, cn, ce, text] of log) {
    if (an !== who.name || cn !== who.name || ae !== who.email || ce !== who.email) throw new Fixable(`commit ${id!.slice(0, 9)} is not by ${who.name} <${who.email}>`, "změny nejsou podepsané tvým jménem");
    if (AI.test(text!)) throw new Fixable(`the message of commit ${id!.slice(0, 9)} names a co-author or a tool`, "popis změny uvádí spoluautora nebo nástroj");
  }
  const base = mergeBase(run, main, sha);
  // The branch decides which workflows run for it, so it has to have the ones of the main branch, also as a link or a submodule.
  if (tree(run, base) !== tree(run, sha)) throw new Fixable("the branch changes something in .github, which only the owner may do", "mění automatiku na GitHubu, to smíš jen ty");
  // git shows nothing of what a merge of three or more branches adds.
  if (git(run, ["rev-list", "--min-parents=3", ...fresh, "--"]).trim()) throw new Fixable("the branch has a merge of more than two branches", "slučuje víc než dvě větve najednou");
  // Everything below is worth nothing when git stops halfway, and gitleaks does not say so.
  const shown = ["--remerge-diff", "--text", ...fresh];
  if (run(["sh", "-c", 'ulimit -v 1000000; git "$@" > /dev/null', "sh", "-c", "core.hooksPath=/dev/null", "-c", "core.packedGitWindowSize=32m", "-c", "core.packedGitLimit=256m", "log", "-p", "-U0", ...shown], { env: ENV }).code !== 0) throw new Error("the commits cannot be read");
  // Inline marks and a configuration in the repository would let the agent excuse a find. Merges show only what they add themselves.
  const scan = (what: string[], input?: string) => {
    const r = run(["gitleaks", ...what, "--no-banner", "--no-color", "--redact", "--ignore-gitleaks-allow", "--exit-code", "9"], { env: ENV, input });
    if (r.code === 9) throw new Fixable("gitleaks found something like a password or a key in the commits", "ve změnách je něco, co vypadá jako heslo nebo klíč");
    if (r.code !== 0 || / (ERR|FTL) /.test(r.err)) throw new Error("the commits could not be checked for passwords");
  };
  scan(["git", ".", `--log-opts=${shown.join(" ")}`]);
  scan(["stdin"], git(run, ["log", "--format=%B", "--name-only", "-m", ...fresh, "--"]));
}
function mergeBase(run: Run, main: string, sha: string): string {
  const r = raw(run, ["merge-base", `refs/heads/${main}`, sha]);
  if (r.code !== 0) throw new Fixable("the branch does not begin at the main branch of this repository", "větev nezačíná na hlavní větvi");
  return r.out.trim();
}
const tree = (run: Run, sha: string) => git(run, ["ls-tree", sha, "--", ".github"]);

/** The workflows GitHub could run for the branch: those it holds and those of the main branch today. */
export function workflowsOf(run: Run, main: string, sha: string): string[] {
  return [...new Set([`refs/heads/${main}`, sha].flatMap((at) => git(run, ["ls-tree", "-r", "-z", "--name-only", at, "--", ".github/workflows/"]).split("\0").filter((p) => /\.ya?ml$/i.test(p)).map((p) => git(run, ["show", `${at}:${p}`]))))];
}

/** Sends one commit to one new branch. Never with force, never to anything that exists. */
export function push(run: Run, remote: Remote, sha: string, branch: string): void {
  if (!SHA.test(sha) || !BRANCH.test(branch)) throw new Error("only a commit to night/… is ever sent");
  const there = raw(run, ["rev-parse", "-q", "--verify", `refs/heads/${branch}`]).out.trim();
  if (there === sha) return; // an earlier try got through
  if (there) throw new Refused("the branch already exists");
  git(run, ["push", "-q", "--no-verify", "--no-signed", "--no-follow-tags", "--recurse-submodules=no", remote.url, `${sha}:refs/heads/${branch}`], { net: true, env: remote.env });
}
