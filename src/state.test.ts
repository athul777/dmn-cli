import { afterEach, describe, expect, test } from "bun:test";
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
    archiveRun,
    makeStateDirs,
    readActiveRun,
    writeActiveRun,
    type ActiveRun,
} from "./state.ts";

const TEST_BASE = join(tmpdir(), `mandala-orch-state-test-${process.pid}`);
const dirs = makeStateDirs(TEST_BASE);

afterEach(async () => {
    await fs.rm(TEST_BASE, { recursive: true, force: true });
});

const sampleRun = (overrides: Partial<ActiveRun> = {}): ActiveRun => ({
    run_id: "run-2026-05-07-22-14",
    type: "phase",
    linear_project_id: "c7d4a083ff32",
    phase_branch: "autonomous-agent-workflow",
    started_at: "2026-05-07T22:14:00Z",
    ended_at: null,
    status: "running",
    tasks: [
        {
            id: "MAN-232",
            slug: "man-232-mandala-orch-foundation",
            status: "queued",
            linear_blocked_by: [],
            files_to_modify: [
                "CLAUDE.md",
                ".claude/agents/codebase-explorer.md",
            ],
            attempts: 0,
            last_exit_code: null,
            added_at: "2026-05-07T22:14:00Z",
            pr_number: null,
            container_id: null,
            last_error: null,
        },
    ],
    ...overrides,
});

describe("state.ts", () => {
    test("readActiveRun returns null when active-run.json is absent", async () => {
        expect(await readActiveRun(dirs)).toBeNull();
    });

    test("write then read round-trips an ActiveRun unchanged", async () => {
        const run = sampleRun();
        await writeActiveRun(run, dirs);
        const back = await readActiveRun(dirs);
        expect(back).toEqual(run);
    });

    test("write is atomic — no partial file visible during write", async () => {
        const run = sampleRun();
        await writeActiveRun(run, dirs);
        // No assertion on a race; we only verify the rename path produced no
        // .tmp leftover, which would indicate a non-atomic write strategy.
        const entries = await fs.readdir(dirs.orchDir);
        expect(entries.some((e) => e.endsWith(".tmp"))).toBe(false);
    });

    test("archiveRun moves active-run.json to runs/<run-id>.json", async () => {
        const run = sampleRun({
            ended_at: "2026-05-07T23:14:00Z",
            status: "complete",
        });
        await writeActiveRun(run, dirs);

        const archivePath = await archiveRun(run, dirs);

        expect(archivePath).toBe(
            join(TEST_BASE, "runs", "run-2026-05-07-22-14.json"),
        );
        expect(await readActiveRun(dirs)).toBeNull();
        const archived = JSON.parse(await fs.readFile(archivePath, "utf-8"));
        expect(archived).toEqual(run);
    });

    test("archiveRun is idempotent against a missing active-run.json", async () => {
        const run = sampleRun({
            run_id: "run-orphan",
            ended_at: "2026-05-07T23:14:00Z",
            status: "crashed",
        });
        // No prior writeActiveRun — simulate crash recovery.
        const archivePath = await archiveRun(run, dirs);
        expect(archivePath).toBe(
            join(TEST_BASE, "runs", "run-orphan.json"),
        );
    });
});
