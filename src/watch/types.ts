// State + action types for the `dmn watch` TUI. The watch screen is a
// pure reducer over WatchState: file-watch refreshes, log tail reads,
// and keypress events all funnel through `WatchAction`. Keeping it pure
// means keybinding behaviour and stat aggregation can be exercised
// without mounting Ink (see reducer.test.ts).

import type { StatusFile } from "../watcher.ts";

/** Canonical status the TUI surfaces. Unifies the CLI orchestrator's
 *  `Task.status` (queued / in_progress / needs_review / done / …) and
 *  the MCP server's `McpRunStatus` (running / paused / awaiting_review /
 *  done / failed) into one display vocabulary. */
export type WatchStatus =
    | "queued"
    | "running"
    | "paused"
    | "awaiting_review"
    | "done"
    | "failed"
    | "needs_human";

/** A single in-flight (or recently terminal) run that the TUI lists.
 *  Built from on-disk state by `loadRuns()`; the component never reads
 *  state.ts / run-store.ts directly. */
export type WatchRun = {
    /** Which on-disk store the run came from. */
    source: "cli" | "mcp" | "archived";
    /** Globally unique id within a single TUI session. Encodes the
     *  source so collisions between cli/mcp runs that share an issue id
     *  can't happen. */
    runId: string;
    /** Public issue identifier (e.g. POR-213). */
    issueId: string;
    /** Workflow name or `orchestrator` for the legacy CLI driver. */
    workflow: string;
    /** Current step label — for CLI tasks the lifecycle phase
     *  (implement / review / waiting); for MCP runs the workflow name
     *  while running, otherwise the terminal status. */
    step: string;
    /** Executor variant — surfaced so users running mixed claude-code /
     *  codex fleets can tell which agent is doing the work. */
    executor: string;
    status: WatchStatus;
    /** ISO-8601 timestamp. For CLI tasks the orchestrator's run start
     *  (active-run.json has no per-task started_at). */
    startedAt: string;
    /** Null while still active. */
    endedAt: string | null;
    /** Docker container id — null for queued / MCP runs that have not
     *  yet spawned. */
    containerId: string | null;
    /** Absolute path to the run's primary log file, or null when none
     *  exists yet (queued / not-yet-started). */
    logPath: string | null;
    /** Absolute path to the per-task worktree on disk. CLI runs only —
     *  the verdict overlay reads `.dmn-status.json` and the verdict
     *  file from here. */
    worktreeDir: string | null;
    prNumber: number | null;
    error: string | null;
};

/** Aggregate counters surfaced in the bottom bar. */
export type WatchTotals = {
    running: number;
    queued: number;
    doneToday: number;
    errorsToday: number;
};

/** Top-level pane. `list` is the default; `help` and `verdict` are
 *  overlays. */
export type WatchView = "list" | "help" | "verdict";

/** Payload for the verdict overlay (`s`). Either field may be null when
 *  the agent hasn't written it yet. `error` is set when the read failed
 *  (e.g. worktree gone). */
export type VerdictOverlay = {
    statusFile: StatusFile | null;
    verdict: "approved" | "changes_needed" | null;
    error: string | null;
};

export type WatchState = {
    runs: WatchRun[];
    selectedIndex: number;
    /** Full text of the selected run's log file, most-recent first.
     *  Slice rendered by the component. */
    logBuffer: string;
    /** When true, auto-refresh the log buffer on file events; `f`
     *  toggles. */
    follow: boolean;
    view: WatchView;
    totals: WatchTotals;
    /** Transient one-line status message under the panes. */
    status: string | null;
    /** Last error from a refresh / action, surfaced inline. */
    error: string | null;
    /** True while a background fetch is in flight. */
    loading: boolean;
    /** Set when the user pressed `q`; the host unmounts on this. */
    exiting: boolean;
    /** Overlay payload — populated when `s` opened the verdict view. */
    verdict: VerdictOverlay | null;
    /** Run ID at the last selectedIndex move. Used to preserve cursor
     *  position across refreshes when the underlying list reorders. */
    selectedRunId: string | null;
};

export type WatchAction =
    | { type: "LOAD_STARTED" }
    | { type: "LOAD_FAILED"; error: string }
    | { type: "RUNS_LOADED"; runs: WatchRun[]; totals: WatchTotals }
    | { type: "MOVE_CURSOR"; direction: "up" | "down" }
    | { type: "TOGGLE_FOLLOW" }
    | { type: "LOG_LOADED"; content: string }
    | { type: "OPEN_HELP" }
    | { type: "OPEN_VERDICT"; payload: VerdictOverlay }
    | { type: "BACK" }
    | { type: "STATUS_MESSAGE"; message: string | null }
    | { type: "QUIT" };

export function initialWatchState(): WatchState {
    return {
        runs: [],
        selectedIndex: 0,
        logBuffer: "",
        follow: true,
        view: "list",
        totals: { running: 0, queued: 0, doneToday: 0, errorsToday: 0 },
        status: null,
        error: null,
        loading: false,
        exiting: false,
        verdict: null,
        selectedRunId: null,
    };
}
