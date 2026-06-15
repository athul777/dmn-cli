// CodexExecutor — the AgentExecutor implementation for OpenAI's `codex`
// CLI. Second concrete executor (the first is Claude Code); built per
// POR-210 to validate the AgentExecutor abstraction by forcing the
// leaks out before they ossify around a single CLI.
//
// What's the same as Claude Code:
//   - Status-file format and exit-code semantics (shared dispatcher.sh).
//   - parseStatus delegates to the same `watcher.ts` helpers.
//   - Mounts: worktree → /workspace, repo-root → repo-root, bun cache.
//   - DMN_* env vars driving the in-container dispatcher.
//
// What's different (these are the abstraction leaks the second executor
// surfaced — see docs/executors/codex.md):
//   - Auth: Codex can use either OPENAI_API_KEY or a ChatGPT login state
//     file from ~/.codex/auth.json. When the host auth file is available
//     the orchestrator mounts it read-only at a neutral path and the
//     entrypoint copies it into Codex's writable home before `codex exec`.
//   - Prompt contract: Codex has no slash-command convention. The runner
//     entrypoint reads the rendered template from /workspace/.dmn/prompts/
//     and passes the substituted prompt to `codex exec` directly. The
//     LINEAR_ID / PR_NUMBER substitution that Claude Code defers to its
//     own slash-command argument expansion happens in the entrypoint
//     script for Codex.
//   - Effort/model env vars are renamed (CODEX_MODEL / CODEX_EFFORT)
//     so a project can run a multi-executor workflow without env clashes.

import { homedir } from "node:os";
import { join } from "node:path";
import type {
    AgentExecutor,
    ExecutorTaskArgs,
    ParseStatusArgs,
    RunResult,
    TemplateManifestEntry,
} from "./types.ts";
import { classifyOutcome, readReviewVerdict, readStatus } from "../watcher.ts";

export const CODEX_BASE_IMAGE = "dmn-runner-base-codex";
export const CODEX_TEMPLATE_PACK = "codex";
export const DEFAULT_CODEX_AUTH_FILE = join(homedir(), ".codex", "auth.json");
export const CODEX_TEMPLATE_MANIFEST: TemplateManifestEntry[] = [
    // Codex has no slash-command directory; render to a generic location
    // the codex entrypoint can read. `.dmn/prompts/` is intentionally
    // outside `.claude/commands/` so a project can have both executors
    // wired up without one stomping the other's prompt files.
    {
        src: "implement.template.md",
        out: ".dmn/prompts/implement.md",
    },
    {
        src: "review.template.md",
        out: ".dmn/prompts/review.md",
    },
];

export type CodexExecutorOptions = {
    /** Base image to docker-run when the project hasn't supplied a custom
     *  overlay. Defaults to `dmn-runner-base-codex`. */
    imageName?: string;
    /** When set, forwarded as OPENAI_API_KEY — API-billing fallback path. */
    openaiApiKey?: string;
    /** Absolute host path to Codex's ChatGPT login auth file, mounted at
     *  /tmp/codex-host-auth.json:ro and copied into /home/dmn/.codex/auth.json
     *  by the entrypoint before `codex exec`. */
    codexAuthFile?: string;
    /** Codex model id to use. Defaults to whatever the entrypoint script
     *  hardcodes if unset. */
    model?: string;
    /** Codex effort level, passed as CODEX_EFFORT env var. */
    effort?: string;
};

export function createCodexExecutor(
    opts: CodexExecutorOptions = {},
): AgentExecutor {
    const imageName = opts.imageName ?? CODEX_BASE_IMAGE;

    return {
        imageName,
        templatePack: CODEX_TEMPLATE_PACK,
        templateManifest(): TemplateManifestEntry[] {
            return CODEX_TEMPLATE_MANIFEST;
        },
        buildRunArgs(task: ExecutorTaskArgs): string[] {
            return buildCodexDockerRunArgs(task, {
                openaiApiKey: opts.openaiApiKey,
                codexAuthFile: opts.codexAuthFile,
                effort: opts.effort,
                model: opts.model,
            });
        },
        async parseStatus(args: ParseStatusArgs): Promise<RunResult> {
            // Identical to Claude Code: the status-file format is owned
            // by the shared dispatcher.sh, not the per-executor CLI.
            const status = await readStatus(args.worktreeDir, args.statusFile);
            const verdict = args.taskType === "review"
                ? await readReviewVerdict(args.worktreeDir, args.verdictFile)
                : null;
            const outcome = classifyOutcome({ exitCode: args.exitCode, status });
            return {
                outcome,
                status,
                verdict,
                error: status?.error ||
                    (status === null
                        ? `runner container exited ${args.exitCode} with no status file`
                        : undefined),
            };
        },
    };
}

type CodexRunArgs = {
    openaiApiKey?: string;
    codexAuthFile?: string;
    effort?: string;
    model?: string;
};

/**
 * Pure arg-builder. Returns the full `docker run ...` argv for a Codex
 * container. Kept pure so tests assert mounts/env/port mapping without
 * invoking docker.
 *
 * Mirrors `buildClaudeDockerRunArgs` deliberately: the host-side
 * mechanics (workspace/repo/bun mounts, port publishing, container naming)
 * are identical across executors; the CLI-specific auth wiring and
 * effort/model var names differ. Keeping the two functions side by side
 * makes the diff between them the documentation of where the abstraction
 * had to stretch.
 */
export function buildCodexDockerRunArgs(
    task: ExecutorTaskArgs,
    opts: CodexRunArgs,
): string[] {
    const env: Record<string, string> = {
        DMN_TASK_TYPE: task.taskType,
        DMN_STATUS_FILE: task.statusFile,
        DMN_VERDICT_FILE: task.verdictFile,
        DMN_DEV_SERVERS_JSON: JSON.stringify(task.devServers),
        GH_TOKEN: task.ghToken,
    };
    if (task.taskType === "implement") {
        if (!task.linearId) {
            throw new Error("linearId is required for implement tasks");
        }
        env.LINEAR_ID = task.linearId;
    }
    if (task.taskType === "review") {
        if (task.prNumber === undefined) {
            throw new Error("prNumber is required for review tasks");
        }
        env.PR_NUMBER = String(task.prNumber);
    }
    if (opts.openaiApiKey) {
        env.OPENAI_API_KEY = opts.openaiApiKey;
    }
    if (task.linearApiKey) {
        env.LINEAR_API_KEY = task.linearApiKey;
    }
    if (opts.effort) {
        env.CODEX_EFFORT = opts.effort;
    }
    if (opts.model) {
        env.CODEX_MODEL = opts.model;
    }

    const cmd: string[] = [
        "docker",
        "run",
        "--rm",
        "--name",
        task.containerName,
        "-v",
        `${task.worktreeDir}:/workspace`,
        // Mount the repo root at the same absolute path so git worktree
        // gitdir pointers (which embed host-absolute paths) resolve inside
        // the container.
        "-v",
        `${task.repoRoot}:${task.repoRoot}`,
    ];

    if (opts.codexAuthFile) {
        // Mount the host ChatGPT-login auth file to a neutral read-only
        // path. The entrypoint copies it into Codex's writable home so the
        // CLI can refresh or rewrite state without hitting EROFS.
        cmd.push(
            "-v",
            `${opts.codexAuthFile}:/tmp/codex-host-auth.json:ro`,
        );
    }

    cmd.push(
        "-v",
        `${task.bunCacheDir}:/home/dmn/.bun/install/cache`,
    );

    if (task.taskType === "implement") {
        // Shift only the host side; the in-container port is left intact so
        // health checks (which target the container) are unaffected. 0 when
        // unset → byte-for-byte identical mappings.
        const hostPortOffset = task.hostPortOffset ?? 0;
        if (task.devServers.length > 0) {
            for (const ds of task.devServers) {
                const containerPort = ds.port ?? derivePortFromUrl(ds.url);
                if (containerPort !== null) {
                    const hostPort = (ds.hostPort ?? containerPort) + hostPortOffset;
                    cmd.push("-p", `${hostPort}:${containerPort}`);
                }
            }
        } else if (task.publishDevPort) {
            cmd.push("-p", `${5173 + hostPortOffset}:5173`);
        }
    }

    for (const [k, v] of Object.entries(env)) {
        cmd.push("-e", `${k}=${v}`);
    }

    cmd.push(task.image);
    return cmd;
}

function derivePortFromUrl(url: string): number | null {
    try {
        const parsed = new URL(url);
        if (parsed.port) return parseInt(parsed.port, 10);
        if (parsed.protocol === "http:") return 80;
        if (parsed.protocol === "https:") return 443;
        return null;
    } catch {
        return null;
    }
}
