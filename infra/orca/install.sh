#!/bin/bash
# Installs orca-project on a clean Debian server, or updates it there. Run as root from a checkout of this repository:
#   infra/orca/install.sh BIND_IP
# BIND_IP is the tailnet address the projects listen on. Then: orca-project update VERSION SHA256, orca-project create NAME.
# Settings that exist already are kept. Safe to run again: it does not restart Docker, nftables or projects.
set -euo pipefail
die() { echo "install: $*" >&2; exit 1; }
[ "$(id -u)" = 0 ] || die "run as root"
here=$(cd "$(dirname "$0")" && pwd); repo=$(cd "$here/../.." && pwd); lib=/usr/local/lib/orca-project
[[ "${1:-}" =~ ^[0-9]+(\.[0-9]+){3}$ ]] || die "usage: install.sh BIND_IP"
ip -4 -o addr show | grep -qF " $1/" || die "$1 is not an address of this server (is Tailscale up?)"

export DEBIAN_FRONTEND=noninteractive
apt-get update -qq
apt-get install -y -qq ca-certificates curl git jq nftables socat e2fsprogs iproute2 >/dev/null
if ! command -v docker >/dev/null; then
  . /etc/os-release
  install -d -m 755 /etc/apt/keyrings
  curl -fsSL https://download.docker.com/linux/debian/gpg -o /etc/apt/keyrings/docker.asc
  echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/docker.asc] https://download.docker.com/linux/debian $VERSION_CODENAME stable" > /etc/apt/sources.list.d/docker.list
  apt-get update -qq
  apt-get install -y -qq docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin >/dev/null
fi
systemctl enable -q --now docker
docker info >/dev/null || die "Docker does not run"

install -d "$lib"
for f in orca-project orca-rpc.js ws-port coolify-deploy gate-forward worker-docker coolify-logs coolify-mcp orca-watch orca-handoff orca-dispatcher predej mac-sync mac-transport.py unsaved-work guide.md dispatcher.md dispatcher-night.md dispatcher-soul.md night-shift.ts night-git.ts push-deploys.ts dispatcher-settings.json Dockerfile; do cp -p --remove-destination "$here/$f" "$lib/$f"; done   # a new file: bash may be reading the old one
ln -sfn "$lib/orca-project" /usr/local/bin/orca-project
install -m 644 "$here"/*.service "$here"/*.timer /etc/systemd/system/
install -D -m 644 "$here/nftables.conf" /etc/systemd/system/nftables.service.d/orca.conf

if [ ! -e /etc/orca-projects.env ]; then
  install -d -m 755 /etc/orca-rules
  [ -e /etc/orca-rules/CLAUDE.md ] || echo "# Rules for agents" > /etc/orca-rules/CLAUDE.md
  cat > /etc/orca-projects.env <<ENV
BIND_IP=$1
RULES_DIR=/etc/orca-rules
SKILLS_GLOB=/etc/orca-rules/skills
BACKUP_DIR=/var/backups/orca
GH_HOSTS=/root/.config/gh/hosts.yml
MCP_SERVERS=
MCP_DIR=
PLUGINS=
SHARE_DIR=/srv/orca
ENV
  chmod 644 /etc/orca-projects.env
  echo "install: wrote /etc/orca-projects.env, put your rules into /etc/orca-rules"
fi
. /etc/orca-projects.env
[ "$BIND_IP" = "$1" ] || die "/etc/orca-projects.env has another BIND_IP: $BIND_IP"
install -d -m 700 "$BACKUP_DIR"

# The agents' tools come from this image, so a clean server has to build it first.
docker image inspect devbox:latest >/dev/null 2>&1 || docker build -q -t devbox:latest "$repo/image" >/dev/null
# A running container keeps a nightly `docker image prune -a` (Coolify) from deleting it; the next update needs it.
docker container inspect devbox-image-keeper >/dev/null 2>&1 ||
  docker run -d --name devbox-image-keeper --restart unless-stopped --network none --entrypoint sleep devbox:latest infinity >/dev/null
systemctl daemon-reload
systemctl enable --now orca-check.timer
echo "install: done"
