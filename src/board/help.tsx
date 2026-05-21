// Help overlay listing every keybinding. Triggered by `?` and dismissed
// with any key. Snapshot tests exercise this so the bindings stay in
// sync with the issue's acceptance criteria.

import { Box, Text } from "ink";
import { Fragment, type ReactElement } from "react";

type Binding = { keys: string; label: string };

const BINDINGS: Binding[] = [
    { keys: "j / k / ↓ / ↑", label: "move issue cursor" },
    { keys: "h / l / ← / →", label: "switch column" },
    { keys: "Enter", label: "open issue detail" },
    { keys: "e", label: "edit current issue ($EDITOR)" },
    { keys: "n", label: "new issue ($EDITOR)" },
    { keys: "t", label: "transition status" },
    { keys: "s", label: "start task (run orchestrator)" },
    { keys: "r", label: "open review pane for the PR" },
    { keys: "f", label: "filter (project / label / assignee)" },
    { keys: "?", label: "this help" },
    { keys: "Esc", label: "back / cancel picker" },
    { keys: "q", label: "quit" },
];

export function Help(): ReactElement {
    return (
        <Box
            flexDirection="column"
            borderStyle="round"
            borderColor="cyan"
            paddingX={1}
        >
            <Text bold color="cyan">dmn board — keybindings</Text>
            <Box marginTop={1} flexDirection="column">
                {BINDINGS.map((b) => (
                    <Fragment key={b.keys}>
                        <Text>
                            <Text color="yellow">{pad(b.keys, 18)}</Text> {b.label}
                        </Text>
                    </Fragment>
                ))}
            </Box>
            <Box marginTop={1}>
                <Text color="gray">Esc: back</Text>
            </Box>
        </Box>
    );
}

function pad(s: string, width: number): string {
    if (s.length >= width) return s;
    return s + " ".repeat(width - s.length);
}
