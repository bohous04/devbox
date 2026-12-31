import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import type { CoolifyInstance } from "../src/coolify";
import { createDeployWatch } from "../src/deployWatch";
import { createOperationExec } from "../src/operationExec";

const A = "a".repeat(40), B = "b".repeat(40), MIN = 60_000;
type Dep = { deployment_uuid: string; status: string; commit: string; pull_request_id: number };
const dep = (deployment_uuid: string, status: string, commit: string, pull_request_id = 0): Dep => ({ deployment_uuid, status, commit, pull_request_id });
function harness() {
  const s = { now: 1_000_000, up: true, coolify: true, locked: false, allowed: true, redeploy: "ok" as "ok" | "lost" | "refused" | "denied" | "wrong", lists: 0, deployments: [dep("new", "finished", A), dep("old", "finished", B)] };
  const db = new Database(":memory:"), said: string[] = [], redeployed: string[] = [];
  const make = () => createDeployWatch({
    db, now: () => s.now, probe: async () => s.up, allowed: () => s.allowed,
    instances: (): Record<string, CoolifyInstance> => (s.locked ? {} : { acme: { name: "acme", url: "https://c.example", token: "T", headers: {} } }),
    fetch: async (r) => { if (!s.coolify) throw new Error("down"); const p = new URL(r.url).pathname; if (p.includes("/applications/")) { s.lists++; return Response.json({ deployments: s.deployments }); } return Response.json(s.deployments.find((d) => p.endsWith(d.deployment_uuid)) ?? {}); },
    redeploy: async (p) => { redeployed.push(p.commit);
      // The real errors of an attempt that Coolify refused, and of one that it queued with another commit.
      if (s.redeploy === "denied" || s.redeploy === "wrong") return await createOperationExec({ coolify: () => undefined, coolifyInstances: () => ({ acme: { name: "acme", url: "https://c.example", token: "T", headers: {} } }), fetch: async (r) => {
        if (s.redeploy === "denied") return new Response("", { status: 403 });
        if (r.method === "POST") { s.deployments.unshift(dep("back", "queued", "c".repeat(40))); return Response.json({ deployments: [{ resource_uuid: "app1", deployment_uuid: "back" }] }); }
        return Response.json(r.url.includes("/deployments/") ? { commit: "c".repeat(40) } : { uuid: "app1", git_commit_sha: p.commit });
      } })("deploy", { instance: "acme", application: "app1", commit: p.commit, previousCommit: p.replaced }); if (s.redeploy !== "refused") s.deployments.unshift(dep("back", "in_progress", p.commit)); if (s.redeploy !== "ok") throw new Error("no answer"); return "back"; },
    notify: (title, _m, o) => said.push(o.urgent ? `!${title}` : title),
  });
  let w = make();
  const prepare = (previous = B, answered = true, id = 1) => w.prepare({ operation_id: id, project: "alpha", instance: "acme", application: "app1", app: "Shop", commit_sha: A, previous_sha: previous, address: "https://shop.example.com/", before: "old" }, answered);
  const start = (previous = B, answered = true) => { prepare(previous, answered); w.settle(1, { deployment: "new" }); };
  const tick = async (n = 1) => { for (let i = 0; i < n; i++) { s.now += 30_000; await w.tick(); } };
  return { s, db, said, redeployed, start, prepare, tick, settle: (r: Parameters<typeof w.settle>[1], id = 1) => w.settle(id, r), restart: () => { w = make(); }, state: (id = 1) => w.get(id)?.state, reason: () => w.get(1)?.reason };
}

test("an application that keeps answering is left alone and nobody is told", async () => {
  const h = harness(); h.start(); await h.tick();
  expect(h.state()).toBe("watching");
  await h.tick(29); expect(h.state()).toBe("watching");
  await h.tick(2); expect(h.state()).toBe("healthy");
  expect(h.said).toEqual([]); expect(h.redeployed).toEqual([]);
});

test("only 15 minutes without a gap count as watched, whatever the gap was", async () => {
  type H = ReturnType<typeof harness>;
  const gaps: [string, (h: H) => Promise<void>][] = [
    ["Coolify unreachable the whole time", async (h) => { h.s.coolify = false; await h.tick(32); h.s.coolify = true; }],
    ["devd down for 20 minutes", async (h) => { h.s.now += 20 * MIN; h.restart(); }],
    ["vault locked and the page down for 14.5 minutes", async (h) => { h.s.locked = true; h.s.up = false; await h.tick(29); h.s.up = true; }],
    ["vault locked and the page down for three checks", async (h) => { h.s.locked = true; await h.tick(25); h.s.up = false; await h.tick(3); h.s.up = true; await h.tick(); h.s.locked = false; }],
  ];
  for (const [what, gap] of gaps) {
    const h = harness(); h.start(); await h.tick(); await gap(h); h.s.locked = false; await h.tick();
    expect([what, h.state()]).toEqual([what, "watching"]);
    await h.tick(28); expect([what, h.state()]).toEqual([what, "watching"]);
    await h.tick(3); expect([what, h.state()]).toEqual([what, "healthy"]);
  }
  // Two missed answers are not a gap yet.
  const g = harness(); g.start(); await g.tick(20); g.s.up = false; await g.tick(2); g.s.up = true; await g.tick(10); expect(g.state()).toBe("healthy");
});

test("a watch that devd could not finish in two hours is unverified, not healthy", async () => {
  const h = harness(); h.start(); await h.tick(); h.s.now += 180 * MIN; h.restart(); await h.tick();
  expect([h.state(), h.reason(), h.said]).toEqual(["stopped", "unchecked", ["Deployment not verified"]]);
});

test("with a locked vault the watch does not end before Coolify was read, because somebody could have deployed over it", async () => {
  const locked = async () => { const h = harness(); h.start(); await h.tick(); h.s.locked = true; await h.tick(40); expect([h.state(), h.said]).toEqual(["watching", ["Unlock the vault to finish the check"]]); return h; };
  const h = await locked(); h.s.locked = false; await h.tick(); expect(h.state()).toBe("healthy");
  const g = await locked(); g.s.deployments.unshift(dep("theirs", "finished", "c".repeat(40))); g.s.locked = false; await g.tick(); expect([g.state(), g.reason()]).toEqual(["stopped", "superseded"]);
});

test("three failures in a row return the previous version, once", async () => {
  const h = harness(); h.start(); await h.tick();
  h.s.up = false; await h.tick(2); h.s.up = true; await h.tick(); h.s.up = false; await h.tick(2);
  expect(h.redeployed).toEqual([]);
  await h.tick(); expect(h.redeployed).toEqual([B]); expect(h.state()).toBe("returning");
  await h.tick(3); h.s.deployments[0]!.status = "finished"; h.s.up = true; await h.tick(5);
  expect(h.state()).toBe("returned"); expect(h.redeployed).toEqual([B]);
  expect(h.said).toEqual(["Returning the previous version", "Previous version returned"]);
});

test("while Coolify itself does not answer nothing is counted", async () => {
  const h = harness(); h.start(); await h.tick();
  h.s.up = false; h.s.coolify = false; await h.tick(20);
  expect(h.redeployed).toEqual([]); expect(h.state()).toBe("watching");
});

test("a preview of a pull request neither stops the watch nor counts as ours", async () => {
  const h = harness(); h.start(); await h.tick();
  h.s.deployments.unshift(dep("preview", "in_progress", "c".repeat(40), 5)); h.s.up = false; await h.tick(3);
  expect(h.state()).toBe("returning"); expect(h.redeployed).toEqual([B]);
});

test("someone else's newer deployment is never overwritten, and the owner hears that watching ended", async () => {
  const h = harness(); h.start(); await h.tick();
  h.s.deployments.unshift(dep("theirs", "in_progress", "c".repeat(40))); h.s.up = false; await h.tick(5);
  expect([h.state(), h.reason()]).toEqual(["stopped", "superseded"]); expect(h.redeployed).toEqual([]); expect(h.said).toEqual(["Deployment no longer watched"]);
});

test("a deployment that appears during the last check is not overwritten either", async () => {
  const h = harness(); h.start(); await h.tick(); h.s.up = false; await h.tick(2);
  // The third pass reads the list, asks the page, and reads the list again before it deploys.
  const lists = h.s.lists, all = h.s.deployments;
  Object.defineProperty(h.s, "deployments", { get: () => (h.s.lists > lists + 1 ? [dep("fix", "in_progress", "c".repeat(40)), ...all] : all) });
  await h.tick();
  expect(h.redeployed).toEqual([]); expect(h.reason()).toBe("superseded");
});

test("a failed build has its own state; a page that is down then still gets three tries", async () => {
  const h = harness(); h.s.deployments[0]!.status = "failed"; h.start(); await h.tick();
  expect(h.state()).toBe("build_failed"); expect(h.said).toEqual(["Deployment failed"]);
  const g = harness(); g.s.deployments[0]!.status = "failed"; g.s.up = false; g.start(); await g.tick(2);
  expect(g.redeployed).toEqual([]);
  await g.tick(); expect(g.redeployed).toEqual([B]);
  const k = harness(); k.s.deployments[0]!.status = "failed"; k.s.up = false; k.start(); await k.tick(2); k.s.up = true; await k.tick();
  expect(k.state()).toBe("build_failed"); expect(k.redeployed).toEqual([]);
});

test("the answer to the deployment got lost: it is found in Coolify, also after a restart", async () => {
  for (const crash of [false, true]) {
    const h = harness(); h.prepare(); await h.tick(); expect(h.state()).toBe("queueing");
    if (crash) h.restart(); else h.settle("unknown");
    await h.tick(2); expect(h.state()).toBe("watching");
    h.s.up = false; await h.tick(3); expect(h.redeployed).toEqual([B]);
  }
});

test("a deployment that never started is reported, somebody else's is not taken for ours", async () => {
  for (const others of [[], [dep("theirs", "finished", "c".repeat(40))]]) {
    const h = harness(); h.s.deployments = [...others, dep("old", "finished", B)]; h.prepare(); h.settle("unknown"); await h.tick(8);
    expect([h.state(), h.reason(), h.said]).toEqual(["stopped", "not_started", ["Deployment did not start"]]); expect(h.redeployed).toEqual([]);
  }
  const g = harness(); g.prepare(); g.settle("nothing"); expect(g.state()).toBeUndefined();
});

test("a return is sent once: a lost answer is looked up, a refused one wakes the owner", async () => {
  const h = harness(); h.start(); await h.tick(); h.s.up = false; h.s.redeploy = "lost"; await h.tick(5);
  expect(h.state()).toBe("returning"); h.restart(); h.s.deployments[0]!.status = "finished"; h.s.up = true; await h.tick();
  expect(h.state()).toBe("returned"); expect(h.redeployed).toEqual([B]);
  const g = harness(); g.start(); await g.tick(); g.s.up = false; g.s.redeploy = "refused"; await g.tick(12);
  expect(g.redeployed).toEqual([B]); expect(g.state()).toBe("return_failed"); expect(g.said.at(-1)).toBe("!Automatic return failed");
  const k = harness(); k.start(); await k.tick(); k.s.up = false; await k.tick(4); k.s.deployments[0]!.status = "finished"; await k.tick(70);
  expect(k.state()).toBe("return_failed"); expect(k.redeployed).toEqual([B]);
});

test("with a locked vault the owner is told once and the return waits for unlocking", async () => {
  const h = harness(); h.start(); await h.tick(); h.s.locked = true; h.s.up = false; await h.tick(8);
  expect(h.redeployed).toEqual([]); expect(h.said).toEqual(["!Unlock the vault to return the previous version"]);
  h.s.locked = false; await h.tick(); expect(h.redeployed).toEqual([B]);
});

test("a vault locked during the build is said once, and watching goes on after unlocking", async () => {
  const h = harness(); h.s.locked = true; h.start(); await h.tick(5);
  expect(h.said).toEqual(["Unlock the vault to follow the deployment"]); expect(h.state()).toBe("building");
  h.s.locked = false; await h.tick(); expect(h.state()).toBe("watching");
  h.s.up = false; await h.tick(3); expect(h.redeployed).toEqual([B]);
});

test("two hours after the approval nothing is returned any more, but the owner hears about it", async () => {
  for (const [what, off] of [["locked", (h: ReturnType<typeof harness>, on: boolean) => { h.s.locked = on; }], ["coolify", (h: ReturnType<typeof harness>, on: boolean) => { h.s.coolify = !on; }]] as const) {
    const h = harness(); h.start(); await h.tick(); off(h, true); h.s.up = false; h.s.now += 121 * MIN; off(h, false); await h.tick(3);
    expect([what, h.state(), h.reason(), h.redeployed, h.said.at(-1)]).toEqual([what, "return_failed", "late", [], "!Application does not answer"]);
  }
  const g = harness(); g.start(); g.s.coolify = false; g.s.now += 121 * MIN; await g.tick();
  expect([g.state(), g.reason(), g.said]).toEqual(["stopped", "unchecked", ["Deployment not verified"]]);
});

test("a return turned off while watching does not happen", async () => {
  const h = harness(); h.start(); await h.tick(); h.s.allowed = false; h.s.up = false; await h.tick(3);
  expect([h.state(), h.reason(), h.redeployed, h.said]).toEqual(["broken", "denied", [], ["!Application stopped answering"]]);
});

test("without an automatic return devd only reports, and says when it cannot promise one", async () => {
  const h = harness(); h.start(""); await h.tick(); h.s.up = false; await h.tick(3);
  expect(h.state()).toBe("broken"); expect(h.redeployed).toEqual([]); expect(h.said).toEqual(["!Application stopped answering"]);
  const g = harness(); g.start(B, false); g.s.up = false; await g.tick(5);
  expect(g.state()).toBe("broken"); expect(g.redeployed).toEqual([]); expect(g.said).toEqual(["Deploying without an automatic return", "!Application still does not answer"]);
  expect(g.reason()).toBe("silent_before");
  const k = harness(); k.start("", false); k.s.up = false; await k.tick(); k.s.locked = true; await k.tick(4);
  expect(k.said).toEqual(["!Application still does not answer"]);
});

test("another commit than the approved one is never watched as ours: it fails aloud and nothing is returned", async () => {
  const C = "c".repeat(40);
  const h = harness(); h.s.deployments[0]!.commit = C; h.prepare(); h.settle({ wrong: "new" });
  expect([h.state(), h.reason(), h.said]).toEqual(["wrong_version", "wrong_version", ["!Another version was deployed"]]);
  h.s.up = false; await h.tick(10); expect(h.redeployed).toEqual([]);
  // The id came with an error that did not confirm the commit, for example a timeout.
  const g = harness(); g.s.deployments[0]!.commit = C; g.start(); await g.tick();
  expect([g.state(), g.said, g.redeployed]).toEqual(["wrong_version", ["!Another version was deployed"], []]);
});

test("a refused return is not announced as one, and a return to a wrong version wakes the owner", async () => {
  const h = harness(); h.start(); await h.tick(); h.s.up = false; h.s.redeploy = "denied"; await h.tick(3);
  expect([h.state(), h.said]).toEqual(["return_failed", ["!Automatic return failed"]]);
  const g = harness(); g.start(); await g.tick(); g.s.up = false; g.s.redeploy = "wrong"; await g.tick(3);
  expect([g.state(), g.reason(), g.said]).toEqual(["return_failed", "wrong_version", ["!Automatic return failed"]]);
});

test("a deployment that belongs to another request is not taken for the lost one", async () => {
  const h = harness(); h.start(); h.prepare(B, true, 2); h.settle("unknown", 2); await h.tick(2);
  expect([h.state(1), h.state(2)]).toEqual(["watching", "queueing"]);
});

test("a cancelled deployment is said", async () => {
  const h = harness(); h.s.deployments[0]!.status = "cancelled-by-user"; h.start(); await h.tick();
  expect([h.state(), h.reason(), h.said]).toEqual(["stopped", "cancelled", ["Deployment cancelled"]]);
});
