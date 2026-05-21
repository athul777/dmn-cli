// Refresh source implementations. The board observes `subscribe(cb)` —
// LocalRefreshSource watches the issues directory for file events, the
// LinearRefreshSource just polls at the configured interval. Both fire
// fire-and-forget; the consumer (Board) is responsible for serialising
// reload calls so overlapping fetches don't smash the UI.

import { promises as fs } from "node:fs";
import { watch } from "node:fs";
import { join } from "node:path";
import type { RefreshSource } from "./Board.tsx";

export type RefreshConfig = {
    /** Interval (ms) for the polling refresh source. Defaults to 30s —
     *  Linear API courtesy. */
    intervalMs?: number;
};

export function pollingRefresh(intervalMs = 30_000): RefreshSource {
    return {
        subscribe(onChange) {
            const handle = setInterval(() => {
                onChange();
            }, intervalMs);
            return () => clearInterval(handle);
        },
    };
}

/** Watch a `.dmn/issues` tree. Coalesces bursts of fs events into a
 *  single onChange call per ~200ms — `fs.watch` fires twice for many
 *  editors (write + chmod) and we don't want to thrash the tracker. */
export function localWatchRefresh(repoRoot: string): RefreshSource {
    const dir = join(repoRoot, ".dmn", "issues");
    return {
        subscribe(onChange) {
            let timer: ReturnType<typeof setTimeout> | null = null;
            const schedule = () => {
                if (timer) clearTimeout(timer);
                timer = setTimeout(() => {
                    timer = null;
                    onChange();
                }, 200);
            };
            let watcher: ReturnType<typeof watch> | null = null;
            void (async () => {
                try {
                    await fs.access(dir);
                    watcher = watch(dir, { recursive: true }, () => schedule());
                } catch {
                    // Directory doesn't exist yet — fall back to polling so
                    // the user sees issues when they first land.
                }
            })();
            const interval = setInterval(() => onChange(), 10_000);
            return () => {
                if (timer) clearTimeout(timer);
                clearInterval(interval);
                watcher?.close();
            };
        },
    };
}
