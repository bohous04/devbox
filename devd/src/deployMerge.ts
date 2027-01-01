// The second half of one approval: after the approved commit was deployed and answered the whole time, devd moves the main
// branch to exactly that commit. It only ever moves forward (no merge commit, nothing new to look at), so the branch then
// holds what the owner approved and what runs. When the branch moved in the meantime, nothing is merged and the owner is told.
//
// The order is the safety: a deployment that fails, is returned or cannot be followed is never merged. The other half can
// fail too; then the approved version runs, the branch stays as it was, and a new version has to be asked for again.
import type { Database } from "bun:sqlite";
import { GithubError } from "./github";

type Github = (path: string) => Promise<unknown>;
/** Why the approval does not include the merge. */
export type NoMerge = "not_github" | "auto_deploy" | "no_address" | "other_app" | "others_unknown" | "already" | "not_clean" | "unknown";
export type MergePlan = { repo: string; branch: string; base: string; /** How many commits the branch gets, which can be more than what is new for the application. */ commits: number } | { no: NoMerge };
export type MergeState = "waiting" | "merged" | "not_merged";
/** `deployment`: it did not end well, which the watch says itself. */
export type MergeReason = "deployment" | "main_moved" | "refused" | "late" | "denied";
export interface Merge {
  operation_id: number; project: string; target: string; app: string; repo: string; branch: string; base: string; commit_sha: string;
  state: MergeState; reason: MergeReason | null; since: number;
}

const SHA = /^[a-f0-9]{40}$/, BRANCH = /^(?!.*\.\.)[\w][\w./-]{0,99}$/;
const RUNNING = ["queueing", "building", "watching", "returning"];
/** Long enough for the watch and an outage of GitHub, short enough that nothing moves long after the approval. */
const LIMIT = 4 * 3600_000;
const field = (v: unknown, k: string): unknown => v && typeof v === "object" ? (v as Record<string, unknown>)[k] : undefined;

async function tipOf(github: Github, repo: string, branch: string): Promise<string> {
  const sha = field(field(await github(`repos/${repo}/git/ref/heads/${branch}`), "object"), "sha");
  if (typeof sha !== "string" || !SHA.test(sha)) throw new GithubError("GitHub did not say where the branch is");
  return sha;
}
const relation = async (github: Github, repo: string, from: string, to: string): Promise<unknown> => field(await github(`repos/${repo}/compare/${from}...${to}`), "status");

/** Whether approving a request with these parameters also moves a main branch. */
export function includesMerge(params: string): boolean {
  const { checks } = JSON.parse(params) as { checks?: string };
  return !!checks && "repo" in ((JSON.parse(checks) as { merge?: MergePlan }).merge ?? {});
}
/** What approving would do to the main branch, read from GitHub. Without a certain answer there is no merge. */
export async function planMerge(github: Github, app: { repo?: string; autoDeploy?: boolean; address?: string }, commit: string,
  /** Whether another application deploys by itself from that branch; throws when that cannot be said. */
  others: (repo: string, branch: string) => Promise<boolean>): Promise<MergePlan> {
  if (!app.repo) return { no: "not_github" };
  // Moving the branch would deploy once more, over the deployment that was just checked.
  if (app.autoDeploy !== false) return { no: "auto_deploy" };
  // Nobody could say that the new version works.
  if (!app.address) return { no: "no_address" };
  try {
    const branch = field(await github(`repos/${app.repo}`), "default_branch");
    if (typeof branch !== "string" || !BRANCH.test(branch)) return { no: "unknown" };
    const base = await tipOf(github, app.repo, branch), diff = await github(`repos/${app.repo}/compare/${base}...${commit}`), status = field(diff, "status"), commits = field(diff, "ahead_by");
    if (status === "ahead" && typeof commits === "number" && Number.isSafeInteger(commits) && commits > 0) {
      // The merge would put them into production without a proof and without a watch.
      try { if (await others(app.repo, branch)) return { no: "other_app" }; } catch { return { no: "others_unknown" }; }
      return { repo: app.repo, branch, base, commits };
    }
    return { no: status === "identical" || status === "behind" ? "already" : status === "diverged" ? "not_clean" : "unknown" };
  } catch { return { no: "unknown" }; }
}

/** For every screen that shows only the plan. */
export function describeMerge(m: MergePlan, commit: string): string {
  if ("repo" in m) return `Approving includes the merge: when the application answers for the whole watch after the deployment, devd moves the branch ${m.branch} of ${m.repo} from ${m.base} to ${commit} (${m.commits} commits). If the branch moves in the meantime, nothing is merged.`;
  return `Approving does not include a merge: ${{
    not_github: "the application is not built from a GitHub repository", auto_deploy: "Coolify deploys by itself after a push, so the merge would start another deployment", no_address: "the application has no public address, so nobody could say that the new version works",
    other_app: "another application deploys by itself from the main branch, so the merge would deploy it too", others_unknown: "devd could not check in every Coolify whether another application deploys by itself from the main branch",
    already: "the main branch already contains this version", not_clean: "the main branch contains changes that this version does not have", unknown: "devd could not find out how this version relates to the main branch",
  }[m.no]}.`;
}

export interface DeployMergeDeps {
  db: Database;
  /** How the watch after the deployment goes; undefined when nothing was sent. */
  watch: (operation: number) => { state: string } | undefined;
  github: Github;
  /** Moves the branch forward to `commit`, never anywhere else. */
  move: (repo: string, branch: string, commit: string) => Promise<void>;
  /** Whether the project may still deploy that application. */
  allowed: (m: Pick<Merge, "project" | "target">) => boolean;
  notify: (title: string, message: string, operation: number) => void;
  now?: () => number;
}
/** GitHub decided. Everything else, also its limit of requests, may be different next time. */
const refused = (e: unknown): boolean => e instanceof GithubError && /HTTP 4(?!08|29)\d\d/.test(e.message) && !/rate limit/i.test(e.message);

export function createDeployMerge(d: DeployMergeDeps) {
  const now = d.now ?? Date.now;
  d.db.run(`CREATE TABLE IF NOT EXISTS deploy_merges (
    operation_id INTEGER PRIMARY KEY, project TEXT NOT NULL, target TEXT NOT NULL, app TEXT NOT NULL, repo TEXT NOT NULL, branch TEXT NOT NULL, base TEXT NOT NULL, commit_sha TEXT NOT NULL,
    state TEXT NOT NULL, reason TEXT, since INTEGER NOT NULL)`);
  const WORDS: Record<Exclude<MergeReason, "deployment">, string> = {
    main_moved: "the main branch moved in the meantime. The agent has to prepare a new version and ask again.", refused: "GitHub refused to move the main branch.",
    late: "the merge could not be confirmed within four hours after the approval.", denied: "the project may no longer deploy this application.",
  };
  function end(m: Merge, state: MergeState, reason: MergeReason | null = null): void {
    d.db.query("UPDATE deploy_merges SET state=?, reason=? WHERE operation_id=?").run(state, reason, m.operation_id);
    if (reason && reason !== "deployment") d.notify("Deployed, but not merged", `${m.app}: the approved version runs, but ${WORDS[reason]}`, m.operation_id);
  }
  /** True when the branch has the approved commit, whoever put it there. */
  async function has(m: Merge, tip: string): Promise<boolean> { return tip === m.commit_sha || tip !== m.base && ["ahead", "identical"].includes(String(await relation(d.github, m.repo, m.commit_sha, tip))); }

  async function step(m: Merge): Promise<void> {
    const w = d.watch(m.operation_id);
    if (!w && ["approved", "running"].includes((d.db.query("SELECT status FROM operations WHERE id=?").get(m.operation_id) as { status: string } | null)?.status ?? "")) return;
    if (w && RUNNING.includes(w.state)) return;
    if (w?.state !== "healthy") return end(m, "not_merged", "deployment");
    if (!d.allowed(m)) return end(m, "not_merged", "denied");
    if (now() > m.since + LIMIT) return end(m, "not_merged", "late");
    let tip = await tipOf(d.github, m.repo, m.branch);
    if (await has(m, tip)) return end(m, "merged");
    if (tip !== m.base) return end(m, "not_merged", "main_moved");
    // GitHub itself refuses anything but a move forward. An answer that got lost is looked up by the next pass.
    try { await d.move(m.repo, m.branch, m.commit_sha); }
    catch (e) {
      if (!refused(e)) throw e;
      tip = await tipOf(d.github, m.repo, m.branch);
      return await has(m, tip) ? end(m, "merged") : end(m, "not_merged", tip === m.base ? "refused" : "main_moved");
    }
    if (await has(m, await tipOf(d.github, m.repo, m.branch))) end(m, "merged");
  }
  let running: Promise<void> | null = null;
  async function pass(): Promise<void> {
    for (const m of d.db.query("SELECT * FROM deploy_merges WHERE state='waiting'").all() as Merge[]) {
      try { await step(m); } catch (e) { console.error(`merge after deployment #${m.operation_id}: ${(e as Error).message}`); }
    }
  }
  return {
    /** Before Coolify is asked, so that a crash cannot lose what the owner approved. */
    prepare(p: Pick<Merge, "operation_id" | "project" | "target" | "app" | "commit_sha"> & { plan: Extract<MergePlan, { repo: string }> }): void {
      d.db.query("INSERT INTO deploy_merges (operation_id, project, target, app, repo, branch, base, commit_sha, state, since) VALUES (?,?,?,?,?,?,?,?,'waiting',?)")
        .run(p.operation_id, p.project, p.target, p.app, p.plan.repo, p.plan.branch, p.plan.base, p.commit_sha, now());
    },
    get: (id: number) => d.db.query("SELECT state, reason, branch FROM deploy_merges WHERE operation_id=?").get(id) as Pick<Merge, "state" | "reason" | "branch"> | null ?? undefined,
    tick: (): Promise<void> => (running ??= pass().finally(() => { running = null; })),
  };
}
export type DeployMerge = ReturnType<typeof createDeployMerge>;
