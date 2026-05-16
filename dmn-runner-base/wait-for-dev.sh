#!/usr/bin/env bash
# Polls the SvelteKit dev server until it returns 200, or aborts after timeout.
# Used by the entrypoint before invoking claude on UI-touching tasks.
set -euo pipefail

DEV_URL="${DEV_URL:-http://localhost:5173/}"
TIMEOUT="${WAIT_FOR_DEV_TIMEOUT:-180}"

echo "waiting for dev server at ${DEV_URL} (timeout: ${TIMEOUT}s)..."
start=$(date +%s)
while true; do
    if curl -sf -o /dev/null "$DEV_URL"; then
        elapsed=$(($(date +%s) - start))
        echo "dev server ready after ${elapsed}s"
        exit 0
    fi
    elapsed=$(($(date +%s) - start))
    if [ "$elapsed" -ge "$TIMEOUT" ]; then
        echo "error: dev server did not respond at ${DEV_URL} within ${TIMEOUT}s" >&2
        exit 1
    fi
    sleep 1
done
