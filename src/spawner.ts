// Host-side process spawner. Two responsibilities:
//
//   1. git worktree lifecycle — create/remove the per-task worktree, since
//      "host owns git, container owns runtime" per the design plan.
//   2. docker run — spawn the per-project runner container with the
//      arguments built by the AgentExecutor (Claude Code today; Codex /
//      Aider / Antigravity / Goose tomorrow). The spawner itself is now
//      executor-agnostic: it asks `executor.buildRunArgs(task)` for the
//      argv and runs it, piping output to a log file the orchestrator can
//      hand back via notifier.logPath().
//
// Both halves are split into a *pure* arg-builder (testable, no I/O) and
// a thin executor that calls out to a `runner` function. The default
// runner uses Bun.spawn; tests inject a mock to assert what would have
// been invoked.

import { promises as fs } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { AgentExecutor, ExecutorTaskArgs } from "./executor/types.ts";
import {
    DEFAULT_CLAUDE_CONFIG_FILE,
    DEFAULT_CLAUDE_DIR,
} from "./executor/claude-code.ts";

// Re-exports so existing callers (cli.ts) keep their import path.
export { DEFAULT_CLAUDE_CONFIG_FILE, DEFAULT_CLAUDE_DIR };

export type RunnerFn = (
    cmd: string[],
    opts: { cwd?: string; logFile?: string; env?: Record<string, string> },
) => Promise<{ exitCode: number }>;

export type WorktreeArgs = {
    repoRoot: string;
    slug: string;
    phaseBranch: string;
};

export const DEFAULT_BUN_CACHE_DIR = join(homedir(), ".bun", "install", "cache");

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
 * Spawn the runner container by delegating arg construction to the
 * executor and piping output to the provided log file. The actual
 * `docker run ...` argv is owned by `executor.buildRunArgs`.
 */
export async function spawnContainer(
    executor: AgentExecutor,
    task: ExecutorTaskArgs,
    opts: { logFile?: string },
    deps: { runner?: RunnerFn } = {},
): Promise<{ exitCode: number }> {
    const runner = deps.runner ?? defaultRunner;
    const cmd = executor.buildRunArgs(task);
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
