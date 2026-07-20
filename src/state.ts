import { promises as fs } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { getConfig } from "./config.ts";
import type { TaskOverrides } from "./task-overrides.ts";

export type RunType = "phase" | "tasks";

export type RunStatus =
    | "running"
    | "complete"
    | "complete-with-failures"
    | "halted"
    | "crashed";

export type TaskStatus =
    | "queued"
    | "in_progress"
    | "needs_review"
    | "done"
    | "needs_human"
    | "failed";

export type Task = {
    id: string;
    slug: string;
    status: TaskStatus;
    linear_blocked_by: string[];
    files_to_modify: string[];
    attempts: number;
    last_exit_code: number | null;
    added_at: string;
    pr_number: number | null;
    container_id: string | null;
    last_error: string | null;
    /**
     * Per-issue executor overrides parsed from the issue's namespaced labels
     * (`<labelPrefix>/<role>-<knob>:<value>`). Undefined when the issue carries
     * no override labels — in which case model/effort/ultracode resolve exactly
     * as before, from config + CLI flags. See {@link parseTaskOverrides}.
     */
    overrides?: TaskOverrides;
};

export type ActiveRun = {
    run_id: string;
    type: RunType;
    linear_project_id: string | null;
    phase_branch: string;
    started_at: string;
    ended_at: string | null;
    status: RunStatus;
    tasks: Task[];
    /**
     * Identifiers of issues that were already In Review or Done at snapshot
     * time. The scheduler treats these as satisfied blockers without
     * requiring them to appear in `tasks`. Populated by `run-phase` from the
     * snapshot; an empty array (or omitted) for ad-hoc `run` invocations.
     */
    pre_satisfied?: string[];
};

export type StateDirs = {
    orchDir: string;
    activeRun: string;
    runsHistory: string;
};

export function makeStateDirs(baseDir: string): StateDirs {
    return {
        orchDir: baseDir,
        activeRun: join(baseDir, "active-run.json"),
        runsHistory: join(baseDir, "runs"),
    };
}

/** A run slot must be a single safe path segment so it can't escape the
 *  project's state dir (`..`, `/`, etc. are rejected). */
const RUN_SLOT_PATTERN = /^[A-Za-z0-9._-]+$/;

/**
 * Per-invocation run slot read from `DMN_RUN_SLOT`. When set (non-empty),
 * the project's state base dir is namespaced under `slots/<name>/` so two
 * concurrent runs of the *same* project don't collide on the run lock,
 * `active-run.json`, `runs/`, or `logs/`. Unset/empty → today's path,
 * exactly. Follows the `PHASE_BRANCH` env-override precedent.
 *
 * Throws on a malformed slot (path-traversal or shell-unsafe chars) so a
 * typo surfaces loudly rather than silently writing state to a surprising
 * directory.
 */
export function resolveRunSlot(): string | undefined {
    const raw = process.env.DMN_RUN_SLOT;
    if (raw === undefined) return undefined;
    const slot = raw.trim();
    if (slot === "") return undefined;
    if (slot === "." || slot === ".." || !RUN_SLOT_PATTERN.test(slot)) {
        throw new Error(
            `invalid DMN_RUN_SLOT '${raw}': must match [A-Za-z0-9._-] and not be '.' or '..'`,
        );
    }
    return slot;
}

/**
 * Resolve the on-disk base dir for this project's run state:
 * `~/.dmn/<projectName>/` normally, or `~/.dmn/<projectName>/slots/<name>/`
 * when `DMN_RUN_SLOT` is set. Shared by `getDefaultStateDirs()` and the
 * notifier's logs root so the lock, history, and logs all move together
 * under a slot.
 */
export function projectStateBaseDir(): string {
    const base = join(homedir(), ".dmn", getConfig().projectName);
    const slot = resolveRunSlot();
    return slot === undefined ? base : join(base, "slots", slot);
}

/**
 * Per-project state directory under ~/.dmn/<projectName>/ (or a slot
 * subdirectory — see {@link projectStateBaseDir}). Resolved lazily so
 * consumers of state.ts that don't need on-disk state (e.g. unit tests
 * that pass an explicit StateDirs) don't have to load the config first.
 * Critical for cross-project concurrency: every dmn consumer namespaces
 * its active-run.json by projectName, so two projects can run side by side
 * without colliding on the lock file; the run slot extends that to two
 * concurrent runs of the same project.
 */
export function getDefaultStateDirs(): StateDirs {
    return makeStateDirs(projectStateBaseDir());
}

export async function readActiveRun(
    dirs: StateDirs = getDefaultStateDirs(),
): Promise<ActiveRun | null> {
    try {
        const raw = await fs.readFile(dirs.activeRun, "utf-8");
        return JSON.parse(raw) as ActiveRun;
    } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
        throw err;
    }
}

export async function writeActiveRun(
    run: ActiveRun,
    dirs: StateDirs = getDefaultStateDirs(),
): Promise<void> {
    await fs.mkdir(dirs.orchDir, { recursive: true });
    const tmpPath = `${dirs.activeRun}.tmp`;
    await fs.writeFile(tmpPath, JSON.stringify(run, null, 2));
    await fs.rename(tmpPath, dirs.activeRun);
}

export async function archiveRun(
    run: ActiveRun,
    dirs: StateDirs = getDefaultStateDirs(),
): Promise<string> {
    await fs.mkdir(dirs.runsHistory, { recursive: true });
    const archivePath = join(dirs.runsHistory, `${run.run_id}.json`);
    await fs.writeFile(archivePath, JSON.stringify(run, null, 2));
    await fs.rm(dirs.activeRun, { force: true });
    return archivePath;
}
