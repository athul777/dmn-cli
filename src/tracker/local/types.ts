// In-memory shapes for the file-backed local tracker. Mirror the on-disk
// schema defined in docs/local-tracker-schema.md: snake_case keys match the
// YAML frontmatter exactly so the parser/serializer is a thin
// (object ↔ text) pair without an extra naming-translation layer in
// between. Translation to the canonical `Issue` shape from
// `src/tracker/types.ts` happens one layer up in the LocalTrackerProvider
// (POR-202), not here.

import type { CanonicalStatus } from "../types.ts";

export type { CanonicalStatus } from "../types.ts";

/** One canonical status flowing into the canonical states it may transition
 *  to. Used by workflow YAML's optional `transitions` block and by
 *  `LocalStore.transitionStatus` to reject illegal moves. */
export type WorkflowTransitions = Partial<Record<CanonicalStatus, CanonicalStatus[]>>;

/** Parsed comment record. The marker on disk is
 *  `<!-- comment id=<id> author=<author> at=<iso-8601> -->` followed by the
 *  body lines until the next marker or end-of-file. */
export type Comment = {
    id: string;
    author: string;
    /** ISO-8601, UTC, second precision (e.g. `2026-05-21T10:00:00Z`). */
    at: string;
    body: string;
};

/**
 * In-memory representation of an issue file. `body` is the markdown
 * content after the closing frontmatter `---` line, preserved verbatim
 * so that round-trip is byte-identical. Structured comments are derived
 * from the body on demand via `parseComments`.
 */
export type Issue = {
    id: string;
    title: string;
    status: CanonicalStatus;
    labels: string[];
    assignee: string | null;
    project: string | null;
    milestone: string | null;
    depends_on: string[];
    created_at: string;
    updated_at: string;
    completed_at: string | null;
    canceled_at: string | null;
    /** Markdown body, including any `## Comments` section. */
    body: string;
};

/** Canonical order of frontmatter keys on write. The parser tolerates any
 *  order on input but the serializer always emits in this sequence so
 *  diffs stay small and round-trip is stable. */
export const ISSUE_FRONTMATTER_ORDER = [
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
] as const satisfies readonly (keyof Issue)[];

export type Project = {
    id: string;
    name: string;
    description?: string;
    created_at: string;
    /** ISO-8601 timestamp set by `dmn project archive`. Omitted from the
     *  on-disk YAML when the project is still active. */
    archived_at?: string;
};

export const PROJECT_FIELD_ORDER = [
    "id",
    "name",
    "description",
    "created_at",
    "archived_at",
] as const;

export type Milestone = {
    id: string;
    name: string;
    project: string;
    /** YYYY-MM-DD, optional. */
    target_date?: string;
    description?: string;
    /** ISO-8601 timestamp set by `dmn milestone complete`. Omitted from
     *  the on-disk YAML when the milestone is still open. */
    completed_at?: string;
};

export const MILESTONE_FIELD_ORDER = [
    "id",
    "name",
    "project",
    "target_date",
    "description",
    "completed_at",
] as const;

/** Per-step retry policy on a workflow step. Mirrors `RetryPolicy` from
 *  `src/workflows/types.ts` — duplicated here so the local-tracker
 *  library has no dependency on the workflows module (the local tracker
 *  could in principle drive non-dmn workflows). */
export type WorkflowRetryPolicy = {
    max_strikes: number;
    max_transient_retries: number;
};

export type WorkflowOnChangesNeeded = {
    rerun_step: string;
    max_revisions: number;
};

export type WorkflowStep = {
    name: string;
    agent_executor: string;
    prompt_template: string;
    success_criteria: "status_file_ok" | "review_verdict_approved";
    outputs_to_next_step: string[];
    skills?: string[];
    on_changes_needed?: WorkflowOnChangesNeeded;
    retry_policy: WorkflowRetryPolicy;
};

export type Workflow = {
    name: string;
    description: string;
    /** Optional state-machine policy. When present, `LocalStore.transitionStatus`
     *  rejects (from, to) edges that are not listed. When omitted, all
     *  transitions are permitted. */
    transitions?: WorkflowTransitions;
    steps: WorkflowStep[];
};

export const CANONICAL_STATUSES: readonly CanonicalStatus[] = [
    "queued",
    "in_progress",
    "in_review",
    "done",
    "needs_human",
    "canceled",
] as const;
