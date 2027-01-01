import { expect, test } from "bun:test";
import { openDb } from "../src/db";
import { createDeployMerge, planMerge, type MergePlan } from "../src/deployMerge";
import type { CoolifyInstance } from "../src/coolify";
import { inspectDeployment } from "../src/deployProof";
import { createDeployWatch } from "../src/deployWatch";
import { GithubError, moveBranch } from "../src/github";

const NEW = "a".repeat(40), BASE = "b".repeat(40), OTHER = "c".repeat(40), HOUR = 3600_000;

/** A repository with one branch; `inside` says which commits contain which. */
function github(o: { tip?: string; relation?: string; down?: boolean; name?: string } = {}) {
  const s = { tip: o.tip ?? BASE, relation: o.relation ?? "ahead", down: o.down ?? false, contains: false, name: o.name ?? "main" };
  return { s, ask: async (path: string): Promise<unknown> => {
    if (s.down) throw new GithubError("gh api timed out");
    if (path === "repos/acme/shop") return { default_branch: s.name };
    if (path === `repos/acme/shop/git/ref/heads/${s.name}`) return { object: { sha: s.tip } };
    if (path === `repos/acme/shop/compare/${s.tip}...${NEW}`) return { status: s.relation, ahead_by: 3 };
    if (path === `repos/acme/shop/compare/${NEW}...${s.tip}`) return { status: s.contains ? "ahead" : "diverged" };
    throw new GithubError(`unexpected ${path}`);
  } };
}
const none = async () => false;
const app = { repo: "acme/shop", autoDeploy: false, address: "https://shop.example.com/" } as const;

test("a merge is offered only when the branch would become exactly the deployed commit and nothing else deploys by it", async () => {
  expect(await planMerge(github().ask, app, NEW, none)).toEqual({ repo: "acme/shop", branch: "main", base: BASE, commits: 3 });
  expect(await planMerge(github().ask, app, NEW, async () => true)).toEqual({ no: "other_app" });
  expect(await planMerge(github().ask, app, NEW, async () => { throw new Error("down"); })).toEqual({ no: "others_unknown" });
  const cases: [string, Parameters<typeof github>[0], object][] = [
    ["already", { relation: "identical" }, {}], ["already", { relation: "behind" }, {}], ["not_clean", { relation: "diverged" }, {}], ["unknown", { relation: "?" }, {}], ["unknown", { down: true }, {}], ["unknown", { tip: "x" }, {}],
    ["unknown", { name: "../../x" }, {}], ["auto_deploy", {}, { autoDeploy: true }], ["auto_deploy", {}, { autoDeploy: undefined }], ["no_address", {}, { address: undefined }], ["not_github", {}, { repo: undefined }],
  ];
  for (const [no, g, a] of cases) expect([no, g, a, await planMerge(github(g).ask, { ...app, ...a }, NEW, none)]).toEqual([no, g, a, { no }] as never);
});

function harness() {
  const db = openDb(":memory:"), g = github(), notes: string[] = [], moved: string[] = [];
  const s = { now: 1e12, watch: "building" as string | undefined, allowed: true, move: async (_repo: string, _branch: string, commit: string) => { g.s.tip = commit; } };
  const merge = createDeployMerge({ db, now: () => s.now, github: g.ask, allowed: () => s.allowed, watch: () => s.watch ? { state: s.watch } : undefined, notify: (t) => notes.push(t),
    move: async (repo, branch, commit) => { moved.push(`${repo} ${branch} ${commit}`); await s.move(repo, branch, commit); } });
  const { id } = db.query("INSERT INTO operations (ts, session_id, op, params, status) VALUES (1,'orca-alpha','deploy','{}','executed') RETURNING id").get() as { id: number };
  merge.prepare({ operation_id: id, project: "alpha", target: "acme/app1", app: "Shop", commit_sha: NEW, plan: { repo: "acme/shop", branch: "main", base: BASE, commits: 3 } as Extract<MergePlan, { repo: string }> });
  return { db, id, g: g.s, s, notes, moved, merge, get: () => { const m = merge.get(id)!; return [m.state, m.reason]; } };
}

test("the branch moves only after the application answered the whole time, and to that commit", async () => {
  const h = harness();
  for (const state of ["queueing", "building", "watching"]) { h.s.watch = state; await h.merge.tick(); expect([state, h.moved, h.get()]).toEqual([state, [], ["waiting", null]]); }
  h.s.watch = "healthy"; await h.merge.tick(); await h.merge.tick();
  expect(h.moved).toEqual([`acme/shop main ${NEW}`]);
  expect([h.get(), h.notes]).toEqual([["merged", null], []]);
});

test("a deployment that did not end well is never merged", async () => {
  for (const state of ["returned", "return_failed", "broken", "build_failed", "wrong_version", "stopped"]) {
    const h = harness(); h.s.watch = state; await h.merge.tick(); h.s.watch = "healthy"; await h.merge.tick();
    expect([state, h.moved, h.get()]).toEqual([state, [], ["not_merged", "deployment"]]);
  }
  // Nothing was sent, so there is no watch; while it is being sent there is none yet either.
  const h = harness(); h.s.watch = undefined;
  h.db.run("UPDATE operations SET status='running'"); await h.merge.tick(); expect(h.get()[0]).toBe("waiting");
  h.db.run("UPDATE operations SET status='failed'"); await h.merge.tick(); expect(h.get()).toEqual(["not_merged", "deployment"]);
});

test("a branch that moved is left alone and the owner is told; one that already has the commit is done", async () => {
  const h = harness(); h.s.watch = "healthy"; h.g.tip = OTHER; await h.merge.tick();
  expect([h.moved, h.get(), h.notes]).toEqual([[], ["not_merged", "main_moved"], ["Deployed, but not merged"]]);
  for (const change of [(x: ReturnType<typeof harness>) => { x.g.tip = NEW; }, (x: ReturnType<typeof harness>) => { x.g.tip = OTHER; x.g.contains = true; }]) {
    const x = harness(); x.s.watch = "healthy"; change(x); await x.merge.tick();
    expect([x.moved, x.get()]).toEqual([[], ["merged", null]]);
  }
});

test("a refusal ends it, no answer is tried again, a lost answer is looked up", async () => {
  const refused = harness(); refused.s.watch = "healthy"; refused.s.move = async () => { throw new GithubError("gh api failed: gh: Reference update failed (HTTP 422)"); };
  await refused.merge.tick(); expect([refused.get(), refused.notes]).toEqual([["not_merged", "refused"], ["Deployed, but not merged"]]);
  // Somebody was faster by a moment: GitHub refuses, and the branch says why.
  const race = harness(); race.s.watch = "healthy"; race.s.move = async () => { race.g.tip = OTHER; throw new GithubError("gh api failed: gh: Update is not a fast forward (HTTP 422)"); };
  await race.merge.tick(); expect(race.get()).toEqual(["not_merged", "main_moved"]);

  const lost = harness(); lost.s.watch = "healthy"; lost.s.move = async () => { lost.g.tip = NEW; throw new GithubError("gh api timed out"); };
  await lost.merge.tick(); expect(lost.get()[0]).toBe("waiting"); await lost.merge.tick(); expect([lost.moved.length, lost.get()]).toEqual([1, ["merged", null]]);

  const down = harness(); down.s.watch = "healthy"; down.g.down = true; await down.merge.tick(); expect(down.get()[0]).toBe("waiting");
  for (const text of ["gh: rate limit exceeded (HTTP 403)", "gh: x (HTTP 502)"]) { down.g.down = false; down.s.move = async () => { throw new GithubError(text); }; await down.merge.tick(); expect(down.get()[0]).toBe("waiting"); }
  down.s.now += 4 * HOUR + 1; await down.merge.tick(); expect([down.get(), down.notes]).toEqual([["not_merged", "late"], ["Deployed, but not merged"]]);

  const denied = harness(); denied.s.watch = "healthy"; denied.s.allowed = false; await denied.merge.tick(); expect([denied.moved, denied.get()]).toEqual([[], ["not_merged", "denied"]]);
});

test("no merge while another application, in any Coolify, deploys by itself from the same branch", async () => {
  type App = { uuid: string; git_repository?: string | null; git_branch?: string; auto?: boolean | null };
  const ask = async (other: App | null, o: { broken?: string } = {}) => {
    const apps: Record<string, App[]> = { "one.example": [{ uuid: "app1", git_repository: "acme/shop", git_branch: "main", auto: false }], "two.example": other ? [other] : [] };
    const { checks } = await inspectDeployment({ github: async (p) => p === "repos/acme/shop" ? { default_branch: "main" } : p.includes("/git/ref/") ? { object: { sha: BASE } } : p.includes("/compare/") ? { status: "ahead", ahead_by: 3, files: [] } : [],
      instances: () => ({ one: { name: "one", url: "https://one.example", token: "T", headers: {} }, two: { name: "two", url: "https://two.example", token: "T", headers: {} } }),
      fetch: async (r) => { const u = new URL(r.url), id = u.pathname.split("/").at(-1)!, mine = apps[u.host]!;
        if (o.broken && r.url.endsWith(o.broken)) return new Response("", { status: 500 });
        if (u.pathname.includes("/deployments/")) return Response.json({ deployments: [] });
        // As Coolify: the list has no settings.
        if (id === "applications") return Response.json(mine.map(({ auto: _, ...a }) => a));
        const { auto, ...a } = mine.find((x) => x.uuid === id)!; return Response.json({ ...a, fqdn: "https://shop.example.com", settings: { is_auto_deploy_enabled: auto } }); } },
    { instance: "one", application: "app1", commit: NEW }, { returns: false, merge: true });
    return checks.merge && "no" in checks.merge ? checks.merge.no : "merge";
  };
  expect(await ask(null)).toBe("merge");
  for (const git_repository of ["acme/shop", "https://github.com/Acme/Shop.git", "git@github.com:acme/shop.git", "https://github.com/acme/shop/"]) expect([git_repository, await ask({ uuid: "app2", git_repository, git_branch: "main", auto: true })]).toEqual([git_repository, "other_app"]);
  expect(await ask({ uuid: "app1", git_repository: "acme/shop", git_branch: "main", auto: true })).toBe("other_app"); // the same id in another Coolify
  expect(await ask({ uuid: "app2", git_repository: "acme/shop", git_branch: "main", auto: null })).toBe("other_app");
  for (const x of [{ auto: false }, { git_branch: "dev" }, { git_repository: "acme/shop-two" }, { git_repository: "big-acme/shop" }, { git_repository: null }]) expect([x, await ask({ uuid: "app2", git_repository: "acme/shop", git_branch: "main", auto: true, ...x })]).toEqual([x, "merge"]);
  expect(await ask(null, { broken: "two.example/api/v1/applications" })).toBe("others_unknown");
  expect(await ask({ uuid: "app2", git_repository: "acme/shop", git_branch: "main", auto: false }, { broken: "/applications/app2" })).toBe("others_unknown");
  expect(await ask({ uuid: "app2" })).toBe("others_unknown");
});

test("with the real watch: a gap in watching never ends in a merge before 15 whole minutes were watched", async () => {
  const run = async (what: string, gap: (s: { now: number; up: boolean; coolify: boolean; locked: boolean }, tick: (n: number) => Promise<void>, restart: () => void) => Promise<void>, ends: string[]) => {
    const db = openDb(":memory:"), g = github(), s = { now: 1e12, up: true, coolify: true, locked: false };
    db.run("INSERT INTO operations (id, ts, session_id, op, params, status) VALUES (1,1,'orca-alpha','deploy','{}','executed')");
    const make = () => createDeployWatch({ db, now: () => s.now, probe: async () => s.up, allowed: () => true, redeploy: async () => "x", notify: () => {},
      instances: (): Record<string, CoolifyInstance> => s.locked ? {} : { acme: { name: "acme", url: "https://c.example", token: "T", headers: {} } },
      fetch: async (r) => { if (!s.coolify) throw new Error("down"); const x = { deployment_uuid: "new", status: "finished", commit: NEW, pull_request_id: 0 }; return Response.json(r.url.includes("/applications/") ? { deployments: [x] } : x); } });
    let watch = make();
    const merge = createDeployMerge({ db, now: () => s.now, github: g.ask, allowed: () => true, watch: (id) => watch.get(id), notify: () => {}, move: async (_r, _b, c) => { g.s.tip = c; } });
    watch.prepare({ operation_id: 1, project: "alpha", instance: "acme", application: "app1", app: "Shop", commit_sha: NEW, previous_sha: "", address: "https://shop.example.com/", before: "old" }, true);
    merge.prepare({ operation_id: 1, project: "alpha", target: "acme/app1", app: "Shop", commit_sha: NEW, plan: { repo: "acme/shop", branch: "main", base: BASE, commits: 3 } });
    watch.settle(1, { deployment: "new" });
    const tick = async (n: number) => { for (let i = 0; i < n; i++) { s.now += 30_000; await watch.tick(); await merge.tick(); } };
    await tick(1); await gap(s, tick, () => { watch = make(); });
    await tick(29); expect([what, g.s.tip]).toEqual([what, BASE]);
    await tick(4); expect([what, watch.get(1)!.state, merge.get(1)!.state, g.s.tip === NEW]).toEqual([what, ...ends, ends[1] === "merged"] as never);
  };
  await run("Coolify unreachable", async (s, tick) => { s.coolify = false; await tick(32); s.coolify = true; }, ["healthy", "merged"]);
  await run("devd down 20 minutes", async (s, _t, restart) => { s.now += 20 * 60_000; restart(); }, ["healthy", "merged"]);
  await run("devd down 3 hours", async (s, _t, restart) => { s.now += 3 * HOUR; restart(); }, ["stopped", "not_merged"]);
  await run("vault locked, page down", async (s, tick) => { s.locked = true; s.up = false; await tick(29); s.up = true; s.locked = false; }, ["healthy", "merged"]);
  await run("vault never unlocked", async (s, tick) => { s.locked = true; await tick(10); }, ["watching", "waiting"]);
});

test("GitHub is asked to move the branch forward only", async () => {
  const calls: string[][] = [];
  await moveBranch("acme/shop", "main", NEW, (_cwd, ...cmd) => { calls.push(cmd); return { code: 0, stdout: "{}", stderr: "" }; });
  expect(calls).toEqual([["gh", "api", "-X", "PATCH", "repos/acme/shop/git/refs/heads/main", "-f", `sha=${NEW}`, "-F", "force=false"]]);
  await expect(moveBranch("acme/shop", "main", NEW, () => ({ code: 1, stdout: "", stderr: "gh: no (HTTP 422)" }))).rejects.toThrow("HTTP 422");
});
