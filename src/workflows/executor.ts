// Workflow executor — the data-driven replacement for the hardcoded
// implement → review pipeline that used to live in cli.ts's
// `runOneCycle`. Iterates steps from a `Workflow` object, applies each
// step's `retry_policy`, threads named outputs (today: `pr_number`)
// between steps, and handles the revision loop declared by
// `on_changes_needed`.
//
// The executor is intentionally side-effect-light: container spawning,
// PR discovery, sleeping, and active-run persistence are all injected
// through `WorkflowExecutorDeps` so the unit tests can drive the loop
// without docker, the network, or 30-second backoff sleeps.

import type { WorkflowOutputs } from "./outputs.ts";
import type { SuccessCriteria, Workflow, WorkflowStep } from "./types.ts";

/** Per-step outcome returned by the injected `runStep`. */
export type StepRunOutcome = {
    /** Run-level classification: ok (success), failed (persistent — counts
     *  toward strikes), or transient (counts toward transient retries). */
    outcome: "ok" | "failed" | "transient";
    /** Review verdict when applicable. `changes_needed` short-circuits to
     *  the revision path if the step has `on_changes_needed`. */
    verdict?: "approved" | "changes_needed" | null;
    /** Last error message — surfaced through to the needs-human escalation. */
    error?: string;
};

/** Symbolic inputs threaded to a step. Today the only consumer is
 *  `pr_number` (review step). Extending here means: declare the new
 *  output in `VALID_OUTPUTS` (parser.ts), populate it in the workflow
 *  executor after the producing step, and read it in the StepRunner. */
export type StepInputs = {
    linearId: string;
    prNumber?: number;
};

/** Mechanics of running a single step. Production binds this to docker
 *  spawn + executor.parseStatus; tests bind a deterministic stub. */
export type StepRunner = (args: {
    step: WorkflowStep;
    inputs: StepInputs;
    /** Zero-based revision counter; 0 on the original pass through the
     *  step, ≥1 when the step is re-running as part of the revision loop. */
    revision: number;
    /** Strike counter for THIS step. Tests assert the executor passes
     *  this through to give the production runner a chance to log retry
     *  context. */
    strike: number;
}) => Promise<StepRunOutcome>;

/** Discriminated workflow failure mode. Surfaced to executeTask which
 *  translates it into the Linear needs_human escalation comment. */
export type WorkflowFailure =
    | { kind: "strikes"; step: string; strikes: number }
    | { kind: "transient"; step: string; transientRetries: number; strikes: number }
    | { kind: "revisions"; step: string; max: number }
    | { kind: "killed" };

export type WorkflowExecuteResult =
    | { result: "ok"; outputs: WorkflowOutputs }
    | { result: "needs_human"; failure: WorkflowFailure; lastError?: string };

export type WorkflowExecutorDeps = {
    /** Required: actually run the step. */
    runStep: StepRunner;
    /** Required when any step declares `outputs_to_next_step: [pr_number]`.
     *  Called after the step reports `ok`; the returned number is stored
     *  under `outputs.pr_number` for downstream steps. Return null to
     *  signal a transient discovery failure (the executor retries the
     *  step without burning a strike). */
    discoverPr?: () => Promise<number | null>;
    /** How long to sleep between transient retries. Default: 30s * 2^n
     *  exponential backoff. Tests pass a no-op. */
    sleep?: (ms: number) => Promise<void>;
    /** Polled before each step + revision iteration. When it returns true
     *  the executor exits immediately with `failure: { kind: "killed" }`. */
    externalKill?: () => Promise<boolean>;
    /** Called after each step that produced new outputs. Production binds
     *  this to writeActiveRun so `task.pr_number` is persisted. */
    onOutputs?: (outputs: WorkflowOutputs) => Promise<void>;
    /** Called whenever a step strike is incurred. Production binds this
     *  to incrementing `task.attempts` so `dmn status` reflects how many
     *  persistent failures the workflow has seen. Fired once per strike,
     *  after the strike counter is bumped. */
    onStrike?: (info: { step: string; stepStrikes: number }) => Promise<void>;
    /** Base backoff for transient retries (ms). Default 30_000. */
    transientBaseBackoffMs?: number;
};

export type WorkflowExecuteArgs = {
    workflow: Workflow;
    /** Linear identifier — passed to the implement-like step as LINEAR_ID. */
    linearId: string;
    /** Index of the first step to run. Defaults to 0. Set this to the
     *  index of the review step to support the "task was already In
     *  Review at snapshot time, only review needs to run" path. */
    startStepIndex?: number;
    /** Initial outputs threaded in from outside the workflow (e.g., when
     *  resuming on a `needs_review` task that already has a PR number). */
    initialOutputs?: WorkflowOutputs;
    deps: WorkflowExecutorDeps;
};

const DEFAULT_TRANSIENT_BASE_BACKOFF_MS = 30_000;

export async function executeWorkflow(
    args: WorkflowExecuteArgs,
): Promise<WorkflowExecuteResult> {
    const { workflow } = args;
    const deps = args.deps;
    const sleep = deps.sleep ?? defaultSleep;
    const baseBackoff = deps.transientBaseBackoffMs ?? DEFAULT_TRANSIENT_BASE_BACKOFF_MS;

    const outputs: WorkflowOutputs = { ...(args.initialOutputs ?? {}) };
    let stepIdx = args.startStepIndex ?? 0;
    let revisions = 0;
    let lastError: string | undefined;

    while (stepIdx < workflow.steps.length) {
        if (deps.externalKill && (await deps.externalKill())) {
            return { result: "needs_human", failure: { kind: "killed" } };
        }
        const step = workflow.steps[stepIdx];
        const stepResult = await runStepWithRetry({
            step,
            outputs,
            linearId: args.linearId,
            revisions,
            deps,
            sleep,
            baseBackoff,
        });
        if (stepResult.kind === "killed") {
            return { result: "needs_human", failure: { kind: "killed" } };
        }
        if (stepResult.kind === "exhausted") {
            return {
                result: "needs_human",
                failure: stepResult.failure,
                lastError: stepResult.lastError,
            };
        }
        if (stepResult.kind === "changes_needed") {
            // Verdict says agent wants a revision. Either jump back to the
            // `rerun_step` and replay forward, or — if the step has no
            // `on_changes_needed` wiring, or we've blown the revision cap
            // — escalate.
            if (!step.on_changes_needed) {
                lastError = stepResult.lastError ?? `step '${step.name}' returned changes_needed but has no on_changes_needed wiring`;
                return {
                    result: "needs_human",
                    failure: { kind: "strikes", step: step.name, strikes: 1 },
                    lastError,
                };
            }
            if (revisions >= step.on_changes_needed.max_revisions) {
                return {
                    result: "needs_human",
                    failure: {
                        kind: "revisions",
                        step: step.name,
                        max: step.on_changes_needed.max_revisions,
                    },
                    lastError: stepResult.lastError ??
                        `review requested changes ${step.on_changes_needed.max_revisions} times without approval`,
                };
            }
            const target = workflow.steps.findIndex(
                (s) => s.name === step.on_changes_needed!.rerun_step,
            );
            // Parser guarantees the rerun_step exists and is earlier — but
            // be defensive against runtime drift if the workflow was
            // bypass-validated.
            if (target < 0 || target >= stepIdx) {
                return {
                    result: "needs_human",
                    failure: { kind: "strikes", step: step.name, strikes: 1 },
                    lastError: `on_changes_needed.rerun_step '${step.on_changes_needed.rerun_step}' did not resolve to an earlier step`,
                };
            }
            revisions++;
            stepIdx = target;
            continue;
        }
        // ok — apply outputs collected inside runStepWithRetry and advance.
        Object.assign(outputs, stepResult.outputs);
        if (deps.onOutputs && Object.keys(stepResult.outputs).length > 0) {
            await deps.onOutputs(stepResult.outputs);
        }
        stepIdx++;
    }

    return { result: "ok", outputs };
}

type StepWithRetryResult =
    | { kind: "ok"; verdict?: "approved" | "changes_needed" | null; outputs: WorkflowOutputs }
    | { kind: "changes_needed"; lastError?: string }
    | { kind: "exhausted"; failure: WorkflowFailure; lastError?: string }
    | { kind: "killed" };

async function runStepWithRetry(args: {
    step: WorkflowStep;
    outputs: WorkflowOutputs;
    linearId: string;
    revisions: number;
    deps: WorkflowExecutorDeps;
    sleep: (ms: number) => Promise<void>;
    baseBackoff: number;
}): Promise<StepWithRetryResult> {
    const { step, outputs, linearId, revisions, deps, sleep, baseBackoff } = args;
    let strikes = 0;
    let transientRetries = 0;
    let lastError: string | undefined;

    const inputs: StepInputs = {
        linearId,
        prNumber: typeof outputs.pr_number === "number" ? outputs.pr_number : undefined,
    };

    while (
        strikes < step.retry_policy.max_strikes &&
        transientRetries <= step.retry_policy.max_transient_retries
    ) {
        if (deps.externalKill && (await deps.externalKill())) {
            return { kind: "killed" };
        }
        const r = await deps.runStep({ step, inputs, revision: revisions, strike: strikes });
        if (deps.externalKill && (await deps.externalKill())) {
            return { kind: "killed" };
        }
        if (r.outcome === "ok") {
            // Review steps with verdict == approved are OK; ones with
            // verdict == changes_needed must NOT be classified as OK by the
            // runner, but we belt-and-suspenders here.
            if (step.success_criteria === "review_verdict_approved" && r.verdict === "changes_needed") {
                return { kind: "changes_needed", lastError: r.error };
            }
            // Output collection participates in the step's transient retry
            // budget — a flaky `discoverPr` (e.g., GitHub rate-limit landing
            // a null after the inner-retry exhausts) must not loop forever.
            const collected = await collectStepOutputs(step, deps);
            if (collected.kind === "ok") {
                return { kind: "ok", verdict: r.verdict ?? null, outputs: collected.outputs };
            }
            lastError = collected.error;
            transientRetries++;
            if (transientRetries > step.retry_policy.max_transient_retries) break;
            await sleep(baseBackoff * Math.pow(2, transientRetries - 1));
            continue;
        }
        lastError = r.error;
        if (r.outcome === "transient") {
            transientRetries++;
            if (transientRetries > step.retry_policy.max_transient_retries) break;
            await sleep(baseBackoff * Math.pow(2, transientRetries - 1));
            continue;
        }
        // "failed" — distinguish the changes_needed verdict from a plain failure
        if (r.verdict === "changes_needed") {
            return { kind: "changes_needed", lastError: r.error };
        }
        strikes++;
        if (deps.onStrike) await deps.onStrike({ step: step.name, stepStrikes: strikes });
        // A fresh strike resets the transient counter — the next attempt
        // is a new lineage, not a continuation of the prior transient chain.
        transientRetries = 0;
        if (strikes >= step.retry_policy.max_strikes) break;
    }

    if (strikes >= step.retry_policy.max_strikes) {
        return {
            kind: "exhausted",
            failure: { kind: "strikes", step: step.name, strikes },
            lastError,
        };
    }
    return {
        kind: "exhausted",
        failure: {
            kind: "transient",
            step: step.name,
            transientRetries,
            strikes,
        },
        lastError,
    };
}

type CollectResult =
    | { kind: "ok"; outputs: WorkflowOutputs }
    | { kind: "transient"; error: string };

async function collectStepOutputs(
    step: WorkflowStep,
    deps: WorkflowExecutorDeps,
): Promise<CollectResult> {
    const outputs: WorkflowOutputs = {};
    for (const name of step.outputs_to_next_step) {
        if (name === "pr_number") {
            if (!deps.discoverPr) {
                return {
                    kind: "transient",
                    error: `step '${step.name}' declares pr_number output but no discoverPr was provided`,
                };
            }
            const n = await deps.discoverPr();
            if (n === null) {
                return {
                    kind: "transient",
                    error: `step '${step.name}' completed ok but PR discovery returned null (likely VCS rate-limit)`,
                };
            }
            outputs.pr_number = n;
        }
    }
    return { kind: "ok", outputs };
}

/** Map a step's `success_criteria` to the executor's `taskType` discriminator.
 *  Bridges the workflow schema to the AgentExecutor interface (today still
 *  taskType-flavored — POR-209 generalises that). */
export function taskTypeForCriteria(
    criteria: SuccessCriteria,
): "implement" | "review" {
    return criteria === "review_verdict_approved" ? "review" : "implement";
}

function defaultSleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
}
