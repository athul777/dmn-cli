// Phase snapshot — build the immutable task list at run-start.
//
// "Snapshot" is the operator-facing word for "freeze the project state right
// now and only execute that frozen list, even if the tracker gets new issues
// mid-run." Once `dmn run-phase` has produced a Snapshot and written
// active-run.json, new issues created in the same project are NOT
// auto-included — that's the immutability contract from the design doc.
//
// Pure `buildSnapshot()` operates over an issue list (testable without I/O);
// the orchestrator fetches the input via `TrackerProvider.listProjectIssues`.
// Skip rules per the design plan §"Per-Phase Lifecycle":
//
//   * queued / needs_human  → executable task; included in `tasks`
//                             (implement + review). Pre-POR-201 these
//                             corresponded to Linear "Queued" / "Todo";
//                             the canonical model unifies "ready to pick"
//                             into a single concept by virtue of the
//                             statusMap inversion.
//   * in_review             → executable task; included in `tasks` as
//                             needs_review (implement already done, review
//                             still pending; PR exists but is not merged —
//                             NOT a satisfied blocker yet)
//   * in_progress           → skipped with operator warning (parallel
//                             session owns it); recorded as a known node
//                             so a dependent in our run is recognised as
//                             blocked
//   * done / canceled       → silently skipped but treated as pre-satisfied
//                             blockers
//   * Anything else         → not surfaced by the provider (states with no
//                             canonical statusMap entry are filtered out
//                             during fetch; e.g. Linear "Backlog" / "Triage")
//
// Cycle detection runs over the full known graph (queued/needs_human/
// in_progress/in_review/done/canceled) and aborts the run on detection. We
// do not attempt to break cycles automatically; an operator must edit the
// tracker.

import { extractFilesToModify } from "./lint.ts";
import type { CanonicalStatus, Issue } from "./tracker/types.ts";

export type SnapshotTask = {
    id: string;
    title: string;
    /** Canonical state at snapshot time. Only `queued`, `needs_human`,
     *  and `in_review` ever appear here — anything else is filtered into
     *  `preSatisfied` / `inProgress` / dropped before this struct is
     *  built. */
    originalState: Extract<CanonicalStatus, "queued" | "needs_human" | "in_review">;
    linear_blocked_by: string[];
    files_to_modify: string[];
};

export type Snapshot = {
    tasks: SnapshotTask[];
    /** Identifiers that are `done` / `canceled` at snapshot time — count
     *  as satisfied blockers. */
    preSatisfied: Set<string>;
    /** Identifiers `in_progress` in a parallel session — surfaced to operator. */
    inProgress: Set<string>;
    /** Free-form warnings to log before the run starts. */
    warnings: string[];
};

export type BuildSnapshotResult =
    | { ok: true; snapshot: Snapshot }
    | { ok: false; cycle: string };

const ACTIVE_TASK_STATES = new Set<CanonicalStatus>(["queued", "needs_human"]);
const REVIEW_PENDING_STATE: CanonicalStatus = "in_review";
const PRE_SATISFIED_STATES = new Set<CanonicalStatus>(["done", "canceled"]);
const PARALLEL_SESSION_STATE: CanonicalStatus = "in_progress";

/**
 * Pure builder over a fetched issue list. No I/O — caller fetches issues
 * (typically via `TrackerProvider.listProjectIssues`) and feeds them in.
 * Returns either `{ ok: true, snapshot }` or `{ ok: false, cycle }` when
 * a cycle is detected over the active subgraph.
 */
export function buildSnapshot(issues: Issue[]): BuildSnapshotResult {
    const warnings: string[] = [];
    const preSatisfied = new Set<string>();
    const inProgress = new Set<string>();
    const tasks: SnapshotTask[] = [];
    const knownIds = new Set<string>();

    // First pass: classify each issue and collect known-node set.
    for (const issue of issues) {
        const state = issue.status;
        knownIds.add(issue.id);
        if (ACTIVE_TASK_STATES.has(state)) {
            tasks.push({
                id: issue.id,
                title: issue.title,
                originalState: state as "queued" | "needs_human",
                linear_blocked_by: [...issue.blockers],
                files_to_modify: extractFilesToModify(issue.description),
            });
            continue;
        }
        if (state === REVIEW_PENDING_STATE) {
            // PR exists but hasn't been reviewed/merged yet — queue for review
            // only. Downstream tasks must wait until this reaches Done.
            tasks.push({
                id: issue.id,
                title: issue.title,
                originalState: "in_review",
                linear_blocked_by: [...issue.blockers],
                files_to_modify: extractFilesToModify(issue.description),
            });
            continue;
        }
        if (PRE_SATISFIED_STATES.has(state)) {
            preSatisfied.add(issue.id);
            continue;
        }
        if (state === PARALLEL_SESSION_STATE) {
            inProgress.add(issue.id);
            warnings.push(
                `${issue.id} is in_progress (parallel session); skipping. Dependents in this run will not start until it completes manually.`,
            );
            continue;
        }
        // Any other canonical state would be unreachable today — the
        // canonical model only defines the six handled above. Provider-
        // filtered states (e.g. Linear "Backlog") never reach this loop.
    }

    // Second pass: drop dangling blockers (issues that were unmapped or not
    // in the project at all). The scheduler can't act on a blocker we don't
    // know about, and silently dropping is friendlier than failing the run
    // on a stale tracker relation pointing at an out-of-scope issue. Cycle
    // detection runs only over edges that survive this filter.
    const droppedRefs = new Map<string, string[]>();
    for (const t of tasks) {
        const known: string[] = [];
        const dropped: string[] = [];
        for (const dep of t.linear_blocked_by) {
            if (knownIds.has(dep) || preSatisfied.has(dep)) {
                known.push(dep);
            } else {
                dropped.push(dep);
            }
        }
        t.linear_blocked_by = known;
        if (dropped.length > 0) droppedRefs.set(t.id, dropped);
    }
    for (const [id, drops] of droppedRefs) {
        warnings.push(
            `${id} declared blockers not present in this snapshot (out-of-project or unmapped state): ${
                drops.join(", ")
            }; treating as satisfied.`,
        );
    }

    // Cycle detect across the full active subgraph. Pre-satisfied edges
    // (already-Done blockers) are leaves and never participate in cycles,
    // but we include them as nodes anyway for self-contained semantics.
    const adj = new Map<string, string[]>();
    for (const t of tasks) adj.set(t.id, t.linear_blocked_by);
    for (const id of preSatisfied) if (!adj.has(id)) adj.set(id, []);
    for (const id of inProgress) if (!adj.has(id)) adj.set(id, []);
    const cycle = detectCycle(adj);
    if (cycle !== null) {
        return { ok: false, cycle };
    }

    return {
        ok: true,
        snapshot: { tasks, preSatisfied, inProgress, warnings },
    };
}

function detectCycle(adj: Map<string, string[]>): string | null {
    const WHITE = 0, GRAY = 1, BLACK = 2;
    const color = new Map<string, number>();
    for (const id of adj.keys()) color.set(id, WHITE);
    const path: string[] = [];

    function dfs(u: string): string | null {
        color.set(u, GRAY);
        path.push(u);
        const deps = adj.get(u) ?? [];
        for (const v of deps) {
            if (!adj.has(v)) continue;
            if (color.get(v) === GRAY) {
                const start = path.indexOf(v);
                return [...path.slice(start), v].join(" → ");
            }
            if (color.get(v) === WHITE) {
                const found = dfs(v);
                if (found !== null) return found;
            }
        }
        path.pop();
        color.set(u, BLACK);
        return null;
    }

    for (const id of adj.keys()) {
        if (color.get(id) === WHITE) {
            const cyc = dfs(id);
            if (cyc !== null) return cyc;
        }
    }
    return null;
}
