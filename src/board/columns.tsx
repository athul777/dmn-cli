// Column layout — one box per canonical status, each rendering the
// issues that match the active filter. Pure presentation: every prop is
// derived from `BoardState` so snapshot tests can render a frame from
// fixture data.

import { Box, Text } from "ink";
import { Fragment, type ReactElement } from "react";
import { BOARD_COLUMNS, type BoardState } from "./types.ts";
import { columnIssues } from "./reducer.ts";

const COLUMN_LABELS: Record<string, string> = {
    queued: "QUEUED",
    in_progress: "IN PROGRESS",
    in_review: "IN REVIEW",
    done: "DONE",
};

type Props = { state: BoardState };

export function Columns({ state }: Props): ReactElement {
    return (
        <Box flexDirection="row" flexGrow={1}>
            {BOARD_COLUMNS.map((status, col) => {
                const issues = columnIssues(state, col);
                const isFocusedCol = state.columnCursor === col;
                const rowCursor = state.rowCursor[col] ?? 0;
                return (
                    <Box
                        key={status}
                        flexDirection="column"
                        flexBasis="25%"
                        flexGrow={1}
                        borderStyle="round"
                        borderColor={isFocusedCol ? "cyan" : "gray"}
                        paddingX={1}
                    >
                        <Text bold color={isFocusedCol ? "cyan" : undefined}>
                            {COLUMN_LABELS[status] ?? status} ({issues.length})
                        </Text>
                        <Box flexDirection="column" marginTop={1}>
                            {issues.length === 0 ? (
                                <Text color="gray">(empty)</Text>
                            ) : (
                                issues.map((issue, row) => {
                                    const focused = isFocusedCol &&
                                        row === rowCursor;
                                    return (
                                        <Fragment key={issue.id}>
                                            <Text
                                                color={focused
                                                    ? "black"
                                                    : undefined}
                                                backgroundColor={focused
                                                    ? "cyan"
                                                    : undefined}
                                            >
                                                {issue.id} {truncate(issue.title, 28)}
                                            </Text>
                                        </Fragment>
                                    );
                                })
                            )}
                        </Box>
                    </Box>
                );
            })}
        </Box>
    );
}

function truncate(s: string, max: number): string {
    if (s.length <= max) return s;
    return `${s.slice(0, max - 1)}…`;
}
