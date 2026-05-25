# Claude Code executor — baseline notes

Claude Code (`@anthropic-ai/claude-code`) was the first concrete
`AgentExecutor`. Until POR-210 (the Codex executor) it was the only
implementation, so what's here doubled as the abstraction itself.

## Wiring summary

- **Base image:** `dmn-runner-base-claude` (layers `claude` CLI on
  top of `dmn-runner-common`).
- **Template pack:** `claude-code`. Templates render into
  `.claude/commands/implement-container.md` and
  `.claude/commands/review-container.md`.
- **Prompt invocation:** the entrypoint runs
  `claude -p "/implement-container $LINEAR_ID"`. The orchestrator
  never inlines the prompt text itself — Claude Code's argument
  expansion does that against the rendered slash-command file.
- **Auth:** `CLAUDE_CODE_OAUTH_TOKEN` env var (primary). The host's
  `~/.claude.json` is mounted read-only at
  `/tmp/claude-host-config.json` and copied into place by the
  entrypoint so Claude has a writable config for token refresh.
- **MCP servers:** Linear (when `LINEAR_API_KEY` is set) and any skills
  attached to the workflow step. Config rendered into
  `/tmp/mcp-config.json` and passed via `--mcp-config`.
- **Effort/model:** `CLAUDE_EFFORT` (default `max`), `CLAUDE_MODEL`
  (default `claude-opus-4-7`).

## Status-file contract

Owned by `dmn-runner-common/lib/dispatcher.sh`, not by Claude itself.
The shared dispatcher writes `.dmn-status.json` on every exit path
via an ERR + EXIT trap, so the orchestrator always has a structured
outcome to read regardless of how the CLI terminated.

This is why `parseStatus` is identical in the Claude and Codex
executors today.

## Why "claude-code" is the default

`createExecutor` defaults to `claude-code` when the consumer's
`dmn.config.ts` has no `executor` field. This preserves the
pre-POR-209 behavior for projects that haven't migrated their config
yet. Removing the default and forcing every config to declare an
executor is fine to do later — it's a one-line change in
`executor/index.ts`.
