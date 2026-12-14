import { expect, test } from "bun:test";
import { isLongRunningShell } from "../src/longRunningShell.ts";

// A background Bash shell wakes the agent when it exits (measured 2026-12-14: `sleep 90` in the background, Stop,
// then a second Stop after the shell ended with only the server left). A shell that waits — a sleep before a retry,
// a build, `gh run watch` — therefore holds "finished"; a server never exits, so it must not.
test("isLongRunningShell: servers and watchers vs. commands that end", () => {
  for (const c of [
    "bun dev", "bun run dev", "npm run dev", "pnpm dev --port 3001", "yarn start", "npx vite", "next dev",
    "python3 -m http.server 8765", "uvicorn app:app --reload", "tail -f /var/log/app.log", "docker compose up",
    "cd web && npm run dev > /tmp/dev.log 2>&1", "tsc --watch", "kubectl port-forward svc/db 5432",
    "pnpm --filter web dev", "npm --prefix web run dev:api", "yarn workspace web dev", "turbo dev", "make dev",
    "deno task dev", "bun --hot src/index.ts", "npx serve dist", "ng serve", "wrangler dev", "tsc -p . -w",
    "tail -n 100 -f app.log", "tail --follow app.log", "docker logs -f api", "journalctl -fu devd",
    "gh pr checkout 5 && bun dev",
  ]) expect([c, isLongRunningShell(c)]).toEqual([c, true]);
  for (const c of [
    "sleep 480 && asc builds list --app 123", "gh run watch 42 --exit-status", "gh pr checks 7 --watch",
    "bun test", "npm run build", "docker compose up -d", "until curl -sf localhost:3000; do sleep 2; done",
    "cargo build --release", "npm run preview-build", "timeout 300 tail -f app.log", "docker compose up --wait",
    "kubectl rollout status deploy/api --watch",
  ]) expect([c, isLongRunningShell(c)]).toEqual([c, false]);
});
