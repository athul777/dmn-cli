import { describe, expect, test } from "bun:test";
import { pickNext, unsatisfiedBlockers } from "./scheduler.ts";
import type { Task, TaskStatus } from "./state.ts";

const task = (
    id: string,
    overrides: Partial<Task> = {},
): Task => ({
    id,
    slug: `slug-${id.toLowerCase()}`,
    status: "queued",
    linear_blocked_by: [],
    files_to_modify: [],
    attempts: 0,
    last_exit_code: null,
    added_at: "2026-05-10T00:00:00Z",
    pr_number: null,
    container_id: null,
    last_error: null,
    ...overrides,
});

describe("pickNext", () => {
    test("returns null when no tasks are queued", () => {
        const tasks: Task[] = [
            task("MAN-1", { status: "done" }),
            task("MAN-2", { status: "done" }),
        ];
        expect(pickNext(tasks, new Set())).toBeNull();
    });

    test("returns the only queued task when there are no blockers", () => {
        const tasks: Task[] = [task("MAN-1")];
        const next = pickNext(tasks, new Set());
        expect(next?.id).toBe("MAN-1");
    });

    test("returns the first queued task in array order when multiple are unblocked", () => {
        const tasks: Task[] = [task("MAN-3"), task("MAN-1"), task("MAN-2")];
        expect(pickNext(tasks, new Set())?.id).toBe("MAN-3");
    });

    test("skips a queued task whose blocker is still queued", () => {
        const tasks: Task[] = [
            task("MAN-1"),
            task("MAN-2", { linear_blocked_by: ["MAN-1"] }),
        ];
        expect(pickNext(tasks, new Set())?.id).toBe("MAN-1");
    });

    test("returns the dependent once its blocker is done", () => {
        const tasks: Task[] = [
            task("MAN-1", { status: "done" }),
            task("MAN-2", { linear_blocked_by: ["MAN-1"] }),
        ];
        expect(pickNext(tasks, new Set())?.id).toBe("MAN-2");
    });

    test("treats a pre-satisfied blocker as satisfied (Done at snapshot time)", () => {
        const tasks: Task[] = [
            task("MAN-2", { linear_blocked_by: ["MAN-PRE"] }),
        ];
        expect(pickNext(tasks, new Set(["MAN-PRE"]))?.id).toBe("MAN-2");
    });

    test("does not pick a task that's already in_progress", () => {
        const tasks: Task[] = [
            task("MAN-1", { status: "in_progress" }),
            task("MAN-2"),
        ];
        expect(pickNext(tasks, new Set())?.id).toBe("MAN-2");
    });

    test("does not pick a task whose blocker is needs_human (permanently blocks)", () => {
        const tasks: Task[] = [
            task("MAN-1", { status: "needs_human" }),
            task("MAN-2", { linear_blocked_by: ["MAN-1"] }),
        ];
        expect(pickNext(tasks, new Set())).toBeNull();
    });

    test("does not pick a task whose blocker is failed", () => {
        const tasks: Task[] = [
            task("MAN-1", { status: "failed" }),
            task("MAN-2", { linear_blocked_by: ["MAN-1"] }),
        ];
        expect(pickNext(tasks, new Set())).toBeNull();
    });

    test("multiple blockers — all must be done", () => {
        const tasks: Task[] = [
            task("MAN-1", { status: "done" }),
            task("MAN-2"), // still queued
            task("MAN-3", { linear_blocked_by: ["MAN-1", "MAN-2"] }),
        ];
        // MAN-2 is unblocked and earlier in array → picked.
        expect(pickNext(tasks, new Set())?.id).toBe("MAN-2");
    });

    test("multiple blockers — picks dependent only when all complete", () => {
        const tasks: Task[] = [
            task("MAN-1", { status: "done" }),
            task("MAN-2", { status: "done" }),
            task("MAN-3", { linear_blocked_by: ["MAN-1", "MAN-2"] }),
        ];
        expect(pickNext(tasks, new Set())?.id).toBe("MAN-3");
    });

    test("mix of pre-satisfied and same-run done blockers", () => {
        const tasks: Task[] = [
            task("MAN-1", { status: "done" }),
            task("MAN-2", { linear_blocked_by: ["MAN-1", "MAN-PRE"] }),
        ];
        expect(pickNext(tasks, new Set(["MAN-PRE"]))?.id).toBe("MAN-2");
    });

    test("diamond dep — picks correctly through the levels", () => {
        // A → B,C → D (A blocks B and C; B and C block D)
        const tasks: Task[] = [
            task("A"),
            task("B", { linear_blocked_by: ["A"] }),
            task("C", { linear_blocked_by: ["A"] }),
            task("D", { linear_blocked_by: ["B", "C"] }),
        ];
        expect(pickNext(tasks, new Set())?.id).toBe("A");
        tasks[0].status = "done";
        expect(pickNext(tasks, new Set())?.id).toBe("B");
        tasks[1].status = "done";
        expect(pickNext(tasks, new Set())?.id).toBe("C");
        tasks[2].status = "done";
        expect(pickNext(tasks, new Set())?.id).toBe("D");
        tasks[3].status = "done";
        expect(pickNext(tasks, new Set())).toBeNull();
    });

    test("blocker not in tasks and not pre-satisfied is treated as unsatisfied", () => {
        const tasks: Task[] = [
            task("MAN-1", { linear_blocked_by: ["MAN-MISSING"] }),
        ];
        expect(pickNext(tasks, new Set())).toBeNull();
    });
});

describe("unsatisfiedBlockers", () => {
    test("returns empty when all blockers satisfied", () => {
        const t = task("MAN-2", { linear_blocked_by: ["MAN-1"] });
        const tasks = [task("MAN-1", { status: "done" }), t];
        expect(unsatisfiedBlockers(t, tasks, new Set())).toEqual([]);
    });

    test("returns the unsatisfied subset", () => {
        const t = task("MAN-3", { linear_blocked_by: ["MAN-1", "MAN-2", "MAN-PRE"] });
        const tasks = [task("MAN-1", { status: "done" }), task("MAN-2"), t];
        expect(unsatisfiedBlockers(t, tasks, new Set(["MAN-PRE"])))
            .toEqual(["MAN-2"]);
    });

    test("counts permanently-blocked blockers (needs_human) as unsatisfied", () => {
        const t = task("MAN-2", { linear_blocked_by: ["MAN-1"] });
        const tasks = [task("MAN-1", { status: "needs_human" }), t];
        expect(unsatisfiedBlockers(t, tasks, new Set())).toEqual(["MAN-1"]);
    });
});

describe("pickNext — statuses that are NOT picked", () => {
    // 'queued' and 'needs_review' are the two pickable statuses.
    const skippedStatuses: TaskStatus[] = [
        "in_progress",
        "done",
        "needs_human",
        "failed",
    ];
    for (const s of skippedStatuses) {
        test(`status='${s}' is not picked`, () => {
            const tasks: Task[] = [task("MAN-1", { status: s })];
            expect(pickNext(tasks, new Set())).toBeNull();
        });
    }
});

describe("pickNext — needs_review tasks are picked", () => {
    test("picks an unblocked needs_review task", () => {
        const tasks: Task[] = [task("MAN-1", { status: "needs_review" })];
        expect(pickNext(tasks, new Set())?.id).toBe("MAN-1");
    });

    test("does not pick needs_review task whose blocker is not done", () => {
        const tasks: Task[] = [
            task("MAN-1", { status: "queued" }),
            task("MAN-2", { status: "needs_review", linear_blocked_by: ["MAN-1"] }),
        ];
        expect(pickNext(tasks, new Set())?.id).toBe("MAN-1");
    });
});
