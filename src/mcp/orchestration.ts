// Orchestration tools layered on top of the dmn MCP server (POR-214).
// These are the unique-to-dmn tools that turn the MCP from "yet another
// tracker MCP" into a remote control surface for the agent runner: an
// outer agent can pick an issue, kick off the workflow, watch the log
// stream, fetch the diff, and submit a review verdict — all over the
// protocol.
//
// The module exports a single `registerOrchestrationTools(server, deps)`
// function that attaches the tools and resources to an existing
// `McpServer` instance built by `buildDmnMcpServer`. Splitting the
// registration out from `server.ts` keeps the tracker-only surface (the
// POR-211 baseline) testable in isolation and means projects that want
// the tracker MCP without the orchestrator can opt out by skipping this
// call.
//
// The deps object is the dependency-inversion seam: production binds
// it to the `FsRunStore`, the real `VcsProvider`, and a workflow runner
// that spawns containers; tests bind it to in-memory fakes.

import { McpServer, ResourceTemplate } from "@modelcontextprotocol/sdk/server/mcp.js";
import * as z from "zod/v4";
import type { Pr, PrReview, ReviewComment, ReviewVerdict, VcsProvider } from "../vcs/types.ts";
import {
    type McpRunStatus,
    type RunFailure,
    type RunRecord,
    type RunStore,
    newRunId,
} from "./run-store.ts";

/**
 * Mechanism by which the orchestration layer launches a workflow run.
 * Production binds this to a function that loads the workflow YAML,
 * spins up containers via the AgentExecutor, and streams output into
 * the run's log file through `appendLog`. Tests bind a deterministic
 * stub that flips the run record through the states the assertions
 * expect.
 *
 * The signature is intentionally narrow — every production input the
 * runner needs (tracker, vcs, executor, config, …) is captured at
 * construction time, leaving only the per-run knobs here. The runner
 * MUST resolve the returned promise; rejecting it signals a crash that
 * the orchestration layer translates into the `failed` MCP status.
 */
export type WorkflowRunner = (args: {
    runId: string;
    linearId: string;
    workflow: string;
    store: RunStore;
    /** Polled by the workflow's `externalKill` — returns true once the
     *  halt sentinel is set on disk. */
    isHalted: () => Promise<boolean>;
}) => Promise<RunCompletion>;

/** Final disposition the workflow runner reports back to the
 *  orchestration layer. */
export type RunCompletion = {
    status: Exclude<McpRunStatus, "running">;
    pr_number?: number | null;
    failure?: RunFailure | null;
};

export type OrchestrationDeps = {
    store: RunStore;
    vcs: VcsProvider;
    /** Required to drive `dmn_start_task`. Without it the tool is
     *  registered but refuses to run — useful in test fixtures that
     *  exercise the read-side tools (get_run / get_logs / get_pr) on
     *  pre-seeded run records without a full container stack. */
    runWorkflow?: WorkflowRunner;
    /** Default workflow name when the caller omits the `workflow` arg
     *  on `dmn_start_task`. Production binds to "implement-review". */
    defaultWorkflow: string;
    /** Test seam: launches the workflow in the background. Defaults to
     *  fire-and-forget via `setImmediate`. Tests inject a synchronous
     *  implementation so assertions can observe the final state. */
    schedule?: (task: () => Promise<void>) => void;
    /** Test seam: source of "now" for started_at / ended_at fields. */
    now?: () => Date;
};

function asJsonText(value: unknown): { type: "text"; text: string } {
    return { type: "text", text: JSON.stringify(value, null, 2) };
}

function defaultSchedule(task: () => Promise<void>): void {
    // Fire-and-forget. The MCP tool returns immediately with the run_id;
    // the workflow keeps running on the event loop until it resolves.
    // .catch() guards against an unhandled promise rejection taking the
    // server down — every error path here funnels through the run store's
    // `failure` field instead.
    setImmediate(() => {
        task().catch(() => {
            /* errors are already persisted into the run record */
        });
    });
}

/** Register the orchestration tools/resources on an existing McpServer.
 *  Returns the same server for chaining. */
export function registerOrchestrationTools(
    server: McpServer,
    deps: OrchestrationDeps,
): McpServer {
    const schedule = deps.schedule ?? defaultSchedule;
    const now = deps.now ?? (() => new Date());

    server.registerTool(
        "dmn_start_task",
        {
            description:
                "Kick off the configured workflow against a Linear issue in the background. Returns immediately with a run_id the agent can poll via dmn_get_run / dmn_get_logs. Refuses to start a second run for an issue that already has one in flight.",
            inputSchema: {
                id: z.string().describe(
                    "Public issue identifier the workflow should drive (e.g. POR-214).",
                ),
                workflow: z.string().optional().describe(
                    "Workflow name to execute. Defaults to the configured default (typically 'implement-review').",
                ),
            },
        },
        async ({ id, workflow }) => {
            if (!deps.runWorkflow) {
                throw new Error(
                    "dmn_start_task is not available: this MCP server was built without a workflow runner. " +
                        "Configure `runWorkflow` in registerOrchestrationTools to enable starting tasks.",
                );
            }
            const existing = (await deps.store.list()).find(
                (r) => r.linear_id === id && r.status === "running",
            );
            if (existing) {
                throw new Error(
                    `issue ${id} already has a running task (run_id=${existing.run_id}); halt or wait for it before starting a new one`,
                );
            }
            const wf = workflow ?? deps.defaultWorkflow;
            const runId = newRunId(id, now());
            const record: RunRecord = {
                run_id: runId,
                linear_id: id,
                workflow: wf,
                status: "running",
                started_at: now().toISOString(),
                ended_at: null,
                pr_number: null,
                failure: null,
            };
            await deps.store.create(record);
            const runner = deps.runWorkflow;
            schedule(async () => {
                let outcome: RunCompletion;
                try {
                    outcome = await runner({
                        runId,
                        linearId: id,
                        workflow: wf,
                        store: deps.store,
                        isHalted: () => deps.store.isHalted(runId),
                    });
                } catch (err) {
                    outcome = {
                        status: "failed",
                        failure: {
                            kind: "crashed",
                            message: (err as Error).message,
                        },
                    };
                }
                await deps.store.update(runId, {
                    status: outcome.status,
                    ended_at: now().toISOString(),
                    pr_number: outcome.pr_number ?? null,
                    failure: outcome.failure ?? null,
                });
            });
            return {
                content: [asJsonText({
                    run_id: runId,
                    linear_id: id,
                    workflow: wf,
                    status: "running",
                    started_at: record.started_at,
                })],
            };
        },
    );

    server.registerTool(
        "dmn_get_run",
        {
            description:
                "Read the current state of a run (running, paused, awaiting_review, done, failed). Includes the run_id, the issue id, the workflow name, started/ended timestamps, pr_number once the implement step opens one, and failure details on the failed path.",
            inputSchema: {
                run_id: z.string().describe("Run identifier returned by dmn_start_task."),
            },
        },
        async ({ run_id }) => {
            const record = await deps.store.read(run_id);
            if (record === null) {
                throw new Error(`run not found: ${run_id}`);
            }
            return { content: [asJsonText(record)] };
        },
    );

    server.registerTool(
        "dmn_list_runs",
        {
            description:
                "List every run the MCP server has recorded, ordered by start time. Optionally filter to a single Linear issue or a single status — useful for an outer agent that wants to ask 'is anything still running?' without iterating the disk.",
            inputSchema: {
                linear_id: z.string().optional().describe(
                    "Restrict to runs for this issue identifier.",
                ),
                status: z.enum([
                    "running",
                    "paused",
                    "awaiting_review",
                    "done",
                    "failed",
                ]).optional().describe("Restrict to runs with this status."),
            },
        },
        async ({ linear_id, status }) => {
            let runs = await deps.store.list();
            if (linear_id !== undefined) runs = runs.filter((r) => r.linear_id === linear_id);
            if (status !== undefined) runs = runs.filter((r) => r.status === status);
            return { content: [asJsonText(runs)] };
        },
    );

    server.registerTool(
        "dmn_get_logs",
        {
            description:
                "Return the agent's combined stdout/stderr captured for a run. Defaults to the whole buffer; supply `since`/`until` byte offsets to page through a large log. Once MCP streaming is wired up, the same handler will stream chunks as the workflow writes them.",
            inputSchema: {
                run_id: z.string().describe("Run identifier returned by dmn_start_task."),
                since: z.number().int().nonnegative().optional().describe(
                    "Start byte offset (0-based). Defaults to 0.",
                ),
                until: z.number().int().nonnegative().optional().describe(
                    "End byte offset (exclusive). Defaults to the current end-of-buffer.",
                ),
            },
        },
        async ({ run_id, since, until }) => {
            const record = await deps.store.read(run_id);
            if (record === null) {
                throw new Error(`run not found: ${run_id}`);
            }
            const text = await deps.store.readLog(run_id, since, until);
            return { content: [{ type: "text", text }] };
        },
    );

    server.registerTool(
        "dmn_halt_task",
        {
            description:
                "Request that a running task pause at the next workflow checkpoint. Sets a sentinel the workflow executor's externalKill polls; safe to call multiple times. Returns the run record so the agent can confirm the new status.",
            inputSchema: {
                run_id: z.string().describe("Run identifier returned by dmn_start_task."),
            },
        },
        async ({ run_id }) => {
            const record = await deps.store.read(run_id);
            if (record === null) {
                throw new Error(`run not found: ${run_id}`);
            }
            await deps.store.setHalt(run_id);
            return { content: [asJsonText({ run_id, halt_requested: true })] };
        },
    );

    server.registerTool(
        "dmn_resume_task",
        {
            description:
                "Clear the halt sentinel for a paused or awaiting_review run and re-launch the configured workflow from its first step. Refuses to resume a run that is currently running or that has already terminated.",
            inputSchema: {
                run_id: z.string().describe("Run identifier returned by dmn_start_task."),
            },
        },
        async ({ run_id }) => {
            if (!deps.runWorkflow) {
                throw new Error(
                    "dmn_resume_task is not available: this MCP server was built without a workflow runner.",
                );
            }
            const record = await deps.store.read(run_id);
            if (record === null) {
                throw new Error(`run not found: ${run_id}`);
            }
            if (record.status === "running") {
                throw new Error(
                    `run ${run_id} is already running; halt it before resuming`,
                );
            }
            if (record.status === "done" || record.status === "failed") {
                throw new Error(
                    `run ${run_id} has terminated (status=${record.status}); start a new run instead of resuming`,
                );
            }
            await deps.store.clearHalt(run_id);
            const resumed = await deps.store.update(run_id, {
                status: "running",
                ended_at: null,
                failure: null,
            });
            const runner = deps.runWorkflow;
            schedule(async () => {
                let outcome: RunCompletion;
                try {
                    outcome = await runner({
                        runId: run_id,
                        linearId: record.linear_id,
                        workflow: record.workflow,
                        store: deps.store,
                        isHalted: () => deps.store.isHalted(run_id),
                    });
                } catch (err) {
                    outcome = {
                        status: "failed",
                        failure: {
                            kind: "crashed",
                            message: (err as Error).message,
                        },
                    };
                }
                await deps.store.update(run_id, {
                    status: outcome.status,
                    ended_at: now().toISOString(),
                    pr_number: outcome.pr_number ?? resumed?.pr_number ?? null,
                    failure: outcome.failure ?? null,
                });
            });
            return { content: [asJsonText(resumed)] };
        },
    );

    server.registerTool(
        "dmn_get_pr",
        {
            description:
                "Look up the PR opened for an issue. Tries the issue's branch first, then falls back to a title search by issue id. Returns null in the content when no PR exists.",
            inputSchema: {
                issue_id: z.string().describe(
                    "Public issue identifier (e.g. POR-214).",
                ),
                branch: z.string().optional().describe(
                    "Branch name to look up first. Defaults to the issue id lowercase.",
                ),
            },
        },
        async ({ issue_id, branch }) => {
            const head = branch ?? issue_id.toLowerCase();
            let pr: Pr | null = await deps.vcs.findPrForBranch(head);
            if (pr === null) {
                pr = await deps.vcs.findPrForIssueId(issue_id);
            }
            return { content: [asJsonText(pr)] };
        },
    );

    server.registerTool(
        "dmn_get_diff",
        {
            description:
                "Return the unified diff for the PR opened for an issue. Resolves the PR via dmn_get_pr's lookup chain first, then fetches the diff blob from the VCS provider.",
            inputSchema: {
                issue_id: z.string().describe("Public issue identifier."),
                branch: z.string().optional().describe(
                    "Branch name to look up first. Defaults to the issue id lowercase.",
                ),
            },
        },
        async ({ issue_id, branch }) => {
            const head = branch ?? issue_id.toLowerCase();
            let pr: Pr | null = await deps.vcs.findPrForBranch(head);
            if (pr === null) {
                pr = await deps.vcs.findPrForIssueId(issue_id);
            }
            if (pr === null) {
                throw new Error(`no open PR found for issue ${issue_id}`);
            }
            const diff = await deps.vcs.getPrDiff(pr.number);
            return { content: [{ type: "text", text: diff }] };
        },
    );

    server.registerTool(
        "dmn_review_pr",
        {
            description:
                "Submit a review on the PR opened for an issue. `verdict` collapses the host's review states to the two values dmn cares about: `approved` and `changes_needed`. Inline comments require `path` and `line`; anything missing those is folded into the review body.",
            inputSchema: {
                issue_id: z.string().describe("Public issue identifier."),
                verdict: z.enum(["approved", "changes_needed"]).describe(
                    "Resolved review verdict.",
                ),
                body: z.string().describe("Top-level review body (markdown)."),
                comments: z.array(z.object({
                    path: z.string().optional(),
                    line: z.number().int().positive().optional(),
                    body: z.string(),
                })).optional().describe(
                    "Inline review comments. Each one anchors to a path and 1-based line in the diff; omit both to fold the body into the review body.",
                ),
                branch: z.string().optional().describe(
                    "Branch name to look up first. Defaults to the issue id lowercase.",
                ),
            },
        },
        async ({ issue_id, verdict, body, comments, branch }) => {
            const head = branch ?? issue_id.toLowerCase();
            let pr: Pr | null = await deps.vcs.findPrForBranch(head);
            if (pr === null) {
                pr = await deps.vcs.findPrForIssueId(issue_id);
            }
            if (pr === null) {
                throw new Error(`no open PR found for issue ${issue_id}`);
            }
            const reviewComments: ReviewComment[] = (comments ?? []).map((c) => ({
                path: c.path,
                line: c.line,
                body: c.body,
            }));
            await deps.vcs.submitPrReview(
                pr.number,
                verdict as ReviewVerdict,
                body,
                reviewComments,
            );
            return {
                content: [asJsonText({
                    pr_number: pr.number,
                    verdict,
                    submitted: true,
                })],
            };
        },
    );

    server.registerResource(
        "dmn-run",
        new ResourceTemplate("dmn://runs/{run_id}", { list: undefined }),
        {
            title: "dmn run",
            description:
                "Live status of an MCP-launched run (status, timestamps, PR number, failure details).",
            mimeType: "application/json",
        },
        async (uri, variables) => {
            const runId = String(variables.run_id);
            const record = await deps.store.read(runId);
            if (record === null) {
                throw new Error(`run not found: ${runId}`);
            }
            return {
                contents: [{
                    uri: uri.href,
                    mimeType: "application/json",
                    text: JSON.stringify(record, null, 2),
                }],
            };
        },
    );

    server.registerResource(
        "dmn-run-logs",
        new ResourceTemplate("dmn://runs/{run_id}/logs", { list: undefined }),
        {
            title: "dmn run logs",
            description:
                "Combined stdout/stderr captured for an MCP-launched run. Returns the full buffer at read time; streaming notifications land in a follow-up once the SDK exposes resource subscriptions on stdio.",
            mimeType: "text/plain",
        },
        async (uri, variables) => {
            const runId = String(variables.run_id);
            const record = await deps.store.read(runId);
            if (record === null) {
                throw new Error(`run not found: ${runId}`);
            }
            const text = await deps.store.readLog(runId);
            return {
                contents: [{
                    uri: uri.href,
                    mimeType: "text/plain",
                    text,
                }],
            };
        },
    );

    return server;
}

/** Helper used by tests + the production runner stub to fold the
 *  workflow's typed result into the MCP-side completion shape. */
export function workflowCompletionToRun(
    outcome:
        | { result: "ok"; pr_number?: number }
        | { result: "needs_human"; failure: RunFailure },
): RunCompletion {
    if (outcome.result === "ok") {
        return { status: "done", pr_number: outcome.pr_number ?? null };
    }
    if (outcome.failure.kind === "halted") {
        return { status: "paused", failure: outcome.failure };
    }
    return { status: "failed", failure: outcome.failure };
}

export type { PrReview };
