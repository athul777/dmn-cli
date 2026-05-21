import { describe, expect, test } from "bun:test";
import { buildSnapshot } from "./snapshot.ts";
import type { CanonicalStatus, Issue } from "./tracker/types.ts";

const FILES_BODY = `## Overview
A short description.

## Rationale
Why.

## Requirements
1. Do thing.

## Acceptance Criteria
- [ ] thing.

## Estimated Effort
Small.

## Agent Context

### Key Files to Read First
- \`dmn/src/cli.ts\` — needed

### Files to Modify
- \`dmn/src/cli.ts\` — wire it
- \`dmn/src/state.ts\` — extend Task type

### Architecture Constraints
- No data migrations.

### What NOT to Implement
- Auto-fix anything.

### Test Requirements
- Run: \`bun test dmn/src/cli.test.ts\`
`;

/** Build an `Issue` test fixture with sane defaults. Canonical-status
 *  inputs (`queued`, `done`, …) — the provider has already translated
 *  native tracker states into the canonical model by the time buildSnapshot
 *  runs in production. */
const issue = (
    overrides:
        & Partial<Issue>
        & Pick<Issue, "id">
        & { status?: CanonicalStatus },
): Issue => ({
    nativeId: overrides.id,
    title: `Title ${overrides.id}`,
    description: "",
    status: "queued" as CanonicalStatus,
    labels: [],
    assignee: null,
    blockers: [],
    project: null,
    milestone: null,
    createdAt: "2025-01-01T00:00:00Z",
    updatedAt: "2025-01-01T00:00:00Z",
    completedAt: null,
    canceledAt: null,
    ...overrides,
});

describe("buildSnapshot — skip rules", () => {
    test("needs_human (Todo) and queued issues become tasks", () => {
        const r = buildSnapshot([
            issue({ id: "POR-1", status: "needs_human" }),
            issue({ id: "POR-2", status: "queued" }),
        ]);
        expect(r.ok).toBe(true);
        if (!r.ok) return;
        expect(r.snapshot.tasks.map((t) => t.id)).toEqual(["POR-1", "POR-2"]);
        expect(r.snapshot.tasks[0].originalState).toBe("needs_human");
        expect(r.snapshot.tasks[1].originalState).toBe("queued");
    });

    test("in_progress is skipped with a warning and recorded as parallel", () => {
        const r = buildSnapshot([
            issue({ id: "POR-1", status: "in_progress" }),
            issue({ id: "POR-2", status: "queued" }),
        ]);
        expect(r.ok).toBe(true);
        if (!r.ok) return;
        expect(r.snapshot.tasks.map((t) => t.id)).toEqual(["POR-2"]);
        expect(r.snapshot.inProgress.has("POR-1")).toBe(true);
        expect(
            r.snapshot.warnings.some((w) =>
                w.includes("POR-1") && w.includes("in_progress")
            ),
        ).toBe(true);
    });

    test("done is silently pre-satisfied; in_review is queued for review", () => {
        const r = buildSnapshot([
            issue({ id: "POR-1", status: "in_review" }),
            issue({ id: "POR-2", status: "done" }),
            issue({ id: "POR-3", status: "queued" }),
        ]);
        expect(r.ok).toBe(true);
        if (!r.ok) return;
        // POR-1 (in_review) enters the task queue — PR exists but needs review.
        // POR-2 (done) is pre-satisfied and not in tasks.
        expect(r.snapshot.tasks.map((t) => t.id)).toEqual(["POR-1", "POR-3"]);
        expect(r.snapshot.tasks.find((t) => t.id === "POR-1")?.originalState).toBe("in_review");
        expect(r.snapshot.preSatisfied.has("POR-1")).toBe(false);
        expect(r.snapshot.preSatisfied.has("POR-2")).toBe(true);
        // No warnings about in_review or done.
        expect(
            r.snapshot.warnings.some((w) =>
                w.includes("POR-1") || w.includes("POR-2")
            ),
        ).toBe(false);
    });

    test("canceled is silently pre-satisfied (parallels done)", () => {
        const r = buildSnapshot([
            issue({ id: "POR-1", status: "canceled" }),
            issue({ id: "POR-2", status: "queued" }),
        ]);
        expect(r.ok).toBe(true);
        if (!r.ok) return;
        expect(r.snapshot.tasks.map((t) => t.id)).toEqual(["POR-2"]);
        expect(r.snapshot.preSatisfied.has("POR-1")).toBe(true);
        expect(r.snapshot.inProgress.has("POR-1")).toBe(false);
    });
});

describe("buildSnapshot — Files to Modify parsing", () => {
    test("populates files_to_modify from Agent Context section", () => {
        const r = buildSnapshot([
            issue({ id: "POR-1", description: FILES_BODY }),
        ]);
        expect(r.ok).toBe(true);
        if (!r.ok) return;
        expect(r.snapshot.tasks[0].files_to_modify).toEqual([
            "dmn/src/cli.ts",
            "dmn/src/state.ts",
        ]);
    });

    test("returns empty files_to_modify when section missing", () => {
        const r = buildSnapshot([
            issue({ id: "POR-1", description: "## Overview\nNo agent context." }),
        ]);
        expect(r.ok).toBe(true);
        if (!r.ok) return;
        expect(r.snapshot.tasks[0].files_to_modify).toEqual([]);
    });
});

describe("buildSnapshot — dependency edges", () => {
    test("blockers referencing a same-snapshot issue is preserved", () => {
        const r = buildSnapshot([
            issue({ id: "POR-1", status: "queued" }),
            issue({
                id: "POR-2",
                status: "queued",
                blockers: ["POR-1"],
            }),
        ]);
        expect(r.ok).toBe(true);
        if (!r.ok) return;
        const t2 = r.snapshot.tasks.find((t) => t.id === "POR-2");
        expect(t2?.linear_blocked_by).toEqual(["POR-1"]);
    });

    test("blockers referencing a done issue is preserved (resolved at runtime)", () => {
        const r = buildSnapshot([
            issue({ id: "POR-1", status: "done" }),
            issue({
                id: "POR-2",
                status: "queued",
                blockers: ["POR-1"],
            }),
        ]);
        expect(r.ok).toBe(true);
        if (!r.ok) return;
        const t2 = r.snapshot.tasks.find((t) => t.id === "POR-2");
        expect(t2?.linear_blocked_by).toEqual(["POR-1"]);
        expect(r.snapshot.preSatisfied.has("POR-1")).toBe(true);
    });

    test("blockers referencing an out-of-snapshot issue is dropped with a warning", () => {
        // Pre-POR-201 this used Linear "Backlog" — that state never reaches
        // buildSnapshot now (the provider filters out unmapped states), so
        // the equivalent case is a blocker referencing an issue that isn't
        // in the input list at all.
        const r = buildSnapshot([
            issue({
                id: "POR-2",
                status: "queued",
                blockers: ["POR-1"],
            }),
        ]);
        expect(r.ok).toBe(true);
        if (!r.ok) return;
        const t2 = r.snapshot.tasks.find((t) => t.id === "POR-2");
        expect(t2?.linear_blocked_by).toEqual([]);
        expect(
            r.snapshot.warnings.some((w) =>
                w.includes("POR-2") && w.includes("POR-1")
            ),
        ).toBe(true);
    });

    test("blockers referencing an out-of-project issue is dropped with a warning", () => {
        const r = buildSnapshot([
            issue({
                id: "POR-1",
                status: "queued",
                blockers: ["POR-999"],
            }),
        ]);
        expect(r.ok).toBe(true);
        if (!r.ok) return;
        expect(r.snapshot.tasks[0].linear_blocked_by).toEqual([]);
        expect(
            r.snapshot.warnings.some((w) => w.includes("POR-999")),
        ).toBe(true);
    });
});

describe("buildSnapshot — cycle detection", () => {
    test("aborts when a 2-task cycle exists", () => {
        const r = buildSnapshot([
            issue({
                id: "POR-1",
                status: "queued",
                blockers: ["POR-2"],
            }),
            issue({
                id: "POR-2",
                status: "queued",
                blockers: ["POR-1"],
            }),
        ]);
        expect(r.ok).toBe(false);
        if (r.ok) return;
        expect(r.cycle).toContain("POR-1");
        expect(r.cycle).toContain("POR-2");
    });

    test("aborts on a 3-task cycle", () => {
        const r = buildSnapshot([
            issue({
                id: "POR-A",
                status: "queued",
                blockers: ["POR-C"],
            }),
            issue({
                id: "POR-B",
                status: "queued",
                blockers: ["POR-A"],
            }),
            issue({
                id: "POR-C",
                status: "queued",
                blockers: ["POR-B"],
            }),
        ]);
        expect(r.ok).toBe(false);
    });

    test("self-loop is a cycle", () => {
        const r = buildSnapshot([
            issue({
                id: "POR-1",
                status: "queued",
                blockers: ["POR-1"],
            }),
        ]);
        expect(r.ok).toBe(false);
        if (r.ok) return;
        expect(r.cycle).toContain("POR-1");
    });

    test("DAG with a diamond is fine", () => {
        const r = buildSnapshot([
            issue({ id: "POR-A", status: "queued" }),
            issue({
                id: "POR-B",
                status: "queued",
                blockers: ["POR-A"],
            }),
            issue({
                id: "POR-C",
                status: "queued",
                blockers: ["POR-A"],
            }),
            issue({
                id: "POR-D",
                status: "queued",
                blockers: ["POR-B", "POR-C"],
            }),
        ]);
        expect(r.ok).toBe(true);
    });

    test("cycle that crosses through a done blocker is still detected if both legs reach back", () => {
        // The done issue is a leaf and cannot participate in a cycle, but if
        // the rest of the graph forms one, detection should still fire.
        const r = buildSnapshot([
            issue({ id: "POR-DONE", status: "done" }),
            issue({
                id: "POR-A",
                status: "queued",
                blockers: ["POR-B", "POR-DONE"],
            }),
            issue({
                id: "POR-B",
                status: "queued",
                blockers: ["POR-A"],
            }),
        ]);
        expect(r.ok).toBe(false);
    });
});

describe("buildSnapshot — order preservation", () => {
    test("tasks preserve the order of input issues (provider-supplied)", () => {
        const r = buildSnapshot([
            issue({ id: "POR-3", status: "queued" }),
            issue({ id: "POR-1", status: "needs_human" }),
            issue({ id: "POR-2", status: "queued" }),
        ]);
        expect(r.ok).toBe(true);
        if (!r.ok) return;
        expect(r.snapshot.tasks.map((t) => t.id)).toEqual([
            "POR-3",
            "POR-1",
            "POR-2",
        ]);
    });
});
