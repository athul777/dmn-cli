import { promises as fs } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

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

export const defaultStateDirs: StateDirs = makeStateDirs(
    join(homedir(), ".mandala-orch"),
);

export async function readActiveRun(
    dirs: StateDirs = defaultStateDirs,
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
    dirs: StateDirs = defaultStateDirs,
): Promise<void> {
    await fs.mkdir(dirs.orchDir, { recursive: true });
    const tmpPath = `${dirs.activeRun}.tmp`;
    await fs.writeFile(tmpPath, JSON.stringify(run, null, 2));
    await fs.rename(tmpPath, dirs.activeRun);
}

export async function archiveRun(
    run: ActiveRun,
    dirs: StateDirs = defaultStateDirs,
): Promise<string> {
    await fs.mkdir(dirs.runsHistory, { recursive: true });
    const archivePath = join(dirs.runsHistory, `${run.run_id}.json`);
    await fs.writeFile(archivePath, JSON.stringify(run, null, 2));
    await fs.rm(dirs.activeRun, { force: true });
    return archivePath;
}
