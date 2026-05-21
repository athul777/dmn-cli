// Snapshot tests for the board renderer. These exercise the pure-render
// path through `ink-testing-library` — we seed the component with a
// fixture state and assert on the rendered frame. Behavioural tests for
// keybindings live in `reducer.test.ts`; here we only care that the
// rendered output stays stable.

import { describe, expect, it } from "bun:test";
import { createElement } from "react";
import { render } from "ink-testing-library";
import { Board, type BoardActions } from "./Board.tsx";
import { reducer } from "./reducer.ts";
import {
    type BoardState,
    initialBoardState,
} from "./types.ts";
import type { Issue } from "../tracker/types.ts";

function issue(over: Partial<Issue> = {}): Issue {
    return {
        id: over.id ?? "POR-1",
        nativeId: over.nativeId ?? "uuid-1",
        title: over.title ?? "Sample",
        description: over.description ?? "Body line 1\nBody line 2",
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

// A no-op actions stub — none of the methods should be called by the
// pure render path since we pass `interactive: false`.
const NOOP_ACTIONS: BoardActions = {
    async loadIssues() {
        return [];
    },
    async loadDetail() {
        return { pr: null, review: null };
    },
    async transitionStatus(_i, status) {
        return `→ ${status}`;
    },
    async editIssue() {
        return "";
    },
    async newIssue() {
        return "";
    },
    async startTask() {
        return "";
    },
    filterOptions() {
        return [];
    },
};

const SAMPLE_ISSUES: Issue[] = [
    issue({ id: "POR-1", status: "queued", title: "Set up CI" }),
    issue({ id: "POR-2", status: "queued", title: "Write changelog" }),
    issue({ id: "POR-3", status: "in_progress", title: "Refactor parser" }),
    issue({ id: "POR-4", status: "in_review", title: "Add docs page" }),
    issue({ id: "POR-5", status: "done", title: "Ship 0.1" }),
];

function seededState(): BoardState {
    return reducer(initialBoardState(), {
        type: "ISSUES_LOADED",
        issues: SAMPLE_ISSUES,
    });
}

// Strip ANSI escape codes so snapshots are stable across terminals.
function plain(s: string | undefined): string {
    if (!s) return "";
    return s.replace(/\[[0-9;]*m/g, "");
}

describe("Board renderer", () => {
    it("renders four columns with the expected counts", () => {
        const { lastFrame, unmount } = render(
            createElement(Board, {
                actions: NOOP_ACTIONS,
                initialState: seededState(),
                interactive: false,
            }),
        );
        const out = plain(lastFrame());
        expect(out).toContain("QUEUED (2)");
        expect(out).toContain("IN PROGRESS (1)");
        expect(out).toContain("IN REVIEW (1)");
        expect(out).toContain("DONE (1)");
        expect(out).toContain("POR-1 Set up CI");
        expect(out).toContain("POR-5 Ship 0.1");
        unmount();
    });

    it("renders an empty board with footer hint", () => {
        const { lastFrame, unmount } = render(
            createElement(Board, {
                actions: NOOP_ACTIONS,
                initialState: initialBoardState(),
                interactive: false,
            }),
        );
        const out = plain(lastFrame());
        expect(out).toContain("(empty)");
        expect(out).toContain("? for help");
        unmount();
    });

    it("renders the help overlay", () => {
        const help = reducer(initialBoardState(), { type: "OPEN_HELP" });
        const { lastFrame, unmount } = render(
            createElement(Board, {
                actions: NOOP_ACTIONS,
                initialState: help,
                interactive: false,
            }),
        );
        const out = plain(lastFrame());
        expect(out).toContain("dmn board — keybindings");
        expect(out).toContain("j / k");
        expect(out).toContain("transition status");
        expect(out).toContain("quit");
        unmount();
    });

    it("renders the detail pane for the focused issue", () => {
        const detail = reducer(seededState(), { type: "OPEN_DETAIL" });
        const { lastFrame, unmount } = render(
            createElement(Board, {
                actions: NOOP_ACTIONS,
                initialState: detail,
                interactive: false,
            }),
        );
        const out = plain(lastFrame());
        expect(out).toContain("POR-1 — Set up CI");
        expect(out).toContain("status:");
        expect(out).toContain("queued");
        expect(out).toContain("branch:");
        expect(out).toContain("por-1-set-up-ci");
        expect(out).toContain("pr:");
        expect(out).toContain("Body line 1");
        expect(out).toContain("Body line 2");
        unmount();
    });

    it("renders the review pane with verdict and inline comments", () => {
        const reviewState = reducer(
            reducer(seededState(), { type: "OPEN_REVIEW" }),
            {
                type: "DETAIL_LOADED",
                extras: {
                    pr: { number: 99, url: "https://example/pr/99" },
                    review: {
                        verdict: "changes_needed",
                        body: "please add a test",
                        comments: [
                            { path: "src/x.ts", line: 12, body: "rename this" },
                        ],
                    },
                },
            },
        );
        const { lastFrame, unmount } = render(
            createElement(Board, {
                actions: NOOP_ACTIONS,
                initialState: reviewState,
                interactive: false,
            }),
        );
        const out = plain(lastFrame());
        expect(out).toContain("verdict:");
        expect(out).toContain("changes_needed");
        expect(out).toContain("please add a test");
        expect(out).toContain("src/x.ts:12");
        expect(out).toContain("rename this");
        unmount();
    });

    it("renders the status picker overlay", () => {
        const withPicker = reducer(seededState(), {
            type: "OPEN_PICKER",
            kind: "status",
            title: "Transition to…",
            options: ["queued", "in_progress", "in_review", "done"],
        });
        const { lastFrame, unmount } = render(
            createElement(Board, {
                actions: NOOP_ACTIONS,
                initialState: withPicker,
                interactive: false,
            }),
        );
        const out = plain(lastFrame());
        expect(out).toContain("Transition to…");
        expect(out).toContain("queued");
        expect(out).toContain("in_progress");
        expect(out).toContain("Enter: select");
        unmount();
    });

    it("footer reflects active filters", () => {
        const filtered = reducer(seededState(), {
            type: "FILTER_APPLY",
            field: "project",
            value: "p1",
        });
        const { lastFrame, unmount } = render(
            createElement(Board, {
                actions: NOOP_ACTIONS,
                initialState: filtered,
                interactive: false,
            }),
        );
        const out = plain(lastFrame());
        expect(out).toContain("filter: project=p1");
        unmount();
    });
});
