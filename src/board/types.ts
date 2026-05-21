// State + action types for the kanban TUI. The board has a Redux-style
// reducer at its core so keybinding behaviour can be exercised without
// mounting Ink — the renderer is pure over `BoardState`.

import type { CanonicalStatus, Issue } from "../tracker/types.ts";
import type { Pr, PrReview } from "../vcs/types.ts";

/** Columns rendered left-to-right. Mirrors the canonical statuses an
 *  active issue passes through; `needs_human` / `canceled` are hidden by
 *  default — they show in their own filter views but would otherwise
 *  pollute the everyday "what's moving" picture. */
export const BOARD_COLUMNS: readonly CanonicalStatus[] = [
    "queued",
    "in_progress",
    "in_review",
    "done",
];

export type FilterState = {
    project?: string;
    label?: string;
    assignee?: string;
};

export type PickerKind = "status" | "filter-project" | "filter-label" | "filter-assignee";

export type PickerState = {
    kind: PickerKind;
    title: string;
    options: string[];
    cursor: number;
};

export type DetailExtras = {
    /** Open PR for the issue, fetched lazily when detail opens. */
    pr: Pr | null;
    /** Latest review payload — exposed in the review pane. */
    review: PrReview | null;
};

export type ViewMode = "board" | "detail" | "review" | "help";

export type BoardState = {
    issues: Issue[];
    /** Column index (0..BOARD_COLUMNS.length-1). */
    columnCursor: number;
    /** Cursor row per column, keyed by column index. */
    rowCursor: Record<number, number>;
    view: ViewMode;
    picker: PickerState | null;
    filter: FilterState;
    detail: DetailExtras | null;
    /** Transient one-line status message under the board. */
    status: string | null;
    /** Last error from a refresh / mutation, surfaced inline. */
    error: string | null;
    /** True while a background fetch is in flight. */
    loading: boolean;
    /** Set when the user pressed `q`; the host unmounts on this. */
    exiting: boolean;
};

export type BoardAction =
    | { type: "ISSUES_LOADED"; issues: Issue[] }
    | { type: "LOAD_FAILED"; error: string }
    | { type: "LOAD_STARTED" }
    | { type: "MOVE_CURSOR"; direction: "up" | "down" | "left" | "right" }
    | { type: "OPEN_DETAIL" }
    | { type: "DETAIL_LOADED"; extras: DetailExtras }
    | { type: "OPEN_REVIEW" }
    | { type: "OPEN_HELP" }
    | { type: "BACK" }
    | {
        type: "OPEN_PICKER";
        kind: PickerKind;
        title: string;
        options: string[];
    }
    | { type: "PICKER_MOVE"; direction: "up" | "down" }
    | { type: "PICKER_CANCEL" }
    | { type: "PICKER_SELECT" }
    | { type: "FILTER_APPLY"; field: keyof FilterState; value: string | undefined }
    | { type: "STATUS_MESSAGE"; message: string | null }
    | { type: "QUIT" };

export function initialBoardState(): BoardState {
    return {
        issues: [],
        columnCursor: 0,
        rowCursor: {},
        view: "board",
        picker: null,
        filter: {},
        detail: null,
        status: null,
        error: null,
        loading: false,
        exiting: false,
    };
}
