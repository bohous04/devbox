import { expect, test } from "bun:test";
import { deployingRepos, type Reach } from "./push-deploys.ts";

let made = 0;
const repo = (name: string, more: object = {}) => ({ id: ++made, full_name: name, default_branch: "main", has_pages: false, archived: false, permissions: { admin: false, push: true }, ...more });
const file = (text: string) => ({ content: Buffer.from(text).toString("base64") });
/** A repository of its own answers everything harmlessly unless a test says otherwise. */
function reach(repos: ReturnType<typeof repo>[], answers: Record<string, unknown> = {}, more: Partial<Reach> = {}): Reach {
  return {
    logins: [{ host: "github.com", token: "T" }], harmless: [], autoDeploys: [], ...more,
    github: async (_t, path) => {
      if (path in answers) { if (answers[path] instanceof Error) throw answers[path]; return answers[path]; }
      if (path.startsWith("user/repos")) return repos;
      if (path.includes("/hooks") || path.includes("/deployments") || path.includes("/rules/")) return [];
      if (path.includes("/actions/workflows")) return { total_count: 0, workflows: [] };
      return undefined;
    },
  };
}

test("a repository that Coolify deploys on a push stops the night, whatever the owner wrote and however it is spelled", async () => {
  for (const repository of ["o/shop", "https://github.com/O/Shop.git", "git@github.com:o/shop.git"])
    expect(await deployingRepos(reach([repo("o/shop"), repo("o/lib")], {}, { autoDeploys: [{ repository, branch: "main" }], harmless: ["github.com/o/shop"] }))).toEqual(["o/shop"]);
  expect(await deployingRepos(reach([repo("o/shop")]))).toEqual([]);
  expect(await deployingRepos(reach([repo("o/shop", { permissions: { admin: false, push: false } })], {}, { autoDeploys: [{ repository: "o/shop", branch: "main" }] }))).toEqual([]);
});

test("the rule on the deployed branch lets it through only when the login can neither bypass nor delete it", async () => {
  const run = (bypass: string, admin: boolean, type = "update", branch = "main") => deployingRepos(reach([repo("o/shop", { permissions: { admin, push: true } })],
    { "repos/o/shop/rules/branches/main": [{ type, ruleset_id: 5 }], "repos/o/shop/rulesets/5": { current_user_can_bypass: bypass } }, { autoDeploys: [{ repository: "o/shop", branch }] }));
  expect(await run("never", false)).toEqual([]);
  for (const bad of [run("always", false), run("never", true), run("never", false, "pull_request"), run("never", false, "update", "production")]) expect(await bad).toEqual(["o/shop"]);
});

test("every other way a push can deploy, and everything that cannot be found out", async () => {
  const flow = (text: string) => ({ "repos/o/a/actions/workflows?per_page=100": { total_count: 1, workflows: [{ state: "active", path: ".github/workflows/x.yml" }] }, "repos/o/a/contents/.github/workflows/x.yml?ref=main": file(text) });
  for (const [name, r] of Object.entries({
    pages: reach([repo("o/a", { has_pages: true })]), hook: reach([repo("o/a")], { "repos/o/a/hooks?per_page=100": [{ active: true, events: ["push"] }] }), hidden: reach([repo("o/a")], { "repos/o/a/hooks?per_page=100": undefined }),
    vercel: reach([repo("o/a")], { "repos/o/a/deployments?per_page=1": [{}] }), workflow: reach([repo("o/a")], flow("on: [push]")), unreadable: reach([repo("o/a")], { "repos/o/a/actions/workflows?per_page=100": undefined }),
  })) { expect([name, await deployingRepos(r)]).toEqual([name, ["o/a"]]); expect([name, await deployingRepos({ ...r, harmless: ["github.com/o/a"] })]).toEqual([name, []]); }
  expect(await deployingRepos(reach([repo("o/a")], flow("on: pull_request")))).toEqual([]);
  await expect(deployingRepos(reach([], { "user/repos?per_page=100&page=1": undefined }))).rejects.toThrow();
  await expect(deployingRepos(reach([repo("o/a")], { "repos/o/a/deployments?per_page=1": new Error("500") }))).rejects.toThrow();
});

test("a closed main does not hide what a branch or a tag starts", async () => {
  const run = (text: string, more: Record<string, unknown> = {}, own: object = {}) => deployingRepos(reach([repo("o/a", own)], {
    "repos/o/a/rules/branches/main": [{ type: "update", ruleset_id: 5 }], "repos/o/a/rulesets/5": { current_user_can_bypass: "never" },
    "repos/o/a/actions/workflows?per_page=100": { total_count: 1, workflows: [{ state: "active", path: "x.yml" }] }, "repos/o/a/contents/x.yml?ref=main": file(text), ...more }));
  for (const text of ["on: push", "on: [push]", "on:\n  push:", "on:\n  push:\n    tags: ['v*']", "on:\n  push:\n    branches: [main]\n    tags: ['v*']", "on:\n  push:\n    branches: [main, production]", "on:\n  push:\n    branches: ['release/**']",
    "on:\n  push:\n    branches-ignore: [main]", "on: create", "on:\n  workflow_run:\n    workflows: [CI]", "on: [", ""]) expect([text, await run(text)]).toEqual([text, ["o/a"]]);
  for (const text of ["on:\n  push:\n    branches: [main]", "on:\n  push:\n    branches: main\n    paths: ['src/**']", "on: pull_request # not push"]) expect([text, await run(text)]).toEqual([text, []]);
  const quiet = "on: pull_request", pages = (branch: string) => run(quiet, { "repos/o/a/pages": { build_type: "legacy", source: { branch } } }, { has_pages: true });
  expect([await pages("main"), await pages("gh-pages"), await run(quiet, { "repos/o/a/deployments?per_page=1": [{}] })]).toEqual([[], ["o/a"], ["o/a"]]);
});

test("a renamed repository is found by its id", async () => {
  const now = repo("o/new");
  expect(await deployingRepos(reach([now], {}, { autoDeploys: [{ repository: "o/old", branch: "main", id: now.id }] }))).toEqual(["o/new"]);
  expect(await deployingRepos(reach([now], { "repos/o/old": now }, { autoDeploys: [{ repository: "https://github.com/o/old.git", branch: "main" }] }))).toEqual(["o/new"]);
  expect(await deployingRepos(reach([now], {}, { autoDeploys: [{ repository: "o/old", branch: "main", id: 999_999 }] }))).toEqual([]);
});

test("another git server needs the owner's word, and Coolify still wins", async () => {
  const other = { logins: [{ host: "git.example.com", token: "T" }], allowed: ["git.example.com/team/*"] };
  expect(await deployingRepos(reach([], {}, other))).toEqual(["git.example.com"]);
  expect(await deployingRepos(reach([], {}, { ...other, harmless: ["git.example.com"] }))).toEqual([]);
  expect(await deployingRepos(reach([], {}, { ...other, harmless: ["git.example.com"], autoDeploys: [{ repository: "https://git.example.com/team/web.git", branch: "main" }] }))).toEqual(["team/web"]);
});
