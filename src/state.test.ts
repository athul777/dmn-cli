import { afterEach, describe, expect, test } from "bun:test";
import { promises as fs } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import {
    archiveRun,
    getDefaultStateDirs,
    makeStateDirs,
    projectStateBaseDir,
    readActiveRun,
    resolveRunSlot,
    writeActiveRun,
    type ActiveRun,
} from "./state.ts";
import { _setConfigForTests, type DmnConfig } from "./config.ts";

const TEST_BASE = join(tmpdir(), `dmn-state-test-${process.pid}`);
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
            id: "POR-232",
            slug: "por-232-dmn-foundation",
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

    test("per-task overrides survive the persistence round-trip", async () => {
        const run = sampleRun();
        run.tasks[0].overrides = {
            implement: { effort: "low", ultracode: false },
            review: { model: "claude-sonnet-5" },
        };
        await writeActiveRun(run, dirs);
        const back = await readActiveRun(dirs);
        expect(back?.tasks[0].overrides).toEqual({
            implement: { effort: "low", ultracode: false },
            review: { model: "claude-sonnet-5" },
        });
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

const SLOT_TEST_CONFIG: DmnConfig = {
    projectName: "plexx",
    linearTeamKey: "PLX",
    runnerImage: "plexx-runner",
    labelPrefix: "plexx",
    baseBranch: { source: "literal", value: "main" },
    commitFormat: "<type>: {{ID}} <description>",
    prTitleFormat: "{{ID}}: <title>",
    prBodyPrefix: "Closes {{ID}}",
    testCmd: "bun test",
    lintCmd: "bun run check",
    devServers: [],
    template: "render",
    vcs: { type: "github" },
};

describe("run-slot namespacing (DMN_RUN_SLOT)", () => {
    const ORIGINAL_SLOT = process.env.DMN_RUN_SLOT;

    afterEach(() => {
        if (ORIGINAL_SLOT === undefined) delete process.env.DMN_RUN_SLOT;
        else process.env.DMN_RUN_SLOT = ORIGINAL_SLOT;
        _setConfigForTests(null);
    });

    test("getDefaultStateDirs uses ~/.dmn/<project>/ when no slot is set (today's path, exactly)", () => {
        delete process.env.DMN_RUN_SLOT;
        _setConfigForTests(SLOT_TEST_CONFIG);
        const base = join(homedir(), ".dmn", "plexx");
        const dirs = getDefaultStateDirs();
        expect(dirs.orchDir).toBe(base);
        expect(dirs.activeRun).toBe(join(base, "active-run.json"));
        expect(dirs.runsHistory).toBe(join(base, "runs"));
    });

    test("getDefaultStateDirs namespaces under slots/<name>/ when DMN_RUN_SLOT is set", () => {
        process.env.DMN_RUN_SLOT = "a";
        _setConfigForTests(SLOT_TEST_CONFIG);
        const base = join(homedir(), ".dmn", "plexx", "slots", "a");
        const dirs = getDefaultStateDirs();
        expect(dirs.orchDir).toBe(base);
        expect(dirs.activeRun).toBe(join(base, "active-run.json"));
        expect(dirs.runsHistory).toBe(join(base, "runs"));
    });

    test("two distinct slots resolve to non-overlapping state dirs, neither equal to the un-slotted path", () => {
        _setConfigForTests(SLOT_TEST_CONFIG);
        process.env.DMN_RUN_SLOT = "a";
        const a = getDefaultStateDirs().activeRun;
        process.env.DMN_RUN_SLOT = "b";
        const b = getDefaultStateDirs().activeRun;
        delete process.env.DMN_RUN_SLOT;
        const none = getDefaultStateDirs().activeRun;
        expect(a).not.toBe(b);
        expect(a).not.toBe(none);
        expect(b).not.toBe(none);
    });

    test("projectStateBaseDir reflects the slot", () => {
        _setConfigForTests(SLOT_TEST_CONFIG);
        process.env.DMN_RUN_SLOT = "phase-a";
        expect(projectStateBaseDir()).toBe(
            join(homedir(), ".dmn", "plexx", "slots", "phase-a"),
        );
    });

    test("resolveRunSlot returns undefined when unset / blank / whitespace", () => {
        delete process.env.DMN_RUN_SLOT;
        expect(resolveRunSlot()).toBeUndefined();
        process.env.DMN_RUN_SLOT = "";
        expect(resolveRunSlot()).toBeUndefined();
        process.env.DMN_RUN_SLOT = "   ";
        expect(resolveRunSlot()).toBeUndefined();
    });

    test("resolveRunSlot trims surrounding whitespace", () => {
        process.env.DMN_RUN_SLOT = "  phase-a  ";
        expect(resolveRunSlot()).toBe("phase-a");
    });

    test("resolveRunSlot rejects path-traversal / shell-unsafe slot names", () => {
        for (const bad of ["..", ".", "a/b", "../x", "a b", "a:b", "a\\b"]) {
            process.env.DMN_RUN_SLOT = bad;
            expect(() => resolveRunSlot()).toThrow(/invalid DMN_RUN_SLOT/);
        }
    });
});
