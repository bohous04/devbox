# Orca projects

Runs [Orca](https://github.com/stablyai/orca) next to devbox: one isolated Orca server per project, driven
from Orca's phone and desktop apps. devd keeps the vault, approvals, production access and deploys.

Each project has three containers on a network of its own:

| Container | What it does |
|---|---|
| `orca-NAME-net` | owns the network and the published ports |
| `orca-NAME` | Orca and the agents: no capabilities, read-only system, up to 20 GB |
| `orca-NAME-docker` | rootless Docker, up to 12 GB; its ports are on the agents' `localhost` |

Agents reach the internet but neither the host nor private networks (`isolate()`).

## Dispatcher and workers

`orca-project dispatcher NAME` adds the folder project `dispatcher` with the rules from `dispatcher.md`. The
chat there, or a bot (see below), splits the owner's messages into tasks and
starts an agent for each. It keeps running tasks, open questions and decisions in `state.md` there. Claude
gets that file at the start of a chat and after each summary of a long one, which `dispatcher-settings.json`
makes happen at 150,000 tokens, so a chat can go on for good and a new one knows the same. The agents run in
**workers**: further Orca servers of the same project, one per repository and one more when two big tasks
would touch each other's files.

- A worker (`NAME-w1`, …) has its own home, Docker, disks and limits. With its project it shares the network,
  the gate to production and the agents' logins, so treat a project and its workers as one zone of trust.
- The logins of Claude and Codex are in `/var/lib/orca-NAME/data/logins`, mounted into the project and its
  workers. Copies would log each other out, because refresh tokens rotate. In a worker `~/.codex/auth.json` links there, and `CODEX_HOME`
  stays `~/.codex`: with any other, Orca runs Codex chats on a copy. A worker's own `auth.json` is left alone and reported. A worker uses the accounts that were
  selected when it started. When the area moves to another one, by hand or by Orca's "Switch accounts automatically", `orca-project check`
  starts the worker again with the new one (about ten seconds, files and chats stay) once it rests: its agents are done for two minutes, one that
  stopped on a limit too, and neither git nor a container runs in it. Of containers the owner is told once, because a forgotten database would hold the
  worker back for good. Nothing else counts as work: a command in a plain terminal or a process that an agent left running on its own is stopped, as by `sleep`.
  Not within ten minutes of its last start, while a worker of the area is being made or woken, from 1:55 to 5:00, or during a night shift. After a failure the
  old containers may be gone; then systemd starts the worker again. An agent that stopped on a limit goes on with the new account after the next
  message. Without one Orca continues it by itself at the time when the old account's limit resets (its setting "continue after usage limit", on by default); it keeps that
  plan in the chat, so starting again does not lose it. By hand: put the worker to sleep and wake it.
- The dispatcher has no access to the host's Docker. `worker-docker new|list|sleep|wake|remove` sends one line
  to `orca-requests@NAME.service`, which knows only workers of that project. At most 3 are awake and a new one
  needs 16 GB of free memory.
- `remove` refuses while a repository in the worker has uncommitted, stashed or unpushed work. Then it stops the
  worker and archives its home and `/tmp` into `BACKUP_DIR/removed` for 30 days, without `node_modules`, caches and
  the worker's Docker volumes. Its conversations stay in `BACKUP_DIR/transcripts`.
- A worker that sleeps keeps its disks. A project can have 6 workers in all, and a new one needs 60 GB of disk
  more than it may use itself (120 GB by default) that is free even if all existing ones fill up.

### Areas

One project per area of work keeps, say, company and personal code apart. `/etc/orca-areas` says what an area is:

| File | Meaning |
|---|---|
| `NAME.repos` | one repository URL per line, or `https://HOST/OWNER/*` for all repositories of an owner, new ones too, except those named in another area's file (a line there that is not an address, a comment too, closes the whole owner until it is fixed); the host opens workers only for these and the dispatcher knows them |
| `NAME.md` | more rules for its dispatcher |
| `NAME.git-credentials` | logins to other git servers for this area and its workers, mode 600; per line `http(s)://USER:TOKEN@HOST[:PORT]` with the same scheme as the repository, special characters percent-encoded |
| `NAME.gitconfig` | `user.name` and `user.email` for commits of this area and its workers; without the file they get root's global ones |
| `NAME.hosts` | addresses on private networks it and its workers may connect to, `IP:PORT` per line; apply with `orca-project isolate NAME` |
| `NAME.egress` | for an area that reads private data: the fixed address of a gate container in the network `orca-NAME`. TCP 443 goes to the gate, which passes on the TLS names it knows; everything else out is dropped, and the gate also answers DNS, because Docker would resolve names from the host. You run the gate; without it the area reaches nothing. Create the network with a `--subnet` first; apply with `systemctl restart orca@NAME` |
| `NAME.mcp` | names of MCP servers for this area and its workers, on top of `MCP_SERVERS` |
| `NAME.closed` | an empty file for an area that must not reach the rest of your work: it gets no `GH_HOSTS`, `MCP_SERVERS`, `MCP_DIR`, `PLUGINS` or entry in devd's gate, and without `NAME.repos` it opens no repository. Give it a token for its own repository in `NAME.git-credentials` and set `NAME.gitconfig`. Make it before `orca-project create`, which already copies the logins; what an area has got it keeps. `create` also notes it as `CLOSED=1` in `/var/lib/orca-NAME/config`, so the area stays closed when this file is lost; to open it remove both |
| `NAME.plugins` | the plugins of a closed area, `plugin@marketplace`, instead of `PLUGINS` |
| `NAME.managed/` | a folder that the area and its workers get read-only as `/opt/orca-area`. Its `settings.json` is a [managed setting](https://code.claude.com/docs/en/managed-settings) of every Claude there, so hooks and limits in it cannot be changed from inside; it does not bind Codex. Noted as `MANAGED=1` in the config: the area does not start when the folder is missing, uid 1000 cannot read a file in it, or `settings.json` is empty or not a JSON object. Claude Code would skip such a file. Apply with `systemctl restart orca@NAME` |

Run `orca-project dispatcher NAME` after changing the first two and `orca-project login` for the project
and each awake worker after changing the others; to take access away, revoke the token on its server. Without
`NAME.repos` any repository is allowed. For big repositories give the project a bigger home, `orca-project create NAME 150`;
its workers get the same. The list limits workers, not the GitHub login: that one opens whatever the account can.

### A bot as the dispatcher

Who the dispatcher is, only `orca-dispatcher` decides. devd, the night shift and scripts in the area (`~/dispatcher/orca-dispatcher`),
such as `~/bot-files/predej` with which its bots report findings, use this one file. With a bot's id in `~/dispatcher/bot` it is that bot's main chat, once a new one was started after the change; without the file it is the only
open chat in the project `dispatcher`. Two open chats there, an unknown bot or an Orca that does not answer are an error, and
nothing is sent.

Orca gives every bot a folder of its own, `~/.orca/bots/…`. A project chosen in the bot's settings adds only skills, secrets and MCP servers,
it does not move the bot's chats there. `orca-project dispatcher NAME BOT` therefore puts the same rules and the same hook into the bot's folder.
The notebook stays in `~/dispatcher`. A bot can be created only by the owner, in the app.

Nobody has tried this with a real bot yet. Before the first change, try one that only looks: the owner creates a bot for it, `bot-trial prepare NAME BOT`
puts harmless rules and a hook into its folder, the owner has it use the tools, start one worker and summarize the chat with `/compact`, and
`bot-trial check NAME BOT` reads from Orca and the transcript what worked. The dispatcher goes on meanwhile.

The change, at a time when the old chat is idle and no night shift runs. The running devd and `/usr/local/lib/orca-project` must already
have `orca-dispatcher`, and so must any other program that sends messages to dispatchers; an older one keeps writing to the old chat.

1. The owner creates the bot: agent Claude, full access, in its settings under Tools the host's MCP servers on. No project, no automations.
2. The old chat writes everything that runs or waits into `state.md`. Note the run from `orca-ide orchestration run-list`.
3. `orca-project dispatcher NAME BOT`. Messages are refused from now on, none goes to a chat without the rules.
4. The owner starts a new chat with the bot, which makes it the dispatcher, and writes: "Take the work over:
   `orca-ide orchestration run-use --id RUN`, then compare `worker-list` with `state.md` and tell me what runs." Workers keep running,
   and from `run-use` on their reports go to the bot.
5. The owner closes the old chat. Until the bot holds the run, the old chat still gets the workers' reports.

Back: `orca-project dispatcher NAME chat`, pause the bot, open a chat in the project `dispatcher`, and take the run over there the same way.
The bot gets its old `SOUL.md` back; the notebook does not move.

### Night shift

An area with `/etc/orca-areas/NAME.night` works at night on ideas the owner gave its dispatcher in the evening. The dispatcher
keeps them as files in `~/dispatcher/night`; `night-shift.ts` on the host hands them over one after another.

- 22:00-2:00 and 5:00-7:00 Prague time, one task at a time per area, at most four a night and 90 minutes each. 2:00-5:00 belongs to
  backups and updates: from 1:55 the host stops all workers of the area at every tick and refuses to start or wake one until 5:00.
  Whether the server is free is asked of `night-window` (`infra/night`); without it nothing runs.
- Nothing starts when the weekly limit is used faster than the week passes, when the five-hour window would be needed in the
  morning (over 30 %, if it lasts past 7:00), or when somebody works in the area. A running task ends at 3 % over the week or at 45 % of
  such a window. Readings over 20 minutes old do not count; without one nothing starts, and what runs ends after two missing in a row. Every Claude account that
  the area or an awake worker uses must have room, and the report names the worker whose account has none; Codex is not watched.
- While the shift runs, devd refuses every request of the area but reading. The lock lies in `/run` and in `/var/lib/orca-night`, so
  neither a restart of the server nor an agent can lift it. SSH access that the owner granted for longer stays, but the closed network below lets no SSH connection out.
- **The network** is closed from the first task until 7:00, above all to GitHub, because the area's login there is usually the owner's and GitHub
  cannot limit a login to some branches. `orca-project night-net NAME off` refuses every connection that the area or its workers open, also
  those open since the day, such as a tunnel to a server. Only TLS to the names in `NIGHT_NAMES` (the models, npm, Docker Hub) passes, through a gate
  (`orca-NAME-gate`, nginx in a second network); `reach HOST` in `NAME.night` adds a name. Never add one that fetches or forwards for others, or that shares a proxy or a CDN with other sites: the gate sees only the name, and Google and Fastly (fonts, PyPI) then serve whatever site the request inside asks for.
  The login is taken from everybody who is awake, but the network is the lock: a process may know the login by heart. The shift asks
  from inside whether it holds, before the first task and at every tick; when it does not, nothing starts or the workers stop. Other MCP
  servers and web pages do not answer at night. The host brings the branches of GitHub into the clones.
- **The agent commits, the host sends.** When a task ends, the host takes the branch `night/…` from the worker as a bundle
  into its own bare copy in `/var/lib/orca-night/repos` (`night-git.ts`; nothing from a repository runs there, every command has a container without rights). It refuses commits
  under another name than the area's, lines about co-authors or tools, any change in `.github` and what `gitleaks` finds by its own rules in the new commits and their messages; the agent may put that right once.
  At 7:00 it sends exactly that commit to one new branch, never with force, and opens a draft pull request (where the plan has no drafts
  for private repositories, a usual one with `[Koncept]` in the title). Merging stays with the owner.
- Not sent is work for a public repository, one where Coolify builds previews, where a webhook or another service would act on the branch, or where
  a workflow that it starts uses secrets, can write, has an environment or runs on an own machine (`push-deploys.ts`). What cannot be found out counts as yes. Such work stays in
  the worker and the report says why. `night-shift.ts check NAME` prints it for each repository that `NAME.repos` names.
- A login to a git server other than GitHub counts as a way to deploy, so such an area starts only with `harmless HOST` in `NAME.night`, which does
  not overrule Coolify. An area with a gate of its own (`NAME.egress`) cannot have a night shift.
- The login returns at 7:00. If the shift does not get to it, as on a server that was down, `orca-project check` gives it back within a minute after 8:00,
  tries again after a failure and reports it. A restart at night changes nothing: the rules are made before the containers start.
- What this does not stop: an agent that gave the login away in the daytime, a service behind an allowed name that acts on GitHub with a login it is given (a model's API can
  call MCP servers, cloud agents have access of their own), and the login carried out to somebody's own server in looked up names or a published package, from where it can be used.
  Only an area that never holds the owner's login would close these.
- In the morning the workers stop, the dispatcher sends the requests whose proofs are ready, and one report goes to the Hub's
  inbox. An answer to it is the first task of the next night.
- `orca-project night-stop NAME` ends one night and opens devd and the network again. The dispatcher's `worker-docker night-stop` only ends it. Deleting `NAME.night` turns it off for good; a shift that runs then ends at the next tick, and devd opens at 7:00 or with `night-stop`.

Turning it on, once per server: a devd that knows the night (`/api/orca-night`), `bun` in `/usr/local/bin`, `night-window` in `/usr/local/sbin`, `/etc/orca-night.env` (mode 600) with
`HUB_URL` and `HUB_TOKEN` of an inbox source that may send reports (without the file there is no report), and
`systemctl enable --now orca-night.timer`; install.sh does not enable it. Per area: `touch /etc/orca-areas/NAME.night`, or write
`private` into it when nothing about its work may reach the Hub, then `orca-project dispatcher NAME`. `bun /usr/local/lib/orca-project/night-shift.ts status`
shows the last night. Bots of the area stay awake, but at night they get no further than its agents, and a service of the host other than `worker-docker` (a socket in
`/run/orca-requests/NAME`) must answer every request with "night shift" while `/var/lib/orca-night/NAME.cut` exists and does not say `back`. It has to look after it has read the request. No night begins when one does not. A bot that watches websites must therefore skip the night, or it takes all of them for down; it can tell by that answer.
Do not open the websites with `reach`: behind the same proxy is the panel of Coolify. Not for an area whose bot has to change things at night, nor for the assistant's or the surplus bot's.

## Production access

The only way to devd is a set of unix sockets of the project's own, mounted read-only from
`/run/devd-orca/NAME` (`devd/src/orcaGate.ts`). The socket is the project's identity, so a request cannot
pretend to come from elsewhere, and only the routes listed there exist behind it. Inside the container
`gate-forward` offers the sockets on loopback ports, which is what `srv`, `prod-db`, `db-request` and
`coolify-deploy` use.

Everything waits for the owner's approval in the devbox app, including what devd approves by itself for
devbox sessions (read access to a database, deployments):

| Request | Limited to | After the approval |
|---|---|---|
| `srv` | servers from `orca-project allow NAME server SERVER` | the key stays in an ssh-agent on the host, for a minute or as long as the owner chose |
| `db-request`, `prod-db` | databases the owner approved for this project | reading through devd's proxy; the password stays on the host |
| `prod-db write` | databases of this project | devd sets up the write access when it is missing (the same approval), then runs that exact statement |
| `coolify-deploy` | applications from `orca-project allow NAME app INSTANCE/UUID` | devd queues the deployment |
| `coolify` MCP server | instances from `orca-project allow NAME coolify INSTANCE` | devd makes exactly the change that was shown |

A `coolify-deploy` request can carry a proof (pictures, a verdict, a sentence; `devd/src/deployProof.ts`). devd adds what it found
out itself: what runs now, whether the change touches a database, and whether pushing deploys past any approval. It refuses the
deployment when another version runs by the time of the approval. For applications from
`orca-project allow NAME return INSTANCE/UUID` devd then watches the public address for 15 minutes and deploys the previous
version once when it stops answering (`devd/src/deployWatch.ts`; the 15 minutes start again
after every gap of more than two minutes, and a watch not finished two hours after the approval ends as unverified), but only when
every changed file is plainly static, because devd cannot rule out that code touches a database.

One approval covers the deployment and the merge (`devd/src/deployMerge.ts`; `--no-merge` leaves it out). After a watch that ended well
devd moves the repository's default branch forward to the approved commit, with its own `gh` login, and only when the branch is still
where the owner saw it. There is never a merge commit. A deployment that failed or was returned is not merged; when only the merge
fails, the approved version runs, the branch stays, the owner is told and the agent has to ask with a new version. It is not offered
while Coolify deploys by itself after a push, because the merge would start another deployment. Nor is it
offered when any other application in any Coolify of devd's configuration deploys by itself from the same branch, or when devd could
not read all of them. What devd does not see: applications outside the reach of its Coolify tokens, and GitHub Actions or other
services that do something after a push to the main branch. The state of CI is neither checked nor shown.

A request with a merge can be approved only with the phone's signature (Hub app), also when it is approved alone; the dashboard and
older apps can only reject it. `--no-merge` makes a request that they can approve.

Several requests can be approved at once from the owner's phone (`devd/src/approveTogether.ts`); each runs and ends on its own. Rules
(`devd/src/rules.ts`) can approve restarts only, never a deployment or a merge.

Turn off automatic
deployment in Coolify for such an application, otherwise a push skips all of this.

`coolify-logs` is the exception: it reads the output or the last deployment of the applications from
`orca-project allow NAME logs INSTANCE/UUID` without asking. Lines that Coolify marks as hidden are left out.
Do not add applications that print other people's data.

- An SSH key opens every server that uses it. devd therefore gives a project a key only when all servers in
  devd's config with that key are allowed for it.
- Servers on private networks and on this host stay unreachable, approved or not: `isolate()` blocks them, except
  the addresses in the area's `NAME.hosts`.
- The lists are in `/etc/devd/orca-projects.json`. A project missing there has no gate; an unreadable file
  closes the gate for all of them.
- Revoking database access: remove it from devd's access file, then restart devd.
- Taking a server away (`orca-project deny`) also unloads its key; removing the project revokes its grants.

### The `coolify` MCP server

Gives an area all of one Coolify instance: applications, services, databases, projects, environments, servers,
deployments, storages, environment variables and database backup schedules. The token stays in devd (`devd/src/coolifyRequests.ts`).

- Reading needs no approval. Answers contain only listed fields (`devd/src/coolifyCatalog.ts`), so no environment
  values, passwords, compose files or commands; they name what was left out.
- Every change is one request. The approval screen shows the names devd read from Coolify, every new setting in full,
  for variables only their names (and the value where the name can make something execute, such as `NIXPACKS_*`), and for a deletion what goes with it. devd plans the request again before it runs
  and refuses it when anything shown has changed.
- Backup schedules of databases (`change_backups`) can hold up to 30 databases in one request. All are tried, each one is looked up in Coolify
  afterwards, and the result names every one; when any failed, the request counts as failed. Sent again, it skips those that have the schedule.
  Its lines on the approval screen are in Czech. It is stored as `coolify-create`, `coolify-update` or `coolify-start`, because the Hub app approves only actions it knows.
  New schedules save only on the database's server. Schedules and copies cannot be deleted here, S3 cannot be set. Coolify's API (checked in
  4.7.13 and 4.8.0-rc.2) does not reach databases inside services: the owner schedules those in Coolify.
- Secret values are a request of their own per resource. After the approval the area can read them once within 10 minutes.
- Waiting requests keep their content only in memory: they end after 24 hours or when devd restarts, and have to be sent again.

To turn it on: `orca-project allow NAME coolify INSTANCE` (the name of the `INSTANCE-coolify` server in devd's vault),
add `coolify` to `/etc/orca-areas/NAME.mcp`, and run `orca-project login NAME` for the area and each awake worker. It needs an
image built with `coolify-mcp` in it. Allow it only where the area may see everything in that instance: names,
domains and addresses of all its resources are readable. The Coolify token needs the abilities `read`, `write`, `deploy`,
in newer versions also `delete`, and `read:sensitive` for secret values.

### The assistant: a chat from the phone and work handed over

Optional, off by default. One area can hold an assistant with private memory and no open web. `DEVD_ASSISTANT=AREA:CHAT TITLE`
in devd's environment opens two things (`devd/src/assistant.ts`):

- **Its chat from the owner's phone.** It is the chat that is open in Orca, not a second one. A trusted address is not enough here,
  because agents run on trusted machines too: each phone registers two keys with the vault passphrase and signs every request.
  Texts are never logged and the notification about an answer has none.
- **Work handed over.** `orca-handoff task AREA "TITLE" < text` in the assistant's area files a request, `--from BOT` in front says which bot asks; areas are listed in
  `handoff` of its entry in `/etc/devd/orca-projects.json`. The owner sees the exact text, and only the key behind Face ID, signing
  the digest of that text, lets it out to the area's dispatcher. Back come two words, the state of the request and of the dispatcher.
  A refused text, or one that waited 24 hours, is deleted, a delivered one after 30 days. When it is not known whether a text arrived,
  the state is `unknown` and nothing repeats it by itself.
  All bots of the area share one identity, so the name of the bot is only its own word: the owner sees it that way, and it neither opens an area nor goes out with the text.

**Watches** ("tell me about new …") run elsewhere, in an area with the web and without the memory. `orca-watch` is a plain script without
a model: criteria in, new and cheaper listings out, and `doubts` where it cannot tell. `orca-handoff watch AREA "TITLE" < criteria.json`
asks for one, with the same approval. The script reads only the sources written in it, obeys their `robots.txt`, stops at the first refusal
and says once a day that it does not work. Try one with `orca-watch run ID --dry`. Nothing schedules it yet.

Both commands need an image built with them.

## Install

On a clean Debian 13 with Tailscale up, as root in a checkout of this repository:

```bash
infra/orca/install.sh "$(tailscale ip -4)"       # Docker, tools, units, /etc/orca-projects.env, the devbox image
orca-project update VERSION SHA256               # from the release's orca-server-sha256sums.txt
orca-project create NAME [HOME_GB]
```

The script can run again, for example after `git pull`: it keeps your settings and restarts nothing. Settings in
`/etc/orca-projects.env`:

```bash
BIND_IP=...                       # the tailnet address the projects listen on
RULES_DIR=/etc/orca-rules         # CLAUDE.md for the agents; with MCP_SERVERS also .claude.json that defines them
SKILLS_GLOB=/etc/orca-rules/skills
BACKUP_DIR=/var/backups/orca      # must be part of your backup
GH_HOSTS=/root/.config/gh/hosts.yml
MCP_SERVERS=                      # names from RULES_DIR/.claude.json, e.g. "context7 playwright"
MCP_DIR=                          # optional: folders MCP servers need (their scripts), mounted read-only at the same path
PLUGINS=                          # Claude plugins installed in RULES_DIR/plugins, e.g. "frontend-design@claude-plugins-official"
SHARE_DIR=/srv/orca               # optional, see Shared folder
```

Next to devbox, point `RULES_DIR` and `SKILLS_GLOB` at its `claude-home` volume and `BACKUP_DIR` at `/var/lib/devd/orca-backup`,
and let its nightly backup start with a fresh copy:

```bash
mkdir -p /etc/systemd/system/devbox-backup.service.d
printf '[Service]\nExecStartPre=-/usr/local/bin/orca-project backup\n' > /etc/systemd/system/devbox-backup.service.d/orca.conf
systemctl daemon-reload
```

`up` copies the rules from `RULES_DIR` and the newest skills matching `SKILLS_GLOB`, so a restart picks up changes. `check` runs every
minute, puts the network isolation back if something flushed the host's nftables rules, and reports a change
of state through Pushover (`/etc/devd/watch.env`).

Rebuilding with `update` also refreshes the agent CLIs, which come from `devbox:latest`. A project with a
working agent is skipped.

`login` copies the GitHub login (`GH_HOSTS`) and the MCP servers named in `MCP_SERVERS` and the area's `NAME.mcp` from devbox, except into an area with `NAME.closed`. Agents
in the project can read those tokens, so leave out servers that control production.

## Building iOS apps on a Mac

The `xcode` MCP server of devbox works here too, for an area that has all of this:

1. `/opt/mac-mcp/xcode` on the host: `registration.json` with the Mac's address, `known_hosts` and `catalog.json`
   (with devbox: `ln -s /etc/devd/mac-mcp /opt/mac-mcp`); `/opt/mac-mcp` in `MCP_DIR`.
2. The Mac in devd's `sshServers` under the same address, and `orca-project allow NAME server MAC`.
3. `ADDRESS:22` in `/etc/orca-areas/NAME.hosts`, `xcode` in `/etc/orca-areas/NAME.mcp`.

Then restart the project and run `orca-project login NAME`. `mac-sync` copies a repository to the Mac and keeps one
approved connection open until 30 minutes after its last use. Whoever has it can run anything as that user of the Mac.
Taking the access away does not end an open connection: also restart the project and its workers.

## Shared folder

With `SHARE_DIR` set, the home of every project and worker appears in `SHARE_DIR/NAME`. To open it from a computer, add this to
`/etc/samba/smb.conf` and run `smbcontrol all reload-config`:

```ini
[orca]
   path = /srv/orca
   read only = no
   valid users = root
   force user = USER_WITH_UID_1000
   force group = GROUP_WITH_GID_1000
   wide links = no
```

`force user` keeps new files writable for the agents. Without `wide links` an agent's link cannot lead out of the share.
Only the tailnet may reach port 445. The homes hold logins, so share them with nobody else.

## Limits

- Workspaces of one project share Docker; `ws-port` gives each its own ports.
- Per-container memory limits and `--privileged` do not work in rootless Docker.
- The backup has the project's home, not its Docker images and volumes.
- After a manual `nft flush ruleset`, run `orca-project isolate`; `check` does it only within a minute.

## Restore a project

From `BACKUP_DIR/NAME/home.tar`, on the same or a new server. The logins to Claude and Codex are not in the backup, log in again.
Several projects: create them in the order of `PORT` in their backed-up `config`, so they get the same ports and paired apps find them.
Put `/etc/orca-areas` back first: without it a project opens any repository and `create` copies your GitHub login and MCP servers into it.
Only an area whose backed-up `config` in `BACKUP_DIR/NAME` says `CLOSED=1` stays closed without it; one with `MANAGED=1` is not created until its folder is back. Workers cannot be restored this way, remove them before you move to another server.

```bash
orca-project create NAME HOME_GB                  # from the backed-up config, 40 if missing; skip when the project still exists
systemctl stop orca-requests@NAME orca@NAME
mountpoint /var/lib/orca-NAME/data && find /var/lib/orca-NAME/data/home -mindepth 1 -delete   # deletes what is there now
tar -C /var/lib/orca-NAME/data --numeric-owner -xpf BACKUP_DIR/NAME/home.tar
rm -f /var/lib/orca-NAME/data/home/.config/orca/orcad.lock   # in backups made before 31 Dec 2026; Orca would not start with it
systemctl start orca@NAME orca-requests@NAME
```

## Remove a project

Remove its workers first (`orca-project list`, `orca-project remove NAME-wN`); they use its network and logins.

```bash
systemctl disable --now orca-requests@NAME orca@NAME
docker network rm orca-NAME; nft delete table inet orca_NAME   # dashes in NAME become underscores
umount /srv/orca/NAME && rmdir /srv/orca/NAME                  # with SHARE_DIR
umount /var/lib/orca-NAME/data /var/lib/orca-NAME/docker
rm -r /var/lib/orca-NAME                                       # deletes the project's work
f=/etc/devd/orca-projects.json; jq 'del(.["NAME"])' $f > $f.new && mv $f.new $f   # closes the gate and takes back all grants
```
