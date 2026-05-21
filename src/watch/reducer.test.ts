// Reducer-level tests for the watch TUI. These exercise every state
// transition without spinning up Ink — the rendering tests in
// Watch.test.tsx cover the visual surface.

import { describe, expect, it } from "bun:test";
import {
    initialWatchState,
    type WatchAction,
    type WatchRun,
    type WatchState,
    type WatchTotals,
} from "./types.ts";
import { focusedRun, reducer } from "./reducer.ts";

function run(over: Partial<WatchRun> = {}): WatchRun {
    return {
        source: over.source ?? "cli",
        runId: over.runId ?? "cli:run-1:POR-1",
        issueId: over.issueId ?? "POR-1",
        workflow: over.workflow ?? "orchestrator",
        step: over.step ?? "implement",
        executor: over.executor ?? "claude-code",
        status: over.status ?? "running",
        startedAt: over.startedAt ?? "2026-05-20T10:00:00Z",
        endedAt: over.endedAt ?? null,
        containerId: over.containerId ?? null,
        logPath: over.logPath ?? null,
        worktreeDir: over.worktreeDir ?? null,
        prNumber: over.prNumber ?? null,
        error: over.error ?? null,
    };
}

const ZERO: WatchTotals = { running: 0, queued: 0, doneToday: 0, errorsToday: 0 };

function dispatch(state: WatchState, ...actions: WatchAction[]): WatchState {
    return actions.reduce((s, a) => reducer(s, a), state);
}

describe("RUNS_LOADED", () => {
    it("populates runs and totals and clears loading state", () => {
        const s = dispatch(initialWatchState(), { type: "LOAD_STARTED" }, {
            type: "RUNS_LOADED",
            runs: [run()],
            totals: { running: 1, queued: 0, doneToday: 0, errorsToday: 0 },
        });
        expect(s.runs.length).toBe(1);
        expect(s.totals.running).toBe(1);
        expect(s.loading).toBe(false);
        expect(s.error).toBeNull();
    });

    it("clamps the selectedIndex when the list shrinks", () => {
        let s = dispatch(initialWatchState(), {
            type: "RUNS_LOADED",
            runs: [run({ runId: "a" }), run({ runId: "b" }), run({ runId: "c" })],
            totals: ZERO,
        });
        s = dispatch(s, { type: "MOVE_CURSOR", direction: "down" });
        s = dispatch(s, { type: "MOVE_CURSOR", direction: "down" });
        expect(s.selectedIndex).toBe(2);
        // List shrinks; cursor preservation should follow the runId.
        s = dispatch(s, {
            type: "RUNS_LOADED",
            runs: [run({ runId: "a" }), run({ runId: "c" })],
            totals: ZERO,
        });
        expect(s.selectedIndex).toBe(1);
        expect(s.selectedRunId).toBe("c");
    });

    it("falls back to clamping when the selected runId disappears", () => {
        let s = dispatch(initialWatchState(), {
            type: "RUNS_LOADED",
            runs: [run({ runId: "a" }), run({ runId: "b" }), run({ runId: "c" })],
            totals: ZERO,
        });
        s = dispatch(s, { type: "MOVE_CURSOR", direction: "down" });
        expect(s.selectedRunId).toBe("b");
        s = dispatch(s, {
            type: "RUNS_LOADED",
            runs: [run({ runId: "a" }), run({ runId: "c" })],
            totals: ZERO,
        });
        // Previously selected runId "b" gone; clamp to existing index 1.
        expect(s.selectedIndex).toBe(1);
        expect(s.selectedRunId).toBe("c");
    });

    it("emptying the run set resets the cursor", () => {
        let s = dispatch(initialWatchState(), {
            type: "RUNS_LOADED",
            runs: [run({ runId: "a" })],
            totals: ZERO,
        });
        s = dispatch(s, {
            type: "RUNS_LOADED",
            runs: [],
            totals: ZERO,
        });
        expect(s.selectedIndex).toBe(0);
        expect(s.selectedRunId).toBeNull();
    });
});

describe("MOVE_CURSOR", () => {
    it("does nothing when the list is empty", () => {
        const s = dispatch(initialWatchState(), {
            type: "MOVE_CURSOR",
            direction: "down",
        });
        expect(s.selectedIndex).toBe(0);
    });

    it("moves down then up with clamping at boundaries", () => {
        let s = dispatch(initialWatchState(), {
            type: "RUNS_LOADED",
            runs: [run({ runId: "a" }), run({ runId: "b" })],
            totals: ZERO,
        });
        s = dispatch(s, { type: "MOVE_CURSOR", direction: "up" });
        expect(s.selectedIndex).toBe(0);
        s = dispatch(s, { type: "MOVE_CURSOR", direction: "down" });
        expect(s.selectedIndex).toBe(1);
        s = dispatch(s, { type: "MOVE_CURSOR", direction: "down" });
        expect(s.selectedIndex).toBe(1);
    });

    it("re-enables follow and clears the log buffer on a fresh selection", () => {
        let s = dispatch(initialWatchState(), {
            type: "RUNS_LOADED",
            runs: [run({ runId: "a" }), run({ runId: "b" })],
            totals: ZERO,
        });
        s = dispatch(s, { type: "TOGGLE_FOLLOW" });
        s = dispatch(s, { type: "LOG_LOADED", content: "fixture" });
        s = dispatch(s, { type: "MOVE_CURSOR", direction: "down" });
        expect(s.follow).toBe(true);
        expect(s.logBuffer).toBe("");
    });

    it("does nothing when an overlay is open", () => {
        let s = dispatch(initialWatchState(), {
            type: "RUNS_LOADED",
            runs: [run({ runId: "a" }), run({ runId: "b" })],
            totals: ZERO,
        });
        s = dispatch(s, { type: "OPEN_HELP" });
        s = dispatch(s, { type: "MOVE_CURSOR", direction: "down" });
        expect(s.selectedIndex).toBe(0);
    });
});

describe("TOGGLE_FOLLOW + LOG_LOADED", () => {
    it("toggles the follow flag", () => {
        let s = initialWatchState();
        expect(s.follow).toBe(true);
        s = dispatch(s, { type: "TOGGLE_FOLLOW" });
        expect(s.follow).toBe(false);
        s = dispatch(s, { type: "TOGGLE_FOLLOW" });
        expect(s.follow).toBe(true);
    });

    it("replaces logBuffer on LOG_LOADED while following", () => {
        const s = dispatch(initialWatchState(), {
            type: "LOG_LOADED",
            content: "line\n",
        });
        expect(s.logBuffer).toBe("line\n");
    });

    it("freezes the log buffer when follow is off and a buffer exists", () => {
        let s = dispatch(initialWatchState(), {
            type: "LOG_LOADED",
            content: "frozen",
        });
        s = dispatch(s, { type: "TOGGLE_FOLLOW" });
        s = dispatch(s, { type: "LOG_LOADED", content: "fresh" });
        expect(s.logBuffer).toBe("frozen");
    });

    it("still accepts the initial buffer load when follow is off", () => {
        let s = dispatch(initialWatchState(), { type: "TOGGLE_FOLLOW" });
        s = dispatch(s, { type: "LOG_LOADED", content: "first" });
        // No buffer existed, so the first LOG_LOADED is accepted even
        // with follow off — otherwise the pane would be empty until the
        // user re-enabled follow.
        expect(s.logBuffer).toBe("first");
    });
});

describe("overlays + lifecycle", () => {
    it("OPEN_HELP / BACK toggle the view", () => {
        let s = dispatch(initialWatchState(), { type: "OPEN_HELP" });
        expect(s.view).toBe("help");
        s = dispatch(s, { type: "BACK" });
        expect(s.view).toBe("list");
    });

    it("OPEN_VERDICT carries the payload; BACK clears it", () => {
        const payload = { statusFile: null, verdict: null, error: "no worktree" };
        let s = dispatch(initialWatchState(), {
            type: "OPEN_VERDICT",
            payload,
        });
        expect(s.view).toBe("verdict");
        expect(s.verdict).toEqual(payload);
        s = dispatch(s, { type: "BACK" });
        expect(s.view).toBe("list");
        expect(s.verdict).toBeNull();
    });

    it("STATUS_MESSAGE replaces and clears", () => {
        let s = dispatch(initialWatchState(), {
            type: "STATUS_MESSAGE",
            message: "halt requested",
        });
        expect(s.status).toBe("halt requested");
        s = dispatch(s, { type: "STATUS_MESSAGE", message: null });
        expect(s.status).toBeNull();
    });

    it("LOAD_FAILED stores the error", () => {
        const s = dispatch(initialWatchState(), {
            type: "LOAD_FAILED",
            error: "boom",
        });
        expect(s.loading).toBe(false);
        expect(s.error).toBe("boom");
    });

    it("QUIT sets the exiting flag", () => {
        const s = dispatch(initialWatchState(), { type: "QUIT" });
        expect(s.exiting).toBe(true);
    });
});

describe("focusedRun", () => {
    it("returns null when no runs are loaded", () => {
        expect(focusedRun(initialWatchState())).toBeNull();
    });

    it("returns the cursor's run", () => {
        const s = dispatch(initialWatchState(), {
            type: "RUNS_LOADED",
            runs: [run({ runId: "a" }), run({ runId: "b" })],
            totals: ZERO,
        });
        expect(focusedRun(s)?.runId).toBe("a");
    });
});
