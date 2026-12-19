import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MAC_MIRROR_ANSWER, MAC_MIRROR_LOCATE, MAC_MIRROR_READY, MAC_MIRROR_SEND, MAC_PROBE_ENV, MIRROR_ANSWER, MIRROR_LOCATE, MIRROR_SEND, type MacProbeConfig } from "../../shared/mirrorProbes";

const SID = "5f0c2a8e-1b7d-4c3e-9a01-2b3c4d5e6f70";
const TID = "01aaaaaa-0000-7000-8000-000000000001";
const START = "Mon Dec 14 22:08:57 2026";
const RULE = "─".repeat(40);
const READY = `⏺ done\n${RULE}\n\x1b[39m❯ \x1b[2mTry "create a util"\x1b[0m\n${RULE}\n  Opus [high]\n`;

const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

/** Rollout files lsof reports as open by the agent process, written with the given first line. */
interface OpenFile { path: string; meta: unknown }

// The Mac probes run against sh stubs for tmux, ps and lsof, named in the probe config the way the listener passes
// it. `psNameless`: one more process whose ucomm prints empty. `psPad`: pad ucomm to 16 columns as macOS ps does. `noSession`: display-message fails (no such tmux session).
// `onPaste`: shell run by the fake tmux on paste-buffer in place of the paste. `onLoad`, `onDelete`: shell run on
// load-buffer (after it took the text) and on delete-buffer.
function fakeMac(opts: { status: string; agent?: string; procStart?: string; noSession?: boolean; claudeConfig?: boolean; codexHome?: string; open?: OpenFile[]; psPad?: boolean; psNameless?: boolean; onPaste?: string; onLoad?: string; onDelete?: string }) {
  const dir = mkdtempSync(join(tmpdir(), "mac-probe-"));
  dirs.push(dir);
  const bin = join(dir, "bin");
  mkdirSync(bin);
  const claudeConfig = join(dir, "claude-config");
  mkdirSync(join(claudeConfig, "sessions"), { recursive: true });
  writeFileSync(join(claudeConfig, "sessions", "20.json"),
    JSON.stringify({ pid: 20, procStart: opts.procStart ?? "Mon Dec  4 09:00:00 2026", sessionId: SID, status: opts.status }));
  const pad = (c: string) => (opts.psPad ? c.padEnd(16) : c);
  writeFileSync(join(dir, "ps-table"), `10 1 ${START} ${pad("sh")}\n20 10 Mon Dec  4 09:00:00 2026 ${pad(opts.agent ?? "claude")}\n30 20 ${START} ${pad("node")}\n` + (opts.psNameless ? `40 20 ${START} \n` : ""));
  writeFileSync(join(bin, "ps"), `#!/bin/sh\nprintf '%s\\n' "$TZ" "$LC_ALL" > '${join(dir, "ps-env")}'\necho "$@" > '${join(dir, "ps-args")}'\ncat '${join(dir, "ps-table")}'\n`, { mode: 0o755 });
  for (const f of opts.open ?? []) {
    mkdirSync(join(f.path, ".."), { recursive: true });
    writeFileSync(f.path, `${JSON.stringify(f.meta)}\n{"type":"event_msg"}\n`);
  }
  // As `lsof -Fn` prints: a p line, then an f and an n line per file (and the paths resolved, /private/var on macOS).
  writeFileSync(join(dir, "lsof-out"), `p20\nfcwd\nn${dir}\n` + (opts.open ?? []).map((f, i) => `f${i + 5}\nn${realpathSync(f.path)}\n`).join(""));
  writeFileSync(join(bin, "lsof"), `#!/bin/sh\necho "$@" >> '${join(dir, "lsof.log")}'\ncat '${join(dir, "lsof-out")}'\n`, { mode: 0o755 });
  const log = join(dir, "tmux.log");
  writeFileSync(join(dir, "screen"), READY);
  writeFileSync(join(dir, "screen-after"), `${RULE}\n❯ pasted\n${RULE}\n`);
  writeFileSync(join(dir, "screen-enter"), READY);
  // Same cases as the container's fake tmux, after the socket arguments the listener puts first.
  writeFileSync(join(bin, "tmux"), `#!/bin/sh\necho "$@" >> '${log}'\nshift 3\ncase "$1" in\n`
    + `  display-message) ${opts.noSession ? "exit 1" : "printf '10\\t0\\tdev\\n'"} ;;\n`
    + `  load-buffer) cat > '${join(dir, "pasted")}'; ${opts.onLoad ?? ":"} ;;\n`
    + `  delete-buffer) ${opts.onDelete ?? ":"} ;;\n`
    + `  paste-buffer) ${opts.onPaste ?? `cp '${join(dir, "screen-after")}' '${join(dir, "screen")}'`} ;;\n`
    + `  send-keys) cp '${join(dir, "screen-enter")}' '${join(dir, "screen")}' ;;\n`
    + `  capture-pane) cat '${join(dir, "screen")}' ;;\nesac\n`, { mode: 0o755 });
  const cfg: MacProbeConfig = {
    tmux: [join(bin, "tmux"), "-u", "-L", "devbox"], ps: join(bin, "ps"), lsof: join(bin, "lsof"),
    claudeConfig: opts.claudeConfig === false ? null : claudeConfig, codexHome: opts.codexHome ?? null, account: "acc1",
  };
  const run = (script: string, args: string[], stdin = "") => {
    // A zone and locale other than the probe's own, so the test shows ps gets UTC and C regardless.
    const r = Bun.spawnSync(["python3", "-I", "-c", script, ...args], {
      stdin: Buffer.from(stdin), env: { [MAC_PROBE_ENV]: JSON.stringify(cfg), PATH: "/usr/bin:/bin", TZ: "Asia/Tokyo", LC_ALL: "en_US.UTF-8" },
    });
    return { code: r.exitCode, out: r.stdout.toString(), err: r.stderr.toString() };
  };
  const read = (name: string) => readFileSync(join(dir, name), "utf8");
  return {
    dir, run, tmuxLog: () => read("tmux.log"), pasted: () => read("pasted"), psArgs: () => read("ps-args").trim(), lsofLog: () => read("lsof.log"),
    psEnv: () => { const [TZ, LC_ALL] = read("ps-env").split("\n"); return { TZ, LC_ALL }; },
  };
}

test.skipIf(!Bun.which("python3"))("MAC_MIRROR_LOCATE reports the pane, the ps table and the claude session whose procStart matches", () => {
  const m = fakeMac({ status: "busy" });
  expect(JSON.parse(m.run(MAC_MIRROR_LOCATE, ["dev-mac-notes"]).out)).toEqual({
    pane: { pid: 10, inMode: false, title: "dev" },
    procs: [[10, 1, "sh", START], [20, 10, "claude", "Mon Dec 4 09:00:00 2026"], [30, 20, "node", START]],
    claude: { "20": { sid: SID, status: "busy" } }, codex: {},
  });
  expect(m.tmuxLog()).toContain("-u -L devbox display-message -p -t =dev-mac-notes:");
  expect(m.psArgs()).toBe("-axo pid=,ppid=,lstart=,ucomm=");
  expect(m.psEnv()).toEqual({ TZ: "UTC", LC_ALL: "C" });
});

test.skipIf(!Bun.which("python3"))("a session file of another process with the same pid is not trusted", () => {
  expect(JSON.parse(fakeMac({ status: "busy", procStart: "Mon Dec  4 09:00:01 2026" }).run(MAC_MIRROR_LOCATE, ["dev-mac-notes"]).out).claude).toEqual({});
});

test.skipIf(!Bun.which("python3"))("no tmux session is pane null; no claudeConfig reports no claude session", () => {
  const m = fakeMac({ status: "busy", noSession: true, claudeConfig: false });
  const r = m.run(MAC_MIRROR_LOCATE, ["dev-mac-notes"]);
  expect(r.code).toBe(0);
  const out = JSON.parse(r.out);
  expect(out.pane).toBeNull();
  // The process table is still reported; only the claude process's session goes unverified.
  expect(out.procs).toContainEqual([20, 10, "claude", "Mon Dec 4 09:00:00 2026"]);
  expect(out.claude).toEqual({});
});

test.skipIf(!Bun.which("python3"))("a process whose ucomm prints empty is skipped, not a probe failure", () => {
  const r = fakeMac({ status: "idle", psNameless: true }).run(MAC_MIRROR_LOCATE, ["dev-mac-notes"]);
  expect(r.code).toBe(0);
  expect(JSON.parse(r.out).procs.map((p: unknown[]) => p[0])).toEqual([10, 20, 30]);
});

test.skipIf(!Bun.which("python3"))("ucomm's column padding is not part of the command name", () => {
  const out = JSON.parse(fakeMac({ status: "idle", psPad: true }).run(MAC_MIRROR_LOCATE, ["dev-mac-notes"]).out);
  expect(out.procs.map((p: unknown[]) => p[2])).toEqual(["sh", "claude", "node"]);
  expect(out.claude).toEqual({ "20": { sid: SID, status: "idle" } });
});

test.skipIf(!Bun.which("python3"))("a ps that fails fails the probe instead of reporting an empty process table", () => {
  const m = fakeMac({ status: "idle" });
  writeFileSync(join(m.dir, "bin", "ps"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  const r = m.run(MAC_MIRROR_LOCATE, ["dev-mac-notes"]);
  expect(r.code).not.toBe(0);
  expect(r.out).toBe("");
});

test.skipIf(!Bun.which("python3"))("a codex process reports its account and the main rollouts lsof shows under its home", () => {
  const base = mkdtempSync(join(tmpdir(), "mac-codex-"));
  dirs.push(base);
  const home = join(base, "codex-home");
  const day = join(home, "sessions", "2026", "12", "14");
  const meta = (source: unknown) => ({ type: "session_meta", payload: { id: TID, source } });
  const m = fakeMac({
    status: "idle", agent: "codex", codexHome: home, open: [
      { path: join(day, `rollout-x-${TID}.jsonl`), meta: meta("cli") },
      { path: join(day, "rollout-x-01aaaaaa-0000-7000-8000-000000000002.jsonl"), meta: meta({ subagent: { thread_spawn: {} } }) },
      { path: join(base, "elsewhere", "sessions", "2026", "12", "14", "rollout-x-01aaaaaa-0000-7000-8000-000000000003.jsonl"), meta: meta("cli") },
    ],
  });
  const out = JSON.parse(m.run(MAC_MIRROR_LOCATE, ["dev-mac-notes"]).out);
  expect(out.codex).toEqual({ "20": { home: "acc1", open: [TID] } });
  expect(out.claude).toEqual({});
  expect(m.lsofLog().trim()).toBe("-a -p 20 -Fn");
  // Without a codex home nothing is walked.
  const none = fakeMac({ status: "idle", agent: "codex" });
  expect(JSON.parse(none.run(MAC_MIRROR_LOCATE, ["dev-mac-notes"]).out).codex).toEqual({});
});

test.skipIf(!Bun.which("python3"))("MAC_MIRROR_SEND pastes into the devbox socket's pane and presses Enter, or refuses after re-checking", () => {
  const m = fakeMac({ status: "idle" });
  const r = m.run(MAC_MIRROR_SEND, ["dev-mac-notes", "20", "claude,codex", "Mon Dec 4 09:00:00 2026", "claude", ""], "two\nlines");
  expect([r.code, r.out.trim()]).toEqual([0, '{"ok": true}']);
  expect(m.pasted()).toBe("two\nlines");
  expect(m.tmuxLog()).toMatch(/-u -L devbox paste-buffer -p -d -b devd-mirror-[0-9a-f]+ -t =dev-mac-notes:/);
  expect(m.tmuxLog().trim().split("\n").filter((l) => !l.includes("capture-pane")).at(-1)).toBe("-u -L devbox send-keys -t =dev-mac-notes: Enter");
  expect(m.run(MAC_MIRROR_SEND, ["dev-mac-notes", "20", "claude", START, "claude", ""], "x").out.trim()).toBe('{"error": "pane-changed"}');
  expect(fakeMac({ status: "waiting" }).run(MAC_MIRROR_SEND, ["dev-mac-notes", "20", "claude", "Mon Dec 4 09:00:00 2026", "claude", ""], "x").out.trim()).toBe('{"error": "agent-waiting-in-terminal"}');
}, 10_000);

// A named buffer outlives the script: one left behind holds the message text in the owner's tmux.
test.skipIf(!Bun.which("python3"))("MAC_MIRROR_SEND deletes its buffer when the paste fails or the alarm fires before it pasted", () => {
  const args = ["dev-mac-notes", "20", "claude,codex", "Mon Dec 4 09:00:00 2026", "claude", ""];
  const buffer = (log: string) => log.match(/load-buffer -b (devd-mirror-[0-9a-f]+)/)![1];
  const failed = fakeMac({ status: "idle", onPaste: "exit 1" });
  expect(failed.run(MAC_MIRROR_SEND, args, "x").code).not.toBe(0);
  expect(failed.tmuxLog()).toContain(`-u -L devbox delete-buffer -b ${buffer(failed.tmuxLog())}`);
  // The fake tmux's parent is the script: its alarm fires while tmux pastes.
  const alarm = fakeMac({ status: "idle", onPaste: "kill -ALRM $PPID; sleep 5" });
  const r = alarm.run(MAC_MIRROR_SEND, args, "x");
  expect(r.code).not.toBe(0);
  expect(r.err).toContain("alarm");
  expect(alarm.tmuxLog()).toContain(`-u -L devbox delete-buffer -b ${buffer(alarm.tmuxLog())}`);
  const ok = fakeMac({ status: "idle" });
  expect(ok.run(MAC_MIRROR_SEND, args, "x").out.trim()).toBe('{"ok": true}');
  expect(ok.tmuxLog()).not.toContain("delete-buffer");
}, 10_000);

test.skipIf(!Bun.which("python3"))("a delete-buffer that hangs does not replace the send's refusal", () => {
  const args = ["dev-mac-notes", "20", "claude,codex", "Mon Dec 4 09:00:00 2026", "claude", ""];
  // The agent exits while the buffer loads, so the last check refuses; the cleanup then hangs past its own timeout.
  const m = fakeMac({ status: "idle", onLoad: `printf '10 1 ${START} sh\\n' > "$(dirname "$0")/../ps-table"`, onDelete: "sleep 5" });
  const r = m.run(MAC_MIRROR_SEND, args, "x");
  expect([r.code, r.out.trim()]).toEqual([0, '{"error": "pane-changed"}']);
  expect(r.err).toContain("delete-buffer");
}, 10_000);

test.skipIf(!Bun.which("python3"))("MAC_MIRROR_READY runs the send's checks and types nothing: ok on an empty prompt, the send's refusal otherwise", () => {
  const args = ["dev-mac-notes", "20", "claude,codex", "Mon Dec 4 09:00:00 2026", "claude", ""];
  const m = fakeMac({ status: "idle" });
  expect(m.run(MAC_MIRROR_READY, args).out.trim()).toBe('{"ok": true}');
  writeFileSync(join(m.dir, "screen"), `${RULE}\n❯ half a message\n${RULE}\n`);
  expect(m.run(MAC_MIRROR_READY, args).out.trim()).toBe('{"error": "terminal-has-draft"}');
  writeFileSync(join(m.dir, "screen"), "  1. Yes\n  2. No\nEnter to confirm · Esc to cancel\n");
  expect(m.run(MAC_MIRROR_READY, args).out.trim()).toBe('{"error": "agent-waiting-in-terminal"}');
  expect(m.tmuxLog()).not.toMatch(/load-buffer|paste-buffer|send-keys/);
  expect(fakeMac({ status: "waiting" }).run(MAC_MIRROR_READY, args).out.trim()).toBe('{"error": "agent-waiting-in-terminal"}');
  expect(fakeMac({ status: "idle" }).run(MAC_MIRROR_READY, ["dev-mac-notes", "20", "claude", START, "claude", ""]).out.trim()).toBe('{"error": "pane-changed"}');
}, 10_000);

test("the VPS scripts still call plain tmux and keep their first lines", () => {
  expect(MIRROR_LOCATE.startsWith("# MIRROR_LOCATE")).toBe(true);
  expect(MIRROR_SEND.startsWith("# MIRROR_SEND")).toBe(true);
  expect(MIRROR_LOCATE).toContain('TMUX = ["tmux"]');
  expect(MIRROR_SEND).not.toContain("DEVBOX_MIRROR");
  expect(MIRROR_ANSWER.startsWith("# MIRROR_ANSWER")).toBe(true);
  expect(MIRROR_ANSWER).not.toContain("DEVBOX_MIRROR");
});

// As Claude Code 2.1.325 draws its AskUserQuestion dialog in a pane taller than the conversation: blank rows below.
const dialogScreen = (body: string) => `❯ ask me\n${RULE}\n←  ☐ Fruit  ☐ Snacks  ✔ Submit  →\n${body}${RULE}\n  4. Chat about this\n`
  + "Enter to select · Tab/Arrow keys to navigate · Esc to cancel\n" + "\n".repeat(20);
const QUESTION_SCREEN = dialogScreen("Pick a fruit?\n❯ 1. Apple\n     A crisp apple\n  2. Pear\n     Pear\n  3. Type something.\n");
const ON_OTHER = dialogScreen("Pick a fruit?\n  1. Apple\n     A crisp apple\n  2. Pear\n     Pear\n❯ 3. Type something.\n");
const TYPED = (text: string) => dialogScreen(`Pick a fruit?\n  1. Apple\n     A crisp apple\n  2. Pear\n     Pear\n❯ 3. ${text}\n`);
const NEXT_QUESTION = dialogScreen("Pick snacks?\n❯ 1. [ ] Chips\n  2. [ ] Nuts\n  3. [ ] Type something\n     Submit\n");
const REVIEW = (answer: string) => `❯ ask me\n${RULE}\n←  ☒ Fruit  ☒ Snacks  ✔ Submit  →\n\nReview your answers\n\n ● Pick a fruit?\n   → ${answer}\n`
  + "\nReady to submit your answers?\n\n❯ 1. Submit answers\n  2. Cancel\n" + "\n".repeat(20);
const ANSWER_ARGS = ["dev-mac-notes", "20", "claude,codex", "Mon Dec 4 09:00:00 2026", "claude", ""];
const fruitPlan = (o: { picks?: number[]; text?: string | null; review?: boolean } = {}) =>
  JSON.stringify({ question: "Pick a fruit?", labels: ["Apple", "Pear"], multi: false, picks: o.picks ?? [], text: o.text ?? null, review: o.review ?? false });

/** A fake Mac whose screen is `first`, then `after[n - 1]` after its n-th send-keys (the last one stays). */
function dialogMac(status: string, first: string, after: string[]) {
  const m = fakeMac({ status });
  writeFileSync(join(m.dir, "screen"), first);
  after.forEach((sc, i) => writeFileSync(join(m.dir, `screen-${i + 1}`), sc));
  const tmux = join(m.dir, "bin", "tmux");
  const count = join(m.dir, "keys");
  writeFileSync(tmux, readFileSync(tmux, "utf8").replace(/ {2}send-keys\) [^\n]*\n/,
    `  send-keys) n=$(( $(cat '${count}' 2>/dev/null || echo 0) + 1 )); echo $n > '${count}'; [ -f '${m.dir}/screen-'$n ] && cp '${m.dir}/screen-'$n '${join(m.dir, "screen")}' ;;\n`));
  const sent = () => m.tmuxLog().split("\n").filter((l) => l.includes("send-keys")).map((l) => l.replace(/^.*send-keys -t =dev-mac-notes: /, ""));
  return { ...m, sent };
}

test.skipIf(!Bun.which("python3"))("MAC_MIRROR_ANSWER picks an option, and types text only once the cursor sits on Type something", () => {
  const picked = dialogMac("waiting", QUESTION_SCREEN, [NEXT_QUESTION]);
  expect(picked.run(MAC_MIRROR_ANSWER, ANSWER_ARGS, fruitPlan({ picks: [2] })).out.trim()).toBe('{"ok": true}');
  expect(picked.sent()).toEqual(["2"]);
  const typed = dialogMac("waiting", QUESTION_SCREEN, [ON_OTHER, TYPED("-N 3 cats"), NEXT_QUESTION]);
  expect(typed.run(MAC_MIRROR_ANSWER, ANSWER_ARGS, fruitPlan({ text: "-N 3 cats" })).out.trim()).toBe('{"ok": true}');
  expect(typed.sent()).toEqual(["3", "-l -- -N 3 cats", "Enter"]);
}, 10_000);

test.skipIf(!Bun.which("python3"))("MAC_MIRROR_ANSWER stops typing when the dialog went away between its keys", () => {
  const READY_SCREEN = `⏺ done\n${RULE}\n❯ \n${RULE}\n`;
  // Answered in the terminal right after the digit: neither the text nor Enter goes into Claude's prompt.
  const gone = dialogMac("waiting", QUESTION_SCREEN, [READY_SCREEN]);
  expect(gone.run(MAC_MIRROR_ANSWER, ANSWER_ARGS, fruitPlan({ text: "Mango" })).out.trim()).toBe('{"error": "not-submitted"}');
  expect(gone.sent()).toEqual(["3"]);
  // The text did not show up in the row: no Enter.
  const lost = dialogMac("waiting", QUESTION_SCREEN, [ON_OTHER, ON_OTHER]);
  expect(lost.run(MAC_MIRROR_ANSWER, ANSWER_ARGS, fruitPlan({ text: "Mango" })).out.trim()).toBe('{"error": "not-submitted"}');
  expect(lost.sent()).toEqual(["3", "-l -- Mango"]);
}, 20_000);

test.skipIf(!Bun.which("python3"))("MAC_MIRROR_ANSWER confirms the review only once it lists this answer", () => {
  const ok = dialogMac("waiting", QUESTION_SCREEN, [REVIEW("Pear"), `⏺ thanks\n${RULE}\n❯ \n${RULE}\n`]);
  expect(ok.run(MAC_MIRROR_ANSWER, ANSWER_ARGS, fruitPlan({ picks: [2], review: true })).out.trim()).toBe('{"ok": true}');
  expect(ok.sent()).toEqual(["2", "1"]);
  // The review shows another answer (picked in the terminal meanwhile): 1 is not pressed.
  const other = dialogMac("waiting", QUESTION_SCREEN, [REVIEW("Apple")]);
  expect(other.run(MAC_MIRROR_ANSWER, ANSWER_ARGS, fruitPlan({ picks: [2], review: true })).out.trim()).toBe('{"error": "not-submitted"}');
  expect(other.sent()).toEqual(["2"]);
  // Conversation text that quotes the review's words is no review.
  const quoted = dialogMac("waiting", QUESTION_SCREEN, [`Review your answers\n❯ 1. Submit answers\n${NEXT_QUESTION}`]);
  expect(quoted.run(MAC_MIRROR_ANSWER, ANSWER_ARGS, fruitPlan({ picks: [2], review: true })).out.trim()).toBe('{"error": "not-submitted"}');
  expect(quoted.sent()).toEqual(["2"]);
}, 20_000);

test.skipIf(!Bun.which("python3"))("MAC_MIRROR_ANSWER types nothing when the dialog asks something else, has a pick ticked, or the agent does not wait", () => {
  const multiPlan = JSON.stringify({ question: "Pick a fruit?", labels: ["Apple", "Pear"], multi: true, picks: [2], text: null, review: true });
  const cases: [string, string, string][] = [
    ["waiting", QUESTION_SCREEN.replace("Pick a fruit?", "Pick a drink?"), fruitPlan({ picks: [1] })],
    ["waiting", QUESTION_SCREEN.replace("2. Pear", "2. Plum"), fruitPlan({ picks: [1] })],
    ["waiting", QUESTION_SCREEN.replace("3. Type something.", "3. Mango half typed"), fruitPlan({ picks: [1] })],
    ["waiting", QUESTION_SCREEN.replace("1. Apple", "1. [✔] Apple").replace("2. Pear", "2. [ ] Pear"), multiPlan],
    ["idle", QUESTION_SCREEN, fruitPlan({ picks: [1] })],
  ];
  for (const [status, screen, plan] of cases) {
    const m = dialogMac(status, screen, []);
    expect(m.run(MAC_MIRROR_ANSWER, ANSWER_ARGS, plan).out.trim()).toBe('{"error": "question-not-shown"}');
    expect(m.sent()).toEqual([]);
  }
}, 20_000);

test.skipIf(!Bun.which("python3"))("MAC_MIRROR_ANSWER ticks a multi-select question's picks and moves on only when exactly they are ticked", () => {
  const multiPlan = JSON.stringify({ question: "Pick snacks?", labels: ["Chips", "Nuts"], multi: true, picks: [1, 2], text: null, review: false });
  const ticked = (a: string, b: string) => dialogScreen(`Pick snacks?\n❯ 1. [${a}] Chips\n  2. [${b}] Nuts\n  3. [ ] Type something\n     Submit\n`);
  const ok = dialogMac("waiting", ticked(" ", " "), [ticked("✔", " "), ticked("✔", "✔"), QUESTION_SCREEN]);
  expect(ok.run(MAC_MIRROR_ANSWER, ANSWER_ARGS, multiPlan).out.trim()).toBe('{"ok": true}');
  expect(ok.sent()).toEqual(["1", "2", "Right"]);
  const off = dialogMac("waiting", ticked(" ", " "), [ticked("✔", " "), ticked(" ", " ")]);
  expect(off.run(MAC_MIRROR_ANSWER, ANSWER_ARGS, multiPlan).out.trim()).toBe('{"error": "not-submitted"}');
  expect(off.sent()).toEqual(["1", "2"]);
}, 20_000);
