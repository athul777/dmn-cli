// Pure state reducer for the board TUI. Every keystroke and async event
// becomes a `BoardAction` and the reducer is the single source of truth
// for the next render. Keeping it pure means keybinding behaviour can be
// tested without spinning up Ink (see reducer.test.ts).

import type { Issue } from "../tracker/types.ts";
import {
    BOARD_COLUMNS,
    type BoardAction,
    type BoardState,
} from "./types.ts";

export function reducer(state: BoardState, action: BoardAction): BoardState {
    switch (action.type) {
        case "LOAD_STARTED":
            return { ...state, loading: true, error: null };
        case "LOAD_FAILED":
            return { ...state, loading: false, error: action.error };
        case "ISSUES_LOADED": {
            // Preserve cursor selection by id when issues refresh — the
            // picker moving under a user's cursor is the cardinal kanban
            // bug. We re-derive the row index for the focused id after
            // sorting so insertions/removals don't snap focus to row 0.
            const focusedId = focusedIssueId(state);
            const next = {
                ...state,
                issues: action.issues,
                loading: false,
                error: null,
            };
            if (focusedId !== null) {
                relocateCursor(next, focusedId);
            } else {
                clampRowCursors(next);
            }
            return next;
        }
        case "MOVE_CURSOR": {
            // Picker has its own movement; this only fires on board view.
            if (state.picker || state.view !== "board") return state;
            const next = { ...state };
            if (action.direction === "left" || action.direction === "right") {
                const delta = action.direction === "left" ? -1 : 1;
                const max = BOARD_COLUMNS.length - 1;
                next.columnCursor = clamp(state.columnCursor + delta, 0, max);
            } else {
                const col = state.columnCursor;
                const colIssues = columnIssues(state, col);
                if (colIssues.length === 0) return state;
                const cur = state.rowCursor[col] ?? 0;
                const delta = action.direction === "up" ? -1 : 1;
                next.rowCursor = {
                    ...state.rowCursor,
                    [col]: clamp(cur + delta, 0, colIssues.length - 1),
                };
            }
            return next;
        }
        case "OPEN_DETAIL": {
            if (focusedIssue(state) === null) return state;
            return { ...state, view: "detail", detail: null, status: null };
        }
        case "DETAIL_LOADED":
            return { ...state, detail: action.extras };
        case "OPEN_REVIEW": {
            if (focusedIssue(state) === null) return state;
            return { ...state, view: "review", detail: null, status: null };
        }
        case "OPEN_HELP":
            return { ...state, view: "help" };
        case "BACK": {
            if (state.picker) return { ...state, picker: null };
            if (state.view !== "board") {
                return { ...state, view: "board", detail: null };
            }
            return state;
        }
        case "OPEN_PICKER":
            return {
                ...state,
                picker: {
                    kind: action.kind,
                    title: action.title,
                    options: action.options,
                    cursor: 0,
                },
            };
        case "PICKER_MOVE": {
            if (!state.picker) return state;
            const max = state.picker.options.length - 1;
            if (max < 0) return state;
            const delta = action.direction === "up" ? -1 : 1;
            return {
                ...state,
                picker: {
                    ...state.picker,
                    cursor: clamp(state.picker.cursor + delta, 0, max),
                },
            };
        }
        case "PICKER_CANCEL":
            return { ...state, picker: null };
        case "PICKER_SELECT":
            // The host reads the selection off `state.picker` then dispatches
            // the follow-up action (FILTER_APPLY / status transition / etc.).
            return state;
        case "FILTER_APPLY": {
            const filter = { ...state.filter };
            if (action.value === undefined || action.value === "") {
                delete filter[action.field];
            } else {
                filter[action.field] = action.value;
            }
            const next: BoardState = {
                ...state,
                filter,
                picker: null,
                rowCursor: {},
            };
            clampRowCursors(next);
            return next;
        }
        case "STATUS_MESSAGE":
            return { ...state, status: action.message };
        case "QUIT":
            return { ...state, exiting: true };
        default: {
            const _unreachable: never = action;
            throw new Error(`unhandled action: ${JSON.stringify(_unreachable)}`);
        }
    }
}

// ─────────── selectors ───────────

/** Issues belonging to a board column after applying the active filter.
 *  Sorted oldest-first so a refresh appending to the tail doesn't jump
 *  the cursor up — `relocateCursor` only does the right thing when the
 *  order is stable across reloads. */
export function columnIssues(state: BoardState, column: number): Issue[] {
    const status = BOARD_COLUMNS[column];
    const filtered = state.issues.filter((i) => i.status === status);
    return filtered.filter((i) => matchesFilter(i, state.filter)).sort(
        (a, b) => a.createdAt.localeCompare(b.createdAt),
    );
}

export function focusedIssue(state: BoardState): Issue | null {
    const col = columnIssues(state, state.columnCursor);
    const row = state.rowCursor[state.columnCursor] ?? 0;
    return col[row] ?? null;
}

export function focusedIssueId(state: BoardState): string | null {
    return focusedIssue(state)?.id ?? null;
}

function matchesFilter(
    issue: Issue,
    filter: BoardState["filter"],
): boolean {
    if (filter.project !== undefined && issue.project !== filter.project) {
        return false;
    }
    if (filter.label !== undefined && !issue.labels.includes(filter.label)) {
        return false;
    }
    if (
        filter.assignee !== undefined && issue.assignee !== filter.assignee
    ) {
        return false;
    }
    return true;
}

function clampRowCursors(state: BoardState): void {
    const next: Record<number, number> = {};
    for (let col = 0; col < BOARD_COLUMNS.length; col++) {
        const issues = columnIssues(state, col);
        if (issues.length === 0) continue;
        const cur = state.rowCursor[col] ?? 0;
        next[col] = clamp(cur, 0, issues.length - 1);
    }
    state.rowCursor = next;
}

function relocateCursor(state: BoardState, focusedId: string): void {
    for (let col = 0; col < BOARD_COLUMNS.length; col++) {
        const issues = columnIssues(state, col);
        const idx = issues.findIndex((i) => i.id === focusedId);
        if (idx >= 0) {
            state.columnCursor = col;
            state.rowCursor = { ...state.rowCursor, [col]: idx };
            return;
        }
    }
    clampRowCursors(state);
}

function clamp(n: number, lo: number, hi: number): number {
    return Math.max(lo, Math.min(hi, n));
}
