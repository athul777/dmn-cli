// Scheduler — picks the next runnable task from an active-run.
//
// Contract per the design plan:
//   pickNext() returns the first Queued task whose Linear blockers are Done.
//
// At MAX_PARALLEL=1, sophistication doesn't help — there's no critical-path
// scoring or contention graph. The runner loops `pickNext → execute → mark
// done` until pickNext returns null (queue drained or every remaining task
// is permanently blocked).
//
// "Blocker satisfied" means one of:
//   1. The blocker was pre-satisfied at snapshot time (state Done in Linear).
//      The snapshot captured these and the active-run record persists them
//      in `pre_satisfied`.
//   2. The blocker is a same-run task that has reached `status: "done"`.
//
// Anything else (in_progress, needs_review, failed, needs_human, queued)
// means the dependent waits. A blocker stuck at `needs_human` permanently
// blocks its dependents — that's the documented skip-and-continue
// behaviour from the plan's Failure Handling section.

import type { Task } from "./state.ts";

/**
 * Return the first task whose status is `queued` or `needs_review` and
 * whose Linear blockers are all satisfied. Returns null when no such task
 * exists (queue drained or every remaining task is blocked).
 *
 * `needs_review` tasks enter the queue when an issue was already "In Review"
 * at snapshot time — implement is already done, only the review step runs.
 *
 * Walks `tasks` in array order — the snapshot preserves Linear's natural
 * order, which the operator can manipulate by reordering the project view.
 */
export function pickNext(
    tasks: Task[],
    preSatisfied: Set<string>,
): Task | null {
    const doneIds = new Set<string>();
    for (const t of tasks) {
        if (t.status === "done") doneIds.add(t.id);
    }
    for (const t of tasks) {
        if (t.status !== "queued" && t.status !== "needs_review") continue;
        if (allBlockersSatisfied(t, doneIds, preSatisfied)) return t;
    }
    return null;
}

/**
 * Same predicate the loop uses, exported for diagnostics: `mandala-orch
 * status` can list "why is this task still queued?" by surfacing which
 * blockers haven't been satisfied yet.
 */
export function unsatisfiedBlockers(
    task: Task,
    tasks: Task[],
    preSatisfied: Set<string>,
): string[] {
    const doneIds = new Set<string>();
    for (const t of tasks) {
        if (t.status === "done") doneIds.add(t.id);
    }
    return task.linear_blocked_by.filter(
        (id) => !doneIds.has(id) && !preSatisfied.has(id),
    );
}

function allBlockersSatisfied(
    task: Task,
    doneIds: Set<string>,
    preSatisfied: Set<string>,
): boolean {
    for (const dep of task.linear_blocked_by) {
        if (doneIds.has(dep)) continue;
        if (preSatisfied.has(dep)) continue;
        return false;
    }
    return true;
}
