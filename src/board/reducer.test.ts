// Reducer-level tests for the board TUI. These exercise every keybinding
// path that mutates state without spinning up Ink — the rendering tests
// in Board.test.tsx cover the visual surface.

import { describe, expect, it } from "bun:test";
import type { Issue } from "../tracker/types.ts";
import { columnIssues, focusedIssue, reducer } from "./reducer.ts";
import {
    BOARD_COLUMNS,
    type BoardAction,
    type BoardState,
    initialBoardState,
} from "./types.ts";

function issue(over: Partial<Issue> = {}): Issue {
    return {
        id: over.id ?? "POR-1",
        nativeId: over.nativeId ?? "uuid-1",
        title: over.title ?? "Sample",
        description: over.description ?? "",
        status: over.status ?? "queued",
        labels: over.labels ?? [],
        assignee: over.assignee ?? null,
        blockers: over.blockers ?? [],
        project: over.project ?? null,
        milestone: over.milestone ?? null,
        createdAt: over.createdAt ?? "2026-01-01T00:00:00Z",
        updatedAt: over.updatedAt ?? "2026-01-01T00:00:00Z",
        completedAt: over.completedAt ?? null,
        canceledAt: over.canceledAt ?? null,
    };
}

function dispatch(state: BoardState, ...actions: BoardAction[]): BoardState {
    return actions.reduce((s, a) => reducer(s, a), state);
}

const SAMPLE_ISSUES: Issue[] = [
    issue({ id: "POR-1", status: "queued", title: "q-1", createdAt: "2026-01-01" }),
    issue({ id: "POR-2", status: "queued", title: "q-2", createdAt: "2026-01-02" }),
    issue({ id: "POR-3", status: "in_progress", title: "p-1", createdAt: "2026-01-03" }),
    issue({ id: "POR-4", status: "in_review", title: "r-1", createdAt: "2026-01-04" }),
    issue({ id: "POR-5", status: "done", title: "d-1", createdAt: "2026-01-05" }),
];

describe("reducer: load + selectors", () => {
    it("populates issues and sorts columns by createdAt", () => {
        const s = dispatch(initialBoardState(), {
            type: "ISSUES_LOADED",
            issues: SAMPLE_ISSUES,
        });
        expect(columnIssues(s, 0).map((i) => i.id)).toEqual(["POR-1", "POR-2"]);
        expect(columnIssues(s, 1).map((i) => i.id)).toEqual(["POR-3"]);
        expect(columnIssues(s, 2).map((i) => i.id)).toEqual(["POR-4"]);
        expect(columnIssues(s, 3).map((i) => i.id)).toEqual(["POR-5"]);
    });

    it("focusedIssue returns the cursor's issue", () => {
        const s = dispatch(initialBoardState(), {
            type: "ISSUES_LOADED",
            issues: SAMPLE_ISSUES,
        });
        expect(focusedIssue(s)?.id).toBe("POR-1");
    });

    it("LOAD_STARTED + LOAD_FAILED toggle loading/error", () => {
        let s = dispatch(initialBoardState(), { type: "LOAD_STARTED" });
        expect(s.loading).toBe(true);
        s = dispatch(s, { type: "LOAD_FAILED", error: "boom" });
        expect(s.loading).toBe(false);
        expect(s.error).toBe("boom");
    });
});

describe("reducer: cursor movement", () => {
    const seeded = dispatch(initialBoardState(), {
        type: "ISSUES_LOADED",
        issues: SAMPLE_ISSUES,
    });

    it("right/left switch columns", () => {
        let s = dispatch(seeded, {
            type: "MOVE_CURSOR",
            direction: "right",
        });
        expect(s.columnCursor).toBe(1);
        expect(focusedIssue(s)?.id).toBe("POR-3");
        s = dispatch(s, { type: "MOVE_CURSOR", direction: "left" });
        expect(s.columnCursor).toBe(0);
        expect(focusedIssue(s)?.id).toBe("POR-1");
    });

    it("right past the last column clamps", () => {
        let s = seeded;
        for (let i = 0; i < 10; i++) {
            s = dispatch(s, { type: "MOVE_CURSOR", direction: "right" });
        }
        expect(s.columnCursor).toBe(BOARD_COLUMNS.length - 1);
    });

    it("down/up move within the active column", () => {
        let s = dispatch(seeded, { type: "MOVE_CURSOR", direction: "down" });
        expect(s.rowCursor[0]).toBe(1);
        expect(focusedIssue(s)?.id).toBe("POR-2");
        s = dispatch(s, { type: "MOVE_CURSOR", direction: "up" });
        expect(s.rowCursor[0]).toBe(0);
        expect(focusedIssue(s)?.id).toBe("POR-1");
    });

    it("down on an empty column is a no-op", () => {
        const empty = dispatch(initialBoardState(), {
            type: "ISSUES_LOADED",
            issues: [],
        });
        const s = dispatch(empty, { type: "MOVE_CURSOR", direction: "down" });
        expect(s).toEqual(empty);
    });

    it("movement is ignored while a picker is open", () => {
        const withPicker = dispatch(seeded, {
            type: "OPEN_PICKER",
            kind: "status",
            title: "Transition to…",
            options: ["queued", "in_progress"],
        });
        const after = dispatch(withPicker, {
            type: "MOVE_CURSOR",
            direction: "right",
        });
        expect(after.columnCursor).toBe(withPicker.columnCursor);
    });
});

describe("reducer: detail/help/back", () => {
    const seeded = dispatch(initialBoardState(), {
        type: "ISSUES_LOADED",
        issues: SAMPLE_ISSUES,
    });

    it("OPEN_DETAIL switches view; BACK returns to board", () => {
        const detail = dispatch(seeded, { type: "OPEN_DETAIL" });
        expect(detail.view).toBe("detail");
        const back = dispatch(detail, { type: "BACK" });
        expect(back.view).toBe("board");
    });

    it("OPEN_HELP / BACK roundtrip", () => {
        const h = dispatch(seeded, { type: "OPEN_HELP" });
        expect(h.view).toBe("help");
        expect(dispatch(h, { type: "BACK" }).view).toBe("board");
    });

    it("BACK with picker open clears picker, not view", () => {
        const s = dispatch(seeded, { type: "OPEN_DETAIL" }, {
            type: "OPEN_PICKER",
            kind: "status",
            title: "x",
            options: ["a"],
        });
        const back = dispatch(s, { type: "BACK" });
        expect(back.view).toBe("detail");
        expect(back.picker).toBeNull();
    });

    it("OPEN_DETAIL on an empty column is a no-op", () => {
        const empty = dispatch(initialBoardState(), {
            type: "ISSUES_LOADED",
            issues: [],
        });
        const s = dispatch(empty, { type: "OPEN_DETAIL" });
        expect(s.view).toBe("board");
    });

    it("DETAIL_LOADED merges extras into state", () => {
        const detail = dispatch(seeded, { type: "OPEN_DETAIL" });
        const filled = dispatch(detail, {
            type: "DETAIL_LOADED",
            extras: {
                pr: { number: 42 },
                review: { verdict: "approved", body: "lgtm", comments: [] },
            },
        });
        expect(filled.detail?.pr?.number).toBe(42);
        expect(filled.detail?.review?.verdict).toBe("approved");
    });
});

describe("reducer: picker", () => {
    const seeded = dispatch(initialBoardState(), {
        type: "ISSUES_LOADED",
        issues: SAMPLE_ISSUES,
    });

    it("OPEN_PICKER + PICKER_MOVE down/up clamp", () => {
        let s = dispatch(seeded, {
            type: "OPEN_PICKER",
            kind: "status",
            title: "→",
            options: ["queued", "in_progress", "in_review", "done"],
        });
        expect(s.picker?.cursor).toBe(0);
        s = dispatch(s, { type: "PICKER_MOVE", direction: "down" });
        expect(s.picker?.cursor).toBe(1);
        for (let i = 0; i < 10; i++) {
            s = dispatch(s, { type: "PICKER_MOVE", direction: "down" });
        }
        expect(s.picker?.cursor).toBe(3);
        s = dispatch(s, { type: "PICKER_MOVE", direction: "up" });
        expect(s.picker?.cursor).toBe(2);
    });

    it("PICKER_CANCEL clears the picker", () => {
        const s = dispatch(seeded, {
            type: "OPEN_PICKER",
            kind: "filter-project",
            title: "x",
            options: ["a", "b"],
        }, { type: "PICKER_CANCEL" });
        expect(s.picker).toBeNull();
    });
});

describe("reducer: filter", () => {
    const issues: Issue[] = [
        issue({ id: "A", status: "queued", project: "p1", labels: ["foo"] }),
        issue({ id: "B", status: "queued", project: "p2", labels: ["bar"] }),
        issue({ id: "C", status: "queued", project: "p1", labels: ["bar"] }),
    ];
    const seeded = dispatch(initialBoardState(), {
        type: "ISSUES_LOADED",
        issues,
    });

    it("FILTER_APPLY project keeps only matching issues", () => {
        const s = dispatch(seeded, {
            type: "FILTER_APPLY",
            field: "project",
            value: "p1",
        });
        expect(columnIssues(s, 0).map((i) => i.id)).toEqual(["A", "C"]);
    });

    it("FILTER_APPLY label is independent", () => {
        const s = dispatch(seeded, {
            type: "FILTER_APPLY",
            field: "label",
            value: "bar",
        });
        expect(columnIssues(s, 0).map((i) => i.id)).toEqual(["B", "C"]);
    });

    it("FILTER_APPLY with undefined value clears the field", () => {
        let s = dispatch(seeded, {
            type: "FILTER_APPLY",
            field: "project",
            value: "p1",
        });
        s = dispatch(s, {
            type: "FILTER_APPLY",
            field: "project",
            value: undefined,
        });
        expect(s.filter.project).toBeUndefined();
        expect(columnIssues(s, 0).map((i) => i.id)).toEqual(["A", "B", "C"]);
    });
});

describe("reducer: cursor preservation across reloads", () => {
    it("keeps the focused issue under the cursor after a reload", () => {
        let s = dispatch(initialBoardState(), {
            type: "ISSUES_LOADED",
            issues: SAMPLE_ISSUES,
        });
        s = dispatch(s, { type: "MOVE_CURSOR", direction: "down" });
        // Cursor on POR-2 in column 0.
        const reloaded = dispatch(s, {
            type: "ISSUES_LOADED",
            issues: [
                issue({ id: "POR-NEW", status: "queued", createdAt: "2025-12-31" }),
                ...SAMPLE_ISSUES,
            ],
        });
        // POR-2 is now at row 2 because POR-NEW sorts first.
        expect(focusedIssue(reloaded)?.id).toBe("POR-2");
    });

    it("clamps the cursor when the focused issue disappears", () => {
        let s = dispatch(initialBoardState(), {
            type: "ISSUES_LOADED",
            issues: SAMPLE_ISSUES,
        });
        s = dispatch(s, { type: "MOVE_CURSOR", direction: "down" });
        // Now drop POR-2 entirely.
        const reloaded = dispatch(s, {
            type: "ISSUES_LOADED",
            issues: SAMPLE_ISSUES.filter((i) => i.id !== "POR-2"),
        });
        expect(focusedIssue(reloaded)?.id).toBe("POR-1");
    });
});

describe("reducer: status + quit", () => {
    it("STATUS_MESSAGE sets and clears the footer string", () => {
        let s = dispatch(initialBoardState(), {
            type: "STATUS_MESSAGE",
            message: "hi",
        });
        expect(s.status).toBe("hi");
        s = dispatch(s, { type: "STATUS_MESSAGE", message: null });
        expect(s.status).toBeNull();
    });

    it("QUIT marks exiting", () => {
        const s = dispatch(initialBoardState(), { type: "QUIT" });
        expect(s.exiting).toBe(true);
    });
});
