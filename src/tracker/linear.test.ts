import { describe, expect, test } from "bun:test";
import { LinearTrackerProvider } from "./linear.ts";
import {
    DEFAULT_LINEAR_STATUS_MAP,
    type CanonicalStatus,
    type StatusMap,
} from "./types.ts";

/** Build a provider with a hard-coded statusMap so the test asserts
 *  translation independent of the defaults. */
function makeProvider(statusMap: StatusMap = DEFAULT_LINEAR_STATUS_MAP) {
    return new LinearTrackerProvider({
        client: { token: "lin_test" },
        statusMap,
    });
}

describe("LinearTrackerProvider — statusMap round-trip", () => {
    test("canonical → native uses the configured statusMap", () => {
        const p = makeProvider();
        expect(p.toNativeStatus("queued")).toBe("Queued");
        expect(p.toNativeStatus("in_progress")).toBe("In Progress");
        expect(p.toNativeStatus("in_review")).toBe("In Review");
        expect(p.toNativeStatus("done")).toBe("Done");
        expect(p.toNativeStatus("needs_human")).toBe("Todo");
        expect(p.toNativeStatus("canceled")).toBe("Canceled");
    });

    test("native → canonical inverts the configured statusMap", () => {
        const p = makeProvider();
        expect(p.toCanonicalStatus("Queued")).toBe("queued");
        expect(p.toCanonicalStatus("In Progress")).toBe("in_progress");
        expect(p.toCanonicalStatus("In Review")).toBe("in_review");
        expect(p.toCanonicalStatus("Done")).toBe("done");
        expect(p.toCanonicalStatus("Todo")).toBe("needs_human");
        expect(p.toCanonicalStatus("Canceled")).toBe("canceled");
    });

    test("native states with no canonical mapping return null (Backlog / Triage are filtered)", () => {
        const p = makeProvider();
        expect(p.toCanonicalStatus("Backlog")).toBe(null);
        expect(p.toCanonicalStatus("Triage")).toBe(null);
        expect(p.toCanonicalStatus("Cancelled")).toBe(null); // double-l typo; default uses "Canceled"
    });

    test("round-trip is the identity for every canonical state under the default map", () => {
        const p = makeProvider();
        const canonical: CanonicalStatus[] = [
            "queued",
            "in_progress",
            "in_review",
            "done",
            "needs_human",
            "canceled",
        ];
        for (const c of canonical) {
            const native = p.toNativeStatus(c);
            expect(p.toCanonicalStatus(native)).toBe(c);
        }
    });

    test("a custom statusMap is honoured on both directions", () => {
        const custom: StatusMap = {
            queued: "Up Next",
            in_progress: "Doing",
            in_review: "Under Review",
            done: "Shipped",
            needs_human: "Stuck",
            canceled: "Won't Do",
        };
        const p = makeProvider(custom);
        expect(p.toNativeStatus("queued")).toBe("Up Next");
        expect(p.toCanonicalStatus("Up Next")).toBe("queued");
        expect(p.toNativeStatus("needs_human")).toBe("Stuck");
        expect(p.toCanonicalStatus("Stuck")).toBe("needs_human");
        // Default-map literals must NOT resolve under a custom map.
        expect(p.toCanonicalStatus("Queued")).toBe(null);
        expect(p.toCanonicalStatus("Todo")).toBe(null);
    });
});

describe("LinearTrackerProvider — discriminant", () => {
    test("type field is 'linear' for runtime narrowing", () => {
        const p = makeProvider();
        expect(p.type).toBe("linear");
    });
});

describe("LinearTrackerProvider — listProjectIssues mapping", () => {
    /** Build a fake fetch that returns a canned Linear GraphQL response.
     *  The provider should translate each node into a canonical Issue and
     *  drop nodes whose native state has no canonical mapping. */
    const fakeFetch = (payload: unknown): typeof fetch => {
        return (async () =>
            new Response(JSON.stringify({ data: payload }), {
                status: 200,
                headers: { "Content-Type": "application/json" },
            })) as unknown as typeof fetch;
    };

    test("translates Linear nodes into canonical Issue records", async () => {
        const p = new LinearTrackerProvider({
            client: {
                token: "lin_test",
                fetch: fakeFetch({
                    project: {
                        issues: {
                            nodes: [
                                {
                                    id: "uuid-1",
                                    identifier: "POR-1",
                                    title: "Task 1",
                                    description: "desc 1",
                                    state: { name: "Queued" },
                                    assignee: { email: "alice@example.com" },
                                    team: { id: "team-uuid", key: "POR" },
                                    labels: { nodes: [{ id: "l1", name: "label-a" }] },
                                    project: { id: "proj-uuid" },
                                    projectMilestone: null,
                                    createdAt: "2026-01-01T00:00:00.000Z",
                                    updatedAt: "2026-01-02T00:00:00.000Z",
                                    completedAt: null,
                                    canceledAt: null,
                                    inverseRelations: { nodes: [] },
                                },
                                {
                                    id: "uuid-2",
                                    identifier: "POR-2",
                                    title: "Backlog Item",
                                    description: null,
                                    state: { name: "Backlog" }, // no canonical map
                                    assignee: null,
                                    team: { id: "team-uuid", key: "POR" },
                                    labels: { nodes: [] },
                                    project: null,
                                    projectMilestone: null,
                                    createdAt: "2026-01-01T00:00:00.000Z",
                                    updatedAt: "2026-01-02T00:00:00.000Z",
                                    completedAt: null,
                                    canceledAt: null,
                                    inverseRelations: { nodes: [] },
                                },
                                {
                                    id: "uuid-3",
                                    identifier: "POR-3",
                                    title: "Blocked",
                                    description: "",
                                    state: { name: "Todo" }, // → needs_human canonical
                                    assignee: null,
                                    team: { id: "team-uuid", key: "POR" },
                                    labels: { nodes: [] },
                                    project: null,
                                    projectMilestone: { id: "ms-1" },
                                    createdAt: "2026-01-01T00:00:00.000Z",
                                    updatedAt: "2026-01-02T00:00:00.000Z",
                                    completedAt: null,
                                    canceledAt: null,
                                    inverseRelations: {
                                        nodes: [
                                            {
                                                type: "blocks",
                                                issue: { identifier: "POR-1" },
                                            },
                                            {
                                                type: "related",
                                                issue: { identifier: "POR-99" },
                                            },
                                        ],
                                    },
                                },
                            ],
                        },
                    },
                }),
            },
        });
        const issues = await p.listProjectIssues("proj-uuid");
        // POR-2 (Backlog) is dropped — no canonical mapping.
        expect(issues.map((i) => i.id)).toEqual(["POR-1", "POR-3"]);
        const por1 = issues[0];
        expect(por1.nativeId).toBe("uuid-1");
        expect(por1.status).toBe("queued");
        expect(por1.assignee).toBe("alice@example.com");
        expect(por1.labels).toEqual(["label-a"]);
        const por3 = issues[1];
        expect(por3.status).toBe("needs_human"); // "Todo" → needs_human
        // Only the "blocks" relation becomes a blocker — "related" is filtered out.
        expect(por3.blockers).toEqual(["POR-1"]);
        expect(por3.milestone).toBe("ms-1");
    });
});
