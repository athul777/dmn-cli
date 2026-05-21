#!/usr/bin/env bash
# dmn-runner-common dispatcher — shared task-type dispatch logic sourced
# by every executor's entrypoint script (claude-code today; codex/aider/…
# tomorrow). Provides:
#
#   - write_status     — write the .dmn-status.json the orchestrator reads
#   - start_dev_servers — iterate DMN_DEV_SERVERS_JSON, start each in bg,
#                         wait for healthcheck, track PIDs for cleanup
#   - setup_dispatcher — declare STATUS_FILE/VERDICT_FILE/TASK_TYPE/IDs,
#                         install ERR + EXIT traps
#   - finalize_run     — read review verdict, write final status, propagate
#                        exit code
#
# Per-executor entrypoints:
#
#   1. Do their executor-specific setup (e.g. seed ~/.claude.json, generate
#      MCP config).
#   2. Source this file via `. /usr/local/lib/dmn/dispatcher.sh`.
#   3. Call `setup_dispatcher`.
#   4. Call `start_dev_servers` when TASK_TYPE=implement.
#   5. Run the agent CLI with `set +e` (so the ERR trap doesn't classify a
#      normal agent failure as a runner crash).
#   6. Call `finalize_run <exit_code>`.

# These are intentionally global — the entrypoint sources us and inherits
# them. `${VAR:-}` everywhere so `set -u` doesn't trip on first use.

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

setup_dispatcher() {
    STATUS_FILE="${DMN_STATUS_FILE:-/workspace/.dmn-status.json}"
    VERDICT_FILE="${DMN_VERDICT_FILE:-/workspace/.dmn-review-verdict}"
    TASK_TYPE="${DMN_TASK_TYPE:-}"
    LINEAR_ID="${LINEAR_ID:-}"
    PR_NUMBER="${PR_NUMBER:-}"

    trap cleanup_dev_pids EXIT
    # Catch any unhandled error and surface it through the status file
    # before exit, so the orchestrator's watcher always sees a structured
    # outcome.
    trap 'rc=$?; write_status "crashed" "entrypoint exited unexpectedly (code $rc)"; exit $rc' ERR
}

start_dev_servers() {
    # DMN_DEV_SERVERS_JSON is a JSON array of {url, startCmd, port?}.
    # Empty or unset → no dev servers; the array literal "[]" is treated
    # the same as unset so projects with no dev servers can be configured
    # uniformly.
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

# Validate that the inputs for $TASK_TYPE are present. Writes a failure
# status and exits non-zero when the required identifier is missing.
validate_task_inputs() {
    case "$TASK_TYPE" in
      implement)
        if [ -z "$LINEAR_ID" ]; then
          write_status "failed" "LINEAR_ID env var required for implement task"
          exit 64
        fi
        ;;
      review)
        if [ -z "$PR_NUMBER" ]; then
          write_status "failed" "PR_NUMBER env var required for review task"
          exit 64
        fi
        ;;
      "")
        echo "error: DMN_TASK_TYPE is not set; expected one of: implement, review" >&2
        exit 64
        ;;
      *)
        echo "error: unknown DMN_TASK_TYPE='${TASK_TYPE}' (expected: implement|review)" >&2
        exit 64
        ;;
    esac
}

# Finalize the run: for review tasks, read the verdict file and override
# the exit code when the agent reported changes_needed (agent CLIs always
# exit 0 on a successful run regardless of verdict). Write the final
# status file and stash the resolved code in FINAL_EXIT_CODE for the
# caller to propagate via `exit`. Using a global rather than `return`
# avoids `set -e` aborting before the entrypoint can call `exit`.
FINAL_EXIT_CODE=0
finalize_run() {
    local exit_code="$1"
    if [ "$TASK_TYPE" = "review" ] && [ -f "$VERDICT_FILE" ]; then
        local verdict
        verdict=$(cat "$VERDICT_FILE")
        if [ "$verdict" = "changes_needed" ]; then
            exit_code=1
        fi
    fi
    if [ "$exit_code" -eq 0 ]; then
        write_status "ok" ""
    else
        write_status "failed" "agent exited with code ${exit_code}"
    fi
    FINAL_EXIT_CODE="$exit_code"
}
