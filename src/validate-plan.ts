// Phase-plan validator. Reads a docs/plans/<phase>-plan.json file and
// checks: structural fields, dependency-graph cycles, and (when an issue
// fetcher is provided) per-task lint + files-to-modify consistency
// between the plan and the linked Linear issue body.
//
// Uses ad-hoc field checks rather than a typed schema dependency to keep
// the orchestrator dependency-light; revisit if the plan format grows
// past trivial.

import {
    extractFilesToModify,
    type LintFinding,
    lintIssue,
    type LintOptions,
} from "./lint.ts";

export type PhasePlanTask = {
    id: string;
    slug?: string;
    linear_blocked_by: string[];
    files_to_modify: string[];
};

export type PhasePlan = {
    phase: string;
    phase_branch: string;
    autonomous?: boolean;
    tasks: PhasePlanTask[];
};

export type ValidatePlanOptions = {
    fetchIssueBody?: (id: string) => Promise<string | null>;
    fileExists?: LintOptions["fileExists"];
};

export type ValidationReport = {
    ok: boolean;
    findings: LintFinding[];
};

export async function validatePhasePlan(
    rawJson: string,
    opts: ValidatePlanOptions = {},
): Promise<ValidationReport> {
    const findings: LintFinding[] = [];

    let parsed: unknown;
    try {
        parsed = JSON.parse(rawJson);
    } catch (err) {
        return {
            ok: false,
            findings: [{
                severity: "error",
                rule: "plan-parse-error",
                message: `Plan is not valid JSON: ${(err as Error).message}.`,
            }],
        };
    }

    const structural = checkStructure(parsed);
    findings.push(...structural.findings);
    if (structural.plan === null) {
        return { ok: false, findings };
    }
    const plan = structural.plan;

    const cycle = detectCycle(plan);
    if (cycle !== null) {
        findings.push({
            severity: "error",
            rule: "plan-cycle",
            message: `Dependency cycle detected: ${cycle}.`,
        });
    }

    if (opts.fetchIssueBody) {
        for (const task of plan.tasks) {
            const body = await opts.fetchIssueBody(task.id);
            if (body === null) {
                findings.push({
                    severity: "error",
                    rule: "task-issue-missing",
                    message:
                        `Plan references ${task.id} but the issue could not be fetched.`,
                });
                continue;
            }
            const lint = await lintIssue(body, {
                fileExists: opts.fileExists,
            });
            for (const f of lint.findings) {
                findings.push({
                    severity: f.severity,
                    rule: `task-lint:${f.rule}`,
                    message: `${task.id}: ${f.message}`,
                });
            }
            const issueFiles = extractFilesToModify(body);
            const mismatch = diffFileSets(task.files_to_modify, issueFiles);
            if (mismatch !== null) {
                findings.push({
                    severity: "error",
                    rule: "files-mismatch",
                    message: `${task.id} files-to-modify mismatch — ${mismatch}.`,
                });
            }
        }
    }

    return {
        ok: !findings.some((f) => f.severity === "error"),
        findings,
    };
}

export function formatValidationReport(
    report: ValidationReport,
    label: string,
): string {
    if (report.ok && report.findings.length === 0) {
        return `validate pass: ${label}`;
    }
    const header = report.ok
        ? `validate pass with warnings: ${label}`
        : `validate FAIL: ${label}`;
    const lines = [header];
    for (const f of report.findings) {
        lines.push(`  [${f.severity.toUpperCase()}] ${f.rule}: ${f.message}`);
    }
    return lines.join("\n");
}

function checkStructure(
    raw: unknown,
): { plan: PhasePlan | null; findings: LintFinding[] } {
    const findings: LintFinding[] = [];
    if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
        findings.push({
            severity: "error",
            rule: "plan-bad-root",
            message: "Plan must be a JSON object at the root.",
        });
        return { plan: null, findings };
    }
    const obj = raw as Record<string, unknown>;
    const phase = obj.phase;
    const phaseBranch = obj.phase_branch;
    const tasks = obj.tasks;

    if (typeof phase !== "string" || phase.length === 0) {
        findings.push({
            severity: "error",
            rule: "plan-missing-phase",
            message: "Plan must have a non-empty string `phase`.",
        });
    }
    if (typeof phaseBranch !== "string" || phaseBranch.length === 0) {
        findings.push({
            severity: "error",
            rule: "plan-missing-branch",
            message: "Plan must have a non-empty string `phase_branch`.",
        });
    }
    if (!Array.isArray(tasks) || tasks.length === 0) {
        findings.push({
            severity: "error",
            rule: "plan-no-tasks",
            message: "Plan must have a non-empty `tasks` array.",
        });
        return { plan: null, findings };
    }

    const cleanTasks: PhasePlanTask[] = [];
    const seenIds = new Set<string>();
    for (let i = 0; i < tasks.length; i++) {
        const t = tasks[i];
        if (t === null || typeof t !== "object" || Array.isArray(t)) {
            findings.push({
                severity: "error",
                rule: "task-bad-shape",
                message: `tasks[${i}] is not an object.`,
            });
            continue;
        }
        const tt = t as Record<string, unknown>;
        const id = tt.id;
        const blockedBy = tt.linear_blocked_by;
        const filesToModify = tt.files_to_modify;
        let bad = false;
        if (typeof id !== "string" || !/^[A-Z]+-\d+$/.test(id)) {
            findings.push({
                severity: "error",
                rule: "task-bad-id",
                message: `tasks[${i}].id must match /^[A-Z]+-\\d+$/; got ${
                    JSON.stringify(id)
                }.`,
            });
            bad = true;
        } else if (seenIds.has(id)) {
            findings.push({
                severity: "error",
                rule: "task-duplicate-id",
                message: `Duplicate task id: ${id}.`,
            });
            bad = true;
        } else {
            seenIds.add(id);
        }
        if (
            !Array.isArray(blockedBy) ||
            !blockedBy.every((x) => typeof x === "string")
        ) {
            findings.push({
                severity: "error",
                rule: "task-bad-blocked-by",
                message:
                    `tasks[${i}].linear_blocked_by must be a string[]; got ${
                        JSON.stringify(blockedBy)
                    }.`,
            });
            bad = true;
        }
        if (
            !Array.isArray(filesToModify) ||
            !filesToModify.every((x) => typeof x === "string")
        ) {
            findings.push({
                severity: "error",
                rule: "task-bad-files-to-modify",
                message: `tasks[${i}].files_to_modify must be a string[]; got ${
                    JSON.stringify(filesToModify)
                }.`,
            });
            bad = true;
        }
        if (bad) continue;
        cleanTasks.push({
            id: id as string,
            slug: typeof tt.slug === "string" ? tt.slug : undefined,
            linear_blocked_by: blockedBy as string[],
            files_to_modify: filesToModify as string[],
        });
    }

    if (typeof phase !== "string" || typeof phaseBranch !== "string") {
        return { plan: null, findings };
    }
    if (cleanTasks.length === 0) {
        return { plan: null, findings };
    }
    return {
        plan: {
            phase,
            phase_branch: phaseBranch,
            autonomous: typeof obj.autonomous === "boolean"
                ? obj.autonomous
                : undefined,
            tasks: cleanTasks,
        },
        findings,
    };
}

function detectCycle(plan: PhasePlan): string | null {
    const adj = new Map<string, string[]>();
    for (const t of plan.tasks) adj.set(t.id, t.linear_blocked_by);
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

function diffFileSets(
    planFiles: string[],
    issueFiles: string[],
): string | null {
    const planSet = new Set(planFiles);
    const issueSet = new Set(issueFiles);
    const onlyInPlan = [...planSet].filter((f) => !issueSet.has(f)).sort();
    const onlyInIssue = [...issueSet].filter((f) => !planSet.has(f)).sort();
    if (onlyInPlan.length === 0 && onlyInIssue.length === 0) return null;
    const parts: string[] = [];
    if (onlyInPlan.length > 0) {
        parts.push(`only in plan: [${onlyInPlan.join(", ")}]`);
    }
    if (onlyInIssue.length > 0) {
        parts.push(`only in issue: [${onlyInIssue.join(", ")}]`);
    }
    return parts.join("; ");
}
