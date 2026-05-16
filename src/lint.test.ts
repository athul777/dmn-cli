import { describe, expect, test } from "bun:test";
import { extractFilesToModify, formatLintReport, lintIssue } from "./lint.ts";

const COMPLIANT = `## Overview
A short description of what this task accomplishes.

## Rationale
Why this exists and what breaks without it.

## Requirements
1. Do the thing.

## Acceptance Criteria
- [ ] Thing happens.
- [ ] Other thing happens.

## Estimated Effort
Small.

## Agent Context

### Key Files to Read First
- \`mandala-orch/src/cli.ts\` — needed to understand subcommands

### Files to Modify
- \`mandala-orch/src/cli.ts\` — wire new subcommand

### Architecture Constraints
- No data migrations.

### What NOT to Implement
- Auto-fix lint findings.

### Test Requirements
- Run: \`bun test mandala-orch/src/lint.test.ts\`
`;

const ALL_PRESENT_FILE_EXISTS = () => true;

describe("lintIssue", () => {
    test("compliant issue passes with no findings", async () => {
        const r = await lintIssue(COMPLIANT, {
            fileExists: ALL_PRESENT_FILE_EXISTS,
        });
        expect(r.ok).toBe(true);
        expect(r.findings).toHaveLength(0);
    });

    test("rejects an issue missing the `## Acceptance Criteria` section", async () => {
        const without = COMPLIANT.replace(
            /## Acceptance Criteria\n- \[ \] Thing happens\.\n- \[ \] Other thing happens\.\n\n/,
            "",
        );
        const r = await lintIssue(without, {
            fileExists: ALL_PRESENT_FILE_EXISTS,
        });
        expect(r.ok).toBe(false);
        expect(
            r.findings.some(
                (f) =>
                    f.rule === "missing-section" &&
                    f.message.includes("Acceptance Criteria"),
            ),
        ).toBe(true);
    });

    test("rejects prose-only Acceptance Criteria (no `- [ ]` checkboxes)", async () => {
        const prose = COMPLIANT.replace(
            "- [ ] Thing happens.\n- [ ] Other thing happens.",
            "The thing should happen and the other thing too.",
        );
        const r = await lintIssue(prose, {
            fileExists: ALL_PRESENT_FILE_EXISTS,
        });
        expect(r.ok).toBe(false);
        expect(r.findings.some((f) => f.rule === "ac-no-checkboxes")).toBe(
            true,
        );
    });

    test("accepts mixed `- [ ]` and `- [x]` checkboxes", async () => {
        const mixed = COMPLIANT.replace(
            "- [ ] Other thing happens.",
            "- [x] Other thing happens.",
        );
        const r = await lintIssue(mixed, {
            fileExists: ALL_PRESENT_FILE_EXISTS,
        });
        expect(r.ok).toBe(true);
    });

    test("rejects empty `### What NOT to Implement`", async () => {
        const empty = COMPLIANT.replace(
            "- Auto-fix lint findings.",
            "_(none)_",
        );
        const r = await lintIssue(empty, {
            fileExists: ALL_PRESENT_FILE_EXISTS,
        });
        expect(r.ok).toBe(false);
        expect(r.findings.some((f) => f.rule === "what-not-empty")).toBe(true);
    });

    test("rejects vague Test Requirements (no runnable command)", async () => {
        const vague = COMPLIANT.replace(
            "- Run: `bun test mandala-orch/src/lint.test.ts`",
            "- Verify the tests pass.",
        );
        const r = await lintIssue(vague, {
            fileExists: ALL_PRESENT_FILE_EXISTS,
        });
        expect(r.ok).toBe(false);
        expect(
            r.findings.some((f) => f.rule === "test-requirements-no-command"),
        ).toBe(true);
    });

    test("rejects bare globs in Files to Modify", async () => {
        const glob = COMPLIANT.replace(
            "- `mandala-orch/src/cli.ts` — wire new subcommand",
            "- `mandala-orch/src/**/*.ts` — wire new subcommand",
        );
        const r = await lintIssue(glob, {
            fileExists: ALL_PRESENT_FILE_EXISTS,
        });
        expect(r.ok).toBe(false);
        expect(r.findings.some((f) => f.rule === "files-to-modify-glob")).toBe(
            true,
        );
    });

    test("rejects a Files-to-Read path that does not exist on disk", async () => {
        const r = await lintIssue(COMPLIANT, {
            fileExists: (p) => p !== "mandala-orch/src/cli.ts",
        });
        expect(r.ok).toBe(false);
        expect(r.findings.some((f) => f.rule === "files-to-read-missing")).toBe(
            true,
        );
    });

    test("skips file-existence check when no fileExists callback is provided", async () => {
        const r = await lintIssue(COMPLIANT);
        expect(r.findings.some((f) => f.rule === "files-to-read-missing")).toBe(
            false,
        );
    });

    test("rejects an issue missing the `## Agent Context` block entirely", async () => {
        const truncated = COMPLIANT.replace(/## Agent Context[\s\S]*$/, "");
        const r = await lintIssue(truncated, {
            fileExists: ALL_PRESENT_FILE_EXISTS,
        });
        expect(r.ok).toBe(false);
        expect(
            r.findings.some(
                (f) =>
                    f.rule === "missing-section" &&
                    f.message.includes("Agent Context"),
            ),
        ).toBe(true);
        expect(
            r.findings.some(
                (f) =>
                    f.rule === "missing-subsection" &&
                    f.message.includes("Files to Modify"),
            ),
        ).toBe(true);
    });

    test("collects multiple findings rather than short-circuiting", async () => {
        const broken = COMPLIANT
            .replace(
                "- [ ] Thing happens.\n- [ ] Other thing happens.",
                "All ACs as prose.",
            )
            .replace("- Auto-fix lint findings.", "");
        const r = await lintIssue(broken, {
            fileExists: ALL_PRESENT_FILE_EXISTS,
        });
        expect(r.ok).toBe(false);
        expect(r.findings.length).toBeGreaterThanOrEqual(2);
    });
});

describe("extractFilesToModify", () => {
    test("extracts each leading backticked path from the section", () => {
        const out = extractFilesToModify(COMPLIANT);
        expect(out).toEqual(["mandala-orch/src/cli.ts"]);
    });

    test("returns empty when the section is missing", () => {
        const without = COMPLIANT.replace(
            /### Files to Modify\n- `[^`]+` — wire new subcommand\n\n/,
            "",
        );
        expect(extractFilesToModify(without)).toEqual([]);
    });
});

describe("formatLintReport", () => {
    test("renders pass without findings", () => {
        const out = formatLintReport({ ok: true, findings: [] }, "MAN-235");
        expect(out).toBe("lint pass: MAN-235");
    });

    test("renders FAIL with each finding indented", () => {
        const out = formatLintReport(
            {
                ok: false,
                findings: [
                    {
                        severity: "error",
                        rule: "ac-no-checkboxes",
                        message: "no checkboxes",
                    },
                ],
            },
            "issue.md",
        );
        expect(out).toContain("lint FAIL: issue.md");
        expect(out).toContain("[ERROR] ac-no-checkboxes: no checkboxes");
    });
});
