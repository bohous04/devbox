import { expect, test } from "bun:test";
import { mkdtempSync, writeFileSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PANE_SCREEN } from "../../shared/mirrorProbes";
import { vacateAccount, type VacateDeps } from "../src/accountRemoval";
import type { SwitchAccountResult } from "../src/accountSwitch";
import type { ExecResult } from "../src/ccUpkeep";
import { getAccount, insertAccount, insertSession, openDb, type SessionRow } from "../src/db";

const ok = (stdout = ""): ExecResult => ({ code: 0, stdout, stderr: "", timedOut: false });
const ROW: SessionRow = {
  id: "dev-shop-cms", folder: "acme", project: "shop", repo: "cms", container: "dev-shop-cms",
  port_base: 40100, status: "running", solo: 0, created_at: 0, last_active_at: 0, important: 0, agent: "claude",
};

/** Each container runs one Claude on the account in `on`; a switch moves it to "other". */
function world(rows: Partial<SessionRow>[], on: Record<string, string>, over: Partial<VacateDeps> = {}) {
  const db = openDb(":memory:");
  for (const id of ["gone", "other"]) insertAccount(db, { id, label: `${id}@example.com`, disabled: 0, quarantined_at: null, added_at: 1 });
  rows.forEach((r, i) => insertSession(db, { ...ROW, port_base: 40100 + i * 100, ...r, container: r.id! }));
  const switched: string[] = [];
  const screens: Record<string, string> = {};
  const d: VacateDeps = {
    db,
    exec: async (c, cmd) => {
      if (cmd[1] === "list-panes") return ok("main:0.0\t62\n");
      if (cmd[0] === "ps") return ok("   62    61 900 bash\n   64    62 300 claude\n");
      if (cmd[0] === "cat") return ok(`CLAUDE_CONFIG_DIR=/home/dev/.claude-accounts/${on[c]}\0`);
      if (cmd[0] === "python3") return ok(`${screens[c] ?? "ready"}\n`);
      throw new Error(`unexpected ${cmd.join(" ")}`);
    },
    turnInProgress: () => false,
    switchAccount: async (id) => {
      // The policy must no longer be able to pick the account being removed.
      expect(getAccount(db, "gone")!.disabled).toBe(1);
      switched.push(id); on[id] = "other";
      return { status: "switched", accountId: "other", label: "other", exhausted: false, panes: [{ target: "main:0.0", outcome: "restarted" }] };
    },
    chatAccount: (id) => on[id] ?? null,
    switchChat: async (id) => { switched.push(id); on[id] = "other"; },
    ...over,
  };
  return { d, db, switched, screens };
}

test("terminal and chat sessions on the account move, the others are left alone", async () => {
  const w = world([{ id: "dev-a" }, { id: "dev-b" }, { id: "dev-chat", runtime: "chat" }, { id: "dev-off", status: "stopped" }, { id: "dev-codex", agent: "codex" }],
    { "dev-a": "gone", "dev-b": "other", "dev-chat": "gone", "dev-off": "gone", "dev-codex": "gone" });
  const r = await vacateAccount(w.d, "gone");
  expect(r.ok).toBe(true);
  expect(w.switched.sort()).toEqual(["dev-a", "dev-chat"]);
  expect(r.moved.map((m) => m.accountId)).toEqual(["other", "other"]);
});

test("one working session: nothing is switched and the account returns to the pool", async () => {
  const w = world([{ id: "dev-a" }, { id: "dev-b" }], { "dev-a": "gone", "dev-b": "gone" }, { turnInProgress: (id) => id === "dev-b" });
  expect(await vacateAccount(w.d, "gone")).toEqual({ ok: false, moved: [], blocked: [{ sessionId: "dev-b", reason: "it is working" }] });
  expect(w.switched).toEqual([]);
  expect(getAccount(w.db, "gone")!.disabled).toBe(0);
});

for (const screen of ["draft", "dialog", "unknown", ""]) {
  test(`a terminal showing "${screen}" is not touched`, async () => {
    const w = world([{ id: "dev-a" }], { "dev-a": "gone" });
    w.screens["dev-a"] = screen;
    expect((await vacateAccount(w.d, "gone")).ok).toBe(false);
    expect(w.switched).toEqual([]);
  });
}

const failures: [string, SwitchAccountResult][] = [
  ["no other account", { status: "no-account" }],
  ["a stuck pane next to a restarted one", { status: "switched", accountId: "other", label: "o", exhausted: false, panes: [{ target: "main:0.0", outcome: "restarted" }, { target: "main-2:0.0", outcome: "stuck-on-dialog" }] }],
  ["success claimed while Claude still runs on the account", { status: "switched", accountId: "other", label: "o", exhausted: false, panes: [{ target: "main:0.0", outcome: "restarted" }] }],
];
for (const [name, result] of failures) {
  test(`${name}: the account stays`, async () => {
    const w = world([{ id: "dev-a" }], { "dev-a": "gone" }, { switchAccount: async () => result });
    const r = await vacateAccount(w.d, "gone");
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.blocked.map((b) => b.sessionId)).toEqual(["dev-a"]);
    expect(getAccount(w.db, "gone")!.disabled).toBe(0);
  });
}

test("an unreadable container blocks: nobody on the account must not be a guess", async () => {
  const w = world([{ id: "dev-a" }], { "dev-a": "other" }, { exec: async () => ({ code: 1, stdout: "", stderr: "down", timedOut: false }) });
  expect((await vacateAccount(w.d, "gone")).ok).toBe(false);
});

// The real probe against a fake tmux: it must tell typed text from the dim suggestion.
test("PANE_SCREEN: a dim suggestion is an empty prompt, typed text is a draft", async () => {
  const bin = mkdtempSync(join(tmpdir(), "devd-screen-"));
  const rule = "─".repeat(40);
  const show = async (prompt: string, tail = "") => {
    writeFileSync(join(bin, "screen"), `${rule}\n❯ ${prompt}\n${rule}\n  status\n${tail}`);
    writeFileSync(join(bin, "tmux"), `#!/bin/sh\ncat ${bin}/screen\n`); chmodSync(join(bin, "tmux"), 0o755);
    const p = Bun.spawn(["python3", "-I", "-c", PANE_SCREEN, "main:0.0", "0", "claude", "0", "claude", ""], { env: { ...process.env, PATH: `${bin}:${process.env.PATH}` }, stdout: "pipe" });
    return (await new Response(p.stdout).text()).trim();
  };
  expect(await show("\x1b[2mwrite a test\x1b[0m")).toBe("ready");
  expect(await show("half a sentence")).toBe("draft");
  expect(await show("", "enter to confirm · esc to cancel")).toBe("dialog");
});
