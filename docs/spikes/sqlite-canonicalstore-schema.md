# Spike: SQLite CanonicalStore schema + migration (DMN-5)

**Status:** complete · **Implements input for:** DMN-7 (production store), DMN-8 (real migration/cutover)

De-risks the v2 move to a SQLite **CanonicalStore** as the source of truth. Settles the schema and proves a migration off today's `~/.dmn/*.json` run-state without losing **active-run** or **run-slot** semantics. Proof code lives in `scripts/spike-store/` (throwaway — DMN-7 writes the real store and deletes that dir).

## Decision summary

1. **One SQLite DB per project** — `~/.dmn/<project>/store.db`. Holds project-global entities (projects/milestones/issues) *and* runs. Aligns with the PRD's "per-repo, local-first canonical store."
2. **Run slots become a `runs.slot` column, not a directory tree.** `NULL` = the default base dir; a non-null value = a named slot. Isolation is row-level (`WHERE slot IS ?`), and WAL + short transactions cover the concurrent-writer case (two slotted runs of the same project). This replaces today's `slots/<name>/` filesystem isolation.
3. **The two on-disk run models converge** onto `runs` + `run_tasks`, distinguished by a `source` column (`cli` | `mcp`).
4. **The three status enums map onto three orthogonal axes** (issue lifecycle / task execution / run lifecycle) — see below.

## What we're migrating from

dmn has **two** independent on-disk run-state representations today:

| Model | Source | On disk | Shape |
|---|---|---|---|
| CLI orchestrator run | `src/state.ts` | `~/.dmn/<project>/active-run.json` + `runs/<id>.json`; slots under `slots/<name>/` | `ActiveRun` + `Task[]` + `pre_satisfied` |
| MCP-driven run | `src/mcp/run-store.ts` | `~/.dmn/<project>/mcp-runs/<id>/run.json` (+ `log`, `halt`) | `RunRecord` (one issue per run) |

…and **three** status enums:

- `TaskStatus` — `queued · in_progress · needs_review · done · needs_human · failed`
- `McpRunStatus` — `running · paused · awaiting_review · done · failed`
- `CanonicalStatus` (tracker) — `queued · in_progress · in_review · done · needs_human · canceled`

## The three-enum reconciliation

They aren't one enum — they're **three axes**:

| Axis | Lives on | Vocabulary | Notes |
|---|---|---|---|
| **Issue lifecycle** (board truth) | `issues.status` | `CanonicalStatus` | What the tracker/board shows. Filled by sync (DMN-17), not by run-state migration. |
| **Task execution** (within a run) | `run_tasks.status` | `TaskStatus` | Per-task progress. Reflects up to the issue: `needs_review → in_review`, `failed/needs_human → needs_human`, others 1:1. |
| **Run lifecycle** | `runs.status` | `RunStatus` (`running · complete · complete-with-failures · halted · crashed`) | Whether the orchestration run is live/finished. |

`McpRunStatus` is a *per-issue* status that straddles run + task; the migration projects it onto **both** axes:

| `McpRunStatus` | → `runs.status` | → `run_tasks.status` (single task) |
|---|---|---|
| `running` | `running` | `in_progress` |
| `awaiting_review` | `running` | `needs_review` |
| `paused` | `halted` | `in_progress` |
| `done` | `complete` | `done` |
| `failed` | `crashed` | `failed` |

`RunRecord.failure` (`RunFailure`) is preserved in `runs.failure_kind / failure_step / failure_message`; `RunRecord.workflow` in `runs.workflow`.

## Proposed schema

Full DDL in `scripts/spike-store/store.ts` (`SCHEMA_SQL`). Tables and the key columns:

- **`projects`** `(id PK, name, description, created_at, archived_at)`
- **`milestones`** `(id PK, project_id→projects, name, target_date, description, completed_at)`
- **`issues`** `(id PK, native_id, project_id, milestone_id, title, description, status /*CanonicalStatus*/, assignee, created_at, updated_at, completed_at, canceled_at)`
  - **`issue_labels`** `(issue_id, label)` · **`issue_blockers`** `(issue_id, blocked_by_id)` — the dependency DAG
- **`runs`** `(run_id PK, slot, source 'cli'|'mcp', type, linear_project_id, phase_branch, workflow, status /*RunStatus*/, started_at, ended_at, failure_kind, failure_step, failure_message)` — **unifies `ActiveRun` + `RunRecord`**. Index on `(slot, status)`.
- **`run_tasks`** `(run_id, issue_id, position, slug, status /*TaskStatus*/, attempts, last_exit_code, pr_number, container_id, last_error, added_at, PK(run_id, issue_id))`
  - **`run_task_files`** `(run_id, issue_id, position, path)` — `files_to_modify`, ordered
  - **`run_task_blockers`** `(run_id, issue_id, position, blocked_by_id)` — the snapshot's per-task `linear_blocked_by`
  - **`run_pre_satisfied`** `(run_id, issue_id)` — `ActiveRun.pre_satisfied`
- **`events`** `(id PK, run_id, issue_id, ts, type, payload /*JSON*/)` — domain events; shape firms up with DMN-9, modeled here.
- **`sync_map`** `(local_id, remote_provider, remote_id, PK(local_id, remote_provider))` — local↔remote id mapping; **modeled only**, DMN-17 populates it.

### "Active run" stops being a special file

Today `active-run.json` is *the* live run; history lives in `runs/`. In the store there's no distinguished file — the active run for a slot is just:

```sql
SELECT * FROM runs WHERE status = 'running' AND source = 'cli' AND slot IS ?;
```

`position` on `run_tasks` preserves `Task[]` order, which the scheduler relies on (`pickNext` walks the array in order).

## Atomic-write & concurrency strategy

- **Today:** every writer does tmp-file + `rename()` (atomic on POSIX). Each slot is a separate file tree, so writers never contend.
- **Store:** `PRAGMA journal_mode = WAL` (concurrent readers + a single writer) + per-operation transactions. Two slotted runs now share one `store.db` but write **disjoint rows** (distinct `run_id`/`slot`), serialized by SQLite's write lock. DMN-7 should additionally set `PRAGMA busy_timeout` (e.g. 5000 ms) so a brief lock contention retries instead of erroring, and `PRAGMA synchronous = NORMAL` (the durable-and-fast pairing with WAL).
- Slot isolation is preserved by construction: reads/writes are scoped by `slot`, so slot A and slot B never observe or clobber each other's run.

## Backward-compat plan (executed by DMN-8, not here)

1. DMN-7 ships `CanonicalStore` behind a repository interface (no call-site changes).
2. DMN-8 migrates existing `~/.dmn/<project>/` JSON → `store.db` on first launch (idempotent; keep the JSON as a `.bak` until a release passes), then repoints `state.ts`'s `readActiveRun` / `writeActiveRun` / `archiveRun` and the MCP `FsRunStore` onto the store **behind their current signatures** so the orchestrator and MCP server are unaffected.
3. If `store.db` is absent, fall back to reading JSON during the transition window.

## Proof

`scripts/spike-store/` — schema (`store.ts`), dir-walking migration + CLI (`migrate.ts`), reproducible test (`migration.test.ts`).

- **Round-trip test** (`bun test scripts/spike-store/migration.test.ts`) — builds a fixture tree (base active run, history, a named slot `alpha`, an MCP run), migrates it, and asserts: the default-slot and `alpha`-slot active runs each round-trip field-for-field; the two resolve to **different** runs (isolation); history is preserved but not "active"; the MCP `awaiting_review` run maps to run `running` + task `needs_review`. **14 assertions, green.**
- **Real on-disk data** (`bun scripts/spike-store/migrate.ts ~/.dmn/<project>`):
  - `mandala` → **21 runs** imported (20 `complete` history + 1 live `running` active run with 5 tasks; largest history run = 27 tasks).
  - `plexx` → **7 runs** imported (history; up to 19 tasks).
  - No `slots/` or `mcp-runs/` exist on disk yet, so those paths are covered by the synthetic fixture.

## Notes / open items for DMN-7

- The run-state JSON carries only task **ids**, not full issue records — so migration leaves `issues`/`projects`/`milestones` sparse. They're populated by the tracker sync (DMN-17), not by this migration. DMN-7 builds the CRUD; the migration only needs `runs`/`run_tasks`.
- Run history is unbounded (mandala already has 20+). Consider a retention/prune policy — out of scope here, flag for later.
- `events` payload is JSON-as-text for the spike; DMN-9 settles the typed event union and may want per-type columns or a typed view.
