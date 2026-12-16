# Mac client

The Mac side has three parts: the `dev` CLI, the **listener** (runs `open`, `preview` and
notifications coming from devd), and optional extras: a Finder mount over SMB, clipboard
paste and Warp integration. The server must already be running ([install.md](install.md)).

## 1. Prerequisites

```sh
brew install bun gh jq
brew install --cask tailscale
xcode-select --install        # swiftc builds the notifier app; without it notifications fall back to osascript
brew install --cask warp      # optional: notification click focuses the right Warp tab
```

Log in to Tailscale with the same tailnet as the server and check that it is online:
`tailscale status`.

## 2. The `dev` CLI

```sh
git clone https://github.com/bohous04/devbox ~/devbox && cd ~/devbox && bun install
mkdir -p ~/.local/bin && ln -s "$PWD/cli/src/main.ts" ~/.local/bin/dev    # ~/.local/bin must be on PATH
mkdir -p ~/.config/devbox-cli
cat > ~/.config/devbox-cli/config.json <<'EOF'
{ "devdUrl": "http://<vps-tailnet-ip>:4300", "sshHost": "<vps-ssh-host>" }
EOF
```

`sshHost` is an entry from `~/.ssh/config`. Attaching to a session goes over SSH + `docker
exec` + tmux. Without `sshHost` the CLI runs in local mode (`docker exec` on this machine).
Over the tailnet, Tailscale SSH works without a key (`ssh root@<vps-tailnet-ip>`).

Zsh completions:

```sh
fpath=(~/devbox/cli/completions $fpath)
autoload -Uz compinit && compinit
```

Common commands (`dev --help` lists all of them):

| Command | What it does |
|---|---|
| `dev` | pick a running session (preview, attach, stop) or start a new one |
| `dev <project>/<repo>` | attach to a running session, or start another one on the same repo (on a chat session: a shell, see below) |
| `dev --agent codex <target>` | start with a given agent (`claude`, `claude-gemini`, `claude-openrouter`, `codex`, `grok`) |
| `dev ls` / `dev ports [target]` | overview / port mapping |
| `dev stop <target>` / `dev end <target>` | stop the container / end the session |
| `dev important <target> on` | loud phone alert for this session |
| `dev switch <target>` | move the session to a fresher account and resume the same conversation |
| `dev doctor` | check the whole setup |
| `dev backup [file]` / `dev restore <file>` | download / restore volumes, secrets and the database |

**Chat sessions.** When the default runtime is chat (see [Runtimes](../README.md#runtimes)),
`dev <repo>` creates a chat session. The CLI never names a runtime, so it follows the setting.
It attaches a shell in the container (the tmux window `main`) and prints a line first:

```
Chat session: devbox://thread/<id>  <dashboard-url>/#/s/<id>
```

Click the first link to open the thread in the Mac app (below), or the second for the
dashboard. Changing agent or account is done in the thread, so the exit menu hides those
options for chat sessions. If devd started the session in another runtime than the default,
the CLI prints the notice first. `dev ls` is unchanged.

## 3. Listener and notifications

The listener is a small HTTP server on the Mac. It is reachable only over the tailnet and
authenticated with a shared token.

1. Generate a token and put it in the server secrets as `listenerToken`
   (`/etc/devd/secrets.json`, or the vault).
2. Write the listener config (`host` is **this Mac's** tailnet IP):

   ```sh
   mkdir -p ~/.config/devbox-listener
   cat > ~/.config/devbox-listener/config.json <<EOF
   { "token": "<listenerToken>", "host": "$(tailscale ip -4)",
     "dashboardUrl": "https://dev.example.com",
     "mappings": [{ "from": "/srv/dev", "to": "/Volumes/dev" }] }
   EOF
   chmod 600 ~/.config/devbox-listener/config.json
   ```

   `mappings` translate server paths to the SMB mount, so `open <file>` in a container opens
   the right file on the Mac. `dashboardUrl` is optional and is used for links in
   notifications.
3. Install and load the LaunchAgents. This also builds and authorizes
   `~/Applications/Devbox Notifier.app`:

   ```sh
   bun listener/install.ts
   launchctl load ~/Library/LaunchAgents/cz.devbox.listener.plist
   ```

4. Point devd at the listener: set `LISTENER_URL=http://<mac-tailnet-ip>:7777` and re-run
   `setup.sh`, or edit `DEVD_LISTENER_URL` in `/etc/systemd/system/devd.service`, then
   `systemctl daemon-reload && systemctl restart devd`. `daemon-reload` is required — a plain
   restart keeps the old environment. When the Mac's tailnet IP changes, repeat this step.

Check: `curl http://$(tailscale ip -4):7777/health`. Log: `/tmp/devbox-listener.log`.

The listener trusts whoever holds the token, i.e. devd. `open` can launch workspace content
(`.command`, `.app`), so treat workspaces as trusted code.

### Mac app (chat)

`ios/DevboxMac` is a native app for chat sessions: the Inbox and a thread side by side, a
Terminal tab, a menu bar count and launch at login. It handles `devbox://thread/<id>` links,
and the listener opens a chat notification's thread in it (in the dashboard when the app is not
installed). Windows are restored after a quit or restart. Like the iOS app it is not
distributed: build and sign it yourself with your own developer team.

The app stores its connection in the data protection keychain, which needs a team-signed build with a
provisioning profile. Pass the team, your bundle id and a local entitlements copy with a keychain group on the
command line, so nothing team-specific is committed:

```sh
brew install xcodegen
cp ios/DevboxMac/DevboxMac.entitlements /tmp/DevboxMac.local.entitlements
/usr/libexec/PlistBuddy -c 'Add :keychain-access-groups array' \
  -c 'Add :keychain-access-groups:0 string $(AppIdentifierPrefix)<your.bundle.id>' /tmp/DevboxMac.local.entitlements
cd ios && xcodegen generate
xcodebuild -project DevboxApp.xcodeproj -scheme DevboxMac -configuration Release -destination 'platform=macOS' \
  -skipPackagePluginValidation -allowProvisioningUpdates \
  DEVELOPMENT_TEAM=<team-id> PRODUCT_BUNDLE_IDENTIFIER=<your.bundle.id> CODE_SIGN_STYLE=Automatic \
  CODE_SIGN_ENTITLEMENTS=/tmp/DevboxMac.local.entitlements build
```

`-allowProvisioningUpdates` needs an Apple account in Xcode, or an App Store Connect API key
(`-authenticationKeyPath`, `-authenticationKeyID`, `-authenticationKeyIssuerID`); the Mac must be registered as a
device in the team. For the plain-HTTP tailnet URL, put devd's tailnet IP in place of the placeholder
`100.64.0.10` under the DevboxMac `NSAppTransportSecurity` in `project.yml` before generating (a local edit, as for
iOS), or use the Cloudflare Access path.

Copy the built app to `/Applications`, open it and fill in the connection in its settings, the same as in the iOS app
([ios.md](ios.md#connect)).

## 4. Finder mount (SMB, optional)

Needs the `samba` feature on the server and `smbpasswd -a root` there. Store the password in
the login keychain under the server's **IP**. NetAuthAgent does not match a hostname, and
would prompt every time:

```sh
security add-internet-password -a root -s <vps-tailnet-ip> -r "smb " -l "devbox SMB" \
  -D "network password" -w '<smb-password>' -T /System/Library/CoreServices/NetAuthAgent.app -U
launchctl load ~/Library/LaunchAgents/cz.devbox.smbmount.plist
```

The agent mounts `smb://root@<ip>/dev` at `/Volumes/dev` at login, every minute and on
network changes. It mounts through a small NetFS helper (compiled with `swiftc` on first use into
`~/Library/Caches/devbox-smbmount/`) with the UI turned off, so a failed mount on a flaky network
shows no dialog. After a failure it backs off for 2, 4, 8 and at most 15 minutes. It takes the IP from `DEVBOX_SMB_HOST` or from `devdUrl` in the CLI config.
Force a mount with `launchctl kickstart "gui/$(id -u)/cz.devbox.smbmount"`. Log:
`/tmp/devbox-smbmount.log`.

## 5. Clipboard paste (optional)

Ctrl+V in Claude Code pastes images from the Mac clipboard out of the box: the `xclip` shim
in the image asks devd, and devd asks the listener. For ⌘V and files, install Hammerspoon
and load the bundled config:

```sh
brew install --cask hammerspoon
echo 'dofile(os.getenv("HOME") .. "/devbox/infra/hammerspoon-devbox.lua")' >> ~/.hammerspoon/init.lua
```

Grant Accessibility and enable Launch at login. ⌘⇧V stages the file in the shared `/inbox`
and types its container path.

## 6. Warp integration (optional)

Hooks in the image send Warp's `cli-agent` status sequences, so each tab shows the agent's
state (working, waiting, done) even though the agent runs remotely in tmux. If Warp keeps
jumping to a tab when its agent finishes, turn off the "focus tab when agent finishes"
option in Warp's settings. The badge stays.

**Restoring panes after a Warp or macOS update.** With Warp's own session restoration turned
on (Settings → Features → *Restore windows, tabs, and panes on startup*), devbox can reconnect
each restored pane to its exact session:

```sh
bun cli/install-recovery.ts     # adds one zsh hook, keeps your .zshrc
dev recover --snapshot          # record the panes that are open right now
```

After the next Warp start, recorded panes reconnect by themselves; new tabs stay plain shells.
`dev resume` reconnects the current pane, `dev recover` lists the records and
`dev recover --tabs` reopens missing ones in a new window. Records live in
`~/.config/devbox-cli/terminals/` (0600) and hold only connection metadata.

## 7. SSH approvals

Agents never receive private keys. An agent runs `srv "<key title>" --why "<reason>"
user@host`, and you approve it on the Mac (dialog), in the iOS app or in the dashboard
(`/ssh-approvals`). devd then loads the key into a per-session ssh-agent on the host and
exposes only its socket to the container. A request expires after 90 s. An approval can carry
a 60-minute grant, which you can revoke in the dashboard.

The approve/deny routes accept requests only from loopback and the tailnet, so a container
cannot approve its own request. If your dashboard comes through a Cloudflare tunnel from
another address and gets 403, add that address to `DEVD_APPROVAL_ALLOW` (see
[configuration.md](configuration.md)). `DEVD_SSH_APPROVAL=off` disables the gate as a
break-glass. The dashboard then shows a red banner.

**Mac sessions.** A request from a Mac session is approved in the Mac dialog, on the iPhone or in
the dashboard. The Mac app's Approve button, and any approve call from the Mac's own addresses
(the IP in `DEVD_LISTENER_URL` plus `DEVD_MAC_ADDRS`), get 403 `mac-self-approval`. A dashboard
opened on the Mac over the tailnet counts as the Mac; over the Cloudflare tunnel it does not.
Scope grants do not cover Mac sessions: every Mac `srv` without its own live grant asks.

Deploy requirement: `DEVD_LISTENER_URL` must carry an IP, or `DEVD_MAC_ADDRS` must be set. It
takes single IP addresses, comma-separated; a CIDR range is not accepted. devd cannot tell the
Mac's address in two cases: `DEVD_LISTENER_URL` holds a hostname and `DEVD_MAC_ADDRS` is unset, or
a `DEVD_MAC_ADDRS` entry is not a valid IP address (any invalid entry spoils the whole list). It
then fails closed: a Mac session's requests are refused from every address, the iPhone and the
dashboard included. SSH requests can still be approved in the Mac dialog; operations and
production SQL have no Mac dialog, so they cannot be approved at all until the address is
configured. devd logs a warning at startup in that case.

The guard stops accidental self-approval, not a determined agent: the Mac is trusted and treated
as single-owner. For example, `srv` passes the session secret to curl as a header on its command
line, which other local users of the Mac can see in `ps` while curl runs.

## 8. Mac sessions

devd can run a Claude Code or Codex session in tmux on this Mac instead of in a container on
the VPS. The listener does the Mac side: it creates the worktree and branch, checks the account
profile, writes the session's settings and starts the agent.

**On the server**, set `DEVD_MAC_URL` in devd's environment: the URL at which agents on the Mac
reach devd over the tailnet (hooks, OTEL), e.g. `http://<vps-tailnet-ip>:4300`. Without it Mac
sessions are off.

**MCP servers.** A Mac session gets the vault's MCP servers on the agent's command line, except
those whose command or an argument is a container path (under `/opt`, `/home/dev` or
`/workspace`): they cannot start on the Mac, so they are left out and logged on the session as
`mac-mcp-container-only`.

**Listener config.** The `mac` block of `~/.config/devbox-listener/config.json` is optional; every
key has a default and every path must be absolute:

| Key | Default |
|---|---|
| `projectRoots` | `["~/My-Repositories"]` (top-level git repos only, dot-folders skipped) |
| `worktreeRoot` | `~/My-Repositories/.devbox-worktrees` |
| `sessionsDir` | `~/.devbox/sessions` (one `<id>/` per session, mode 0700, removed on end) |
| `claudePoolDir` | `~/.claude-pool/accounts` |
| `claudeProjectsDir` | `~/.claude/projects` (the one transcripts folder every Claude pool profile's `projects` links to) |
| `codexPoolDir` | `~/.codex-pool/accounts` |
| `tmuxBin`, `claudeBin`, `codexBin` | `/opt/homebrew/bin/tmux`, `…/claude`, `…/codex` |
| `gitBin`, `pythonBin` | `/usr/bin/git`, `/usr/bin/python3` |
| `psBin`, `lsofBin` | `/bin/ps`, `/usr/sbin/lsof` |
| `tmuxSocket` | `devbox` |
| `claudeSettingsBase` | `~/.claude/settings.json` (the session settings start from it, without its hooks) |
| `disabledPlugins` | `["warp@claude-code-warp"]`; add every plugin whose MCP servers read secrets from a wrapper (the vault MCP config replaces them) |
| `sessionPath` | unset: the PATH of a `zsh -l` login shell, read at each start |

`jq` and `curl` must be on that PATH (macOS has both in `/usr/bin`): the devd hooks need them
and stay silent without them. `bun listener/install.ts` lists any missing tool.

**One Mac login per pool account.** Account ids come from the dashboard Accounts page. A session
on an account that has no profile here is refused with the account named.

- Claude:

      mkdir -p ~/.claude-pool/accounts/<id>
      CLAUDE_CONFIG_DIR=~/.claude-pool/accounts/<id> claude    # then /login

  Then link `CLAUDE.md`, `rules`, `skills`, `plugins`, `agents` and `commands` from `~/.claude`
  into the profile (`ln -s ~/.claude/CLAUDE.md ~/.claude-pool/accounts/<id>/`, …). Do **not**
  link `settings.json`: each session gets its own settings with the devd hooks. Claude keeps the
  login in the Keychain, so the listener can only check that the profile folder exists. A folder
  that was never logged in starts the session at Claude's login prompt; it never runs on another
  account.

  Each Claude start, and each account switch onto a profile, marks the repo trusted in that profile's
  `.claude.json` (`projects.<repo>.hasTrustDialogAccepted`), so Claude does not wait at "do you trust this folder?"
  in the Terminal tab. A `.claude.json` that is unreadable, holds a `null` there, or is a link that does not resolve,
  and a profile with a legacy `.config.json` (which Claude reads instead), refuse with `profile-unreadable`; nothing
  is replaced.

  The first Claude start on a profile links its `projects` to `claudeProjectsDir` (creating
  that folder), so a conversation stays readable after an account switch. A profile that already
  has its own `projects` folder, or a link elsewhere, is refused with `profile-projects`; the
  listener never moves anything. Move what the folder holds into `claudeProjectsDir`, remove it,
  then `ln -s <claudeProjectsDir> ~/.claude-pool/accounts/<id>/projects`.
- Codex:

      CODEX_HOME=~/.codex-pool/accounts/<id> codex login

  Then link `AGENTS.md`, `skills` and `plugins` from `~/.codex`, but not `config.toml`. The
  default Codex account id is `default`. A profile without a non-empty `auth.json` is refused.
  Each start writes the devd hooks into the profile's `hooks.json`.

  Each Codex start, a continue or handoff too, marks the repo trusted in the profile's `config.toml`
  (`[projects."<repo>"]` with `trust_level = "trusted"`, keyed by the main repo root also when the session runs in a
  linked worktree), so Codex does not wait at "do you trust the contents of this directory?" in the Terminal tab. The
  listener has no TOML writer: it appends the table, or adds the line right under an existing `[projects."<repo>"]`
  header (a trailing `# comment` is fine), and keeps the rest of the file byte for byte, CRLF line ends included. An
  entry that already has a `trust_level`, `"untrusted"` too, is left as it is: Codex asks only when there is none. A
  `config.toml` that does not parse, whose `projects` is not a table, that is a link that does not resolve, or that
  the mark cannot be added to safely (an inline `projects = {…}`, or an entry for the repo whose header is not written
  `[projects."<path>"]`) refuses with `profile-unreadable`; nothing is replaced. A linked `config.toml` is written
  through the link.

**Session id length.** The session's ssh-agent socket path (`<sessionsDir>/<id>/ssh-agent.sock`) must fit macOS's 103-byte limit, so a very long project or repository name (an id over about 55 bytes with the default `sessionsDir`) refuses the start with `socket-path-too-long`: use a shorter name.

**tmux.** Sessions run on their own tmux socket, apart from your own tmux:
`tmux -L devbox ls` lists them, `tmux -L devbox attach -t <id>` attaches. When the agent exits,
the pane stays open as a login shell.

### Chat, images and paste

- The Chat tab works for Mac sessions on every client (the Mac app, the iPhone, the dashboard).
- Images attached in the composer are stored under `~/.devbox/sessions/<id>/inbox/` on the Mac and
  removed when the session ends; the agent is sent that path.
- In the Mac app's Terminal tab, after "Take control", Ctrl+V pastes a screenshot into the agent
  (Claude Code reads the pasteboard itself). The app also sends Cmd+V as Ctrl+V when the pasteboard
  holds only an image. This works when the app runs on the same Mac as the session, because the
  agent reads that Mac's pasteboard; text still pastes as usual, and VPS sessions are unchanged.
- Codex: not verified that Codex attaches an image on Ctrl+V; check it before relying on it.
- The dashboard terminal's file upload stays unavailable for Mac sessions.

### srv and SSH approvals

`srv` works in Mac sessions. The key stays on the VPS; only ssh-agent protocol bytes cross the
tailnet, relayed by the listener. The session's socket is `$SRV_AGENT_SOCK`
(`~/.devbox/sessions/<id>/ssh-agent.sock`). `SSH_AUTH_SOCK` stays yours, so git over SSH is
unchanged. For plain `ssh` after a grant: `SSH_AUTH_SOCK=$SRV_AGENT_SOCK ssh -o IdentityAgent=SSH_AUTH_SOCK ...`
(the `-o` matters when `~/.ssh/config` sets `IdentityAgent`, e.g. to 1Password: that setting beats `SSH_AUTH_SOCK`).

The session's `srv` comes from the listener's `session-bin` on the session's PATH. A `srv` alias
or function in your shell config would shadow it; check with `type srv`. Sessions started before
this release have no `srv` (and no socket): start a new one. Production DB access is not
available for Mac sessions (409 `mac-session`). Approvals: see [section 7](#7-ssh-approvals).

**Switching accounts.** "Switch account" on a Mac Claude session restarts Claude in the same
pane on the other account's profile and resumes the same conversation; the Chat tab keeps its
history. It is refused:

- while Claude is working or waiting on a question (switch once it is idle);
- when the target account has no profile on this Mac (see the pool setup above);
- when the session has not had a turn yet, since there is no conversation to resume (a switch
  to the account the session is already on says so first);
- when the vault is locked, because the relaunched agent takes its MCP servers from it. After
  a devd restart, unlock first.

A Mac Codex session has no account switch.

**Continuing an ended session.** "Continue" on a Settled Mac session starts a new session on
this Mac:

- on the session's own branch when it is still at the commit the session ended on; when a later
  session has taken the branch name, on the new session's own branch, `session/<worktree name>`
  (`<repo>-<n>`, `<repo>-<project>-<n>` when that name is taken, `<repo>-mac-<n>` for
  a local folder), cut from the set-aside copy at that commit;
- in the session's kept worktree when there is one, so its uncommitted files are there; commits
  made there by hand since the end are kept;
- with `--resume` when the conversation is still on this Mac, otherwise as a handoff whose
  first message names the transcript file.

Continuing in the other agent (Claude to Codex or back) is always a handoff. So is a Codex
conversation that ran in another account than the one the new session gets: the handoff names
both accounts. Mac sessions ended before this release recorded no commit and cannot be continued
on their branch: Continue is still shown for them and refuses with the reason.

Continue is refused, with nothing started, when:

- the session's branch is not a session branch (`session/...`);
- the branch has moved since the end or is gone, and no set-aside copy is at the commit the
  session ended on (`branch-gone`);
- the branch is at that commit but is checked out in another worktree (`branch-in-use`), or a
  folder of the worktree's name is already there (`worktree-exists`);
- the kept worktree is gone, no longer a worktree of the repo, on another branch, or at a commit
  that does not follow the one the session ended on (`kept-worktree-changed`, naming both
  commits);
- a running session already took the kept worktree over (end that session first).

## Where things live on the Mac

| Thing | In the repo | On the Mac |
|---|---|---|
| `dev` CLI | `cli/` | `~/.local/bin/dev`, `~/.config/devbox-cli/config.json` |
| listener | `listener/src/` | LaunchAgent `cz.devbox.listener`, `/tmp/devbox-listener.log` |
| notifier app | `listener/notifier/` | `~/Applications/Devbox Notifier.app` |
| SMB automount | `listener/install/mount-devbox.sh` | LaunchAgent `cz.devbox.smbmount`, `/tmp/devbox-smbmount.log` |
| Warp recovery | `cli/install-recovery.ts` | `~/.config/devbox-cli/terminals/` |
| Mac sessions | `listener/src/macSessions.ts` | `~/.devbox/sessions/<id>/`, worktrees in `~/My-Repositories/.devbox-worktrees/`, `tmux -L devbox` |
