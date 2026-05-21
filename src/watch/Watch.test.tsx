// Snapshot tests for the watch renderer. Exercises the pure-render
// path through `ink-testing-library`: seed the component with fixture
// state and assert on the rendered frame. Behavioural tests for
// keybindings live in reducer.test.ts.

import { describe, expect, it } from "bun:test";
import { createElement } from "react";
import { render } from "ink-testing-library";
import { Watch, type WatchActions } from "./Watch.tsx";
import { reducer } from "./reducer.ts";
import {
    initialWatchState,
    type WatchRun,
    type WatchState,
} from "./types.ts";

function run(over: Partial<WatchRun> = {}): WatchRun {
    return {
        source: "cli",
        runId: "cli:run-1:POR-1",
        issueId: "POR-1",
        workflow: "orchestrator",
        step: "implement",
        executor: "claude-code",
        status: "running",
        startedAt: new Date(Date.now() - 90_000).toISOString(),
        endedAt: null,
        containerId: "c1234567890abc",
        logPath: null,
        worktreeDir: null,
        prNumber: 42,
        error: null,
        ...over,
    };
}

const NOOP_ACTIONS: WatchActions = {
    async loadRuns() {
        return {
            runs: [],
            totals: { running: 0, queued: 0, doneToday: 0, errorsToday: 0 },
        };
    },
    async loadLog() {
        return "";
    },
    async openIssue() {
        return "";
    },
    async showDiff() {
        return "";
    },
    async pauseRun() {
        return "";
    },
    async killRun() {
        return "";
    },
    async readVerdict() {
        return { statusFile: null, verdict: null, error: null };
    },
};

function seeded(overrides: Partial<WatchState> = {}): WatchState {
    let s = initialWatchState();
    s = reducer(s, {
        type: "RUNS_LOADED",
        runs: [
            run({ runId: "a", issueId: "POR-1", status: "running", step: "implement" }),
            run({
                runId: "b",
                issueId: "POR-7",
                status: "awaiting_review",
                step: "review",
                workflow: "implement-review",
            }),
            run({
                runId: "c",
                issueId: "POR-9",
                status: "done",
                step: "done",
                endedAt: new Date().toISOString(),
            }),
        ],
        totals: { running: 1, queued: 0, doneToday: 1, errorsToday: 0 },
    });
    return { ...s, ...overrides };
}

function plain(s: string | undefined): string {
    if (!s) return "";
    return s.replace(/\[[0-9;]*m/g, "");
}

describe("Watch renderer", () => {
    it("renders the run list, log pane, and stats bar", () => {
        const { lastFrame, unmount } = render(
            createElement(Watch, {
                actions: NOOP_ACTIONS,
                initialState: seeded(),
                interactive: false,
            }),
        );
        const out = plain(lastFrame());
        expect(out).toContain("RUNS (3)");
        expect(out).toContain("POR-1");
        expect(out).toContain("POR-7");
        expect(out).toContain("running 1");
        expect(out).toContain("done today 1");
        expect(out).toContain("LOG (follow)");
        unmount();
    });

    it("flags paused log mode when follow is off", () => {
        const state = reducer(seeded(), { type: "TOGGLE_FOLLOW" });
        const { lastFrame, unmount } = render(
            createElement(Watch, {
                actions: NOOP_ACTIONS,
                initialState: state,
                interactive: false,
            }),
        );
        const out = plain(lastFrame());
        expect(out).toContain("LOG (paused — press f to follow)");
        unmount();
    });

    it("shows the empty state when no runs exist", () => {
        const { lastFrame, unmount } = render(
            createElement(Watch, {
                actions: NOOP_ACTIONS,
                initialState: initialWatchState(),
                interactive: false,
            }),
        );
        const out = plain(lastFrame());
        expect(out).toContain("RUNS (0)");
        expect(out).toContain("no active runs.");
        unmount();
    });

    it("renders the log tail when present", () => {
        const state = reducer(seeded(), {
            type: "LOG_LOADED",
            content: "line one\nline two\nline three\n",
        });
        const { lastFrame, unmount } = render(
            createElement(Watch, {
                actions: NOOP_ACTIONS,
                initialState: state,
                interactive: false,
            }),
        );
        const out = plain(lastFrame());
        expect(out).toContain("line one");
        expect(out).toContain("line two");
        expect(out).toContain("line three");
        unmount();
    });

    it("renders the help overlay", () => {
        const state = reducer(seeded(), { type: "OPEN_HELP" });
        const { lastFrame, unmount } = render(
            createElement(Watch, {
                actions: NOOP_ACTIONS,
                initialState: state,
                interactive: false,
            }),
        );
        const out = plain(lastFrame());
        expect(out).toContain("dmn watch — keybindings");
        expect(out).toContain("switch active run");
        expect(out).toContain("toggle log follow");
        expect(out).toContain("pause / halt the run");
        expect(out).toContain("kill the container");
        unmount();
    });

    it("renders the verdict overlay payload", () => {
        const state = reducer(seeded(), {
            type: "OPEN_VERDICT",
            payload: {
                verdict: "approved",
                statusFile: {
                    task_type: "review",
                    linear_id: "POR-7",
                    pr_number: "42",
                    result: "ok",
                    error: "",
                    ended_at: "2026-05-21T08:00:00Z",
                },
                error: null,
            },
        });
        const { lastFrame, unmount } = render(
            createElement(Watch, {
                actions: NOOP_ACTIONS,
                initialState: state,
                interactive: false,
            }),
        );
        const out = plain(lastFrame());
        expect(out).toContain("verdict / status");
        expect(out).toContain("approved");
        expect(out).toContain("task_type: review");
        expect(out).toContain("linear_id: POR-7");
        expect(out).toContain("pr_number: 42");
        unmount();
    });

    it("verdict overlay surfaces the error path", () => {
        const state = reducer(seeded(), {
            type: "OPEN_VERDICT",
            payload: {
                verdict: null,
                statusFile: null,
                error: "no worktree on disk",
            },
        });
        const { lastFrame, unmount } = render(
            createElement(Watch, {
                actions: NOOP_ACTIONS,
                initialState: state,
                interactive: false,
            }),
        );
        const out = plain(lastFrame());
        expect(out).toContain("no worktree on disk");
        unmount();
    });
});
