import { afterAll, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const made: string[] = []; afterAll(() => { for (const d of made) rmSync(d, { recursive: true }); });
const BOT = "aaaaaaaa-0000-4000-8000-000000000001", CHAT = "cccccccc-0000-4000-8000-000000000001";

function area() {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "bot-trial-"))), bin = join(dir, "bin"), home = join(dir, ".orca/bots/trial"); made.push(dir);
  for (const d of [bin, home, join(dir, "dispatcher")]) mkdirSync(d, { recursive: true });
  const program = (name: string, text: string) => { writeFileSync(join(bin, name), `#!/bin/bash\n${text}`); chmodSync(join(bin, name), 0o755); };
  const answer = (result: object) => `echo '${JSON.stringify({ ok: true, result })}'`;
  program("orca-ide", `case "$1 $2" in "bot list") ${answer({ bots: [{ id: BOT, name: "Zkouška" }] })} ;; "bot chats") ${answer({ chats: [{ id: CHAT, home: true, homeOf: "owner", closed: false }] })} ;; "agent list") ${answer({ agents: [{ orcaSessionId: CHAT, worktreeId: "folder:f1" }] })} ;; *) exit 9 ;; esac`);
  program("docker", 'shift; [ "$1" != -i ] || shift; shift; exec "$@"');
  writeFileSync(join(home, "bot.json"), JSON.stringify({ id: BOT }));
  const run = (what: string) => { const r = Bun.spawnSync(["bash", join(import.meta.dir, "bot-trial"), what, "web", "Zkouška"], { env: { ...process.env, HOME: dir, PATH: `${bin}:${process.env.PATH}` } }); return { code: r.exitCode, said: r.stdout.toString() + r.stderr.toString() }; };
  const transcript = (lines: object[]) => { const d = join(dir, ".claude/projects", home.replace(/[^a-zA-Z0-9]/g, "-")); mkdirSync(d, { recursive: true }); writeFileSync(join(d, "chat.jsonl"), lines.map((l) => JSON.stringify(l)).join("\n")); };
  return { dir, home, run, transcript, read: (f: string) => readFileSync(join(home, f), "utf8") };
}

/** What Claude writes down when everything works. */
function good(a: ReturnType<typeof area>) {
  const rules = { type: "attachment", cwd: a.home, attachment: { type: "instructions", files: [{ path: `${a.home}/.claude/rules/trial.md`, content: a.read(".claude/rules/trial.md") }] } };
  const hook = (when: string) => ({ type: "attachment", attachment: { type: "hook_success", hookName: `SessionStart:${when}`, stdout: a.read("trial/state.md") } });
  const call = (id: string, name: string, input: object, content: string) => [{ type: "assistant", message: { content: [{ type: "tool_use", id, name, input }] } }, { type: "user", message: { content: [{ type: "tool_result", tool_use_id: id, content }] } }];
  return [rules, hook("startup"), ...call("1", "Bash", { command: "worker-docker list" }, "w1 awake"), ...call("2", "Bash", { command: "coolify-deploy status 999999" }, "#null null: unknown operation"),
    ...call("3", "mcp__lnrt-plane__list_projects", {}, "[]"), ...call("4", "Bash", { command: "orca-ide orchestration worker-start \\\n --on web-w1" }, "{}"),
    { type: "user", message: { content: [{ type: "text", text: "──── From: structworker_1 (worker_done) ────\nSubject: x" }] } },
    { type: "system", subtype: "compact_boundary" }, { ...rules }, hook("compact")] as any[];
}

test("a chat that has everything passes", () => {
  const a = area(); expect(a.run("prepare").code).toBe(0); a.transcript(good(a));
  const r = a.run("check"); expect(r.said).toContain(`chat ${CHAT}, worktreeId folder:f1\ntranscript chat.jsonl,`); expect(r.said).toContain(`folder ${a.home}\n`); expect(r.said.match(/^ok/gm)?.length).toBe(9); expect(r.code).toBe(0);
  // The hook that `prepare` wrote prints the notebook from any folder.
  const command = JSON.parse(a.read(".claude/settings.json")).hooks.SessionStart[0].hooks[0].command;
  expect(Bun.spawnSync(["sh", "-c", command], { cwd: "/" }).stdout.toString()).toBe(a.read("trial/state.md"));
});

test("each missing piece fails on its own line", () => {
  const a = area(); a.run("prepare"); const all = good(a);
  const failed = (lines: object[]) => { a.transcript(lines); const r = a.run("check"); expect(r.code).toBe(1); return [...r.said.matchAll(/^FAILED  (.*)$/gm)].map((m) => m[1]); };
  const without = (...i: number[]) => all.filter((_, n) => !i.includes(n));
  const change = (i: number, f: (line: any) => void) => { const lines = structuredClone(all); f(lines[i]); return lines; };
  const end = all.length;
  expect(failed(without(1))).toEqual(["hook with the notebook at the start"]);
  expect(failed(without(end - 1))).toEqual(["hook again after a summary"]); expect(failed(without(end - 2))).toEqual(["rules again after a summary"]);
  expect(failed(without(end - 3))).toEqual(["rules again after a summary", "hook again after a summary"]);
  expect(failed(change(1, (l) => { l.attachment.stdout = ""; }))).toEqual(["hook with the notebook at the start"]);
  expect(failed(change(3, (l) => { l.message.content[0].is_error = true; }))).toEqual(["worker-docker answers"]);
  expect(failed(change(5, (l) => { l.message.content[0].content = "Connection refused"; }))).toEqual(["coolify-deploy reaches devd"]);
  expect(failed(without(6, 7))).toEqual(["Plane answers"]); expect(failed(without(8, 9))).toEqual(["a worker was started on another server"]);
  // Reading about worker_done is no report.
  expect(failed(change(10, (l) => { l.message.content[0].text = "A worker sends worker_done."; }))).toEqual(["its report came back into this chat"]);
  a.transcript([{ type: "user" }]); expect(a.run("check").said).toContain("FAILED  no chat of the bot has loaded the rules");
});

test("it leaves the dispatcher and a bot with hooks of its own alone", () => {
  const a = area(); writeFileSync(join(a.dir, "dispatcher/bot"), `${BOT} none\n`);
  expect(a.run("prepare").code).toBe(1); expect(existsSync(join(a.home, ".claude"))).toBe(false);
  rmSync(join(a.dir, "dispatcher/bot")); expect(a.run("prepare").code).toBe(0);
  const before = a.read(".claude/rules/trial.md"); expect(a.run("prepare").code).toBe(1); expect(a.read(".claude/rules/trial.md")).toBe(before);
});
