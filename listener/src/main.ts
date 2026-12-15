#!/usr/bin/env bun
import { resolve } from "node:path";
import { realActions } from "./actions";
import { loadListenerConfig } from "./config";
import { realRunner } from "./git";
import { MacMirror } from "./macMirror";
import { ptyHandlers } from "./macPty";
import { loginShellPath, MacSessionHost } from "./macSessions";
import { MacAccountSwitch } from "./macSwitch";
import { createListener } from "./server";
import { SshRelay } from "./sshRelay";

const cfg = loadListenerConfig();
const repoRoot = resolve(import.meta.dir, "../..");
const relay = new SshRelay({ sessionsDir: cfg.mac.sessionsDir, token: cfg.token });
const sessions = new MacSessionHost({ cfg: cfg.mac, run: realRunner, repoRoot, sessionPath: () => loginShellPath(realRunner), relay });
const restored = sessions.restoreRelays();
for (const id of restored.opened) console.log(`ssh relay reopened for ${id}`);
for (const s of restored.skipped) console.warn(`ssh relay of ${s.id} not reopened: ${s.reason}`);
const pty = ptyHandlers({ cfg: cfg.mac, repoRoot, hasSession: (tmux) => sessions.has(tmux) });
const mirror = new MacMirror({ cfg: cfg.mac, run: realRunner, session: (id) => sessions.session(id), switching: (id) => sessions.switching(id) });
const switcher = new MacAccountSwitch({ cfg: cfg.mac, run: realRunner, sessions, mirror, sleep: (ms) => Bun.sleep(ms), now: () => Date.now() });
const listener = createListener(cfg, realActions(undefined, undefined, { dashboardUrl: cfg.dashboardUrl }), { run: realRunner, sessions, pty, mirror, switcher });
// 255 s is Bun's maximum; a first-use clone or a session start raises it per request with server.timeout.
Bun.serve({
  hostname: cfg.host,
  port: cfg.port,
  idleTimeout: 255,
  fetch: listener.fetch,
  websocket: pty.websocket,
});
console.log(`devbox-listener listening on ${cfg.host}:${cfg.port}`);
