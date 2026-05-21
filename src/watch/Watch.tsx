// Top-level watch component. Multi-pane Ink UI: left rail is the run
// list (j/k cursor), right pane tails the selected run's log, footer
// shows aggregate stats. Behaviour-only effects (refresh subscription,
// log loading, action dispatch) live here; the pure render path is the
// same `state → frame` mapping the snapshot tests exercise.

import { Box, Text, useApp, useInput } from "ink";
import { useEffect, useReducer, type ReactElement } from "react";
import type { VerdictOverlay, WatchAction, WatchRun, WatchState } from "./types.ts";
import { initialWatchState } from "./types.ts";
import { focusedRun, reducer } from "./reducer.ts";

/** Side-effecting operations the host injects. Same seam pattern as
 *  the board TUI: tests stub these to assert dispatched messages
 *  without touching docker / disk. */
export type WatchActions = {
    /** Discover runs from disk. Called on mount and every refresh tick. */
    loadRuns(): Promise<{ runs: WatchRun[]; totals: import("./types.ts").WatchTotals }>;
    /** Read the latest tail of a run's log file. Empty string when no
     *  log path is recorded or the file is missing. */
    loadLog(run: WatchRun): Promise<string>;
    /** Spawn `dmn issue show <id>` suspended. */
    openIssue(run: WatchRun): Promise<string>;
    /** Spawn `dmn diff <id>` suspended. */
    showDiff(run: WatchRun): Promise<string>;
    /** Halt the run. CLI runs halt the whole orchestrator; MCP runs
     *  write a per-run halt sentinel. */
    pauseRun(run: WatchRun): Promise<string>;
    /** Kill the container backing the selected run. */
    killRun(run: WatchRun): Promise<string>;
    /** Read `.dmn-status.json` + verdict file from the worktree. */
    readVerdict(run: WatchRun): Promise<VerdictOverlay>;
};

export type RefreshSource = {
    subscribe(onChange: () => void): () => void;
};

type Props = {
    actions: WatchActions;
    /** Refreshes the run list (file watch on `~/.dmn/...`). */
    runsRefresh?: RefreshSource;
    /** Refreshes the selected run's log file. The host rebuilds this
     *  whenever the focused run changes. */
    logRefresh?: (run: WatchRun) => RefreshSource;
    /** Initial state seed (test entry point). When omitted, the
     *  component runs a load on mount. */
    initialState?: WatchState;
    /** Bypass the input listener — handy in snapshot tests so reading
     *  stdin doesn't keep the Ink process alive past the assertion. */
    interactive?: boolean;
};

export function Watch(
    { actions, runsRefresh, logRefresh, initialState, interactive = true }: Props,
): ReactElement {
    const [state, dispatch] = useReducer(
        reducer,
        initialState ?? initialWatchState(),
    );
    const app = useApp();

    // Run-list refresh loop.
    useEffect(() => {
        let cancelled = false;
        const reloadRuns = async () => {
            dispatch({ type: "LOAD_STARTED" });
            try {
                const { runs, totals } = await actions.loadRuns();
                if (!cancelled) {
                    dispatch({ type: "RUNS_LOADED", runs, totals });
                }
            } catch (e) {
                if (!cancelled) {
                    dispatch({ type: "LOAD_FAILED", error: (e as Error).message });
                }
            }
        };
        if (!initialState) void reloadRuns();
        const unsub = runsRefresh?.subscribe(() => void reloadRuns());
        return () => {
            cancelled = true;
            unsub?.();
        };
    }, [actions, runsRefresh, initialState]);

    // Selected-run log tailing.
    const selected = focusedRun(state);
    const selectedId = selected?.runId ?? null;
    useEffect(() => {
        if (!selected || !logRefresh) return;
        let cancelled = false;
        const reload = async () => {
            try {
                const content = await actions.loadLog(selected);
                if (!cancelled) dispatch({ type: "LOG_LOADED", content });
            } catch {
                // A missing log is the steady state for queued runs —
                // surface nothing rather than spamming an error.
            }
        };
        const source = logRefresh(selected);
        const unsub = source.subscribe(() => void reload());
        return () => {
            cancelled = true;
            unsub();
        };
        // We deliberately depend on selectedId (the runId string) so a
        // re-render that returns a structurally-equal WatchRun doesn't
        // tear down + rebuild the watcher.
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [selectedId, actions, logRefresh]);

    useEffect(() => {
        if (state.exiting) app.exit();
    }, [state.exiting, app]);

    useWatchInput(state, dispatch, actions, interactive);

    return (
        <Box flexDirection="column">
            {state.view === "list" ? (
                <>
                    <Box flexDirection="row">
                        <RunList state={state} />
                        <LogPane state={state} />
                    </Box>
                    <StatsBar state={state} />
                </>
            ) : null}
            {state.view === "help" ? <Help /> : null}
            {state.view === "verdict" && state.verdict ? (
                <VerdictPane verdict={state.verdict} />
            ) : null}
        </Box>
    );
}

function RunList({ state }: { state: WatchState }): ReactElement {
    return (
        <Box
            flexDirection="column"
            borderStyle="round"
            borderColor="cyan"
            paddingX={1}
            width={48}
        >
            <Text bold color="cyan">RUNS ({state.runs.length})</Text>
            <Box flexDirection="column" marginTop={1}>
                {state.runs.length === 0 ? (
                    state.loading ? (
                        <Text color="gray">loading…</Text>
                    ) : (
                        <Text color="gray">no active runs.</Text>
                    )
                ) : (
                    state.runs.map((r, i) => {
                        const focused = i === state.selectedIndex;
                        const elapsed = formatElapsed(r.startedAt, r.endedAt);
                        return (
                            <RunRow
                                key={r.runId}
                                run={r}
                                elapsed={elapsed}
                                focused={focused}
                            />
                        );
                    })
                )}
            </Box>
        </Box>
    );
}

function RunRow(
    { run, elapsed, focused }: {
        run: WatchRun;
        elapsed: string;
        focused: boolean;
    },
): ReactElement {
    const colorForStatus = statusColor(run.status);
    return (
        <Box flexDirection="column">
            <Text
                color={focused ? "black" : undefined}
                backgroundColor={focused ? "cyan" : undefined}
            >
                {pad(run.issueId, 10)} <Text color={colorForStatus}>{pad(run.status, 18)}</Text> {elapsed}
            </Text>
            <Text color={focused ? "black" : "gray"} backgroundColor={focused ? "cyan" : undefined}>
                {"  "}
                {pad(run.workflow + " / " + run.step, 26)} {run.executor}
            </Text>
        </Box>
    );
}

function LogPane({ state }: { state: WatchState }): ReactElement {
    const selected = focusedRun(state);
    const tail = renderLogTail(state.logBuffer, 24);
    const headerBits: string[] = [];
    if (selected) {
        headerBits.push(`${selected.issueId} ${selected.step}`);
        if (selected.prNumber !== null) headerBits.push(`PR #${selected.prNumber}`);
        if (selected.containerId) {
            headerBits.push(`container ${selected.containerId.slice(0, 12)}`);
        }
    }
    return (
        <Box
            flexDirection="column"
            borderStyle="round"
            borderColor={state.follow ? "green" : "yellow"}
            paddingX={1}
            flexGrow={1}
        >
            <Text bold color={state.follow ? "green" : "yellow"}>
                LOG {state.follow ? "(follow)" : "(paused — press f to follow)"}
            </Text>
            {selected ? (
                <Text color="gray">{headerBits.join("  ·  ")}</Text>
            ) : null}
            <Box flexDirection="column" marginTop={1}>
                {tail.length === 0 ? (
                    <Text color="gray">
                        {selected?.logPath
                            ? "(no log content yet)"
                            : "(no run selected)"}
                    </Text>
                ) : (
                    tail.map((line, i) => (
                        <Text key={i} wrap="truncate-end">{line || " "}</Text>
                    ))
                )}
            </Box>
        </Box>
    );
}

function StatsBar({ state }: { state: WatchState }): ReactElement {
    const { running, queued, doneToday, errorsToday } = state.totals;
    return (
        <Box flexDirection="column" paddingX={1}>
            <Box>
                <Text color="gray">stats: </Text>
                <Text color="green">running {running}</Text>
                <Text color="gray"> · </Text>
                <Text color="yellow">queued {queued}</Text>
                <Text color="gray"> · </Text>
                <Text color="cyan">done today {doneToday}</Text>
                <Text color="gray"> · </Text>
                <Text color={errorsToday > 0 ? "red" : "gray"}>
                    errors today {errorsToday}
                </Text>
                {state.loading ? <Text color="gray">{"   …refreshing"}</Text> : null}
            </Box>
            {state.error ? (
                <Text color="red">error: {state.error}</Text>
            ) : state.status ? (
                <Text color="green">{state.status}</Text>
            ) : (
                <Text color="gray">? for help · q to quit</Text>
            )}
        </Box>
    );
}

function Help(): ReactElement {
    const bindings = [
        ["j / k / ↓ / ↑", "switch active run"],
        ["Enter", "open the issue (dmn issue show)"],
        ["d", "show the diff (dmn diff)"],
        ["f", "toggle log follow (auto-scroll)"],
        ["p", "pause / halt the run"],
        ["K (shift+k)", "kill the container"],
        ["s", "show verdict / status file"],
        ["?", "this help"],
        ["Esc", "back / dismiss overlay"],
        ["q", "quit"],
    ];
    return (
        <Box
            flexDirection="column"
            borderStyle="round"
            borderColor="cyan"
            paddingX={1}
        >
            <Text bold color="cyan">dmn watch — keybindings</Text>
            <Box marginTop={1} flexDirection="column">
                {bindings.map(([keys, label]) => (
                    <Text key={keys}>
                        <Text color="yellow">{pad(keys, 18)}</Text> {label}
                    </Text>
                ))}
            </Box>
            <Box marginTop={1}>
                <Text color="gray">Esc: back</Text>
            </Box>
        </Box>
    );
}

function VerdictPane({ verdict }: { verdict: VerdictOverlay }): ReactElement {
    return (
        <Box
            flexDirection="column"
            borderStyle="round"
            borderColor="cyan"
            paddingX={1}
        >
            <Text bold color="cyan">verdict / status</Text>
            {verdict.error ? (
                <Text color="red">{verdict.error}</Text>
            ) : (
                <Box flexDirection="column" marginTop={1}>
                    <Text>
                        verdict:{" "}
                        <Text color={verdict.verdict === "approved" ? "green" : "yellow"}>
                            {verdict.verdict ?? "(not written)"}
                        </Text>
                    </Text>
                    {verdict.statusFile ? (
                        <Box flexDirection="column" marginTop={1}>
                            <Text>task_type: {verdict.statusFile.task_type || "(none)"}</Text>
                            <Text>linear_id: {verdict.statusFile.linear_id || "(none)"}</Text>
                            <Text>pr_number: {verdict.statusFile.pr_number || "(none)"}</Text>
                            <Text>
                                result:{" "}
                                <Text color={verdict.statusFile.result === "ok" ? "green" : "red"}>
                                    {verdict.statusFile.result || "(none)"}
                                </Text>
                            </Text>
                            <Text>ended_at: {verdict.statusFile.ended_at || "(none)"}</Text>
                            {verdict.statusFile.error ? (
                                <Text color="red">error: {verdict.statusFile.error}</Text>
                            ) : null}
                        </Box>
                    ) : (
                        <Text color="gray">(no status file written)</Text>
                    )}
                </Box>
            )}
            <Box marginTop={1}>
                <Text color="gray">Esc: back</Text>
            </Box>
        </Box>
    );
}

function useWatchInput(
    state: WatchState,
    dispatch: (a: WatchAction) => void,
    actions: WatchActions,
    isActive: boolean,
): void {
    useInput((input, key) => {
        if (state.view === "help" || state.view === "verdict") {
            if (key.escape || input === "?" || input === "q") {
                dispatch({ type: "BACK" });
            }
            return;
        }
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
        if (input === "f") {
            dispatch({ type: "TOGGLE_FOLLOW" });
            return;
        }
        const run = focusedRun(state);
        if (!run) return;
        if (key.return) {
            void runAction(actions.openIssue, run, dispatch);
            return;
        }
        if (input === "d") {
            void runAction(actions.showDiff, run, dispatch);
            return;
        }
        if (input === "p") {
            void runAction(actions.pauseRun, run, dispatch);
            return;
        }
        // Capital K — distinct from lowercase `k` (cursor up). The
        // acceptance criteria use the same letter for both "switch run"
        // and "kill container"; we resolve the conflict by reserving
        // shift+K for the destructive action.
        if (input === "K") {
            void runAction(actions.killRun, run, dispatch);
            return;
        }
        if (input === "s") {
            void (async () => {
                try {
                    const payload = await actions.readVerdict(run);
                    dispatch({ type: "OPEN_VERDICT", payload });
                } catch (e) {
                    dispatch({
                        type: "STATUS_MESSAGE",
                        message: `verdict failed: ${(e as Error).message}`,
                    });
                }
            })();
            return;
        }
    }, { isActive });
}

async function runAction(
    op: (run: WatchRun) => Promise<string>,
    run: WatchRun,
    dispatch: (a: WatchAction) => void,
): Promise<void> {
    try {
        const msg = await op(run);
        dispatch({ type: "STATUS_MESSAGE", message: msg });
    } catch (e) {
        dispatch({
            type: "STATUS_MESSAGE",
            message: `error: ${(e as Error).message}`,
        });
    }
}

function statusColor(s: WatchRun["status"]): string {
    switch (s) {
        case "running":
            return "green";
        case "awaiting_review":
            return "cyan";
        case "paused":
            return "yellow";
        case "queued":
            return "yellow";
        case "needs_human":
            return "magenta";
        case "failed":
            return "red";
        case "done":
            return "gray";
    }
}

function formatElapsed(startIso: string, endIso: string | null): string {
    const startMs = Date.parse(startIso);
    if (!Number.isFinite(startMs)) return "";
    const endMs = endIso === null ? Date.now() : Date.parse(endIso);
    if (!Number.isFinite(endMs)) return "";
    const secs = Math.max(0, Math.floor((endMs - startMs) / 1000));
    if (secs < 60) return `${secs}s`;
    const mins = Math.floor(secs / 60);
    if (mins < 60) return `${mins}m`;
    const hours = Math.floor(mins / 60);
    const remMins = mins % 60;
    return `${hours}h${remMins}m`;
}

function renderLogTail(buffer: string, lines: number): string[] {
    if (buffer.length === 0) return [];
    const split = buffer.split(/\r?\n/);
    if (split[split.length - 1] === "") split.pop();
    return split.slice(-lines);
}

function pad(s: string, width: number): string {
    if (s.length >= width) return s.slice(0, width);
    return s + " ".repeat(width - s.length);
}
