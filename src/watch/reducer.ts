// Pure state reducer for the watch TUI. Every keystroke and async
// event becomes a `WatchAction` and the reducer is the single source of
// truth for the next render. Keeping it pure means keybinding behaviour
// and selection-preservation across refreshes can be tested without
// spinning up Ink (see reducer.test.ts).

import type {
    WatchAction,
    WatchRun,
    WatchState,
} from "./types.ts";

export function reducer(state: WatchState, action: WatchAction): WatchState {
    switch (action.type) {
        case "LOAD_STARTED":
            return { ...state, loading: true, error: null };

        case "LOAD_FAILED":
            return { ...state, loading: false, error: action.error };

        case "RUNS_LOADED": {
            const next: WatchState = {
                ...state,
                runs: action.runs,
                totals: action.totals,
                loading: false,
                error: null,
            };
            relocateCursor(next);
            return next;
        }

        case "MOVE_CURSOR": {
            if (state.view !== "list") return state;
            if (state.runs.length === 0) return state;
            const delta = action.direction === "up" ? -1 : 1;
            const idx = clamp(state.selectedIndex + delta, 0, state.runs.length - 1);
            const sel = state.runs[idx] ?? null;
            return {
                ...state,
                selectedIndex: idx,
                selectedRunId: sel?.runId ?? null,
                // Re-enable follow on a fresh selection so the user gets
                // the live tail by default after switching runs. Manual
                // toggle (`f`) sticks within a run.
                follow: true,
                logBuffer: "",
            };
        }

        case "TOGGLE_FOLLOW":
            return { ...state, follow: !state.follow };

        case "LOG_LOADED": {
            // Only update the log buffer in follow mode. When follow is
            // off, the user has frozen the viewport and additional file
            // events shouldn't redraw the pane.
            if (!state.follow && state.logBuffer.length > 0) return state;
            return { ...state, logBuffer: action.content };
        }

        case "OPEN_HELP":
            return { ...state, view: "help" };

        case "OPEN_VERDICT":
            return { ...state, view: "verdict", verdict: action.payload };

        case "BACK":
            return { ...state, view: "list", verdict: null };

        case "STATUS_MESSAGE":
            return { ...state, status: action.message };

        case "QUIT":
            return { ...state, exiting: true };
    }
}

/** Returns the currently focused run, or null when the list is empty. */
export function focusedRun(state: WatchState): WatchRun | null {
    if (state.runs.length === 0) return null;
    return state.runs[state.selectedIndex] ?? null;
}

/** Restore the cursor to the previously selected run id after a
 *  refresh. Cardinal TUI bug: rows insert/remove → user's cursor jumps
 *  to a different run. Preserving by id keeps the focused row stable. */
function relocateCursor(state: WatchState): void {
    if (state.runs.length === 0) {
        state.selectedIndex = 0;
        state.selectedRunId = null;
        return;
    }
    if (state.selectedRunId !== null) {
        const idx = state.runs.findIndex((r) => r.runId === state.selectedRunId);
        if (idx >= 0) {
            state.selectedIndex = idx;
            return;
        }
    }
    state.selectedIndex = clamp(state.selectedIndex, 0, state.runs.length - 1);
    state.selectedRunId = state.runs[state.selectedIndex]?.runId ?? null;
}

function clamp(n: number, min: number, max: number): number {
    if (n < min) return min;
    if (n > max) return max;
    return n;
}
