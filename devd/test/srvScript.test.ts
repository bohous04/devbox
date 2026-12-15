// `image/srv` against a fake devd (Bun.serve) — verifies that srv itself recognises whether
// the given target is an explicit `user@host`, a server alias of the key (from GET
// /api/op/ssh-keys), or an unknown word, and that devd receives EXACTLY one of
// `server`/`target` (never both at once, see global-constraints: an explicit
// user@host always wins over an alias). The script runs as a real subprocess
// (`bash image/srv …`), not as a unit test of some JS function — we want to
// catch the ssh(1) option parsing and the final `exec ssh` too.
import { afterEach, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

const SRV = join(import.meta.dir, "..", "..", "image", "srv");

interface SshServerFixture { name: string; user: string; host: string; port: number; }
interface KeyFixture { title: string; vault: string; servers: SshServerFixture[]; }

const cleanups: (() => void)[] = [];
afterEach(() => { while (cleanups.length) cleanups.pop()!(); });

// Fake `ssh` on PATH: does not touch the network, just prints its arguments, one per line
// (prefix `ARG:`), so the comparison in the test does not depend on quoting/spaces.
function fakeSshBinDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "srv-bin-"));
  const bin = join(dir, "ssh");
  writeFileSync(bin, '#!/usr/bin/env bash\nfor a in "$@"; do printf \'ARG:%s\\n\' "$a"; done\n');
  chmodSync(bin, 0o755);
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

// A real unix socket (not just an empty file) — `srv` tests `[ -S "$SSH_AUTH_SOCK" ]`.
function fakeAgentSocket(): string {
  const dir = mkdtempSync(join(tmpdir(), "srv-sock-"));
  const path = join(dir, "agent.sock");
  const server: Server = createServer();
  server.listen(path);
  cleanups.push(() => { server.close(); rmSync(dir, { recursive: true, force: true }); });
  return path;
}

// Fake devd: GET /api/op/ssh-keys returns the fixture, POST /api/ssh-approvals answers
// 200 right away (live grant) and remembers the request body — no polling loop on 202.
function fakeDevd(keys: KeyFixture[]) {
  const posted: Record<string, unknown>[] = [];
  const server = Bun.serve({
    port: 0,
    fetch: async (req) => {
      const url = new URL(req.url);
      if (req.method === "GET" && url.pathname === "/api/op/ssh-keys") {
        return Response.json({ keys });
      }
      if (req.method === "POST" && url.pathname === "/api/ssh-approvals") {
        posted.push((await req.json()) as Record<string, unknown>);
        return Response.json({ agentSock: "/fake/agent.sock", expiresAt: null });
      }
      return new Response("not found", { status: 404 });
    },
  });
  cleanups.push(() => server.stop(true));
  return { url: `http://127.0.0.1:${server.port}`, posted };
}

async function runSrv(args: string[], env: Record<string, string>) {
  const p = Bun.spawn([process.env.SRV_TEST_BASH ?? "bash", SRV, ...args], {
    env: { ...process.env, ...env },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(p.stdout).text(),
    new Response(p.stderr).text(),
    p.exited,
  ]);
  return { stdout, stderr, code };
}

// srv always points ssh at the granted agent explicitly: an owner's `IdentityAgent` in ~/.ssh/config (e.g. a
// 1Password agent under `Host *`) would otherwise beat SSH_AUTH_SOCK and offer every key but the granted one.
const AGENT = ["-o", "IdentityAgent=SSH_AUTH_SOCK"];

function argv(stdout: string): string[] {
  return stdout
    .split("\n")
    .filter((l) => l.startsWith("ARG:"))
    .map((l) => l.slice("ARG:".length));
}

const SERVERS: KeyFixture[] = [
  { title: "shop", vault: "Private", servers: [
    { name: "shop-root", user: "root", host: "192.0.2.11", port: 22 },
  ] },
];

test("explicit user@host always wins over an alias — target with port from -p, ssh argv unchanged", async () => {
  const { url, posted } = fakeDevd(SERVERS);
  const binDir = fakeSshBinDir();
  const sock = fakeAgentSocket();
  const { code, stdout, stderr } = await runSrv(
    ["shop", "--why", "reason", "-o", "X", "-p", "2222", "root@1.2.3.4", "uptime"],
    { PATH: `${binDir}:${process.env.PATH}`, DEVD_URL: url, DEVD_SESSION_ID: "dev-test", SRV_AGENT_SOCK: sock },
  );
  expect(stderr).toBe("");
  expect(code).toBe(0);
  expect(posted).toHaveLength(1);
  expect(posted[0]!.target).toBe("root@1.2.3.4:2222");
  expect(posted[0]!.server).toBeUndefined();
  expect(argv(stdout)).toEqual([...AGENT, "-o", "X", "-p", "2222", "root@1.2.3.4", "uptime"]);
});

test("key server alias → server in the request, ssh argv replaces the target with -p <port> <user>@<host>", async () => {
  const { url, posted } = fakeDevd(SERVERS);
  const binDir = fakeSshBinDir();
  const sock = fakeAgentSocket();
  const { code, stdout, stderr } = await runSrv(
    ["shop", "--why", "reason", "shop-root"],
    { PATH: `${binDir}:${process.env.PATH}`, DEVD_URL: url, DEVD_SESSION_ID: "dev-test", SRV_AGENT_SOCK: sock },
  );
  expect(stderr).toBe("");
  expect(code).toBe(0);
  expect(posted).toHaveLength(1);
  expect(posted[0]!.server).toBe("shop-root");
  expect(posted[0]!.target).toBeUndefined();
  expect(argv(stdout)).toEqual([...AGENT, "-p", "22", "root@192.0.2.11"]);
});

test("alias in the middle of ssh options and with a command — replaced only at the target position, the rest stays", async () => {
  const { url, posted } = fakeDevd(SERVERS);
  const binDir = fakeSshBinDir();
  const sock = fakeAgentSocket();
  const { code, stdout } = await runSrv(
    ["shop", "--why", "reason", "-o", "StrictHostKeyChecking=no", "shop-root", "uptime", "-a"],
    { PATH: `${binDir}:${process.env.PATH}`, DEVD_URL: url, DEVD_SESSION_ID: "dev-test", SRV_AGENT_SOCK: sock },
  );
  expect(code).toBe(0);
  expect(posted).toHaveLength(1);
  expect(posted[0]!.server).toBe("shop-root");
  expect(argv(stdout)).toEqual([...AGENT, "-o", "StrictHostKeyChecking=no", "-p", "22", "root@192.0.2.11", "uptime", "-a"]);
});

test("unknown word without '@' and no alias match → target unchanged", async () => {
  const { url, posted } = fakeDevd(SERVERS);
  const binDir = fakeSshBinDir();
  const sock = fakeAgentSocket();
  const { code, stderr } = await runSrv(
    ["shop", "--why", "reason", "foo"],
    { PATH: `${binDir}:${process.env.PATH}`, DEVD_URL: url, DEVD_SESSION_ID: "dev-test", SRV_AGENT_SOCK: sock },
  );
  expect(stderr).toBe("");
  expect(code).toBe(0);
  expect(posted).toHaveLength(1);
  expect(posted[0]!.target).toBe("foo");
  expect(posted[0]!.server).toBeUndefined();
});

test("no arguments: the listing contains the key servers as '<name>  <user>@<host>:<port>'", async () => {
  const { url } = fakeDevd(SERVERS);
  const { code, stdout } = await runSrv([], { DEVD_URL: url, DEVD_SESSION_ID: "dev-test" });
  expect(code).toBe(0);
  expect(stdout).toContain("shop-root  root@192.0.2.11:22");
});

async function postedTarget(args: string[]) {
  const { url, posted } = fakeDevd(SERVERS);
  const binDir = fakeSshBinDir();
  const sock = fakeAgentSocket();
  const { code, stdout, stderr } = await runSrv(
    ["shop", "--why", "reason", ...args],
    { PATH: `${binDir}:${process.env.PATH}`, DEVD_URL: url, DEVD_SESSION_ID: "dev-test", SRV_AGENT_SOCK: sock },
  );
  expect(stderr).toBe("");
  expect(code).toBe(0);
  expect(posted).toHaveLength(1);
  return { body: posted[0]!, argv: argv(stdout) };
}

test("glued -p2222 is taken as the port, ssh argv unchanged", async () => {
  const { body, argv: a } = await postedTarget(["-p2222", "root@1.2.3.4"]);
  expect(body.target).toBe("root@1.2.3.4:2222");
  expect(a).toEqual([...AGENT, "-p2222", "root@1.2.3.4"]);
});

test("-p AFTER the target is still used as the target port in the request", async () => {
  const { body, argv: a } = await postedTarget(["root@1.2.3.4", "-p", "2222", "uptime"]);
  expect(body.target).toBe("root@1.2.3.4:2222");
  expect(a).toEqual([...AGENT, "root@1.2.3.4", "-p", "2222", "uptime"]);
});

test("-p in the command (after the first command word) is not treated as a port", async () => {
  const { body } = await postedTarget(["root@1.2.3.4", "ls", "-p", "9"]);
  expect(body.target).toBe("root@1.2.3.4");
});

test("-l user and glued -luser with a host without '@' → target user@host[:port]", async () => {
  expect((await postedTarget(["-l", "deploy", "foo"])).body.target).toBe("deploy@foo");
  expect((await postedTarget(["-ldeploy", "-p2222", "foo"])).body.target).toBe("deploy@foo:2222");
  expect((await postedTarget(["foo", "-ldeploy"])).body.target).toBe("deploy@foo");
});

test("explicit user@host wins over -l", async () => {
  expect((await postedTarget(["-l", "deploy", "root@1.2.3.4"])).body.target).toBe("root@1.2.3.4");
});

const ID = "ap-1";

// Fake devd with the 202 flow (create → poll → activate) that records every request's headers.
// fakeDevd above stays as it is: its 200 answer is what the older tests rely on.
function fakeDevdFlow() {
  const headers: { path: string; "x-devbox-session": string | null; "x-devbox-session-secret": string | null }[] = [];
  const server = Bun.serve({
    port: 0,
    fetch: (req) => {
      const url = new URL(req.url);
      headers.push({
        path: url.pathname,
        "x-devbox-session": req.headers.get("x-devbox-session"),
        "x-devbox-session-secret": req.headers.get("x-devbox-session-secret"),
      });
      if (req.method === "POST" && url.pathname === "/api/ssh-approvals") return Response.json({ id: ID }, { status: 202 });
      if (req.method === "GET" && url.pathname === `/api/ssh-approvals/${ID}`) return Response.json({ status: "approved" });
      if (req.method === "POST" && url.pathname === `/api/ssh-approvals/${ID}/activate`) return Response.json({ agentSock: "/fake/agent.sock" });
      return new Response("not found", { status: 404 });
    },
  });
  cleanups.push(() => server.stop(true));
  return { url: `http://127.0.0.1:${server.port}`, headers };
}

test("with DEVBOX_SESSION_SECRET every session call carries it next to the session id", async () => {
  const d = fakeDevdFlow();
  const sock = fakeAgentSocket();
  const r = await runSrv(["shop", "--why", "deploy", "root@host.test"], {
    DEVD_URL: d.url, DEVD_SESSION_ID: "dev-mac-notes", DEVBOX_SESSION_SECRET: "s3", SRV_AGENT_SOCK: sock,
    PATH: `${fakeSshBinDir()}:${process.env.PATH}`,
  });
  expect(r.code).toBe(0);
  const session = d.headers.filter((x) => x.path !== `/api/ssh-approvals/${ID}`);
  expect(session.map((x) => x.path)).toEqual(["/api/ssh-approvals", `/api/ssh-approvals/${ID}/activate`]);
  for (const h of session) {
    expect([h["x-devbox-session"], h["x-devbox-session-secret"]]).toEqual(["dev-mac-notes", "s3"]);
  }
});

test("the key listing and the alias lookup carry the secret too", async () => {
  const { url, posted } = fakeDevd(SERVERS);
  const headers: (string | null)[] = [];
  const spy = Bun.serve({
    port: 0,
    fetch: (req) => {
      if (new URL(req.url).pathname === "/api/op/ssh-keys") headers.push(req.headers.get("x-devbox-session-secret"));
      return fetch(url + new URL(req.url).pathname, { method: req.method, body: req.method === "POST" ? req.body : undefined });
    },
  });
  cleanups.push(() => spy.stop(true));
  const env = { DEVD_URL: `http://127.0.0.1:${spy.port}`, DEVD_SESSION_ID: "dev-mac-notes", DEVBOX_SESSION_SECRET: "s3" };
  expect((await runSrv([], env)).code).toBe(0);
  const r = await runSrv(["shop", "--why", "x", "shop-root"], { ...env, SRV_AGENT_SOCK: fakeAgentSocket(), PATH: `${fakeSshBinDir()}:${process.env.PATH}` });
  expect(r.code).toBe(0);
  expect(posted).toHaveLength(1);
  expect(headers).toEqual(["s3", "s3"]);
});

test("without it (a container) no secret header is sent", async () => {
  const d = fakeDevdFlow();
  const r = await runSrv(["shop", "--why", "deploy", "root@host.test"], {
    DEVD_URL: d.url, DEVD_SESSION_ID: "dev-acme-web", DEVBOX_SESSION_SECRET: "", SRV_AGENT_SOCK: fakeAgentSocket(),
    PATH: `${fakeSshBinDir()}:${process.env.PATH}`,
  });
  expect(r.code).toBe(0);
  expect(d.headers.length).toBe(3);
  for (const h of d.headers) expect(h["x-devbox-session-secret"]).toBeNull();
  expect(d.headers[0]!["x-devbox-session"]).toBe("dev-acme-web");
});

test("a request with no target and no ssh arguments ends with the connect hint", async () => {
  const { url } = fakeDevd(SERVERS);
  const sock = fakeAgentSocket();
  const r = await runSrv(["shop", "--why", "x"], { DEVD_URL: url, DEVD_SESSION_ID: "dev-mac-notes", SRV_AGENT_SOCK: sock });
  expect(r.stderr).toBe("");
  expect(r.code).toBe(0);
  expect(r.stdout.trimEnd().split("\n").pop()).toBe(`Now connect: SSH_AUTH_SOCK=${sock} ssh -o IdentityAgent=SSH_AUTH_SOCK user@host`);
});

test("the Mac wrapper runs the same script", async () => {
  const wrapper = join(import.meta.dir, "..", "..", "listener", "session-bin", "srv");
  const { url } = fakeDevd(SERVERS);
  const env = { ...process.env, DEVD_URL: url, DEVD_SESSION_ID: "dev-mac-notes", SRV_AGENT_SOCK: fakeAgentSocket() };
  const run = async (cmd: string[]) => {
    const p = Bun.spawn(cmd, { env, stdout: "pipe", stderr: "pipe" });
    const [stdout, stderr, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
    return { stdout, stderr, code };
  };
  const direct = await run(["/bin/bash", SRV]);
  const viaWrapper = await run([wrapper]);
  expect(viaWrapper.code).toBe(0);
  expect(viaWrapper.stdout).toContain("shop-root  root@192.0.2.11:22");
  expect(viaWrapper).toEqual(direct);
  expect((await run([wrapper, "shop"])).code).toBe(2);
});
