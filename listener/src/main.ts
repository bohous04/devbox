#!/usr/bin/env bun
import { resolve } from "node:path";
import { realActions } from "./actions";
import { loadListenerConfig } from "./config";
import { realRunner } from "./git";
import { MacMirror } from "./macMirror";
import { ptyHandlers } from "./macPty";
import { loginShellPath, MacSessionHost } from "./macSessions";
import { createListener } from "./server";

const cfg = loadListenerConfig();
const repoRoot = resolve(import.meta.dir, "../..");
const sessions = new MacSessionHost({ cfg: cfg.mac, run: realRunner, repoRoot, sessionPath: () => loginShellPath(realRunner) });
const pty = ptyHandlers({ cfg: cfg.mac, repoRoot, hasSession: (tmux) => sessions.has(tmux) });
const mirror = new MacMirror({ cfg: cfg.mac, run: realRunner, session: (id) => sessions.session(id) });
const listener = createListener(cfg, realActions(undefined, undefined, { dashboardUrl: cfg.dashboardUrl }), { run: realRunner, sessions, pty, mirror });
// 255 s is Bun's maximum; a first-use clone or a session start raises it per request with server.timeout.
Bun.serve({
  hostname: cfg.host,
  port: cfg.port,
  idleTimeout: 255,
  fetch: listener.fetch,
  websocket: pty.websocket,
});
console.log(`devbox-listener listening on ${cfg.host}:${cfg.port}`);
