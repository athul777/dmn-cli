// Pure parsers for the file-backed local tracker. The functions in this
// module take strings (markdown / YAML text) and return typed records or
// throw `ParseError`. They are deliberately I/O-free so that the same
// code path drives reads from disk (POR-202's LocalTrackerProvider) and
// reads from any other source (test fixtures, MCP buffers, future
// stdin-mode CLI commands).
//
// The schema this targets is `docs/local-tracker-schema.md`. Every key
// listed there is required; unknown keys are rejected to prevent silent
// drift from the spec.

import type {
    Comment,
    Issue,
    Milestone,
    Project,
    Workflow,
    WorkflowOnChangesNeeded,
    WorkflowRetryPolicy,
    WorkflowStep,
    WorkflowTransitions,
} from "./types.ts";
import { CANONICAL_STATUSES } from "./types.ts";
import type { CanonicalStatus } from "../types.ts";

export class ParseError extends Error {
    constructor(message: string) {
        super(message);
        this.name = "ParseError";
    }
}

const ISSUE_FRONTMATTER_KEYS = new Set([
    "id",
    "title",
    "status",
    "labels",
    "assignee",
    "project",
    "milestone",
    "depends_on",
    "created_at",
    "updated_at",
    "completed_at",
    "canceled_at",
]);

const PROJECT_KEYS = new Set([
    "id",
    "name",
    "description",
    "created_at",
    "archived_at",
]);
const MILESTONE_KEYS = new Set([
    "id",
    "name",
    "project",
    "target_date",
    "description",
    "completed_at",
]);

const STATUS_SET = new Set<string>(CANONICAL_STATUSES);

const ISO_8601_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const ID_RE = /^[A-Z][A-Z0-9]*-\d+$/;
const COMMENT_MARKER_RE = /^<!--\s*comment\s+(.+?)\s*-->\s*$/;

function yamlParse(text: string): unknown {
    try {
        return (Bun as unknown as { YAML: { parse: (s: string) => unknown } }).YAML.parse(text);
    } catch (e) {
        throw new ParseError(`YAML parse error: ${(e as Error).message}`);
    }
}

function asString(v: unknown, path: string): string {
    if (typeof v !== "string") {
        throw new ParseError(`${path}: expected string, got ${typeName(v)}`);
    }
    return v;
}

function asStringOrNull(v: unknown, path: string): string | null {
    if (v === null) return null;
    if (typeof v === "string") return v;
    throw new ParseError(`${path}: expected string or null, got ${typeName(v)}`);
}

function asStringArray(v: unknown, path: string): string[] {
    if (!Array.isArray(v)) {
        throw new ParseError(`${path}: expected array, got ${typeName(v)}`);
    }
    return v.map((x, i) => asString(x, `${path}[${i}]`));
}

function asIsoTimestamp(v: unknown, path: string): string {
    const s = asString(v, path);
    if (!ISO_8601_RE.test(s)) {
        throw new ParseError(`${path}: expected ISO-8601 timestamp like 2026-05-21T10:00:00Z, got ${JSON.stringify(s)}`);
    }
    return s;
}

function asIsoTimestampOrNull(v: unknown, path: string): string | null {
    if (v === null) return null;
    return asIsoTimestamp(v, path);
}

function asStatus(v: unknown, path: string): CanonicalStatus {
    const s = asString(v, path);
    if (!STATUS_SET.has(s)) {
        throw new ParseError(`${path}: expected one of ${[...STATUS_SET].join(", ")}, got ${JSON.stringify(s)}`);
    }
    return s as CanonicalStatus;
}

function typeName(v: unknown): string {
    if (v === null) return "null";
    if (Array.isArray(v)) return "array";
    return typeof v;
}

/** Split a markdown-with-frontmatter file into the frontmatter string and
 *  the body. The body retains its leading newline so round-trip is a
 *  pure passthrough of bytes after the closing `---`. CRLF is normalized
 *  to LF on input — the round-trip invariant assumes LF files (per the
 *  schema). */
function splitFrontmatter(text: string): { yaml: string; body: string } {
    const lf = text.replace(/\r\n/g, "\n");
    if (!lf.startsWith("---\n")) {
        throw new ParseError("expected file to start with '---\\n' frontmatter delimiter");
    }
    const closeIdx = lf.indexOf("\n---\n", 4);
    if (closeIdx === -1) {
        throw new ParseError("missing closing '---' frontmatter delimiter");
    }
    return {
        yaml: lf.slice(4, closeIdx + 1),
        // Include the `\n` that closes the `---` delimiter in the body
        // slice. That makes round-trip a clean
        //   "---\n" + frontmatter + "---" + body
        // concatenation without the serializer guessing whether to add
        // a separator newline.
        body: lf.slice(closeIdx + 4),
    };
}

export function parseIssue(markdown: string): Issue {
    const { yaml, body } = splitFrontmatter(markdown);
    const raw = yamlParse(yaml);
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
        throw new ParseError("frontmatter must be a YAML mapping");
    }
    const fm = raw as Record<string, unknown>;

    for (const k of Object.keys(fm)) {
        if (!ISSUE_FRONTMATTER_KEYS.has(k)) {
            throw new ParseError(`unknown frontmatter key: ${JSON.stringify(k)}`);
        }
    }
    for (const required of ISSUE_FRONTMATTER_KEYS) {
        if (!(required in fm)) {
            throw new ParseError(`missing frontmatter key: ${JSON.stringify(required)}`);
        }
    }

    const id = asString(fm.id, "id");
    if (!ID_RE.test(id)) {
        throw new ParseError(`id: expected <TEAM>-<N> format, got ${JSON.stringify(id)}`);
    }

    return {
        id,
        title: asString(fm.title, "title"),
        status: asStatus(fm.status, "status"),
        labels: asStringArray(fm.labels, "labels"),
        assignee: asStringOrNull(fm.assignee, "assignee"),
        project: asStringOrNull(fm.project, "project"),
        milestone: asStringOrNull(fm.milestone, "milestone"),
        depends_on: asStringArray(fm.depends_on, "depends_on"),
        created_at: asIsoTimestamp(fm.created_at, "created_at"),
        updated_at: asIsoTimestamp(fm.updated_at, "updated_at"),
        completed_at: asIsoTimestampOrNull(fm.completed_at, "completed_at"),
        canceled_at: asIsoTimestampOrNull(fm.canceled_at, "canceled_at"),
        body,
    };
}

/** Pull structured comments out of an issue body. The body itself remains
 *  the source of truth on disk — this is a read-side convenience for
 *  callers that want the comment thread without re-implementing the
 *  marker grammar. Round-trip is one-way: comments parsed here are not
 *  guaranteed to re-emit byte-identically (the body is). */
export function parseComments(body: string): Comment[] {
    const comments: Comment[] = [];
    const lines = body.split("\n");
    let i = 0;
    while (i < lines.length) {
        const m = lines[i].match(COMMENT_MARKER_RE);
        if (!m) {
            i++;
            continue;
        }
        const attrs = parseCommentAttrs(m[1]);
        const start = i + 1;
        let end = start;
        while (end < lines.length && !COMMENT_MARKER_RE.test(lines[end])) {
            end++;
        }
        // Strip exactly one trailing empty line if the next marker (or EOF)
        // is preceded by one — the canonical layout puts a blank line
        // between comments and at the end of the file.
        let bodyEnd = end;
        if (bodyEnd > start && lines[bodyEnd - 1] === "") bodyEnd--;
        const text = lines.slice(start, bodyEnd).join("\n");
        comments.push({
            id: attrs.id,
            author: attrs.author,
            at: attrs.at,
            body: text,
        });
        i = end;
    }
    return comments;
}

function parseCommentAttrs(s: string): { id: string; author: string; at: string } {
    const attrs: Record<string, string> = {};
    const re = /(\w+)=(\S+)/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(s))) {
        attrs[m[1]] = m[2];
    }
    if (!attrs.id || !attrs.author || !attrs.at) {
        throw new ParseError(`comment marker missing required attributes (id, author, at): ${JSON.stringify(s)}`);
    }
    return { id: attrs.id, author: attrs.author, at: attrs.at };
}

export function parseProjectYaml(text: string): Project {
    const raw = yamlParse(text);
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
        throw new ParseError("project YAML must be a mapping");
    }
    const p = raw as Record<string, unknown>;
    for (const k of Object.keys(p)) {
        if (!PROJECT_KEYS.has(k)) {
            throw new ParseError(`unknown project key: ${JSON.stringify(k)}`);
        }
    }
    if (!("id" in p)) throw new ParseError("missing project key: id");
    if (!("name" in p)) throw new ParseError("missing project key: name");
    if (!("created_at" in p)) throw new ParseError("missing project key: created_at");

    const out: Project = {
        id: asString(p.id, "id"),
        name: asString(p.name, "name"),
        created_at: asIsoTimestamp(p.created_at, "created_at"),
    };
    if (p.description !== undefined) {
        out.description = asString(p.description, "description");
    }
    if (p.archived_at !== undefined) {
        out.archived_at = asIsoTimestamp(p.archived_at, "archived_at");
    }
    return out;
}

export function parseMilestoneYaml(text: string): Milestone {
    const raw = yamlParse(text);
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
        throw new ParseError("milestone YAML must be a mapping");
    }
    const m = raw as Record<string, unknown>;
    for (const k of Object.keys(m)) {
        if (!MILESTONE_KEYS.has(k)) {
            throw new ParseError(`unknown milestone key: ${JSON.stringify(k)}`);
        }
    }
    if (!("id" in m)) throw new ParseError("missing milestone key: id");
    if (!("name" in m)) throw new ParseError("missing milestone key: name");
    if (!("project" in m)) throw new ParseError("missing milestone key: project");

    const out: Milestone = {
        id: asString(m.id, "id"),
        name: asString(m.name, "name"),
        project: asString(m.project, "project"),
    };
    if (m.target_date !== undefined) {
        const td = asString(m.target_date, "target_date");
        if (!DATE_RE.test(td)) {
            throw new ParseError(`target_date: expected YYYY-MM-DD, got ${JSON.stringify(td)}`);
        }
        out.target_date = td;
    }
    if (m.description !== undefined) {
        out.description = asString(m.description, "description");
    }
    if (m.completed_at !== undefined) {
        out.completed_at = asIsoTimestamp(m.completed_at, "completed_at");
    }
    return out;
}

const VALID_SUCCESS_CRITERIA = new Set(["status_file_ok", "review_verdict_approved"]);
const WORKFLOW_KEYS = new Set(["name", "description", "transitions", "steps"]);
const STEP_KEYS = new Set([
    "name",
    "agent_executor",
    "prompt_template",
    "success_criteria",
    "outputs_to_next_step",
    "skills",
    "on_changes_needed",
    "retry_policy",
]);

export function parseWorkflowYaml(text: string): Workflow {
    const raw = yamlParse(text);
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
        throw new ParseError("workflow YAML must be a mapping");
    }
    const w = raw as Record<string, unknown>;
    for (const k of Object.keys(w)) {
        if (!WORKFLOW_KEYS.has(k)) {
            throw new ParseError(`unknown workflow key: ${JSON.stringify(k)}`);
        }
    }
    const name = asString(w.name, "name");
    const description = asString(w.description, "description");
    if (!Array.isArray(w.steps) || w.steps.length === 0) {
        throw new ParseError("steps: must be a non-empty array");
    }
    const steps: WorkflowStep[] = [];
    const stepNames = new Set<string>();
    for (let i = 0; i < w.steps.length; i++) {
        const sr = w.steps[i];
        const path = `steps[${i}]`;
        if (!sr || typeof sr !== "object" || Array.isArray(sr)) {
            throw new ParseError(`${path}: must be a mapping`);
        }
        const s = sr as Record<string, unknown>;
        for (const k of Object.keys(s)) {
            if (!STEP_KEYS.has(k)) {
                throw new ParseError(`${path}: unknown key ${JSON.stringify(k)}`);
            }
        }
        const stepName = asString(s.name, `${path}.name`);
        if (stepNames.has(stepName)) {
            throw new ParseError(`${path}.name: duplicate step name ${JSON.stringify(stepName)}`);
        }
        stepNames.add(stepName);

        const sc = asString(s.success_criteria, `${path}.success_criteria`);
        if (!VALID_SUCCESS_CRITERIA.has(sc)) {
            throw new ParseError(`${path}.success_criteria: must be one of ${[...VALID_SUCCESS_CRITERIA].sort().join(", ")}`);
        }

        const step: WorkflowStep = {
            name: stepName,
            agent_executor: asString(s.agent_executor, `${path}.agent_executor`),
            prompt_template: asString(s.prompt_template, `${path}.prompt_template`),
            success_criteria: sc as "status_file_ok" | "review_verdict_approved",
            outputs_to_next_step: asStringArray(s.outputs_to_next_step, `${path}.outputs_to_next_step`),
            retry_policy: parseRetryPolicy(s.retry_policy, `${path}.retry_policy`),
        };
        if (s.skills !== undefined) {
            step.skills = asStringArray(s.skills, `${path}.skills`);
        }
        if (s.on_changes_needed !== undefined && s.on_changes_needed !== null) {
            step.on_changes_needed = parseOnChangesNeeded(s.on_changes_needed, `${path}.on_changes_needed`);
        }
        steps.push(step);
    }

    const out: Workflow = { name, description, steps };
    if (w.transitions !== undefined && w.transitions !== null) {
        out.transitions = parseTransitions(w.transitions, "transitions");
    }
    return out;
}

function parseRetryPolicy(v: unknown, path: string): WorkflowRetryPolicy {
    if (!v || typeof v !== "object" || Array.isArray(v)) {
        throw new ParseError(`${path}: must be a mapping`);
    }
    const r = v as Record<string, unknown>;
    const max_strikes = r.max_strikes;
    const max_transient_retries = r.max_transient_retries;
    if (typeof max_strikes !== "number" || !Number.isInteger(max_strikes) || max_strikes < 1) {
        throw new ParseError(`${path}.max_strikes: must be a positive integer`);
    }
    if (
        typeof max_transient_retries !== "number" ||
        !Number.isInteger(max_transient_retries) ||
        max_transient_retries < 0
    ) {
        throw new ParseError(`${path}.max_transient_retries: must be a non-negative integer`);
    }
    return { max_strikes, max_transient_retries };
}

function parseOnChangesNeeded(v: unknown, path: string): WorkflowOnChangesNeeded {
    if (!v || typeof v !== "object" || Array.isArray(v)) {
        throw new ParseError(`${path}: must be a mapping`);
    }
    const o = v as Record<string, unknown>;
    const rerun_step = asString(o.rerun_step, `${path}.rerun_step`);
    const max_revisions = o.max_revisions;
    if (typeof max_revisions !== "number" || !Number.isInteger(max_revisions) || max_revisions < 0) {
        throw new ParseError(`${path}.max_revisions: must be a non-negative integer`);
    }
    return { rerun_step, max_revisions };
}

function parseTransitions(v: unknown, path: string): WorkflowTransitions {
    if (!v || typeof v !== "object" || Array.isArray(v)) {
        throw new ParseError(`${path}: must be a mapping`);
    }
    const t = v as Record<string, unknown>;
    const out: WorkflowTransitions = {};
    for (const k of Object.keys(t)) {
        if (!STATUS_SET.has(k)) {
            throw new ParseError(`${path}: ${JSON.stringify(k)} is not a canonical status`);
        }
        const arr = asStringArray(t[k], `${path}.${k}`);
        const targets: CanonicalStatus[] = [];
        for (const target of arr) {
            if (!STATUS_SET.has(target)) {
                throw new ParseError(`${path}.${k}: ${JSON.stringify(target)} is not a canonical status`);
            }
            targets.push(target as CanonicalStatus);
        }
        out[k as CanonicalStatus] = targets;
    }
    return out;
}
