import { describe, expect, test } from "bun:test";
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DmnConfig } from "../config.ts";
import {
    DEFAULT_LINEAR_STATUS_MAP,
    DEFAULT_LOCAL_STATUS_MAP,
    DEFAULT_TRACKER_TYPE,
    LinearTrackerProvider,
    LocalTrackerProvider,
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
        const tracker = loadTracker(baseConfig(), { apiKey: "lin_test" });
        expect(tracker.type).toBe("linear");
        expect(tracker).toBeInstanceOf(LinearTrackerProvider);
    });

    test("constructs LinearTrackerProvider when tracker.type is 'linear'", () => {
        const tracker = loadTracker(
            baseConfig({ tracker: { type: "linear" } }),
            { apiKey: "lin_test" },
        );
        expect(tracker.type).toBe("linear");
        expect(tracker).toBeInstanceOf(LinearTrackerProvider);
    });

    test("throws when the linear tracker is selected but no apiKey is provided", () => {
        expect(() => loadTracker(baseConfig(), {})).toThrow(/apiKey/);
    });

    test("constructs LocalTrackerProvider when tracker.type is 'local'", async () => {
        const root = await fs.mkdtemp(
            join(tmpdir(), `dmn-tracker-factory-${process.pid}-`),
        );
        try {
            const tracker = loadTracker(
                baseConfig({ tracker: { type: "local" } }),
                { repoRoot: root },
            );
            expect(tracker.type).toBe("local");
            expect(tracker).toBeInstanceOf(LocalTrackerProvider);
        } finally {
            await fs.rm(root, { recursive: true, force: true });
        }
    });

    test("local tracker does not require an apiKey", async () => {
        const root = await fs.mkdtemp(
            join(tmpdir(), `dmn-tracker-factory-${process.pid}-`),
        );
        try {
            expect(() =>
                loadTracker(
                    baseConfig({ tracker: { type: "local" } }),
                    { repoRoot: root },
                ),
            ).not.toThrow();
        } finally {
            await fs.rm(root, { recursive: true, force: true });
        }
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
        const tracker = loadTracker(
            baseConfig({ tracker: { type: "linear", statusMap: customMap } }),
            { apiKey: "lin_test" },
        ) as LinearTrackerProvider;
        // The provider must honour the override on both directions of the
        // canonical ↔ native translation table.
        expect(tracker.toNativeStatus("queued")).toBe("To Do");
        expect(tracker.toCanonicalStatus("Doing")).toBe("in_progress");
        expect(tracker.toCanonicalStatus("Done")).toBe(null);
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
        // These four literals are the ones cli.ts / snapshot.ts hardcoded
        // pre-POR-201; the defaults must keep them so existing teams
        // continue to work without a config change.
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
