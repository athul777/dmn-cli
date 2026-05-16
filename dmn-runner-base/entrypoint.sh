#!/usr/bin/env bash
# dmn-runner-base entrypoint — task-type dispatcher.
#
# Reads DMN_TASK_TYPE (implement|review) and the corresponding identifier
# (LINEAR_ID for implement, PR_NUMBER for review). Iterates DMN_DEV_SERVERS_JSON
# to start any project dev servers, blocks until each is healthy, then invokes
# claude in headless mode.
#
# Writes the status file ($DMN_STATUS_FILE, default /workspace/.dmn-status.json)
# on every exit path so the orchestrator never has to parse stdout to learn
# the outcome.
set -euo pipefail

# Seed writable Claude config from the host mount (mounted read-only at a
# neutral path so Claude Code does not try to open it directly as its config
# file and fail with EROFS). Claude Code needs a writable ~/.claude.json to
# update plugin state and refresh tokens during the run.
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

STATUS_FILE="${DMN_STATUS_FILE:-/workspace/.dmn-status.json}"
VERDICT_FILE="${DMN_VERDICT_FILE:-/workspace/.dmn-review-verdict}"

TASK_TYPE="${DMN_TASK_TYPE:-}"
LINEAR_ID="${LINEAR_ID:-}"
PR_NUMBER="${PR_NUMBER:-}"

write_status() {
    local result="$1"
    local error_msg="${2:-}"
    cat > "$STATUS_FILE" <<EOF
{
  "task_type": "${TASK_TYPE}",
  "linear_id": "${LINEAR_ID}",
  "pr_number": "${PR_NUMBER}",
  "result": "${result}",
  "error": "${error_msg}",
  "ended_at": "$(date -u +%Y-%m-%dT%H:%M:%SZ)"
}
EOF
}

# Track every background dev server we spawn so we can reap them on exit.
DEV_PIDS=()
cleanup_dev_pids() {
    if [ "${#DEV_PIDS[@]}" -gt 0 ]; then
        for pid in "${DEV_PIDS[@]}"; do
            kill "$pid" 2>/dev/null || true
        done
    fi
}
trap cleanup_dev_pids EXIT

# Catch any unhandled error and surface it through the status file before exit,
# so the orchestrator's watcher always sees a structured outcome.
trap 'rc=$?; write_status "crashed" "entrypoint exited unexpectedly (code $rc)"; exit $rc' ERR

start_dev_servers() {
    # DMN_DEV_SERVERS_JSON is a JSON array of {url, startCmd, port?}.
    # Empty or unset → no dev servers; the array literal "[]" is treated the
    # same as unset so projects with no dev servers can be configured uniformly.
    local servers="${DMN_DEV_SERVERS_JSON:-}"
    if [ -z "$servers" ] || [ "$servers" = "[]" ]; then
        return 0
    fi

    cd /workspace
    # Remove bun's internal workspace dir if present from a previous attempt;
    # bun install fails with EEXIST if this directory already exists on retry.
    rm -rf ./node_modules/.bun 2>/dev/null || true
    bun install

    # Process substitution (not a pipe) so the while-loop body runs in this
    # shell and DEV_PIDS persists for the cleanup trap.
    while IFS= read -r server; do
        local url cmd log_suffix
        url=$(echo "$server" | jq -r '.url')
        cmd=$(echo "$server" | jq -r '.startCmd')
        log_suffix=$(echo "$url" | md5sum | cut -c1-8)
        eval "$cmd > /tmp/dev-${log_suffix}.log 2>&1 &"
        DEV_PIDS+=("$!")
        DEV_URL="$url" /usr/local/bin/wait-for-dev.sh
    done < <(echo "$servers" | jq -c '.[]')
}

case "$TASK_TYPE" in
  implement)
    if [ -z "$LINEAR_ID" ]; then
      write_status "failed" "LINEAR_ID env var required for implement task"
      exit 64
    fi
    cd /workspace
    start_dev_servers
    PROMPT="/implement-container ${LINEAR_ID}"
    ;;
  review)
    if [ -z "$PR_NUMBER" ]; then
      write_status "failed" "PR_NUMBER env var required for review task"
      exit 64
    fi
    cd /workspace
    PROMPT="/review-container ${PR_NUMBER}"
    ;;
  "")
    echo "error: DMN_TASK_TYPE is not set; expected one of: implement, review" >&2
    echo "       to run claude directly, override CMD:" >&2
    echo "       docker run ... dmn-runner-base claude -p '<prompt>'" >&2
    exit 64
    ;;
  *)
    echo "error: unknown DMN_TASK_TYPE='${TASK_TYPE}' (expected: implement|review)" >&2
    exit 64
    ;;
esac

# Run claude in an `||` context so the ERR trap (which fires regardless of
# `set +e`) does not classify a normal claude failure as a runner crash.
EXIT_CODE=0
claude --model claude-opus-4-7 --effort "${CLAUDE_EFFORT:-max}" --mcp-config "$MCP_CONFIG" -p "$PROMPT" --output-format stream-json --dangerously-skip-permissions || EXIT_CODE=$?

# For review tasks, the agent writes the verdict file ("approved" or
# "changes_needed") to signal its decision independently of claude's process
# exit code (claude always exits 0 on a successful run, even when the review
# verdict is rejection).
if [ "$TASK_TYPE" = "review" ] && [ -f "$VERDICT_FILE" ]; then
    VERDICT=$(cat "$VERDICT_FILE")
    if [ "$VERDICT" = "changes_needed" ]; then
        EXIT_CODE=1
    fi
fi

if [ $EXIT_CODE -eq 0 ]; then
    write_status "ok" ""
else
    write_status "failed" "claude exited with code ${EXIT_CODE}"
fi

exit $EXIT_CODE
