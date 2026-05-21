// Status / help footer rendered under the board. Surfaces the active
// filter, last status message, and a hint about `?`.

import { Box, Text } from "ink";
import type { ReactElement } from "react";
import type { FilterState } from "./types.ts";

type Props = {
    filter: FilterState;
    status: string | null;
    error: string | null;
    loading: boolean;
};

export function Footer(
    { filter, status, error, loading }: Props,
): ReactElement {
    const parts: string[] = [];
    if (filter.project) parts.push(`project=${filter.project}`);
    if (filter.label) parts.push(`label=${filter.label}`);
    if (filter.assignee) parts.push(`assignee=${filter.assignee}`);
    const filterLine = parts.length === 0 ? "filter: (none)" : `filter: ${parts.join(" ")}`;

    return (
        <Box flexDirection="column" paddingX={1}>
            <Box>
                <Text color="gray">{filterLine}</Text>
                {loading ? <Text color="gray">{"   …refreshing"}</Text> : null}
            </Box>
            {error ? (
                <Text color="red">error: {error}</Text>
            ) : status ? (
                <Text color="green">{status}</Text>
            ) : (
                <Text color="gray">? for help · q to quit</Text>
            )}
        </Box>
    );
}
