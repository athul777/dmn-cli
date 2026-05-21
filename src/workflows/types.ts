// Workflow type definitions. The orchestrator now reads a workflow YAML
// at run time and executes its steps in order, rather than hardcoding the
// implement → review pipeline in cli.ts. The data shape mirrors the
// acceptance criteria in POR-207 — `name`, `description`, `steps[]` with
// each step carrying `agent_executor`, `prompt_template`,
// `success_criteria`, `outputs_to_next_step`, and `retry_policy`.
//
// Out of scope for v1 (per the issue): DAG fan-out/merge, conditional
// branches, cross-issue workflows. Steps run strictly linearly.

/** How many failures of a given kind a step tolerates before escalating. */
export type RetryPolicy = {
    /** Persistent (non-transient) failures before escalating to needs_human. */
    max_strikes: number;
    /** Transient (network blip, OOM, ...) failures before escalating. */
    max_transient_retries: number;
};

/**
 * Discriminator the workflow executor consults to decide whether a step
 * succeeded:
 *
 *  - `status_file_ok` — the agent wrote `.dmn-status.json` with
 *    `result: ok` and exited 0. The implement-step pattern.
 *  - `review_verdict_approved` — `status_file_ok` PLUS the agent wrote
 *    the verdict file with `approved`. A `changes_needed` verdict is
 *    a distinguished failure (not retry-eligible — triggers
 *    `on_changes_needed` if present).
 */
export type SuccessCriteria = "status_file_ok" | "review_verdict_approved";

/**
 * Workflow-level revision loop. When the step's verdict is
 * `changes_needed`, the executor jumps back to `rerun_step` and replays
 * forward through this step. Caps at `max_revisions` to prevent
 * unbounded ping-pong between implement and review.
 */
export type OnChangesNeeded = {
    /** Name of an earlier step in the workflow to re-run. */
    rerun_step: string;
    /** Maximum times the revision path may fire before escalating. */
    max_revisions: number;
};

export type WorkflowStep = {
    name: string;
    /** Selects which AgentExecutor variant runs the step. Today only
     *  `claude-code` is wired; future executors (codex, aider, …) plug in
     *  here without changing the workflow schema. */
    agent_executor: string;
    /** Bare slash-command name (without leading slash) — resolves to the
     *  rendered `.claude/commands/<prompt_template>.md` inside the
     *  worktree. */
    prompt_template: string;
    success_criteria: SuccessCriteria;
    /** Symbolic outputs this step produces that subsequent steps may
     *  consume. Recognised values today: `pr_number`. */
    outputs_to_next_step: string[];
    /** Optional revision-loop wiring. Only meaningful on a review-like
     *  step whose verdict can be `changes_needed`. */
    on_changes_needed?: OnChangesNeeded;
    retry_policy: RetryPolicy;
    /** Names of Skill records to attach to the container for this step.
     *  Each name is resolved against `.dmn/skills/` (user override) then
     *  `templates/skills/` (bundled). Empty / omitted means no MCP
     *  servers are wired up for this step. */
    skills: string[];
};

export type Workflow = {
    name: string;
    description: string;
    steps: WorkflowStep[];
};
