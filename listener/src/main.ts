#!/usr/bin/env bun
import { resolve } from "node:path";
import { realActions } from "./actions";
import { loadListenerConfig } from "./config";
import { realRunner } from "./git";
import { loginShellPath, MacSessionHost } from "./macSessions";
import { createListener } from "./server";

const cfg = loadListenerConfig();
const sessions = new MacSessionHost({ cfg: cfg.mac, run: realRunner, repoRoot: resolve(import.meta.dir, "../.."), sessionPath: () => loginShellPath(realRunner) });
// 255 s is Bun's maximum; a first-use clone or a session start raises it per request with server.timeout.
Bun.serve({
  hostname: cfg.host,
  port: cfg.port,
  idleTimeout: 255,
  fetch: createListener(cfg, realActions(undefined, undefined, { dashboardUrl: cfg.dashboardUrl }), { run: realRunner, sessions }).fetch,
});
console.log(`devbox-listener listening on ${cfg.host}:${cfg.port}`);
