// Tests for the production WorkflowRunner factory. The Bun.spawn-backed
// default path is exercised end-to-end through an injected SpawnFn so
// we never actually fork a `dmn` process.

import { describe, expect, test } from "bun:test";
import { createProductionWorkflowRunner, type SpawnedProcess } from "./runner.ts";
import type { RunRecord, RunStore } from "./run-store.ts";

function makeMemoryStore(): RunStore & { logs: () => string; halt: (id: string) => void } {
    const records = new Map<string, RunRecord>();
    const logs = new Map<string, string>();
    const halts = new Set<string>();
    return {
        async create(record) {
            records.set(record.run_id, record);
            logs.set(record.run_id, "");
        },
        async read(id) {
            return records.get(id) ?? null;
        },
        async list() {
            return [...records.values()];
        },
        async update(id, patch) {
            const prev = records.get(id);
            if (!prev) return null;
            const next = { ...prev, ...patch };
            records.set(id, next);
            return next;
        },
        async appendLog(id, chunk) {
            logs.set(id, (logs.get(id) ?? "") + chunk);
        },
        async readLog(id) {
            return logs.get(id) ?? "";
        },
        async setHalt(id) {
            halts.add(id);
        },
        async clearHalt(id) {
            halts.delete(id);
        },
        async isHalted(id) {
            return halts.has(id);
        },
        logs: () => [...logs.values()].join(""),
        halt: (id) => halts.add(id),
    };
}

/** Build a SpawnedProcess fixture controllable via deferred handles. */
function makeFakeProcess(opts: {
    stdoutChunks?: string[];
    stderrChunks?: string[];
    exitCode?: number;
    /** Resolves once `.kill` is called. */
    onKill?: () => void;
}): SpawnedProcess & { complete: () => void } {
    const encoder = new TextEncoder();
    const stdoutChunks = opts.stdoutChunks ?? [];
    const stderrChunks = opts.stderrChunks ?? [];
    const stdout = new ReadableStream<Uint8Array>({
        start(controller) {
            for (const c of stdoutChunks) controller.enqueue(encoder.encode(c));
            controller.close();
        },
    });
    const stderr = new ReadableStream<Uint8Array>({
        start(controller) {
            for (const c of stderrChunks) controller.enqueue(encoder.encode(c));
            controller.close();
        },
    });
    let resolveExit!: (code: number) => void;
    const exited = new Promise<number>((resolve) => {
        resolveExit = resolve;
    });
    return {
        pid: 12345,
        exited,
        stdout,
        stderr,
        kill: () => opts.onKill?.(),
        complete: () => resolveExit(opts.exitCode ?? 0),
    };
}

describe("createProductionWorkflowRunner", () => {
    test("happy path: dmn exits 0, runner reports done and writes log lines", async () => {
        const store = makeMemoryStore();
        const proc = makeFakeProcess({
            stdoutChunks: ["hello\n", "world\n"],
            exitCode: 0,
        });
        const runner = createProductionWorkflowRunner({
            repoRoot: "/tmp/repo",
            haltPollMs: 5,
            spawn: () => proc,
        });
        await store.create({
            run_id: "r1",
            linear_id: "POR-1",
            workflow: "implement-review",
            status: "running",
            started_at: "2026-05-21T00:00:00.000Z",
            ended_at: null,
            pr_number: null,
            failure: null,
        });
        // Complete the process *after* we've yielded to the runner once,
        // so the pipe code has a chance to consume the stream.
        setTimeout(() => proc.complete(), 5);
        const completion = await runner({
            runId: "r1",
            linearId: "POR-1",
            workflow: "implement-review",
            store,
            isHalted: () => store.isHalted("r1"),
        });
        expect(completion.status).toBe("done");
        expect(store.logs()).toContain("hello\nworld\n");
        expect(store.logs()).toContain("dmn run exited 0");
    });

    test("failure path: nonzero exit becomes status=failed with the exit code in the message", async () => {
        const store = makeMemoryStore();
        const proc = makeFakeProcess({ stdoutChunks: ["boom\n"], exitCode: 7 });
        const runner = createProductionWorkflowRunner({
            repoRoot: "/tmp/repo",
            haltPollMs: 5,
            spawn: () => proc,
        });
        await store.create({
            run_id: "r1",
            linear_id: "POR-1",
            workflow: "implement-review",
            status: "running",
            started_at: "2026-05-21T00:00:00.000Z",
            ended_at: null,
            pr_number: null,
            failure: null,
        });
        setTimeout(() => proc.complete(), 5);
        const completion = await runner({
            runId: "r1",
            linearId: "POR-1",
            workflow: "implement-review",
            store,
            isHalted: () => store.isHalted("r1"),
        });
        expect(completion.status).toBe("failed");
        expect(completion.failure?.kind).toBe("crashed");
        expect(completion.failure?.message ?? "").toContain("exited 7");
    });

    test("halt path: halt sentinel triggers SIGTERM and status=paused", async () => {
        const store = makeMemoryStore();
        let killed = false;
        const proc = makeFakeProcess({
            stdoutChunks: ["running...\n"],
            exitCode: 143, // SIGTERM exit
            onKill: () => {
                killed = true;
                // Simulate the subprocess responding to SIGTERM.
                setTimeout(() => proc.complete(), 5);
            },
        });
        const runner = createProductionWorkflowRunner({
            repoRoot: "/tmp/repo",
            haltPollMs: 5,
            spawn: () => proc,
        });
        await store.create({
            run_id: "r1",
            linear_id: "POR-1",
            workflow: "implement-review",
            status: "running",
            started_at: "2026-05-21T00:00:00.000Z",
            ended_at: null,
            pr_number: null,
            failure: null,
        });
        // Set the halt sentinel before the runner samples it.
        store.halt("r1");
        const completion = await runner({
            runId: "r1",
            linearId: "POR-1",
            workflow: "implement-review",
            store,
            isHalted: () => store.isHalted("r1"),
        });
        expect(killed).toBe(true);
        expect(completion.status).toBe("paused");
        expect(completion.failure?.kind).toBe("halted");
    });
});
