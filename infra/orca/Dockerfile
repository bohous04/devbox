FROM devbox:latest
USER root
# The devbox shims talk to devd's storage service, which these containers cannot reach.
RUN rm -f /usr/local/bin/git /usr/local/bin/docker /usr/local/bin/open
COPY --from=docker:29-dind-rootless /usr/local/libexec/docker/cli-plugins/ /usr/local/libexec/docker/cli-plugins/
COPY --chmod=755 ws-port /usr/local/bin/ws-port
ADD orca-server.tar.gz /opt/orca-unpack/
RUN mv /opt/orca-unpack/* /opt/orca-server && rmdir /opt/orca-unpack \
 && ln -s /opt/orca-server/bin/orca-ide /usr/local/bin/orca-ide
USER dev
ENTRYPOINT []
