// Before a night shift: could an agent of the area put something into production just by pushing to a main branch? devd
// cannot refuse a push, it goes to GitHub. What nobody can tell counts as yes; the owner can answer for a repository.

export interface AutoDeploy { repository: string; branch: string; id?: number }
export interface Reach {
  /** NAME.repos: HOST/OWNER/REPO or HOST/OWNER/*, without https://. Undefined when the area may open any. */
  allowed?: string[];
  /** Every token the area has, with its host. */
  logins: { host: string; token: string }[];
  /** What the owner answered for: HOST/OWNER/REPO, or HOST for a git server that is not GitHub. */
  harmless: string[];
  /** Applications that Coolify deploys on a push. */
  autoDeploys: AutoDeploy[];
  /** GitHub's API; undefined for 403 and 404, everything else that failed throws. */
  github: (token: string, path: string) => Promise<any>;
}

/** The last two parts of any address, because Coolify keeps `owner/repo`, https and ssh addresses. */
const short = (address: string) => /([^/:]+\/[^/:]+?)(\.git)?\/*$/.exec(address.trim().toLowerCase())?.[1] ?? address;

/** Only an `update` rule stops both a push and a merge. An admin's token could delete the rule, so it stops none of theirs. */
async function closed(r: Reach, token: string, repo: any, branch: string): Promise<boolean> {
  if (repo.permissions?.admin !== false) return false;
  const rules = await r.github(token, `repos/${repo.full_name}/rules/branches/${encodeURIComponent(branch)}`);
  for (const rule of Array.isArray(rules) ? rules : []) {
    if (rule.type !== "update" || rule.parameters?.update_allows_fetch_and_merge) continue;
    if ((await r.github(token, `repos/${repo.full_name}/rulesets/${rule.ruleset_id}`))?.current_user_can_bypass === "never") return true;
  }
  return false;
}

/** The only branches whose push starts this workflow; none when a push does not start it, undefined when any branch or a tag may. */
function pushedBranches(text: string): string[] | undefined {
  let on: any;
  try { const file = Bun.YAML.parse(text) as any; on = file?.on ?? file?.true; } catch { return undefined; }
  if (!on) return undefined;
  const events: Record<string, any> = typeof on === "string" ? { [on]: null } : Array.isArray(on) ? Object.fromEntries(on.map((e) => [String(e), null])) : on;
  // Both follow from a push: a new branch or tag, and another workflow that ended.
  if ("create" in events || "workflow_run" in events) return undefined;
  if (!("push" in events)) return [];
  const push = events.push ?? {}, branches = typeof push.branches === "string" ? [push.branches] : push.branches;
  // With `branches` alone a tag does not start it. A pattern can mean a branch that does not exist yet.
  if (!Array.isArray(branches) || !branches.length || "tags" in push || "tags-ignore" in push) return undefined;
  return branches.every((b) => typeof b === "string" && /^[\w./-]+$/.test(b)) ? branches : undefined;
}

async function mayDeploy(r: Reach, token: string, repo: any): Promise<boolean> {
  const name = short(repo.full_name), main: string = repo.default_branch;
  // Ids, because a renamed repository keeps deploying under its old name.
  for (const a of r.autoDeploys) if ((a.id === repo.id || short(a.repository) === name) && !(await closed(r, token, repo, a.branch))) return true;
  if (r.harmless.includes(`github.com/${name}`)) return false;
  // A closed main saves only what nothing but main can start; every other branch and every tag is still open.
  const get = (path: string) => r.github(token, `repos/${repo.full_name}/${path}`);
  if (repo.has_pages !== false) {
    const pages = await get("pages");
    if (pages?.build_type !== "legacy" || typeof pages.source?.branch !== "string" || !(await closed(r, token, repo, pages.source.branch))) return true;
  }
  const [hooks, deployments, workflows] = await Promise.all([get("hooks?per_page=100"), get("deployments?per_page=1"), get("actions/workflows?per_page=100")]);
  // Vercel, Netlify and the like leave deployments behind; webhooks are visible to admins only.
  if (!Array.isArray(hooks) || hooks.some((h) => h.active && h.events?.some((e: string) => e === "push" || e === "*")) || !Array.isArray(deployments) || deployments.length) return true;
  if (!workflows || workflows.total_count > workflows.workflows.length) return true;
  for (const w of workflows.workflows) {
    if (w.state !== "active") continue;
    const text = (await get(`contents/${w.path.split("/").map(encodeURIComponent).join("/")}?ref=${encodeURIComponent(main)}`))?.content;
    if (typeof text !== "string") return true;
    for (const branch of pushedBranches(Buffer.from(text, "base64").toString()) ?? [""]) if (!branch || !(await closed(r, token, repo, branch))) return true;
  }
  return false;
}

/** Names of repositories where a push may deploy; empty when the night is safe. */
export async function deployingRepos(r: Reach): Promise<string[]> {
  const bad = new Set<string>(), seen: { token: string; repo: any }[] = [];
  for (const { host, token } of r.logins) {
    if (host !== "github.com") {
      // No way to ask every git server, so the owner answers for it as a whole, but not against Coolify.
      const mine = r.allowed?.filter((a) => a.startsWith(`${host}/`)) ?? [];
      const hit = r.autoDeploys.filter((a) => mine.some((m) => short(m) === short(a.repository) || (m.endsWith("/*") && short(a.repository).startsWith(`${m.split("/").at(-2)}/`))));
      for (const a of hit) bad.add(short(a.repository));
      if (!r.harmless.includes(host)) bad.add(host);
      continue;
    }
    // A login reaches more than the area may open, and `git push` asks nobody.
    const repos = new Map<number, any>();
    for (let page = 1; ; page++) {
      const some = await r.github(token, `user/repos?per_page=100&page=${page}`);
      if (!Array.isArray(some)) throw new Error("GitHub does not say what the login of the area can write to");
      for (const repo of some) repos.set(repo.id, repo);
      if (some.length < 100) break;
    }
    for (const a of r.allowed ?? []) {
      const name = /^github\.com\/([^/*]+\/[^/*]+)$/.exec(a)?.[1];
      const repo = name && await r.github(token, `repos/${name}`);
      if (repo) repos.set(repo.id, repo);
    }
    // GitHub answers an old name with the repository of today. One the login does not see it cannot write to either.
    for (const a of r.autoDeploys) if (a.id === undefined && /^[\w.-]+\/[\w.-]+$/.test(short(a.repository))) a.id = (await r.github(token, `repos/${short(a.repository)}`))?.id;
    for (const repo of repos.values()) if (!repo.archived && repo.permissions?.push !== false) seen.push({ token, repo });
  }
  await Promise.all(Array.from({ length: 8 }, async () => {
    for (let next = seen.pop(); next; next = seen.pop()) if (await mayDeploy(r, next.token, next.repo)) bad.add(short(next.repo.full_name));
  }));
  return [...bad].sort();
}
