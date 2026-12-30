import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createPictureStore, databaseChange, describeChecks, firstAddress, inspectDeployment, parseProof, pictureInfo } from "../src/deployProof";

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

test("a change of a database is found by path or by content; what cannot be read is unknown, not none", () => {
  const f = (filename: string, patch?: string, x = {}) => ({ filename, ...(patch === undefined ? {} : { patch }), ...x });
  expect(databaseChange([f("src/index.html", "+<p>drop table</p>"), f("img/a.png")])).toMatchObject({ database: "found" });
  expect(databaseChange([f("src/index.html", "+<p>x</p>"), f("img/a.png")])).toEqual({ database: "none" });
  for (const x of [f("drizzle/0001.sql", "+x"), f("src/db.ts", "+x"), f("src/schema.ts", "+x"), f("src/a.ts", "+ db.run(`CREATE TABLE x (id)`)"), f("package.json", '+ "start": "npm run migrate && node ."'), f("new.txt", undefined, { previous_filename: "migrations/1.sql" })]) expect([x.filename, databaseChange([x]).database]).toEqual([x.filename, "found"]);
  expect(databaseChange([f("src/big.js")])).toEqual({ database: "unknown" });
  expect(databaseChange(undefined)).toEqual({ database: "unknown" });
  expect(databaseChange(Array.from({ length: 300 }, () => f("a.html", "+x")))).toEqual({ database: "unknown" });
});

test("only a public address is watched", () => {
  expect(firstAddress("https://shop.example.com,https://www.example.com")).toBe("https://shop.example.com/");
  for (const s of [null, "", "http://127.0.0.1", "http://localhost", "http://[::1]", "https://a.internal", "http://shop.example.com:4300", "ftp://a.example"]) expect([s, firstAddress(s)]).toEqual([s, undefined]);
});

const instances = () => ({ acme: { name: "acme", url: "https://c.example", token: "T", headers: {} } });
const coolify = (app: object, deployments: object[]) => async (r: Request) => Response.json(new URL(r.url).pathname.includes("/deployments/") ? { deployments } : { uuid: "app1", git_repository: "o/r", fqdn: "https://shop.example.com", settings: { is_auto_deploy_enabled: true }, ...app });
const done = { deployment_uuid: "d1", status: "finished", commit: B };
const target = { instance: "acme", application: "app1", commit: A };
const github = (compare: unknown) => async (path: string) => { if (path.includes("compare")) { if (compare instanceof Error) throw compare; return compare; } return [{ name: "feat/x" }]; };
const ahead = { status: "ahead", ahead_by: 2, behind_by: 0, files: [{ filename: "a.html", patch: "+x" }] };

test("an automatic return is promised only when every condition holds", async () => {
  const ask = async (o: { app?: object; deployments?: object[]; compare?: unknown; returns?: boolean; database?: boolean } = {}) =>
    (await inspectDeployment({ instances, fetch: coolify(o.app ?? {}, o.deployments ?? [done]), github: github(o.compare ?? ahead) }, target, { returns: o.returns ?? true, database: o.database })).checks;
  const ok = await ask();
  expect(ok).toMatchObject({ running: B, relation: "ahead", commits: 2, branches: ["feat/x"], database: "none", autoDeploy: true, returns: { minutes: 15 } });
  expect(describeChecks(ok)).toContain("Approving includes an automatic return");
  expect((await ask({ returns: false })).returns).toEqual({ no: "not_enabled" });
  expect((await ask({ database: true })).returns).toEqual({ no: "database" });
  expect((await ask({ compare: { ...ahead, files: [{ filename: "prisma/x.sql" }] } })).returns).toEqual({ no: "database" });
  expect((await ask({ compare: new Error("gh is down") })).returns).toEqual({ no: "database_unknown" });
  expect((await ask({ app: { git_repository: "https://git.example/o/r" } })).returns).toEqual({ no: "database_unknown" });
  expect((await ask({ compare: { ...ahead, status: "diverged", behind_by: 1 } })).returns).toEqual({ no: "not_newer" });
  expect((await ask({ deployments: [] })).returns).toEqual({ no: "no_previous" });
  expect((await ask({ app: { fqdn: null } })).returns).toEqual({ no: "no_address" });
});

test("while something is being deployed nobody can say what runs", async () => {
  const r = await inspectDeployment({ instances, fetch: coolify({}, [{ deployment_uuid: "d2", status: "in_progress", commit: A }, done]), github: github(ahead) }, target, { returns: true });
  expect(r.settled).toBe(false);
  expect(r.checks.running).toBe(B);
});
