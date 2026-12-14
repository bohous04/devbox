// Which background shell an agent waits on: one that ends (a sleep before a retry, a build, `gh run watch`) wakes the
// agent when it does, so it holds "finished"; a server never ends, so it must not. Shared by devd (tmux sessions, the
// Stop hook's `background_tasks`) and the bridge (chat sessions, background Bash tasks).

// The longest one background shell holds "finished", counted from the stop that first saw it: a waiting command
// usually ends and wakes the agent before (a longer CI watch still finishes early); a server the heuristic missed
// delays one notification by this much, once. Below devd's STUCK_MS (20 min), so the deadline never reads as "may be stuck".
export const SHELL_HOLD_MAX_MS = 15 * 60_000;

// A background shell that never ends on its own: the agent is not coming back for it, so it must not hold
// "finished". Not exhaustive on purpose — an unrecognised server holds at most SHELL_HOLD_MAX_MS, once.
const SCRIPT_END = String.raw`(?::[\w-]+)?(?=$|[\s;&|>)])`;
const LONG_RUNNING_SHELL = [
  // `pnpm --filter web dev`, `npm --prefix web run dev:api`, `yarn workspace web start`, `turbo dev`, `make dev`
  new RegExp(String.raw`\b(?:npm|pnpm|yarn|bun|turbo|make|deno\s+task)\b[^|;&]*?\s(?:run\s+)?(?:dev|start|serve|preview|watch)${SCRIPT_END}`),
  /\b(?:vite|next|nuxt|astro|storybook|wrangler|hugo)\s*(?:$|dev\b|start\b|preview\b|serve\b|server\b|--)/,
  /\b(?:ng|webpack(?:-cli)?|npx)\s+serve\b/, /\bhttp-server\b/, /\bhttp\.server\b/, /\bbun\b[^|;&]*\s--hot\b/,
  /\b(?:uvicorn|gunicorn|hypercorn|nodemon|ngrok|cloudflared)\b/, /\bstreamlit\s+run\b/, /\bcargo\s+watch\b/,
  /\bflask\s+run\b/, /\bmanage\.py\s+runserver\b/, /\brails\s+s(?:erver)?\b/, /\bphp\s+-S\b/,
  // Following a file or logs: `tail -n 100 -f`, `tail --follow`, `docker logs -f`, `journalctl -fu x`
  /\btail\b[^|;&]*\s(?:-[a-zA-Z]*[fF]\b|--follow\b)/, /\blogs\b[^|;&]*\s(?:-f|--follow)\b/, /\bjournalctl\b[^|;&]*\s-[a-zA-Z]*f/,
  /\bdocker(?:-|\s+)compose\s+up\b(?![^|;&]*\s(?:-d|--detach|--wait|--abort-on-container-exit)\b)/,
  /\bport-forward\b/,
  /\btsc\b[^|;&]*\s-w\b/,
  // `gh run watch` / `gh pr checks --watch` / `kubectl rollout status --watch` end when what they watch does.
  /(?<!\bgh\s[^|;&]*|\brollout\s+status\b[^|;&]*)--watch\b/,
];
// `timeout 300 tail -f log` ends by itself.
const BOUNDED = /^\s*timeout\s+\d/;

export function isLongRunningShell(command: string): boolean {
  if (BOUNDED.test(command)) return false;
  return LONG_RUNNING_SHELL.some((r) => r.test(command));
}
