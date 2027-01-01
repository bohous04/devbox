import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createPictureStore, databaseChange, describeChecks, firstAddress, inspectDeployment, lastDeployments, parseProof, pictureInfo, probeAddress, publicIp, getFrom } from "../src/deployProof";

const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });
const A = "a".repeat(40), B = "b".repeat(40), PIC = "c".repeat(64);
const verdict = { commit: A, result: "ok", tried: "Phone, forms.", found: "Nothing." };
export function png(width = 390, height = 844, extra = 0): Uint8Array {
  const b = Buffer.alloc(40 + extra); b.writeUInt32BE(0x89504e47, 0); b.writeUInt32BE(0x0d0a1a0a, 4); b.writeUInt32BE(width, 16); b.writeUInt32BE(height, 20);
  return new Uint8Array(b);
}

test("a verdict about another commit is refused, whatever else the proof holds", () => {
  expect(() => parseProof({ verdict }, B, () => true)).toThrow("let the reviewer check that one");
  expect(() => parseProof({ verdict: { ...verdict, commit: A.slice(0, 12) } }, A, () => true)).toThrow("full commit");
  expect(() => parseProof({ verdict }, undefined, () => true)).toThrow("needs --commit");
  expect(parseProof({ verdict }, A, () => true).verdict?.commit).toBe(A);
});

test("what is missing is counted by devd and cannot be sent by the agent", () => {
  expect(parseProof({}, A, () => true).missing).toEqual(["change", "beforePhone", "afterPhone", "beforeDesktop", "afterDesktop", "preview", "verdict"]);
  expect(parseProof({ change: "x", preview: "https://a.example", verdict, pictures: { beforePhone: PIC, afterPhone: PIC, beforeDesktop: PIC, afterDesktop: PIC } }, A, () => true).missing).toEqual([]);
  expect(() => parseProof({ missing: [] }, A, () => true)).toThrow("not a known field");
  expect(() => parseProof({ checks: {} }, A, () => true)).toThrow("not a known field");
});

test("a proof cannot disguise text, point to a foreign picture or link to an unsafe address", () => {
  expect(() => parseProof({ change: "safe\u202Eevil" }, A, () => true)).toThrow("invisible");
  expect(() => parseProof({ pictures: { afterPhone: PIC } }, A, () => false)).toThrow("not uploaded");
  expect(() => parseProof({ pictures: { afterPhone: "../../etc/passwd" } }, A, () => true)).toThrow("not uploaded");
  for (const preview of ["javascript:alert(1)", "http://example.com", "https://u:p@example.com", "http://100.12.0.1", "http://100.64.evil.example"]) expect(() => parseProof({ preview }, A, () => true)).toThrow("preview");
  expect(parseProof({ preview: "http://100.64.0.9:3000/x" }, A, () => true).preview).toBe("http://100.64.0.9:3000/x");
});

test("pictures: only real PNG and JPEG of a sane size, each project sees its own", () => {
  const root = mkdtempSync(join(tmpdir(), "proof-")); dirs.push(root);
  const store = createPictureStore(root), id = store.save("alpha", png());
  expect(store.has("alpha", id)).toBe(true);
  expect(store.has("beta", id)).toBe(false);
  expect(store.read("alpha", id)?.type).toBe("image/png");
  expect(store.read("alpha", "../alpha")).toBeNull();
  expect(store.read("..", id)).toBeNull();
  expect(() => store.save("alpha", new TextEncoder().encode("<svg onload=alert(1)>"))).toThrow("PNG or JPEG");
  expect(() => store.save("alpha", png(100_000, 100_000))).toThrow("too many pixels");
  expect(() => store.save("alpha", png(10, 10, 3 * 1024 * 1024))).toThrow("3 MB");
  expect(pictureInfo(new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 4, 0, 0, 0xff, 0xc0, 0, 17, 8, 3, 0x4c, 1, 0x86, 3, 0, 0]))).toEqual({ type: "image/jpeg", width: 390, height: 844 });
  utimesSync(join(root, "alpha", id), 1, 1);
  store.save("alpha", png(391));
  expect(store.has("alpha", id)).toBe(false);
});

test("pictures: a waiting request keeps its old ones, sending one again renews it, a removed project loses all", () => {
  const root = mkdtempSync(join(tmpdir(), "proof-")); dirs.push(root);
  const waiting = new Set<string>(), store = createPictureStore(root, () => waiting);
  const kept = store.save("alpha", png(1)), again = store.save("alpha", png(2)), old = store.save("alpha", png(3));
  waiting.add(kept);
  for (const id of [kept, again, old]) utimesSync(join(root, "alpha", id), 1, 1);
  expect(store.save("alpha", png(2))).toBe(again);
  store.save("alpha", png(4));
  expect([kept, again, old].map((id) => store.has("alpha", id))).toEqual([true, true, false]);
  store.save("beta", png(1));
  store.keepOnly(new Set(["beta"]));
  expect([store.has("alpha", kept), store.has("beta", kept)]).toEqual([false, true]);
});

test("only plainly static files are free of a database; code is unknown unless it surely changes one", () => {
  const f = (filename: string, patch?: string, x = {}) => ({ filename, ...(patch === undefined ? {} : { patch }), ...x });
  const say = (...files: object[]) => databaseChange(files).database;
  expect(say(f("index.html", "+<p>drop table</p>"), f("css/a.css", "+x"), f("img/a.png"), f("robots.txt", "+x"), f("README.md", "+x"))).toBe("none");
  expect(say(f("sitemap.xml", '+<?xml version="1.0"?>'), f("moved.html", undefined, { previous_filename: "old.html", changes: 0 }))).toBe("none");
  // Filled in by a server.
  for (const x of [f("templates/order.html", "+<p>x</p>"), f("app/views/order.html", "+<p>x</p>"), f("a.html", "+{{ order.total }}"), f("a.html", " {% for o in orders %}\n+x"), f("a.html", "+<%= total %>"), f("a.html", "+<?= $total ?>"), f("a.svg", "+<?php x ?>"), f("long.html", undefined, { changes: 9000 })]) expect([x, say(x)]).toEqual([x, "unknown"]);
  // What the first version of this rule took for harmless.
  for (const x of [f("src/store.ts", "+    vaha INTEGER,"), f("src/order.ts", "+  @Column() vaha: number;"), f("src/app.ts", "+ await sequelize.sync({ alter: true })"), f("src/start.ts", "+ db.run('UPDATE ceny SET sleva = 0')"),
    f("src/user.schema.ts", "+ vaha: Number"), f("Dockerfile", "-FROM postgres:16\n+FROM postgres:17"), f("requirements.txt", "+django==6"), f("vendor/lib", "-Subproject commit a\n+Subproject commit b"), f("theme.css", "-Subproject commit a\n+Subproject commit b"),
    f("package-lock.json", "+x"), f("docker-compose.yml", "+x"), f("src/plain.ts", "+x"), f("notes.txt", "+x"), f("a.css", "+x", { previous_filename: "start.sh" })]) expect([x.filename, say(x)]).not.toEqual([x.filename, "none"]);
  for (const x of [f("drizzle/0001.sql", "+x"), f("src/db.ts", "+x"), f("src/user.schema.ts", "+x"), f("src/a.ts", "+ db.run(`CREATE TABLE x (id)`)"), f("package.json", '+ "start": "npm run migrate && node ."'), f("new.md", undefined, { previous_filename: "migrations/1.sql" })]) expect([x.filename, say(x)]).toEqual([x.filename, "found"]);
  expect(databaseChange(undefined)).toEqual({ database: "unknown" });
  expect(say(...Array.from({ length: 300 }, () => f("a.html", "+x")))).toBe("unknown");
});

test("only a public address is watched", () => {
  expect(firstAddress("https://shop.example.com,https://www.example.com")).toBe("https://shop.example.com/");
  for (const s of [null, "", "http://127.0.0.1", "http://localhost", "http://[::1]", "https://a.internal", "http://shop.example.com:4300", "ftp://a.example"]) expect([s, firstAddress(s)]).toEqual([s, undefined]);
});

const instances = () => ({ acme: { name: "acme", url: "https://c.example", token: "T", headers: {} } });
const coolify = (app: object, deployments: object[]) => async (r: Request) => Response.json(new URL(r.url).pathname.includes("/deployments/") ? { deployments } : { uuid: "app1", git_repository: "o/r", fqdn: "https://shop.example.com", settings: { is_auto_deploy_enabled: true }, ...app });
const done = { deployment_uuid: "d1", status: "finished", commit: B, pull_request_id: 0 };
const target = { instance: "acme", application: "app1", commit: A };
const github = (compare: unknown) => async (path: string) => { if (path.includes("compare")) { if (compare instanceof Error) throw compare; return compare; } return [{ name: "feat/x" }]; };
const ahead = { status: "ahead", ahead_by: 2, behind_by: 0, files: [{ filename: "a.html", patch: "+x" }] };

test("an automatic return is promised only when every condition holds", async () => {
  const ask = async (o: { app?: object; deployments?: object[]; compare?: unknown; returns?: boolean; claimed?: boolean; sql?: boolean } = {}) =>
    (await inspectDeployment({ instances, fetch: coolify(o.app ?? {}, o.deployments ?? [done]), github: github(o.compare ?? ahead) }, target, { returns: o.returns ?? true, claimed: o.claimed, sql: o.sql })).checks;
  const ok = await ask();
  expect(ok).toMatchObject({ running: B, relation: "ahead", commits: 2, branches: ["feat/x"], database: "none", autoDeploy: true, returns: { minutes: 15 } });
  expect(describeChecks(ok, A).join()).toContain("Approving includes an automatic return");
  expect("merge" in ok).toBe(false);
  expect((await ask({ returns: false })).returns).toEqual({ no: "not_enabled" });
  // Said by the agent, so it stays apart from what devd found.
  expect(await ask({ claimed: true })).toMatchObject({ database: "none", returns: { no: "database_claimed" } });
  expect((await ask({ sql: true })).returns).toEqual({ no: "sql" });
  expect((await ask({ compare: { ...ahead, files: [{ filename: "prisma/x.sql" }] } })).returns).toEqual({ no: "database" });
  expect((await ask({ compare: new Error("gh is down") })).returns).toEqual({ no: "database_unknown" });
  expect((await ask({ app: { git_repository: "https://git.example/o/r" } })).returns).toEqual({ no: "database_unknown" });
  expect((await ask({ compare: { ...ahead, status: "diverged", behind_by: 1 } })).returns).toEqual({ no: "not_newer" });
  expect((await ask({ deployments: [] })).returns).toEqual({ no: "no_previous" });
  expect((await ask({ app: { fqdn: null } })).returns).toEqual({ no: "no_address" });
});

test("while something is being deployed nobody can say what runs", async () => {
  const r = await inspectDeployment({ instances, fetch: coolify({}, [{ deployment_uuid: "d2", status: "in_progress", commit: A, pull_request_id: 0 }, done]), github: github(ahead) }, target, { returns: true });
  expect(r.settled).toBe(false);
  expect(r.checks.running).toBe(B);
});

test("a preview of a pull request is not what runs, and deployments of unknown kind promise nothing", async () => {
  const C = "c".repeat(40), preview = { deployment_uuid: "p1", status: "finished", commit: C, pull_request_id: 7 };
  const ask = (deployments: object[]) => inspectDeployment({ instances, fetch: coolify({}, deployments), github: github(ahead) }, target, { returns: true });
  const r = await ask([{ ...preview, deployment_uuid: "p2", status: "in_progress" }, preview, done]);
  expect([r.checks.running, r.settled, r.newest]).toEqual([B, true, "d1"]);
  const { pull_request_id: _, ...unclear } = done;
  expect((await ask([unclear])).checks).toMatchObject({ returns: { no: "no_previous" } });
  expect((await ask([unclear])).checks.running).toBeUndefined();
  await expect(lastDeployments(instances().acme, "app1", coolify({}, [unclear]))).rejects.toThrow("previews");
});

test("the page counts as working only after a final 2xx on a public host", async () => {
  const world = (pages: Record<string, { status: number; location?: string }>, ips: Record<string, string[]> = {}) => {
    const asked: string[] = [];
    return { asked, resolve: async (h: string) => ips[h] ?? ["93.184.216.34"], get: async (u: string) => { asked.push(u); const p = pages[u]; if (!p) throw new Error("no answer"); return { status: p.status, location: p.location ?? null }; } };
  };
  const at = "https://shop.example.com/";
  expect(await probeAddress(at, world({ [at]: { status: 200 } }))).toBe(true);
  expect(await probeAddress(at, world({ [at]: { status: 301, location: "/cs/" }, [`${at}cs/`]: { status: 200 } }))).toBe(true);
  expect(await probeAddress(at, world({ [at]: { status: 302, location: "/error" }, [`${at}error`]: { status: 500 } }))).toBe(false);
  expect(await probeAddress(at, world({ [at]: { status: 302, location: at } }))).toBe(false); // for ever
  expect(await probeAddress(at, world({ [at]: { status: 304 } }))).toBe(false);
  for (const location of ["http://127.0.0.1/", "http://intra.example.com/", "https://shop.example.com:4300/", "file:///etc/passwd"]) {
    const w = world({ [at]: { status: 302, location }, [location]: { status: 200 } }, { "intra.example.com": ["10.0.0.5"] });
    expect([location, await probeAddress(at, w), w.asked]).toEqual([location, false, [at]]);
  }
  let given: string[] = [];
  await probeAddress(at, { resolve: async () => ["93.184.216.34"], get: async (_u, ips) => { given = ips; return { status: 200, location: null }; } });
  expect(given).toEqual(["93.184.216.34"]);
  const mixed = world({ [at]: { status: 200 } }, { "shop.example.com": ["93.184.216.34", "100.64.0.9"] });
  expect([await probeAddress(at, mixed), mixed.asked]).toEqual([false, []]);
  for (const ip of ["10.1.1.1", "172.31.0.1", "192.168.1.1", "100.127.0.1", "169.254.169.254", "127.0.0.1", "::1", "fd00::1", "fe80::1", "::ffff:10.0.0.1", "2002:0a00:0001::", "x"]) expect([ip, publicIp(ip)]).toEqual([ip, false]);
  for (const ip of ["93.184.216.34", "2606:2800:220:1::1"]) expect([ip, publicIp(ip)]).toEqual([ip, true]);
});

test("the probe connects only to the checked address, with the site's name and certificate", async () => {
  const dir = mkdtempSync(join(tmpdir(), "tls-")); dirs.push(dir);
  const made = Bun.spawnSync(["openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "2", "-keyout", join(dir, "k"), "-out", join(dir, "c"), "-subj", "/CN=shop.example.com", "-addext", "subjectAltName=DNS:shop.example.com"]);
  expect(made.exitCode).toBe(0);
  const ca = await Bun.file(join(dir, "c")).text(), hosts: (string | null)[] = [];
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, tls: { key: await Bun.file(join(dir, "k")).text(), cert: ca }, fetch: (r) => { hosts.push(r.headers.get("host")); return new Response("ok", { status: 201 }); } });
  try {
    // The name leads elsewhere, or nowhere, in DNS; only the given address counts.
    expect(await getFrom(`https://shop.example.com:${server.port}/`, ["127.0.0.1"], { ca })).toEqual({ status: 201, location: null });
    expect(hosts).toEqual([`shop.example.com:${server.port}`]);
    await expect(getFrom(`https://other.example.com:${server.port}/`, ["127.0.0.1"], { ca })).rejects.toThrow();
    await expect(getFrom(`https://shop.example.com:${server.port}/`, ["127.0.0.1"])).rejects.toThrow();
    expect(hosts.length).toBe(1);
  } finally { server.stop(true); }
});
