import { describe, expect, test } from "bun:test";
import { buildSnapshot, type ProjectIssueRaw } from "./snapshot.ts";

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
- \`mandala-orch/src/cli.ts\` — needed

### Files to Modify
- \`mandala-orch/src/cli.ts\` — wire it
- \`mandala-orch/src/state.ts\` — extend Task type

### Architecture Constraints
- No data migrations.

### What NOT to Implement
- Auto-fix anything.

### Test Requirements
- Run: \`bun test mandala-orch/src/cli.test.ts\`
`;

const issue = (
    overrides: Partial<ProjectIssueRaw> & Pick<ProjectIssueRaw, "identifier">,
): ProjectIssueRaw => ({
    title: `Title ${overrides.identifier}`,
    description: "",
    stateName: "Queued",
    blockedBy: [],
    ...overrides,
});

describe("buildSnapshot — skip rules", () => {
    test("Todo and Queued issues become tasks", () => {
        const r = buildSnapshot([
            issue({ identifier: "MAN-1", stateName: "Todo" }),
            issue({ identifier: "MAN-2", stateName: "Queued" }),
        ]);
        expect(r.ok).toBe(true);
        if (!r.ok) return;
        expect(r.snapshot.tasks.map((t) => t.id)).toEqual(["MAN-1", "MAN-2"]);
        expect(r.snapshot.tasks[0].originalState).toBe("Todo");
        expect(r.snapshot.tasks[1].originalState).toBe("Queued");
    });

    test("In Progress is skipped with a warning and recorded as parallel", () => {
        const r = buildSnapshot([
            issue({ identifier: "MAN-1", stateName: "In Progress" }),
            issue({ identifier: "MAN-2", stateName: "Queued" }),
        ]);
        expect(r.ok).toBe(true);
        if (!r.ok) return;
        expect(r.snapshot.tasks.map((t) => t.id)).toEqual(["MAN-2"]);
        expect(r.snapshot.inProgress.has("MAN-1")).toBe(true);
        expect(
            r.snapshot.warnings.some((w) =>
                w.includes("MAN-1") && w.includes("In Progress")
            ),
        ).toBe(true);
    });

    test("Done is silently pre-satisfied; In Review is queued for review", () => {
        const r = buildSnapshot([
            issue({ identifier: "MAN-1", stateName: "In Review" }),
            issue({ identifier: "MAN-2", stateName: "Done" }),
            issue({ identifier: "MAN-3", stateName: "Queued" }),
        ]);
        expect(r.ok).toBe(true);
        if (!r.ok) return;
        // MAN-1 (In Review) enters the task queue — PR exists but needs review.
        // MAN-2 (Done) is pre-satisfied and not in tasks.
        expect(r.snapshot.tasks.map((t) => t.id)).toEqual(["MAN-1", "MAN-3"]);
        expect(r.snapshot.tasks.find((t) => t.id === "MAN-1")?.originalState).toBe("In Review");
        expect(r.snapshot.preSatisfied.has("MAN-1")).toBe(false);
        expect(r.snapshot.preSatisfied.has("MAN-2")).toBe(true);
        // No warnings about In Review or Done.
        expect(
            r.snapshot.warnings.some((w) =>
                w.includes("MAN-1") || w.includes("MAN-2")
            ),
        ).toBe(false);
    });

    test("Backlog is skipped entirely (not in dep graph, not pre-satisfied)", () => {
        const r = buildSnapshot([
            issue({ identifier: "MAN-1", stateName: "Backlog" }),
            issue({ identifier: "MAN-2", stateName: "Queued" }),
        ]);
        expect(r.ok).toBe(true);
        if (!r.ok) return;
        expect(r.snapshot.tasks.map((t) => t.id)).toEqual(["MAN-2"]);
        expect(r.snapshot.preSatisfied.has("MAN-1")).toBe(false);
        expect(r.snapshot.inProgress.has("MAN-1")).toBe(false);
    });

    test("unfamiliar states (Cancelled, Triage) are silently skipped", () => {
        const r = buildSnapshot([
            issue({ identifier: "MAN-1", stateName: "Cancelled" }),
            issue({ identifier: "MAN-2", stateName: "Triage" }),
            issue({ identifier: "MAN-3", stateName: "Queued" }),
        ]);
        expect(r.ok).toBe(true);
        if (!r.ok) return;
        expect(r.snapshot.tasks.map((t) => t.id)).toEqual(["MAN-3"]);
    });
});

describe("buildSnapshot — Files to Modify parsing", () => {
    test("populates files_to_modify from Agent Context section", () => {
        const r = buildSnapshot([
            issue({ identifier: "MAN-1", description: FILES_BODY }),
        ]);
        expect(r.ok).toBe(true);
        if (!r.ok) return;
        expect(r.snapshot.tasks[0].files_to_modify).toEqual([
            "mandala-orch/src/cli.ts",
            "mandala-orch/src/state.ts",
        ]);
    });

    test("returns empty files_to_modify when section missing", () => {
        const r = buildSnapshot([
            issue({ identifier: "MAN-1", description: "## Overview\nNo agent context." }),
        ]);
        expect(r.ok).toBe(true);
        if (!r.ok) return;
        expect(r.snapshot.tasks[0].files_to_modify).toEqual([]);
    });
});

describe("buildSnapshot — dependency edges", () => {
    test("blocked_by referencing a same-snapshot issue is preserved", () => {
        const r = buildSnapshot([
            issue({ identifier: "MAN-1", stateName: "Queued" }),
            issue({
                identifier: "MAN-2",
                stateName: "Queued",
                blockedBy: ["MAN-1"],
            }),
        ]);
        expect(r.ok).toBe(true);
        if (!r.ok) return;
        const t2 = r.snapshot.tasks.find((t) => t.id === "MAN-2");
        expect(t2?.linear_blocked_by).toEqual(["MAN-1"]);
    });

    test("blocked_by referencing a Done issue is preserved (resolved at runtime)", () => {
        const r = buildSnapshot([
            issue({ identifier: "MAN-1", stateName: "Done" }),
            issue({
                identifier: "MAN-2",
                stateName: "Queued",
                blockedBy: ["MAN-1"],
            }),
        ]);
        expect(r.ok).toBe(true);
        if (!r.ok) return;
        const t2 = r.snapshot.tasks.find((t) => t.id === "MAN-2");
        expect(t2?.linear_blocked_by).toEqual(["MAN-1"]);
        expect(r.snapshot.preSatisfied.has("MAN-1")).toBe(true);
    });

    test("blocked_by referencing a Backlog issue is dropped with a warning", () => {
        const r = buildSnapshot([
            issue({ identifier: "MAN-1", stateName: "Backlog" }),
            issue({
                identifier: "MAN-2",
                stateName: "Queued",
                blockedBy: ["MAN-1"],
            }),
        ]);
        expect(r.ok).toBe(true);
        if (!r.ok) return;
        const t2 = r.snapshot.tasks.find((t) => t.id === "MAN-2");
        expect(t2?.linear_blocked_by).toEqual([]);
        expect(
            r.snapshot.warnings.some((w) =>
                w.includes("MAN-2") && w.includes("MAN-1")
            ),
        ).toBe(true);
    });

    test("blocked_by referencing an out-of-project issue is dropped with a warning", () => {
        const r = buildSnapshot([
            issue({
                identifier: "MAN-1",
                stateName: "Queued",
                blockedBy: ["MAN-999"],
            }),
        ]);
        expect(r.ok).toBe(true);
        if (!r.ok) return;
        expect(r.snapshot.tasks[0].linear_blocked_by).toEqual([]);
        expect(
            r.snapshot.warnings.some((w) => w.includes("MAN-999")),
        ).toBe(true);
    });
});

describe("buildSnapshot — cycle detection", () => {
    test("aborts when a 2-task cycle exists", () => {
        const r = buildSnapshot([
            issue({
                identifier: "MAN-1",
                stateName: "Queued",
                blockedBy: ["MAN-2"],
            }),
            issue({
                identifier: "MAN-2",
                stateName: "Queued",
                blockedBy: ["MAN-1"],
            }),
        ]);
        expect(r.ok).toBe(false);
        if (r.ok) return;
        expect(r.cycle).toContain("MAN-1");
        expect(r.cycle).toContain("MAN-2");
    });

    test("aborts on a 3-task cycle", () => {
        const r = buildSnapshot([
            issue({
                identifier: "MAN-A",
                stateName: "Queued",
                blockedBy: ["MAN-C"],
            }),
            issue({
                identifier: "MAN-B",
                stateName: "Queued",
                blockedBy: ["MAN-A"],
            }),
            issue({
                identifier: "MAN-C",
                stateName: "Queued",
                blockedBy: ["MAN-B"],
            }),
        ]);
        expect(r.ok).toBe(false);
    });

    test("self-loop is a cycle", () => {
        const r = buildSnapshot([
            issue({
                identifier: "MAN-1",
                stateName: "Queued",
                blockedBy: ["MAN-1"],
            }),
        ]);
        expect(r.ok).toBe(false);
        if (r.ok) return;
        expect(r.cycle).toContain("MAN-1");
    });

    test("DAG with a diamond is fine", () => {
        const r = buildSnapshot([
            issue({ identifier: "MAN-A", stateName: "Queued" }),
            issue({
                identifier: "MAN-B",
                stateName: "Queued",
                blockedBy: ["MAN-A"],
            }),
            issue({
                identifier: "MAN-C",
                stateName: "Queued",
                blockedBy: ["MAN-A"],
            }),
            issue({
                identifier: "MAN-D",
                stateName: "Queued",
                blockedBy: ["MAN-B", "MAN-C"],
            }),
        ]);
        expect(r.ok).toBe(true);
    });

    test("cycle that crosses through a Done blocker is still detected if both legs reach back", () => {
        // The Done issue is a leaf and cannot participate in a cycle, but if
        // the rest of the graph forms one, detection should still fire.
        const r = buildSnapshot([
            issue({ identifier: "MAN-DONE", stateName: "Done" }),
            issue({
                identifier: "MAN-A",
                stateName: "Queued",
                blockedBy: ["MAN-B", "MAN-DONE"],
            }),
            issue({
                identifier: "MAN-B",
                stateName: "Queued",
                blockedBy: ["MAN-A"],
            }),
        ]);
        expect(r.ok).toBe(false);
    });
});

describe("buildSnapshot — order preservation", () => {
    test("tasks preserve the order of input issues (Linear-supplied)", () => {
        const r = buildSnapshot([
            issue({ identifier: "MAN-3", stateName: "Queued" }),
            issue({ identifier: "MAN-1", stateName: "Todo" }),
            issue({ identifier: "MAN-2", stateName: "Queued" }),
        ]);
        expect(r.ok).toBe(true);
        if (!r.ok) return;
        expect(r.snapshot.tasks.map((t) => t.id)).toEqual([
            "MAN-3",
            "MAN-1",
            "MAN-2",
        ]);
    });
});
