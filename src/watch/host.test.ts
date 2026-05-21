// Unit tests for the watch host adapter. We stage a fake active-run.json
// on disk, give the host an in-memory MCP RunStore + a fake spawn, and
// assert that pauseRun/killRun produce the right on-disk side effects.

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { promises as fs } from "node:fs";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ActiveRun, Task } from "../state.ts";
import { makeStateDirs } from "../state.ts";
import type { RunStore, RunRecord } from "../mcp/run-store.ts";
import { createWatchActions } from "./host.ts";
import type { WatchRun } from "./types.ts";

function task(over: Partial<Task> = {}): Task {
    return {
        id: over.id ?? "POR-1",
        slug: over.slug ?? "por-1-impl",
        status: over.status ?? "in_progress",
        linear_blocked_by: [],
        files_to_modify: [],
        attempts: 1,
        last_exit_code: null,
        added_at: "2026-05-20T00:00:00Z",
        pr_number: null,
        container_id: over.container_id ?? null,
        last_error: null,
    };
}

function activeRun(over: Partial<ActiveRun> = {}): ActiveRun {
    return {
        run_id: "run-1",
        type: "phase",
        linear_project_id: "P-1",
        phase_branch: "main",
        started_at: "2026-05-20T10:00:00Z",
        ended_at: null,
        status: "running",
        tasks: [],
        ...over,
    };
}

function watchRun(over: Partial<WatchRun> = {}): WatchRun {
    return {
        source: "cli",
        runId: "cli:run-1:POR-1",
        issueId: "POR-1",
        workflow: "orchestrator",
        step: "implement",
        executor: "claude-code",
        status: "running",
        startedAt: "2026-05-20T10:00:00Z",
        endedAt: null,
        containerId: null,
        logPath: null,
        worktreeDir: null,
        prNumber: null,
        error: null,
        ...over,
    };
}

/** In-memory RunStore for tests — tracks halts, never touches disk. */
function makeMemStore(): RunStore & { halts: Set<string> } {
    const halts = new Set<string>();
    return {
        halts,
        async create() { /* no-op */ },
        async read(): Promise<RunRecord | null> {
            return null;
        },
        async list() {
            return [];
        },
        async update() {
            return null;
        },
        async appendLog() { /* no-op */ },
        async readLog() {
            return "";
        },
        async setHalt(runId) {
            halts.add(runId);
        },
        async clearHalt(runId) {
            halts.delete(runId);
        },
        async isHalted(runId) {
            return halts.has(runId);
        },
    };
}

describe("createWatchActions", () => {
    let dir: string;

    beforeEach(() => {
        dir = mkdtempSync(join(tmpdir(), "dmn-watch-host-"));
    });

    afterEach(async () => {
        await fs.rm(dir, { recursive: true, force: true });
    });

    it("pauseRun on a CLI run halts the active-run.json", async () => {
        const ar = activeRun({ tasks: [task()] });
        const stateDirs = makeStateDirs(dir);
        await fs.writeFile(stateDirs.activeRun, JSON.stringify(ar));
        const store = makeMemStore();
        const actions = createWatchActions({
            mcpRunStore: store,
            stateDirs,
            loadOpts: {
                activeRunPath: stateDirs.activeRun,
                runsHistoryDir: stateDirs.runsHistory,
                mcpRunsRoot: join(dir, "mcp-runs"),
                logsRoot: join(dir, "logs"),
                repoRoot: dir,
                executorLabel: "claude-code",
            },
        });
        const msg = await actions.pauseRun(watchRun());
        expect(msg).toMatch(/halt requested for orchestrator run/);
        const reread = JSON.parse(
            await fs.readFile(stateDirs.activeRun, "utf-8"),
        ) as ActiveRun;
        expect(reread.status).toBe("halted");
    });

    it("pauseRun on an MCP run sets the halt sentinel", async () => {
        const store = makeMemStore();
        const stateDirs = makeStateDirs(dir);
        const actions = createWatchActions({
            mcpRunStore: store,
            stateDirs,
            loadOpts: {
                activeRunPath: stateDirs.activeRun,
                runsHistoryDir: stateDirs.runsHistory,
                mcpRunsRoot: join(dir, "mcp-runs"),
                logsRoot: join(dir, "logs"),
                repoRoot: dir,
                executorLabel: "claude-code",
            },
        });
        const msg = await actions.pauseRun(
            watchRun({ source: "mcp", runId: "mcp:run-xyz" }),
        );
        expect(msg).toContain("run-xyz");
        expect(store.halts.has("run-xyz")).toBe(true);
    });

    it("killRun on a CLI run writes needs_human and spawns docker kill", async () => {
        const ar = activeRun({
            tasks: [task({ id: "POR-1", container_id: "c-abc" })],
        });
        const stateDirs = makeStateDirs(dir);
        await fs.writeFile(stateDirs.activeRun, JSON.stringify(ar));
        const calls: string[][] = [];
        const store = makeMemStore();
        const actions = createWatchActions({
            mcpRunStore: store,
            stateDirs,
            spawn: (cmd) => {
                calls.push(cmd);
                return { status: 0, stderr: "" };
            },
            loadOpts: {
                activeRunPath: stateDirs.activeRun,
                runsHistoryDir: stateDirs.runsHistory,
                mcpRunsRoot: join(dir, "mcp-runs"),
                logsRoot: join(dir, "logs"),
                repoRoot: dir,
                executorLabel: "claude-code",
            },
        });
        const msg = await actions.killRun(
            watchRun({ containerId: "c-abc" }),
        );
        expect(msg).toContain("killed container c-abc");
        expect(calls).toEqual([["docker", "kill", "c-abc"]]);
        const reread = JSON.parse(
            await fs.readFile(stateDirs.activeRun, "utf-8"),
        ) as ActiveRun;
        expect(reread.tasks[0]!.status).toBe("needs_human");
    });

    it("killRun refuses to kill a non-in_progress task", async () => {
        const ar = activeRun({
            tasks: [task({ id: "POR-1", status: "queued" })],
        });
        const stateDirs = makeStateDirs(dir);
        await fs.writeFile(stateDirs.activeRun, JSON.stringify(ar));
        const store = makeMemStore();
        const actions = createWatchActions({
            mcpRunStore: store,
            stateDirs,
            spawn: () => ({ status: 0, stderr: "" }),
            loadOpts: {
                activeRunPath: stateDirs.activeRun,
                runsHistoryDir: stateDirs.runsHistory,
                mcpRunsRoot: join(dir, "mcp-runs"),
                logsRoot: join(dir, "logs"),
                repoRoot: dir,
                executorLabel: "claude-code",
            },
        });
        await expect(actions.killRun(watchRun())).rejects.toThrow(
            /not in_progress/,
        );
    });

    it("readVerdict reads the status file from the worktree", async () => {
        const worktree = join(dir, ".worktrees", "por-1-impl");
        await fs.mkdir(worktree, { recursive: true });
        await fs.writeFile(
            join(worktree, ".dmn-status.json"),
            JSON.stringify({
                task_type: "implement",
                linear_id: "POR-1",
                pr_number: "42",
                result: "ok",
                error: "",
                ended_at: "2026-05-21T08:00:00Z",
            }),
        );
        await fs.writeFile(join(worktree, ".dmn-review-verdict"), "approved\n");
        const stateDirs = makeStateDirs(dir);
        const store = makeMemStore();
        const actions = createWatchActions({
            mcpRunStore: store,
            stateDirs,
            loadOpts: {
                activeRunPath: stateDirs.activeRun,
                runsHistoryDir: stateDirs.runsHistory,
                mcpRunsRoot: join(dir, "mcp-runs"),
                logsRoot: join(dir, "logs"),
                repoRoot: dir,
                executorLabel: "claude-code",
            },
        });
        const result = await actions.readVerdict(
            watchRun({ worktreeDir: worktree }),
        );
        expect(result.error).toBeNull();
        expect(result.verdict).toBe("approved");
        expect(result.statusFile?.result).toBe("ok");
    });

    it("readVerdict reports a friendly error when no worktree is recorded", async () => {
        const stateDirs = makeStateDirs(dir);
        const store = makeMemStore();
        const actions = createWatchActions({
            mcpRunStore: store,
            stateDirs,
            loadOpts: {
                activeRunPath: stateDirs.activeRun,
                runsHistoryDir: stateDirs.runsHistory,
                mcpRunsRoot: join(dir, "mcp-runs"),
                logsRoot: join(dir, "logs"),
                repoRoot: dir,
                executorLabel: "claude-code",
            },
        });
        const result = await actions.readVerdict(
            watchRun({ source: "mcp", worktreeDir: null }),
        );
        expect(result.error).toContain("no worktree");
    });
});
