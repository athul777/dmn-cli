// AgentExecutor — abstraction layer between the orchestrator and the agent
// CLI that does the work inside the container (Claude Code today; Codex,
// Aider, Antigravity, Goose tomorrow). Each executor encapsulates:
//
//   1. Mechanics — what base image to layer on, what env vars and mounts
//      the container needs, what the agent's process invocation looks like.
//   2. Output contract — how the orchestrator reads the post-run status/
//      verdict files the agent left behind.
//
// The prompt contract (slash commands for Claude vs. raw prompts for Codex
// vs. chat transcripts for Aider) is handled by the executor's template
// pack and lives under `templates/agents/<templatePack>/`.

import type { DevServerConfig } from "../config.ts";
import type { Skill } from "../skills/types.ts";
import type { StatusFile } from "../watcher.ts";

/**
 * Per-task arguments the orchestrator hands to the executor. Everything
 * here is generic across executors; executor-specific options (Claude
 * OAuth token, model name, effort level, …) live in the executor's
 * closure, captured at construction.
 */
export type ExecutorTaskArgs = {
    /** Project-specific image to docker-run. Typically a thin FROM-overlay
     *  on top of `executor.imageName`. */
    image: string;
    taskType: "implement" | "review";
    /** Required when taskType === "implement". */
    linearId?: string;
    /** Required when taskType === "review". */
    prNumber?: number;
    ghToken: string;
    /** When set, forwarded as LINEAR_API_KEY for the in-container linear MCP. */
    linearApiKey?: string;
    /** Absolute host path to bun's install cache (shared volume, writable). */
    bunCacheDir: string;
    /** Absolute host path to the per-task worktree (mounted at /workspace). */
    worktreeDir: string;
    /** Absolute host path to the repo root. Mounted at the same path inside
     *  the container so git worktree gitdir pointers resolve correctly. */
    repoRoot: string;
    /** Stable name to give the container so `docker kill` can target it. */
    containerName: string;
    /** Dev servers declared in the project's dmn.config.ts. */
    devServers: DevServerConfig[];
    /** Fallback toggle when `devServers` is empty — publishes 5173:5173. */
    publishDevPort: boolean;
    /** Status filename the runner writes to inside the worktree. */
    statusFile: string;
    /** Review verdict filename the runner writes to inside the worktree. */
    verdictFile: string;
    /** Skill records attached to this step (resolved + env-filtered by
     *  the orchestrator). Serialised into the container as
     *  `DMN_SKILLS_JSON`, where the entrypoint expands them into a
     *  generated `mcp-config.json`. Empty array means no MCP servers
     *  are attached — the entrypoint falls back to the bundled static
     *  config in that case. */
    skills: Skill[];
};

/**
 * Result of parsing what the agent left behind after a container exit.
 * Buckets the outcome into the three classes the orchestrator's runLoop
 * cares about (`ok` → done, `failed` → strike, `transient` → retry without
 * incrementing the strike counter).
 */
export type RunResult = {
    outcome: "ok" | "failed" | "transient";
    /** Raw status JSON the agent wrote, or null if the container died first. */
    status: StatusFile | null;
    /** Review verdict, when applicable. */
    verdict: "approved" | "changes_needed" | null;
    /** Human-readable error string surfaced in needs-human escalation. */
    error?: string;
};

/**
 * Arguments to parseStatus — everything the executor needs to read what
 * the container left behind on disk and classify the run.
 */
export type ParseStatusArgs = {
    worktreeDir: string;
    statusFile: string;
    verdictFile: string;
    /** Docker exit code of the runner container. */
    exitCode: number;
    taskType: "implement" | "review";
};

export interface AgentExecutor {
    /** Default base image this executor is layered onto (informational —
     *  the actual image to run comes from `task.image`, which is typically
     *  the project's FROM-overlay on top of this base). */
    readonly imageName: string;
    /** Directory under `templates/agents/<name>/` that holds the slash-
     *  command / prompt templates for this executor's CLI. */
    readonly templatePack: string;
    /** Build the full `docker run ...` argv for a single task. Pure
     *  function: no I/O, no side effects, just argv construction. */
    buildRunArgs(task: ExecutorTaskArgs): string[];
    /** Read the worktree's post-run artifacts and classify the outcome.
     *  Each executor owns this because the file formats and exit-code
     *  conventions may differ across agent CLIs. */
    parseStatus(args: ParseStatusArgs): Promise<RunResult>;
}
