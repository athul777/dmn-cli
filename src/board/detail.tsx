// Detail pane shown when the user hits Enter (or `r` for the review
// variant). Renders the focused issue's full markdown plus a header
// block (status, branch, blockers, PR number) so the user has the same
// "what's the state of this thing" snapshot they'd get from `dmn issue
// show` and `dmn pr show` combined.

import { Box, Text } from "ink";
import { Fragment, type ReactElement } from "react";
import type { Issue } from "../tracker/types.ts";
import type { Pr, PrReview } from "../vcs/types.ts";
import { deriveSlug } from "../issue.ts";

type Props = {
    issue: Issue;
    pr: Pr | null;
    review: PrReview | null;
    mode: "detail" | "review";
};

export function Detail(
    { issue, pr, review, mode }: Props,
): ReactElement {
    const branch = deriveSlug(issue);
    return (
        <Box flexDirection="column" borderStyle="round" borderColor="cyan" paddingX={1}>
            <Text bold color="cyan">
                {issue.id} — {issue.title}
            </Text>
            <Box marginTop={1} flexDirection="column">
                <Text>
                    status: <Text color="yellow">{issue.status}</Text>
                </Text>
                <Text>assignee: {issue.assignee ?? "(unassigned)"}</Text>
                <Text>project: {issue.project ?? "(none)"}</Text>
                <Text>milestone: {issue.milestone ?? "(none)"}</Text>
                <Text>labels: [{issue.labels.join(", ")}]</Text>
                <Text>branch: {branch}</Text>
                <Text>
                    pr: {pr ? `#${pr.number}` : "(none)"}
                </Text>
                <Text>blockers:</Text>
                {issue.blockers.length === 0 ? (
                    <Text color="gray">  (none)</Text>
                ) : (
                    issue.blockers.map((id) => (
                        <Text key={id} color="gray">  - {id}</Text>
                    ))
                )}
            </Box>
            {mode === "review" ? (
                <ReviewBlock pr={pr} review={review} />
            ) : (
                <Box marginTop={1} flexDirection="column">
                    <Text color="gray">───────────────────────────────</Text>
                    {(issue.description || "(no description)")
                        .split("\n")
                        .map((line, i) => (
                            <Fragment key={i}>
                                <Text>{line || " "}</Text>
                            </Fragment>
                        ))}
                </Box>
            )}
            <Box marginTop={1}>
                <Text color="gray">
                    Esc: back · {mode === "detail" ? "r: review" : "Enter: detail"}
                </Text>
            </Box>
        </Box>
    );
}

function ReviewBlock(
    { pr, review }: { pr: Pr | null; review: PrReview | null },
): ReactElement {
    if (pr === null) {
        return (
            <Box marginTop={1} flexDirection="column">
                <Text color="gray">───────────────────────────────</Text>
                <Text color="yellow">No open PR for this issue.</Text>
            </Box>
        );
    }
    if (review === null) {
        return (
            <Box marginTop={1} flexDirection="column">
                <Text color="gray">───────────────────────────────</Text>
                <Text color="gray">Loading review…</Text>
            </Box>
        );
    }
    return (
        <Box marginTop={1} flexDirection="column">
            <Text color="gray">───────────────────────────────</Text>
            <Text>
                verdict: {" "}
                <Text color={verdictColor(review.verdict)}>
                    {review.verdict ?? "(none)"}
                </Text>
            </Text>
            {review.body ? (
                <Box marginTop={1} flexDirection="column">
                    {review.body.split("\n").map((line, i) => (
                        <Fragment key={i}>
                            <Text>{line || " "}</Text>
                        </Fragment>
                    ))}
                </Box>
            ) : null}
            {review.comments.length > 0 ? (
                <Box marginTop={1} flexDirection="column">
                    <Text bold>Inline comments</Text>
                    {review.comments.map((c, i) => (
                        <Box key={i} flexDirection="column" marginTop={1}>
                            <Text color="cyan">
                                {c.path
                                    ? `${c.path}${c.line ? `:${c.line}` : ""}`
                                    : "(top-level)"}
                            </Text>
                            {c.body.split("\n").map((line, j) => (
                                <Fragment key={j}>
                                    <Text>{line || " "}</Text>
                                </Fragment>
                            ))}
                        </Box>
                    ))}
                </Box>
            ) : null}
        </Box>
    );
}

function verdictColor(verdict: string | null): string | undefined {
    switch (verdict) {
        case "approved":
            return "green";
        case "changes_needed":
            return "red";
        default:
            return undefined;
    }
}
