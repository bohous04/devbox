import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import type { CoolifyInstance } from "../src/coolify";
import { createDeployWatch } from "../src/deployWatch";

const A = "a".repeat(40), B = "b".repeat(40), MIN = 60_000;
function harness() {
  const s = { now: 1_000_000, up: true, coolify: true, locked: false, redeployFails: false, deployments: [{ deployment_uuid: "new", status: "finished" }] as { deployment_uuid: string; status: string }[] };
  const db = new Database(":memory:"), said: string[] = [], redeployed: string[] = [];
  const make = () => createDeployWatch({
    db, now: () => s.now, probe: async () => s.up,
    instances: (): Record<string, CoolifyInstance> => (s.locked ? {} : { acme: { name: "acme", url: "https://c.example", token: "T", headers: {} } }),
    fetch: async (r) => { if (!s.coolify) throw new Error("down"); const p = new URL(r.url).pathname; return Response.json(p.includes("/applications/") ? { deployments: s.deployments } : s.deployments.find((d) => p.endsWith(d.deployment_uuid)) ?? {}); },
    redeploy: async (p) => { redeployed.push(p.commit); if (s.redeployFails) throw new Error("no"); s.deployments.unshift({ deployment_uuid: "back", status: "in_progress" }); return "back"; },
    notify: (title, _m, o) => said.push(o.urgent ? `!${title}` : title),
  });
  let w = make();
  const start = (previous = B, answered = true) => w.start({ operation_id: 1, instance: "acme", application: "app1", app: "Shop", commit_sha: A, previous_sha: previous, address: "https://shop.example.com/", deployment: "new" }, answered);
  const tick = async (n = 1) => { for (let i = 0; i < n; i++) { s.now += 30_000; await w.tick(); } };
  return { s, db, said, redeployed, start, tick, restart: () => { w = make(); }, state: () => w.get(1)?.state };
}

test("an application that keeps answering is left alone and nobody is told", async () => {
  const h = harness(); h.start(); await h.tick();
  expect(h.state()).toBe("watching");
  await h.tick(29); expect(h.state()).toBe("watching");
  await h.tick(2); expect(h.state()).toBe("healthy");
  expect(h.said).toEqual([]); expect(h.redeployed).toEqual([]);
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

test("someone else's newer deployment is never overwritten", async () => {
  const h = harness(); h.start(); await h.tick();
  h.s.deployments.unshift({ deployment_uuid: "theirs", status: "in_progress" }); h.s.up = false; await h.tick(5);
  expect(h.state()).toBe("stopped"); expect(h.redeployed).toEqual([]);
});

test("a failed build: the running version stays, unless it is down", async () => {
  const h = harness(); h.s.deployments[0]!.status = "failed"; h.start(); await h.tick();
  expect(h.state()).toBe("stopped"); expect(h.said).toEqual(["Deployment failed"]);
  const g = harness(); g.s.deployments[0]!.status = "failed"; g.s.up = false; g.start(); await g.tick();
  expect(g.redeployed).toEqual([B]);
});

test("a return that fails wakes the owner and is not repeated", async () => {
  const h = harness(); h.start(); await h.tick(); h.s.up = false; h.s.redeployFails = true; await h.tick(10);
  expect(h.redeployed).toEqual([B]); expect(h.state()).toBe("return_failed"); expect(h.said).toEqual(["!Automatic return failed"]);
  const g = harness(); g.start(); await g.tick(); g.s.up = false; await g.tick(4); g.s.deployments[0]!.status = "finished"; await g.tick(70);
  expect(g.state()).toBe("return_failed"); expect(g.redeployed).toEqual([B]);
});

test("a restart in the middle: watching goes on, an uncertain return is not sent again", async () => {
  const h = harness(); h.start(); await h.tick(); h.restart(); h.s.up = false; await h.tick(3);
  expect(h.redeployed).toEqual([B]);
  const u = harness(); u.start(); await u.tick(); u.db.run("UPDATE deploy_watches SET state='returning'"); u.restart(); await u.tick(3);
  expect(u.state()).toBe("return_failed"); expect(u.redeployed).toEqual([]); expect(u.said).toEqual(["!Automatic return is uncertain"]);
  const g = harness(); g.start(); await g.tick(); g.s.up = false; await g.tick(3); // returning, with a known deployment
  g.restart(); g.s.deployments[0]!.status = "finished"; g.s.up = true; await g.tick();
  expect(g.state()).toBe("returned");
});

test("with a locked vault the owner is told once and the return waits for unlocking", async () => {
  const h = harness(); h.start(); await h.tick(); h.s.locked = true; h.s.up = false; await h.tick(8);
  expect(h.redeployed).toEqual([]); expect(h.said).toEqual(["!Unlock the vault to return the previous version"]);
  h.s.locked = false; await h.tick(); expect(h.redeployed).toEqual([B]);
  const g = harness(); g.start(); await g.tick(); g.s.locked = true; g.s.up = false; await g.tick(75 * 2 + 5);
  expect(g.state()).toBe("return_failed"); g.s.locked = false; await g.tick(); expect(g.redeployed).toEqual([]);
});

test("without an automatic return devd only reports; without an answer before there is nothing to watch", async () => {
  const h = harness(); h.start(""); await h.tick(); h.s.up = false; await h.tick(3);
  expect(h.state()).toBe("broken"); expect(h.redeployed).toEqual([]); expect(h.said).toEqual(["!Application stopped answering"]);
  const g = harness(); g.start(B, false); g.s.up = false; await g.tick(5);
  expect(g.state()).toBe("stopped"); expect(g.redeployed).toEqual([]);
});
