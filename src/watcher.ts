// Container-exit watcher: reads the runner's status file from the
// worktree (where the entrypoint wrote it on every exit path) and
// classifies the outcome into one of three buckets:
//
//   ok        — claude exited 0; result == "ok"
//   transient — recoverable failure (OOM kill, crashed entrypoint, 5xx,
//               network blip); orchestrator retries with exp backoff and
//               does NOT increment the 3-strike counter
//   failed    — persistent failure (test failure, logic error); counts
//               as one strike toward the 3-strike escalation
//
// Default filenames are `.dmn-status.json` and `.dmn-review-verdict`;
// projects can override via `statusFile` / `verdictFile` in
// dmn.config.ts. The status JSON shape is defined by the runner
// entrypoint (see dmn-runner-common/lib/dispatcher.sh) — keep this parser in sync.

import { promises as fs } from "node:fs";
import { join } from "node:path";
import type { VcsProvider } from "./vcs/types.ts";

export const DEFAULT_STATUS_FILE = ".dmn-status.json";
export const DEFAULT_VERDICT_FILE = ".dmn-review-verdict";

export type StatusFile = {
    task_type: "implement" | "review" | "";
    linear_id: string;
    pr_number: string;
    result: "ok" | "failed" | "crashed" | "";
    error: string;
    ended_at: string;
};

export type Outcome = "ok" | "failed" | "transient";

export type ContainerExit = {
    exitCode: number;
    /** Status file payload, or null if the container died before writing. */
    status: StatusFile | null;
};

const TRANSIENT_ERROR_PATTERNS: RegExp[] = [
    /\b5\d{2}\b/, // 500/501/502/503/504/...
    /\bECONNRESET\b/i,
    /\bECONNREFUSED\b/i,
    /\bETIMEDOUT\b/i,
    /\bENETUNREACH\b/i,
    /\bservice unavailable\b/i,
    /\bgateway timeout\b/i,
    /\brate[- ]limit/i,
    /\btoo many requests\b/i,
    /\bnetwork error\b/i,
    /\bsocket hang up\b/i,
];

// Docker / kernel-emitted exit codes that imply the process did not have
// the chance to write its status file cleanly. SIGKILL (137) is the OOM
// killer or `docker kill`; SIGTERM (143) is a graceful shutdown signal we
// wouldn't expect during a normal run.
const SIGNAL_EXIT_CODES = new Set([137, 139, 143]);

export async function readStatus(
    worktreeDir: string,
    filename: string = DEFAULT_STATUS_FILE,
): Promise<StatusFile | null> {
    const path = join(worktreeDir, filename);
    try {
        const raw = await fs.readFile(path, "utf-8");
        return JSON.parse(raw) as StatusFile;
    } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
        throw err;
    }
}

/**
 * Read the review verdict file written by the review container.
 * Returns "approved", "changes_needed", or null if absent/unrecognised.
 */
export async function readReviewVerdict(
    worktreeDir: string,
    filename: string = DEFAULT_VERDICT_FILE,
): Promise<"approved" | "changes_needed" | null> {
    const path = join(worktreeDir, filename);
    try {
        const raw = (await fs.readFile(path, "utf-8")).trim();
        if (raw === "approved" || raw === "changes_needed") return raw;
        return null;
    } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
        throw err;
    }
}

export function classifyOutcome(exit: ContainerExit): Outcome {
    const { exitCode, status } = exit;

    // No status file: container died before the trap could fire. Infer
    // from exit code — abnormal termination → transient, anything else
    // → failed (we do not have evidence of a recoverable cause).
    if (status === null) {
        if (exitCode === 0) return "failed"; // odd but possible; treat conservatively
        if (SIGNAL_EXIT_CODES.has(exitCode)) return "transient";
        return "transient"; // missing status file is itself a strong transient signal
    }

    if (status.result === "ok" && exitCode === 0) return "ok";
    if (status.result === "crashed") return "transient";

    if (looksTransient(status.error)) return "transient";
    if (SIGNAL_EXIT_CODES.has(exitCode)) return "transient";

    return "failed";
}

/**
 * Variant of classifyOutcome that short-circuits to "failed" when the same
 * no-status-file exit repeats consecutively. Two identical no-status-file
 * exits imply a deterministic failure (e.g., root-user rejection by Claude
 * Code) rather than a transient infrastructure hiccup.
 */
export function classifyOutcomeWithHistory(
    exit: ContainerExit,
    previous?: { exitCode: number; statusAbsent: boolean },
): Outcome {
    if (
        exit.status === null &&
        previous?.statusAbsent === true &&
        exit.exitCode === previous.exitCode
    ) {
        return "failed";
    }
    return classifyOutcome(exit);
}

function looksTransient(error: string): boolean {
    if (!error) return false;
    return TRANSIENT_ERROR_PATTERNS.some((p) => p.test(error));
}

/**
 * Discover the PR number opened by /implement after a successful run.
 * Used to feed the review container.
 *
 * Two-probe strategy, dispatched through the configured VcsProvider so
 * non-GitHub backends pick up the same fallback semantics:
 *  1. Exact branch-slug match (fast path — works when agent follows naming convention)
 *  2. Title search by Linear ID (fallback — handles fork PRs and non-standard branch names)
 *
 * Returns null only when both probes find nothing.
 */
export async function discoverPrNumber(
    vcs: VcsProvider,
    branch: string,
    opts: {
        /** Linear issue ID (e.g. "POR-250") — enables title-search fallback. */
        linearId?: string;
    } = {},
): Promise<number | null> {
    const byBranch = await vcs.findPrForBranch(branch);
    if (byBranch !== null) return byBranch.number;
    if (!opts.linearId) return null;
    const bySearch = await vcs.findPrForIssueId(opts.linearId);
    return bySearch?.number ?? null;
}
