// Glue between the abstract Watch component and the concrete drivers
// (orchestrator's `active-run.json`, MCP `FsRunStore`, docker kill, the
// `dmn issue show` / `dmn diff` subprocesses). Keeping these on the
// host side leaves the component itself testable in isolation — every
// effect surface here would otherwise need to be mocked in the
// rendering tests.

import { spawnSync } from "node:child_process";
import { readActiveRun, writeActiveRun, type StateDirs } from "../state.ts";
import { type RunStore } from "../mcp/run-store.ts";
import {
    DEFAULT_STATUS_FILE,
    DEFAULT_VERDICT_FILE,
    readReviewVerdict,
    readStatus,
} from "../watcher.ts";
import {
    computeTotals,
    loadRuns,
    readLogTail,
    type LoadRunsOpts,
} from "./runs.ts";
import type { WatchActions } from "./Watch.tsx";
import type { VerdictOverlay, WatchRun } from "./types.ts";

export type HostDeps = {
    loadOpts: LoadRunsOpts;
    /** Direct handle on the MCP run store so we can write a per-run
     *  halt sentinel without re-reading the record. */
    mcpRunStore: RunStore;
    /** Orchestrator state directories — used for the CLI-side halt
     *  (sets `active-run.json::status = halted`) and the kill path. */
    stateDirs: StateDirs;
    /** Filename of the runner's status JSON. Defaults to
     *  `.dmn-status.json`. */
    statusFile?: string;
    /** Filename of the runner's verdict file. Defaults to
     *  `.dmn-review-verdict`. */
    verdictFile?: string;
    /** Docker binary path. Tests inject a fake that records the argv
     *  without spawning. Defaults to "docker" on $PATH. */
    docker?: string;
    /** Process-spawn seam — tests substitute a deterministic fake. */
    spawn?: (cmd: string[]) => { status: number | null; stderr: string };
};

/** Build a `WatchActions` facade from real disk/process deps. Pure
 *  factory; no I/O until the returned methods are called. */
export function createWatchActions(deps: HostDeps): WatchActions {
    const docker = deps.docker ?? "docker";
    const spawn = deps.spawn ?? defaultSpawn;
    const statusFile = deps.statusFile ?? DEFAULT_STATUS_FILE;
    const verdictFile = deps.verdictFile ?? DEFAULT_VERDICT_FILE;

    return {
        async loadRuns() {
            const runs = await loadRuns(deps.loadOpts);
            const totals = computeTotals(runs);
            return { runs, totals };
        },

        async loadLog(run) {
            if (run.logPath === null) return "";
            return await readLogTail(run.logPath);
        },

        async openIssue(run) {
            return await runDmnSubcommand(["issue", "show", run.issueId]);
        },

        async showDiff(run) {
            return await runDmnSubcommand(["diff", run.issueId]);
        },

        async pauseRun(run) {
            if (run.source === "mcp") {
                const mcpRunId = mcpRunIdFrom(run);
                await deps.mcpRunStore.setHalt(mcpRunId);
                return `halt requested for MCP run ${mcpRunId}`;
            }
            // CLI runs: write `halted` to active-run.json (same effect as
            // `dmn halt`). The orchestrator polls the file between
            // tasks and exits gracefully.
            const ar = await readActiveRun(deps.stateDirs);
            if (ar === null) {
                throw new Error("no active run on disk");
            }
            ar.status = "halted";
            await writeActiveRun(ar, deps.stateDirs);
            return `halt requested for orchestrator run ${ar.run_id}`;
        },

        async killRun(run) {
            if (run.source === "mcp") {
                const mcpRunId = mcpRunIdFrom(run);
                await deps.mcpRunStore.setHalt(mcpRunId);
                return `halt requested for MCP run ${mcpRunId} (no container to kill)`;
            }
            // CLI runs: mark task needs_human, then docker kill. Order
            // matters — write the persisted state first so the
            // orchestrator does not classify the SIGKILL as a
            // retryable transient failure.
            const ar = await readActiveRun(deps.stateDirs);
            if (ar === null) {
                throw new Error("no active run on disk");
            }
            const task = ar.tasks.find((t) => t.id === run.issueId);
            if (!task) {
                throw new Error(
                    `task ${run.issueId} not found in active run ${ar.run_id}`,
                );
            }
            if (task.status !== "in_progress") {
                throw new Error(
                    `task ${run.issueId} is not in_progress (status=${task.status}); refusing to kill`,
                );
            }
            const containerId = task.container_id;
            task.status = "needs_human";
            task.last_error = `killed from watch TUI at ${new Date().toISOString()}`;
            await writeActiveRun(ar, deps.stateDirs);
            if (containerId === null) {
                return `task ${run.issueId} marked needs_human (no container_id on file).`;
            }
            const result = spawn([docker, "kill", containerId]);
            if (result.status !== 0) {
                return `marked needs_human, but docker kill ${containerId} failed: ${result.stderr.trim()}`;
            }
            return `killed container ${containerId} for ${run.issueId}; marked needs_human`;
        },

        async readVerdict(run) {
            if (run.worktreeDir === null) {
                return {
                    statusFile: null,
                    verdict: null,
                    error: "no worktree on disk (MCP run records do not carry one)",
                };
            }
            try {
                const [status, verdict] = await Promise.all([
                    readStatus(run.worktreeDir, statusFile),
                    readReviewVerdict(run.worktreeDir, verdictFile),
                ]);
                return { statusFile: status, verdict, error: null };
            } catch (e) {
                return {
                    statusFile: null,
                    verdict: null,
                    error: (e as Error).message,
                };
            }
        },
    };
}

/** Strip the source prefix off a watch run id to recover the bare MCP
 *  run id understood by `FsRunStore`. */
function mcpRunIdFrom(run: WatchRun): string {
    return run.runId.startsWith("mcp:") ? run.runId.slice("mcp:".length) : run.runId;
}

/** Run `dmn <args>` synchronously in the foreground with the parent's
 *  stdio. The caller (the Watch component) must have unmounted (or
 *  paused) the Ink app before invoking this — same constraint as the
 *  board's edit/new paths. */
async function runDmnSubcommand(args: string[]): Promise<string> {
    const argv0 = process.argv0 || "bun";
    const cli = process.argv[1];
    const res = spawnSync(argv0, [cli, ...args], {
        stdio: "inherit",
        env: process.env,
    });
    if (res.status !== 0) {
        throw new Error(
            `dmn ${args.join(" ")} exited with code ${res.status ?? "null"}`,
        );
    }
    return `ran dmn ${args.join(" ")}`;
}

function defaultSpawn(
    cmd: string[],
): { status: number | null; stderr: string } {
    const res = spawnSync(cmd[0]!, cmd.slice(1), { encoding: "utf-8" });
    return {
        status: res.status,
        stderr: typeof res.stderr === "string" ? res.stderr : "",
    };
}

/** Build the runs.ts LoadRunsOpts from a tracker config + state dirs.
 *  Centralised so the index.ts wiring stays one liner. */
export function buildLoadOpts(args: {
    stateDirs: StateDirs;
    mcpRunsRoot: string;
    logsRoot: string;
    repoRoot: string;
    executorLabel: string;
    includeRecent: boolean;
}): LoadRunsOpts {
    return {
        activeRunPath: args.stateDirs.activeRun,
        runsHistoryDir: args.stateDirs.runsHistory,
        mcpRunsRoot: args.mcpRunsRoot,
        logsRoot: args.logsRoot,
        repoRoot: args.repoRoot,
        executorLabel: args.executorLabel,
        includeRecent: args.includeRecent,
    };
}

