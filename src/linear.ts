// Backwards-compat shim for POR-201. The Linear-backed implementation
// moved to `src/tracker/linear.ts` and now lives behind the canonical
// `TrackerProvider` interface. Consumer configs (Plexx, Mandala, …) that
// imported `LinearClient` or `LinearTrackerProvider` directly from
// `dmn/src/linear.ts` continue to work via this re-export.
//
// New code should import from `./tracker/linear.ts` (or from `./tracker/`
// for the typed factory `loadTracker()`).

export { LinearTrackerProvider } from "./tracker/linear.ts";
export type { IssueRef, LinearClient } from "./tracker/linear.ts";
