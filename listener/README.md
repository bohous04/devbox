# devbox listener (Mac)

Receives `open`, `preview`, clipboard requests and notifications from devd over Tailscale and
performs them on the Mac. Setup: [docs/mac.md](../docs/mac.md#3-listener-and-notifications).

## Install

1. `~/.config/devbox-listener/config.json`:

       { "token": "<same as listenerToken in the devd secrets>",
         "host": "<this Mac's tailnet IP>",
         "mappings": [{ "from": "/srv/dev", "to": "/Volumes/dev" }] }

   Local development (devd on the Mac): host `127.0.0.1` and mapping
   `{ "from": "<DEVD_ROOT>", "to": "<DEVD_ROOT>" }`.
2. `bun listener/install.ts` and run the printed `launchctl` commands.
3. On the server: `DEVD_LISTENER_URL=http://<mac-tailnet-ip>:7777` in devd's environment and
   `listenerToken` in the secrets.

Log: `/tmp/devbox-listener.log` · Health: `curl http://<host>:7777/health`

## Mac sessions

`POST /sessions` starts a devd session on this Mac: a new branch in a worktree under
`~/My-Repositories/.devbox-worktrees/`, the pool account's profile, per-session settings in
`~/.devbox/sessions/<id>/`, and the agent in `tmux -L devbox` (`listener/bin/mac-agent-launch.sh`).
A failed start undoes every step. `GET /sessions` lists the running `dev-*` tmux sessions. Both need
the token. Setup (config keys, one login per pool account): [docs/mac.md](../docs/mac.md#8-mac-sessions).

The Chat view of a Mac session (devd's tmux mirror), all with the token:

- `GET /sessions/<id>/pane`: the pane probe's output (which agent process runs in the pane, its
  conversation).
- `POST /sessions/<id>/type`: types a message into the pane when it still runs the process devd
  expects; answers `{ok: true}` or `{error}` with the reason nothing was typed.
- `POST /transcripts/read`: complete lines of a conversation's transcript from devd's cursor. Claude's
  is looked up by conversation id under `claudeProjectsDir`, Codex's in the account's home under
  `codexPoolDir`.
- `POST /sessions/<id>/inbox/<name>` (`application/octet-stream`): stores a composer image as
  `~/.devbox/sessions/<id>/inbox/<name>` (name `<uuid>.<png|jpg|webp|gif>`, at most 5 MB, written
  once) and answers 201 `{path}`, the absolute path on the Mac. The inbox goes with the session on end.
- `POST /sessions/<id>/switch-account` (`{accountId, env, claude}`): moves a Claude session to another pool
  account in its own pane. It types `/exit` only into an idle Claude with an empty prompt, reads the conversation id
  from Claude's exit banner, relaunches the pane on the account's profile with `--resume` of that id (answering the
  resume dialog with the full session) and answers `{outcome: "restarted" | "already-on-account", conversationId}`
  once the new Claude is back idle on the conversation with no dialog open. Errors: 409 `agent-busy` / `pane-busy` /
  `terminal-has-draft` / `agent-waiting-in-terminal` / `terminal-not-ready` / `terminal-scrolled` / `pane-changed` /
  `no-agent` / `conversation-unknown` / `nothing-to-resume` / `profile-missing` / `profile-projects` / `wrong-agent`
  (Codex) / `did-not-exit` / `unknown-session` / `switch-in-progress` / `start-in-progress` / `end-in-progress`, 500
  `did-not-return` / `stuck-on-dialog` / `tmux-failed` / `ps-failed` / `fs-failed`, 502 `probe-failed`. Everything
  before `/exit` refuses with nothing typed. No wait starts after 120 s and every call is cut to the time left (at
  least 1 s), so the switch ends a few seconds after 120 s at most, inside devd's 150 s timeout. While it runs, a typed
  message or an end of the session is refused (`switch-in-progress`). Every error of this route is
  `{error, code, accountId}`: `accountId` is the account the session's `session.json` records when the error is
  answered. A failure before the relaunch names the old account; one after it (the pane runs on the new account)
  names the new one. devd records the session's account from it. It is absent when the listener has no record of the
  session; when the record cannot be read, the error message says so.

For `srv`, the listener dials devd's `/api/sessions/<id>/ssh-agent` for each Mac session's socket
(`~/.devbox/sessions/<id>/ssh-agent.sock`) and relays ssh-agent bytes; no key reaches the Mac.

Errors are `{error, code}` (plus `accountId` on `switch-account`, see above): 400 `bad-request`, 404 `no-session` / `no-profile`, 409
`transcript-ambiguous` / `exists`, 413 `too-large`, 415 `bad-content-type`, 500 `fs-failed` /
`session-unreadable` (the Mac's disk or the session's own files could not be read or written), 502 `probe-failed`
(the probe failed or timed out; for a type, whether the text reached the terminal is unknown).

## SMB automount

`install.ts` also installs the LaunchAgent `cz.devbox.smbmount` (`install/mount-devbox.sh`).
It mounts `smb://root@<tailnet-ip>/dev` at `/Volumes/dev` at login, every 5 minutes and on
network changes. It needs the password in the login keychain — see
[docs/mac.md](../docs/mac.md#4-finder-mount-smb-optional). Log: `/tmp/devbox-smbmount.log`.

## Trust

The listener fully trusts whoever holds the token (devd). `open` can launch workspace content
(`.command`, `.app`), so workspaces are treated as trusted. Access is limited to the tailnet.
