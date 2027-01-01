import { expect, test } from "bun:test";
import { createApp } from "../src/api";
import { czechTime, sameSchedule } from "../src/coolifyBackups";
import { checkCron } from "../src/coolifyCatalog";
import type { OrcaProject } from "../src/orcaGate";
import { fakeDeps } from "./helpers/apiHarness";

// Every secret of the fake Coolify contains this, so one search shows any leak.
const S = "S3CRET";
type Row = Record<string, any>;
const schedule = (over: Row = {}): Row => ({
  id: 1, uuid: "bak1", team_id: 0, description: S, enabled: true, save_s3: false, disable_local_backup: false, frequency: "5 2 * * *", databases_to_backup: "shop", dump_all: false,
  database_backup_retention_amount_locally: 7, database_backup_retention_days_locally: 0, database_backup_retention_max_storage_locally: 0,
  database_backup_retention_amount_s3: 0, database_backup_retention_days_s3: 0, database_backup_retention_max_storage_s3: 0,
  timeout: 3600, missing_backup_notification_days: 0, s3_storage_uuid: null, s3_storage_uuids: [], executions: [], ...over,
});

/** Like Coolify 4.7: knows only standalone databases, and lets a database have any number of equal schedules. */
function fakeCoolify(count = 3) {
  const dbs: Record<string, Row> = {}, backups: Record<string, Row[]> = {};
  for (let i = 1; i <= count; i++) {
    dbs[`db${i}`] = { uuid: `db${i}`, name: `shop-${i}`, status: "running:healthy", database_type: "standalone-postgresql", postgres_db: `shop${i}`, postgres_password: S, internal_db_url: `postgres://u:${S}@x/y`, destination: { server: { uuid: "srv1", name: "web-1" } } };
    backups[`db${i}`] = [];
  }
  const server: Row = { uuid: "srv1", name: "web-1", settings: { server_timezone: "Europe/Prague", sentinel_token: S } };
  const requests: { method: string; path: string; body: any }[] = [];
  /** What a change of one database answers instead: a status, "lost" (made, but the answer did not come) or "down". */
  const broken: Record<string, number | "lost" | "down" | "ignored"> = {};
  const fetch = async (req: Request): Promise<Response> => {
    const path = new URL(req.url).pathname.replace("/api/v1", ""), body: any = await req.json().catch(() => undefined);
    requests.push({ method: req.method, path, body });
    const [, kind, uuid, part, backup] = path.split("/") as string[], missing = Response.json({ message: S }, { status: 404 });
    if (kind === "servers") return uuid === "srv1" ? Response.json(server) : missing;
    if (kind !== "databases" || !uuid || !dbs[uuid]) return missing;
    const how = broken[uuid];
    if (how === "down" && (req.method !== "GET" || requests.some((r) => r.method !== "GET" && r.path.includes(uuid)))) throw new Error("connection reset");
    if (req.method === "GET") return !part ? Response.json(dbs[uuid]) : part === "backups" && backups[uuid] ? Response.json(backups[uuid]) : missing;
    if (typeof how === "number") return Response.json({ message: `${S} ${JSON.stringify(body)}`, errors: { frequency: [S] } }, { status: how });
    if (how !== "ignored") {
      if (req.method === "POST") backups[uuid]!.push(schedule({ uuid: `new-${uuid}-${backups[uuid]!.length}`, ...body }));
      else { const row = backups[uuid]!.find((b) => b.uuid === backup); if (!row) return missing; const { backup_now, ...rest } = body; Object.assign(row, rest); }
    }
    if (how === "lost") throw new Error("timeout");
    return Response.json({ uuid: "x", message: S }, { status: req.method === "POST" ? 201 : 200 });
  };
  return { dbs, backups, server, requests, broken, fetch, changes: () => requests.filter((r) => r.method !== "GET") };
}
function harness(count?: number) {
  const coolify = fakeCoolify(count), notes: string[] = [];
  const projects: Record<string, OrcaProject> = { alpha: { servers: [], apps: [], coolify: ["acme"] }, beta: { servers: [], apps: [], coolify: [] } };
  const deps = fakeDeps({
    remoteAddr: (c) => (c.env as { from?: string } | undefined)?.from, orcaProject: (n) => projects[n],
    coolifyInstances: () => ({ acme: { name: "acme", url: "https://coolify.example.com", token: `${S}-token`, headers: {} } }),
    coolifyFetch: coolify.fetch, execOperation: async () => { throw new Error("not a Coolify request"); }, operationPollMs: 10, notify: (title, message) => { notes.push(`${title} | ${message}`); },
  });
  const app = createApp(deps);
  const call = (env: object, headers: Record<string, string> = {}) => async (method: string, path: string, body?: unknown) => {
    const r = await app.request(path, { method, headers: { "content-type": "application/json", ...headers }, body: method === "GET" ? undefined : JSON.stringify(body ?? {}) }, env), text = await r.text();
    let json: any = null; try { json = JSON.parse(text); } catch {}
    return { status: r.status, json, text };
  };
  const as = (p: string) => call({ orcaProject: p }, { "x-devbox-session": `orca-${p}` }), alpha = as("alpha"), owner = call({ from: "127.0.0.1" });
  return { coolify, notes, projects, deps, alpha, beta: as("beta"), owner,
    ask: (body: object) => alpha("POST", "/api/coolify/acme/requests", { action: "backups", why: "Daily backups.", ...body }),
    approve: (id: number) => owner("POST", `/api/operations/${id}/approve`),
    read: (uuid: string) => alpha("GET", `/api/coolify/acme/resources/database/${uuid}/backups`),
    shown: (row: any) => JSON.parse(JSON.parse(row.params).changes).slice(1) as string[],
    stored: () => JSON.stringify(deps.db.query("SELECT * FROM operations").all()) };
}
const KEEP = { database_backup_retention_amount_locally: 7 };
const daily = (n: number) => ({ change: "create", fields: KEEP, databases: Array.from({ length: n }, (_, i) => ({ uuid: `db${i + 1}`, fields: { frequency: `${i * 2} 2 * * *` } })) });

test("reading: schedules and their last runs, without a secret and without approval", async () => {
  const h = harness();
  const run = (i: number, over: Row = {}) => ({ id: i, uuid: `run${i}`, status: "success", created_at: `2027-01-${String(i).padStart(2, "0")}T02:05:00.000000Z`, finished_at: `2027-01-${String(i).padStart(2, "0")}T02:06:00.000000Z`, size: 100 + i, filename: `/data/backups/shop-${i}.dmp`, database_name: "shop", message: `${S} output`, local_storage_deleted: false, s3_uploaded: null, ...over });
  h.coolify.backups.db1 = [schedule({ save_s3: true, s3_storage_uuid: "st1", s3_storage_uuids: ["st1", "st2"], s3: { key: S, secret: S }, executions: [...Array.from({ length: 11 }, (_, i) => run(i + 1)), run(12, { status: "failed", finished_at: null })] }), schedule({ uuid: "bak2", enabled: false })];
  const r = await h.read("db1");
  expect(r.status).toBe(200);
  expect(r.text).not.toContain(S);
  expect(r.json.items[0]).toMatchObject({ uuid: "bak1", enabled: true, frequency: "5 2 * * *", database_backup_retention_amount_locally: 7, save_s3: true, s3_storage_uuids: ["st1", "st2"], executions_total: 12 });
  expect(r.json.items[0].executions).toHaveLength(10);
  expect(r.json.items[0].executions[0]).toMatchObject({ status: "failed", created_at: "2027-01-12T02:05:00.000000Z", filename: "/data/backups/shop-12.dmp" }); // newest first
  expect(r.json.items[1]).toMatchObject({ enabled: false, executions: [], executions_total: 0 });
  expect(r.json.left_out).toEqual(["description", "executions.id", "executions.message", "id", "s3", "team_id"]);
  expect(h.notes).toEqual([]);
  expect(h.coolify.changes()).toEqual([]);
  expect((await h.beta("GET", "/api/coolify/acme/resources/database/db1/backups")).status).toBe(403);
});

test("reading: no schedule is said as such, and anything unknown is an error, never an empty list", async () => {
  const h = harness();
  const none = (await h.read("db1")).json;
  expect(none).toMatchObject({ items: [] });
  expect(none.note).toContain("no backup schedule");
  for (const bad of [{ message: "x" }, [schedule({ executions: undefined })], [schedule({ uuid: undefined })], ["x"]]) {
    h.coolify.backups.db1 = bad as never;
    expect((await h.read("db1")).status).toBe(502);
  }
  h.coolify.backups.db1 = [schedule({ executions: [{ uuid: "r1", created_at: "2027-01-01T02:05:00Z" }] })];
  expect((await h.read("db1")).json.items[0].executions[0].status).toBe("unknown");
  // A database inside a service is not in this part of Coolify's API.
  const inside = await h.read("svcdb1");
  expect(inside.status).toBe(404);
  expect(inside.json.error).toContain("inside a service");
});

test("one request, one approval, many databases: the owner reads in Czech which, when and how many copies", async () => {
  const h = harness(21);
  const r = await h.ask(daily(21));
  expect(r.json).toMatchObject({ status: "pending", op: "coolify-create" }); // an operation that the Hub app can show
  expect(JSON.parse(r.json.params)).toMatchObject({ app: "Pravidelná záloha 21 databází", instance: "acme" });
  expect(JSON.parse(r.json.params).irreversible).toBeUndefined();
  const shown = h.shown(r.json);
  expect(shown.slice(0, 3)).toEqual(["Založí pravidelnou zálohu u 21 databází. Kopie zůstanou na serveru, kde databáze běží. Jinam se neposílají.",
    '"shop-1": každý den ve 2:00, nechá 7 posledních kopií. Zálohuje databázi "shop1".', '"shop-2": každý den ve 2:02, nechá 7 posledních kopií. Zálohuje databázi "shop2".']);
  expect(shown).toHaveLength(23);
  expect(shown.at(-1)).toBe('Časy platí v časovém pásmu "Europe/Prague" (server "web-1").');
  await Bun.sleep(40);
  expect(h.coolify.changes()).toEqual([]); // never by itself
  expect((await h.alpha("POST", `/api/operations/${r.json.id}/approve`)).status).toBe(403); // not by the one who asked
  const done = await h.approve(r.json.id);
  expect(done.json.status).toBe("executed");
  expect(done.json.result.split("\n").slice(0, 2)).toEqual(["Hotovo u všech 21 databází.", '"shop-1": záloha je nastavená.']);
  expect(h.coolify.changes()).toHaveLength(21);
  expect(h.coolify.changes()[1]).toEqual({ method: "POST", path: "/databases/db2/backups", body: {
    frequency: "2 2 * * *", database_backup_retention_amount_locally: 7, database_backup_retention_days_locally: 0, database_backup_retention_max_storage_locally: 0,
    enabled: true, dump_all: false, databases_to_backup: "shop2", save_s3: false } });
  expect([r.text, done.text, h.stored(), h.notes.join()].join()).not.toContain(S);
});

test("a rejected request changes nothing", async () => {
  const h = harness(), r = await h.ask(daily(2));
  expect((await h.owner("POST", `/api/operations/${r.json.id}/reject`)).status).toBe(204);
  expect((await h.approve(r.json.id)).status).toBe(409);
  expect(h.coolify.changes()).toEqual([]);
});

test("a partial failure is a failure, named per database, and the same request finishes only the rest", async () => {
  const h = harness(4);
  h.coolify.broken.db2 = 500; h.coolify.broken.db3 = 422;
  const r = await h.ask(daily(4)), done = await h.approve(r.json.id);
  expect(done.json.status).toBe("failed");
  expect(JSON.parse(done.json.error_details).code).toBe("coolify_partial");
  expect(done.json.error.split("\n")).toEqual(["Hotovo jen u 2 databází, celkem jich mělo být 4.",
    '"shop-2": zatím to tam není, ale jestli se změna ještě neprovede, není jisté. Coolify acme responded with 500.', '"shop-3": nepovedlo se, záloha nastavená není. Coolify acme refused these fields: frequency.',
    '"shop-1": záloha je nastavená.', '"shop-4": záloha je nastavená.', "Než o to někdo požádá znovu, musí si v Coolify přečíst, jak na tom zálohy jsou. Změna mohla projít."]);
  expect(done.text + h.stored()).not.toContain(S);
  delete h.coolify.broken.db2; delete h.coolify.broken.db3;
  const before = h.coolify.changes().length, again = await h.ask(daily(4));
  expect(h.shown(again.json)[0]).toStartWith("Založí pravidelnou zálohu u 2 databází.");
  expect(h.shown(again.json)).toContain('"shop-1": takovou zálohu už má, nic se nezmění.');
  expect((await h.approve(again.json.id)).json.status).toBe("executed");
  expect(h.coolify.changes().slice(before).map((c) => c.path)).toEqual(["/databases/db2/backups", "/databases/db3/backups"]);
  const all = await h.ask(daily(4));
  expect([all.status, all.json.code]).toEqual([409, "coolify_nothing_to_do"]);
  expect(Object.values(h.coolify.backups).map((b) => b.length)).toEqual([1, 1, 1, 1]);
});

test("a lost answer is checked in Coolify, and when that fails it is called unknown", async () => {
  const h = harness(3);
  h.coolify.broken.db1 = "lost"; h.coolify.broken.db2 = "down";
  const done = await h.approve((await h.ask(daily(3))).json.id);
  expect(done.json.error.split("\n")).toEqual(["Hotovo jen u 1 databáze, celkem jich mělo být 3.",
    '"shop-2": není jisté, jestli se změna provedla, a ověřit to nejde. Coolify acme: the connection failed or timed out.', '"shop-3": nezkoušelo se, Coolify přestalo odpovídat.',
    '"shop-1": záloha je nastavená.', "Než o to někdo požádá znovu, musí si v Coolify přečíst, jak na tom zálohy jsou. Změna mohla projít."]);
  expect(h.coolify.backups.db1).toHaveLength(1);
  const said = harness(1);
  said.coolify.broken.db1 = "ignored"; // says yes and does nothing
  expect((await said.approve((await said.ask(daily(1))).json.id)).json.error).toContain('"shop-1": Coolify změnu potvrdilo, ale při kontrole tam není.');
});

test("two waiting requests cannot make two schedules, and what the owner read must still hold", async () => {
  const h = harness(2), one = await h.ask(daily(2)), two = await h.ask({ ...daily(2), why: "Again." });
  expect((await h.ask(daily(2))).json.id).toBe(one.json.id); // the same one is not asked twice
  await h.approve(one.json.id);
  expect(JSON.parse((await h.approve(two.json.id)).json.error_details).code).toBe("coolify_nothing_to_do");
  expect(h.coolify.backups.db1).toHaveLength(1);
  const part = harness(2), both = await part.ask(daily(2));
  await part.approve((await part.ask(daily(1))).json.id);
  expect(JSON.parse((await part.approve(both.json.id)).json.error_details).code).toBe("coolify_plan_stale");
  expect(part.coolify.changes()).toHaveLength(1);
  for (const change of [(c: ReturnType<typeof fakeCoolify>) => { c.dbs.db1!.name = "other"; }, (c: ReturnType<typeof fakeCoolify>) => { c.server.settings.server_timezone = "UTC"; }]) {
    const x = harness(1), r = await x.ask(daily(1));
    change(x.coolify);
    expect(JSON.parse((await x.approve(r.json.id)).json.error_details).code).toBe("coolify_plan_stale");
    expect(x.coolify.changes()).toEqual([]);
  }
  // A backup that ran meanwhile changes nothing of what was shown.
  const y = harness(1);
  y.coolify.backups.db1 = [schedule({ databases_to_backup: "shop1" })];
  const off = await y.ask({ change: "update", databases: [{ uuid: "db1" }], fields: { enabled: false } });
  y.coolify.backups.db1[0]!.executions = [{ uuid: "r", status: "success" }];
  expect((await y.approve(off.json.id)).json.status).toBe("executed");
});

test("a database with another schedule is not given a second one", async () => {
  const h = harness(2);
  h.coolify.backups.db2 = [schedule({ frequency: "0 4 * * 1", databases_to_backup: "shop2" })];
  const r = await h.ask(daily(2));
  expect([r.status, r.json.code]).toEqual([409, "coolify_backup_exists"]);
  expect(r.json.error).toContain('"shop-2"');
});

test("changing: old and new are shown, a tighter limit is irreversible, and nothing else is sent", async () => {
  const h = harness(3);
  h.coolify.backups.db1 = [schedule({ databases_to_backup: "shop1" })];
  h.coolify.backups.db2 = [schedule({ uuid: "b2", enabled: false, save_s3: true, s3_storage_uuid: "st1" })];
  const r = await h.ask({ change: "update", databases: [{ uuid: "db1", fields: { frequency: "15 2 * * *", database_backup_retention_amount_locally: 3 } }, { uuid: "db2", backup_uuid: "b2", fields: { enabled: true } }] });
  expect(r.json.op).toBe("coolify-update");
  expect(JSON.parse(r.json.params)).toMatchObject({ app: "Změna záloh 2 databází", irreversible: "1" });
  expect(h.shown(r.json)).toEqual(["Změní nastavení záloh u 2 databází.",
    '"shop-1": čas každý den ve 2:15 (teď každý den ve 2:05); nechá 3 poslední kopie (teď nechá 7 posledních kopií), starší při příští záloze smaže. Ukládá na server.',
    '"shop-2": zapnout, bude zálohovat každý den ve 2:05, na serveru nechá 7 posledních kopií, v S3 žádné kopie nemaže. Ukládá na server a do úložiště S3, které má nastavené.', 'Časy platí v časovém pásmu "Europe/Prague" (server "web-1").']);
  expect((await h.approve(r.json.id)).json.status).toBe("executed");
  expect(h.coolify.changes()).toEqual([{ method: "PATCH", path: "/databases/db1/backups/bak1", body: { frequency: "15 2 * * *", database_backup_retention_amount_locally: 3 } }, { method: "PATCH", path: "/databases/db2/backups/b2", body: { enabled: true } }]);
  const off = await h.ask({ change: "update", databases: [{ uuid: "db1" }], fields: { enabled: false } });
  expect(h.shown(off.json)[1]).toBe('"shop-1": vypnout, dál se zálohovat nebude. Ukládá na server.');
  expect(JSON.parse(off.json.params).irreversible).toBeUndefined();
  expect((await h.ask({ change: "update", databases: [{ uuid: "db2" }], fields: { enabled: true } })).json.code).toBe("coolify_nothing_to_do");
  expect((await h.ask({ change: "update", databases: [{ uuid: "db3" }], fields: { enabled: true } })).status).toBe(400); // it has none
  h.coolify.backups.db1.push(schedule({ uuid: "bak9" }));
  expect((await h.ask({ change: "update", databases: [{ uuid: "db1" }], fields: { enabled: true } })).json.error).toContain("backup_uuid");
});

test("one backup now: says that it only started", async () => {
  const h = harness(2);
  h.coolify.backups.db1 = [schedule({ databases_to_backup: "shop1" })];
  const r = await h.ask({ change: "run", databases: [{ uuid: "db1" }] });
  expect(r.json.op).toBe("coolify-start");
  expect(h.shown(r.json)).toEqual(["Spustí jednu zálohu hned teď u 1 databáze. Pravidelné časy se nemění. Když se povede, Coolify smaže starší kopie nad uvedený limit.", '"shop-1": zálohuje databázi "shop1", nechá 7 posledních kopií. Ukládá na server.']);
  const done = await h.approve(r.json.id);
  expect(done.json.result).toContain('"shop-1": Coolify zálohu zařadilo.');
  expect(h.coolify.changes()).toEqual([{ method: "PATCH", path: "/databases/db1/backups/bak1", body: { backup_now: true } }]);
  h.coolify.broken.db1 = "lost";
  const lost = await h.approve((await h.ask({ change: "run", databases: [{ uuid: "db1" }] })).json.id);
  expect(lost.json).toMatchObject({ status: "failed" });
  expect(lost.json.error).toContain("není jisté, jestli se záloha spustila");
  h.coolify.dbs.db1!.status = "exited";
  expect((await h.ask({ change: "run", databases: [{ uuid: "db1" }] })).json.error).toContain("not running");
});

test("wrong requests are refused before the owner sees them", async () => {
  const h = harness();
  h.coolify.dbs.db3!.database_type = "standalone-redis";
  const one = (fields: object, x: object = {}) => ({ change: "create", databases: [{ uuid: "db1", ...x }], fields });
  for (const [body, says] of [
    [{ ...daily(1), change: "delete" }, "create, update, run"], [{ change: "create", databases: [], fields: KEEP }, "1 to 30"], [{ change: "create", databases: Array.from({ length: 31 }, (_, i) => ({ uuid: `x${i}` })), fields: KEEP }, "1 to 30"],
    [{ change: "create", databases: [{ uuid: "db1" }, { uuid: "db1" }], fields: { ...KEEP, frequency: "0 2 * * *" } }, "twice"], [one({ frequency: "0 2 * * *" }), "how many copies"], [one({ frequency: "0 2 * * *", database_backup_retention_amount_locally: 0 }), "how many copies"],
    [one(KEEP), "frequency"], [one({ ...KEEP, frequency: "61 2 * * *" }), "frequency"], [one({ ...KEEP, frequency: "0 2 * * *", save_s3: true }), "save_s3"], [one({ ...KEEP, frequency: "0 2 * * *", databases_to_backup: "a; rm -rf /" }), "databases_to_backup"],
    [one({ ...KEEP, frequency: "0 2 * * *" }, { backup_uuid: "b" }), "backup_uuid"], [one({ ...KEEP, frequency: "0 2 * * *" }, { uuid: "db3" }), "redis"], [one({ ...KEEP, frequency: "0 2 * * *" }, { uuid: "svcdb1" }), "inside a service"],
    [one({ ...KEEP, frequency: "0 2 * * *", dump_all: true, databases_to_backup: "a" }), "dump_all"], [{ change: "update", databases: [{ uuid: "db1" }], fields: { dump_all: true } }, "dump_all"], [{ change: "run", databases: [{ uuid: "db1" }], fields: KEEP }, "fields"],
  ] as [object, string][]) {
    const r = await h.ask(body);
    expect([r.status >= 400, r.json.error]).toEqual([true, expect.stringContaining(says)]);
  }
  expect(h.notes).toEqual([]);
});

test("only refusals: the same request finishes the rest", async () => {
  const h = harness(2);
  h.coolify.broken.db2 = 403;
  const done = await h.approve((await h.ask(daily(2))).json.id);
  expect(done.json.error.split("\n").slice(1)).toEqual(['"shop-2": nepovedlo se, záloha nastavená není. Coolify acme responded with 403.', '"shop-1": záloha je nastavená.', "Zbytek dokončí stejná žádost, hotové databáze přeskočí."]);
});

test("a schedule of a part of MongoDB does not pass for the whole", async () => {
  const h = harness(1), body = { change: "create", databases: [{ uuid: "db1" }], fields: { ...KEEP, frequency: "5 2 * * *" } };
  h.coolify.dbs.db1!.database_type = "standalone-mongodb";
  h.coolify.backups.db1 = [schedule({ databases_to_backup: "only_one" })];
  expect((await h.ask(body)).json.code).toBe("coolify_backup_exists");
  for (const whole of [null, "*"]) { h.coolify.backups.db1[0]!.databases_to_backup = whole; expect((await h.ask(body)).json.code).toBe("coolify_nothing_to_do"); }
});

test("copies only in S3: the limits of the server are not passed off as theirs", async () => {
  const h = harness(1), line = async (change: object) => { const r = await h.ask({ databases: [{ uuid: "db1" }], ...change }); return [h.shown(r.json)[1], JSON.parse(r.json.params).irreversible]; };
  h.coolify.backups.db1 = [schedule({ databases_to_backup: "a,b", save_s3: true, disable_local_backup: true, database_backup_retention_days_s3: 2 })];
  expect(await line({ change: "run" })).toEqual(['"shop-1": zálohuje databáze "a,b", počet a stáří kopií platí pro každou zvlášť, v S3 smaže kopie starší než 2 dny. Ukládá jen do úložiště S3, které má nastavené.', undefined]);
  expect(await line({ change: "update", fields: { database_backup_retention_amount_locally: 3 } })).toEqual(['"shop-1": jiný limit kopií na serveru, který se neprojeví, protože kopie jsou jen v S3. Ukládá jen do úložiště S3, které má nastavené.', undefined]);
  expect((await line({ change: "update", fields: { timeout: 600, missing_backup_notification_days: 2 } }))[0]).toStartWith('"shop-1": smí trvat nejvýš 600 s (teď 3600); upozorní, když 2 dny žádná neproběhne (teď na chybějící neupozorní).');
});

test("other engines: what is backed up is said, and what Coolify would ignore is refused", async () => {
  const h = harness(3), fields = { ...KEEP, frequency: "0 2 * * *" };
  Object.assign(h.coolify.dbs.db1!, { database_type: "standalone-mongodb" });
  Object.assign(h.coolify.dbs.db2!, { database_type: "standalone-mariadb", mariadb_database: "crm" });
  const r = await h.ask({ change: "create", databases: [{ uuid: "db1" }, { uuid: "db2" }, { uuid: "db3", fields: { dump_all: true } }], fields });
  expect(h.shown(r.json).slice(1, 4).map((l) => l.split("kopií. ")[1])).toEqual(["Zálohuje všechny databáze v ní.", 'Zálohuje databázi "crm".', "Zálohuje všechny databáze v ní."]);
  expect((await h.approve(r.json.id)).json.status).toBe("executed");
  const all = { change: "create", databases: [{ uuid: "db1" }], fields: { ...fields, dump_all: true } };
  expect((await h.ask(all)).status).toBe(400);
  h.coolify.dbs.db1!.database_type = "standalone-clickhouse";
  expect((await h.ask(all)).status).toBe(400);
  delete h.coolify.dbs.db2!.mariadb_database; h.coolify.backups.db2 = [];
  expect((await h.ask({ change: "create", databases: [{ uuid: "db2" }], fields })).json.error).toContain("does not say the name");
});

test("the time of a schedule in words", () => {
  for (const [cron, words] of [["5 2 * * *", "každý den ve 2:05"], ["0 0 * * *", "každý den v 0:00"], ["daily", "každý den v 0:00"], ["30 14 * * 1", "každé pondělí ve 14:30"], ["0 5 * * 7", "každou neděli v 5:00"], ["0 3 1 * *", "každý měsíc 1. den ve 3:00"],
    ["hourly", "každou celou hodinu"], ["7 * * * *", "každou hodinu v 7. minutě"], ["constructor", 'podle cronu "constructor"'], ["* * * * *", "každou minutu"], ["*/15 2 * * *", 'podle cronu "*/15 2 * * *"'], ["0 2 1 * 1", 'podle cronu "0 2 1 * 1"']] as const) expect(czechTime(cron)).toBe(words);
  for (const bad of ["", "x", "constructor", "toString", "0 24 * * *", "60 2 * * *", "0 2 * *", "0 2 * * * *", "0 2 0 * *", "0 2 * 13 *", "0 2 * * 8", "5-1 2 * * *", "*/0 2 * * *", "0 2 * * *; ls"]) expect([bad, checkCron(bad)]).toEqual([bad, undefined]);
  for (const good of ["0 2 * * *", "1,31 2-4 */2 * 1-5"]) expect(checkCron(good)).toBe(good);
  expect(checkCron("daily")).toBe("0 0 * * *");
  expect(sameSchedule({ frequency: "daily", enabled: true }, { frequency: "0 0 * * *" })).toBe(true);
  expect(sameSchedule({ frequency: "daily" }, { frequency: "0 0 * * *", enabled: true })).toBe(false);
});
