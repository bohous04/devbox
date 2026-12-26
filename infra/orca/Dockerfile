FROM devbox:latest
USER root
# These devbox shims talk to devd services that are closed to Orca projects.
RUN rm -f /usr/local/bin/git /usr/local/bin/docker /usr/local/bin/open /usr/local/bin/preview
COPY --from=docker:29-dind-rootless /usr/local/libexec/docker/cli-plugins/ /usr/local/libexec/docker/cli-plugins/
RUN apt-get update -qq && apt-get install -y -qq --no-install-recommends socat >/dev/null && rm -rf /var/lib/apt/lists/*
COPY --chmod=755 ws-port coolify-deploy gate-forward /usr/local/bin/
ADD orca-server.tar.gz /opt/orca-unpack/
RUN mv /opt/orca-unpack/* /opt/orca-server && rmdir /opt/orca-unpack \
 && ln -s /opt/orca-server/bin/orca-ide /usr/local/bin/orca-ide
USER dev
ENTRYPOINT []
