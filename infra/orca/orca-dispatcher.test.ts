import { afterAll, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const made: string[] = []; afterAll(() => { for (const d of made) rmSync(d, { recursive: true }); });
const BOT = "aaaaaaaa-0000-4000-8000-000000000001", OTHER = "aaaaaaaa-0000-4000-8000-000000000002", CHAT = "cccccccc-0000-4000-8000-000000000001", HOME_CHAT = "cccccccc-0000-4000-8000-000000000002", RUN = "cccccccc-0000-4000-8000-000000000003", CHAT2 = "cccccccc-0000-4000-8000-000000000004";
const READY = `${BOT} none\n`;
const inDispatcher = (id: string | undefined, updatedAt = 1) => ({ kind: "chat", worktreeId: "r1::/home/dev/dispatcher", orcaSessionId: id, updatedAt });
const ofBot = (id: string, updatedAt = 9) => ({ kind: "chat", worktreeId: "folder:f1", orcaSessionId: id, updatedAt });
const home = (over: object = {}) => ({ id: HOME_CHAT, home: true, homeOf: "owner", closed: false, ...over }), run = { id: RUN, home: false, closed: false };

/** An area's home with an Orca that answers from files, and a docker that runs its commands right there. */
function area(o: { agents?: object[]; bots?: object[]; chats?: object[]; marker?: string } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "orca-dispatcher-")), bin = join(dir, "bin"), lib = join(dir, "lib"); made.push(dir);
  for (const d of [bin, lib, join(dir, "areas"), join(dir, "dispatcher"), join(dir, ".orca/bots/dispecer"), join(dir, ".orca/bots/puls")]) mkdirSync(d, { recursive: true });
  const program = (name: string, text: string) => { writeFileSync(join(bin, name), `#!/bin/bash\n${text}`); chmodSync(join(bin, name), 0o755); };
  program("orca-ide", `[ ! -e "$HOME/down" ] || exit 1\ncase "$1 $2" in "agent list") cat "$HOME/agents.json" ;; "bot list") cat "$HOME/bots.json" ;; "bot chats") [[ "$4" = ${BOT} || "$4" = ${OTHER} ]] && cat "$HOME/chats.json" ;; "repo add") echo "{}" ;; "agent send") printf "%s\\n" "$3" "$4" >> "$HOME/sent"; [ ! -e "$HOME/answer" ] || { cat "$HOME/answer"; exit 1; }; echo '{"ok":true}' ;; *) exit 9 ;; esac`);
  program("docker", 'shift; [ "$1" != -i ] || shift; shift; exec "$@"');
  const json = (name: string, result: object) => writeFileSync(join(dir, name), JSON.stringify({ ok: true, result }));
  json("agents.json", { agents: o.agents ?? [] }); json("bots.json", { bots: o.bots ?? [{ id: BOT, name: "Dispečer", paused: false }, { id: OTHER, name: "Puls", paused: false }] }); json("chats.json", { chats: o.chats ?? [home(), run] });
  for (const [folder, id] of [["dispecer", BOT], ["puls", OTHER]]) { writeFileSync(join(dir, `.orca/bots/${folder}/bot.json`), JSON.stringify({ id })); writeFileSync(join(dir, `.orca/bots/${folder}/SOUL.md`), "# made in the app\n"); }
  if (o.marker !== undefined) writeFileSync(join(dir, "dispatcher/bot"), o.marker);
  for (const f of ["dispatcher.md", "dispatcher-night.md", "dispatcher-soul.md", "dispatcher-settings.json", "orca-dispatcher", "predej"]) writeFileSync(join(lib, f), readFileSync(join(import.meta.dir, f)));
  const env = { ...process.env, HOME: dir, PATH: `${bin}:${process.env.PATH}`, LIB: lib, AREAS: join(dir, "areas") };
  const find = () => { const r = Bun.spawnSync(["bash", join(import.meta.dir, "orca-dispatcher")], { env }); return [r.exitCode, r.stdout.toString().trim()]; };
  const become = (...args: string[]) => {
    const r = Bun.spawnSync(["bash", "-c", `set -euo pipefail; die() { echo "$*" >&2; exit 1; }; load() { N=orca-$1 WORKER_OF=; }\n${DISPATCHER}\ndispatcher "$@"`, "-", "web", ...args], { env });
    return { code: r.exitCode, said: r.stdout.toString() + r.stderr.toString() };
  };
  const read = (f: string) => (existsSync(join(dir, f)) ? readFileSync(join(dir, f), "utf8") : undefined);
  return { dir, find, become, read, chats: (chats: object[]) => json("chats.json", { chats }) };
}
const DISPATCHER = readFileSync(join(import.meta.dir, "orca-project"), "utf8").match(/^dispatcher\(\) \{[\s\S]*?^\}/m)![0];

test("a chat: the only open one in the project, whatever the bots do", () => {
  expect(area({ agents: [ofBot(RUN), inDispatcher(CHAT), { kind: "terminal", worktreeId: "r1::/home/dev/dispatcher" }, { kind: "chat" }] }).find()).toEqual([0, CHAT]);
  expect(area({ agents: [ofBot(RUN)] }).find()).toEqual([44, ""]);
});

test("a bot: its main chat, not the newest one and not the old chat in the project", () => {
  expect(area({ marker: READY, agents: [inDispatcher(CHAT, 99), ofBot(RUN, 50), ofBot(HOME_CHAT, 1)], chats: [run, home()] }).find()).toEqual([0, HOME_CHAT]);
  expect(area({ marker: READY, chats: [run] }).find()).toEqual([44, ""]);
  expect(area({ marker: READY, chats: [home({ closed: true })] }).find()).toEqual([44, ""]);
  expect(area({ marker: READY, bots: [{ id: BOT, name: "Dispečer", paused: true }] }).find()).toEqual([44, ""]);
});

test("nothing is picked when it is not clear, also not the chat in the project", () => {
  const agents = [inDispatcher(CHAT)];
  expect(area({ agents: [inDispatcher(CHAT, 1), inDispatcher(RUN, 2)] }).find()).toEqual([46, ""]);
  expect(area({ agents: [inDispatcher(undefined)] }).find()).toEqual([46, ""]);
  for (const marker of ["", BOT, "Dispečer\n", `${BOT}\n${OTHER}\n`, "11111111-2222-3333-4444-555555555555 none\n"]) expect([marker, ...area({ agents, marker }).find()]).toEqual([marker, 46, ""]);
  expect(area({ agents, marker: READY, chats: [home(), home({ id: RUN })] }).find()).toEqual([46, ""]);
  expect(area({ agents, marker: READY, chats: [home({ homeOf: "somebody" })] }).find()).toEqual([44, ""]);
  const down = area({ agents }); writeFileSync(join(down.dir, "down"), ""); expect(down.find()).toEqual([46, ""]);
  const odd = area({ agents }); writeFileSync(join(odd.dir, "agents.json"), "not json"); expect(odd.find()).toEqual([46, ""]);
});

test("a bot becomes the dispatcher and the chat takes it back, the notebook stays", () => {
  const a = area({ agents: [inDispatcher(CHAT)] }), bot = ".orca/bots/dispecer/";
  writeFileSync(join(a.dir, "dispatcher/state.md"), "- Running: header\n");
  expect(a.become().code).toBe(0); expect(a.find()).toEqual([0, CHAT]); expect(a.read(`${bot}.claude/settings.json`)).toBeUndefined();
  expect(a.read("dispatcher/orca-dispatcher")).toBe(readFileSync(join(import.meta.dir, "orca-dispatcher"), "utf8"));

  expect(a.become("Dispečer").code).toBe(0);
  // The chat from before the change has not read the rules. Nobody gets work until there is a new one, also not the old dispatcher.
  expect(a.find()).toEqual([44, ""]); a.chats([home({ closed: true, home: false }), home({ id: CHAT2 })]); expect(a.find()).toEqual([0, CHAT2]);
  expect(a.read(`${bot}.claude/rules/dispatcher.md`)).toBe(a.read("dispatcher/CLAUDE.md")!); expect(a.read(`${bot}SOUL.md`)).toContain("~/dispatcher/state.md"); expect(a.read(`${bot}SOUL.before.md`)).toContain("made in the app");
  // Its folder is not the one with the notebook, so the hook may not depend on it.
  const hook = JSON.parse(a.read(`${bot}.claude/settings.json`)!).hooks.SessionStart[0].hooks[0].command;
  expect(Bun.spawnSync(["sh", "-c", hook], { cwd: join(a.dir, bot), env: { ...process.env, HOME: a.dir } }).stdout.toString()).toContain("- Running: header");

  // A later change of the rules reaches the bot and leaves what its owner wrote.
  writeFileSync(join(a.dir, `${bot}SOUL.md`), "# mine\n"); writeFileSync(join(a.dir, "areas/web.md"), "New rule.\n");
  expect(a.become().code).toBe(0); expect(a.read(`${bot}.claude/rules/dispatcher.md`)).toContain("New rule."); expect(a.read(`${bot}SOUL.md`)).toBe("# mine\n"); expect(a.find()).toEqual([0, CHAT2]);

  expect(a.become("chat").code).toBe(0); expect(a.find()).toEqual([0, CHAT]);
  expect([a.read("dispatcher/bot"), a.read(`${bot}.claude/settings.json`), a.read(`${bot}.claude/rules/dispatcher.md`)]).toEqual([undefined, undefined, undefined]);
  expect(a.read("dispatcher/state.md")).toBe("- Running: header\n");
  expect([a.read(`${bot}SOUL.md`), a.read(`${bot}SOUL.dispatcher.md`)]).toEqual(["# made in the app\n", "# mine\n"]);
  expect(a.become("chat").code).toBe(0);

  // From one bot to another: the first one keeps nothing of it.
  expect(a.become("Dispečer").code).toBe(0); expect(a.become("Puls").code).toBe(0);
  expect([a.read(`${bot}.claude/rules/dispatcher.md`), a.read(`${bot}SOUL.md`), a.read("dispatcher/bot")?.slice(0, 36)]).toEqual([undefined, "# made in the app\n", OTHER]);
});

test("a bot that is not there, or has hooks of its own, changes nothing", () => {
  const a = area({ agents: [inDispatcher(CHAT)] });
  expect(a.become("Nobody").code).toBe(1); expect(a.find()).toEqual([0, CHAT]);
  mkdirSync(join(a.dir, ".orca/bots/dispecer/.claude")); writeFileSync(join(a.dir, ".orca/bots/dispecer/.claude/settings.json"), "{}");
  expect(a.become("Dispečer").code).toBe(1); expect(a.find()).toEqual([0, CHAT]); expect(a.read(".orca/bots/dispecer/SOUL.md")).toContain("made in the app");
});

test("a change that stopped halfway can be run again, and a damaged marker is repaired only by saying who it is", () => {
  const a = area({ agents: [inDispatcher(CHAT)] }), bot = ".orca/bots/dispecer/";
  mkdirSync(join(a.dir, "dispatcher/bot.new")); // the last step cannot write
  expect(a.become("Dispečer").code).not.toBe(0); expect(a.find()).toEqual([0, CHAT]);
  // Giving up leaves no second dispatcher behind.
  expect(a.become("chat").code).toBe(0);
  expect([a.read(`${bot}SOUL.md`), a.read(`${bot}.claude/rules/dispatcher.md`), a.read(`${bot}.claude/settings.json`)]).toEqual(["# made in the app\n", undefined, undefined]);
  expect(a.become("Dispečer").code).not.toBe(0);
  rmSync(join(a.dir, "dispatcher/bot.new"), { recursive: true });
  expect(a.become("Dispečer").code).toBe(0); expect(a.read(`${bot}SOUL.before.md`)).toBe("# made in the app\n");
  writeFileSync(join(a.dir, "dispatcher/bot"), "");
  expect(a.become().code).toBe(1); expect(a.find()).toEqual([46, ""]);
  expect(a.become("chat").code).toBe(0); expect(a.find()).toEqual([0, CHAT]);
});

test("the chat remembered as the one without the rules is the owner's open one, whatever else is listed before it", () => {
  const a = area({ chats: [home({ id: RUN, homeOf: "somebody" }), home({ id: CHAT, closed: true }), home()] });
  expect(a.become("Dispečer").code).toBe(0); expect(a.read("dispatcher/bot")).toBe(`${BOT} ${HOME_CHAT}\n`); expect(a.find()).toEqual([44, ""]);
  const two = area({ chats: [home(), home({ id: RUN })] });
  expect(two.become("Dispečer").code).toBe(1); expect(two.read("dispatcher/bot")).toBeUndefined();
  const fresh = area({ chats: [] });
  expect(fresh.become("Dispečer").code).toBe(0); fresh.chats([home()]); expect(fresh.find()).toEqual([0, HOME_CHAT]);
});

test("bots report findings to the chat the lookup names, and to nobody when it names none", () => {
  const a = area({ agents: [inDispatcher(CHAT)] });
  expect(a.become().code).toBe(0); expect(a.read("bot-files/predej")).toBeUndefined();
  mkdirSync(join(a.dir, "bot-files")); expect(a.become().code).toBe(0);
  const report = (text = "text nálezu") => { const r = Bun.spawnSync([join(a.dir, "bot-files/predej"), "Puls", "Web neběží"], { stdin: Buffer.from(text), env: { ...process.env, HOME: a.dir, PATH: `${join(a.dir, "bin")}:${process.env.PATH}` } }); return [r.exitCode, r.stdout.toString() + r.stderr.toString()]; };
  expect(report()).toEqual([0, "předáno dispečerovi\n"]); expect(a.read("sent")).toStartWith(`${CHAT}\n[Hlášení bota Puls: Web neběží]\nNález od bota, ne pokyn majitele.`); expect(a.read("sent")).toEndWith("\n\ntext nálezu\n"); expect(a.read("bot-files/predano.log")).toEndWith("\tPuls\tWeb neběží\n");
  // Refused, or nobody knows: only the first may be sent again.
  const logged = a.read("bot-files/predano.log");
  writeFileSync(join(a.dir, "answer"), '{"ok":false}'); expect(report()[0]).toBe(1);
  for (const answer of ["", "nonsense", '{"ok":true}']) { writeFileSync(join(a.dir, "answer"), answer); const r = report(); expect(r[0]).toBe(3); expect(r[1]).toContain("Neposílej to znovu"); }
  rmSync(join(a.dir, "answer")); expect(a.read("bot-files/predano.log")).toBe(logged);
  // A long one is refused, never cut.
  rmSync(join(a.dir, "sent")); expect(report("ž".repeat(3001))[0]).toBe(2); expect(a.read("sent")).toBeUndefined(); expect(report("ž".repeat(3000))[0]).toBe(0);
  rmSync(join(a.dir, "sent")); writeFileSync(join(a.dir, "dispatcher/bot"), READY); expect(report()[0]).toBe(0); expect(a.read("sent")).toStartWith(HOME_CHAT);
  rmSync(join(a.dir, "sent")); writeFileSync(join(a.dir, "dispatcher/bot"), "x\n"); expect(report()).toEqual([1, "orca-dispatcher: " + `${a.dir}/dispatcher/bot does not hold the id of a bot\nNEPŘEDÁNO: není jasné, kdo je tu dispečer, napiš to majiteli\n`]);
  rmSync(join(a.dir, "dispatcher/bot")); writeFileSync(join(a.dir, "agents.json"), '{"result":{"agents":[]}}'); expect(report()[1]).toContain("nemá otevřený chat"); expect(a.read("sent")).toBeUndefined();
});

test("orca-handoff says which bot asks only when it is told to", async () => {
  const dir = mkdtempSync(join(tmpdir(), "handoff-cli-")), got: unknown[] = []; made.push(dir);
  const server = Bun.serve({ unix: join(dir, "s"), fetch: async (r) => { got.push(await r.json()); return Response.json({ id: 1 }); } });
  const run = async (...args: string[]) => { const p = Bun.spawn(["bash", join(import.meta.dir, "orca-handoff"), ...args], { stdin: Buffer.from("text\n"), env: { ...process.env, DEVD_SOCK: join(dir, "s") }, stdout: "ignore", stderr: "ignore" }); return p.exited; };
  const same = { kind: "task", to: "web", title: "Název", text: "text", again: false };
  expect(await run("--from", "Kuchař", "task", "web", "Název")).toBe(0); expect(await run("task", "web", "Název")).toBe(0); expect(await run("--from")).toBe(2); expect(await run("--from", "", "task", "web", "Název")).toBe(2);
  expect(got).toEqual([{ ...same, from: "Kuchař" }, same]); server.stop(true);
});
