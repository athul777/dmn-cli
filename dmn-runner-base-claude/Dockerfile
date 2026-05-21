# dmn-runner-base-claude — Claude Code executor base image. Layers
# Anthropic's `claude` CLI on top of `dmn-runner-common`. Project runners
# extend this image with `FROM dmn-runner-base-claude` + any per-project
# tooling.
#
# Auth: pass CLAUDE_CODE_OAUTH_TOKEN as an env var (generate once on the
# host with `claude setup-token`). The host's ~/.claude.json is also
# mounted read-only at /tmp/claude-host-config.json and copied into place
# by the entrypoint so claude has a writable config file at runtime.

FROM dmn-runner-common

USER root

# Claude Code CLI (last-volatile layer; pinned NPM install).
RUN npm install -g @anthropic-ai/claude-code

# Per-executor entrypoint + MCP server config. The entrypoint sources
# /usr/local/lib/dmn/dispatcher.sh from the common base for shared task
# dispatch / status-file / dev-server logic.
COPY entrypoint.sh /usr/local/bin/entrypoint.sh
COPY mcp-config.json /etc/dmn-runner/mcp-config.json
RUN chmod +x /usr/local/bin/entrypoint.sh

USER dmn

WORKDIR /workspace

# Default command runs the task-type dispatcher. The orchestrator spawns
# containers with this default; ad-hoc invocations override CMD —
# e.g., `docker run ... dmn-runner-base-claude claude -p '/help'`.
CMD ["/usr/local/bin/entrypoint.sh"]
