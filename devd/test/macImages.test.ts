import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createApp } from "../src/api";
import { insertSession, type SessionRow } from "../src/db";
import { ListenerError } from "../src/listener";
import { MacOfflineError, type MacHost } from "../src/macHost";
import { MAX_THREAD_IMAGE_BYTES } from "../src/threadImages";
import { fakeDeps } from "./helpers/apiHarness";
import { png } from "./helpers/images";

const MAC: SessionRow = {
  id: "dev-mac-notes", folder: "mac", project: "mac", repo: "notes", container: "", port_base: -1, status: "running", solo: 0,
  created_at: 0, last_active_at: 0, important: 0, agent: "claude", host: "mac", local_path: "/mac/notes", branch: "session/notes-1",
};
const VPS: SessionRow = {
  id: "dev-acme-web", folder: "acme", project: "portal", repo: "web", container: "devd-test-no-such-container", port_base: 40100,
  status: "running", solo: 0, created_at: 0, last_active_at: 0, important: 0, agent: "claude",
};
const PNG = png(2, 2);
const TXT = new TextEncoder().encode("not an image");

const roots: string[] = [];
afterEach(() => { while (roots.length) rmSync(roots.pop()!, { recursive: true, force: true }); });

function setup() {
  const deps = fakeDeps();
  roots.push(deps.root, deps.dashboardDir!);
  insertSession(deps.db, MAC);
  insertSession(deps.db, VPS);
  const pushed: [string, string, Uint8Array][] = [];
  const mac = { offline: null as Error | null, pushError: null as Error | null, answer: null as ((name: string) => string) | null };
  deps.mac = {
    requireOnline() { if (mac.offline) throw mac.offline; },
    async inboxImage(id: string, name: string, bytes: Uint8Array) {
      pushed.push([id, name, bytes]);
      if (mac.pushError) throw mac.pushError;
      return { path: mac.answer ? mac.answer(name) : `/mac/sessions/${id}/inbox/${name}` };
    },
  } as unknown as MacHost;
  let addr = "127.0.0.1";
  deps.remoteAddr = () => addr;
  const app = createApp(deps);
  const upload = (path: string, body: Uint8Array) =>
    app.request(path, { method: "POST", body, headers: { "content-type": "application/octet-stream" } });
  const stagedFiles = () => { try { return readdirSync(join(deps.root, "_inbox", MAC.id)); } catch { return []; } };
  return { deps, mac, pushed, upload, stagedFiles, setAddr: (a: string) => { addr = a; } };
}

test("a composer image of a Mac session is kept by devd and pushed to the Mac; the answer is the Mac path", async () => {
  const { deps, pushed, upload } = setup();
  const r = await upload(`/api/sessions/${MAC.id}/inbox?for=thread`, PNG);
  const body = (await r.json()) as { path: string; size: number };
  const name = pushed[0]![1];
  expect([r.status, body]).toEqual([201, { path: `/mac/sessions/${MAC.id}/inbox/${name}`, size: PNG.length }]);
  expect(pushed).toEqual([[MAC.id, name, PNG]]);
  expect(existsSync(join(deps.root, "_inbox", MAC.id, name))).toBe(true);
});

test("when the Mac is offline or refuses, devd's copy is removed and the reason is answered", async () => {
  const { mac, pushed, upload, stagedFiles } = setup();
  mac.offline = new MacOfflineError("asleep");
  const r = await upload(`/api/sessions/${MAC.id}/inbox?for=thread`, PNG);
  expect([r.status, await r.json()]).toEqual([503, { error: "the Mac is offline: asleep", code: "mac-offline" }]);
  expect(pushed).toEqual([]);
  mac.offline = null;
  mac.pushError = new ListenerError(404, "no session dev-mac-notes on the Mac", "no-session");
  const r2 = await upload(`/api/sessions/${MAC.id}/inbox?for=thread`, PNG);
  expect([r2.status, await r2.json()]).toEqual([404, { error: "no session dev-mac-notes on the Mac", code: "no-session" }]);
  expect(pushed.length).toBe(1);
  expect(stagedFiles()).toEqual([]);
  mac.pushError = new ListenerError(500, "disk full", "write-failed");
  expect((await upload(`/api/sessions/${MAC.id}/inbox?for=thread`, PNG)).status).toBe(502);
  expect(stagedFiles()).toEqual([]);
});

test("devd failing to keep its own copy answers the reason with 500, not a bad-upload 400; a VPS image keeps its 400", async () => {
  const { deps, pushed, upload } = setup();
  mkdirSync(join(deps.root, "_inbox"), { recursive: true });
  writeFileSync(join(deps.root, "_inbox", MAC.id), "a file where the session's inbox directory belongs");
  const r = await upload(`/api/sessions/${MAC.id}/inbox?for=thread`, PNG);
  const body = (await r.json()) as { error: string };
  expect(r.status).toBe(500);
  expect(body.error).not.toBe("Could not save the image");
  expect(body.error.length).toBeGreaterThan(0);
  expect(pushed).toEqual([]);
  writeFileSync(join(deps.root, "_inbox", VPS.id), "same on a VPS row");
  const v = await upload(`/api/sessions/${VPS.id}/inbox?for=thread`, PNG);
  expect([v.status, await v.json()]).toEqual([400, { error: "Could not save the image" }]);
});

test("a path from the Mac that is not absolute or does not end in /inbox/<name> is refused as 502 and devd's copy removed", async () => {
  const { mac, upload, stagedFiles } = setup();
  for (const answer of [(n: string) => `inbox/${n}`, (n: string) => `/mac/sessions/x/${n}`, () => "/mac/sessions/x/inbox/other.png"]) {
    mac.answer = answer;
    const r = await upload(`/api/sessions/${MAC.id}/inbox?for=thread`, PNG);
    expect(r.status).toBe(502);
    expect(stagedFiles()).toEqual([]);
  }
});

test("a file that is not an image, or over 5 MB, is refused before the Mac is asked", async () => {
  const { pushed, upload } = setup();
  expect((await upload(`/api/sessions/${MAC.id}/inbox?for=thread`, TXT)).status).toBe(415);
  const big = new Uint8Array(MAX_THREAD_IMAGE_BYTES + 1);
  big.set(PNG);
  expect((await upload(`/api/sessions/${MAC.id}/inbox?for=thread`, big)).status).toBe(413);
  expect(pushed).toEqual([]);
});

test("an untrusted address cannot upload an image to a Mac session", async () => {
  const { pushed, upload, setAddr, stagedFiles } = setup();
  setAddr("172.17.0.9");
  const r = await upload(`/api/sessions/${MAC.id}/inbox?for=thread`, PNG);
  expect(r.status).toBe(403);
  expect(pushed).toEqual([]);
  expect(stagedFiles()).toEqual([]);
});

test("the file inbox stays refused for a Mac session; a VPS thread image still answers /inbox/<id>/<name> and never asks the Mac", async () => {
  const { pushed, upload } = setup();
  expect((await upload(`/api/sessions/${MAC.id}/inbox?name=a.txt`, TXT)).status).toBe(409);
  const v = (await (await upload(`/api/sessions/${VPS.id}/inbox?for=thread`, PNG)).json()) as { path: string };
  expect(v.path).toMatch(new RegExp(`^/inbox/${VPS.id}/[0-9a-f-]{36}\\.png$`));
  expect(pushed).toEqual([]);
});
