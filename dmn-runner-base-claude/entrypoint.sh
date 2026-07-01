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

# Generate the MCP config dynamically from DMN_SKILLS_JSON. The
# orchestrator (spawner.ts) resolves the workflow step's `skills:` list
# into full Skill records, drops any whose env_required deps are absent,
# and passes the remaining array as JSON in this env var. Each record's
# `config` block becomes the value under `mcpServers[skill.name]`.
#
# `envsubst` expands `$VAR` / `${VAR}` references embedded in skill
# configs (e.g., `"Authorization": "Bearer ${LINEAR_API_KEY}"`) using
# the container's environment, so secrets never leave the orchestrator's
# process via argv. Skills that don't reference any env vars pass through
# envsubst unchanged.
#
# Fallback: if DMN_SKILLS_JSON is empty or unset (ad-hoc `docker run`
# invocations, legacy callers), use the static bundled config so the
# image still works for manual testing.
MCP_CONFIG="/etc/dmn-runner/mcp-config.json"
if [ -n "${DMN_SKILLS_JSON:-}" ]; then
    MCP_CONFIG="/tmp/mcp-config.json"
    # `add` over an empty list yields null, so special-case [] to an
    # empty mcpServers object — the orchestrator may legitimately attach
    # zero skills to a docs-only step.
    echo "$DMN_SKILLS_JSON" \
        | jq 'if length == 0 then { mcpServers: {} } else { mcpServers: (map({ (.name): .config }) | add) } end' \
        | envsubst > "$MCP_CONFIG"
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

# Ultracode (xhigh reasoning + autonomous workflow orchestration) is opt-in
# per run via CLAUDE_ULTRACODE. There's no `/effort` command in headless
# `-p` mode, so it's passed through `--settings`. `--dangerously-skip-
# permissions` already removes the interactive launch prompt, so ultracode
# runs start immediately; spawned subagents still honour it.
EXTRA_ARGS=()
if [ -n "${CLAUDE_ULTRACODE:-}" ]; then
    EXTRA_ARGS+=(--settings '{"ultracode": true}')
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
    "${EXTRA_ARGS[@]}" \
    --dangerously-skip-permissions || EXIT_CODE=$?

# `finalize_run` writes the status file, applies the review-verdict
# override, and stashes the resolved exit code in FINAL_EXIT_CODE.
finalize_run "$EXIT_CODE"
exit "$FINAL_EXIT_CODE"
