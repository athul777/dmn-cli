// Host-side process spawner. Two responsibilities:
//
//   1. git worktree lifecycle — create/remove the per-task worktree, since
//      "host owns git, container owns runtime" per the design plan.
//   2. docker run — spawn the per-project runner container with the right
//      mounts, env vars, and port mapping, and pipe its output to a log
//      file the orchestrator can hand back via notifier.logPath().
//
// Both halves are split into a *pure* arg-builder (testable, no I/O) and
// a thin executor that calls out to a `runner` function. The default
// runner uses Bun.spawn; tests inject a mock to assert what would have
// been invoked.

import { promises as fs } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { DevServerConfig } from "./config.ts";

export type RunnerFn = (
    cmd: string[],
    opts: { cwd?: string; logFile?: string; env?: Record<string, string> },
) => Promise<{ exitCode: number }>;

export type WorktreeArgs = {
    repoRoot: string;
    slug: string;
    phaseBranch: string;
};

export type DockerSpawnArgs = {
    image: string;
    taskType: "implement" | "review";
    /** Required when taskType === "implement". */
    linearId?: string;
    /** Required when taskType === "review". */
    prNumber?: number;
    ghToken: string;
    /** When set, forwarded as CLAUDE_CODE_OAUTH_TOKEN — primary auth path. */
    claudeOauthToken?: string;
    /** When set, forwarded as LINEAR_API_KEY for the in-container linear MCP. */
    linearApiKey?: string;
    /** Absolute host path to ~/.claude (mounted read-only as fallback auth). */
    claudeDir: string;
    /** Absolute host path to bun's install cache (shared volume, writable). */
    bunCacheDir: string;
    /** Absolute host path to the per-task worktree (mounted at /workspace). */
    worktreeDir: string;
    /**
     * Absolute host path to the repo root. Mounted at the same path inside
     * the container so git worktree gitdir pointers (which embed absolute host
     * paths) resolve correctly.
     */
    repoRoot: string;
    /** Stable name to give the container so `docker kill` can target it. */
    containerName: string;
    /**
     * Dev servers declared in the project's dmn.config.ts. When taskType
     * is "implement" the orchestrator publishes one host port per entry
     * so browser-based verification can reach the running app.
     */
    devServers: DevServerConfig[];
    /**
     * Fallback toggle when `devServers` is empty. Mirrors the legacy
     * `publishDevPort` boolean from mandala-orch — publishes 5173:5173.
     * Configs that declare `devServers` no longer need this flag.
     */
    publishDevPort: boolean;
    /** Status filename the runner writes to inside the worktree. */
    statusFile: string;
    /** Review verdict filename the runner writes to inside the worktree. */
    verdictFile: string;
    /** Claude effort level passed as CLAUDE_EFFORT env var. Defaults to "max" in container. */
    effort?: string;
};

export const DEFAULT_BUN_CACHE_DIR = join(homedir(), ".bun", "install", "cache");
export const DEFAULT_CLAUDE_DIR = join(homedir(), ".claude");
export const DEFAULT_CLAUDE_CONFIG_FILE = join(homedir(), ".claude.json");

// ─────────── git worktree ───────────

export function buildGitWorktreeAddArgs(args: WorktreeArgs): string[] {
    const path = join(".worktrees", args.slug);
    // -B (force-create) instead of -b: on retry the worktree directory has been
    // removed but the local branch persists, and -b would fail with "branch
    // already exists". -B resets it to origin/<phase> so each attempt starts
    // from a clean phase-branch tip.
    return [
        "git",
        "worktree",
        "add",
        path,
        "-B",
        args.slug,
        `origin/${args.phaseBranch}`,
    ];
}

export function buildGitWorktreeRemoveArgs(slug: string): string[] {
    return ["git", "worktree", "remove", join(".worktrees", slug), "--force"];
}

export async function addWorktree(
    args: WorktreeArgs,
    deps: { runner?: RunnerFn } = {},
): Promise<void> {
    const runner = deps.runner ?? defaultRunner;
    const cmd = buildGitWorktreeAddArgs(args);
    const { exitCode } = await runner(cmd, { cwd: args.repoRoot });
    if (exitCode !== 0) {
        throw new Error(
            `git worktree add failed (exit ${exitCode}): ${cmd.join(" ")}`,
        );
    }
}

export async function removeWorktree(
    args: { repoRoot: string; slug: string },
    deps: { runner?: RunnerFn } = {},
): Promise<void> {
    const runner = deps.runner ?? defaultRunner;
    const cmd = buildGitWorktreeRemoveArgs(args.slug);
    // Removal is best-effort; the orchestrator may call this after a crash
    // when the worktree is already gone, and we should not throw on that.
    await runner(cmd, { cwd: args.repoRoot });
}

// ─────────── docker run ───────────

/**
 * Pure arg-builder. Returns the full `docker run ...` argv that spawnContainer
 * would execute. Kept pure so tests can assert mounts/env/port mapping
 * without invoking docker.
 */
export function buildDockerRunArgs(args: DockerSpawnArgs): string[] {
    const env: Record<string, string> = {
        DMN_TASK_TYPE: args.taskType,
        DMN_STATUS_FILE: args.statusFile,
        DMN_VERDICT_FILE: args.verdictFile,
        DMN_DEV_SERVERS_JSON: JSON.stringify(args.devServers),
        GH_TOKEN: args.ghToken,
    };
    if (args.taskType === "implement") {
        if (!args.linearId) {
            throw new Error("linearId is required for implement tasks");
        }
        env.LINEAR_ID = args.linearId;
    }
    if (args.taskType === "review") {
        if (args.prNumber === undefined) {
            throw new Error("prNumber is required for review tasks");
        }
        env.PR_NUMBER = String(args.prNumber);
    }
    if (args.claudeOauthToken) {
        env.CLAUDE_CODE_OAUTH_TOKEN = args.claudeOauthToken;
    }
    if (args.linearApiKey) {
        env.LINEAR_API_KEY = args.linearApiKey;
    }
    if (args.effort) {
        env.CLAUDE_EFFORT = args.effort;
    }

    const cmd: string[] = [
        "docker",
        "run",
        "--rm",
        "--name",
        args.containerName,
        // Mounts.
        "-v",
        `${args.worktreeDir}:/workspace`,
        // Mount the repo root at the same absolute path so git worktree
        // gitdir pointers (which embed host-absolute paths) resolve inside
        // the container.
        "-v",
        `${args.repoRoot}:${args.repoRoot}`,
        // Mount the host ~/.claude.json to a neutral read-only path; the
        // entrypoint copies it to the real location before Claude starts so
        // Claude Code gets a writable config file and doesn't hit EROFS.
        "-v",
        `${join(dirname(args.claudeDir), ".claude.json")}:/tmp/claude-host-config.json:ro`,
        "-v",
        `${args.bunCacheDir}:/home/dmn/.bun/install/cache`,
    ];

    if (args.taskType === "implement") {
        if (args.devServers.length > 0) {
            for (const ds of args.devServers) {
                const port = ds.port ?? derivePortFromUrl(ds.url);
                if (port !== null) {
                    cmd.push("-p", `${port}:${port}`);
                }
            }
        } else if (args.publishDevPort) {
            cmd.push("-p", "5173:5173");
        }
    }

    for (const [k, v] of Object.entries(env)) {
        cmd.push("-e", `${k}=${v}`);
    }

    cmd.push(args.image);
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

export async function spawnContainer(
    args: DockerSpawnArgs,
    opts: { logFile?: string },
    deps: { runner?: RunnerFn } = {},
): Promise<{ exitCode: number }> {
    const runner = deps.runner ?? defaultRunner;
    const cmd = buildDockerRunArgs(args);
    return await runner(cmd, { logFile: opts.logFile });
}

// ─────────── default runner ───────────

async function defaultRunner(
    cmd: string[],
    opts: { cwd?: string; logFile?: string; env?: Record<string, string> },
): Promise<{ exitCode: number }> {
    let stdout: "inherit" | number = "inherit";
    let stderr: "inherit" | number = "inherit";
    let logHandle: fs.FileHandle | null = null;
    if (opts.logFile) {
        await fs.mkdir(join(opts.logFile, ".."), { recursive: true });
        logHandle = await fs.open(opts.logFile, "a");
        stdout = logHandle.fd;
        stderr = logHandle.fd;
    }
    try {
        const proc = Bun.spawn(cmd, {
            cwd: opts.cwd,
            env: opts.env ? { ...process.env, ...opts.env } : process.env,
            stdout,
            stderr,
            stdin: "ignore",
        });
        const exitCode = await proc.exited;
        return { exitCode };
    } finally {
        if (logHandle) await logHandle.close();
    }
}
