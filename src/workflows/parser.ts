// Workflow YAML parser + validator. Reads workflow definitions written
// by users (or shipped bundled under `templates/workflows/`) and returns
// a typed `Workflow` object or a list of structured validation errors.
//
// YAML parsing is delegated to `Bun.YAML.parse` — dmn is Bun-native
// (CLAUDE.md mandates Bun ≥1.3) and avoiding a separate js-yaml dep
// keeps install lean.

import { promises as fs } from "node:fs";
import type { Workflow, WorkflowStep } from "./types.ts";

const VALID_SUCCESS_CRITERIA = new Set(["status_file_ok", "review_verdict_approved"]);
const VALID_OUTPUTS = new Set(["pr_number"]);

export type ValidationError = {
    /** Dotted JSONPath-ish location, e.g. `steps[1].retry_policy.max_strikes`. */
    path: string;
    message: string;
};

export type ParseResult =
    | { ok: true; workflow: Workflow }
    | { ok: false; errors: ValidationError[] };

/** Parse + validate a YAML string. Sole entry point for in-memory text. */
export function parseWorkflowYaml(yamlText: string): ParseResult {
    let raw: unknown;
    try {
        raw = (Bun as unknown as { YAML: { parse: (s: string) => unknown } }).YAML.parse(yamlText);
    } catch (e) {
        return {
            ok: false,
            errors: [{ path: "(root)", message: `YAML parse error: ${(e as Error).message}` }],
        };
    }
    return validateWorkflow(raw);
}

/** Convenience: read a file from disk and parse it. */
export async function parseWorkflowFile(path: string): Promise<ParseResult> {
    const text = await fs.readFile(path, "utf-8");
    return parseWorkflowYaml(text);
}

/** Render a validation-error list as a human-friendly multi-line string. */
export function formatValidationErrors(errors: ValidationError[]): string {
    return errors.map((e) => `  ${e.path}: ${e.message}`).join("\n");
}

function validateWorkflow(raw: unknown): ParseResult {
    const errors: ValidationError[] = [];
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
        return { ok: false, errors: [{ path: "(root)", message: "must be a mapping object" }] };
    }
    const w = raw as Record<string, unknown>;

    if (typeof w.name !== "string" || w.name.length === 0) {
        errors.push({ path: "name", message: "must be a non-empty string" });
    }
    if (typeof w.description !== "string") {
        errors.push({ path: "description", message: "must be a string" });
    }
    if (!Array.isArray(w.steps) || w.steps.length === 0) {
        errors.push({ path: "steps", message: "must be a non-empty array" });
        return { ok: false, errors };
    }

    const stepNames = new Set<string>();
    const steps: WorkflowStep[] = [];
    for (let i = 0; i < w.steps.length; i++) {
        const path = `steps[${i}]`;
        const sRaw = w.steps[i];
        if (!sRaw || typeof sRaw !== "object" || Array.isArray(sRaw)) {
            errors.push({ path, message: "must be a mapping object" });
            continue;
        }
        const s = sRaw as Record<string, unknown>;

        if (typeof s.name !== "string" || s.name.length === 0) {
            errors.push({ path: `${path}.name`, message: "must be a non-empty string" });
        } else if (stepNames.has(s.name)) {
            errors.push({ path: `${path}.name`, message: `duplicate step name '${s.name}'` });
        } else {
            stepNames.add(s.name);
        }

        if (typeof s.agent_executor !== "string" || s.agent_executor.length === 0) {
            errors.push({ path: `${path}.agent_executor`, message: "must be a non-empty string" });
        }
        if (typeof s.prompt_template !== "string" || s.prompt_template.length === 0) {
            errors.push({ path: `${path}.prompt_template`, message: "must be a non-empty string" });
        }
        if (
            typeof s.success_criteria !== "string" ||
            !VALID_SUCCESS_CRITERIA.has(s.success_criteria as string)
        ) {
            errors.push({
                path: `${path}.success_criteria`,
                message: `must be one of: ${[...VALID_SUCCESS_CRITERIA].sort().join(", ")}`,
            });
        }
        if (!Array.isArray(s.outputs_to_next_step)) {
            errors.push({ path: `${path}.outputs_to_next_step`, message: "must be an array" });
        } else {
            for (let j = 0; j < s.outputs_to_next_step.length; j++) {
                const v = s.outputs_to_next_step[j];
                if (typeof v !== "string" || !VALID_OUTPUTS.has(v as string)) {
                    errors.push({
                        path: `${path}.outputs_to_next_step[${j}]`,
                        message: `must be one of: ${[...VALID_OUTPUTS].sort().join(", ")}`,
                    });
                }
            }
        }

        // `skills` is optional. Default it to [] on the validated object so
        // downstream consumers (workflow executor, spawner) don't have to
        // null-check every access. Validate as a flat list of non-empty
        // strings — the actual lookup against `.dmn/skills/` happens later
        // in the skills loader, not here, so a typo'd skill name parses
        // cleanly and surfaces at spawn time with a path-aware error.
        if (s.skills === undefined) {
            s.skills = [];
        } else if (!Array.isArray(s.skills)) {
            errors.push({ path: `${path}.skills`, message: "must be an array of strings" });
        } else {
            for (let j = 0; j < s.skills.length; j++) {
                const v = s.skills[j];
                if (typeof v !== "string" || v.length === 0) {
                    errors.push({
                        path: `${path}.skills[${j}]`,
                        message: "must be a non-empty string",
                    });
                }
            }
        }

        const rp = s.retry_policy as Record<string, unknown> | undefined;
        if (!rp || typeof rp !== "object" || Array.isArray(rp)) {
            errors.push({ path: `${path}.retry_policy`, message: "must be a mapping object" });
        } else {
            if (
                typeof rp.max_strikes !== "number" ||
                !Number.isInteger(rp.max_strikes) ||
                rp.max_strikes < 1
            ) {
                errors.push({
                    path: `${path}.retry_policy.max_strikes`,
                    message: "must be a positive integer",
                });
            }
            if (
                typeof rp.max_transient_retries !== "number" ||
                !Number.isInteger(rp.max_transient_retries) ||
                rp.max_transient_retries < 0
            ) {
                errors.push({
                    path: `${path}.retry_policy.max_transient_retries`,
                    message: "must be a non-negative integer",
                });
            }
        }

        if (s.on_changes_needed !== undefined && s.on_changes_needed !== null) {
            const oc = s.on_changes_needed as Record<string, unknown>;
            if (typeof oc !== "object" || Array.isArray(oc)) {
                errors.push({
                    path: `${path}.on_changes_needed`,
                    message: "must be a mapping object",
                });
            } else {
                if (typeof oc.rerun_step !== "string" || oc.rerun_step.length === 0) {
                    errors.push({
                        path: `${path}.on_changes_needed.rerun_step`,
                        message: "must be a non-empty string",
                    });
                }
                if (
                    typeof oc.max_revisions !== "number" ||
                    !Number.isInteger(oc.max_revisions) ||
                    oc.max_revisions < 0
                ) {
                    errors.push({
                        path: `${path}.on_changes_needed.max_revisions`,
                        message: "must be a non-negative integer",
                    });
                }
            }
        }

        steps.push(s as unknown as WorkflowStep);
    }

    // Cross-step validation: `on_changes_needed.rerun_step` must reference an
    // earlier step. Forward / self references are out of scope for v1 (no
    // conditional branches).
    for (let i = 0; i < steps.length; i++) {
        const s = steps[i];
        if (!s.on_changes_needed) continue;
        const target = s.on_changes_needed.rerun_step;
        const tIdx = steps.findIndex((x) => x.name === target);
        if (tIdx === -1) {
            errors.push({
                path: `steps[${i}].on_changes_needed.rerun_step`,
                message: `references unknown step '${target}'`,
            });
        } else if (tIdx >= i) {
            errors.push({
                path: `steps[${i}].on_changes_needed.rerun_step`,
                message:
                    `must reference an earlier step (got '${target}' at index ${tIdx}, this step is at index ${i})`,
            });
        }
    }

    if (errors.length > 0) return { ok: false, errors };
    return { ok: true, workflow: w as unknown as Workflow };
}
