FROM devbox:latest
USER root
# These devbox shims talk to devd services that are closed to Orca projects.
RUN rm -f /usr/local/bin/git /usr/local/bin/docker /usr/local/bin/open /usr/local/bin/preview
COPY --from=docker:29-dind-rootless /usr/local/libexec/docker/cli-plugins/ /usr/local/libexec/docker/cli-plugins/
# Codex warns in every chat when the system has no bubblewrap.
RUN apt-get update -qq && apt-get install -y -qq --no-install-recommends bubblewrap socat >/dev/null && rm -rf /var/lib/apt/lists/*
# Nobody can confirm a new server's fingerprint for an agent, so `srv` would always fail on the first connection.
# A new fingerprint is stored, a changed one is still refused.
RUN printf 'Host *\n  StrictHostKeyChecking accept-new\n' > /etc/ssh/ssh_config.d/orca.conf
COPY --chmod=755 ws-port coolify-deploy coolify-logs coolify-mcp orca-watch orca-handoff gate-forward worker-docker mac-sync /usr/local/bin/
# The Mac's MCP server runs over the connection that mac-sync opens.
COPY --chmod=755 mac-transport.py /opt/mac-mcp-bridge/ssh_transport.py
ADD orca-server.tar.gz /opt/orca-unpack/
RUN mv /opt/orca-unpack/* /opt/orca-server && rmdir /opt/orca-unpack \
 && ln -s /opt/orca-server/bin/orca-ide /usr/local/bin/orca-ide
USER dev
ENTRYPOINT []
