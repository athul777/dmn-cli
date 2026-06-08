// THROWAWAY spike code (DMN-5). Proves a SQLite CanonicalStore schema and a
// migration off today's ~/.dmn JSON run-state, preserving active-run and
// run-slot semantics. DMN-7 writes the production store; delete this dir then.
//
// Design (see docs/spikes/sqlite-canonicalstore-schema.md):
//   - One SQLite DB per project (~/.dmn/<project>/store.db).
//   - Run slots become a `runs.slot` column (NULL = default base dir), not a
//     separate directory tree. Isolation is row-level; WAL + short
//     transactions cover the concurrent-writer (two slotted runs) case.
//   - The two on-disk run models (ActiveRun/Task + MCP RunRecord) converge
//     onto `runs` + `run_tasks`; the three status enums map onto three axes
//     (issue lifecycle, task execution, run lifecycle).

import { Database } from "bun:sqlite";
import type {
    ActiveRun,
    RunStatus,
    RunType,
    Task,
    TaskStatus,
} from "../../src/state.ts";
import type { McpRunStatus, RunRecord } from "../../src/mcp/run-store.ts";

export const SCHEMA_SQL = `
CREATE TABLE projects (
  id          TEXT PRIMARY KEY,
  name        TEXT NOT NULL,
  description TEXT,
  created_at  TEXT,
  archived_at TEXT
);
CREATE TABLE milestones (
  id           TEXT PRIMARY KEY,
  project_id   TEXT REFERENCES projects(id),
  name         TEXT NOT NULL,
  target_date  TEXT,
  description  TEXT,
  completed_at TEXT
);
CREATE TABLE issues (
  id           TEXT PRIMARY KEY,
  native_id    TEXT,
  project_id   TEXT REFERENCES projects(id),
  milestone_id TEXT REFERENCES milestones(id),
  title        TEXT,
  description  TEXT,
  status       TEXT,          -- CanonicalStatus (board truth)
  assignee     TEXT,
  created_at   TEXT,
  updated_at   TEXT,
  completed_at TEXT,
  canceled_at  TEXT
);
CREATE TABLE issue_labels (
  issue_id TEXT NOT NULL REFERENCES issues(id),
  label    TEXT NOT NULL,
  PRIMARY KEY (issue_id, label)
);
CREATE TABLE issue_blockers (
  issue_id      TEXT NOT NULL REFERENCES issues(id),
  blocked_by_id TEXT NOT NULL,
  PRIMARY KEY (issue_id, blocked_by_id)
);
CREATE TABLE runs (
  run_id            TEXT PRIMARY KEY,
  slot              TEXT,          -- NULL = default base dir; else slot name
  source            TEXT NOT NULL, -- 'cli' | 'mcp'
  type              TEXT,          -- 'phase' | 'tasks' (cli); NULL for mcp
  linear_project_id TEXT,
  phase_branch      TEXT,
  workflow          TEXT,          -- mcp only
  status            TEXT NOT NULL, -- unified run lifecycle
  started_at        TEXT,
  ended_at          TEXT,
  failure_kind      TEXT,
  failure_step      TEXT,
  failure_message   TEXT
);
CREATE INDEX idx_runs_slot_status ON runs(slot, status);
CREATE TABLE run_tasks (
  run_id         TEXT NOT NULL REFERENCES runs(run_id),
  issue_id       TEXT NOT NULL,
  position       INTEGER NOT NULL, -- preserves Task[] order (scheduler walks it)
  slug           TEXT,
  status         TEXT NOT NULL,    -- TaskStatus (execution state)
  attempts       INTEGER NOT NULL DEFAULT 0,
  last_exit_code INTEGER,
  pr_number      INTEGER,
  container_id   TEXT,
  last_error     TEXT,
  added_at       TEXT,
  PRIMARY KEY (run_id, issue_id)
);
CREATE TABLE run_task_files (
  run_id   TEXT NOT NULL,
  issue_id TEXT NOT NULL,
  position INTEGER NOT NULL,
  path     TEXT NOT NULL,
  PRIMARY KEY (run_id, issue_id, position)
);
CREATE TABLE run_task_blockers (
  run_id        TEXT NOT NULL,
  issue_id      TEXT NOT NULL,
  position      INTEGER NOT NULL,
  blocked_by_id TEXT NOT NULL,
  PRIMARY KEY (run_id, issue_id, position)
);
CREATE TABLE run_pre_satisfied (
  run_id   TEXT NOT NULL REFERENCES runs(run_id),
  issue_id TEXT NOT NULL,
  PRIMARY KEY (run_id, issue_id)
);
CREATE TABLE events (
  id       INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id   TEXT REFERENCES runs(run_id),
  issue_id TEXT,
  ts       TEXT NOT NULL,
  type     TEXT NOT NULL,
  payload  TEXT             -- JSON
);
CREATE INDEX idx_events_run ON events(run_id);
CREATE TABLE sync_map (
  local_id        TEXT NOT NULL,
  remote_provider TEXT NOT NULL, -- 'linear' | 'jira' | ...
  remote_id       TEXT NOT NULL,
  PRIMARY KEY (local_id, remote_provider)
);
`;

/** Open (or create) a store DB, set the concurrency pragmas, install schema. */
export function openStore(path = ":memory:"): Database {
    const db = new Database(path);
    // WAL: concurrent readers + a single writer; two slotted runs writing the
    // same file serialise on short transactions rather than corrupting state.
    db.exec("PRAGMA journal_mode = WAL;");
    db.exec("PRAGMA foreign_keys = ON;");
    db.exec(SCHEMA_SQL);
    return db;
}

// ─── status reconciliation ────────────────────────────────────────────────
// MCP RunRecord carries one issue and a single status. Map it onto both the
// run-lifecycle axis (runs.status) and the task-execution axis (run_tasks).
const RUN_STATUS_FROM_MCP: Record<McpRunStatus, RunStatus> = {
    running: "running",
    paused: "halted",
    awaiting_review: "running", // run still live; the task is what's in review
    done: "complete",
    failed: "crashed",
};
const TASK_STATUS_FROM_MCP: Record<McpRunStatus, TaskStatus> = {
    running: "in_progress",
    paused: "in_progress",
    awaiting_review: "needs_review",
    done: "done",
    failed: "failed",
};

// ─── writes ─────────────────────────────────────────────────────────────────

export function insertCliRun(
    db: Database,
    run: ActiveRun,
    slot: string | null,
): void {
    const tx = db.transaction(() => {
        db.query(
            `INSERT INTO runs (run_id, slot, source, type, linear_project_id, phase_branch, workflow, status, started_at, ended_at, failure_kind, failure_step, failure_message)
             VALUES ($run_id, $slot, 'cli', $type, $lpid, $branch, NULL, $status, $started, $ended, NULL, NULL, NULL)`,
        ).run({
            $run_id: run.run_id,
            $slot: slot,
            $type: run.type,
            $lpid: run.linear_project_id,
            $branch: run.phase_branch,
            $status: run.status,
            $started: run.started_at,
            $ended: run.ended_at,
        });
        run.tasks.forEach((t, i) => insertTask(db, run.run_id, t, i));
        for (const id of run.pre_satisfied ?? []) {
            db.query(
                `INSERT INTO run_pre_satisfied (run_id, issue_id) VALUES ($r, $i)`,
            ).run({ $r: run.run_id, $i: id });
        }
    });
    tx();
}

function insertTask(db: Database, runId: string, t: Task, position: number): void {
    db.query(
        `INSERT INTO run_tasks (run_id, issue_id, position, slug, status, attempts, last_exit_code, pr_number, container_id, last_error, added_at)
         VALUES ($r, $i, $p, $slug, $status, $attempts, $exit, $pr, $cid, $err, $added)`,
    ).run({
        $r: runId,
        $i: t.id,
        $p: position,
        $slug: t.slug,
        $status: t.status,
        $attempts: t.attempts,
        $exit: t.last_exit_code,
        $pr: t.pr_number,
        $cid: t.container_id,
        $err: t.last_error,
        $added: t.added_at,
    });
    t.files_to_modify.forEach((path, i) =>
        db.query(
            `INSERT INTO run_task_files (run_id, issue_id, position, path) VALUES ($r, $i, $p, $path)`,
        ).run({ $r: runId, $i: t.id, $p: i, $path: path })
    );
    t.linear_blocked_by.forEach((b, i) =>
        db.query(
            `INSERT INTO run_task_blockers (run_id, issue_id, position, blocked_by_id) VALUES ($r, $i, $p, $b)`,
        ).run({ $r: runId, $i: t.id, $p: i, $b: b })
    );
}

export function insertMcpRun(
    db: Database,
    rec: RunRecord,
    slot: string | null,
): void {
    const tx = db.transaction(() => {
        db.query(
            `INSERT INTO runs (run_id, slot, source, type, linear_project_id, phase_branch, workflow, status, started_at, ended_at, failure_kind, failure_step, failure_message)
             VALUES ($run_id, $slot, 'mcp', NULL, NULL, NULL, $wf, $status, $started, $ended, $fk, $fs, $fm)`,
        ).run({
            $run_id: rec.run_id,
            $slot: slot,
            $wf: rec.workflow,
            $status: RUN_STATUS_FROM_MCP[rec.status],
            $started: rec.started_at,
            $ended: rec.ended_at,
            $fk: rec.failure?.kind ?? null,
            $fs: rec.failure?.step ?? null,
            $fm: rec.failure?.message ?? null,
        });
        // One run_task for the single issue the MCP run drove.
        db.query(
            `INSERT INTO run_tasks (run_id, issue_id, position, slug, status, attempts, last_exit_code, pr_number, container_id, last_error, added_at)
             VALUES ($r, $i, 0, NULL, $status, 0, NULL, $pr, NULL, NULL, $added)`,
        ).run({
            $r: rec.run_id,
            $i: rec.linear_id,
            $status: TASK_STATUS_FROM_MCP[rec.status],
            $pr: rec.pr_number,
            $added: rec.started_at,
        });
    });
    tx();
}

// ─── reads (round-trip) ───────────────────────────────────────────────────

type RunRow = {
    run_id: string;
    slot: string | null;
    type: string | null;
    linear_project_id: string | null;
    phase_branch: string | null;
    status: string;
    started_at: string | null;
    ended_at: string | null;
};
type TaskRow = {
    issue_id: string;
    slug: string | null;
    status: string;
    attempts: number;
    last_exit_code: number | null;
    pr_number: number | null;
    container_id: string | null;
    last_error: string | null;
    added_at: string | null;
};

/** Reconstruct the *active* (status='running') CLI run for a given slot.
 *  `slot IS $slot` matches NULL correctly for the default base dir. */
export function readActiveRun(db: Database, slot: string | null): ActiveRun | null {
    const row = db.query(
        `SELECT * FROM runs WHERE status = 'running' AND source = 'cli' AND slot IS $slot`,
    ).get({ $slot: slot }) as RunRow | null;
    return row ? hydrateCliRun(db, row) : null;
}

/** Reconstruct any CLI run by id (used for archived/history runs). */
export function readRun(db: Database, runId: string): ActiveRun | null {
    const row = db.query(`SELECT * FROM runs WHERE run_id = $r`).get({
        $r: runId,
    }) as RunRow | null;
    return row ? hydrateCliRun(db, row) : null;
}

function hydrateCliRun(db: Database, row: RunRow): ActiveRun {
    const taskRows = db.query(
        `SELECT * FROM run_tasks WHERE run_id = $r ORDER BY position`,
    ).all({ $r: row.run_id }) as TaskRow[];
    const tasks: Task[] = taskRows.map((tr) => ({
        id: tr.issue_id,
        slug: tr.slug ?? "",
        status: tr.status as TaskStatus,
        linear_blocked_by: (db.query(
            `SELECT blocked_by_id FROM run_task_blockers WHERE run_id = $r AND issue_id = $i ORDER BY position`,
        ).all({ $r: row.run_id, $i: tr.issue_id }) as { blocked_by_id: string }[])
            .map((x) => x.blocked_by_id),
        files_to_modify: (db.query(
            `SELECT path FROM run_task_files WHERE run_id = $r AND issue_id = $i ORDER BY position`,
        ).all({ $r: row.run_id, $i: tr.issue_id }) as { path: string }[]).map((
            x,
        ) => x.path),
        attempts: tr.attempts,
        last_exit_code: tr.last_exit_code,
        added_at: tr.added_at ?? "",
        pr_number: tr.pr_number,
        container_id: tr.container_id,
        last_error: tr.last_error,
    }));
    const pre = (db.query(
        `SELECT issue_id FROM run_pre_satisfied WHERE run_id = $r`,
    ).all({ $r: row.run_id }) as { issue_id: string }[]).map((x) => x.issue_id);
    const run: ActiveRun = {
        run_id: row.run_id,
        type: row.type as RunType,
        linear_project_id: row.linear_project_id,
        phase_branch: row.phase_branch ?? "",
        started_at: row.started_at ?? "",
        ended_at: row.ended_at,
        status: row.status as RunStatus,
        tasks,
    };
    if (pre.length > 0) run.pre_satisfied = pre;
    return run;
}
