# dmn-runner-common — universal base image shared by every dmn executor
# (claude-code today; codex/aider/antigravity/goose tomorrow). Bakes in:
#
#   - Ubuntu 24.04
#   - Node.js 22 + npm
#   - gh CLI, git, jq, curl
#   - bun (matches host package manager)
#   - Playwright chromium + its OS deps (used by browser-verification)
#   - the dmn-runner-common dispatcher.sh helper, sourced by per-executor
#     entrypoints (defines write_status, start_dev_servers, traps)
#
# Per-executor base images (`dmn-runner-base-claude`, `…-codex`, …) layer
# their CLI of choice on top of this. Project runners then `FROM` the
# per-executor base and add only their own project-specific tooling.

FROM ubuntu:24.04

ENV DEBIAN_FRONTEND=noninteractive \
    LANG=C.UTF-8 \
    LC_ALL=C.UTF-8 \
    DISABLE_AUTOUPDATER=1

# Base OS deps + Node.js 22 + gh CLI in a single layer.
# `jq` is included so the dispatcher can parse DMN_DEV_SERVERS_JSON.
# `gettext-base` provides `envsubst`, used by the entrypoint to expand
# env-var references inside skill MCP-server configs.
RUN apt-get update && apt-get install -y --no-install-recommends \
        ca-certificates \
        curl \
        gettext-base \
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

# Playwright MCP server + browser + its OS deps. Pre-cached so the
# in-container `npx @playwright/mcp` is offline-fast on cold starts.
RUN npm install -g @playwright/mcp \
    && apt-get update \
    && npx --yes playwright install --with-deps chromium \
    && rm -rf /var/lib/apt/lists/*

# Shared dispatcher script + dev-server wait helper. Per-executor
# entrypoints source dispatcher.sh to get write_status, start_dev_servers,
# trap setup, and the implement/review dispatch case.
COPY lib/dispatcher.sh /usr/local/lib/dmn/dispatcher.sh
COPY wait-for-dev.sh /usr/local/bin/wait-for-dev.sh
RUN chmod +x /usr/local/bin/wait-for-dev.sh /usr/local/lib/dmn/dispatcher.sh

RUN userdel -r ubuntu 2>/dev/null || true \
    && useradd -m -u 1000 -s /bin/bash dmn \
    && chown -R dmn:dmn /home/dmn
USER dmn

WORKDIR /workspace

# No default CMD — per-executor base images set their own entrypoint.
