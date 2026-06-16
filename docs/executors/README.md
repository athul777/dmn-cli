# Executor abstraction — notes

dmn's `AgentExecutor` interface (`src/executor/types.ts`) lets the
orchestrator drive a long-running headless CLI inside the runner
container without knowing which CLI it is. The interface was introduced
in POR-209 with one implementation (Claude Code) and validated in
POR-210 with a second (Codex). This directory documents what the
abstraction had to grow to support both, and what we deliberately left
out.

## The interface

```ts
interface AgentExecutor {
  readonly imageName: string;
  readonly templatePack: string;
  templateManifest(): TemplateManifestEntry[];
  buildRunArgs(task: ExecutorTaskArgs): string[];
  parseStatus(args: ParseStatusArgs): Promise<RunResult>;
}
```

Four moving parts, in order of how they're exercised at run time:

1. **`templatePack` + `templateManifest()`** — driven by `dmn init`,
   which copies every bundled executor's prompt templates from
   `templates/agents/<templatePack>/` into the consumer repo. The
   manifest is per-executor because the on-disk convention differs by
   CLI (Claude Code reads `.claude/commands/`; Codex has no
   slash-command directory and uses a generic `.dmn/prompts/`).

2. **`imageName`** — the default base image (e.g.
   `dmn-runner-base-claude`, `dmn-runner-base-codex`). Each consumer
   typically extends this with their own `FROM`-overlay containing
   project-specific tooling.

3. **`buildRunArgs(task)`** — the pure arg-builder. Returns the full
   `docker run ...` argv. The host-side mechanics (mounts, port
   publishing, container naming) are identical across executors; only
   the auth env vars and effort/model var names differ. Keeping
   `buildClaudeDockerRunArgs` and `buildCodexDockerRunArgs` side by
   side makes the diff between them the documentation of where the
   abstraction stretched.

4. **`parseStatus(args)`** — reads the status file the agent left
   behind and classifies the run. Identical between executors today
   because the runner's shared `dispatcher.sh` writes the same JSON
   shape regardless of which CLI ran inside. If a future executor
   chose to write its own format, this method is the seam.

## Per-executor notes

- **`claude-code.md`** — the first implementation, baseline.
- **`codex.md`** — the second implementation; what surprised us.

## Per-step overrides

By default, `dmn.config.ts`'s `executor` applies to the whole run. If it
is omitted, the workflow step's `agent_executor` is used. Operators can
override implementation and review independently for one run:

```bash
dmn run EX-42 \
  --implement-executor codex \
  --implement-runner-image example-runner-codex \
  --review-executor claude-code \
  --review-runner-image example-runner-claude
```

Model and effort have matching per-role flags:
`--implement-model`, `--review-model`, `--implement-effort`, and
`--review-effort`. Use runner-image overrides when the project needs
separate Docker overlays for different CLIs.
