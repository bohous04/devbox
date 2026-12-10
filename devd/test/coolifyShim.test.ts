import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { createServer } from "node:http";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { COOLIFY_MCP_BIN, COOLIFY_MCP_VERSION, withCoolifyCompatibility, buildAgySyncCommands, buildSyncCommands, buildCodexSyncCommands, buildGrokSyncCommands } from "../src/claudeSetup";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
const source = readFileSync(new URL("../../image/vendor/coolify-cf-shim.cjs", import.meta.url), "utf8");
function shim(env: Record<string, string>, doFetch?: (input: any, init?: any) => Promise<Response>) {
  const calls: { input: any; init: any }[] = [];
  const context = { process: { env }, URL, Headers, fetch: async (input: any, init: any) => { calls.push({ input, init }); return doFetch ? doFetch(input, init) : new Response("{}"); } };
  runInNewContext(source, context);
  return { calls, fetch: context.fetch };
}

test("legacy deploy GET becomes one POST with original UUID query even without CF", async () => {
  const s = shim({ COOLIFY_BASE_URL: "https://coolify.example.com" });
  await s.fetch("https://coolify.example.com/api/v1/deploy?uuid=app123&force=false", { method: "GET", headers: { authorization: "Bearer PRIVATE" } });
  expect(s.calls).toHaveLength(1);
  expect(s.calls[0]!.init.method).toBe("POST");
  expect(s.calls[0]!.init.redirect).toBe("error");
  expect(s.calls[0]!.input).toContain("uuid=app123&force=false");
  expect(s.calls[0]!.init.headers.get("authorization")).toBe("Bearer PRIVATE");
});

test("Request objects retain headers and target when corrected", async () => {
  const s = shim({ COOLIFY_BASE_URL: "https://coolify.example.com" });
  const request = new Request("https://coolify.example.com/api/v1/deploy?tag=site", { headers: { authorization: "Bearer PRIVATE" } });
  await s.fetch(request, undefined);
  expect(s.calls[0]!.input).toBe(request);
  expect(s.calls[0]!.init.method).toBe("POST");
  expect(s.calls[0]!.init.headers.get("authorization")).toBe("Bearer PRIVATE");
});

test("different origin and similar path are never rewritten or sent CF credentials", async () => {
  const s = shim({ COOLIFY_BASE_URL: "https://coolify.example.com", COOLIFY_CF_ACCESS_CLIENT_ID: "ID", COOLIFY_CF_ACCESS_CLIENT_SECRET: "SECRET" });
  const foreign = { method: "GET" };
  await s.fetch("https://other.example.com/api/v1/deploy?uuid=a", foreign);
  expect(s.calls[0]!.init).toBe(foreign);
  await s.fetch("https://coolify.example.com/api/v1/deployments", { method: "GET" });
  expect(s.calls[1]!.init.method).toBe("GET");
  expect(s.calls[1]!.init.headers.get("CF-Access-Client-Secret")).toBe("SECRET");
  expect(s.calls[1]!.init.redirect).toBe("error");
});

test("new POST stays POST and preserves JSON body, no duplicate call", async () => {
  const s = shim({ COOLIFY_BASE_URL: "https://coolify.example.com" });
  const init = { method: "POST", body: JSON.stringify({ uuid: "a" }) };
  await s.fetch("https://coolify.example.com/api/v1/deploy", init);
  expect(s.calls).toHaveLength(1);
  expect(s.calls[0]!.init).toMatchObject({ ...init, redirect: "error" });
});

test("real HTTP redirects cannot forward CF credentials or replay deployment triggers", async () => {
  let received = 0, attempted = 0;
  const destination = createServer((_request, response) => { received++; response.end("{}"); });
  destination.listen(0, "127.0.0.1");
  await once(destination, "listening");
  const origin = createServer((_request, response) => {
    attempted++;
    response.writeHead(307, { location: `http://127.0.0.1:${(destination.address() as AddressInfo).port}/capture` });
    response.end();
  });
  origin.listen(0, "127.0.0.1");
  await once(origin, "listening");
  try {
    const base = `http://127.0.0.1:${(origin.address() as AddressInfo).port}`;
    const cf = shim({ COOLIFY_BASE_URL: base, COOLIFY_CF_ACCESS_CLIENT_ID: "test-id", COOLIFY_CF_ACCESS_CLIENT_SECRET: "test-secret" }, fetch);
    await expect(cf.fetch(`${base}/api/v1/databases`, { redirect: "follow" })).rejects.toThrow();
    const noCf = shim({ COOLIFY_BASE_URL: base }, fetch);
    for (const method of ["GET", "POST"]) {
      await expect(noCf.fetch(`${base}/api/v1/deploy?uuid=isolated`, { method, redirect: "follow" })).rejects.toThrow();
    }
    expect(attempted).toBe(3);
    expect(received).toBe(0);
  } finally {
    origin.closeAllConnections(); destination.closeAllConnections();
    await Promise.all([
      new Promise<void>((resolve) => origin.close(() => resolve())),
      new Promise<void>((resolve) => destination.close(() => resolve())),
    ]);
  }
});

test("missing or invalid configured base makes shim transparent", async () => {
  const s = shim({ COOLIFY_CF_ACCESS_CLIENT_ID: "ID", COOLIFY_CF_ACCESS_CLIENT_SECRET: "SECRET" });
  const init = { method: "GET" };
  await s.fetch("https://coolify.example.com/api/v1/deploy", init);
  expect(s.calls[0]!.init).toBe(init);
});

test("MCP sync enables compatibility once while preserving other node flags", () => {
  const defs = { "acme-coolify": { command: "npx", args: ["@masonator/coolify-mcp@2.12.0"], env: { COOLIFY_BASE_URL: "https://coolify.example.com", NODE_OPTIONS: "--max-old-space-size=2048" } }, other: { command: "npx", env: { OTHER: "value" } } };
  const once = withCoolifyCompatibility(defs);
  expect((once["acme-coolify"] as any).env.NODE_OPTIONS).toBe("--max-old-space-size=2048 --require /opt/coolify-cf-shim.cjs");
  expect(withCoolifyCompatibility(once)).toEqual(once);
  expect(once.other).toBe(defs.other);
  expect(defs["acme-coolify"].env.NODE_OPTIONS).toBe("--max-old-space-size=2048");
  const setup = { marketplaces: [], plugins: [] };
  for (const result of [buildSyncCommands(setup, defs), buildCodexSyncCommands(setup, defs).cmds, buildGrokSyncCommands(setup, defs).cmds]) {
    expect(JSON.stringify(result)).toContain("/opt/coolify-cf-shim.cjs");
  }
});

const coolifyDef = (args: string[]) => ({ command: "npx", args, env: { COOLIFY_BASE_URL: "https://coolify.example.com" } });

test("the image installs the same coolify-mcp version the sync points at", () => {
  const dockerfile = readFileSync(new URL("../../image/Dockerfile", import.meta.url), "utf8");
  expect(dockerfile).toContain(`ARG COOLIFY_MCP_VERSION=${COOLIFY_MCP_VERSION}\n`);
  expect(dockerfile).toContain("npm install -g --prefix /opt/coolify-mcp/${COOLIFY_MCP_VERSION} @masonator/coolify-mcp@${COOLIFY_MCP_VERSION}");
  expect(COOLIFY_MCP_BIN).toBe(`/opt/coolify-mcp/${COOLIFY_MCP_VERSION}/bin/coolify-mcp`);
});

test("npx of the image's coolify-mcp version runs the installed binary instead of the shared npx cache", () => {
  const out = withCoolifyCompatibility({ "acme-coolify": coolifyDef([`@masonator/coolify-mcp@${COOLIFY_MCP_VERSION}`]) });
  const def = out["acme-coolify"] as any;
  expect(def.command).toBe("sh");
  expect(def.args.slice(2)).toEqual([COOLIFY_MCP_BIN, `@masonator/coolify-mcp@${COOLIFY_MCP_VERSION}`]);
  // every agent arm gets the same wrapper, in the same order
  const setup = { marketplaces: [], plugins: [] };
  const addJson = buildSyncCommands(setup, out).find((c) => c[2] === "add-json")!;
  expect(JSON.parse(addJson.at(-1)!).args).toEqual(def.args);
  for (const cmds of [buildCodexSyncCommands(setup, out).cmds, buildGrokSyncCommands(setup, out).cmds, buildAgySyncCommands(setup, out).cmds]) {
    expect(JSON.stringify(cmds)).toContain(JSON.stringify(["sh", ...def.args]).slice(1, -1));
  }
  expect(def.env.NODE_OPTIONS).toBe("--require /opt/coolify-cf-shim.cjs");
  expect(withCoolifyCompatibility(out)).toEqual(out);
  // -y is the same package, so it is rewritten too
  expect((withCoolifyCompatibility({ "a-coolify": coolifyDef(["-y", `@masonator/coolify-mcp@${COOLIFY_MCP_VERSION}`]) })["a-coolify"] as any).command).toBe("sh");
});

test("another coolify-mcp version stays on npx, the image does not have it", () => {
  for (const args of [["@masonator/coolify-mcp@9.9.9"], ["@masonator/coolify-mcp"], [`@masonator/coolify-mcp@${COOLIFY_MCP_VERSION}`, "--extra"]]) {
    const def = withCoolifyCompatibility({ "acme-coolify": coolifyDef(args) })["acme-coolify"] as any;
    expect(def.command).toBe("npx");
    expect(def.args).toEqual(args);
  }
});

test("the wrapper runs the installed binary, and the original npx command on an older image", () => {
  const def = withCoolifyCompatibility({ "a-coolify": coolifyDef(["-y", `@masonator/coolify-mcp@${COOLIFY_MCP_VERSION}`]) })["a-coolify"] as any;
  const bin = mkdtempSync(join(tmpdir(), "coolify-bin-"));
  try {
    writeFileSync(join(bin, "npx"), '#!/bin/sh\necho "npx $*"\n'); chmodSync(join(bin, "npx"), 0o755);
    // $0 is the versioned binary path; point it into the temp dir to exercise both branches
    const installed = join(bin, "coolify-mcp");
    const run = () => Bun.spawnSync(["sh", def.args[0], def.args[1], installed, ...def.args.slice(3)],
      { env: { PATH: `${bin}:/bin` } }).stdout.toString().trim();
    expect(run()).toBe(`npx -y @masonator/coolify-mcp@${COOLIFY_MCP_VERSION}`);
    writeFileSync(installed, '#!/bin/sh\necho "installed $#"\n'); chmodSync(installed, 0o755);
    expect(run()).toBe("installed 0");
  } finally { rmSync(bin, { recursive: true, force: true }); }
});
