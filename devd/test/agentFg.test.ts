import { expect, test } from "bun:test";
import { join } from "node:path";

const IMAGE = join(import.meta.dir, "..", "..", "image");
const AGENT_FG = join(IMAGE, "agent-fg");

// Runs argv under a real pseudo-terminal as a session leader with that tty as its controlling
// terminal (like a tmux pane) and returns the pane output and the exit code. Not pty.spawn:
// on macOS its master never reports EOF after the child exits and the driver hangs.
async function inPane(argv: string[]): Promise<{ out: string; code: number }> {
  const driver = [
    "import fcntl, os, select, subprocess, sys, termios",
    "m, s = os.openpty()",
    "p = subprocess.Popen(sys.argv[1:], stdin=s, stdout=s, stderr=s, start_new_session=True,",
    "                     preexec_fn=lambda: fcntl.ioctl(0, termios.TIOCSCTTY, 0))",
    "os.close(s)",
    "out = b''",
    "done = False",
    "while True:",
    // After the exit keep reading whatever is still buffered (timeout 0), then stop.
    "    if select.select([m], [], [], 0 if done else 0.1)[0]:",
    "        try: chunk = os.read(m, 4096)",
    "        except OSError: break",
    "        if not chunk: break",
    "        out += chunk",
    "    elif done: break",
    "    else: done = p.poll() is not None",
    "sys.stdout.write(out.decode(errors='replace'))",
    "sys.exit(p.wait())",
  ].join("\n");
  const p = Bun.spawn(["python3", "-c", driver, ...argv], {
    stdin: "ignore", stdout: "pipe", stderr: "pipe",
  });
  // Below bun's 5 s test timeout, so a hang fails as this kill, not as a leaked process.
  const timer = setTimeout(() => p.kill("SIGKILL"), 4_000);
  const out = await new Response(p.stdout).text();
  const code = await p.exited;
  clearTimeout(timer);
  return { out, code };
}

// Claude Code's Ctrl+Z: it stops itself, and once resumed it puts the terminal back into raw mode.
// `stty` is that terminal write: from a background process group it stops on SIGTTOU, which is
// exactly where a resume without handing the terminal back hangs forever.
test("agent-fg resumes an agent that stops itself, repeatedly, and hands it the terminal", async () => {
  const { out, code } = await inPane(["python3", AGENT_FG, "sh", "-c",
    "kill -TSTP $$; stty -echo; kill -TSTP $$; kill -STOP $$; stty echo; echo resumed-ok"]);
  expect(out).toContain("resumed-ok");
  expect(code).toBe(0);
});

// The production shape: the pane's session leader is a non-interactive bash (agent-launch) that
// goes on to `exec zsh`. Without agent-fg the agent's stop is discarded (orphaned process group);
// after it, bash must own the terminal again — a terminal write from a background group fails.
test("under agent-launch's bash the agent is resumed and the terminal comes back to the script", async () => {
  const script = `"$1" sh -c 'kill -TSTP $$; stty -echo; stty echo; echo resumed-ok'; stty -echo && stty echo && echo terminal-back`;
  const { out } = await inPane(["bash", "-c", script, "_", AGENT_FG]);
  expect(out).toContain("resumed-ok");
  expect(out).toContain("terminal-back");
});

test("agent-fg passes the agent's exit code through", async () => {
  expect((await inPane(["python3", AGENT_FG, "sh", "-c", "exit 7"])).code).toBe(7);
});

// Python starts with SIGPIPE ignored and exec keeps it: the agent and every tool it runs would
// then see `yes | head` fail with "Broken pipe" instead of dying quietly (141).
test("the agent gets default SIGPIPE, with and without a terminal", async () => {
  const cmd = ["python3", AGENT_FG, "bash", "-c", "yes | head -1 >/dev/null; echo pipe=${PIPESTATUS[0]}"];
  expect((await inPane(cmd)).out).toContain("pipe=141");
  const p = Bun.spawn(cmd, { stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  expect(await new Response(p.stdout).text()).toBe("pipe=141\n");
  await p.exited;
});

// Tests and scheduled runs have no terminal: there is no job to hand over, so plain exec.
test("agent-fg without a terminal just runs the command", async () => {
  const p = Bun.spawn(["python3", AGENT_FG, "sh", "-c", "echo plain; exit 3"], {
    stdin: "ignore", stdout: "pipe", stderr: "pipe",
  });
  expect(await new Response(p.stdout).text()).toBe("plain\n");
  expect(await p.exited).toBe(3);
});

test("agent-launch starts the agent through agent-fg, and the image installs it", async () => {
  const launch = await Bun.file(join(IMAGE, "agent-launch.sh")).text();
  const runs = launch.split("\n").filter((l) => !l.trimStart().startsWith("#") && /env "\$\{resume_env\[@\]\}"/.test(l));
  expect(runs.length).toBeGreaterThan(0);
  for (const l of runs) expect(l).toContain('"$AGENT_FG" env');
  const df = await Bun.file(join(IMAGE, "Dockerfile")).text();
  expect(df).toContain("COPY agent-fg /usr/local/bin/agent-fg");
  const chmodLines = df.split("\n").filter((l) => l.startsWith("RUN chmod 755"));
  expect(chmodLines.some((l) => l.includes("/usr/local/bin/agent-fg"))).toBe(true);
});
