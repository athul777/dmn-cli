// Tracker factory. Reads `config.tracker.type` and instantiates the
// matching concrete provider. Mirrors the executor-factory shape so
// cli.ts and snapshot.ts have a single seam to call when picking up a
// task.
//
// Linear is the only concrete provider today (POR-201). The local
// file-backed provider lands in POR-202; until then the factory throws a
// clear "not yet implemented" error so the seam is observable in tests
// and consumers do not silently fall back to direct linear.ts calls.

import type { DmnConfig } from "../config.ts";
import { LinearTrackerProvider } from "./linear.ts";
import {
    DEFAULT_LINEAR_STATUS_MAP,
    DEFAULT_LOCAL_STATUS_MAP,
    type StatusMap,
    type TrackerProvider,
} from "./types.ts";

/** Runtime auth + env values pulled from process.env, threaded into the
 *  tracker at construction. Kept separate from DmnConfig so secrets do
 *  not need to live in the config file. */
export type TrackerEnv = {
    /** Personal-token / OAuth token for the remote tracker (Linear,
     *  Jira, etc.). Unused by the local provider. */
    apiKey?: string;
};

/** Default tracker type when DmnConfig.tracker is unset — preserves the
 *  pre-POR-200 behavior for projects that haven't migrated their config
 *  yet. */
export const DEFAULT_TRACKER_TYPE = "linear";

export function loadTracker(
    config: DmnConfig,
    env: TrackerEnv = {},
): TrackerProvider {
    const tc = config.tracker ?? { type: DEFAULT_TRACKER_TYPE };
    switch (tc.type) {
        case "linear": {
            const statusMap: StatusMap = tc.statusMap ?? DEFAULT_LINEAR_STATUS_MAP;
            if (!env.apiKey) {
                throw new Error(
                    "linear tracker provider requires an apiKey (set LINEAR_API_TOKEN or LINEAR_API_KEY).",
                );
            }
            return new LinearTrackerProvider({
                client: { token: env.apiKey },
                statusMap,
            });
        }
        case "local": {
            const statusMap: StatusMap = tc.statusMap ?? DEFAULT_LOCAL_STATUS_MAP;
            // Concrete LocalTrackerProvider lands in POR-202.
            void statusMap;
            throw new Error(
                "local tracker provider is not yet implemented; see POR-202.",
            );
        }
        default: {
            // Exhaustiveness check — when a new tracker type is added to
            // the discriminated union but not handled here, the
            // assignment to `_unreachable` becomes a compile error.
            const _unreachable: never = tc;
            throw new Error(
                `unknown tracker type: ${JSON.stringify(_unreachable)}`,
            );
        }
    }
}

export type {
    CanonicalStatus,
    CreateIssueInput,
    Issue,
    StatusMap,
    TrackerProvider,
    UpdateIssuePatch,
} from "./types.ts";
export {
    DEFAULT_LINEAR_STATUS_MAP,
    DEFAULT_LOCAL_STATUS_MAP,
} from "./types.ts";
export { LinearTrackerProvider } from "./linear.ts";
