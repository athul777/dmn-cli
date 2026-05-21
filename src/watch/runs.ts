// Run discovery + totals. Reads the orchestrator's on-disk state
// (`active-run.json`, archived runs under `runs/`) and the MCP server's
// run records (`mcp-runs/<id>/run.json`) and unifies them into the
// `WatchRun` shape the TUI renders. All I/O is contained here so the
// reducer and component remain pure over WatchState.
//
// The TUI never mutates these stores — it surfaces what the underlying
// drivers wrote. Kill/halt actions go through the same code paths the
// CLI uses (docker kill + active-run write for `dmn kill`, halt
// sentinel for the MCP run store) so the on-disk model is the single
// source of truth, even when two TUIs are watching at once.

import { promises as fs } from "node:fs";
import { join } from "node:path";
import type { ActiveRun, Task } from "../state.ts";
import type { RunRecord } from "../mcp/run-store.ts";
import type { WatchRun, WatchStatus, WatchTotals } from "./types.ts";

const ONE_DAY_MS = 24 * 60 * 60 * 1000;

export type LoadRunsOpts = {
    /** Path to active-run.json. */
    activeRunPath: string;
    /** Directory containing archived run JSON files (`<run_id>.json`). */
    runsHistoryDir: string;
    /** Root of the MCP run store (`~/.dmn/<project>/mcp-runs`). */
    mcpRunsRoot: string;
    /** Root of the orchestrator log tree (`~/.dmn/<project>/logs`). */
    logsRoot: string;
    /** Repo root used to resolve `.worktrees/<slug>` paths. */
    repoRoot: string;
    /** Executor label surfaced on the run row. Pulled from
     *  `config.executor.type`. */
    executorLabel: string;
    /** When true, include archived (terminated) runs whose `ended_at`
     *  falls within the last 24h. Default false. */
    includeRecent?: boolean;
    /** "Now" for the 24h window. Test seam — defaults to Date.now(). */
    now?: number;
};

/** Map a CLI orchestrator task status to the TUI's WatchStatus. */
export function taskStatusToWatch(s: Task["status"]): WatchStatus {
    switch (s) {
        case "queued":
            return "queued";
        case "in_progress":
            return "running";
        case "needs_review":
            return "awaiting_review";
        case "done":
            return "done";
        case "failed":
            return "failed";
        case "needs_human":
            return "needs_human";
        default: {
            const exhaustive: never = s;
            return exhaustive;
        }
    }
}

/** Map an MCP run status to the TUI's WatchStatus. The MCP vocabulary
 *  is already aligned but the local model has an extra `needs_human` we
 *  fold MCP `failed` into where the failure looks like a human-action
 *  request. */
export function mcpStatusToWatch(s: RunRecord["status"]): WatchStatus {
    switch (s) {
        case "running":
            return "running";
        case "paused":
            return "paused";
        case "awaiting_review":
            return "awaiting_review";
        case "done":
            return "done";
        case "failed":
            return "failed";
        default: {
            const exhaustive: never = s;
            return exhaustive;
        }
    }
}

/** Pretty step label for a CLI task. The orchestrator drives tasks
 *  through implement → review → done; we surface that phase rather than
 *  the raw status so the TUI shows what the agent is currently doing. */
export function taskStep(s: Task["status"]): string {
    switch (s) {
        case "queued":
            return "queued";
        case "in_progress":
            return "implement";
        case "needs_review":
            return "review";
        case "done":
            return "done";
        case "failed":
            return "failed";
        case "needs_human":
            return "needs_human";
    }
}

/** Locate the most recently mtime'd log file for a task across every
 *  run directory under `logsRoot`. Matches the convention used by
 *  `dmn logs` (notifier.logPath() writes
 *  `<runId>/<taskId>-<taskType>-<ts>.log`). */
export async function findLatestLogFile(
    logsRoot: string,
    taskId: string,
): Promise<string | null> {
    let runDirs: string[];
    try {
        runDirs = await fs.readdir(logsRoot);
    } catch {
        return null;
    }
    let best: { path: string; mtime: number } | null = null;
    for (const runDir of runDirs) {
        const dirPath = join(logsRoot, runDir);
        let entries: string[];
        try {
            entries = await fs.readdir(dirPath);
        } catch {
            continue;
        }
        for (const entry of entries) {
            if (!entry.startsWith(`${taskId}-`)) continue;
            const fullPath = join(dirPath, entry);
            try {
                const stat = await fs.stat(fullPath);
                if (best === null || stat.mtimeMs > best.mtime) {
                    best = { path: fullPath, mtime: stat.mtimeMs };
                }
            } catch {
                continue;
            }
        }
    }
    return best?.path ?? null;
}

async function readJsonIfPresent<T>(path: string): Promise<T | null> {
    try {
        const raw = await fs.readFile(path, "utf-8");
        return JSON.parse(raw) as T;
    } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
        // Malformed JSON is treated as absent — the drivers atomic-write
        // these files, but a partial render mid-write would otherwise
        // crash the TUI's whole reload.
        if (err instanceof SyntaxError) return null;
        throw err;
    }
}

async function listDirOrEmpty(dir: string): Promise<string[]> {
    try {
        return await fs.readdir(dir);
    } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
        throw err;
    }
}

async function activeRunToWatchRuns(
    ar: ActiveRun,
    opts: LoadRunsOpts,
    origin: "cli" | "archived",
): Promise<WatchRun[]> {
    const out: WatchRun[] = [];
    for (const t of ar.tasks) {
        const logPath = await findLatestLogFile(opts.logsRoot, t.id);
        out.push({
            source: origin,
            runId: `${origin}:${ar.run_id}:${t.id}`,
            issueId: t.id,
            workflow: "orchestrator",
            step: taskStep(t.status),
            executor: opts.executorLabel,
            status: taskStatusToWatch(t.status),
            startedAt: ar.started_at,
            endedAt: ar.ended_at,
            containerId: t.container_id,
            logPath,
            worktreeDir: join(opts.repoRoot, ".worktrees", t.slug),
            prNumber: t.pr_number,
            error: t.last_error,
        });
    }
    return out;
}

/** Discover every run the TUI should surface and sort them for display.
 *  Pure I/O — does not mutate the underlying stores. Returns an empty
 *  array when every source is missing on disk (fresh project). */
export async function loadRuns(opts: LoadRunsOpts): Promise<WatchRun[]> {
    const out: WatchRun[] = [];

    const ar = await readJsonIfPresent<ActiveRun>(opts.activeRunPath);
    if (ar !== null) {
        out.push(...(await activeRunToWatchRuns(ar, opts, "cli")));
    }

    const mcpDirs = await listDirOrEmpty(opts.mcpRunsRoot);
    for (const dir of mcpDirs) {
        const recordPath = join(opts.mcpRunsRoot, dir, "run.json");
        const r = await readJsonIfPresent<RunRecord>(recordPath);
        if (r === null) continue;
        const status = mcpStatusToWatch(r.status);
        out.push({
            source: "mcp",
            runId: `mcp:${r.run_id}`,
            issueId: r.linear_id,
            workflow: r.workflow,
            step: r.status === "running" ? r.workflow : r.status,
            executor: opts.executorLabel,
            status,
            startedAt: r.started_at,
            endedAt: r.ended_at,
            containerId: null,
            logPath: join(opts.mcpRunsRoot, dir, "log"),
            worktreeDir: null,
            prNumber: r.pr_number,
            error: r.failure?.message ?? null,
        });
    }

    if (opts.includeRecent) {
        const cutoff = (opts.now ?? Date.now()) - ONE_DAY_MS;
        const files = await listDirOrEmpty(opts.runsHistoryDir);
        for (const f of files) {
            if (!f.endsWith(".json")) continue;
            const archived = await readJsonIfPresent<ActiveRun>(
                join(opts.runsHistoryDir, f),
            );
            if (archived === null) continue;
            const ended = archived.ended_at
                ? Date.parse(archived.ended_at)
                : Number.NaN;
            if (Number.isFinite(ended) && ended < cutoff) continue;
            out.push(...(await activeRunToWatchRuns(archived, opts, "archived")));
        }
    }

    out.sort(compareRuns);
    return out;
}

/** Ordering: active first (queued / running / paused / awaiting_review),
 *  then needs_human, then terminal (done / failed). Within a bucket,
 *  most recent `startedAt` first so the freshest work is at the top. */
export function compareRuns(a: WatchRun, b: WatchRun): number {
    const ra = statusBucket(a.status);
    const rb = statusBucket(b.status);
    if (ra !== rb) return ra - rb;
    // Recent first.
    const ta = Date.parse(a.startedAt);
    const tb = Date.parse(b.startedAt);
    if (Number.isFinite(ta) && Number.isFinite(tb) && ta !== tb) return tb - ta;
    return a.runId.localeCompare(b.runId);
}

function statusBucket(s: WatchStatus): number {
    switch (s) {
        case "running":
            return 0;
        case "awaiting_review":
            return 1;
        case "paused":
            return 2;
        case "queued":
            return 3;
        case "needs_human":
            return 4;
        case "failed":
            return 5;
        case "done":
            return 6;
    }
}

/** Aggregate counters surfaced in the bottom bar. `doneToday` and
 *  `errorsToday` are within a rolling 24h window — not midnight — so
 *  the TUI gives sensible numbers regardless of when you started it. */
export function computeTotals(
    runs: WatchRun[],
    now: number = Date.now(),
): WatchTotals {
    const cutoff = now - ONE_DAY_MS;
    let running = 0;
    let queued = 0;
    let doneToday = 0;
    let errorsToday = 0;
    for (const r of runs) {
        if (r.status === "running") running++;
        else if (r.status === "queued") queued++;
        if (r.endedAt !== null) {
            const ended = Date.parse(r.endedAt);
            if (Number.isFinite(ended) && ended >= cutoff) {
                if (r.status === "done") doneToday++;
                else if (
                    r.status === "failed" ||
                    r.status === "needs_human"
                ) errorsToday++;
            }
        }
    }
    return { running, queued, doneToday, errorsToday };
}

/** Read a chunk of a log file for display. Reads the whole file when
 *  it's small; truncates to the last `maxBytes` otherwise so a
 *  multi-megabyte log doesn't OOM the TUI. */
export async function readLogTail(
    path: string,
    maxBytes = 65_536,
): Promise<string> {
    let handle: import("node:fs/promises").FileHandle | null = null;
    try {
        handle = await fs.open(path, "r");
        const stat = await handle.stat();
        const size = stat.size;
        if (size <= maxBytes) {
            const buf = Buffer.alloc(size);
            await handle.read(buf, 0, size, 0);
            return buf.toString("utf-8");
        }
        const buf = Buffer.alloc(maxBytes);
        await handle.read(buf, 0, maxBytes, size - maxBytes);
        return buf.toString("utf-8");
    } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "ENOENT") return "";
        throw err;
    } finally {
        await handle?.close();
    }
}
