// Generic option picker rendered as an overlay. Drives status
// transitions (`t`) and the filter menu (`f`); the host wires
// PICKER_SELECT to the appropriate follow-up action.

import { Box, Text } from "ink";
import { Fragment, type ReactElement } from "react";
import type { PickerState } from "./types.ts";

type Props = { picker: PickerState };

export function Picker({ picker }: Props): ReactElement {
    return (
        <Box
            flexDirection="column"
            borderStyle="round"
            borderColor="cyan"
            paddingX={1}
        >
            <Text bold color="cyan">{picker.title}</Text>
            <Box marginTop={1} flexDirection="column">
                {picker.options.length === 0 ? (
                    <Text color="gray">(no options)</Text>
                ) : (
                    picker.options.map((opt, i) => {
                        const focused = i === picker.cursor;
                        return (
                            <Fragment key={`${opt}-${i}`}>
                                <Text
                                    color={focused ? "black" : undefined}
                                    backgroundColor={focused ? "cyan" : undefined}
                                >
                                    {focused ? "› " : "  "}{opt}
                                </Text>
                            </Fragment>
                        );
                    })
                )}
            </Box>
            <Box marginTop={1}>
                <Text color="gray">
                    Enter: select · Esc: cancel · j/k: move
                </Text>
            </Box>
        </Box>
    );
}
