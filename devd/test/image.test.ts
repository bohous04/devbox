import { expect, test } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sh } from "./helpers/sh";
import { hasDocker } from "./helpers/docker";

const enabled = process.env.DEVD_IMAGE_TESTS === "1" && hasDocker;
const NAME = "devbox-image-test";

test.skipIf(!enabled)("image builds, toolchain present, entrypoint consumes prompt file", async () => {
  const build = sh(join(import.meta.dir, "..", ".."), "docker", "build", "-t", "devbox:test", "image");
  if (build.code !== 0) throw new Error(`docker build failed:\n${build.stderr.slice(-3000)}`);

  // typescript-language-server runs here as `dev` (no --user, the container starts as
  // USER dev — see id -un/id -u below), not as root: a text-level check of the Dockerfile
  // cannot see a binary that only root can execute.
  const tools = sh(process.cwd(), "docker", "run", "--rm", "devbox:test", "bash", "-lc",
    "node --version && bun --version && pnpm --version && gh --version && rg --version && glow --version && tmux -V && uv --version && jq --version && claude --version && typescript-language-server --version && lua-language-server --version && test -f \"$(npm root -g)/typescript/lib/tsserver.js\" && id -un && id -u");
  expect(tools.code).toBe(0);
  expect(tools.stdout).toMatch(/^v22\./m); // NodeSource repo actually landed, not Ubuntu's nodejs
  const lines = tools.stdout.trim().split("\n");
  expect(lines.at(-2)).toBe("dev");
  expect(lines.at(-1)).toBe("1000");

  const shims = sh(process.cwd(), "docker", "run", "--rm", "devbox:test", "bash", "-lc",
    "test -x /usr/local/bin/cc && test -x /usr/local/bin/co && test -x /usr/local/bin/agent-launch && codex --version");
  expect(shims.code).toBe(0);

  // The bridge for MCP `xcode` (mac-mcp-bridge/) and its preflight (mac-sync) must be in the image
  // and executable; test_*.py must not — this is the only check that .dockerignore
  // actually works (the Dockerfile itself does not copy tests, but without dockerignore
  // COPY mac-mcp-bridge would pick them up).
  const macMcp = sh(process.cwd(), "docker", "run", "--rm", "devbox:test", "bash", "-lc",
    "test -x /opt/mac-mcp-bridge/bridge.py && test -x /usr/local/bin/mac-sync && ! test -e /opt/mac-mcp-bridge/test_bridge.py");
  expect(macMcp.code).toBe(0);

  const ws = mkdtempSync(join(tmpdir(), "img-ws-"));
  const ctl = mkdtempSync(join(tmpdir(), "img-ctl-"));
  writeFileSync(join(ctl, "prompt"), "Test prompt from devd");
  // mkdtemp dirs are 0700 owned by the host UID; container's dev (uid 1000) must
  // read + delete the prompt — mirror syncPromptFile's production safeguard.
  chmodSync(ctl, 0o777);
  chmodSync(join(ctl, "prompt"), 0o666);
  sh(process.cwd(), "docker", "rm", "-f", NAME);
  const run = sh(process.cwd(), "docker", "run", "-d", "--name", NAME,
    "-v", `${ws}:/workspace`, "-v", `${ctl}:/run/devd`, "devbox:test");
  expect(run.code).toBe(0);
  await new Promise((r) => setTimeout(r, 10_000));
  expect(sh(process.cwd(), "docker", "exec", NAME, "tmux", "has-session", "-t", "main").code).toBe(0);
  expect(existsSync(join(ctl, "prompt"))).toBe(false); // launcher consumed it
  sh(process.cwd(), "docker", "rm", "-f", NAME);
}, 1_800_000);

test("Dockerfile installs @openai/codex and sets CODEX_HOME", async () => {
  const df = await Bun.file(new URL("../../image/Dockerfile", import.meta.url).pathname).text();
  expect(df).toContain("@openai/codex");
  expect(df).toMatch(/ENV\s+CODEX_HOME=\/home\/dev\/\.codex/);
});

test("Dockerfile installs typescript-language-server (without it the LSP plugin is dead)", async () => {
  const df = await Bun.file(new URL("../../image/Dockerfile", import.meta.url).pathname).text();
  expect(df).toContain("typescript-language-server");
});

test("Dockerfile pins typescript below 7 (TS 7 has no tsserver.js, typescript-language-server dies)", async () => {
  const df = await Bun.file(new URL("../../image/Dockerfile", import.meta.url).pathname).text();
  expect(df).toMatch(/npm install -g typescript@6 typescript-language-server/);
});

test("Dockerfile installs a checksummed lua-language-server (the lua-lsp plugin needs it on PATH)", async () => {
  const df = await Bun.file(new URL("../../image/Dockerfile", import.meta.url).pathname).text();
  expect(df).toMatch(/ARG LUALS_SHA256=[0-9a-f]{64}/);
  expect(df).toContain("sha256sum -c -");
  expect(df).toMatch(/COPY lua-language-server \/usr\/local\/bin\/lua-language-server/);
  // the launcher writes its config into the cache dir, and nobody has no home to put one in
  expect(df).toMatch(/su -s \/bin\/sh -c 'XDG_CACHE_HOME=\/tmp\/luals-check lua-language-server --version' nobody/);
});

test("Dockerfile installs a pinned gitleaks, the version CI runs", async () => {
  const df = await Bun.file(new URL("../../image/Dockerfile", import.meta.url).pathname).text();
  const ci = await Bun.file(new URL("../../.github/workflows/ci.yml", import.meta.url).pathname).text();
  const version = df.match(/ARG GITLEAKS_VERSION=(\d+\.\d+\.\d+)/)?.[1] ?? "missing in the Dockerfile";
  const ciVersions = [...ci.matchAll(/gitleaks\/gitleaks:v([\d.]+)/g)].map((m) => m[1]);
  expect(ciVersions.length).toBeGreaterThan(0);
  expect(new Set(ciVersions)).toEqual(new Set([version]));
  expect(df).toMatch(/ARG GITLEAKS_SHA256=[0-9a-f]{64}/);
  expect(df).toContain('echo "${GITLEAKS_SHA256}  /tmp/gitleaks.tgz" | sha256sum -c -');
  expect(df).toMatch(/su -s \/bin\/sh -c 'gitleaks version' nobody/);
});

test("Dockerfile installs agy root-owned outside dev's home and copies ag + agy-trust", async () => {
  const df = await Bun.file(new URL("../../image/Dockerfile", import.meta.url).pathname).text();
  expect(df).toContain("https://antigravity.google/cli/install.sh");
  expect(df).toMatch(/HOME=\/opt\/agy/);
  expect(df).toMatch(/su -s \/bin\/sh -c 'agy --version' nobody/);
  expect(df).toMatch(/COPY ag \/usr\/local\/bin\/ag/);
  expect(df).toMatch(/COPY agy-trust \/usr\/local\/bin\/agy-trust/);
  // a new named volume takes its owner from the image — without this it ends up root:root (EACCES)
  expect(df).toMatch(/install -d -o dev -g dev [^\n]*\/home\/dev\/\.gemini/);
  expect(df).toMatch(/COPY seed-agy-hooks\.sh \/usr\/local\/bin\/seed-agy-hooks/);
});

test("entrypoint seeds agy hooks", async () => {
  const ep = await Bun.file(new URL("../../image/entrypoint.sh", import.meta.url).pathname).text();
  expect(ep).toContain("seed-agy-hooks || true");
});
