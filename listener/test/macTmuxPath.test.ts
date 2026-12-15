// A real tmux on a private socket: tmux gives a pane the PATH of the client that started it, so only the runner's env
// (realRunner merges it over the listener's) gets the session's PATH to the agent, on a start and on a relaunch.
import { expect, test } from "bun:test";
import { chmodSync, existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { realRunner } from "../src/git";
import { cfg, makeHost, repoRoot, req, SESSION_PATH, sessionsDir, tmp, useMacHostFixture } from "./helpers/macHostFixture";

useMacHostFixture();

const tmux = Bun.which("tmux");
const why = tmux ? "" : " (skipped: tmux is not installed)";

async function lines(file: string, n: number): Promise<string[]> {
  for (let i = 0; i < 100; i++) {
    if (existsSync(file)) {
      const got = readFileSync(file, "utf8").split("\n").filter(Boolean);
      if (got.length >= n) return got;
    }
    await Bun.sleep(50);
  }
  throw new Error(`${file} did not get ${n} lines`);
}

test.skipIf(!tmux)(`a started pane and its relaunch run with the session's PATH and SRV_AGENT_SOCK${why}`, async () => {
  const out = join(tmp, "agent-env");
  const agent = join(tmp, "fake-claude");
  writeFileSync(agent, `#!/bin/sh\nprintf '%s %s\\n' "$PATH" "$SRV_AGENT_SOCK" >> '${out}'\nexec /bin/sleep 600\n`);
  chmodSync(agent, 0o755);
  const socket = `devbox-test-${process.pid}-${Date.now()}`;
  Object.assign(cfg, { tmuxBin: tmux!, tmuxSocket: socket, claudeBin: agent });
  const host = makeHost({ run: realRunner });
  const id = "dev-lnrt-web-2";
  const want = `${join(repoRoot, "listener", "session-bin")}:${SESSION_PATH} ${join(sessionsDir, id, "ssh-agent.sock")}`;
  let socketPath = "";
  try {
    expect(process.env.PATH).not.toBe(`${join(repoRoot, "listener", "session-bin")}:${SESSION_PATH}`);
    await host.start(req({ id }));
    socketPath = (await realRunner([tmux!, "-L", socket, "display-message", "-p", "#{socket_path}"])).stdout.trim();
    expect(await lines(out, 1)).toEqual([want]);
    const path = await host.sessionPath(id, 5000);
    await host.relaunchClaude(id, { profile: join(cfg.claudePoolDir, "acc1"), env: {}, mcpConfig: "{}", resume: "r", path, timeoutMs: 5000 });
    expect(await lines(out, 2)).toEqual([want, want]);
  } finally {
    await realRunner([tmux!, "-L", socket, "kill-server"]);
    // kill-server leaves the socket file behind.
    if (socketPath) rmSync(socketPath, { force: true });
  }
});
