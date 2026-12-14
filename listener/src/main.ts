#!/usr/bin/env bun
import { realActions } from "./actions";
import { loadListenerConfig } from "./config";
import { realRunner } from "./git";
import { createListener } from "./server";

const cfg = loadListenerConfig();
// 255 s is Bun's maximum; a first-use clone raises it per request with server.timeout.
Bun.serve({
  hostname: cfg.host,
  port: cfg.port,
  idleTimeout: 255,
  fetch: createListener(cfg, realActions(undefined, undefined, { dashboardUrl: cfg.dashboardUrl }), { run: realRunner }).fetch,
});
console.log(`devbox-listener listening on ${cfg.host}:${cfg.port}`);
