#!/usr/bin/env bash
# dmn-runner-base-claude entrypoint — Claude Code executor.
#
# Responsibilities:
#   1. Seed a writable ~/.claude.json from the host mount.
#   2. Generate an MCP config with the Linear API key header when one is
#      available (OAuth-via-browser is unusable in headless containers).
#   3. Source the shared dispatcher.sh for write_status, start_dev_servers,
#      trap setup, and task-input validation.
#   4. Build the slash-command prompt (/implement-container or
#      /review-container) and run claude with it.
#   5. Hand the agent's exit code to finalize_run, which writes the final
#      status file and applies the review-verdict override.
set -euo pipefail

# Seed writable Claude config from the host mount (mounted read-only at a
# neutral path so Claude Code does not try to open it directly as its
# config file and fail with EROFS). Claude Code needs a writable
# ~/.claude.json to update plugin state and refresh tokens during the run.
if [ -f /tmp/claude-host-config.json ]; then
    cp /tmp/claude-host-config.json /home/dmn/.claude.json
fi

# Generate MCP config with Linear API key header when available so the
# Linear MCP server authenticates via Bearer token instead of browser OAuth
# (OAuth is unusable in headless containers — the redirect hits localhost
# inside the container and Claude Code hangs waiting for the callback).
MCP_CONFIG="/etc/dmn-runner/mcp-config.json"
if [ -n "${LINEAR_API_KEY:-}" ]; then
    MCP_CONFIG="/tmp/mcp-config.json"
    cat > "$MCP_CONFIG" <<MCPEOF
{
  "mcpServers": {
    "playwright": {
      "command": "npx",
      "args": ["-y", "@playwright/mcp@latest", "--headless"]
    },
    "linear-server": {
      "type": "http",
      "url": "https://mcp.linear.app/mcp",
      "headers": {
        "Authorization": "Bearer ${LINEAR_API_KEY}"
      }
    }
  }
}
MCPEOF
fi

# Shared dispatcher: declares STATUS_FILE/VERDICT_FILE/TASK_TYPE/IDs and
# installs the ERR + EXIT traps that guarantee a status file on every exit
# path.
# shellcheck disable=SC1091
. /usr/local/lib/dmn/dispatcher.sh
setup_dispatcher
validate_task_inputs

cd /workspace
if [ "$TASK_TYPE" = "implement" ]; then
    start_dev_servers
    PROMPT="/implement-container ${LINEAR_ID}"
else
    PROMPT="/review-container ${PR_NUMBER}"
fi

# Run claude in an `||` context so the ERR trap (which fires regardless of
# `set +e`) does not classify a normal claude failure as a runner crash.
EXIT_CODE=0
claude \
    --model "${CLAUDE_MODEL:-claude-opus-4-7}" \
    --effort "${CLAUDE_EFFORT:-max}" \
    --mcp-config "$MCP_CONFIG" \
    -p "$PROMPT" \
    --output-format stream-json \
    --dangerously-skip-permissions || EXIT_CODE=$?

# `finalize_run` writes the status file, applies the review-verdict
# override, and stashes the resolved exit code in FINAL_EXIT_CODE.
finalize_run "$EXIT_CODE"
exit "$FINAL_EXIT_CODE"
