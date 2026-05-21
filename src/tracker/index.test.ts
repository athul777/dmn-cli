import { describe, expect, test } from "bun:test";
import type { DmnConfig } from "../config.ts";
import {
    DEFAULT_LINEAR_STATUS_MAP,
    DEFAULT_LOCAL_STATUS_MAP,
    DEFAULT_TRACKER_TYPE,
    loadTracker,
} from "./index.ts";
import type { CanonicalStatus, StatusMap } from "./types.ts";

function baseConfig(overrides: Partial<DmnConfig> = {}): DmnConfig {
    return {
        projectName: "test-project",
        linearTeamKey: "TST",
        runnerImage: "test-runner",
        labelPrefix: "test",
        baseBranch: { source: "literal", value: "main" },
        commitFormat: "",
        prTitleFormat: "",
        prBodyPrefix: "",
        testCmd: "",
        lintCmd: "",
        devServers: [],
        template: "render",
        ...overrides,
    };
}

describe("loadTracker", () => {
    test("defaults to linear when config.tracker is omitted", () => {
        expect(DEFAULT_TRACKER_TYPE).toBe("linear");
        // The concrete LinearTrackerProvider lands in POR-201; until then
        // the factory throws a clear "not yet implemented" error so the
        // seam is observable.
        expect(() => loadTracker(baseConfig())).toThrow(/POR-201/);
    });

    test("throws the linear-not-implemented error when tracker.type is 'linear'", () => {
        expect(() =>
            loadTracker(baseConfig({ tracker: { type: "linear" } })),
        ).toThrow(/linear tracker provider is not yet implemented/);
    });

    test("throws the local-not-implemented error when tracker.type is 'local'", () => {
        expect(() =>
            loadTracker(baseConfig({ tracker: { type: "local" } })),
        ).toThrow(/local tracker provider is not yet implemented/);
        expect(() =>
            loadTracker(baseConfig({ tracker: { type: "local" } })),
        ).toThrow(/POR-202/);
    });

    test("accepts a caller-supplied statusMap override", () => {
        const customMap: StatusMap = {
            queued: "To Do",
            in_progress: "Doing",
            in_review: "Review",
            done: "Shipped",
            needs_human: "Escalated",
            canceled: "Won't Do",
        };
        // Still throws (no concrete provider yet), but the call must not
        // reject the override before reaching the "not implemented" line.
        expect(() =>
            loadTracker(
                baseConfig({ tracker: { type: "linear", statusMap: customMap } }),
            ),
        ).toThrow(/POR-201/);
    });
});

describe("status map defaults", () => {
    test("DEFAULT_LINEAR_STATUS_MAP covers every canonical status", () => {
        const expected: CanonicalStatus[] = [
            "queued",
            "in_progress",
            "in_review",
            "done",
            "needs_human",
            "canceled",
        ];
        for (const k of expected) {
            expect(typeof DEFAULT_LINEAR_STATUS_MAP[k]).toBe("string");
            expect(DEFAULT_LINEAR_STATUS_MAP[k].length).toBeGreaterThan(0);
        }
    });

    test("DEFAULT_LINEAR_STATUS_MAP matches the literals snapshot.ts greps for today", () => {
        // These four literals are the ones cli.ts / snapshot.ts hardcode
        // today; the refactor in POR-201 must keep them as the defaults
        // so existing teams need no config change.
        expect(DEFAULT_LINEAR_STATUS_MAP.queued).toBe("Queued");
        expect(DEFAULT_LINEAR_STATUS_MAP.in_review).toBe("In Review");
        expect(DEFAULT_LINEAR_STATUS_MAP.in_progress).toBe("In Progress");
        expect(DEFAULT_LINEAR_STATUS_MAP.done).toBe("Done");
    });

    test("DEFAULT_LOCAL_STATUS_MAP is the identity map", () => {
        for (const k of Object.keys(DEFAULT_LOCAL_STATUS_MAP) as CanonicalStatus[]) {
            expect(DEFAULT_LOCAL_STATUS_MAP[k]).toBe(k);
        }
    });
});
