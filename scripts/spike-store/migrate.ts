// THROWAWAY spike code (DMN-5). Walks a ~/.dmn/<project>/ tree and migrates
// every run-state file into a store DB, preserving slot isolation.
//
// Layout it reads:
//   <project>/active-run.json            -> runs(slot=NULL, source=cli)
//   <project>/runs/*.json                -> runs(slot=NULL, source=cli) history
//   <project>/slots/<name>/active-run.json + runs/*.json -> runs(slot=<name>)
//   <project>/mcp-runs/<id>/run.json     -> runs(slot=NULL, source=mcp)
//
// Run it on real data:
//   bun scripts/spike-store/migrate.ts ~/.dmn/mandala [out.db]

import { Database } from "bun:sqlite";
import { promises as fs } from "node:fs";
import { join } from "node:path";
import type { ActiveRun } from "../../src/state.ts";
import type { RunRecord } from "../../src/mcp/run-store.ts";
import { insertCliRun, insertMcpRun, openStore } from "./store.ts";

async function readJson<T>(path: string): Promise<T | null> {
    try {
        return JSON.parse(await fs.readFile(path, "utf-8")) as T;
    } catch (e) {
        if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
        throw e;
    }
}

async function listJson(dir: string): Promise<string[]> {
    try {
        return (await fs.readdir(dir))
            .filter((f) => f.endsWith(".json"))
            .map((f) => join(dir, f));
    } catch (e) {
        if ((e as NodeJS.ErrnoException).code === "ENOENT") return [];
        throw e;
    }
}

async function listDirs(dir: string): Promise<string[]> {
    try {
        const out: string[] = [];
        for (const name of await fs.readdir(dir)) {
            const stat = await fs.stat(join(dir, name)).catch(() => null);
            if (stat?.isDirectory()) out.push(name);
        }
        return out;
    } catch (e) {
        if ((e as NodeJS.ErrnoException).code === "ENOENT") return [];
        throw e;
    }
}

export type MigrationSummary = {
    cliRuns: number;
    mcpRuns: number;
    slots: string[];
};

/** Migrate one state base dir (the project root, or a single slot dir). */
async function migrateBase(
    db: Database,
    baseDir: string,
    slot: string | null,
    sum: MigrationSummary,
): Promise<void> {
    const active = await readJson<ActiveRun>(join(baseDir, "active-run.json"));
    if (active) {
        insertCliRun(db, active, slot);
        sum.cliRuns++;
    }
    for (const f of await listJson(join(baseDir, "runs"))) {
        const r = await readJson<ActiveRun>(f);
        if (r) {
            insertCliRun(db, r, slot);
            sum.cliRuns++;
        }
    }
}

export async function migrateProject(
    db: Database,
    projectDir: string,
): Promise<MigrationSummary> {
    const sum: MigrationSummary = { cliRuns: 0, mcpRuns: 0, slots: [] };
    // Default base dir (no DMN_RUN_SLOT) → slot NULL.
    await migrateBase(db, projectDir, null, sum);
    // Each slots/<name>/ tree → slot <name>, isolated.
    for (const name of await listDirs(join(projectDir, "slots"))) {
        sum.slots.push(name);
        await migrateBase(db, join(projectDir, "slots", name), name, sum);
    }
    // mcp-runs/<id>/run.json → source mcp.
    for (const id of await listDirs(join(projectDir, "mcp-runs"))) {
        const rec = await readJson<RunRecord>(
            join(projectDir, "mcp-runs", id, "run.json"),
        );
        if (rec) {
            insertMcpRun(db, rec, null);
            sum.mcpRuns++;
        }
    }
    return sum;
}

if (import.meta.main) {
    const projectDir = process.argv[2];
    if (!projectDir) {
        console.error(
            "usage: bun scripts/spike-store/migrate.ts <projectDir> [outDb]",
        );
        process.exit(1);
    }
    const db = openStore(process.argv[3] ?? ":memory:");
    const sum = await migrateProject(db, projectDir);
    console.log(
        `migrated ${projectDir}: ${sum.cliRuns} cli run(s), ${sum.mcpRuns} mcp run(s), slots=[${
            sum.slots.join(", ")
        }]`,
    );
    const runs = db.query(
        `SELECT run_id, slot, source, status,
                (SELECT COUNT(*) FROM run_tasks WHERE run_tasks.run_id = runs.run_id) AS tasks
         FROM runs ORDER BY started_at`,
    ).all() as Array<
        { run_id: string; slot: string | null; source: string; status: string; tasks: number }
    >;
    for (const r of runs) {
        console.log(
            `  ${r.source}  ${r.run_id}  slot=${r.slot ?? "(default)"}  status=${r.status}  tasks=${r.tasks}`,
        );
    }
}
