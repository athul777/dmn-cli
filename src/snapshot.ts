// Phase snapshot — build the immutable task list at run-start.
//
// "Snapshot" is the operator-facing word for "freeze the project state right
// now and only execute that frozen list, even if Linear gets new issues mid-
// run." Once `mandala-orch run-phase` has produced a Snapshot and written
// active-run.json, new Linear issues created in the same project are NOT
// auto-included — that's the immutability contract from the design doc.
//
// Two halves: a pure `buildSnapshot()` over a fetched issue list (testable
// without I/O), and a thin `fetchProjectIssues()` that pulls the raw input
// from Linear's GraphQL. Skip rules per the design plan §"Per-Phase
// Lifecycle":
//
//   * Todo / Queued        → executable task; included in `tasks` (implement + review)
//   * In Review            → executable task; included in `tasks` as needs_review
//                            (implement already done, review still pending; PR exists
//                             but is not merged — NOT a satisfied blocker yet)
//   * In Progress          → skipped with operator warning (parallel session
//                            owns it); recorded as a known node so a
//                            dependent in our run is recognised as blocked
//   * Done                 → silently skipped but treated as pre-satisfied blocker
//   * Backlog              → skipped entirely (not in dep graph)
//   * Anything else        → skipped silently (Cancelled, Triage, etc.)
//
// Cycle detection runs over the full known graph (Todo/Queued/In
// Progress/In Review/Done) and aborts the run on detection. We do not
// attempt to break cycles automatically; an operator must edit Linear.

import { extractFilesToModify } from "./lint.ts";
import type { LinearClient } from "./linear.ts";

const LINEAR_GRAPHQL_URL = "https://api.linear.app/graphql";

export type ProjectIssueRaw = {
    identifier: string;
    title: string;
    description: string;
    stateName: string;
    blockedBy: string[];
};

export type SnapshotTask = {
    id: string;
    title: string;
    originalState: "Todo" | "Queued" | "In Review";
    linear_blocked_by: string[];
    files_to_modify: string[];
};

export type Snapshot = {
    tasks: SnapshotTask[];
    /** Identifiers that are Done at snapshot time — count as satisfied blockers. */
    preSatisfied: Set<string>;
    /** Identifiers In Progress in a parallel session — surfaced to operator. */
    inProgress: Set<string>;
    /** Free-form warnings to log before the run starts. */
    warnings: string[];
};

export type BuildSnapshotResult =
    | { ok: true; snapshot: Snapshot }
    | { ok: false; cycle: string };

const ACTIVE_TASK_STATES = new Set(["Todo", "Queued"]);
const REVIEW_PENDING_STATE = "In Review";
const PRE_SATISFIED_STATES = new Set(["Done", "Canceled"]);
const PARALLEL_SESSION_STATE = "In Progress";

/**
 * Pure builder over a fetched issue list. No I/O — caller fetches issues
 * (typically via fetchProjectIssues) and feeds them in. Returns either
 * `{ ok: true, snapshot }` or `{ ok: false, cycle }` when a cycle is
 * detected over the (Todo|Queued|In Progress|In Review|Done) subgraph.
 */
export function buildSnapshot(issues: ProjectIssueRaw[]): BuildSnapshotResult {
    const warnings: string[] = [];
    const preSatisfied = new Set<string>();
    const inProgress = new Set<string>();
    const tasks: SnapshotTask[] = [];
    const knownIds = new Set<string>();

    // First pass: classify each issue and collect known-node set.
    for (const issue of issues) {
        const state = issue.stateName;
        if (state === "Backlog") continue;
        knownIds.add(issue.identifier);
        if (ACTIVE_TASK_STATES.has(state)) {
            tasks.push({
                id: issue.identifier,
                title: issue.title,
                originalState: state as "Todo" | "Queued",
                linear_blocked_by: [...issue.blockedBy],
                files_to_modify: extractFilesToModify(issue.description),
            });
            continue;
        }
        if (state === REVIEW_PENDING_STATE) {
            // PR exists but hasn't been reviewed/merged yet — queue for review
            // only. Downstream tasks must wait until this reaches Done.
            tasks.push({
                id: issue.identifier,
                title: issue.title,
                originalState: "In Review",
                linear_blocked_by: [...issue.blockedBy],
                files_to_modify: extractFilesToModify(issue.description),
            });
            continue;
        }
        if (PRE_SATISFIED_STATES.has(state)) {
            preSatisfied.add(issue.identifier);
            continue;
        }
        if (state === PARALLEL_SESSION_STATE) {
            inProgress.add(issue.identifier);
            warnings.push(
                `${issue.identifier} is In Progress (parallel session); skipping. Dependents in this run will not start until it completes manually.`,
            );
            continue;
        }
        // Cancelled, Triage, etc. — silently skip.
    }

    // Second pass: drop dangling blockers (issues that were Backlog or not
    // in the project at all). The scheduler can't act on a blocker we don't
    // know about, and silently dropping is friendlier than failing the run
    // on a stale Linear relation pointing at a Backlog issue. Cycle
    // detection runs only over edges that survive this filter.
    const droppedRefs = new Map<string, string[]>();
    for (const t of tasks) {
        const known: string[] = [];
        const dropped: string[] = [];
        for (const dep of t.linear_blocked_by) {
            if (knownIds.has(dep) || preSatisfied.has(dep)) {
                known.push(dep);
            } else {
                dropped.push(dep);
            }
        }
        t.linear_blocked_by = known;
        if (dropped.length > 0) droppedRefs.set(t.id, dropped);
    }
    for (const [id, drops] of droppedRefs) {
        warnings.push(
            `${id} declared blockers not present in this snapshot (Backlog or out-of-project): ${
                drops.join(", ")
            }; treating as satisfied.`,
        );
    }

    // Cycle detect across the full active subgraph. Pre-satisfied edges
    // (already-Done blockers) are leaves and never participate in cycles,
    // but we include them as nodes anyway for self-contained semantics.
    const adj = new Map<string, string[]>();
    for (const t of tasks) adj.set(t.id, t.linear_blocked_by);
    for (const id of preSatisfied) if (!adj.has(id)) adj.set(id, []);
    for (const id of inProgress) if (!adj.has(id)) adj.set(id, []);
    const cycle = detectCycle(adj);
    if (cycle !== null) {
        return { ok: false, cycle };
    }

    return {
        ok: true,
        snapshot: { tasks, preSatisfied, inProgress, warnings },
    };
}

/**
 * Fetch all issues in a Linear project with the metadata snapshot needs:
 * identifier, title, description (for "Files to Modify" parsing), state
 * name (for skip rules), and the inverse-blocks relations (for the dep
 * graph). Pulls the first 50 issues — projects with more than 50 need
 * pagination, which v1 does not handle. The orchestrator is intended for
 * phase-sized projects (roughly ≤25 issues); first:50 scores ~5,600
 * complexity points vs. Linear's 10,000 budget (first:250 exceeded it).
 * Add pagination when a project legitimately exceeds this ceiling.
 */
export async function fetchProjectIssues(
    client: LinearClient,
    projectId: string,
): Promise<ProjectIssueRaw[]> {
    const query = `
        query ProjectSnapshot($projectId: String!) {
            project(id: $projectId) {
                issues(first: 50) {
                    nodes {
                        identifier
                        title
                        description
                        state { name }
                        inverseRelations {
                            nodes {
                                type
                                issue { identifier }
                            }
                        }
                    }
                }
            }
        }
    `;
    type Response = {
        project: {
            issues: {
                nodes: Array<{
                    identifier: string;
                    title: string;
                    description: string | null;
                    state: { name: string };
                    inverseRelations: {
                        nodes: Array<{
                            type: string;
                            issue: { identifier: string };
                        }>;
                    };
                }>;
            };
        } | null;
    };
    const fetchImpl = client.fetch ?? fetch;
    const res = await fetchImpl(LINEAR_GRAPHQL_URL, {
        method: "POST",
        headers: {
            "Content-Type": "application/json",
            "Authorization": client.token,
        },
        body: JSON.stringify({ query, variables: { projectId } }),
    });
    if (!res.ok) {
        throw new Error(`Linear API HTTP ${res.status}: ${await res.text()}`);
    }
    const json = await res.json() as {
        data?: Response;
        errors?: Array<{ message: string }>;
    };
    if (json.errors && json.errors.length > 0) {
        throw new Error(
            `Linear GraphQL errors: ${
                json.errors.map((e) => e.message).join("; ")
            }`,
        );
    }
    if (!json.data?.project) {
        throw new Error(`Linear project not found: ${projectId}`);
    }
    return json.data.project.issues.nodes.map((n) => ({
        identifier: n.identifier,
        title: n.title,
        description: n.description ?? "",
        stateName: n.state.name,
        blockedBy: n.inverseRelations.nodes
            .filter((r) => r.type === "blocks")
            .map((r) => r.issue.identifier),
    }));
}

function detectCycle(adj: Map<string, string[]>): string | null {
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
