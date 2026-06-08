// THROWAWAY spike proof (DMN-5). Builds a real-shaped ~/.dmn/<project>/ tree
// — base active run, history, a named slot, and an MCP run — migrates it into
// the proposed schema, and asserts the active run + slot isolation survive a
// round-trip. Reproducible (temp dirs); the real-data demonstration is run
// manually via `bun scripts/spike-store/migrate.ts ~/.dmn/<project>`.

import { afterAll, expect, test } from "bun:test";
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ActiveRun } from "../../src/state.ts";
import type { RunRecord } from "../../src/mcp/run-store.ts";
import { migrateProject } from "./migrate.ts";
import { openStore, readActiveRun, readRun } from "./store.ts";

let fixtureRoot = "";

async function buildFixture(): Promise<string> {
    fixtureRoot = await fs.mkdtemp(join(tmpdir(), "dmn-5-spike-"));
    const proj = join(fixtureRoot, "fixture-proj");
    await fs.mkdir(join(proj, "runs"), { recursive: true });
    await fs.mkdir(join(proj, "slots", "alpha", "runs"), { recursive: true });
    await fs.mkdir(join(proj, "mcp-runs", "abc-1"), { recursive: true });

    const baseActive: ActiveRun = {
        run_id: "run-base",
        type: "phase",
        linear_project_id: "P1",
        phase_branch: "main",
        started_at: "2026-06-01T00:00:00.000Z",
        ended_at: null,
        status: "running",
        pre_satisfied: ["X-1"],
        tasks: [
            {
                id: "X-2",
                slug: "x-2-thing",
                status: "queued",
                linear_blocked_by: ["X-1"],
                files_to_modify: ["a.ts", "b.ts"],
                attempts: 0,
                last_exit_code: null,
                added_at: "2026-06-01T00:00:00.000Z",
                pr_number: null,
                container_id: null,
                last_error: null,
            },
            {
                id: "X-3",
                slug: "x-3-other",
                status: "in_progress",
                linear_blocked_by: [],
                files_to_modify: ["c.ts"],
                attempts: 1,
                last_exit_code: null,
                added_at: "2026-06-01T00:00:01.000Z",
                pr_number: 42,
                container_id: "ctr-abc",
                last_error: null,
            },
        ],
    };
    await fs.writeFile(
        join(proj, "active-run.json"),
        JSON.stringify(baseActive, null, 2),
    );

    const histRun: ActiveRun = {
        run_id: "run-hist",
        type: "tasks",
        linear_project_id: "P1",
        phase_branch: "main",
        started_at: "2026-05-01T00:00:00.000Z",
        ended_at: "2026-05-01T01:00:00.000Z",
        status: "complete",
        pre_satisfied: [],
        tasks: [
            {
                id: "X-0",
                slug: "x-0-done",
                status: "done",
                linear_blocked_by: [],
                files_to_modify: [],
                attempts: 1,
                last_exit_code: 0,
                added_at: "2026-05-01T00:00:00.000Z",
                pr_number: 7,
                container_id: null,
                last_error: null,
            },
        ],
    };
    await fs.writeFile(
        join(proj, "runs", "run-hist.json"),
        JSON.stringify(histRun, null, 2),
    );

    const slotActive: ActiveRun = {
        run_id: "run-alpha",
        type: "phase",
        linear_project_id: "P1",
        phase_branch: "feature-x",
        started_at: "2026-06-02T00:00:00.000Z",
        ended_at: null,
        status: "running",
        pre_satisfied: [],
        tasks: [
            {
                id: "Y-1",
                slug: "y-1-slot",
                status: "needs_review",
                linear_blocked_by: [],
                files_to_modify: ["d.ts"],
                attempts: 2,
                last_exit_code: null,
                added_at: "2026-06-02T00:00:00.000Z",
                pr_number: 99,
                container_id: null,
                last_error: null,
            },
        ],
    };
    await fs.writeFile(
        join(proj, "slots", "alpha", "active-run.json"),
        JSON.stringify(slotActive, null, 2),
    );

    const mcp: RunRecord = {
        run_id: "abc-1",
        linear_id: "Z-1",
        workflow: "implement-review",
        status: "awaiting_review",
        started_at: "2026-06-03T00:00:00.000Z",
        ended_at: null,
        pr_number: 55,
        failure: null,
    };
    await fs.writeFile(
        join(proj, "mcp-runs", "abc-1", "run.json"),
        JSON.stringify(mcp, null, 2),
    );

    return proj;
}

// Round-trip comparison treats an omitted pre_satisfied as [].
const norm = (r: ActiveRun): ActiveRun => ({ ...r, pre_satisfied: r.pre_satisfied ?? [] });

test("migrates a ~/.dmn tree and round-trips active-run + slot isolation", async () => {
    const proj = await buildFixture();
    const db = openStore();
    const sum = await migrateProject(db, proj);

    // every run-state file was imported
    expect(sum.cliRuns).toBe(3); // base active + history + slot active
    expect(sum.mcpRuns).toBe(1);
    expect(sum.slots).toEqual(["alpha"]);

    // the default-slot active run round-trips byte-for-byte
    const base = readActiveRun(db, null);
    const baseOrig = JSON.parse(
        await fs.readFile(join(proj, "active-run.json"), "utf-8"),
    ) as ActiveRun;
    expect(base).not.toBeNull();
    expect(norm(base!)).toEqual(norm(baseOrig));

    // the named slot's active run round-trips AND is isolated from the default
    const alpha = readActiveRun(db, "alpha");
    const alphaOrig = JSON.parse(
        await fs.readFile(join(proj, "slots", "alpha", "active-run.json"), "utf-8"),
    ) as ActiveRun;
    expect(alpha).not.toBeNull();
    expect(norm(alpha!)).toEqual(norm(alphaOrig));
    expect(alpha!.run_id).toBe("run-alpha");
    expect(base!.run_id).toBe("run-base");
    // isolation: each slot resolves to its own active run, not the other's
    expect(alpha!.run_id).not.toBe(base!.run_id);

    // history run is preserved but is not the "active" run for its slot
    const hist = readRun(db, "run-hist");
    expect(hist!.status).toBe("complete");
    expect(hist!.tasks[0]!.id).toBe("X-0");

    // MCP run reconciled onto both axes: run 'running', task 'needs_review'
    const mcpRow = db.query(
        `SELECT status, source, workflow FROM runs WHERE run_id = 'abc-1'`,
    ).get() as { status: string; source: string; workflow: string };
    expect(mcpRow).toMatchObject({
        status: "running",
        source: "mcp",
        workflow: "implement-review",
    });
    const mcpTask = db.query(
        `SELECT issue_id, status FROM run_tasks WHERE run_id = 'abc-1'`,
    ).get() as { issue_id: string; status: string };
    expect(mcpTask).toMatchObject({ issue_id: "Z-1", status: "needs_review" });
});

afterAll(async () => {
    if (fixtureRoot) await fs.rm(fixtureRoot, { recursive: true, force: true });
});
