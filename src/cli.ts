#!/usr/bin/env bun
import { promises as fs } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { type DmnConfig, type ExecutorConfig, getConfig, loadConfig } from "./config.ts";
import { doctor } from "./doctor.ts";
import { init } from "./init.ts";
import { extractFilesToModify, formatLintReport, lintIssue, type LintReport } from "./lint.ts";
import { getDefaultLogsRoot, logPath, notify } from "./notifier.ts";
import { pickNext } from "./scheduler.ts";
import {
    addWorktree,
    DEFAULT_BUN_CACHE_DIR,
    DEFAULT_CLAUDE_CONFIG_FILE,
    removeWorktree,
    spawnContainer,
} from "./spawner.ts";
import { createExecutor, DEFAULT_EXECUTOR_TYPE, type ExecutorEnv } from "./executor/index.ts";
import { DEFAULT_CODEX_AUTH_FILE } from "./executor/codex.ts";
import type { AgentExecutor } from "./executor/types.ts";
import { issueCmd as runIssueCmd } from "./issue.ts";
import { milestoneCmd as runMilestoneCmd } from "./milestone.ts";
import { runBoard } from "./board/index.ts";
import { runWatch } from "./watch/index.ts";
import {
    branchCmd as runBranchCmd,
    diffCmd as runDiffCmd,
    type PrSpawn,
    prCmd as runPrCmd,
} from "./pr.ts";
import { projectCmd as runProjectCmd } from "./project.ts";
import { buildSnapshot, type Snapshot } from "./snapshot.ts";
import { parseTaskOverrides, type TaskOverrides } from "./task-overrides.ts";
import { loadTracker } from "./tracker/index.ts";
import { LinearTrackerProvider } from "./tracker/linear.ts";
import type { Issue, TrackerProvider } from "./tracker/types.ts";
import {
    type ActiveRun,
    archiveRun,
    getDefaultStateDirs,
    readActiveRun,
    resolveRunSlot,
    type Task,
    writeActiveRun,
} from "./state.ts";
import {
    DEFAULT_STATUS_FILE,
    DEFAULT_VERDICT_FILE,
    discoverPrNumber,
} from "./watcher.ts";
import {
    formatValidationReport,
    validatePhasePlan,
} from "./validate-plan.ts";
import { createVcsProvider, type VcsProvider } from "./vcs/index.ts";
import {
    executeWorkflow,
    type StepRunner,
    taskTypeForCriteria,
    type WorkflowFailure,
} from "./workflows/executor.ts";
import {
    DEFAULT_WORKFLOW_NAME,
    listWorkflows,
    loadWorkflow,
} from "./workflows/loader.ts";
import { formatValidationErrors, parseWorkflowFile } from "./workflows/parser.ts";
import type { WorkflowOutputs } from "./workflows/outputs.ts";
import type { WorkflowStep } from "./workflows/types.ts";
import {
    filterSkillsByEnv,
    listSkills,
    loadSkill,
    loadSkills,
} from "./skills/loader.ts";
import {
    formatValidationErrors as formatSkillValidationErrors,
    parseSkillFile,
} from "./skills/parser.ts";
import type { Skill } from "./skills/types.ts";
import { serveStdio } from "./mcp/server.ts";
import { FsRunStore, defaultMcpRunsRoot } from "./mcp/run-store.ts";
import { createProductionWorkflowRunner } from "./mcp/runner.ts";

function inPhaseRunLabel(): string {
    return `${getConfig().labelPrefix}/in-phase-run`;
}

function needsHumanLabel(): string {
    return `${getConfig().labelPrefix}/needs-human`;
}

function statusFilename(): string {
    return getConfig().statusFile ?? DEFAULT_STATUS_FILE;
}

function verdictFilename(): string {
    return getConfig().verdictFile ?? DEFAULT_VERDICT_FILE;
}

/**
 * Resolve the `dmn` package version by reading `package.json` at runtime.
 * Sourcing it from the package manifest (rather than a baked-in constant) keeps
 * `dmn --version` aligned with whatever was published, with no extra release
 * step. Independent of `loadConfig()` so `--version` works even when no
 * `dmn.config.ts` is present.
 */
export async function versionText(): Promise<string> {
    const pkgPath = join(import.meta.dir, "..", "package.json");
    const pkg = JSON.parse(await fs.readFile(pkgPath, "utf-8")) as {
        version: string;
    };
    return `dmn ${pkg.version}`;
}

function helpText(): string {
    const dirs = getDefaultStateDirs();
    const slot = resolveRunSlot();
    const slotLine = slot ? `\n  Slot:       ${slot}` : "";
    return `dmn — autonomous Linear-driven orchestrator

Usage:
  dmn init [--force]
  dmn doctor
  dmn run-phase <linear-project-id> [--dry-run] [--lint] [--slot <name>] [--host-port-offset <n>] [--implement-executor <type>] [--review-executor <type>]
  dmn run <task-id> [<task-id>...] [--dry-run] [--lint] [--slot <name>] [--host-port-offset <n>] [--implement-executor <type>] [--review-executor <type>]
  dmn lint <task-id-or-path>
  dmn validate-phase-plan <plan-path>
  dmn workflow list
  dmn workflow show <name>
  dmn workflow validate <path>
  dmn skill list
  dmn skill show <name>
  dmn skill validate <path>
  dmn mcp serve
  dmn issue <new|list|show|edit|update|transition|comment> ...
  dmn project <new|list|show|edit|archive> ...
  dmn milestone <new|list|show|edit|complete> ...
  dmn board [--project <id>] [--interval <ms>]
  dmn watch [--recent]
  dmn pr <show|open|review|comment|merge> ...
  dmn diff <issueId> [--json]
  dmn branch <issueId> [--json]
  dmn status
  dmn halt
  dmn kill <task-id>
  dmn logs <task-id>

Flags:
  --dry-run  Log intended actions without spawning containers or
             modifying state. Available on run-phase and run.
  --lint     Run the issue-lint pre-flight gate before spawning. Aborts
             if any issue fails spec validation. Off by default.
  --force    Overwrite hand-edited .claude/commands/ files on re-render.
             Available on init.
  --slot <name>           Namespace this run's state dir + logs under
                          slots/<name>/ so concurrent runs of one project
                          don't collide. Alias for DMN_RUN_SLOT.
  --host-port-offset <n>  Add <n> to every published dev-server host port
                          so concurrent runs don't fight over the same one.
                          Alias for DMN_HOST_PORT_OFFSET.
  --implement-executor <type>  Override the implementation step executor
                          for this run. Supported: claude-code, codex.
  --review-executor <type>     Override the review step executor for this
                          run. Supported: claude-code, codex.
  --implement-model <id> / --review-model <id>
                          Override the agent model for one step role.
  --implement-effort <level> / --review-effort <level>
                          Override the agent effort/reasoning level.
  --implement-runner-image <image> / --review-runner-image <image>
                          Override the Docker image for one step role.

Environment:
  LINEAR_API_TOKEN  Personal API token used to fetch Linear issue bodies.
                    Required only when --lint is passed or when using the
                    \`lint\` / \`validate-phase-plan\` subcommands.
  DMN_RUN_SLOT      Run-slot name; namespaces this run's state dir + logs
                    under slots/<name>/ so N runs of one project coexist.
  DMN_HOST_PORT_OFFSET  Integer added to each published dev-server host
                    port. Lets concurrent implement containers bind
                    distinct host ports.

State:${slotLine}
  Active run: ${dirs.activeRun}
  History:    ${dirs.runsHistory}/<run-id>.json
`;
}

type Argv = {
    subcommand: string | undefined;
    positional: string[];
    flags: Set<string>;
    /** Value-bearing flags (e.g. `--slot a`, `--host-port-offset 10000`),
     *  parsed in both `--flag value` and `--flag=value` forms. Bare boolean
     *  flags stay in `flags`; only members of {@link VALUE_FLAGS} consume a
     *  value so existing toggles (--dry-run, --lint, --force) are untouched. */
    options: Map<string, string>;
};

/** Flags that consume the following token (or a `=value` suffix) as their
 *  value. Everything else starting with `-` remains a boolean flag. */
const VALUE_FLAGS = new Set([
    "--slot",
    "--host-port-offset",
    "--implement-executor",
    "--implementation-executor",
    "--review-executor",
    "--implement-model",
    "--implementation-model",
    "--review-model",
    "--implement-effort",
    "--implementation-effort",
    "--review-effort",
    "--implement-runner-image",
    "--implementation-runner-image",
    "--review-runner-image",
    "--implement-image",
    "--implementation-image",
    "--review-image",
]);

type ExecutorType = ExecutorConfig["type"];
type StepRole = "implement" | "review";

export type StepRunSettings = {
    executor?: ExecutorType;
    model?: string;
    effort?: string;
    runnerImage?: string;
};

export type RunStepSettings = Record<StepRole, StepRunSettings>;

const DEFAULT_RUN_STEP_SETTINGS: RunStepSettings = {
    implement: {},
    review: {},
};

const EXECUTOR_TYPES: readonly ExecutorType[] = ["claude-code", "codex"];

function parseArgv(rawArgs: string[]): Argv {
    const positional: string[] = [];
    const flags = new Set<string>();
    const options = new Map<string, string>();
    let subcommand: string | undefined;
    for (let i = 0; i < rawArgs.length; i++) {
        const arg = rawArgs[i];
        // `--key=value` form (only for known value-flags; anything else with
        // an `=` falls through to the flag set untouched).
        const eq = arg.startsWith("--") ? arg.indexOf("=") : -1;
        if (eq > 0 && VALUE_FLAGS.has(arg.slice(0, eq))) {
            options.set(arg.slice(0, eq), arg.slice(eq + 1));
            continue;
        }
        // `--key value` form — consume the next token as the value.
        if (VALUE_FLAGS.has(arg)) {
            const next = rawArgs[i + 1];
            if (next !== undefined) {
                options.set(arg, next);
                i++;
            }
            continue;
        }
        if (arg.startsWith("-")) {
            flags.add(arg);
            continue;
        }
        if (subcommand === undefined) subcommand = arg;
        else positional.push(arg);
    }
    return { subcommand, positional, flags, options };
}

/**
 * Promote the `--slot` / `--host-port-offset` CLI flags into their env-var
 * equivalents (`DMN_RUN_SLOT` / `DMN_HOST_PORT_OFFSET`) so the rest of the
 * code reads a single source of truth — the env, matching the established
 * `PHASE_BRANCH` precedent. An explicit flag overrides an inherited env var
 * (the flag is the more specific, more local signal).
 */
function applyRunOverridesToEnv(argv: Argv): void {
    const slot = argv.options.get("--slot");
    if (slot !== undefined) process.env.DMN_RUN_SLOT = slot;
    const offset = argv.options.get("--host-port-offset");
    if (offset !== undefined) process.env.DMN_HOST_PORT_OFFSET = offset;
}

function optionValue(argv: Argv, names: string[]): string | undefined {
    for (const name of names) {
        const value = argv.options.get(name);
        if (value !== undefined) return value;
    }
    return undefined;
}

function parseExecutorType(
    raw: string,
    source: string,
): ExecutorType {
    if ((EXECUTOR_TYPES as readonly string[]).includes(raw)) {
        return raw as ExecutorType;
    }
    throw new Error(
        `${source} must be one of ${EXECUTOR_TYPES.join(", ")} (got ${JSON.stringify(raw)})`,
    );
}

function readStepRunSettings(argv: Argv): RunStepSettings {
    const implement = readRoleRunSettings(argv, "implement");
    const review = readRoleRunSettings(argv, "review");
    return { implement, review };
}

function readRoleRunSettings(
    argv: Argv,
    role: StepRole,
): StepRunSettings {
    const prefixAliases = role === "implement"
        ? ["--implement", "--implementation"]
        : ["--review"];
    const executor = optionValue(
        argv,
        prefixAliases.map((p) => `${p}-executor`),
    );
    const model = optionValue(
        argv,
        prefixAliases.map((p) => `${p}-model`),
    );
    const effort = optionValue(
        argv,
        prefixAliases.map((p) => `${p}-effort`),
    );
    const runnerImage = optionValue(
        argv,
        prefixAliases.flatMap((p) => [`${p}-runner-image`, `${p}-image`]),
    );
    return {
        executor: executor === undefined
            ? undefined
            : parseExecutorType(executor, `${prefixAliases[0]}-executor`),
        model,
        effort,
        runnerImage,
    };
}

type StepRuntime = {
    executor: AgentExecutor;
    executorType: ExecutorType;
    image: string;
};

type StepRuntimeResolver = (
    step: WorkflowStep,
    taskType: "implement" | "review",
    /** Per-issue overrides parsed from the task's Linear labels. Sit between
     *  CLI flags (most local, win) and the config `executor` block. Omitted for
     *  paths without an issue in hand (e.g. dry-run). */
    taskOverrides?: TaskOverrides,
) => StepRuntime;

function createStepRuntimeResolver(
    config: DmnConfig,
    env: ExecutorEnv,
    settings: RunStepSettings = DEFAULT_RUN_STEP_SETTINGS,
): StepRuntimeResolver {
    const cache = new Map<string, AgentExecutor>();

    return (step, taskType, taskOverrides) => {
        const role = taskType;
        const override = settings[role];
        // Per-issue label overrides for this role. Precedence sits below CLI
        // flags (the more-local operator signal wins) and above the config
        // `executor` block, so `model ?? effort` fall through CLI → label →
        // config. Absent for the dry-run path, where behaviour is unchanged.
        const issue = taskOverrides?.[role];
        // Widen to exactly the fields read below; the `{ type }` fallback branch
        // (no `executor` configured) leaves model/effort/ultracode undefined.
        const base: {
            type: ExecutorType;
            model?: string;
            effort?: string;
            ultracode?: boolean;
        } = config.executor ?? {
            type: parseExecutorType(
                step.agent_executor,
                `workflow step '${step.name}' agent_executor`,
            ),
        };
        const executorType = override.executor ?? base.type;
        const inheritBaseOptions = executorType === base.type;
        const executorConfig: ExecutorConfig = {
            type: executorType,
            // A CLI executor-type switch for this role (inheritBaseOptions=false)
            // drops BOTH the config block's and the label's model/effort — they
            // were authored for the base executor, not the CLI-selected one — so
            // only the CLI-provided value (or the new executor's own default)
            // survives. When the type is unchanged, precedence is label > config.
            model: override.model ??
                (inheritBaseOptions ? (issue?.model ?? base.model) : undefined),
            effort: override.effort ??
                (inheritBaseOptions ? (issue?.effort ?? base.effort) : undefined),
        } as ExecutorConfig;
        // `ultracode` is claude-code-specific and defaults on for implement
        // inside the executor. A per-issue label wins, then the base config's
        // explicit value (the documented opt-out) so `ultracode: false` reaches
        // it — the base only when the resolved type still matches it. Unlike the
        // free-string model/effort above (dropped on a CLI type-switch), the
        // label toggle is honoured whenever the *resolved* executor is
        // claude-code: it's a claude-only boolean and structurally cannot leak
        // onto another CLI, so it needs no inheritBaseOptions gate of its own.
        if (executorType === "claude-code") {
            const baseUltracode = inheritBaseOptions ? base.ultracode : undefined;
            const ultracode = issue?.ultracode ?? baseUltracode;
            if (ultracode !== undefined) {
                (executorConfig as { ultracode?: boolean }).ultracode = ultracode;
            }
        }
        const cacheKey = JSON.stringify(executorConfig);
        let executor = cache.get(cacheKey);
        if (!executor) {
            executor = createExecutor({ ...config, executor: executorConfig }, env);
            cache.set(cacheKey, executor);
        }
        return {
            executor,
            executorType,
            image: override.runnerImage ?? config.runnerImage,
        };
    };
}

/**
 * Resolve the host-port offset from `DMN_HOST_PORT_OFFSET` (already merged
 * with `--host-port-offset` by {@link applyRunOverridesToEnv}). Added to each
 * published dev-server host port so concurrent runs of one project bind
 * distinct ports. Unset/empty → 0 (unchanged). Throws on a malformed value
 * so a typo surfaces loudly instead of silently disabling the offset.
 */
function resolveHostPortOffset(): number {
    const raw = process.env.DMN_HOST_PORT_OFFSET;
    if (raw === undefined || raw.trim() === "") return 0;
    const n = Number(raw);
    if (!Number.isInteger(n) || n < 0) {
        throw new Error(
            `invalid DMN_HOST_PORT_OFFSET '${raw}': must be a non-negative integer`,
        );
    }
    return n;
}

export type CodexAuthFileResolution = {
    authFile?: string;
    missingExplicitAuthFile?: string;
};

async function pathExists(path: string): Promise<boolean> {
    try {
        await fs.access(path);
        return true;
    } catch {
        return false;
    }
}

/**
 * Resolve Codex's ChatGPT-login auth file without reading its contents.
 * Explicit CODEX_AUTH_FILE wins; otherwise use the standard `codex login`
 * location when it exists. Missing explicit paths are reported separately
 * so live runs can warn while still allowing OPENAI_API_KEY fallback.
 */
export async function resolveCodexAuthFile(
    env: NodeJS.ProcessEnv = process.env,
    home: string = homedir(),
): Promise<CodexAuthFileResolution> {
    const explicit = env.CODEX_AUTH_FILE;
    if (explicit && explicit.length > 0) {
        if (await pathExists(explicit)) return { authFile: explicit };
        return { missingExplicitAuthFile: explicit };
    }
    const defaultAuthFile = home === homedir()
        ? DEFAULT_CODEX_AUTH_FILE
        : join(home, ".codex", "auth.json");
    if (await pathExists(defaultAuthFile)) return { authFile: defaultAuthFile };
    return {};
}

function logIntendedActions(steps: string[]): void {
    console.log("[dry-run] intended actions:");
    for (let i = 0; i < steps.length; i++) {
        console.log(`  ${i + 1}. ${steps[i]}`);
    }
}

/**
 * Build a representative `docker run …` argv for the given task id using the
 * configured executor. Used by `dmn run --dry-run` so an operator can verify
 * the spawn shape (runner image, mounts, port mappings, env vars) without
 * spawning a real container. Values only known at live-run time (worktree
 * slug, gh token, claude oauth token) become `<placeholder>` strings so the
 * output is stable and obviously not a live invocation.
 */
export function buildDryRunDockerArgs(
    config: DmnConfig,
    taskId: string,
    opts: {
        repoRoot: string;
        hostPortOffset?: number;
        taskType?: "implement" | "review";
        prNumber?: number;
        stepSettings?: RunStepSettings;
        /** Per-issue label overrides. The CLI dry-run path leaves this unset
         *  (dry-run stays offline and never fetches Linear labels); supplied
         *  directly in tests to exercise the resolver's precedence chain. */
        taskOverrides?: TaskOverrides;
    },
): string[] {
    const taskType = opts.taskType ?? "implement";
    const step: WorkflowStep = {
        name: taskType,
        agent_executor: config.executor?.type ?? DEFAULT_EXECUTOR_TYPE,
        prompt_template: taskType === "review" ? "review-container" : "implement-container",
        success_criteria: taskType === "review" ? "review_verdict_approved" : "status_file_ok",
        outputs_to_next_step: taskType === "implement" ? ["pr_number"] : [],
        skills: [],
        retry_policy: {
            max_strikes: 1,
            max_transient_retries: 0,
        },
    };
    const resolveRuntime = createStepRuntimeResolver(config, {
        claudeOauthToken: "<claude-code-oauth-token>",
        claudeConfigFile: DEFAULT_CLAUDE_CONFIG_FILE,
        openaiApiKey: "<openai-api-key>",
        codexAuthFile: "<codex-auth-file>",
    }, opts.stepSettings ?? DEFAULT_RUN_STEP_SETTINGS);
    const runtime = resolveRuntime(step, taskType, opts.taskOverrides);
    const slug = `${taskId.toLowerCase()}-<slug>`;
    return runtime.executor.buildRunArgs({
        image: runtime.image,
        taskType,
        linearId: taskType === "implement" ? taskId : undefined,
        prNumber: taskType === "review" ? opts.prNumber ?? 12345 : undefined,
        ghToken: "<gh-token>",
        linearApiKey: "<linear-api-key>",
        bunCacheDir: DEFAULT_BUN_CACHE_DIR,
        worktreeDir: join(opts.repoRoot, ".worktrees", slug),
        repoRoot: opts.repoRoot,
        containerName: `dmn-${taskId}-${taskType}-<ts>`,
        devServers: config.devServers,
        publishDevPort: taskType === "implement" && config.devServers.length === 0,
        hostPortOffset: opts.hostPortOffset,
        statusFile: statusFilename(),
        verdictFile: verdictFilename(),
        skills: [],
    });
}

function logDockerSpawn(taskId: string, argv: string[]): void {
    console.log(`[dry-run] ${taskId} spawn:`);
    console.log(`  $ ${argv.join(" ")}`);
}

function logStepRunSettings(settings: RunStepSettings): void {
    const lines: string[] = [];
    for (const role of ["implement", "review"] as const) {
        const s = settings[role];
        const parts: string[] = [];
        if (s.executor) parts.push(`executor=${s.executor}`);
        if (s.model) parts.push(`model=${s.model}`);
        if (s.effort) parts.push(`effort=${s.effort}`);
        if (s.runnerImage) parts.push(`runnerImage=${s.runnerImage}`);
        if (parts.length > 0) lines.push(`  ${role}: ${parts.join(", ")}`);
    }
    if (lines.length === 0) return;
    console.log("[dry-run] step overrides:");
    for (const line of lines) console.log(line);
}

function isIssueId(s: string): boolean {
    return /^[A-Z]+-\d+$/.test(s);
}

async function fileExistsInRepo(relPath: string): Promise<boolean> {
    try {
        await fs.access(join(process.cwd(), relPath));
        return true;
    } catch {
        return false;
    }
}

async function fetchLinearIssueBody(id: string): Promise<string> {
    const token = resolveLinearToken();
    if (!token) {
        throw new Error(
            "LINEAR_API_TOKEN (or LINEAR_API_KEY) is not set. Required for lint and validate-plan subcommands.",
        );
    }
    if (!isIssueId(id)) throw new Error(`Invalid Linear issue id: ${id}`);
    const [teamKey, numStr] = id.split("-");
    const number = parseInt(numStr, 10);
    const query =
        "query Issue($number: Float!, $teamKey: String!) { issues(filter: { number: { eq: $number }, team: { key: { eq: $teamKey } } }) { nodes { description } } }";
    const res = await fetch("https://api.linear.app/graphql", {
        method: "POST",
        headers: {
            "Content-Type": "application/json",
            "Authorization": token,
        },
        body: JSON.stringify({ query, variables: { number, teamKey } }),
    });
    if (!res.ok) {
        throw new Error(
            `Linear API HTTP ${res.status}: ${await res.text()}`,
        );
    }
    const json = await res.json() as {
        data?: {
            issues?: { nodes?: Array<{ description?: string | null }> };
        };
        errors?: Array<{ message: string }>;
    };
    if (json.errors && json.errors.length > 0) {
        throw new Error(
            `Linear GraphQL errors: ${
                json.errors.map((e) => e.message).join("; ")
            }`,
        );
    }
    const node = json.data?.issues?.nodes?.[0];
    if (!node) throw new Error(`Issue ${id} not found in Linear`);
    return node.description ?? "";
}

async function fetchProjectQueuedTaskIds(projectId: string): Promise<string[]> {
    const token = resolveLinearToken();
    if (!token) throw new Error("LINEAR_API_TOKEN (or LINEAR_API_KEY) is not set");
    const tracker = loadTracker(getConfig(), { apiKey: token });
    const issues = await tracker.listProjectIssues(projectId);
    return issues
        .filter((i) => i.status === "queued" || i.status === "needs_human")
        .map((i) => i.id);
}

async function preflightLintTaskIds(
    ids: string[],
): Promise<{ ok: boolean; reports: Array<{ id: string; report: LintReport }> }> {
    const reports: Array<{ id: string; report: LintReport }> = [];
    for (const id of ids) {
        const body = await fetchLinearIssueBody(id);
        const report = await lintIssue(body, { fileExists: fileExistsInRepo });
        reports.push({ id, report });
    }
    return {
        ok: reports.every((r) => r.report.ok),
        reports,
    };
}

async function runPhase(argv: Argv): Promise<number> {
    const projectId = argv.positional[0];
    if (!projectId) {
        console.error("error: run-phase requires a Linear project id");
        console.error(
            "usage: dmn run-phase <linear-project-id> [--dry-run] [--lint]",
        );
        return 1;
    }
    let stepSettings: RunStepSettings;
    try {
        stepSettings = readStepRunSettings(argv);
    } catch (e) {
        console.error(`error: ${(e as Error).message}`);
        return 1;
    }
    if (argv.flags.has("--lint")) {
        let queuedIds: string[];
        try {
            queuedIds = await fetchProjectQueuedTaskIds(projectId);
        } catch (e) {
            console.error(
                `error: pre-flight lint could not enumerate project issues: ${
                    (e as Error).message
                }`,
            );
            return 1;
        }
        if (queuedIds.length === 0) {
            console.error(
                "warning: no Queued or Todo issues found in project; nothing to lint.",
            );
        } else {
            const result = await preflightLintTaskIds(queuedIds);
            for (const { id, report } of result.reports) {
                console.error(formatLintReport(report, id));
            }
            if (!result.ok) {
                console.error(
                    "error: pre-flight lint failed for one or more snapshotted issues; aborting spawn.",
                );
                return 1;
            }
        }
    }
    const dryRun = argv.flags.has("--dry-run");
    if (dryRun) {
        console.log(`[dry-run] run-phase`);
        console.log(`  linear_project_id: ${projectId}`);
        logStepRunSettings(stepSettings);
        logIntendedActions([
            `Verify no active run at ${getDefaultStateDirs().activeRun}.`,
            `Snapshot Todo+Queued issues from Linear project ${projectId}.`,
            `Mass-flip Todo → Queued; apply '${inPhaseRunLabel()}' label.`,
            `Build immutable task list with linear_blocked_by + files_to_modify.`,
            `Write active-run.json (status=running).`,
            `Loop: pickNext → spawn configured implement container → watch → spawn configured review container → mark Done or Todo.`,
            `On queue empty: archive active-run.json → runs/<run-id>.json; macOS notification.`,
        ]);
        return 0;
    }
    return await executePhaseRunLive(projectId, stepSettings);
}

async function runTasks(argv: Argv): Promise<number> {
    const taskIds = argv.positional;
    if (taskIds.length === 0) {
        console.error(`error: run requires at least one task id (e.g., ${getConfig().linearTeamKey}-232)`);
        console.error(
            "usage: dmn run <task-id> [<task-id>...] [--dry-run] [--lint]",
        );
        return 1;
    }
    let stepSettings: RunStepSettings;
    try {
        stepSettings = readStepRunSettings(argv);
    } catch (e) {
        console.error(`error: ${(e as Error).message}`);
        return 1;
    }
    if (argv.flags.has("--lint")) {
        let result;
        try {
            result = await preflightLintTaskIds(taskIds);
        } catch (e) {
            console.error(
                `error: pre-flight lint could not fetch issue body: ${
                    (e as Error).message
                }`,
            );
            return 1;
        }
        for (const { id, report } of result.reports) {
            console.error(formatLintReport(report, id));
        }
        if (!result.ok) {
            console.error(
                "error: pre-flight lint failed for one or more issues; aborting spawn.",
            );
            return 1;
        }
    }
    const dryRun = argv.flags.has("--dry-run");
    if (dryRun) {
        console.log(`[dry-run] run`);
        console.log(`  tasks: ${taskIds.join(", ")}`);
        logStepRunSettings(stepSettings);
        logIntendedActions([
            `Verify no active run at ${getDefaultStateDirs().activeRun}.`,
            `Fetch each task from Linear; reject any not in Queued state.`,
            `Build immutable task list (no project filter).`,
            `Write active-run.json (status=running, type=tasks).`,
            `Loop: pickNext → spawn configured implement container → watch → spawn configured review container → mark Done or Todo.`,
            `On queue empty: archive active-run.json → runs/<run-id>.json; macOS notification.`,
        ]);
        const config = getConfig();
        const repoRoot = process.cwd();
        let hostPortOffset: number;
        try {
            hostPortOffset = resolveHostPortOffset();
        } catch (e) {
            console.error(`error: ${(e as Error).message}`);
            return 1;
        }
        for (const id of taskIds) {
            logDockerSpawn(
                `${id} implement`,
                buildDryRunDockerArgs(config, id, {
                    repoRoot,
                    hostPortOffset,
                    taskType: "implement",
                    stepSettings,
                }),
            );
            logDockerSpawn(
                `${id} review`,
                buildDryRunDockerArgs(config, id, {
                    repoRoot,
                    hostPortOffset,
                    taskType: "review",
                    stepSettings,
                }),
            );
        }
        return 0;
    }
    return await executeRunLive(taskIds, stepSettings);
}

// ─────────── live run execution (the rest of this file) ───────────

const TRANSIENT_BASE_BACKOFF_MS = 30_000; // 30s, doubles per retry
// Number of times to retry PR-discovery after a successful implement step.
// A null result is almost always a transient GitHub API rate-limit; we trust
// the implement container's "ok" status and just wait the rate-limit out.
const PR_DISCOVERY_ATTEMPTS = 4;

/**
 * End-to-end live runner for ad-hoc `dmn run`. Validates
 * pre-conditions, builds the active-run state, executes each task through
 * implement → review with retry, archives on completion. Failures of a
 * single task escalate to needs_human and the run continues
 * (skip-and-continue policy). Reuses the shared runLoop with empty
 * blockers so explicit task ordering becomes natural Linear-supplied order.
 */
async function executeRunLive(
    taskIds: string[],
    stepSettings: RunStepSettings,
): Promise<number> {
    const ctx = await prepareRunContext(stepSettings);
    if (!ctx.ok) return ctx.exitCode;

    const issueRefs: Map<string, Issue> = new Map();
    for (const id of taskIds) {
        try {
            const ref = await ctx.tracker.getIssue(id);
            if (ref.status !== "queued") {
                console.error(
                    `error: ${id} is in state '${ref.status}'; only 'queued' tasks can be run.`,
                );
                return 1;
            }
            issueRefs.set(id, ref);
        } catch (e) {
            console.error(
                `error: could not resolve ${id} from tracker: ${
                    (e as Error).message
                }`,
            );
            return 1;
        }
    }

    const runId = generateRunId();
    const tasks: Task[] = taskIds.map((id) => ({
        id,
        slug: deriveSlug(issueRefs.get(id)!),
        status: "queued",
        linear_blocked_by: [],
        files_to_modify: [],
        attempts: 0,
        last_exit_code: null,
        added_at: new Date().toISOString(),
        pr_number: null,
        container_id: null,
        last_error: null,
        overrides: taskOverridesFor(issueRefs.get(id)!),
    }));
    const run: ActiveRun = {
        run_id: runId,
        type: "tasks",
        linear_project_id: null,
        phase_branch: ctx.phaseBranch,
        started_at: new Date().toISOString(),
        ended_at: null,
        status: "running",
        tasks,
        pre_satisfied: [],
    };
    await writeActiveRun(run);

    console.log(
        `[run] ${runId} (${tasks.length} task${
            tasks.length === 1 ? "" : "s"
        }, phase=${ctx.phaseBranch})`,
    );

    const result = await runLoop({
        run,
        issueRefs,
        preSatisfied: new Set(),
        repoRoot: ctx.repoRoot,
        ghToken: ctx.ghToken,
        linearApiKey: ctx.linearApiKey,
        hostPortOffset: ctx.hostPortOffset,
        tracker: ctx.tracker,
        resolveStepRuntime: ctx.resolveStepRuntime,
        vcs: ctx.vcs,
    });

    return await finalizeRun({ run, result, projectId: null, tracker: ctx.tracker, issueRefs });
}

/**
 * End-to-end live runner for `dmn run-phase <project-id>`. Pulls
 * the project's issues from Linear, builds an immutable snapshot (skip
 * rules, cycle detection, files-to-modify parsing per issue), creates
 * orchestrator labels if missing, mass-flips Todo → Queued, applies the
 * `<labelPrefix>/in-phase-run` label, and runs the unified scheduler loop. On
 * completion, posts a Linear project update with stats and archives the
 * run. The snapshot is immutable: issues created mid-run within the same
 * project are NOT picked up.
 */
async function executePhaseRunLive(
    projectId: string,
    stepSettings: RunStepSettings,
): Promise<number> {
    const ctx = await prepareRunContext(stepSettings);
    if (!ctx.ok) return ctx.exitCode;

    let projectIssues;
    try {
        projectIssues = await ctx.tracker.listProjectIssues(projectId);
    } catch (e) {
        console.error(
            `error: could not fetch project ${projectId}: ${
                (e as Error).message
            }`,
        );
        return 1;
    }

    const built = buildSnapshot(projectIssues);
    if (!built.ok) {
        console.error(
            `error: dependency cycle detected in project; aborting: ${built.cycle}`,
        );
        return 1;
    }
    const snapshot: Snapshot = built.snapshot;
    for (const w of snapshot.warnings) console.error(`warning: ${w}`);

    if (snapshot.tasks.length === 0) {
        console.log(
            "no actionable issues in project; nothing to run.",
        );
        return 0;
    }

    // Build issueRefs directly from the tracker's listProjectIssues payload
    // — those Issue records already contain everything we need (id, title,
    // status, blockers, labels). Pre-POR-201 we re-fetched each task via
    // getIssueByIdentifier to grab the Linear-specific teamId for the
    // ensureLabels pre-creation step; addLabel now lazily creates the label
    // on first use, so the extra round-trip is no longer required.
    const issueRefs: Map<string, Issue> = new Map();
    for (const t of snapshot.tasks) {
        const fromList = projectIssues.find((i) => i.id === t.id);
        if (!fromList) {
            console.error(
                `error: ${t.id} present in snapshot but missing from tracker.listProjectIssues output (race condition?).`,
            );
            return 1;
        }
        issueRefs.set(t.id, fromList);
    }

    for (const t of snapshot.tasks) {
        const issue = issueRefs.get(t.id)!;
        // Pre-POR-201 this read "if Linear state == 'Todo' then flip to
        // 'Queued'". Canonical model: any "ready but not yet picked up"
        // issue lives in `needs_human` (the statusMap entry that captures
        // Linear's "Todo"). Flip those to `queued` so the rest of the loop
        // can use a single executable state.
        if (issue.status === "needs_human") {
            try {
                await ctx.tracker.transitionStatus(t.id, "queued");
                issue.status = "queued";
            } catch (e) {
                console.error(
                    `warning: could not flip ${t.id} to queued: ${
                        (e as Error).message
                    }`,
                );
            }
        }
        try {
            await ctx.tracker.addLabel(t.id, inPhaseRunLabel());
        } catch (e) {
            console.error(
                `warning: could not apply ${inPhaseRunLabel()} to ${t.id}: ${
                    (e as Error).message
                }`,
            );
        }
    }

    const runId = generateRunId();
    const tasks: Task[] = snapshot.tasks.map((s) => ({
        id: s.id,
        slug: deriveSlug(issueRefs.get(s.id)!),
        // in_review at snapshot time → only the review step needs to run
        status: s.originalState === "in_review" ? "needs_review" : "queued",
        linear_blocked_by: [...s.linear_blocked_by],
        files_to_modify: [...s.files_to_modify],
        attempts: 0,
        last_exit_code: null,
        added_at: new Date().toISOString(),
        pr_number: null,
        container_id: null,
        last_error: null,
        overrides: taskOverridesFor(issueRefs.get(s.id)!),
    }));
    const preSatisfiedArr = [...snapshot.preSatisfied];
    const run: ActiveRun = {
        run_id: runId,
        type: "phase",
        linear_project_id: projectId,
        phase_branch: ctx.phaseBranch,
        started_at: new Date().toISOString(),
        ended_at: null,
        status: "running",
        tasks,
        pre_satisfied: preSatisfiedArr,
    };
    await writeActiveRun(run);

    console.log(
        `[run-phase] ${runId} (${tasks.length} task${
            tasks.length === 1 ? "" : "s"
        }, phase=${ctx.phaseBranch}, project=${projectId})`,
    );

    const result = await runLoop({
        run,
        issueRefs,
        preSatisfied: new Set(preSatisfiedArr),
        repoRoot: ctx.repoRoot,
        ghToken: ctx.ghToken,
        linearApiKey: ctx.linearApiKey,
        hostPortOffset: ctx.hostPortOffset,
        tracker: ctx.tracker,
        resolveStepRuntime: ctx.resolveStepRuntime,
        vcs: ctx.vcs,
        projectId,
    });

    return await finalizeRun({
        run,
        result,
        projectId,
        tracker: ctx.tracker,
        issueRefs,
    });
}

// ─────────── shared run helpers ───────────

type RunContext = {
    ok: true;
    repoRoot: string;
    phaseBranch: string;
    ghToken: string;
    linearApiKey: string | undefined;
    /** Resolved DMN_HOST_PORT_OFFSET (0 when unset). Threaded into every
     *  spawned task so concurrent runs publish distinct host ports. */
    hostPortOffset: number;
    /** Issue-tracker provider built from DmnConfig.tracker + process env. */
    tracker: TrackerProvider;
    /** Resolves the Agent CLI executor + image for each workflow step. */
    resolveStepRuntime: StepRuntimeResolver;
    /** VCS provider (GitHub today; GitLab/Gitea later) for PR operations. */
    vcs: VcsProvider;
};

type RunContextErr = { ok: false; exitCode: number };

/**
 * Validate auth + repo state and check the single-concurrent-run lock.
 * Centralised so `run` and `run-phase` share the gating logic — a second
 * run-phase invocation while one is active produces the canonical
 * "active run in progress" error from one place.
 */
async function prepareRunContext(
    stepSettings: RunStepSettings,
): Promise<RunContext | RunContextErr> {
    const linearToken = resolveLinearToken();
    if (!linearToken) {
        console.error(
            "error: LINEAR_API_TOKEN (or LINEAR_API_KEY) env var is required for live runs.",
        );
        return { ok: false, exitCode: 1 };
    }
    const ghToken = await resolveGhToken();
    if (!ghToken) {
        console.error(
            "error: could not resolve GH_TOKEN. Set the env var or run `gh auth login`.",
        );
        return { ok: false, exitCode: 1 };
    }
    const claudeOauthToken = process.env.CLAUDE_CODE_OAUTH_TOKEN;
    const openaiApiKey = process.env.OPENAI_API_KEY;
    const codexAuth = await resolveCodexAuthFile(process.env);
    const executorType = getConfig().executor?.type ?? "claude-code";
    const maybeUsesClaude = executorType === "claude-code" ||
        stepSettings.implement.executor === "claude-code" ||
        stepSettings.review.executor === "claude-code";
    const maybeUsesCodex = executorType === "codex" ||
        stepSettings.implement.executor === "codex" ||
        stepSettings.review.executor === "codex";
    if (maybeUsesClaude && !claudeOauthToken) {
        console.error(
            "warning: CLAUDE_CODE_OAUTH_TOKEN not set; falling back to the host's ~/.claude.json (mounted read-only and copied into place by the runner entrypoint). Long runs may fail on token refresh.",
        );
    }
    if (maybeUsesCodex) {
        if (codexAuth.missingExplicitAuthFile) {
            const fallback = openaiApiKey
                ? "continuing with OPENAI_API_KEY fallback."
                : "run `codex login`, then export CODEX_AUTH_FILE=\"$HOME/.codex/auth.json\", or set OPENAI_API_KEY for API billing.";
            console.error(
                `warning: CODEX_AUTH_FILE points to a missing auth file (${codexAuth.missingExplicitAuthFile}); ${fallback}`,
            );
        }
        if (!codexAuth.authFile && !openaiApiKey) {
            console.error(
                "warning: no Codex auth source found; run `codex login`, export CODEX_AUTH_FILE=\"$HOME/.codex/auth.json\", or set OPENAI_API_KEY for API billing.",
            );
        }
    }
    const linearApiKey = process.env.LINEAR_API_KEY ?? process.env.LINEAR_API_TOKEN;

    // Resolve the host-port offset up front so a malformed value fails the
    // run before any disk/tracker work happens.
    let hostPortOffset: number;
    try {
        hostPortOffset = resolveHostPortOffset();
    } catch (e) {
        console.error(`error: ${(e as Error).message}`);
        return { ok: false, exitCode: 1 };
    }

    const existing = await readActiveRun();
    if (existing && existing.status === "running") {
        console.error(
            `error: active run in progress (run_id=${existing.run_id}). Use \`dmn status\` for details, \`dmn halt\` to drain, or wait for completion.`,
        );
        return { ok: false, exitCode: 1 };
    }

    const repoRoot = process.cwd();
    const phaseBranch = await detectPhaseBranch(repoRoot);
    if (!phaseBranch) {
        console.error(
            "error: could not resolve base branch from dmn.config.ts. Aborting.",
        );
        return { ok: false, exitCode: 1 };
    }

    const executorEnv: ExecutorEnv = {
        claudeOauthToken,
        claudeConfigFile: DEFAULT_CLAUDE_CONFIG_FILE,
        openaiApiKey,
        codexAuthFile: codexAuth.authFile,
    };
    const resolveStepRuntime = createStepRuntimeResolver(
        getConfig(),
        executorEnv,
        stepSettings,
    );
    const vcs = createVcsProvider(getConfig().vcs ?? { type: "github" }, { cwd: repoRoot });
    const tracker = loadTracker(getConfig(), { apiKey: linearToken });

    return {
        ok: true,
        repoRoot,
        phaseBranch,
        ghToken,
        linearApiKey,
        hostPortOffset,
        tracker,
        resolveStepRuntime,
        vcs,
    };
}

type RunLoopArgs = {
    run: ActiveRun;
    issueRefs: Map<string, Issue>;
    preSatisfied: Set<string>;
    repoRoot: string;
    ghToken: string;
    linearApiKey: string | undefined;
    /** Resolved host-port offset, applied to every spawned implement task. */
    hostPortOffset: number;
    tracker: TrackerProvider;
    /** Resolves the Agent CLI executor + image for each workflow step. */
    resolveStepRuntime: StepRuntimeResolver;
    /** VCS provider built once per run from the resolved DmnConfig + env. */
    vcs: VcsProvider;
    /** When set, the run loop re-checks the tracker project after each done task
     *  and adds any newly queued issues (dynamically spawned by agents). */
    projectId?: string;
};

type RunLoopResult = {
    halted: boolean;
};

/**
 * Schedule-and-execute loop shared by `run` and `run-phase`. Picks the
 * next runnable task with `pickNext`, executes it, persists state, and
 * checks for an external halt (operator ran `dmn halt`). Loops
 * until the queue drains or halt is observed.
 *
 * The check happens **before** scheduling each task so a halt issued mid-
 * run never spawns a new container; the in-flight task (if any) finishes
 * naturally because halt does not kill containers.
 */
async function runLoop(args: RunLoopArgs): Promise<RunLoopResult> {
    const { run, issueRefs, preSatisfied, tracker } = args;
    while (true) {
        if (await detectExternalHalt(run.run_id)) {
            console.log(
                `[run] halt observed; draining (no new tasks will spawn).`,
            );
            return { halted: true };
        }
        const next = pickNext(run.tasks, preSatisfied);
        if (next === null) return { halted: false };
        const issue = issueRefs.get(next.id);
        if (!issue) {
            console.error(
                `[${next.id}] no issue record in memory; marking needs_human and continuing.`,
            );
            next.status = "needs_human";
            next.last_error = "missing issue record at scheduling time";
            await writeActiveRun(run);
            continue;
        }
        const result = await executeTask({
            task: next,
            issue,
            run,
            repoRoot: args.repoRoot,
            ghToken: args.ghToken,
            linearApiKey: args.linearApiKey,
            hostPortOffset: args.hostPortOffset,
            tracker,
            resolveStepRuntime: args.resolveStepRuntime,
            vcs: args.vcs,
        });
        if (result.result === "done") {
            next.status = "done";
            await writeActiveRun(run);
            // After each successful task, re-check the tracker for tasks
            // dynamically spawned by agents (e.g., an implement agent creates
            // a new issue mid-run). Also refreshes blockers on existing queued
            // tasks so new blocking relationships (e.g., task 3.5 now blocks
            // task 4) take effect.
            if (args.projectId) {
                await discoverDynamicTasks({
                    run,
                    preSatisfied,
                    projectId: args.projectId,
                    tracker,
                    issueRefs,
                });
            }
        } else {
            next.status = "needs_human";
            if (result.failure.kind !== "killed") {
                await escalateNeedsHuman({
                    task: next,
                    issue,
                    tracker,
                    failure: result.failure,
                });
            }
            await writeActiveRun(run);
        }
    }
}

/**
 * Re-fetch the tracker project after a task completes and reconcile any newly
 * queued issues into the active run. Agents may create new issues during
 * implementation (e.g., task 3 spawns task 3.5). This function:
 *   1. Adds new `queued` issues to run.tasks (they may block or be blocked by
 *      existing tasks).
 *   2. Refreshes linear_blocked_by for all existing queued tasks (so a newly
 *      created blocker relationship is visible to the scheduler immediately).
 *   3. Adds newly `done` / `canceled` issues to preSatisfied.
 */
async function discoverDynamicTasks(args: {
    run: ActiveRun;
    preSatisfied: Set<string>;
    projectId: string;
    tracker: TrackerProvider;
    issueRefs: Map<string, Issue>;
}): Promise<void> {
    const { run, preSatisfied, projectId, tracker, issueRefs } = args;
    let freshIssues: Issue[];
    try {
        freshIssues = await tracker.listProjectIssues(projectId);
    } catch (e) {
        console.error(`[run] dynamic-task refresh failed: ${(e as Error).message}; continuing`);
        return;
    }

    const existingIds = new Set(run.tasks.map((t) => t.id));
    let discovered = 0;

    for (const issue of freshIssues) {
        // Add newly done or canceled issues to preSatisfied — both are terminal
        // canonical states that will never produce work, so they satisfy blockers.
        if ((issue.status === "done" || issue.status === "canceled") && !preSatisfied.has(issue.id) && !existingIds.has(issue.id)) {
            preSatisfied.add(issue.id);
        }

        // Refresh blockers for tasks still in the queue — picks up new blocking
        // relationships created by agents during the run.
        const existing = run.tasks.find((t) => t.id === issue.id);
        if (existing && (existing.status === "queued" || existing.status === "needs_review")) {
            existing.linear_blocked_by = [...issue.blockers];
        }

        // Add brand-new queued tasks (dynamically spawned by an agent).
        if (
            issue.status === "queued" &&
            !existingIds.has(issue.id) &&
            !preSatisfied.has(issue.id)
        ) {
            issueRefs.set(issue.id, issue);
            run.tasks.push({
                id: issue.id,
                slug: deriveSlug(issue),
                status: "queued",
                linear_blocked_by: [...issue.blockers],
                files_to_modify: extractFilesToModify(issue.description),
                attempts: 0,
                last_exit_code: null,
                added_at: new Date().toISOString(),
                pr_number: null,
                container_id: null,
                last_error: null,
                overrides: taskOverridesFor(issue),
            });
            existingIds.add(issue.id);
            discovered++;
            console.log(`[run] discovered dynamically spawned task: ${issue.id} "${issue.title}"`);
        }
    }

    if (discovered > 0) {
        await writeActiveRun(run);
    }
}

/**
 * Read active-run.json and return true when an external halt request has
 * been recorded (status flipped to "halted"). When detected, the in-memory
 * run record is updated so the caller's subsequent finalizeRun writes the
 * halted state to disk.
 */
async function detectExternalHalt(runId: string): Promise<boolean> {
    const persisted = await readActiveRun();
    if (!persisted) return false;
    if (persisted.run_id !== runId) return false;
    return persisted.status === "halted";
}

type FinalizeArgs = {
    run: ActiveRun;
    result: RunLoopResult;
    projectId: string | null;
    tracker: TrackerProvider;
    issueRefs: Map<string, Issue>;
};

/**
 * Phase-completion / run-completion handler. Decides the final status,
 * removes the in-phase-run label from each issue (if applicable), posts
 * a Linear project update with stats (run-phase only), archives
 * active-run.json into ~/.dmn/<projectName>/runs/<run-id>.json, and emits the
 * macOS notification. Idempotent on the disk side — finalizeRun only ever
 * runs once per orchestrator process invocation.
 */
async function finalizeRun(args: FinalizeArgs): Promise<number> {
    const { run, result, projectId, tracker, issueRefs } = args;
    run.ended_at = new Date().toISOString();
    const doneCount = run.tasks.filter((t) => t.status === "done").length;
    const failedCount = run.tasks.filter(
        (t) => t.status === "needs_human" || t.status === "failed",
    ).length;
    const queuedCount = run.tasks.filter((t) => t.status === "queued").length;
    if (result.halted) {
        run.status = "halted";
    } else if (failedCount > 0 || queuedCount > 0) {
        run.status = "complete-with-failures";
    } else {
        run.status = "complete";
    }

    if (projectId !== null) {
        for (const t of run.tasks) {
            const issue = issueRefs.get(t.id);
            if (!issue) continue;
            try {
                await tracker.removeLabel(issue.id, inPhaseRunLabel());
            } catch (e) {
                console.error(
                    `warning: could not remove ${inPhaseRunLabel()} from ${t.id}: ${
                        (e as Error).message
                    }`,
                );
            }
        }
        // postProjectUpdate is a Linear-specific concept; the TrackerProvider
        // interface doesn't surface it. Narrow on the discriminant and skip
        // for trackers that don't support it. Future providers (local/Jira/
        // …) can grow their own equivalent without breaking this seam.
        if (tracker instanceof LinearTrackerProvider) {
            try {
                await tracker.postProjectUpdate(
                    projectId,
                    formatPhaseUpdateBody(run, doneCount, failedCount, queuedCount),
                );
            } catch (e) {
                console.error(
                    `warning: could not post tracker project update: ${
                        (e as Error).message
                    }`,
                );
            }
        }
    }

    await writeActiveRun(run);
    const archivePath = await archiveRun(run);
    console.log(`[run] archived → ${archivePath}`);

    // Phase completion summary — printed for every run, most useful for phase runs.
    const statusEmoji = (t: Task) => {
        if (t.status === "done") return "✓";
        if (t.status === "needs_human" || t.status === "failed") return "✗";
        return "○";
    };
    console.log("\n─────────────────────────────────────────────");
    console.log(`  Phase complete: ${run.phase_branch}`);
    console.log(`  Run:            ${run.run_id}`);
    console.log(`  Result:         ${run.status}`);
    console.log("  Tasks:");
    for (const t of run.tasks) {
        const title = issueRefs.get(t.id)?.title ?? t.id;
        console.log(`    ${statusEmoji(t)} ${t.id}: ${title} [${t.status}]`);
    }
    console.log("─────────────────────────────────────────────\n");

    const notifTitle = result.halted
        ? "dmn run halted"
        : projectId !== null
        ? failedCount > 0 || queuedCount > 0
            ? "dmn phase finished with failures"
            : "dmn phase complete"
        : failedCount > 0 || queuedCount > 0
        ? "dmn run finished with failures"
        : "dmn run complete";
    await notify({
        title: notifTitle,
        message: `${doneCount}/${run.tasks.length} tasks done`,
    });

    if (result.halted) return 2;
    if (failedCount > 0 || queuedCount > 0) return 2;
    return 0;
}

function formatPhaseUpdateBody(
    run: ActiveRun,
    doneCount: number,
    failedCount: number,
    queuedCount: number,
): string {
    const lines: string[] = [];
    lines.push(`**dmn run \`${run.run_id}\` finished.**`);
    lines.push("");
    lines.push(`- Status: \`${run.status}\``);
    lines.push(`- Phase branch: \`${run.phase_branch}\``);
    lines.push(`- Started: ${run.started_at}`);
    lines.push(`- Ended: ${run.ended_at}`);
    lines.push(
        `- Tasks: ${doneCount} done · ${failedCount} needs-human · ${queuedCount} unstarted (of ${run.tasks.length})`,
    );
    if (failedCount > 0) {
        lines.push("");
        lines.push("Tasks needing human attention:");
        for (const t of run.tasks) {
            if (t.status !== "needs_human" && t.status !== "failed") continue;
            lines.push(
                `- \`${t.id}\` — ${t.last_error?.split("\n")[0] ?? "no error captured"}`,
            );
        }
    }
    lines.push("");
    lines.push(
        "Run `/phase-review` when you're ready to open the phase → main PR.",
    );
    return lines.join("\n");
}

type ExecuteTaskArgs = {
    task: Task;
    issue: Issue;
    run: ActiveRun;
    repoRoot: string;
    ghToken: string;
    linearApiKey: string | undefined;
    /** Host-port offset applied to the spawned implement container's
     *  published dev-server ports. 0 → unchanged. */
    hostPortOffset: number;
    tracker: TrackerProvider;
    /** Resolve the Agent CLI executor + Docker image for each workflow step. */
    resolveStepRuntime: StepRuntimeResolver;
    /** VCS provider (GitHub today) for PR discovery / open / review operations. */
    vcs: VcsProvider;
};

type TaskFailure =
    | { kind: "strikes"; strikes: number; step?: string }
    | {
        kind: "transient";
        transientRetries: number;
        strikes: number;
        step?: string;
    }
    | { kind: "revisions"; step: string; max: number }
    | { kind: "killed" };

type TaskResult =
    | { result: "done" }
    | { result: "needs_human"; failure: TaskFailure };

/**
 * Execute one task by running the configured workflow (default
 * `implement-review`). Returns `{ result: "done" }` on success (workflow
 * finished, PR merged, Linear status Done) or `{ result: "needs_human",
 * failure }` when any step exhausts its retry budget, the revision loop
 * exhausts `max_revisions`, or the operator issues `dmn kill <task-id>`
 * mid-run. The discriminated `failure` lets the caller surface the actual
 * exit reason to the human instead of conflating them.
 *
 * Worktree lifecycle: one worktree is set up before executeWorkflow runs
 * and is reused across all per-step retries. Revisions explicitly reuse
 * the same worktree (the implement agent amends in place); other retries
 * also reuse it (the agents inspect git state and reason about whatever
 * they find). This is the deliberate v1 semantics — if a step-strike
 * needs a fresh worktree, the agent itself can `git reset --hard`.
 *
 * External-kill detection: the kill CLI mutates the task's persisted
 * status to `needs_human` and `docker kill`s the container. The workflow
 * executor polls this via the injected `externalKill` hook before every
 * step and retry, returning immediately on detection — this prevents the
 * strike/transient machinery from converting an operator kill into a
 * 3-strike escalation.
 */
async function executeTask(args: ExecuteTaskArgs): Promise<TaskResult> {
    const { task, issue, run, tracker } = args;
    // Capture before overwriting — "needs_review" means the issue was already
    // in_review at snapshot time: implement is done, only review needs to run.
    const skipImplement = task.status === "needs_review";
    task.status = "in_progress";
    await writeActiveRun(run);
    try {
        await tracker.transitionStatus(issue.id, "in_progress");
    } catch (e) {
        console.error(
            `[${task.id}] warning: could not flip tracker status to in_progress: ${
                (e as Error).message
            }`,
        );
    }

    const slug = task.slug;
    const worktreeDir = join(args.repoRoot, ".worktrees", slug);

    // Set up the worktree once for the entire workflow. Re-create it idempotently:
    // a prior crashed attempt may have left the directory in place.
    try {
        await removeWorktree({ repoRoot: args.repoRoot, slug });
    } catch { /* worktree may not exist */ }
    try {
        await addWorktree({
            repoRoot: args.repoRoot,
            slug,
            phaseBranch: run.phase_branch,
        });
    } catch (e) {
        task.last_error = `git worktree add failed: ${(e as Error).message}`;
        return {
            result: "needs_human",
            failure: { kind: "transient", transientRetries: 1, strikes: 0 },
        };
    }

    // Load the workflow definition. Failure here is fatal for the task —
    // we have nothing to execute. Reported as a single-strike failure so
    // the needs-human escalation surfaces the parse error to the operator.
    let workflow;
    try {
        workflow = await loadWorkflow(DEFAULT_WORKFLOW_NAME, args.repoRoot);
    } catch (e) {
        task.last_error = `failed to load workflow '${DEFAULT_WORKFLOW_NAME}': ${
            (e as Error).message
        }`;
        return { result: "needs_human", failure: { kind: "strikes", strikes: 1 } };
    }

    const discoverPrWithRetry = async (): Promise<number | null> => {
        let pr: number | null = null;
        for (let attempt = 0; attempt < PR_DISCOVERY_ATTEMPTS; attempt++) {
            pr = await discoverPrNumber(args.vcs, slug, { linearId: task.id });
            if (pr !== null) return pr;
            if (attempt < PR_DISCOVERY_ATTEMPTS - 1) {
                const ms = 30_000 * Math.pow(2, attempt);
                console.log(
                    `[${task.id}] PR not found after implement ok; waiting ${
                        Math.round(ms / 1000)
                    }s before rediscovery attempt ${attempt + 2}/${PR_DISCOVERY_ATTEMPTS} (possible rate-limit)`,
                );
                await sleep(ms);
            }
        }
        return null;
    };

    // Translate task.status === "needs_review" into "skip ahead to the first
    // review-like step". The review step consumes pr_number — discover it now.
    let startStepIndex = 0;
    const initialOutputs: WorkflowOutputs = {};
    if (skipImplement) {
        const reviewIdx = workflow.steps.findIndex(
            (s) => s.success_criteria === "review_verdict_approved",
        );
        if (reviewIdx >= 0) {
            startStepIndex = reviewIdx;
            let pr: number | null = task.pr_number;
            if (pr === null) {
                // Reuse the same retry helper the workflow loop uses so a
                // single rate-limit blip on a "needs_review at snapshot
                // time" task doesn't escalate straight to needs_human.
                pr = await discoverPrWithRetry();
                if (pr === null) {
                    task.last_error =
                        "could not discover PR for review-only task (needs_review at snapshot time)";
                    return {
                        result: "needs_human",
                        failure: { kind: "transient", transientRetries: 1, strikes: 0 },
                    };
                }
                task.pr_number = pr;
                await writeActiveRun(run);
            }
            initialOutputs.pr_number = pr;
        }
    }

    const runStep: StepRunner = async ({ step, inputs, revision, strike }) => {
        const taskType = taskTypeForCriteria(step.success_criteria);
        if (revision > 0 && taskType === "implement") {
            // Clear the stale verdict file so the implement agent doesn't read
            // the prior round's "changes_needed" and short-circuit weirdly.
            try {
                await fs.unlink(join(worktreeDir, verdictFilename()));
            } catch { /* absent is fine */ }
            console.log(
                `[${task.id}] revision ${revision}: re-running '${step.name}' on existing worktree`,
            );
        } else if (strike > 0) {
            console.log(
                `[${task.id}] retry: strike ${strike} on '${step.name}'`,
            );
        }
        const log = await logPath({
            runId: run.run_id,
            taskId: task.id,
            taskType,
        });
        console.log(
            `[${task.id}] spawn ${step.name}${
                inputs.prNumber !== undefined ? ` PR=${inputs.prNumber}` : ""
            } → ${log}`,
        );
        let runtime: StepRuntime;
        try {
            runtime = args.resolveStepRuntime(step, taskType, task.overrides);
        } catch (e) {
            return {
                outcome: "failed",
                verdict: null,
                error: (e as Error).message,
            };
        }
        const containerName = `dmn-${task.id}-${step.name}-${Date.now()}`;
        task.container_id = containerName;
        await writeActiveRun(run);
        const config = getConfig();
        const skills = await resolveStepSkills(step.skills, {
            GH_TOKEN: args.ghToken,
            LINEAR_API_KEY: args.linearApiKey,
        }, args.repoRoot, task.id, step.name);
        const { exitCode } = await spawnContainer(
            runtime.executor,
            {
                image: runtime.image,
                taskType,
                linearId: taskType === "implement" ? inputs.linearId : undefined,
                prNumber: inputs.prNumber,
                ghToken: args.ghToken,
                linearApiKey: args.linearApiKey,
                bunCacheDir: DEFAULT_BUN_CACHE_DIR,
                worktreeDir,
                repoRoot: args.repoRoot,
                containerName,
                devServers: config.devServers,
                publishDevPort: taskType === "implement" &&
                    config.devServers.length === 0,
                hostPortOffset: args.hostPortOffset,
                statusFile: statusFilename(),
                verdictFile: verdictFilename(),
                skills,
            },
            { logFile: log },
        );
        task.container_id = null;
        const result = await runtime.executor.parseStatus({
            worktreeDir,
            statusFile: statusFilename(),
            verdictFile: verdictFilename(),
            exitCode,
            taskType,
        });
        return {
            outcome: result.outcome,
            verdict: result.verdict,
            error: result.error ??
                (result.outcome !== "ok"
                    ? `${step.name} container exited ${exitCode} with no status file`
                    : undefined),
        };
    };

    const result = await executeWorkflow({
        workflow,
        linearId: task.id,
        startStepIndex,
        initialOutputs,
        deps: {
            runStep,
            discoverPr: discoverPrWithRetry,
            sleep,
            externalKill: () => detectExternalKill(task),
            onOutputs: async (outputs) => {
                if (typeof outputs.pr_number === "number") {
                    task.pr_number = outputs.pr_number;
                    await writeActiveRun(run);
                }
            },
            onStrike: async () => {
                // Each step strike bumps the task-level attempts counter so
                // `dmn status` reflects how many persistent failures the
                // orchestrator has accumulated across the workflow.
                task.attempts++;
                await writeActiveRun(run);
            },
            transientBaseBackoffMs: TRANSIENT_BASE_BACKOFF_MS,
        },
    });

    if (result.result === "ok") return { result: "done" };

    if (result.lastError) task.last_error = result.lastError;
    return {
        result: "needs_human",
        failure: workflowFailureToTaskFailure(result.failure),
    };
}

/**
 * Resolve a workflow step's declared skill names into full Skill records
 * and drop any whose `env_required` deps are missing from `availableEnv`.
 * Each dropped skill is logged so an operator notices a misconfigured
 * environment (e.g., `LINEAR_API_KEY` not set) instead of silently
 * losing MCP coverage at runtime.
 *
 * `repoRoot` is forwarded to the skills loader so a project-local
 * `.dmn/skills/` override of a bundled skill takes precedence. Loading
 * errors (missing file, validation error) surface as thrown exceptions —
 * the workflow executor's retry machinery will classify them as a step
 * strike, which is the right behavior for a misconfigured workflow.
 */
async function resolveStepSkills(
    skillNames: string[],
    availableEnv: Record<string, string | undefined>,
    repoRoot: string,
    taskId: string,
    stepName: string,
): Promise<Skill[]> {
    if (skillNames.length === 0) return [];
    const all = await loadSkills(skillNames, repoRoot);
    const { kept, dropped } = filterSkillsByEnv(all, availableEnv);
    for (const d of dropped) {
        console.warn(
            `[${taskId}] skipping skill '${d.skill.name}' on step '${stepName}': missing env [${d.missing.join(", ")}]`,
        );
    }
    return kept;
}

function workflowFailureToTaskFailure(f: WorkflowFailure): TaskFailure {
    if (f.kind === "killed") return { kind: "killed" };
    if (f.kind === "strikes") return { kind: "strikes", strikes: f.strikes, step: f.step };
    if (f.kind === "transient") {
        return {
            kind: "transient",
            transientRetries: f.transientRetries,
            strikes: f.strikes,
            step: f.step,
        };
    }
    return { kind: "revisions", step: f.step, max: f.max };
}

/**
 * Re-read active-run.json and decide whether the operator killed this
 * task while we were running. Mutates the in-memory task to mirror the
 * persisted state so the caller's subsequent state writes don't clobber
 * the operator's intent.
 */
async function detectExternalKill(task: Task): Promise<boolean> {
    const persisted = await readActiveRun();
    if (!persisted) return false;
    const ext = persisted.tasks.find((t) => t.id === task.id);
    if (!ext) return false;
    if (ext.status === "needs_human") {
        task.status = "needs_human";
        if (ext.last_error) task.last_error = ext.last_error;
        return true;
    }
    return false;
}

async function escalateNeedsHuman(
    args: {
        task: Task;
        issue: Issue;
        tracker: TrackerProvider;
        // Operator-initiated kills are handled by the runLoop directly —
        // they're not "failures" the orchestrator needs to escalate on the
        // operator's behalf. Narrowing the type here makes that contract
        // load-bearing instead of a comment elsewhere.
        failure: Exclude<TaskFailure, { kind: "killed" }>;
    },
): Promise<void> {
    const { task, issue, tracker, failure } = args;
    const stepSuffix = "step" in failure && failure.step ? ` on step '${failure.step}'` : "";
    const reasonLine = failure.kind === "strikes"
        ? `after ${failure.strikes} persistent failures${stepSuffix} (strike limit)`
        : failure.kind === "transient"
        ? `after ${failure.transientRetries} consecutive transient failures${stepSuffix} (transient-retry limit; ${failure.strikes} prior strike${
            failure.strikes === 1 ? "" : "s"
        })`
        : `after ${failure.max} consecutive review-changes requests on step '${failure.step}' (revision limit)`;
    const errorBody = `dmn gave up on ${task.id} ${reasonLine}.\n\n` +
        `Last error:\n${task.last_error ?? "(no error captured)"}\n\n` +
        `Inspect logs in \`${getDefaultLogsRoot()}/\` and the worktree at \`.worktrees/${task.slug}\`. ` +
        `Once fixed, flip the issue back to queued and re-run \`dmn run ${task.id}\`.`;
    try {
        await tracker.transitionStatus(issue.id, "needs_human");
    } catch (e) {
        console.error(
            `[${task.id}] warning: failed to flip tracker status to needs_human: ${
                (e as Error).message
            }`,
        );
    }
    try {
        await tracker.addLabel(issue.id, needsHumanLabel());
    } catch (e) {
        console.error(
            `[${task.id}] warning: failed to apply ${needsHumanLabel()} label: ${
                (e as Error).message
            }`,
        );
    }
    try {
        await tracker.postComment(issue.id, errorBody);
    } catch (e) {
        console.error(
            `[${task.id}] warning: failed to post tracker comment: ${
                (e as Error).message
            }`,
        );
    }
    await notify({
        title: `dmn: ${task.id} needs human attention`,
        message: task.last_error?.slice(0, 200) ??
            (failure.kind === "strikes"
                ? `${failure.strikes}-strike limit hit${stepSuffix}`
                : failure.kind === "transient"
                ? `${failure.transientRetries} consecutive transient failures${stepSuffix}`
                : `${failure.max} review-changes requests on step '${failure.step}'`),
        sound: "Basso",
    });
    console.error(`[${task.id}] escalated to needs_human.`);
}

// ─────────── helpers ───────────

function resolveLinearToken(): string | undefined {
    return process.env.LINEAR_API_TOKEN ?? process.env.LINEAR_API_KEY;
}

async function resolveGhToken(): Promise<string | null> {
    if (process.env.GH_TOKEN) return process.env.GH_TOKEN;
    const proc = Bun.spawn(["gh", "auth", "token"], {
        stdout: "pipe",
        stderr: "ignore",
    });
    const out = (await new Response(proc.stdout).text()).trim();
    const code = await proc.exited;
    if (code !== 0 || !out) return null;
    return out;
}

async function detectPhaseBranch(repoRoot: string): Promise<string | null> {
    const baseBranch = getConfig().baseBranch;
    if (baseBranch.source === "literal") {
        return baseBranch.value;
    }
    // claude-md-phase-branch: read PHASE_BRANCH=… from CLAUDE.md, with an
    // env-var override for emergency redirects.
    if (process.env.PHASE_BRANCH) return process.env.PHASE_BRANCH;
    try {
        const md = await fs.readFile(join(repoRoot, "CLAUDE.md"), "utf-8");
        const m = md.match(/PHASE_BRANCH=([A-Za-z0-9._/-]+)/);
        return m ? m[1] : null;
    } catch {
        return null;
    }
}

function generateRunId(): string {
    const d = new Date();
    const pad = (n: number) => String(n).padStart(2, "0");
    return `run-${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}-${pad(d.getUTCHours())}-${pad(d.getUTCMinutes())}`;
}

/**
 * Parse an issue's per-task executor overrides from its labels and surface any
 * malformed-label warnings on stderr (prefixed with the issue id). Returns
 * `undefined` when the issue carries no override labels, so the resulting
 * `Task.overrides` stays unset. Shared by every Task-construction site.
 */
export function taskOverridesFor(issue: Issue): TaskOverrides | undefined {
    const parsed = parseTaskOverrides(issue.labels, getConfig().labelPrefix);
    for (const w of parsed.warnings) {
        console.error(`warning: ${issue.id}: ${w}`);
    }
    return parsed.overrides;
}

function deriveSlug(issue: Issue): string {
    // Naming convention: `<id-lc>-<short-desc>`. Strip non-alphanumerics
    // from the title, lower-case, and cap length so the resulting branch
    // name is git/docker-safe.
    const titleSlug = issue.title
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "-")
        .replace(/^-+|-+$/g, "")
        .split("-")
        .slice(0, 6)
        .join("-");
    return `${issue.id.toLowerCase()}-${titleSlug}`;
}

function sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

async function lint(argv: Argv): Promise<number> {
    const target = argv.positional[0];
    if (!target) {
        console.error("error: lint requires an issue id or markdown file path");
        console.error("usage: dmn lint <task-id-or-path>");
        return 1;
    }
    let body: string;
    let label: string;
    if (isIssueId(target)) {
        try {
            body = await fetchLinearIssueBody(target);
        } catch (e) {
            console.error(`error: ${(e as Error).message}`);
            return 1;
        }
        label = target;
    } else {
        try {
            body = await fs.readFile(target, "utf-8");
        } catch (e) {
            console.error(
                `error: cannot read ${target}: ${(e as Error).message}`,
            );
            return 1;
        }
        label = target;
    }
    const report = await lintIssue(body, { fileExists: fileExistsInRepo });
    console.log(formatLintReport(report, label));
    return report.ok ? 0 : 1;
}

async function validatePhasePlanCmd(argv: Argv): Promise<number> {
    const path = argv.positional[0];
    if (!path) {
        console.error(
            "error: validate-phase-plan requires a path to a JSON plan file",
        );
        console.error("usage: dmn validate-phase-plan <plan-path>");
        return 1;
    }
    let raw: string;
    try {
        raw = await fs.readFile(path, "utf-8");
    } catch (e) {
        console.error(
            `error: cannot read ${path}: ${(e as Error).message}`,
        );
        return 1;
    }
    const fetcher: ((id: string) => Promise<string | null>) | undefined =
        resolveLinearToken()
            ? async (id: string) => {
                try {
                    return await fetchLinearIssueBody(id);
                } catch {
                    return null;
                }
            }
            : undefined;
    if (!fetcher) {
        console.error(
            "warning: LINEAR_API_TOKEN / LINEAR_API_KEY not set; skipping per-task lint and files-to-modify match.",
        );
    }
    const report = await validatePhasePlan(raw, {
        fetchIssueBody: fetcher,
        fileExists: fileExistsInRepo,
    });
    console.log(formatValidationReport(report, path));
    return report.ok ? 0 : 1;
}

/**
 * `dmn status` — read active-run.json and render a per-task
 * progress table. Operates by reading on-disk state, not in-memory state,
 * so it works correctly across orchestrator process restarts mid-run
 * (operator can `Ctrl-C` the orchestrator, re-run `status`, see where
 * things landed).
 */
async function status(_argv: Argv): Promise<number> {
    // Echo the active slot (from DMN_RUN_SLOT) so an operator running several
    // concurrent slots can see which one this terminal is reading.
    const slot = resolveRunSlot();
    const run = await readActiveRun();
    if (run === null) {
        if (slot) console.log(`slot:          ${slot}`);
        console.log("no active run");
        return 0;
    }
    const counts: Record<string, number> = {};
    for (const t of run.tasks) {
        counts[t.status] = (counts[t.status] ?? 0) + 1;
    }
    if (slot) console.log(`slot:          ${slot}`);
    console.log(`run_id:        ${run.run_id}`);
    console.log(`type:          ${run.type}`);
    console.log(`phase_branch:  ${run.phase_branch}`);
    if (run.linear_project_id) {
        console.log(`project_id:    ${run.linear_project_id}`);
    }
    console.log(`status:        ${run.status}`);
    console.log(`started_at:    ${run.started_at}`);
    if (run.ended_at) console.log(`ended_at:      ${run.ended_at}`);
    console.log(`tasks:         ${run.tasks.length}`);
    for (const [k, v] of Object.entries(counts)) {
        console.log(`  ${k.padEnd(13)}${v}`);
    }
    if (run.tasks.length > 0) {
        console.log("");
        console.log(
            `${"id".padEnd(10)}${"status".padEnd(14)}${"attempts".padEnd(10)}${"PR".padEnd(8)}blocked_by`,
        );
        for (const t of run.tasks) {
            const blockedBy = t.linear_blocked_by.length === 0
                ? "—"
                : t.linear_blocked_by.join(",");
            const pr = t.pr_number === null ? "—" : `#${t.pr_number}`;
            console.log(
                `${t.id.padEnd(10)}${t.status.padEnd(14)}${
                    String(t.attempts).padEnd(10)
                }${pr.padEnd(8)}${blockedBy}`,
            );
        }
    }
    return 0;
}

/**
 * `dmn halt` — graceful drain. Atomically flips the active-run
 * status to `halted` so the orchestrator's runLoop stops scheduling new
 * tasks at the next iteration. The currently-spawned container is NOT
 * killed; its task finishes naturally. After the in-flight task completes,
 * runLoop returns and finalizeRun archives the run.
 *
 * Failure modes: if no active run exists, the command no-ops successfully.
 * If the active run is already in a terminal state (complete / halted /
 * crashed), halt is also a no-op — that's the desired idempotency.
 */
async function halt(_argv: Argv): Promise<number> {
    const run = await readActiveRun();
    if (run === null) {
        console.log("no active run to halt");
        return 0;
    }
    if (run.status !== "running") {
        console.log(`run ${run.run_id} is already in status '${run.status}'`);
        return 0;
    }
    run.status = "halted";
    await writeActiveRun(run);
    console.log(
        `halt requested for run ${run.run_id}. The current task will finish; no new tasks will spawn.`,
    );
    return 0;
}

/**
 * `dmn kill <task-id>` — terminate one in-flight container and
 * mark the matching task `needs_human` so the orchestrator's executeTask
 * loop bails out instead of treating the docker-kill as a transient
 * retryable failure. Re-uses the same external-detection mechanism as
 * halt: writes to active-run.json, the running orchestrator picks up the
 * change after the spawn returns.
 *
 * The order of operations matters: write the persisted state FIRST, then
 * docker kill. If we did it in the other order, the orchestrator would
 * see the SIGKILL exit, classify as transient, and start the next retry
 * cycle before our state write landed.
 */
async function killTask(argv: Argv): Promise<number> {
    const taskId = argv.positional[0];
    if (!taskId) {
        console.error("error: kill requires a task id");
        console.error("usage: dmn kill <task-id>");
        return 1;
    }
    const run = await readActiveRun();
    if (run === null) {
        console.error("error: no active run");
        return 1;
    }
    const task = run.tasks.find((t) => t.id === taskId);
    if (!task) {
        console.error(
            `error: task ${taskId} not found in active run ${run.run_id}`,
        );
        return 1;
    }
    if (task.status !== "in_progress") {
        console.error(
            `error: task ${taskId} is not in_progress (current status: '${task.status}'); refusing to kill.`,
        );
        return 1;
    }
    const containerId = task.container_id;
    task.status = "needs_human";
    task.last_error = `killed by operator at ${new Date().toISOString()}`;
    await writeActiveRun(run);
    if (containerId) {
        const proc = Bun.spawn(["docker", "kill", containerId], {
            stdout: "ignore",
            stderr: "pipe",
        });
        const code = await proc.exited;
        if (code !== 0) {
            const stderr = await new Response(proc.stderr).text();
            console.error(
                `warning: docker kill ${containerId} exited ${code}: ${stderr.trim()}`,
            );
        } else {
            console.log(
                `killed container ${containerId} for task ${taskId}; marked needs_human.`,
            );
        }
    } else {
        console.log(
            `task ${taskId} marked needs_human (no container_id recorded — orchestrator may not have spawned yet).`,
        );
    }
    return 0;
}

/**
 * `dmn logs <task-id>` — tail the most-recent log for a task.
 * Logs live in `~/.dmn/<projectName>/logs/<run-id>/<task-id>-<task-type>-<ts>.log`
 * (see notifier.ts:logPath). One task can have multiple log files (separate
 * implement and review containers, plus retries on each); we tail the
 * lexicographically-latest match across all run directories so a stale
 * orchestrator process can be inspected without knowing which run-id ran
 * the task.
 */
async function logs(argv: Argv): Promise<number> {
    const taskId = argv.positional[0];
    if (!taskId) {
        console.error("error: logs requires a task id");
        console.error("usage: dmn logs <task-id>");
        return 1;
    }
    const latest = await findLatestLogFile(taskId);
    if (latest === null) {
        console.error(
            `error: no log file found for ${taskId} under ${getDefaultLogsRoot()}`,
        );
        return 1;
    }
    console.log(`# tailing ${latest}`);
    const proc = Bun.spawn(["tail", "-f", latest], {
        stdout: "inherit",
        stderr: "inherit",
        stdin: "inherit",
    });
    return await proc.exited;
}

async function findLatestLogFile(taskId: string): Promise<string | null> {
    const logsRoot = getDefaultLogsRoot();
    let runDirs: string[];
    try {
        runDirs = await fs.readdir(logsRoot);
    } catch {
        return null;
    }
    let best: { path: string; mtime: number } | null = null;
    for (const runDir of runDirs) {
        const dirPath = join(logsRoot, runDir);
        let entries: string[];
        try {
            entries = await fs.readdir(dirPath);
        } catch {
            continue;
        }
        for (const entry of entries) {
            if (!entry.startsWith(`${taskId}-`)) continue;
            const fullPath = join(dirPath, entry);
            try {
                const stat = await fs.stat(fullPath);
                const mtime = stat.mtimeMs;
                if (best === null || mtime > best.mtime) {
                    best = { path: fullPath, mtime };
                }
            } catch {
                continue;
            }
        }
    }
    return best?.path ?? null;
}

/**
 * `dmn workflow {list, show, validate}` — inspect workflow YAML
 * definitions. The orchestrator reads these at run time from
 * `.dmn/workflows/<name>.yml` (user) or the bundled
 * `templates/workflows/` (default `implement-review`). This subcommand
 * is a thin reader over the same module so operators can sanity-check
 * a workflow without spawning a run.
 */
async function workflowCmd(argv: Argv): Promise<number> {
    const sub = argv.positional[0];
    if (!sub) {
        console.error("error: workflow requires a subcommand");
        console.error("usage: dmn workflow {list|show <name>|validate <path>}");
        return 1;
    }
    if (sub === "list") {
        let entries;
        try {
            entries = await listWorkflows();
        } catch (e) {
            console.error(`error: ${(e as Error).message}`);
            return 1;
        }
        if (entries.length === 0) {
            console.log("no workflows found (none bundled, none under .dmn/workflows/).");
            return 0;
        }
        const nameWidth = Math.max(4, ...entries.map((e) => e.name.length));
        console.log(`${"NAME".padEnd(nameWidth)}  SOURCE`);
        for (const e of entries) {
            console.log(`${e.name.padEnd(nameWidth)}  ${e.source} (${e.path})`);
        }
        return 0;
    }
    if (sub === "show") {
        const name = argv.positional[1];
        if (!name) {
            console.error("error: workflow show requires a workflow name");
            console.error("usage: dmn workflow show <name>");
            return 1;
        }
        let wf;
        try {
            wf = await loadWorkflow(name);
        } catch (e) {
            console.error(`error: ${(e as Error).message}`);
            return 1;
        }
        console.log(`name:        ${wf.name}`);
        console.log(`description: ${wf.description.trim()}`);
        console.log(`steps:`);
        for (const s of wf.steps) {
            console.log(`  - ${s.name}`);
            console.log(`      agent_executor:        ${s.agent_executor}`);
            console.log(`      prompt_template:       ${s.prompt_template}`);
            console.log(`      success_criteria:      ${s.success_criteria}`);
            console.log(
                `      outputs_to_next_step:  [${s.outputs_to_next_step.join(", ")}]`,
            );
            console.log(
                `      skills:                [${s.skills.join(", ")}]`,
            );
            if (s.on_changes_needed) {
                console.log(
                    `      on_changes_needed:     rerun=${s.on_changes_needed.rerun_step} max=${s.on_changes_needed.max_revisions}`,
                );
            }
            console.log(
                `      retry_policy:          strikes=${s.retry_policy.max_strikes} transient=${s.retry_policy.max_transient_retries}`,
            );
        }
        return 0;
    }
    if (sub === "validate") {
        const path = argv.positional[1];
        if (!path) {
            console.error("error: workflow validate requires a path");
            console.error("usage: dmn workflow validate <path>");
            return 1;
        }
        let res;
        try {
            res = await parseWorkflowFile(path);
        } catch (e) {
            console.error(`error: cannot read ${path}: ${(e as Error).message}`);
            return 1;
        }
        if (!res.ok) {
            console.error(`workflow ${path} is invalid:`);
            console.error(formatValidationErrors(res.errors));
            return 1;
        }
        console.log(`workflow ${path} is valid (${res.workflow.steps.length} step${res.workflow.steps.length === 1 ? "" : "s"}).`);
        return 0;
    }
    console.error(`error: unknown workflow subcommand '${sub}'`);
    console.error("usage: dmn workflow {list|show <name>|validate <path>}");
    return 1;
}

/**
 * `dmn skill {list, show, validate}` — inspect skill YAML definitions.
 * Skills are the per-step MCP server attachments a workflow declares
 * via `skills: [name1, name2]`. Like workflows, they're resolved against
 * `.dmn/skills/<name>.yml` (user override) and then the bundled
 * `templates/skills/` (default). This subcommand mirrors `dmn workflow`
 * so operators can sanity-check a skill without spawning a run.
 */
async function skillCmd(argv: Argv): Promise<number> {
    const sub = argv.positional[0];
    if (!sub) {
        console.error("error: skill requires a subcommand");
        console.error("usage: dmn skill {list|show <name>|validate <path>}");
        return 1;
    }
    if (sub === "list") {
        let entries;
        try {
            entries = await listSkills();
        } catch (e) {
            console.error(`error: ${(e as Error).message}`);
            return 1;
        }
        if (entries.length === 0) {
            console.log("no skills found (none bundled, none under .dmn/skills/).");
            return 0;
        }
        const nameWidth = Math.max(4, ...entries.map((e) => e.name.length));
        console.log(`${"NAME".padEnd(nameWidth)}  SOURCE`);
        for (const e of entries) {
            console.log(`${e.name.padEnd(nameWidth)}  ${e.source} (${e.path})`);
        }
        return 0;
    }
    if (sub === "show") {
        const name = argv.positional[1];
        if (!name) {
            console.error("error: skill show requires a skill name");
            console.error("usage: dmn skill show <name>");
            return 1;
        }
        let skill;
        try {
            skill = await loadSkill(name);
        } catch (e) {
            console.error(`error: ${(e as Error).message}`);
            return 1;
        }
        console.log(`name:         ${skill.name}`);
        console.log(`description:  ${skill.description.trim()}`);
        console.log(`type:         ${skill.type}`);
        console.log(`env_required: [${skill.env_required.join(", ")}]`);
        console.log(`config:`);
        for (const line of JSON.stringify(skill.config, null, 2).split("\n")) {
            console.log(`  ${line}`);
        }
        return 0;
    }
    if (sub === "validate") {
        const path = argv.positional[1];
        if (!path) {
            console.error("error: skill validate requires a path");
            console.error("usage: dmn skill validate <path>");
            return 1;
        }
        let res;
        try {
            res = await parseSkillFile(path);
        } catch (e) {
            console.error(`error: cannot read ${path}: ${(e as Error).message}`);
            return 1;
        }
        if (!res.ok) {
            console.error(`skill ${path} is invalid:`);
            console.error(formatSkillValidationErrors(res.errors));
            return 1;
        }
        console.log(`skill ${path} is valid (type=${res.skill.type}).`);
        return 0;
    }
    console.error(`error: unknown skill subcommand '${sub}'`);
    console.error("usage: dmn skill {list|show <name>|validate <path>}");
    return 1;
}

/**
 * `dmn mcp serve` — run a stdio MCP server that exposes the configured
 * tracker's read/write surface as MCP tools and resources. Designed so
 * any MCP-capable agent (Claude Code, Codex, Antigravity, Cursor,
 * Continue, Goose) can drive dmn over the protocol instead of shelling
 * out to the CLI. The server is a thin shim on top of `loadTracker()`:
 * the same code paths work against both the Linear and local backends.
 */
async function mcpCmd(argv: Argv): Promise<number> {
    const sub = argv.positional[0];
    if (sub !== "serve") {
        console.error("error: mcp requires a subcommand");
        console.error("usage: dmn mcp serve");
        return 1;
    }
    let tracker: TrackerProvider;
    try {
        tracker = loadTracker(getConfig(), { apiKey: resolveLinearToken() });
    } catch (e) {
        console.error(`error: ${(e as Error).message}`);
        return 1;
    }
    const repoRoot = process.cwd();
    const vcs = createVcsProvider(getConfig().vcs ?? { type: "github" }, {
        cwd: repoRoot,
    });
    const orchestration = {
        store: new FsRunStore(defaultMcpRunsRoot()),
        vcs,
        runWorkflow: createProductionWorkflowRunner({ repoRoot }),
        defaultWorkflow: DEFAULT_WORKFLOW_NAME,
    };
    try {
        await serveStdio(tracker, { orchestration });
    } catch (e) {
        console.error(`error: mcp server failed: ${(e as Error).message}`);
        return 1;
    }
    // serveStdio resolves after the initialize handshake but stdin keeps
    // the process alive until the client closes the transport; the CLI
    // exits when the event loop drains naturally.
    return 0;
}

/**
 * `dmn issue …` — manage issues from the shell. Thin wrapper that builds
 * a `TrackerProvider` from the resolved config + env, forwards the
 * untouched subcommand args (so `--label +foo --label -bar`-style
 * accumulation works — the shared `parseArgv` flattens those out), and
 * delegates to `src/issue.ts` for the actual logic. Exit codes follow the
 * spec in POR-203: 0/1/2/3 for success / not-found / invalid-transition
 * / validation-error.
 */
async function issueCmd(_argv: Argv): Promise<number> {
    const config = getConfig();
    let tracker: TrackerProvider;
    try {
        tracker = loadTracker(config, {
            apiKey: resolveLinearToken(),
            repoRoot: process.cwd(),
        });
    } catch (e) {
        console.error(`error: ${(e as Error).message}`);
        return 1;
    }
    const vcs = createVcsProvider(config.vcs ?? { type: "github" }, {
        cwd: process.cwd(),
    });
    // process.argv layout: [bun, cli.ts, "issue", ...issueArgs]. Slice past
    // both the runtime stub and the "issue" subcommand token so the inner
    // parser sees only its own arguments.
    const args = process.argv.slice(3);
    return runIssueCmd(args, tracker, {
        out: (s) => console.log(s),
        err: (s) => console.error(s),
        vcs,
    });
}

/**
 * `dmn project …` — companion to `dmn issue`. Resolves config + tracker,
 * then forwards `process.argv.slice(3)` (everything after the "project"
 * subcommand) to the inner dispatcher in `src/project.ts`.
 */
async function projectCmd(_argv: Argv): Promise<number> {
    const config = getConfig();
    let tracker: TrackerProvider;
    try {
        tracker = loadTracker(config, {
            apiKey: resolveLinearToken(),
            repoRoot: process.cwd(),
        });
    } catch (e) {
        console.error(`error: ${(e as Error).message}`);
        return 1;
    }
    return runProjectCmd(process.argv.slice(3), tracker, {
        out: (s) => console.log(s),
        err: (s) => console.error(s),
    });
}

/**
 * `dmn milestone …` — companion to `dmn project`. Same shape as
 * `projectCmd` — only the inner dispatcher differs.
 */
async function milestoneCmd(_argv: Argv): Promise<number> {
    const config = getConfig();
    let tracker: TrackerProvider;
    try {
        tracker = loadTracker(config, {
            apiKey: resolveLinearToken(),
            repoRoot: process.cwd(),
        });
    } catch (e) {
        console.error(`error: ${(e as Error).message}`);
        return 1;
    }
    return runMilestoneCmd(process.argv.slice(3), tracker, {
        out: (s) => console.log(s),
        err: (s) => console.error(s),
    });
}

/**
 * Shared dependency-builder for the `pr`, `diff`, and `branch` subcommands.
 * Same pattern as `issueCmd`: resolve config → tracker + vcs → forward the
 * untouched args. Lives here (not in pr.ts) so the wire-up to `process.argv`
 * and the singleton config stays in the CLI shell.
 */
function buildPrDeps() {
    const config = getConfig();
    const tracker = loadTracker(config, {
        apiKey: resolveLinearToken(),
        repoRoot: process.cwd(),
    });
    const vcs = createVcsProvider(config.vcs ?? { type: "github" }, {
        cwd: process.cwd(),
    });
    const baseBranch = config.baseBranch.source === "literal"
        ? config.baseBranch.value
        : "main";
    return {
        tracker,
        vcs,
        io: {
            out: (s: string) => console.log(s),
            err: (s: string) => console.error(s),
        },
        cwd: process.cwd(),
        spawn: defaultPrSpawn,
        defaultBase: baseBranch,
        prTitleFormat: config.prTitleFormat,
        prBodyPrefix: config.prBodyPrefix,
    };
}

const defaultPrSpawn: PrSpawn = async (cmd, opts) => {
    const proc = Bun.spawn(cmd, {
        cwd: opts.cwd,
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
    });
    const [stdout, stderr] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
    ]);
    const exitCode = await proc.exited;
    return { exitCode, stdout: stdout + stderr };
};

/**
 * `dmn pr …` — VCS subcommands. See `src/pr.ts` for the per-subcommand
 * spec; this wrapper only handles dependency construction.
 */
async function prCmd(_argv: Argv): Promise<number> {
    let deps;
    try {
        deps = buildPrDeps();
    } catch (e) {
        console.error(`error: ${(e as Error).message}`);
        return 1;
    }
    return runPrCmd(process.argv.slice(3), deps);
}

/**
 * `dmn board` — launch the kanban TUI. Builds tracker/vcs from the
 * loaded config and hands the rest off to `src/board/index.ts`. The
 * board owns its own arg parsing because most flags here (`--project`,
 * `--interval`) only make sense for that subcommand.
 */
async function boardCmd(_argv: Argv): Promise<number> {
    const config = getConfig();
    const args = process.argv.slice(3);
    return runBoard(
        args,
        config,
        {
            apiKey: resolveLinearToken(),
            repoRoot: process.cwd(),
        },
        {
            out: (s) => console.log(s),
            err: (s) => console.error(s),
        },
        process.cwd(),
    );
}

/**
 * `dmn watch` — live multi-agent run dashboard. Mounts the Ink TUI from
 * `src/watch/`. Arg parsing is delegated; this wrapper exists so the
 * subcommand map stays in cli.ts.
 */
async function watchCmd(_argv: Argv): Promise<number> {
    const args = process.argv.slice(3);
    return runWatch(
        args,
        {
            out: (s) => console.log(s),
            err: (s) => console.error(s),
        },
        { repoRoot: process.cwd() },
    );
}

/** `dmn diff <id>` — show the diff between base branch and issue branch. */
async function diffCmd(_argv: Argv): Promise<number> {
    let deps;
    try {
        deps = buildPrDeps();
    } catch (e) {
        console.error(`error: ${(e as Error).message}`);
        return 1;
    }
    return runDiffCmd(process.argv.slice(3), deps);
}

/** `dmn branch <id>` — print the canonical branch name for the issue. */
async function branchCmd(_argv: Argv): Promise<number> {
    let deps;
    try {
        deps = buildPrDeps();
    } catch (e) {
        console.error(`error: ${(e as Error).message}`);
        return 1;
    }
    return runBranchCmd(process.argv.slice(3), deps);
}

async function doctorCmd(_argv: Argv): Promise<number> {
    return doctor();
}

const subcommands = {
    "init": init,
    "doctor": doctorCmd,
    "run-phase": runPhase,
    "run": runTasks,
    "lint": lint,
    "validate-phase-plan": validatePhasePlanCmd,
    "workflow": workflowCmd,
    "skill": skillCmd,
    "mcp": mcpCmd,
    "issue": issueCmd,
    "project": projectCmd,
    "milestone": milestoneCmd,
    "board": boardCmd,
    "watch": watchCmd,
    "pr": prCmd,
    "diff": diffCmd,
    "branch": branchCmd,
    "status": status,
    "halt": halt,
    "kill": killTask,
    "logs": logs,
} as const;

type SubcommandName = keyof typeof subcommands;

function isSubcommand(name: string | undefined): name is SubcommandName {
    return name !== undefined && name in subcommands;
}

async function main(): Promise<number> {
    const argv = parseArgv(process.argv.slice(2));
    // Promote --slot / --host-port-offset into their env vars before anything
    // reads them (helpText, status, the run path all resolve from the env).
    applyRunOverridesToEnv(argv);
    if (argv.flags.has("--version") || argv.flags.has("-v")) {
        console.log(await versionText());
        return 0;
    }
    // Validate the run slot once, up front, so a malformed DMN_RUN_SLOT / --slot
    // produces a clean error instead of throwing deep inside a subcommand.
    try {
        resolveRunSlot();
    } catch (e) {
        console.error(`error: ${(e as Error).message}`);
        return 1;
    }
    // `dmn doctor` validates the config file itself, so it must run even
    // when `loadConfig()` would otherwise short-circuit the dispatcher.
    if (argv.subcommand !== "doctor") {
        try {
            await loadConfig();
        } catch (e) {
            console.error(`error: ${(e as Error).message}`);
            return 1;
        }
    }
    if (argv.flags.has("--help") || argv.flags.has("-h")) {
        console.log(helpText());
        return 0;
    }
    if (!argv.subcommand) {
        console.error(helpText());
        return 1;
    }
    if (!isSubcommand(argv.subcommand)) {
        console.error(`error: unknown subcommand '${argv.subcommand}'`);
        console.error(helpText());
        return 1;
    }
    return subcommands[argv.subcommand](argv);
}

// Only execute as a script when run directly (`bun run src/cli.ts` or the
// installed `dmn` binary). Test files importing this module for its exports
// (e.g., buildDryRunDockerArgs) should NOT trigger the CLI entry point.
if (import.meta.main) {
    const exitCode = await main();
    process.exit(exitCode);
}
