# dmn-runner-base — universal Docker image that executes a single Linear task
# autonomously. Project-specific runners (plexx-runner, mandala-runner, …) are
# thin `FROM dmn-runner-base` layers that add only their own tooling.
#
# Layered for cache friendliness: OS packages → Node.js → bun → npm globals →
# Playwright browsers → orchestrator scripts. Anything that changes per build
# (the scripts) is in the last layer, so most rebuilds reuse cached layers.
#
# Auth: pass CLAUDE_CODE_OAUTH_TOKEN as an env var (generate once on the host
# with `claude setup-token`). Mounted ~/.claude is supported as a fallback for
# short interactions but cannot refresh OAuth tokens (read-only).

FROM ubuntu:24.04

ENV DEBIAN_FRONTEND=noninteractive \
    LANG=C.UTF-8 \
    LC_ALL=C.UTF-8 \
    DISABLE_AUTOUPDATER=1

# Base OS deps + Node.js 22 + gh CLI in a single layer.
# `jq` is included so the entrypoint can parse DMN_DEV_SERVERS_JSON.
RUN apt-get update && apt-get install -y --no-install-recommends \
        ca-certificates \
        curl \
        git \
        gnupg \
        jq \
        unzip \
    && curl -fsSL https://deb.nodesource.com/setup_22.x | bash - \
    && curl -fsSL https://cli.github.com/packages/githubcli-archive-keyring.gpg \
        | gpg --dearmor -o /usr/share/keyrings/githubcli-archive-keyring.gpg \
    && chmod go+r /usr/share/keyrings/githubcli-archive-keyring.gpg \
    && echo "deb [arch=$(dpkg --print-architecture) signed-by=/usr/share/keyrings/githubcli-archive-keyring.gpg] https://cli.github.com/packages stable main" \
        > /etc/apt/sources.list.d/github-cli.list \
    && apt-get update && apt-get install -y --no-install-recommends \
        nodejs \
        gh \
    && rm -rf /var/lib/apt/lists/*

# bun (matches host repo's package manager).
ENV BUN_INSTALL=/home/dmn/.bun
ENV PATH="${BUN_INSTALL}/bin:${PATH}"
RUN curl -fsSL https://bun.sh/install | bash

# Claude Code + Playwright MCP server (pre-cached so npx is offline-fast).
RUN npm install -g @anthropic-ai/claude-code @playwright/mcp

# Playwright browser + its OS deps.
RUN apt-get update \
    && npx --yes playwright install --with-deps chromium \
    && rm -rf /var/lib/apt/lists/*

# Orchestrator scripts and container-scope MCP config (last layer — most volatile).
COPY entrypoint.sh /usr/local/bin/entrypoint.sh
COPY wait-for-dev.sh /usr/local/bin/wait-for-dev.sh
COPY mcp-config.json /etc/dmn-runner/mcp-config.json
RUN chmod +x /usr/local/bin/entrypoint.sh /usr/local/bin/wait-for-dev.sh

RUN userdel -r ubuntu 2>/dev/null || true \
    && useradd -m -u 1000 -s /bin/bash dmn \
    && chown -R dmn:dmn /home/dmn
USER dmn

WORKDIR /workspace

# Default command runs the task-type dispatcher. The orchestrator spawns
# containers with this default; ad-hoc invocations override CMD —
# e.g., `docker run ... dmn-runner-base claude -p '/help'`.
CMD ["/usr/local/bin/entrypoint.sh"]
