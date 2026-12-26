# Orca projects

Runs [Orca](https://github.com/stablyai/orca) next to devbox: one isolated Orca server per project, driven
from Orca's phone and desktop apps. devd keeps the vault, approvals, production access and deploys.

Each project has three containers on a network of its own:

| Container | What it does |
|---|---|
| `orca-NAME-net` | owns the network and the published ports |
| `orca-NAME` | Orca and the agents: no capabilities, read-only system, 8 GB |
| `orca-NAME-docker` | rootless Docker, 6 GB; its ports are on the agents' `localhost` |

Agents reach the internet but neither the host nor private networks (`isolate()`), so devd's API and the
database proxy stay closed to them.

## Install

```bash
install -d /usr/local/lib/orca-project
cp orca-project orca-rpc.js ws-port guide.md Dockerfile /usr/local/lib/orca-project/
ln -sf /usr/local/lib/orca-project/orca-project /usr/local/bin/orca-project
cp orca@.service orca-check.service orca-check.timer /etc/systemd/system/
cat > /etc/orca-projects.env <<EOF
BIND_IP=$(tailscale ip -4)
RULES_DIR=/var/lib/docker/volumes/claude-home/_data
BACKUP_DIR=/var/lib/devd/orca-backup
GH_HOSTS=/root/.config/gh/hosts.yml
MCP_SERVERS="context7 playwright"
EOF
mkdir -p /etc/systemd/system/devbox-backup.service.d
printf '[Service]\nExecStartPre=-/usr/local/bin/orca-project backup\n' > /etc/systemd/system/devbox-backup.service.d/orca.conf
install -D -m 644 nftables.conf /etc/systemd/system/nftables.service.d/orca.conf
systemctl daemon-reload && systemctl enable --now orca-check.timer
orca-project update VERSION SHA256   # from the release's orca-server-sha256sums.txt
orca-project create NAME
```

`up` copies the rules and skills from `RULES_DIR`, so a restart picks up changes. `check` runs every
minute, puts the network isolation back if something flushed the host's nftables rules, and reports a change
of state through Pushover (`/etc/devd/watch.env`).

Rebuilding with `update` also refreshes the agent CLIs, which come from `devbox:latest`. A project with a
working agent is skipped.

`login` copies the GitHub login (`GH_HOSTS`) and the MCP servers named in `MCP_SERVERS` from devbox. Agents
in the project can read those tokens, so leave out servers that control production.

## Limits

- Workspaces of one project share Docker; `ws-port` gives each its own ports.
- Per-container memory limits and `--privileged` do not work in rootless Docker.
- The backup has the project's home, not its Docker images and volumes.
- After a manual `nft flush ruleset`, run `orca-project isolate`; `check` does it only within a minute.

## Remove a project

```bash
systemctl disable --now orca@NAME
docker network rm orca-NAME; nft delete table inet orca_NAME   # dashes in NAME become underscores
umount /var/lib/orca-NAME/data /var/lib/orca-NAME/docker
rm -r /var/lib/orca-NAME                                       # deletes the project's work
```
