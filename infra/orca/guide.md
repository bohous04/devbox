# This environment (Orca project container)

You run in an isolated container that belongs to one project. Several workspaces of the project share it.

- **Docker** works (`docker`, `docker compose`, BuildKit) and published ports are on `localhost`. All
  workspaces share one daemon, so never publish a fixed port: use `ws-port` (this workspace's own port)
  or `ws-port 1` to `ws-port 9` for more, e.g. `PGPORT=$(ws-port) docker compose up -d` with
  `"${PGPORT:-5432}:5432"` in the compose file. Do not set `container_name`. Remove only containers of
  this workspace; never prune. Per-container memory limits and `--privileged` do not work here.
- **Showing a web page to the user:** listen on `0.0.0.0`, port 3000 to 3004 (shared by all workspaces,
  take a free one). Port 3000 is `$PREVIEW_BASE_URL:$PREVIEW_BASE_PORT` for the user, 3001 the next one.
- **Checking a page yourself:** Playwright's Chromium is in `/opt/ms-playwright`. Orca's built-in
  browser does not work here.
- **Production is out of reach:** `srv`, `prod-db`, `db-request`, `preview` and `open` from devbox do not
  work here, nor do private networks. Say so and leave the step to the user.
