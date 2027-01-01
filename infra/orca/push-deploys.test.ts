import { expect, test } from "bun:test";
import { branchDanger, otherServers, workflowDanger, type AutoDeploy } from "./push-deploys.ts";

const app = (repository: string, more: Partial<AutoDeploy> = {}): AutoDeploy => ({ repository, branch: "main", push: true, previews: false, ...more });
const job = "jobs:\n  t:\n    runs-on: ubuntu-latest\n    steps: []\n";

test("workflows that a night branch does not start, or that only test, are fine", () => {
  for (const on of ["on: workflow_dispatch", "on:\n  push:\n    branches: [main]", "on:\n  push:\n    branches: main\n    paths: ['src/**']", "on:\n  push:\n    tags: ['v*']", "on:\n  schedule:\n    - cron: '0 1 * * *'"])
    expect([on, workflowDanger(`${on}\n${job}      # secrets.DEPLOY_KEY`, false)]).toEqual([on, undefined]);
  for (const text of ["on: [push, pull_request]\n" + job, "on: pull_request\npermissions:\n  contents: read\n" + job, "on: pull_request\npermissions: read-all\n" + job, "on: pull_request # ${{ secrets.GITHUB_TOKEN }}\n" + job]) expect([text, workflowDanger(text, true)]).toEqual([text, undefined]);
  expect(workflowDanger("on: pull_request\npermissions:\n  contents: read\n" + job, false)).toBeUndefined();
});

test("everything that could deploy, write or read a secret from a night branch is refused", () => {
  for (const text of [
    "on: push\n" + job + "    env: { K: '${{ secrets.KEY }}' }", "on: push\n" + job + "    env: { K: \"${{ secrets['KEY'] }}\" }", "on: push\njobs:\n  d:\n    uses: o/w/.github/workflows/x.yml@main\n    secrets: inherit",
    "on: push\njobs:\n  d:\n    uses: ./.github/workflows/x.yml", "on: push\njobs:\n  d:\n    runs-on: self-hosted", "on: push\njobs:\n  d:\n    runs-on: [self-hosted, linux]", "on: push\njobs:\n  d:\n    runs-on: ${{ matrix.os }}",
    "on: push\npermissions: write-all\n" + job, "on: push\npermissions:\n  id-token: write\n" + job, "on: push\npermissions: read-all\njobs:\n  d:\n    runs-on: ubuntu-latest\n    permissions:\n      contents: write",
    "on: push\njobs:\n  d:\n    runs-on: ubuntu-latest\n    environment: production", "on: pull_request_target\n" + job, "on:\n  workflow_run:\n    workflows: [CI]\n" + job, "on: create\n" + job, "on: check_suite\n" + job,
    "on:\n  push:\n    branches: ['**']\n" + job + "    environment: p", "on:\n  push:\n    branches: ['night/x']\n" + job + "    environment: p", "on:\n  push:\n    branches-ignore: [main]\n    tags: [v1]\n" + job + "    environment: p", "on: [", "", "on: push",
  ]) expect([text, typeof workflowDanger(text, true)]).toEqual([text, "string"]);
  expect(workflowDanger("on: push\n" + job, false)).toContain("write");
});

test("a repository gets a branch only when nothing at all would be deployed by it", async () => {
  const repo = { id: 7, full_name: "o/web", private: true, archived: false };
  const ask = (answers: Record<string, unknown> = {}, apps: AutoDeploy[] = [], workflows: string[] = []) => branchDanger(async (path) => ({ "repos/o/web": repo, "repos/o/web/hooks?per_page=100": [], "repos/o/web/deployments?per_page=1": [], "repos/o/web/actions/permissions/workflow": { default_workflow_permissions: "read" }, ...answers })[path], "o/web", apps, workflows);
  // Coolify deploys main by itself, and the host never sends main.
  expect(await ask({}, [app("https://github.com/O/Web.git"), app("o/other", { previews: true })], ["on: push\n" + job])).toBeUndefined();
  for (const a of [app("git@github.com:o/web.git", { previews: true, push: false }), app("o/old-name", { id: 7, previews: true }), app("o/web", { branch: "night/x" })]) expect(await ask({}, [a])).toContain("Coolify");
  for (const [answers, says] of [
    [{ "repos/o/web": undefined }, "does not show"], [{ "repos/o/web": { ...repo, private: false } }, "public"], [{ "repos/o/web": { ...repo, private: undefined } }, "public"], [{ "repos/o/web": { ...repo, full_name: "o/new" } }, "another name"], [{ "repos/o/web": { ...repo, archived: true } }, "archived"],
    [{ "repos/o/web/hooks?per_page=100": [{ active: true, events: ["pull_request"] }] }, "webhook"], [{ "repos/o/web/hooks?per_page=100": undefined }, "webhook"], [{ "repos/o/web/deployments?per_page=1": [{}] }, "deploys it"], [{ "repos/o/web/deployments?per_page=1": undefined }, "deploys it"],
  ] as [Record<string, unknown>, string][]) expect(await ask(answers)).toContain(says);
  expect(await ask({ "repos/o/web/actions/permissions/workflow": undefined }, [], ["on: push\n" + job])).toContain("write");
});

test("another git server needs the owner's word, and Coolify still wins", () => {
  const hosts = ["git.example.com"], allowed = ["git.example.com/team/*"];
  expect(otherServers([], [], [], [])).toEqual([]); expect(otherServers(hosts, [], allowed, [])).toEqual(hosts); expect(otherServers(hosts, hosts, allowed, [])).toEqual([]);
  expect(otherServers(hosts, hosts, allowed, [app("https://git.example.com/team/web.git")])).toEqual(["team/web"]);
});
