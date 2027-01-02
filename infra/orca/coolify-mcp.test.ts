import { afterAll, expect, test } from "bun:test";
import { join } from "node:path";
import { ACTIONS } from "../../devd/src/coolifyRequests";
import { CREATIONS } from "../../devd/src/coolifyCatalog";

const seen: { method: string; path: string; body: any }[] = [];
let status = "pending";
const devd = Bun.serve({
  port: 0, hostname: "127.0.0.1",
  fetch: async (req) => {
    const { pathname: path } = new URL(req.url), body = req.method === "POST" ? await req.json() : undefined;
    seen.push({ method: req.method, path, body });
    const row = { id: 7, op: "coolify-env", status, params: JSON.stringify({ changes: JSON.stringify(["Change API_KEY."]) }), result: null, error: null };
    if (path.endsWith("/requests") || path === "/api/operations/7") return Response.json(row);
    if (path.endsWith("/secrets")) return Response.json({ error: "nothing to read" }, { status: 404 });
    return Response.json({ items: [], left_out: ["value"] });
  },
});
afterAll(() => { devd.stop(true); });

/** Sends the messages and closes stdin; the server has to answer all of them before it ends. */
async function talk(...messages: object[]): Promise<any[]> {
  const p = Bun.spawn(["node", join(import.meta.dir, "coolify-mcp")], { stdin: "pipe", stdout: "pipe", stderr: "inherit", env: { ...process.env, DEVD_URL: `http://127.0.0.1:${devd.port}` } });
  for (const m of messages) p.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...m })}\n`);
  await p.stdin.end();
  const out = await new Response(p.stdout).text();
  expect(await p.exited).toBe(0);
  return out.trim().split("\n").map((l) => JSON.parse(l)).sort((a, b) => a.id - b.id);
}
const call = async (name: string, args: object) => {
  const [r] = await talk({ id: 1, method: "tools/call", params: { name, arguments: args } });
  return { error: r.result.isError === true, text: r.result.content[0].text as string };
};

test("speaks MCP and offers every action of devd's catalogue", async () => {
  const [init, list, unknown] = await talk({ id: 1, method: "initialize", params: { protocolVersion: "2025-03-26" } }, { method: "notifications/initialized" }, { id: 2, method: "tools/list" }, { id: 3, method: "nonsense" });
  expect(init.result).toMatchObject({ protocolVersion: "2025-03-26", capabilities: { tools: {} } });
  expect(unknown.error.code).toBe(-32601);
  const tools = Object.fromEntries(list.result.tools.map((t: any) => [t.name, t]));
  expect(tools.create.inputSchema.properties.kind.enum.sort()).toEqual(Object.keys(CREATIONS).sort());
  const changing = Object.keys(tools).filter((n) => tools[n].inputSchema.properties.why);
  for (const n of changing) expect(tools[n].description).toContain("the owner sees the request");
  const args = { instance: "acme", kind: "application", uuid: "app1", why: "x", fields: {}, change: "add", what: "env", databases: [] };
  seen.length = 0;
  for (const n of changing.filter((n) => n !== "control")) await call(n, args);
  for (const action of tools.control.inputSchema.properties.action.enum) await call("control", { ...args, action });
  expect(seen.map((s) => s.body.action).sort()).toEqual(Object.keys(ACTIONS).sort());
}, 30_000);

test("odd input does not end the server, and only a known protocol version is confirmed", async () => {
  const answers = await talk({ id: 1, method: "initialize", params: { protocolVersion: "1999-01-01" } }, { id: 2, method: "tools/call", params: null }, { id: 3, method: "initialize", params: null }, { id: 4, method: "ping", params: null });
  expect(answers.map((a) => a.result.protocolVersion)).toEqual(["2025-06-18", undefined, "2025-06-18", undefined]);
  expect(answers[1].result.isError).toBe(true);
});

test("a change returns at once with the request's id; status waits only as long as asked", async () => {
  seen.length = 0;
  const change = { instance: "acme", kind: "application", uuid: "app1", set: [{ key: "API_KEY", value: "v" }], why: "New key." };
  const asked = await call("change_env", change);
  expect(JSON.parse(asked.text)).toMatchObject({ request_id: 7, status: "pending", owner_sees: ["Change API_KEY."] });
  const { instance, ...body } = change;
  expect(seen).toEqual([{ method: "POST", path: "/api/coolify/acme/requests", body: { action: "env", ...body } }]);
  const started = Date.now();
  expect(JSON.parse((await call("request_status", { request_id: 7, wait_seconds: 1 })).text).status).toBe("pending");
  expect(Date.now() - started).toBeLessThan(5000);
  status = "rejected";
  expect(JSON.parse((await call("request_status", { request_id: 7, wait_seconds: 45 })).text).status).toBe("rejected");
}, 15_000);

test("reading and errors", async () => {
  seen.length = 0;
  expect((await call("get", { instance: "acme", kind: "application", uuid: "app1", part: "envs" })).text).toContain("left_out");
  expect(seen[0]!.path).toBe("/api/coolify/acme/resources/application/app1/envs");
  expect(await call("read_secrets", { request_id: 7 })).toEqual({ error: true, text: "nothing to read" });
  expect(await call("get", { instance: "acme" })).toEqual({ error: true, text: "missing kind" });
  expect(await call("constructor", {})).toEqual({ error: true, text: "unknown tool constructor" });
}, 15_000);

test("orca-project update puts every file the image copies into the build folder", async () => {
  const [dockerfile, script] = await Promise.all(["Dockerfile", "orca-project"].map((f) => Bun.file(join(import.meta.dir, f)).text()));
  const update = script!.match(/^update\(\) \{[\s\S]*?^\}/m)![0];
  const files = [...dockerfile!.matchAll(/^COPY (?!.*--from=)(.*)$/gm)].flatMap((m) => m[1]!.split(/\s+/).filter((f) => !f.startsWith("--")).slice(0, -1));
  expect(files).toContain("coolify-mcp");
  expect(files.filter((f) => !update.includes(`"$LIB/${f}"`) && !update.includes(`"$dir/${f}"`))).toEqual([]);
});
