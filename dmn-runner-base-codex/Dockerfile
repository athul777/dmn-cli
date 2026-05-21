# dmn-runner-base-codex — Codex executor base image. Layers OpenAI's
# `codex` CLI on top of `dmn-runner-common`. Project runners extend this
# image with `FROM dmn-runner-base-codex` + any per-project tooling.
#
# Auth: pass OPENAI_API_KEY as an env var. Unlike Claude Code there is
# no host-side config file equivalent to ~/.claude.json that the
# orchestrator needs to mount — Codex reads its API key purely from
# the environment, which simplifies the host-side wiring at the cost
# of requiring the operator to provision the key as a literal env var.

FROM dmn-runner-common

USER root

# OpenAI Codex CLI (last-volatile layer; pinned NPM install).
RUN npm install -g @openai/codex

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
# e.g., `docker run ... dmn-runner-base-codex codex --help`.
CMD ["/usr/local/bin/entrypoint.sh"]
