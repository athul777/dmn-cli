import { describe, expect, test } from "bun:test";
import { promises as fs } from "node:fs";
import { join } from "node:path";
import {
    formatValidationReport,
    type PhasePlan,
    validatePhasePlan,
} from "./validate-plan.ts";

const COMPLIANT_BODY = (modifyPaths: string[]) =>
    `## Overview
A.

## Rationale
B.

## Requirements
1. Do X.

## Acceptance Criteria
- [ ] X.

## Estimated Effort
Small.

## Agent Context

### Key Files to Read First
- \`mandala-orch/src/cli.ts\` — context

### Files to Modify
${modifyPaths.map((p) => `- \`${p}\` — change`).join("\n")}

### Architecture Constraints
- No data migrations.

### What NOT to Implement
- Auto-fix.

### Test Requirements
- Run: \`bun test\`
`;

const acyclicPlan: PhasePlan = {
    phase: "Test Phase",
    phase_branch: "test-phase",
    autonomous: true,
    tasks: [
        {
            id: "MAN-100",
            slug: "man-100-a",
            linear_blocked_by: [],
            files_to_modify: ["a.ts"],
        },
        {
            id: "MAN-101",
            slug: "man-101-b",
            linear_blocked_by: ["MAN-100"],
            files_to_modify: ["b.ts"],
        },
    ],
};

const cyclicPlan: PhasePlan = {
    phase: "Cyclic Phase",
    phase_branch: "cyclic-phase",
    tasks: [
        {
            id: "MAN-200",
            linear_blocked_by: ["MAN-201"],
            files_to_modify: ["a.ts"],
        },
        {
            id: "MAN-201",
            linear_blocked_by: ["MAN-202"],
            files_to_modify: ["b.ts"],
        },
        {
            id: "MAN-202",
            linear_blocked_by: ["MAN-200"],
            files_to_modify: ["c.ts"],
        },
    ],
};

describe("validatePhasePlan — structural", () => {
    test("rejects malformed JSON", async () => {
        const r = await validatePhasePlan("{not json");
        expect(r.ok).toBe(false);
        expect(r.findings.some((f) => f.rule === "plan-parse-error")).toBe(
            true,
        );
    });

    test("rejects an array at root", async () => {
        const r = await validatePhasePlan("[]");
        expect(r.ok).toBe(false);
        expect(r.findings.some((f) => f.rule === "plan-bad-root")).toBe(true);
    });

    test("rejects a plan missing `phase` and `phase_branch`", async () => {
        const r = await validatePhasePlan(
            JSON.stringify({ tasks: acyclicPlan.tasks }),
        );
        expect(r.ok).toBe(false);
        expect(r.findings.some((f) => f.rule === "plan-missing-phase")).toBe(
            true,
        );
        expect(r.findings.some((f) => f.rule === "plan-missing-branch")).toBe(
            true,
        );
    });

    test("rejects an empty tasks array", async () => {
        const r = await validatePhasePlan(
            JSON.stringify({
                phase: "P",
                phase_branch: "p",
                tasks: [],
            }),
        );
        expect(r.ok).toBe(false);
        expect(r.findings.some((f) => f.rule === "plan-no-tasks")).toBe(true);
    });

    test("rejects malformed task ids", async () => {
        const r = await validatePhasePlan(
            JSON.stringify({
                phase: "P",
                phase_branch: "p",
                tasks: [
                    {
                        id: "not-an-id",
                        linear_blocked_by: [],
                        files_to_modify: [],
                    },
                ],
            }),
        );
        expect(r.ok).toBe(false);
        expect(r.findings.some((f) => f.rule === "task-bad-id")).toBe(true);
    });

    test("rejects duplicate task ids", async () => {
        const r = await validatePhasePlan(
            JSON.stringify({
                phase: "P",
                phase_branch: "p",
                tasks: [
                    {
                        id: "MAN-1",
                        linear_blocked_by: [],
                        files_to_modify: ["a"],
                    },
                    {
                        id: "MAN-1",
                        linear_blocked_by: [],
                        files_to_modify: ["b"],
                    },
                ],
            }),
        );
        expect(r.ok).toBe(false);
        expect(r.findings.some((f) => f.rule === "task-duplicate-id")).toBe(
            true,
        );
    });
});

describe("validatePhasePlan — cycle detection", () => {
    test("acyclic plan passes structural + cycle check", async () => {
        const r = await validatePhasePlan(JSON.stringify(acyclicPlan));
        expect(r.ok).toBe(true);
        expect(r.findings).toHaveLength(0);
    });

    test("cyclic plan reports a clear error message with the cycle path", async () => {
        const r = await validatePhasePlan(JSON.stringify(cyclicPlan));
        expect(r.ok).toBe(false);
        const cycleFinding = r.findings.find((f) => f.rule === "plan-cycle");
        expect(cycleFinding).toBeDefined();
        expect(cycleFinding!.message).toContain("MAN-200");
        expect(cycleFinding!.message).toContain("MAN-201");
        expect(cycleFinding!.message).toContain("MAN-202");
        expect(cycleFinding!.message).toContain("→");
    });

    test("ignores external blocked_by ids that reference tasks outside the plan", async () => {
        const planWithExternalDep: PhasePlan = {
            phase: "P",
            phase_branch: "p",
            tasks: [
                {
                    id: "MAN-300",
                    linear_blocked_by: ["MAN-999"],
                    files_to_modify: ["a"],
                },
            ],
        };
        const r = await validatePhasePlan(JSON.stringify(planWithExternalDep));
        expect(r.ok).toBe(true);
    });
});

describe("validatePhasePlan — issue lint and files-to-modify match", () => {
    test("rejects a plan referencing a Linear issue that fails lint", async () => {
        const fetchIssueBody = async (id: string): Promise<string | null> => {
            if (id === "MAN-100") {
                return COMPLIANT_BODY(["a.ts"]).replace(
                    "- [ ] X.",
                    "Some prose AC.",
                );
            }
            if (id === "MAN-101") return COMPLIANT_BODY(["b.ts"]);
            return null;
        };
        const r = await validatePhasePlan(JSON.stringify(acyclicPlan), {
            fetchIssueBody,
            fileExists: () => true,
        });
        expect(r.ok).toBe(false);
        expect(
            r.findings.some(
                (f) =>
                    f.rule.startsWith("task-lint:") &&
                    f.message.includes("MAN-100"),
            ),
        ).toBe(true);
    });

    test("rejects a plan whose files_to_modify diverges from the issue body", async () => {
        const fetchIssueBody = async (id: string): Promise<string | null> => {
            if (id === "MAN-100") return COMPLIANT_BODY(["a.ts", "extra.ts"]);
            if (id === "MAN-101") return COMPLIANT_BODY(["b.ts"]);
            return null;
        };
        const r = await validatePhasePlan(JSON.stringify(acyclicPlan), {
            fetchIssueBody,
            fileExists: () => true,
        });
        expect(r.ok).toBe(false);
        const mismatch = r.findings.find((f) => f.rule === "files-mismatch");
        expect(mismatch).toBeDefined();
        expect(mismatch!.message).toContain("MAN-100");
        expect(mismatch!.message).toContain("extra.ts");
    });

    test("reports task-issue-missing when a referenced issue cannot be fetched", async () => {
        const fetchIssueBody = async () => null;
        const r = await validatePhasePlan(JSON.stringify(acyclicPlan), {
            fetchIssueBody,
        });
        expect(r.ok).toBe(false);
        expect(r.findings.filter((f) => f.rule === "task-issue-missing")).
            toHaveLength(2);
    });

    test("compliant plan + compliant issues + matching files passes end-to-end", async () => {
        const fetchIssueBody = async (id: string): Promise<string | null> => {
            if (id === "MAN-100") return COMPLIANT_BODY(["a.ts"]);
            if (id === "MAN-101") return COMPLIANT_BODY(["b.ts"]);
            return null;
        };
        const r = await validatePhasePlan(JSON.stringify(acyclicPlan), {
            fetchIssueBody,
            fileExists: () => true,
        });
        expect(r.ok).toBe(true);
        expect(r.findings).toHaveLength(0);
    });
});

describe("docs/plans/sample-plan.json fixture", () => {
    test("the on-disk sample plan passes structural and cycle checks", async () => {
        const path = join(import.meta.dir, "..", "docs", "plans", "sample-plan.json");
        const raw = await fs.readFile(path, "utf-8");
        const r = await validatePhasePlan(raw);
        expect(r.ok).toBe(true);
    });
});

describe("formatValidationReport", () => {
    test("renders pass without findings", () => {
        const out = formatValidationReport(
            { ok: true, findings: [] },
            "sample-plan.json",
        );
        expect(out).toBe("validate pass: sample-plan.json");
    });

    test("renders FAIL with each finding indented", () => {
        const out = formatValidationReport(
            {
                ok: false,
                findings: [
                    {
                        severity: "error",
                        rule: "plan-cycle",
                        message: "A → B → A",
                    },
                ],
            },
            "p.json",
        );
        expect(out).toContain("validate FAIL: p.json");
        expect(out).toContain("[ERROR] plan-cycle: A → B → A");
    });
});
