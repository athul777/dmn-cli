// Top-level Board component. Owns the reducer, the input handler, the
// refresh loop, and the suspended-subprocess actions for `e`, `n`, and
// `s`. The component itself is pure-ish — its only side-effects are the
// effects required to talk to the host shell. Tests render this through
// `ink-testing-library` with stub `actions` / `refresh` to exercise the
// rendering paths without touching the network or `$EDITOR`.

import { Box, Text, useApp, useInput } from "ink";
import { useEffect, useReducer, type ReactElement } from "react";
import { reducer } from "./reducer.ts";
import {
    BOARD_COLUMNS,
    initialBoardState,
    type BoardAction,
    type BoardState,
    type FilterState,
} from "./types.ts";
import { focusedIssue } from "./reducer.ts";
import { Columns } from "./columns.tsx";
import { Detail } from "./detail.tsx";
import { Help } from "./help.tsx";
import { Picker } from "./picker.tsx";
import { Footer } from "./footer.tsx";
import type { Issue, CanonicalStatus } from "../tracker/types.ts";

/** Side-effecting operations the host injects into the component. Kept
 *  as a single seam so tests can hand in jest-style stubs and the
 *  in-CLI host can wire them to the real tracker / vcs / subprocess
 *  layer. None of these throw — they return promises that resolve to a
 *  user-facing status message (or null when there's nothing to say). */
export type BoardActions = {
    loadIssues(): Promise<Issue[]>;
    loadDetail(issue: Issue): Promise<{
        pr: import("../vcs/types.ts").Pr | null;
        review: import("../vcs/types.ts").PrReview | null;
    }>;
    transitionStatus(issue: Issue, status: CanonicalStatus): Promise<string>;
    /** Suspend Ink and run `$EDITOR` (issue edit / new). The host calls
     *  `suspend` before and `resume` after; the component never does I/O
     *  with the terminal directly. */
    editIssue(issue: Issue): Promise<string>;
    newIssue(): Promise<string>;
    /** Spawn `dmn run <id>` in the background. Returns a status message
     *  so the user gets confirmation in the footer. */
    startTask(issue: Issue): Promise<string>;
    /** Distinct filter option pools so the picker shows the right
     *  candidates per filter type. */
    filterOptions(field: keyof FilterState, issues: Issue[]): string[];
};

export type RefreshSource = {
    /** Register a callback fired whenever the refresh source decides
     *  the issue set may have changed. */
    subscribe(onChange: () => void): () => void;
};

type Props = {
    actions: BoardActions;
    refresh?: RefreshSource;
    /** Initial state seed (test entry point). When omitted, the
     *  component runs a load on mount via `actions.loadIssues`. */
    initialState?: BoardState;
    /** Bypass the input listener — handy in snapshot tests so reading
     *  stdin doesn't keep the Ink process alive past the assertion. */
    interactive?: boolean;
};

export function Board(
    { actions, refresh, initialState, interactive = true }: Props,
): ReactElement {
    const [state, dispatch] = useReducer(reducer, initialState ?? initialBoardState());
    const app = useApp();

    useEffect(() => {
        let cancelled = false;
        const refreshIssues = async () => {
            dispatch({ type: "LOAD_STARTED" });
            try {
                const issues = await actions.loadIssues();
                if (!cancelled) dispatch({ type: "ISSUES_LOADED", issues });
            } catch (e) {
                if (!cancelled) {
                    dispatch({ type: "LOAD_FAILED", error: (e as Error).message });
                }
            }
        };
        // Skip the initial load when the host seeded fixture state (the
        // test path) — otherwise the stub would clobber the snapshot
        // fixture mid-render.
        if (!initialState) void refreshIssues();
        const unsub = refresh?.subscribe(() => void refreshIssues());
        return () => {
            cancelled = true;
            unsub?.();
        };
    }, [actions, refresh, initialState]);

    // Load the PR + review payload lazily when the detail / review pane
    // opens. Keeps board-load fast (the common case) and only pays the
    // PR-API round trip when the user actually asks for it.
    useEffect(() => {
        if (state.view !== "detail" && state.view !== "review") return;
        if (state.detail !== null) return;
        const issue = focusedIssue(state);
        if (!issue) return;
        let cancelled = false;
        void (async () => {
            try {
                const extras = await actions.loadDetail(issue);
                if (!cancelled) dispatch({ type: "DETAIL_LOADED", extras });
            } catch (e) {
                if (!cancelled) {
                    dispatch({
                        type: "DETAIL_LOADED",
                        extras: { pr: null, review: null },
                    });
                    dispatch({
                        type: "STATUS_MESSAGE",
                        message: `detail load failed: ${(e as Error).message}`,
                    });
                }
            }
        })();
        return () => {
            cancelled = true;
        };
    }, [state.view, state.detail, state.columnCursor, state.rowCursor, actions, state]);

    useEffect(() => {
        if (state.exiting) app.exit();
    }, [state.exiting, app]);

    useBoardInput(state, dispatch, actions, interactive);

    return (
        <Box flexDirection="column">
            {state.view === "board" ? (
                <>
                    <Columns state={state} />
                    <Footer
                        filter={state.filter}
                        status={state.status}
                        error={state.error}
                        loading={state.loading}
                    />
                </>
            ) : null}
            {state.view === "help" ? <Help /> : null}
            {(state.view === "detail" || state.view === "review") &&
                (() => {
                    const issue = focusedIssue(state);
                    if (!issue) return <Text color="red">no issue selected</Text>;
                    return (
                        <Detail
                            issue={issue}
                            pr={state.detail?.pr ?? null}
                            review={state.detail?.review ?? null}
                            mode={state.view}
                        />
                    );
                })()}
            {state.picker ? <Picker picker={state.picker} /> : null}
        </Box>
    );
}

function useBoardInput(
    state: BoardState,
    dispatch: (action: BoardAction) => void,
    actions: BoardActions,
    isActive: boolean,
): void {
    useInput((input, key) => {
        // Picker captures input first so j/k inside the picker don't
        // also move the board cursor underneath.
        if (state.picker) {
            if (key.escape) {
                dispatch({ type: "PICKER_CANCEL" });
                return;
            }
            if (input === "j" || key.downArrow) {
                dispatch({ type: "PICKER_MOVE", direction: "down" });
                return;
            }
            if (input === "k" || key.upArrow) {
                dispatch({ type: "PICKER_MOVE", direction: "up" });
                return;
            }
            if (key.return) {
                handlePickerSelect(state, dispatch, actions);
                return;
            }
            return;
        }

        if (state.view === "help") {
            if (key.escape || input === "?" || input === "q") {
                dispatch({ type: "BACK" });
            }
            return;
        }

        if (state.view === "detail" || state.view === "review") {
            if (key.escape) {
                dispatch({ type: "BACK" });
                return;
            }
            if (input === "r" && state.view === "detail") {
                dispatch({ type: "OPEN_REVIEW" });
                return;
            }
            if (key.return && state.view === "review") {
                dispatch({ type: "OPEN_DETAIL" });
                return;
            }
            return;
        }

        // Board view
        if (input === "q") {
            dispatch({ type: "QUIT" });
            return;
        }
        if (input === "?") {
            dispatch({ type: "OPEN_HELP" });
            return;
        }
        if (input === "j" || key.downArrow) {
            dispatch({ type: "MOVE_CURSOR", direction: "down" });
            return;
        }
        if (input === "k" || key.upArrow) {
            dispatch({ type: "MOVE_CURSOR", direction: "up" });
            return;
        }
        if (input === "h" || key.leftArrow) {
            dispatch({ type: "MOVE_CURSOR", direction: "left" });
            return;
        }
        if (input === "l" || key.rightArrow) {
            dispatch({ type: "MOVE_CURSOR", direction: "right" });
            return;
        }
        if (key.return) {
            dispatch({ type: "OPEN_DETAIL" });
            return;
        }
        if (input === "r") {
            dispatch({ type: "OPEN_REVIEW" });
            return;
        }
        if (input === "t") {
            dispatch({
                type: "OPEN_PICKER",
                kind: "status",
                title: "Transition to…",
                options: [...BOARD_COLUMNS],
            });
            return;
        }
        if (input === "f") {
            dispatch({
                type: "OPEN_PICKER",
                kind: "filter-project",
                title: "Filter by…",
                options: ["project", "label", "assignee", "(clear)"],
            });
            return;
        }
        if (input === "e") {
            const issue = focusedIssue(state);
            if (!issue) return;
            void runSuspended(() => actions.editIssue(issue), dispatch);
            return;
        }
        if (input === "n") {
            void runSuspended(() => actions.newIssue(), dispatch);
            return;
        }
        if (input === "s") {
            const issue = focusedIssue(state);
            if (!issue) return;
            void (async () => {
                try {
                    const msg = await actions.startTask(issue);
                    dispatch({ type: "STATUS_MESSAGE", message: msg });
                } catch (e) {
                    dispatch({
                        type: "STATUS_MESSAGE",
                        message: `start failed: ${(e as Error).message}`,
                    });
                }
            })();
            return;
        }
    }, { isActive });
}

function handlePickerSelect(
    state: BoardState,
    dispatch: (action: BoardAction) => void,
    actions: BoardActions,
): void {
    if (!state.picker) return;
    const selected = state.picker.options[state.picker.cursor];
    if (selected === undefined) return;
    const kind = state.picker.kind;

    if (kind === "status") {
        const issue = focusedIssue(state);
        if (!issue) {
            dispatch({ type: "PICKER_CANCEL" });
            return;
        }
        void (async () => {
            try {
                const msg = await actions.transitionStatus(
                    issue,
                    selected as CanonicalStatus,
                );
                dispatch({ type: "STATUS_MESSAGE", message: msg });
            } catch (e) {
                dispatch({
                    type: "STATUS_MESSAGE",
                    message: `transition failed: ${(e as Error).message}`,
                });
            } finally {
                dispatch({ type: "PICKER_CANCEL" });
                // Optimistic reload — the tracker has the new state.
                try {
                    const issues = await actions.loadIssues();
                    dispatch({ type: "ISSUES_LOADED", issues });
                } catch {
                    /* swallow — last error already surfaced */
                }
            }
        })();
        return;
    }

    if (kind === "filter-project") {
        if (selected === "(clear)") {
            dispatch({ type: "FILTER_APPLY", field: "project", value: undefined });
            dispatch({ type: "FILTER_APPLY", field: "label", value: undefined });
            dispatch({ type: "FILTER_APPLY", field: "assignee", value: undefined });
            return;
        }
        const field = selected as keyof FilterState;
        const options = actions.filterOptions(field, state.issues);
        dispatch({
            type: "OPEN_PICKER",
            kind: field === "project"
                ? "filter-project"
                : field === "label"
                ? "filter-label"
                : "filter-assignee",
            title: `${field}: choose value (or '(clear)')`,
            options: [...options, "(clear)"],
        });
        // OPEN_PICKER resets cursor; switching kind mid-picker is the
        // intentional UX so the user doesn't have to press `f` twice.
        return;
    }

    if (
        kind === "filter-label" ||
        kind === "filter-assignee"
    ) {
        const field: keyof FilterState = kind === "filter-label"
            ? "label"
            : "assignee";
        dispatch({
            type: "FILTER_APPLY",
            field,
            value: selected === "(clear)" ? undefined : selected,
        });
        return;
    }

    // Exhaustiveness — unreachable for known kinds.
    dispatch({ type: "PICKER_CANCEL" });
}

async function runSuspended(
    op: () => Promise<string>,
    dispatch: (action: BoardAction) => void,
): Promise<void> {
    try {
        const msg = await op();
        dispatch({ type: "STATUS_MESSAGE", message: msg });
    } catch (e) {
        dispatch({
            type: "STATUS_MESSAGE",
            message: `error: ${(e as Error).message}`,
        });
    }
}
