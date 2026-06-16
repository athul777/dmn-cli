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

**Codex** supports two host auth paths in dmn:

- ChatGPT-plan login state from `~/.codex/auth.json`, created by
  `codex login`. The host can point dmn at it explicitly with
  `CODEX_AUTH_FILE`, or dmn will use `$HOME/.codex/auth.json` when that
  file exists.
- API billing through `OPENAI_API_KEY`, preserved as a fallback for
  operators who intentionally want key-based usage.

When a Codex auth file is available, the orchestrator mounts it
read-only at `/tmp/codex-host-auth.json`. The Codex runner entrypoint
copies it into `/home/dmn/.codex/auth.json` before `codex exec` so the
CLI sees the same state shape it expects from `codex login`, without
requiring browser interaction inside the container.

**What the abstraction grew:** `ExecutorEnv` was extended with
`codexAuthFile` and `openaiApiKey` as peers to `claudeOauthToken`. The
orchestrator threads executor-specific runtime auth in unconditionally;
the per-executor factory picks the values it needs and ignores the
others. Future executors that need a third kind of secret will keep
growing `ExecutorEnv`. We considered a generic `secrets:
Record<string, string>` field but rejected it — the typed field names
are part of the contract between cli.ts and the executor factory, and a
bag of strings would push that contract into runtime.

### 3. MCP config format differs

Claude Code reads `--mcp-config <path>` pointing at a JSON file.
Codex reads `~/.codex/config.toml` and its MCP servers are a TOML
section there.

**What the abstraction grew:** nothing in `AgentExecutor`. The per-
executor entrypoint script handles the format conversion. The
`mcp-config.json` in `dmn-runner-base-codex/` is purely documentation —
the entrypoint generates the real TOML at container start, folding in
`LINEAR_API_KEY` from the environment.

### 4. Effort/model env var names

We renamed `CLAUDE_EFFORT` / `CLAUDE_MODEL` to `CODEX_EFFORT` /
`CODEX_MODEL` rather than reuse the names. Rationale: a future workflow
that runs implement-with-claude → review-with-codex would otherwise
share an env var across two different CLIs with different valid value
spaces (Claude's `--effort max` vs Codex's `reasoning_effort=high`).
Per-executor names keep the contract local to each CLI.

## Differences we considered but did NOT bake in

### Per-step executor selection

`dmn run` and `dmn run-phase` can override implementation and review
executor settings independently for one invocation:

```bash
dmn run EX-42 \
  --implement-executor codex \
  --implement-model gpt-5 \
  --implement-effort high \
  --implement-runner-image example-runner-codex \
  --review-executor claude-code \
  --review-model claude-opus-4-7 \
  --review-effort max \
  --review-runner-image example-runner-claude
```

Precedence is: per-role CLI override, then `dmn.config.ts`'s global
`executor`, then the workflow step's `agent_executor`. The runner image
is still `config.runnerImage` unless overridden per role. In practice,
mixed Codex/Claude runs usually need distinct project runner images so
each image has the matching CLI and entrypoint.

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

1. Host Codex login state:

   ```bash
   codex login
   codex login status
   export CODEX_AUTH_FILE="$HOME/.codex/auth.json"
   ```

   `OPENAI_API_KEY` remains optional as an API-billing fallback.
2. The Codex base image built: `docker build -t dmn-runner-base-codex
   dmn-runner-base-codex/` (after building `dmn-runner-common`).
3. A project config with `executor: { type: "codex", model: "gpt-5" }`,
   or per-run `--implement-executor codex` / `--review-executor codex`
   flags.
4. `dmn init` in the consumer repo. It renders both Claude Code and
   Codex prompt packs so mixed workflows have all prompt files available.
5. `dmn run --dry-run <issue-id>` to confirm the docker argv includes
   placeholder Codex auth-file/API-key wiring without real secrets.
6. A container auth smoke test after rebuilding the image:

   ```bash
   docker run --rm \
     -e DMN_CODEX_LOGIN_STATUS_ONLY=1 \
     -v "$CODEX_AUTH_FILE:/tmp/codex-host-auth.json:ro" \
     dmn-runner-base-codex
   ```

   The command should report the ChatGPT login status without
   `OPENAI_API_KEY` set.
7. A minimal non-mutating `codex exec` prompt in a throwaway workspace
   using the rebuilt runner, proving headless execution works with the
   copied auth file alone.
8. `dmn run <issue-id>` to drive a real issue through the workflow.

The orchestrator itself does not gatekeep on Codex auth availability
beyond logging a warning when neither a ChatGPT auth file nor
`OPENAI_API_KEY` is available — the runner container surfaces any auth
failure through the status file the same way any other in-container
failure would.
