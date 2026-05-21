// Tracker factory. Reads `config.tracker.type` and instantiates the
// matching concrete provider. Mirrors the executor-factory shape so
// cli.ts and snapshot.ts have a single seam to call when picking up a
// task.
//
// Two concrete providers live behind the seam today: `LinearTrackerProvider`
// (POR-201) for remote Linear-backed projects and `LocalTrackerProvider`
// (POR-202) for file-backed `.dmn/` repos. Adding a new tracker (Jira,
// GitHub Issues, Plane, …) is a new case here plus a class implementing
// the interface — no other call sites change.

import type { DmnConfig } from "../config.ts";
import { LinearTrackerProvider } from "./linear.ts";
import { LocalTrackerProvider } from "./local.ts";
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
    /** Repo root containing `.dmn/` for the local tracker. Defaults to
     *  `process.cwd()` when omitted. Unused by remote providers. */
    repoRoot?: string;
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
            return new LocalTrackerProvider({
                root: env.repoRoot ?? process.cwd(),
                teamKey: config.linearTeamKey,
                statusMap,
            });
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
    CreateMilestoneInput,
    CreateProjectInput,
    Issue,
    Milestone,
    Project,
    StatusMap,
    TrackerProvider,
    UpdateIssuePatch,
    UpdateMilestonePatch,
    UpdateProjectPatch,
} from "./types.ts";
export {
    DEFAULT_LINEAR_STATUS_MAP,
    DEFAULT_LOCAL_STATUS_MAP,
} from "./types.ts";
export { LinearTrackerProvider } from "./linear.ts";
export { LocalTrackerProvider } from "./local.ts";
