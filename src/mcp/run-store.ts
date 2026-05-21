// On-disk store for orchestration runs driven through the MCP server
// (POR-214). Each `dmn_start_task` call records a `RunRecord` under
// `~/.dmn/<projectName>/mcp-runs/<run-id>/`, alongside a streaming
// `log` file and a `halt` sentinel that the workflow executor polls
// from `externalKill`. The on-disk layout is independent of the
// orchestrator's `active-run.json` so multiple MCP-launched runs can
// exist in parallel without colliding on the lock file the CLI relies
// on for `dmn run-phase`.
//
// The store is split into a pure data layer (this file) and the
// run-it-now driver (registerOrchestrationTools in `orchestration.ts`),
// so the in-memory store fixture used by tests can stand in without
// touching disk.

import { promises as fs } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { getConfig } from "../config.ts";

/**
 * MCP-side view of a run's lifecycle. Mirrors the acceptance criteria
 * on POR-214: every status the agent sees comes from this enum.
 *
 *  - `running`         — workflow is currently executing.
 *  - `paused`          — halt sentinel was set; the workflow exited and
 *                        will not resume until `dmn_resume_task` is called.
 *  - `awaiting_review` — workflow reached an explicit pause point waiting
 *                        on an external reviewer (e.g. the implement step
 *                        opened a PR and the configured workflow does not
 *                        auto-trigger the review step).
 *  - `done`            — workflow completed successfully.
 *  - `failed`          — workflow exited needs_human, crashed, or was
 *                        terminated for any other non-success reason.
 */
export type McpRunStatus =
    | "running"
    | "paused"
    | "awaiting_review"
    | "done"
    | "failed";

/** Why a run ended. `kind` mirrors WorkflowFailure for the failure path
 *  plus the two MCP-only states `halted` (user pressed pause) and `ok`
 *  (success). `step` is the workflow step that failed when applicable. */
export type RunFailure = {
    kind: "ok" | "halted" | "strikes" | "transient" | "revisions" | "crashed";
    step?: string;
    message?: string;
};

export type RunRecord = {
    run_id: string;
    linear_id: string;
    workflow: string;
    status: McpRunStatus;
    started_at: string;
    ended_at: string | null;
    pr_number: number | null;
    failure: RunFailure | null;
};

/** Resolves the root directory for MCP-driven runs. Lazy because the
 *  config singleton must be loaded first; tests pass an explicit `root`
 *  to override. */
export function defaultMcpRunsRoot(): string {
    return join(homedir(), ".dmn", getConfig().projectName, "mcp-runs");
}

/** Generate a sortable, collision-resistant run id. `<linearId>-<ts>-<rand>`
 *  keeps related runs grouped lexicographically per issue, while the
 *  random suffix guards against same-millisecond starts. */
export function newRunId(linearId: string, now: Date = new Date()): string {
    const ts = now.toISOString().replace(/[:.]/g, "-");
    const rand = Math.random().toString(36).slice(2, 8);
    return `${linearId.toLowerCase()}-${ts}-${rand}`;
}

/**
 * Filesystem-backed RunStore. Every method takes the root directory so
 * the same code paths work in production (root = defaultMcpRunsRoot())
 * and tests (root = a temp dir).
 */
export class FsRunStore {
    constructor(private readonly root: string) {}

    private runDir(runId: string): string {
        return join(this.root, runId);
    }

    private recordPath(runId: string): string {
        return join(this.runDir(runId), "run.json");
    }

    private logPath(runId: string): string {
        return join(this.runDir(runId), "log");
    }

    private haltPath(runId: string): string {
        return join(this.runDir(runId), "halt");
    }

    async create(record: RunRecord): Promise<void> {
        await fs.mkdir(this.runDir(record.run_id), { recursive: true });
        await this.writeAtomic(this.recordPath(record.run_id), JSON.stringify(record, null, 2));
        // Seed the log file so readLog never errors out on a fresh run.
        await fs.writeFile(this.logPath(record.run_id), "");
    }

    async read(runId: string): Promise<RunRecord | null> {
        try {
            const raw = await fs.readFile(this.recordPath(runId), "utf-8");
            return JSON.parse(raw) as RunRecord;
        } catch (err) {
            if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
            throw err;
        }
    }

    async list(): Promise<RunRecord[]> {
        let names: string[];
        try {
            names = await fs.readdir(this.root);
        } catch (err) {
            if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
            throw err;
        }
        const out: RunRecord[] = [];
        for (const n of names) {
            const r = await this.read(n);
            if (r !== null) out.push(r);
        }
        out.sort((a, b) => a.started_at.localeCompare(b.started_at));
        return out;
    }

    async update(
        runId: string,
        patch: Partial<RunRecord>,
    ): Promise<RunRecord | null> {
        const prev = await this.read(runId);
        if (prev === null) return null;
        const next: RunRecord = { ...prev, ...patch };
        await this.writeAtomic(this.recordPath(runId), JSON.stringify(next, null, 2));
        return next;
    }

    async appendLog(runId: string, chunk: string): Promise<void> {
        await fs.mkdir(this.runDir(runId), { recursive: true });
        await fs.appendFile(this.logPath(runId), chunk);
    }

    async readLog(runId: string, since?: number, until?: number): Promise<string> {
        let buf: string;
        try {
            buf = await fs.readFile(this.logPath(runId), "utf-8");
        } catch (err) {
            if ((err as NodeJS.ErrnoException).code === "ENOENT") return "";
            throw err;
        }
        if (since === undefined && until === undefined) return buf;
        const len = buf.length;
        const s = Math.max(0, Math.min(len, since ?? 0));
        const e = until === undefined ? len : Math.max(s, Math.min(len, until));
        return buf.slice(s, e);
    }

    async setHalt(runId: string): Promise<void> {
        await fs.mkdir(this.runDir(runId), { recursive: true });
        await fs.writeFile(this.haltPath(runId), "");
    }

    async clearHalt(runId: string): Promise<void> {
        try {
            await fs.rm(this.haltPath(runId));
        } catch (err) {
            if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
        }
    }

    async isHalted(runId: string): Promise<boolean> {
        try {
            await fs.access(this.haltPath(runId));
            return true;
        } catch {
            return false;
        }
    }

    private async writeAtomic(path: string, content: string): Promise<void> {
        const tmp = `${path}.tmp`;
        await fs.writeFile(tmp, content);
        await fs.rename(tmp, path);
    }
}

/** Narrow interface RunStore consumers depend on. Both `FsRunStore` and
 *  the in-memory test fixture implement it, so the orchestration layer
 *  has no compile-time dependency on disk I/O. */
export interface RunStore {
    create(record: RunRecord): Promise<void>;
    read(runId: string): Promise<RunRecord | null>;
    list(): Promise<RunRecord[]>;
    update(runId: string, patch: Partial<RunRecord>): Promise<RunRecord | null>;
    appendLog(runId: string, chunk: string): Promise<void>;
    readLog(runId: string, since?: number, until?: number): Promise<string>;
    setHalt(runId: string): Promise<void>;
    clearHalt(runId: string): Promise<void>;
    isHalted(runId: string): Promise<boolean>;
}
