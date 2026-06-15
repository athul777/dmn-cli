# Codex executor — abstraction findings

The Codex executor was deliberately built (POR-210) as the second
concrete `AgentExecutor` so we'd discover what assumptions the
abstraction had baked in around Claude Code before they ossified. This
document records what the second implementation forced into — or
deliberately out of — the abstraction.

## Differences that surfaced

### 1. Prompt-substitution location is per-CLI

**Claude Code** uses slash commands. The runner entrypoint hands
`claude` a literal `/implement-container POR-233` invocation, and Claude
Code's own argument-expansion machinery substitutes `POR-233` for the
template's `$ARGUMENTS` placeholder at the point of prompt assembly.

**Codex** has no slash-command convention. The runner entrypoint reads
the rendered template from `/workspace/.dmn/prompts/implement.md` and
must do the per-task substitution itself before passing the assembled
prompt to `codex exec`.

**What the abstraction grew:** the templates use a bash-style
`${TASK_IDENTIFIER}` placeholder that survives `dmn init`'s `{{...}}`
substitution pass. The runner entrypoint script does the final
substitution at container start. This is bespoke to Codex; the
Claude-side templates use `$ARGUMENTS` which Claude itself substitutes.

### 2. Auth wiring is shaped by the CLI's auth model

**Claude Code** supports two auth paths — an OAuth token
(`CLAUDE_CODE_OAUTH_TOKEN`) and a stateful `~/.claude.json` file that
holds session credentials and plugin state. The orchestrator passes both
because long runs may exhaust the OAuth token mid-task and Claude needs
to refresh it against the host-side config file.

**Codex** is API-key only (`OPENAI_API_KEY`). No host-side config file
to mount. The orchestrator's `executor.openaiApiKey` knob is the
entire auth surface.

**What the abstraction grew:** `ExecutorEnv` was extended with
`openaiApiKey` as a peer to `claudeOauthToken`. The orchestrator threads
both in unconditionally; the per-executor factory picks the one it
needs and ignores the other. Future executors that need a third kind of
secret will keep growing `ExecutorEnv`. We considered a generic
`secrets: Record<string, string>` field but rejected it — the typed
field names are part of the contract between cli.ts and the executor
factory, and a bag of strings would push that contract into runtime.

### 3. MCP config format differs

Claude Code reads `--mcp-config <path>` pointing at a JSON file.
Codex reads `~/.codex/config.toml` and its MCP servers are a TOML
section there.

**What the abstraction grew:** nothing in `AgentExecutor`. The per-
executor entrypoint script handles the format conversion. The
`mcp-config.json` in `dmn-runner-base-codex/` is purely documentation —
the entrypoint generates the real TOML at container start, folding in
`LINEAR_API_KEY` from the environment.

### 4. Project-local commands, skills, and agents are prompt-readable

Claude Code can discover project-local slash commands and skills from
`.claude/commands/`, `.claude/skills/`, and `.claude/agents/`. Codex receives a
single prompt string from `.dmn/prompts/`; it will not automatically treat
`/review`, `/post-session`, or `@agent-qa-lead` as invokable commands.

**What the abstraction grew:** nothing yet. The Codex templates must carry
the workflow rules they need directly, and when a project-specific workflow
is important the prompt tells Codex to read the relevant `.codex/commands/`,
`.codex/skills/`, or `.codex/agents/` file and follow it manually. Consumer
repos can mirror their `.claude` assets into the corresponding `.codex`
directories for Codex-facing discovery, with `.claude/...` retained as a
compatibility fallback. This is why the Codex review prompt mirrors the mature
Claude review-container flow instead of assuming `/review-container` exists.

### 5. Effort/model env var names

We renamed `CLAUDE_EFFORT` / `CLAUDE_MODEL` to `CODEX_EFFORT` /
`CODEX_MODEL` rather than reuse the names. Rationale: a future workflow
that runs implement-with-claude → review-with-codex would otherwise
share an env var across two different CLIs with different valid value
spaces (Claude's `--effort max` vs Codex's `reasoning_effort=high`).
Per-executor names keep the contract local to each CLI.

## Differences we considered but did NOT bake in

### Per-step executor selection

The workflow YAML names `agent_executor: claude-code` per step, but
v1 (POR-209) does not dispatch on it — the executor is chosen once at
the CLI layer via `dmn.config.ts`. POR-210 left this alone deliberately:
the work to make per-step executor selection real is a separate concern,
and forcing it here would couple the AgentExecutor abstraction to the
workflow executor's lifecycle. Best done in its own issue once we have
a real motivating workflow that wants two executors in one task.

### Output-format/stream parsing

Claude Code supports `--output-format stream-json` for structured
output the orchestrator could parse. Codex's headless-mode output is
unstructured. We did not abstract over this: the status file
(`.dmn-status.json`) is the only structured-output contract both
executors are required to honor, and that is owned by the shared
`dispatcher.sh`, not the agent CLI.

### Tool registration

Both CLIs expose tool/function calling through MCP. We did not put a
"register these tools" method on `AgentExecutor` — the MCP config (or
TOML equivalent) is per-executor wiring inside the runner image and the
abstraction would only add ceremony.

## Verifying the second executor end to end

This PR ships the code, base image, templates, and tests. Driving a
real Linear issue from queued → done with Codex requires:

1. An `OPENAI_API_KEY` on the host (`export OPENAI_API_KEY=sk-...`).
2. The codex base image built: `docker build -t dmn-runner-base-codex
   dmn-runner-base-codex/` (after building `dmn-runner-common`).
3. A project config with `executor: { type: "codex", model: "gpt-5" }`.
4. `dmn init` in the consumer repo (renders prompts to
   `.dmn/prompts/`).
5. `dmn run <issue-id>` to drive a real issue through the workflow.

The orchestrator itself does not gatekeep on `OPENAI_API_KEY`
availability beyond logging a warning — the runner container surfaces
the auth failure through the status file the same way any other
in-container failure would.
