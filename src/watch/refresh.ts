// File-watch refresh sources. The TUI subscribes to two events:
//
//   - "runs may have changed" — emit when active-run.json, the MCP run
//     store, or the runs history directory changes on disk. Fires on
//     fs events with a small debounce; a long-interval poll is added
//     as a fallback because `fs.watch` is unreliable on some platforms
//     (NFS, virtio-fs in Docker, etc.).
//
//   - "log file may have changed" — same shape, but scoped to a single
//     file. The TUI re-subscribes whenever the user picks a new run.
//
// Both halves stay framework-agnostic: they expose a `subscribe()` /
// teardown pair that the Watch component wires into its useEffect.

import { watch as fsWatch } from "node:fs";

export type RefreshSource = {
    subscribe(onChange: () => void): () => void;
};

const DEBOUNCE_MS = 150;
const FALLBACK_INTERVAL_MS = 5_000;

/** Watch one or more directories (and any path that might or might not
 *  exist yet) for file events. Coalesces bursts (`fs.watch` emits twice
 *  for many editors — write + chmod) into a single `onChange` call. */
export function watchDirs(paths: string[]): RefreshSource {
    return {
        subscribe(onChange) {
            let timer: ReturnType<typeof setTimeout> | null = null;
            const schedule = () => {
                if (timer) clearTimeout(timer);
                timer = setTimeout(() => {
                    timer = null;
                    onChange();
                }, DEBOUNCE_MS);
            };
            const watchers: Array<() => void> = [];
            for (const p of paths) {
                try {
                    const w = fsWatch(p, { recursive: true }, () => schedule());
                    w.on("error", () => {
                        // Swallow — fall back to the polling interval. The
                        // common cause is the path not existing yet (fresh
                        // project before any run); we still want the TUI
                        // to come up cleanly and start polling.
                    });
                    watchers.push(() => {
                        try {
                            w.close();
                        } catch { /* already closed */ }
                    });
                } catch {
                    // Directory doesn't exist yet — fall back to polling
                    // so the TUI surfaces runs as soon as the first one
                    // lands on disk.
                }
            }
            const interval = setInterval(
                () => onChange(),
                FALLBACK_INTERVAL_MS,
            );
            return () => {
                if (timer) clearTimeout(timer);
                clearInterval(interval);
                for (const close of watchers) close();
            };
        },
    };
}

/** Watch a single file (the selected run's log) for size changes.
 *  `fs.watch` fires with `eventType === 'change'` when the file is
 *  appended to; we just re-emit. When the path doesn't exist yet (the
 *  container has not opened the log file), we poll until it appears. */
export function watchFile(path: string): RefreshSource {
    return {
        subscribe(onChange) {
            let timer: ReturnType<typeof setTimeout> | null = null;
            const schedule = () => {
                if (timer) clearTimeout(timer);
                timer = setTimeout(() => {
                    timer = null;
                    onChange();
                }, DEBOUNCE_MS);
            };
            let watcher: ReturnType<typeof fsWatch> | null = null;
            try {
                watcher = fsWatch(path, () => schedule());
                watcher.on("error", () => {
                    // Same fallback story as watchDirs.
                });
            } catch {
                // File doesn't exist yet. The interval picks it up
                // once it appears.
            }
            // Initial load. The component renders an empty pane until
            // the first onChange, so kick one immediately.
            schedule();
            const interval = setInterval(
                () => onChange(),
                FALLBACK_INTERVAL_MS,
            );
            return () => {
                if (timer) clearTimeout(timer);
                clearInterval(interval);
                try {
                    watcher?.close();
                } catch { /* already closed */ }
            };
        },
    };
}
