// Pure serializers for the file-backed local tracker. Mirror image of
// `parse.ts`: take a typed record and produce the canonical on-disk
// string. The round-trip `serialize(parse(text)) === text` is a tested
// invariant for every fixture; achieving that requires:
//
//   1. Stable frontmatter key order (the constants in `types.ts`).
//   2. A small, conservative YAML emitter — block-style only for the
//      shapes that the schema uses (no flow, no anchors, no tags). This
//      avoids the per-version quirks of general-purpose YAML libraries
//      and keeps diffs reviewable.
//
// The emitter handles exactly the value types that appear in the schema:
// string, number (workflow retry counters), boolean, null, string arrays,
// nested mappings, and multi-line strings (block scalar `|`). Anything
// else throws.

import type {
    Issue,
    Milestone,
    Project,
    Workflow,
    WorkflowStep,
    WorkflowTransitions,
} from "./types.ts";
import {
    ISSUE_FRONTMATTER_ORDER,
    MILESTONE_FIELD_ORDER,
    PROJECT_FIELD_ORDER,
} from "./types.ts";

export class SerializeError extends Error {
    constructor(message: string) {
        super(message);
        this.name = "SerializeError";
    }
}

export function serializeIssue(issue: Issue): string {
    const lines: string[] = ["---"];
    for (const key of ISSUE_FRONTMATTER_ORDER) {
        const value = issue[key];
        lines.push(...emitTopLevelEntry(key, value));
    }
    lines.push("---");
    return lines.join("\n") + issue.body;
}

export function serializeProjectYaml(project: Project): string {
    const lines: string[] = [];
    for (const key of PROJECT_FIELD_ORDER) {
        const v = project[key];
        if (v === undefined) continue;
        lines.push(...emitTopLevelEntry(key, v));
    }
    return lines.join("\n") + "\n";
}

export function serializeMilestoneYaml(milestone: Milestone): string {
    const lines: string[] = [];
    for (const key of MILESTONE_FIELD_ORDER) {
        const v = milestone[key];
        if (v === undefined) continue;
        lines.push(...emitTopLevelEntry(key, v));
    }
    return lines.join("\n") + "\n";
}

export function serializeWorkflowYaml(wf: Workflow): string {
    const lines: string[] = [];
    lines.push(...emitTopLevelEntry("name", wf.name));
    lines.push(...emitTopLevelEntry("description", wf.description));
    if (wf.transitions !== undefined) {
        lines.push("transitions:");
        lines.push(...emitTransitions(wf.transitions, "  "));
    }
    lines.push("steps:");
    for (const step of wf.steps) {
        lines.push(...emitStep(step, "  "));
    }
    return lines.join("\n") + "\n";
}

// --- Emitters -------------------------------------------------------------

/** Emit a top-level `key: value` entry. For scalars: one line. For string
 *  arrays: either `key: []` or `key:` + indented bullets. For multi-line
 *  strings: block scalar (`key: |`). */
function emitTopLevelEntry(key: string, value: unknown): string[] {
    if (typeof value === "string" && value.includes("\n")) {
        return emitBlockScalar(key, value, "");
    }
    if (Array.isArray(value)) {
        return emitStringArray(key, value as string[], "");
    }
    return [`${key}: ${emitScalar(value)}`];
}

function emitStringArray(key: string, arr: string[], indent: string): string[] {
    if (arr.length === 0) return [`${indent}${key}: []`];
    const out: string[] = [`${indent}${key}:`];
    for (const item of arr) {
        out.push(`${indent}  - ${emitScalar(item)}`);
    }
    return out;
}

/** Block scalar with literal `|` chomping. Per YAML 1.2, a single trailing
 *  newline in the source string is implied by the closing of the block —
 *  i.e. "foo.\nbar.\n" serializes as `|\n  foo.\n  bar.` and parses back
 *  to "foo.\nbar.\n". Strings without a trailing newline are emitted with
 *  the `|-` strip indicator instead so they round-trip cleanly. */
function emitBlockScalar(key: string, value: string, indent: string): string[] {
    const trailing = value.endsWith("\n");
    const content = trailing ? value.slice(0, -1) : value;
    const indicator = trailing ? "|" : "|-";
    const out: string[] = [`${indent}${key}: ${indicator}`];
    for (const line of content.split("\n")) {
        out.push(line === "" ? "" : `${indent}  ${line}`);
    }
    return out;
}

function emitScalar(v: unknown): string {
    if (v === null) return "null";
    if (typeof v === "boolean") return v ? "true" : "false";
    if (typeof v === "number") {
        if (!Number.isFinite(v)) {
            throw new SerializeError(`cannot serialize non-finite number: ${v}`);
        }
        return String(v);
    }
    if (typeof v === "string") return emitString(v);
    throw new SerializeError(`unsupported scalar type: ${typeof v}`);
}

function emitString(s: string): string {
    if (s.includes("\n")) {
        // Caller is expected to route multi-line strings through
        // emitBlockScalar — anywhere a scalar is inlined (mapping value,
        // array item) cannot represent a newline.
        throw new SerializeError("cannot emit string with newline as inline scalar");
    }
    if (needsQuoting(s)) {
        return `'${s.replace(/'/g, "''")}'`;
    }
    return s;
}

const YAML_RESERVED = new Set([
    "true", "false", "yes", "no", "on", "off", "null", "~",
    "True", "False", "Yes", "No", "On", "Off", "Null", "TRUE", "FALSE", "YES", "NO", "ON", "OFF", "NULL",
]);

function needsQuoting(s: string): boolean {
    if (s === "") return true;
    if (YAML_RESERVED.has(s)) return true;
    if (/^[\s]/.test(s)) return true;
    if (/[\s]$/.test(s)) return true;
    if (/^-?(\d+(\.\d*)?|\.\d+)([eE][+-]?\d+)?$/.test(s)) return true;
    // Leading chars with special meaning in YAML flow / block context.
    if (/^[-?:,\[\]{}#&*!|>'"%@`]/.test(s)) return true;
    if (s.includes(": ")) return true;
    if (s.endsWith(":")) return true;
    if (s.includes(" #")) return true;
    return false;
}

function emitTransitions(t: WorkflowTransitions, indent: string): string[] {
    const out: string[] = [];
    const order: readonly (keyof WorkflowTransitions)[] = [
        "queued",
        "in_progress",
        "in_review",
        "done",
        "needs_human",
        "canceled",
    ];
    for (const status of order) {
        const arr = t[status];
        if (arr === undefined) continue;
        out.push(...emitStringArray(status, arr, indent));
    }
    return out;
}

function emitStep(step: WorkflowStep, indent: string): string[] {
    // Steps are entries in a block-list-of-mappings. The first line uses
    // the `- ` bullet; subsequent lines indent two more spaces (matching
    // the bullet width) to align with the first key.
    const out: string[] = [];
    const inner = indent + "  ";
    const stepLines: string[] = [];
    stepLines.push(`name: ${emitScalar(step.name)}`);
    stepLines.push(`agent_executor: ${emitScalar(step.agent_executor)}`);
    stepLines.push(`prompt_template: ${emitScalar(step.prompt_template)}`);
    stepLines.push(`success_criteria: ${emitScalar(step.success_criteria)}`);
    stepLines.push(...emitStringArray("outputs_to_next_step", step.outputs_to_next_step, ""));
    if (step.skills !== undefined) {
        stepLines.push(...emitStringArray("skills", step.skills, ""));
    }
    if (step.on_changes_needed !== undefined) {
        stepLines.push("on_changes_needed:");
        stepLines.push(`  rerun_step: ${emitScalar(step.on_changes_needed.rerun_step)}`);
        stepLines.push(`  max_revisions: ${emitScalar(step.on_changes_needed.max_revisions)}`);
    }
    stepLines.push("retry_policy:");
    stepLines.push(`  max_strikes: ${emitScalar(step.retry_policy.max_strikes)}`);
    stepLines.push(`  max_transient_retries: ${emitScalar(step.retry_policy.max_transient_retries)}`);

    for (let i = 0; i < stepLines.length; i++) {
        const prefix = i === 0 ? `${indent}- ` : inner;
        out.push(prefix + stepLines[i]);
    }
    return out;
}

// --- Comment helpers ------------------------------------------------------

/** Format a single comment as the on-disk marker + body block. The leading
 *  newline is the caller's responsibility — `appendComment` below handles
 *  body-end spacing. */
export function formatComment(c: { id: string; author: string; at: string; body: string }): string {
    return `<!-- comment id=${c.id} author=${c.author} at=${c.at} -->\n${c.body}\n`;
}

/** Append a comment to an issue body, creating the `## Comments` section
 *  if one is not already present. Returns the new body. */
export function appendComment(
    body: string,
    comment: { id: string; author: string; at: string; body: string },
): string {
    let next = body;
    if (!/\n## Comments\s*$|\n## Comments\s*\n/.test(next)) {
        if (!next.endsWith("\n")) next += "\n";
        // Separate the existing body and the new Comments section with a
        // blank line so the markdown reads cleanly.
        if (!next.endsWith("\n\n")) next += "\n";
        next += "## Comments\n\n";
    } else if (!next.endsWith("\n")) {
        next += "\n";
    } else if (!next.endsWith("\n\n")) {
        next += "\n";
    }
    next += formatComment(comment);
    return next;
}
