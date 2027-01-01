// What a push can set off. While an area works at night it cannot reach GitHub at all (orca-project night-github); the host
// sends its work in the morning, only to a new branch night/… . Here is decided whether that alone would deploy something
// or run the agent's code where there are secrets. What nobody can tell counts as yes.

/** An application in Coolify that follows a repository. `push`: a push to `branch` deploys it; `previews`: a pull request does. */
export interface AutoDeploy { repository: string; branch: string; id?: number; push: boolean; previews: boolean }
/** GitHub's API; undefined for 403 and 404, everything else that failed throws. */
export type Github = (path: string) => Promise<any>;

/** The last two parts of any address, because Coolify keeps `owner/repo`, https and ssh addresses. */
const short = (address: string) => /([^/:]+\/[^/:]+?)(\.git)?\/*$/.exec(address.trim().toLowerCase())?.[1] ?? address;

/** Git servers other than GitHub whose login the area keeps at night, unless the owner answered for them in NAME.night. Coolify
 *  wins over that answer: a push to what it follows deploys. */
export function otherServers(hosts: string[], harmless: string[], allowed: string[], apps: AutoDeploy[]): string[] {
  const bad = new Set<string>();
  for (const host of hosts) {
    if (!harmless.includes(host)) bad.add(host);
    const mine = allowed.filter((a) => a.startsWith(`${host}/`));
    for (const a of apps) if (a.push && mine.some((m) => short(m) === short(a.repository) || (m.endsWith("/*") && short(a.repository).startsWith(`${m.split("/").at(-2)}/`)))) bad.add(short(a.repository));
  }
  return [...bad].sort();
}

// None of these follows from a new branch or a new pull request.
const ELSEWHERE = ["workflow_dispatch", "repository_dispatch", "schedule", "workflow_call", "release", "merge_group", "issues"];
const reads = (p: unknown) => p === "read-all" || (!!p && typeof p === "object" && Object.values(p).every((v) => v === "read" || v === "none"));

/** Why a new night/… branch with a pull request must not start this workflow; undefined when it does not, or when it only tests:
 *  on GitHub's own machine, with a token that reads, without secrets. */
export function workflowDanger(text: string, tokenReads: boolean): string | undefined {
  let file: any;
  try { file = Bun.YAML.parse(text); } catch { return "a workflow cannot be read"; }
  const on = file?.on ?? file?.true;
  if (!on || !file.jobs || typeof file.jobs !== "object") return "a workflow cannot be read";
  const events: Record<string, any> = typeof on === "string" ? { [on]: null } : Array.isArray(on) ? Object.fromEntries(on.map((e) => [String(e), null])) : on;
  let starts = false;
  for (const [name, how] of Object.entries(events)) {
    if (ELSEWHERE.includes(name)) continue;
    if (name === "push") {
      const branches = typeof how?.branches === "string" ? [how.branches] : how?.branches;
      // `tags` alone means no branch at all. A pattern could mean night/… too, so only plain names count.
      if (Array.isArray(branches) ? branches.length && branches.every((b) => typeof b === "string" && /^[\w./-]+$/.test(b) && !b.startsWith("night/")) : how && "tags" in how && !("branches-ignore" in how)) continue;
    } else if (name !== "pull_request") return `a workflow starts on ${name}`;
    starts = true;
  }
  if (!starts) return undefined;
  if (/\bsecrets\b/i.test(text.replace(/\bsecrets\.GITHUB_TOKEN\b/g, ""))) return "a workflow that would start uses secrets";
  for (const job of Object.values(file.jobs) as any[]) {
    if (typeof job?.["runs-on"] !== "string" || !/^(ubuntu|macos|windows)-[\w.-]+$/.test(job["runs-on"])) return "a workflow would run outside GitHub's own machines";
    if (job.environment !== undefined) return "a workflow that would start deploys to an environment";
    const rights = job.permissions ?? file.permissions;
    if (rights === undefined ? !tokenReads : !reads(rights)) return "a workflow that would start can write to the repository";
  }
  return undefined;
}

/** Why the host must not send a night/… branch to this repository. `workflows` are the files of every version that could run. */
export async function branchDanger(github: Github, name: string, apps: AutoDeploy[], workflows: string[]): Promise<string | undefined> {
  const repo = await github(`repos/${name}`);
  if (!repo) return "GitHub does not show the repository";
  if (String(repo.full_name).toLowerCase() !== name.toLowerCase()) return "the repository has another name now";
  if (repo.archived) return "the repository is archived";
  // What is public once cannot be taken back, and nobody has read it yet.
  if (repo.private !== true) return "the repository is public";
  // Ids, because a renamed repository keeps deploying under its old name.
  for (const a of apps) if ((a.id === repo.id || short(a.repository) === name.toLowerCase()) && (a.previews || (a.push && a.branch.startsWith("night/")))) return "Coolify would build a preview of it";
  const [hooks, deployments, rights] = await Promise.all(["hooks?per_page=100", "deployments?per_page=1", "actions/permissions/workflow"].map((p) => github(`repos/${name}/${p}`)));
  if (!Array.isArray(hooks) || hooks.some((h) => h.active && h.events?.some((e: string) => ["push", "create", "pull_request", "*"].includes(e)))) return "a webhook would be told about it";
  // Vercel, Netlify and the like leave deployments behind.
  if (!Array.isArray(deployments) || deployments.length) return "something else than Coolify deploys it";
  for (const text of workflows) { const why = workflowDanger(text, rights?.default_workflow_permissions === "read"); if (why) return why; }
  return undefined;
}
