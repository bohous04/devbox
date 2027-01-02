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
- **Production goes through the owner's approval.** Each request below shows a prompt in their devbox app;
  tell them what you are asking for and why, then wait. Never look for a way around a refusal.
  - SSH: `srv` lists the keys and servers of this project, `srv "<key>" --why "<reason>" <server> [command]`
    connects. The key never enters the container and works for one minute after an approval (or as long as
    the owner chose), so put related commands into one call.
  - Database: `db-request DB --why "<purpose>"` asks for read access, `db-request wait ID` waits. Then
    `prod-db connect DB -c "SELECT …"` or `prod-db url DB`. The URL works only inside this container, not in
    Docker containers on their own network.
  - Changing data: `prod-db write DB --sql "…"` (`--scope migration` for schema). The owner approves that
    exact statement. Do not ask for write access first: the same approval sets it up.
    Approved statements for one database run in the order the owner approved them, so a later one can wait for an earlier one.
    When the earlier one fails, the later ones need a new approval from the owner. When it ends as failed with
    `access_setup_…`, the statement did not run; say what failed and propose it again. To run the same statement again, add a new `--idempotency-key`.
  - Deploying: `coolify-deploy INSTANCE APP_UUID --commit SHA --why "REASON"`; the owner reads the reason before approving. The commit stays pinned in Coolify.
    Add `--proof DIR` whenever people can see the change: the owner decides by it, and what is missing is named to them.
    `coolify-deploy status ID` later says whether the application kept answering or devd put the previous version back.
    The same approval covers the merge: when the application answered for the whole watch (15 minutes), devd moves the main branch
    forward to exactly that commit. So put the newest main branch into yours first, and never merge that branch yourself.
    `status` then says `merged`, or `not_merged` with the reason: after `main_moved` take the new main branch into yours, have the
    new commit checked and ask again. Add `--no-merge` only when the version must not get into the main branch. When the merge is not possible, the plan says why.
    `DIR` holds `before-phone`, `after-phone` (390 × 844), `before-desktop`, `after-desktop` (1440 × 900) as `.png` or `.jpg`,
    at most 3 MB, of the same place on the live site and on your preview, and `proof.json`:
    `{"change": "one sentence in the owner's language on what is different for people", "preview": "https://…", "database": false,`
    `"wayBack": "how to undo it by hand", "verdict": {"commit": "full SHA", "result": "ok" or "problems", "tried": "…", "found": "…"}}`.
    The verdict is copied from an agent that did not write the change and checked exactly this commit. Never write one yourself,
    never take a picture of anything but the real page, and leave out what you do not have.
    `"database": true` when the change alters a database, also only its content; there is no automatic return then.
    There is none either unless every changed file is plainly static (pictures, fonts, CSS, HTML, texts): do not promise one.
  - Reading what an application printed needs no approval: `coolify-logs INSTANCE APP_UUID`, and with
    `--deployment` the last deployment, when it did not start. Logs can hold personal data: quote only what you need.
  - Everything else in Coolify (only where you have the `coolify` MCP server): reading is free and never shows
    secrets. Changes, deletions and reading secret values wait for the owner; check `request_status`. Put all changes
    of one resource's variables into one request, also all databases whose backups you schedule (`change_backups`), and never write a secret into `why`, a setting or a
    variable that can run something (`NIXPACKS_*`, `NODE_OPTIONS`, `PATH`, …): they are shown and stored.
  - "Not allowed for this project" means the owner has to add the server, application or Coolify instance on the host.
- **iOS apps** (only where you have the `xcode` MCP server): it builds and tests on a real Mac. Run `mac-sync` in
  the repository first: it copies your sources there, generates the Xcode project and prints the folder to use in
  paths for the MCP. **Run it again after every change**, or you test old code. For what the MCP cannot do there is
  `mac-sync --run 'COMMAND'`, in that folder. The first connection asks the owner for a key. The Mac is small and
  shared: one build at a time, shut the simulator down when you are done, touch nothing outside your folder.
  Uploading to TestFlight or the App Store needs the owner's word in the chat for that very upload.
- `preview` and `open` from devbox do not work here, nor do private networks.
