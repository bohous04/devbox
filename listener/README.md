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

A start with `continue: {branch, head, adoptWorktree, resume | handoff}` continues an ended session on its branch,
at the commit it ended on (`head`, 40- or 64-hex), with no fetch; `base` in the answer is the commit it continues on
and `continued` says where it runs (the first that applies):

- `kept-worktree` (`adoptWorktree`): the ended session's kept worktree `<worktreeRoot>/<name>` (`name` is the branch
  without `session/`), taken over in place with its uncommitted files. Its HEAD is `head`, or a later commit on top
  of it (the owner committed there by hand; `base` is then that commit). One that is gone, no longer a worktree of
  the repo, on another branch, or at a commit that does not follow `head` (both named) is refused 409
  `kept-worktree-changed`.
- `branch`: the branch is still at `head`, checked out nowhere, and `<worktreeRoot>/<name>` is free: a new worktree of
  that name on it.
- `set-aside-copy`: a later session of the same number took the branch name and set the ended branch aside as
  `ended/<branch>-<stamp>`; a copy at `head` is continued on the request's own branch and worktree (a branch of that
  name is set aside first, as in any start, and reported as `archivedBranch`).

Otherwise 409 `branch-gone`, or `branch-in-use` / `worktree-exists` when the branch is at `head` but cannot be taken.
`resume` (a conversation id) starts `claude … --resume <id>` or `codex resume <id> --cd <worktree> …`, with no prompt.
`handoff` (the ended transcript, at most 16 MiB, else 413 `too-large`) is written to
`~/.devbox/sessions/<id>/ended-transcript.md`, and the prompt's `{{ended-transcript}}` (exactly once) becomes its
path. A failed continue never deletes the ended branch or an `ended/` copy and never removes a kept worktree: it
removes only what it made.

`POST /conversations/check` (`{agent: "claude", conversationId}` or `{agent: "codex", accountId, conversationId}`)
answers `{found: true}` or `{found: false, reason}`: whether a resume on this Mac finds the conversation. Claude's is
looked up under `claudeProjectsDir` (one transcript in one project folder), Codex's only in that account's home under
`codexPoolDir` (`sessions/YYYY/MM/DD/rollout-*-<id>.jsonl`, a regular file in real folders, exactly one).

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
