// Tests for the run discovery + totals helpers. Stages fixture
// `active-run.json` and `mcp-runs/<id>/run.json` files in a tmpdir and
// asserts the unified WatchRun output. Pure I/O — no Ink or React.

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { promises as fs } from "node:fs";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ActiveRun, Task } from "../state.ts";
import type { RunRecord } from "../mcp/run-store.ts";
import {
    compareRuns,
    computeTotals,
    findLatestLogFile,
    loadRuns,
    mcpStatusToWatch,
    readLogTail,
    taskStatusToWatch,
    taskStep,
} from "./runs.ts";
import type { WatchRun } from "./types.ts";

function task(over: Partial<Task> = {}): Task {
    return {
        id: over.id ?? "POR-1",
        slug: over.slug ?? "por-1-impl",
        status: over.status ?? "in_progress",
        linear_blocked_by: over.linear_blocked_by ?? [],
        files_to_modify: over.files_to_modify ?? [],
        attempts: over.attempts ?? 1,
        last_exit_code: over.last_exit_code ?? null,
        added_at: over.added_at ?? "2026-05-20T00:00:00Z",
        pr_number: over.pr_number ?? null,
        container_id: over.container_id ?? null,
        last_error: over.last_error ?? null,
    };
}

function activeRun(over: Partial<ActiveRun> = {}): ActiveRun {
    return {
        run_id: over.run_id ?? "run-1",
        type: over.type ?? "phase",
        linear_project_id: over.linear_project_id ?? "P-1",
        phase_branch: over.phase_branch ?? "main",
        started_at: over.started_at ?? "2026-05-20T10:00:00Z",
        ended_at: over.ended_at ?? null,
        status: over.status ?? "running",
        tasks: over.tasks ?? [],
    };
}

function mcpRecord(over: Partial<RunRecord> = {}): RunRecord {
    return {
        run_id: over.run_id ?? "por-10-2026-05-20-x",
        linear_id: over.linear_id ?? "POR-10",
        workflow: over.workflow ?? "implement-review",
        status: over.status ?? "running",
        started_at: over.started_at ?? "2026-05-20T11:00:00Z",
        ended_at: over.ended_at ?? null,
        pr_number: over.pr_number ?? null,
        failure: over.failure ?? null,
    };
}

describe("status mappings", () => {
    it("maps every Task status to a WatchStatus", () => {
        expect(taskStatusToWatch("queued")).toBe("queued");
        expect(taskStatusToWatch("in_progress")).toBe("running");
        expect(taskStatusToWatch("needs_review")).toBe("awaiting_review");
        expect(taskStatusToWatch("done")).toBe("done");
        expect(taskStatusToWatch("failed")).toBe("failed");
        expect(taskStatusToWatch("needs_human")).toBe("needs_human");
    });

    it("maps every McpRunStatus to a WatchStatus", () => {
        expect(mcpStatusToWatch("running")).toBe("running");
        expect(mcpStatusToWatch("paused")).toBe("paused");
        expect(mcpStatusToWatch("awaiting_review")).toBe("awaiting_review");
        expect(mcpStatusToWatch("done")).toBe("done");
        expect(mcpStatusToWatch("failed")).toBe("failed");
    });

    it("uses phase names for taskStep", () => {
        expect(taskStep("in_progress")).toBe("implement");
        expect(taskStep("needs_review")).toBe("review");
        expect(taskStep("queued")).toBe("queued");
        expect(taskStep("done")).toBe("done");
    });
});

describe("loadRuns", () => {
    let dir: string;

    beforeEach(() => {
        dir = mkdtempSync(join(tmpdir(), "dmn-watch-runs-"));
    });

    afterEach(async () => {
        await fs.rm(dir, { recursive: true, force: true });
    });

    it("returns [] when no sources exist", async () => {
        const runs = await loadRuns({
            activeRunPath: join(dir, "active-run.json"),
            runsHistoryDir: join(dir, "runs"),
            mcpRunsRoot: join(dir, "mcp-runs"),
            logsRoot: join(dir, "logs"),
            repoRoot: dir,
            executorLabel: "claude-code",
        });
        expect(runs).toEqual([]);
    });

    it("loads CLI tasks and MCP runs together", async () => {
        const ar = activeRun({
            tasks: [
                task({ id: "POR-1", status: "in_progress", container_id: "c-1" }),
                task({ id: "POR-2", status: "queued", slug: "por-2-impl" }),
            ],
        });
        await fs.writeFile(
            join(dir, "active-run.json"),
            JSON.stringify(ar),
        );
        await fs.mkdir(join(dir, "mcp-runs", "run-x"), { recursive: true });
        await fs.writeFile(
            join(dir, "mcp-runs", "run-x", "run.json"),
            JSON.stringify(mcpRecord({ run_id: "run-x" })),
        );
        await fs.writeFile(
            join(dir, "mcp-runs", "run-x", "log"),
            "hello mcp\n",
        );

        const runs = await loadRuns({
            activeRunPath: join(dir, "active-run.json"),
            runsHistoryDir: join(dir, "runs"),
            mcpRunsRoot: join(dir, "mcp-runs"),
            logsRoot: join(dir, "logs"),
            repoRoot: dir,
            executorLabel: "claude-code",
        });

        const ids = runs.map((r) => `${r.source}:${r.issueId}:${r.status}`);
        // Order: running first (POR-1 + POR-10 by recency), queued last
        // — sort by startedAt within bucket means POR-10 (11:00) before
        // POR-1 (10:00) within running.
        expect(ids).toEqual([
            "mcp:POR-10:running",
            "cli:POR-1:running",
            "cli:POR-2:queued",
        ]);

        const por1 = runs.find((r) => r.issueId === "POR-1");
        expect(por1?.containerId).toBe("c-1");
        expect(por1?.step).toBe("implement");
        expect(por1?.executor).toBe("claude-code");
        expect(por1?.workflow).toBe("orchestrator");
        expect(por1?.worktreeDir).toBe(join(dir, ".worktrees", "por-1-impl"));

        const mcp = runs.find((r) => r.issueId === "POR-10");
        expect(mcp?.workflow).toBe("implement-review");
        expect(mcp?.logPath).toBe(join(dir, "mcp-runs", "run-x", "log"));
        expect(mcp?.runId).toBe("mcp:run-x");
    });

    it("resolves the latest log file for a CLI task", async () => {
        await fs.mkdir(join(dir, "logs", "run-1"), { recursive: true });
        const a = join(dir, "logs", "run-1", "POR-7-implement-old.log");
        const b = join(dir, "logs", "run-1", "POR-7-implement-new.log");
        await fs.writeFile(a, "old");
        await fs.writeFile(b, "new");
        // Force mtime ordering: bump b two seconds later.
        const t0 = Date.now();
        await fs.utimes(a, new Date(t0 - 2000), new Date(t0 - 2000));
        await fs.utimes(b, new Date(t0), new Date(t0));

        const found = await findLatestLogFile(join(dir, "logs"), "POR-7");
        expect(found).toBe(b);
    });

    it("includeRecent surfaces archived runs within the 24h window", async () => {
        const inWindow = activeRun({
            run_id: "run-recent",
            tasks: [task({ id: "POR-9", status: "done" })],
            ended_at: new Date(Date.now() - 1000).toISOString(),
        });
        const stale = activeRun({
            run_id: "run-stale",
            tasks: [task({ id: "POR-100", status: "done" })],
            ended_at: new Date(Date.now() - 48 * 3600 * 1000).toISOString(),
        });
        await fs.mkdir(join(dir, "runs"), { recursive: true });
        await fs.writeFile(
            join(dir, "runs", "run-recent.json"),
            JSON.stringify(inWindow),
        );
        await fs.writeFile(
            join(dir, "runs", "run-stale.json"),
            JSON.stringify(stale),
        );

        const runs = await loadRuns({
            activeRunPath: join(dir, "active-run.json"),
            runsHistoryDir: join(dir, "runs"),
            mcpRunsRoot: join(dir, "mcp-runs"),
            logsRoot: join(dir, "logs"),
            repoRoot: dir,
            executorLabel: "claude-code",
            includeRecent: true,
        });
        const ids = runs.map((r) => r.issueId);
        expect(ids).toContain("POR-9");
        expect(ids).not.toContain("POR-100");
    });

    it("tolerates malformed JSON without crashing", async () => {
        await fs.writeFile(join(dir, "active-run.json"), "{ not json");
        await fs.mkdir(join(dir, "mcp-runs", "broken"), { recursive: true });
        await fs.writeFile(
            join(dir, "mcp-runs", "broken", "run.json"),
            "}{",
        );
        const runs = await loadRuns({
            activeRunPath: join(dir, "active-run.json"),
            runsHistoryDir: join(dir, "runs"),
            mcpRunsRoot: join(dir, "mcp-runs"),
            logsRoot: join(dir, "logs"),
            repoRoot: dir,
            executorLabel: "claude-code",
        });
        expect(runs).toEqual([]);
    });
});

describe("computeTotals", () => {
    function r(over: Partial<WatchRun>): WatchRun {
        return {
            source: "cli",
            runId: "cli:r:t",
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

    it("counts buckets", () => {
        const now = Date.parse("2026-05-20T12:00:00Z");
        const within = "2026-05-20T11:30:00Z";
        const stale = "2026-05-18T11:30:00Z";
        const runs: WatchRun[] = [
            r({ status: "running" }),
            r({ status: "running" }),
            r({ status: "queued" }),
            r({ status: "done", endedAt: within }),
            r({ status: "done", endedAt: stale }), // outside window
            r({ status: "failed", endedAt: within }),
            r({ status: "needs_human", endedAt: within }),
        ];
        const totals = computeTotals(runs, now);
        expect(totals).toEqual({
            running: 2,
            queued: 1,
            doneToday: 1,
            errorsToday: 2,
        });
    });
});

describe("readLogTail", () => {
    let dir: string;
    beforeEach(() => {
        dir = mkdtempSync(join(tmpdir(), "dmn-watch-log-"));
    });
    afterEach(async () => {
        await fs.rm(dir, { recursive: true, force: true });
    });

    it("returns the empty string when the file is missing", async () => {
        expect(await readLogTail(join(dir, "missing.log"))).toBe("");
    });

    it("returns the whole file when smaller than the cap", async () => {
        const p = join(dir, "small.log");
        await fs.writeFile(p, "hello world");
        expect(await readLogTail(p, 1024)).toBe("hello world");
    });

    it("returns only the tail when larger than the cap", async () => {
        const p = join(dir, "big.log");
        const body = "A".repeat(100) + "B".repeat(100);
        await fs.writeFile(p, body);
        expect(await readLogTail(p, 50)).toBe("B".repeat(50));
    });
});

describe("compareRuns", () => {
    it("buckets active before terminal", () => {
        const a = {
            runId: "a",
            startedAt: "2026-05-20T10:00:00Z",
            status: "done" as const,
        } as WatchRun;
        const b = {
            runId: "b",
            startedAt: "2026-05-20T09:00:00Z",
            status: "running" as const,
        } as WatchRun;
        expect(compareRuns(a, b)).toBeGreaterThan(0);
    });

    it("within a bucket, most recent first", () => {
        const a = {
            runId: "a",
            startedAt: "2026-05-20T10:00:00Z",
            status: "running" as const,
        } as WatchRun;
        const b = {
            runId: "b",
            startedAt: "2026-05-20T11:00:00Z",
            status: "running" as const,
        } as WatchRun;
        expect(compareRuns(a, b)).toBeGreaterThan(0);
    });
});
