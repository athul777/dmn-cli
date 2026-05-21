// MCP server tests (POR-211). Exercise the public protocol surface —
// tools/list, tools/call, resources/list, resources/read — by wiring the
// real McpServer to a real McpClient over the SDK's in-memory transport
// pair. The TrackerProvider is mocked so we assert what the server
// forwards/returns, not the underlying tracker semantics.

import { describe, expect, test } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { buildDmnMcpServer } from "./server.ts";
import type {
    CanonicalStatus,
    CreateIssueInput,
    Issue,
    TrackerProvider,
    UpdateIssuePatch,
} from "../tracker/types.ts";

type Call = { method: string; args: unknown };

function makeIssue(overrides: Partial<Issue> = {}): Issue {
    return {
        id: "POR-1",
        nativeId: "uuid-1",
        title: "first issue",
        description: "body of the first issue",
        status: "queued",
        labels: ["dmn/in-phase-run"],
        assignee: null,
        blockers: [],
        project: "proj-1",
        milestone: null,
        createdAt: "2026-05-21T00:00:00.000Z",
        updatedAt: "2026-05-21T00:00:00.000Z",
        completedAt: null,
        canceledAt: null,
        ...overrides,
    };
}

type MockTrackerOptions = { supportsBlockerMutations?: boolean };

function makeMockTracker(
    seed: Issue[] = [makeIssue()],
    opts: MockTrackerOptions = {},
): {
    tracker: TrackerProvider;
    calls: Call[];
} {
    const supportsBlockerMutations = opts.supportsBlockerMutations ?? true;
    const issues = new Map<string, Issue>();
    for (const i of seed) issues.set(i.id, i);
    const calls: Call[] = [];
    let nextId = issues.size + 1;
    const tracker: TrackerProvider = {
        type: "mock",
        async listProjectIssues(projectId: string) {
            calls.push({ method: "listProjectIssues", args: { projectId } });
            return [...issues.values()].filter((i) => i.project === projectId);
        },
        async getIssue(id: string) {
            calls.push({ method: "getIssue", args: { id } });
            const issue = issues.get(id);
            if (!issue) throw new Error(`not found: ${id}`);
            return issue;
        },
        async transitionStatus(id: string, status: CanonicalStatus) {
            calls.push({ method: "transitionStatus", args: { id, status } });
            const issue = issues.get(id);
            if (!issue) throw new Error(`not found: ${id}`);
            issues.set(id, { ...issue, status });
        },
        async addLabel(id: string, label: string) {
            calls.push({ method: "addLabel", args: { id, label } });
        },
        async removeLabel(id: string, label: string) {
            calls.push({ method: "removeLabel", args: { id, label } });
        },
        async postComment(id: string, body: string) {
            calls.push({ method: "postComment", args: { id, body } });
        },
        async listBlockers(id: string) {
            calls.push({ method: "listBlockers", args: { id } });
            return issues.get(id)?.blockers ?? [];
        },
        async createIssue(input: CreateIssueInput) {
            calls.push({ method: "createIssue", args: input });
            const id = `POR-${nextId++}`;
            const issue = makeIssue({
                id,
                nativeId: `uuid-${id}`,
                title: input.title,
                description: input.description ?? "",
                status: input.status ?? "queued",
                labels: input.labels ?? [],
                assignee: input.assignee ?? null,
                blockers: input.blockers ?? [],
                project: input.project ?? null,
                milestone: input.milestone ?? null,
            });
            issues.set(id, issue);
            return issue;
        },
        async updateIssue(id: string, patch: UpdateIssuePatch) {
            calls.push({ method: "updateIssue", args: { id, patch } });
            const issue = issues.get(id);
            if (!issue) throw new Error(`not found: ${id}`);
            const updated: Issue = {
                ...issue,
                ...(patch.title !== undefined ? { title: patch.title } : {}),
                ...(patch.description !== undefined
                    ? { description: patch.description }
                    : {}),
                ...(patch.status !== undefined ? { status: patch.status } : {}),
                ...(patch.assignee !== undefined ? { assignee: patch.assignee } : {}),
                ...(patch.milestone !== undefined
                    ? { milestone: patch.milestone }
                    : {}),
            };
            issues.set(id, updated);
            return updated;
        },
    };
    if (supportsBlockerMutations) {
        tracker.setBlockers = async (id: string, blockers: string[]) => {
            calls.push({ method: "setBlockers", args: { id, blockers } });
            const issue = issues.get(id);
            if (!issue) throw new Error(`not found: ${id}`);
            const updated: Issue = { ...issue, blockers };
            issues.set(id, updated);
            return updated;
        };
    }
    return { tracker, calls };
}

async function connectPair(tracker: TrackerProvider): Promise<Client> {
    const server = buildDmnMcpServer(tracker);
    const [clientTransport, serverTransport] = InMemoryTransport
        .createLinkedPair();
    const client = new Client({ name: "test-client", version: "0.0.0" });
    await Promise.all([
        server.connect(serverTransport),
        client.connect(clientTransport),
    ]);
    return client;
}

/** Narrow `CallToolResult.content` (a discriminated union of text/image/
 *  resource_link/resource/audio blocks) to the text-block subset the
 *  server actually emits. The SDK's response type is intentionally loose,
 *  so we narrow at the test seam. */
function textContent(
    result: unknown,
): Array<{ type: "text"; text: string }> {
    const content = (result as { content: unknown }).content;
    return content as Array<{ type: "text"; text: string }>;
}

function decodeJsonText(result: unknown): unknown {
    const blocks = textContent(result);
    expect(blocks[0]?.type).toBe("text");
    return JSON.parse(blocks[0]!.text);
}

/** Narrow `ReadResourceResult.contents[i]` (text-or-blob union) to the
 *  text branch. The SDK gives us a `{ uri, text?, blob? }`-shaped union
 *  per entry; resource handlers in this file always return the text
 *  branch, so casting at the test seam is safe. */
function textResource(
    result: { contents: ReadonlyArray<unknown> },
): { uri: string; text: string; mimeType?: string } {
    const first = result.contents[0] as {
        uri: string;
        text: string;
        mimeType?: string;
    };
    return first;
}

describe("dmn MCP server — initialize handshake", () => {
    test("advertises tools and resources capabilities", async () => {
        const { tracker } = makeMockTracker();
        const client = await connectPair(tracker);
        const caps = client.getServerCapabilities();
        expect(caps?.tools).toBeDefined();
        expect(caps?.resources).toBeDefined();
        const info = client.getServerVersion();
        expect(info?.name).toBe("dmn");
    });
});

describe("dmn MCP server — tools/list", () => {
    test("exposes the full tracker-tool surface", async () => {
        const { tracker } = makeMockTracker();
        const client = await connectPair(tracker);
        const { tools } = await client.listTools();
        const names = tools.map((t) => t.name).sort();
        expect(names).toEqual([
            "dmn_add_comment",
            "dmn_create_issue",
            "dmn_get_issue",
            "dmn_link_blocker",
            "dmn_list_blockers",
            "dmn_list_issues",
            "dmn_transition_status",
            "dmn_unlink_blocker",
            "dmn_update_issue",
        ]);
    });

    test("every tool has an inputSchema with at least one property or empty object", async () => {
        const { tracker } = makeMockTracker();
        const client = await connectPair(tracker);
        const { tools } = await client.listTools();
        for (const tool of tools) {
            expect(tool.inputSchema).toBeDefined();
            expect(tool.inputSchema.type).toBe("object");
        }
    });
});

describe("dmn MCP server — tools/call", () => {
    test("dmn_list_issues delegates to listProjectIssues and filters by status", async () => {
        const { tracker, calls } = makeMockTracker([
            makeIssue({ id: "POR-1", status: "queued" }),
            makeIssue({ id: "POR-2", status: "in_progress" }),
            makeIssue({ id: "POR-3", status: "done" }),
        ]);
        const client = await connectPair(tracker);
        const result = await client.callTool({
            name: "dmn_list_issues",
            arguments: { project: "proj-1", status: "queued" },
        });
        expect(calls.find((c) => c.method === "listProjectIssues")).toBeDefined();
        const issues = decodeJsonText(result) as Issue[];
        expect(issues).toHaveLength(1);
        expect(issues[0].id).toBe("POR-1");
        expect(issues[0].status).toBe("queued");
    });

    test("dmn_list_issues without status returns all matching project issues", async () => {
        const { tracker } = makeMockTracker([
            makeIssue({ id: "POR-1" }),
            makeIssue({ id: "POR-2", project: "other" }),
        ]);
        const client = await connectPair(tracker);
        const result = await client.callTool({
            name: "dmn_list_issues",
            arguments: { project: "proj-1" },
        });
        const issues = decodeJsonText(result) as Issue[];
        expect(issues.map((i) => i.id)).toEqual(["POR-1"]);
    });

    test("dmn_get_issue returns the canonical payload", async () => {
        const { tracker, calls } = makeMockTracker();
        const client = await connectPair(tracker);
        const result = await client.callTool({
            name: "dmn_get_issue",
            arguments: { id: "POR-1" },
        });
        expect(calls).toEqual([{ method: "getIssue", args: { id: "POR-1" } }]);
        const issue = decodeJsonText(result) as Issue;
        expect(issue.id).toBe("POR-1");
        expect(issue.title).toBe("first issue");
    });

    test("dmn_get_issue surfaces tracker errors via isError", async () => {
        const { tracker } = makeMockTracker();
        const client = await connectPair(tracker);
        const result = await client.callTool({
            name: "dmn_get_issue",
            arguments: { id: "POR-999" },
        });
        expect(result.isError).toBe(true);
    });

    test("dmn_create_issue forwards optional fields", async () => {
        const { tracker, calls } = makeMockTracker([]);
        const client = await connectPair(tracker);
        const result = await client.callTool({
            name: "dmn_create_issue",
            arguments: {
                title: "new thing",
                description: "body",
                status: "in_progress",
                labels: ["a", "b"],
                project: "proj-1",
            },
        });
        const created = decodeJsonText(result) as Issue;
        expect(created.title).toBe("new thing");
        expect(created.status).toBe("in_progress");
        expect(created.labels).toEqual(["a", "b"]);
        const createCall = calls.find((c) => c.method === "createIssue");
        expect(createCall?.args).toMatchObject({
            title: "new thing",
            description: "body",
            status: "in_progress",
            labels: ["a", "b"],
            project: "proj-1",
        });
    });

    test("dmn_update_issue patches only the provided fields", async () => {
        const { tracker, calls } = makeMockTracker();
        const client = await connectPair(tracker);
        await client.callTool({
            name: "dmn_update_issue",
            arguments: { id: "POR-1", title: "renamed" },
        });
        const updateCall = calls.find((c) => c.method === "updateIssue");
        expect(updateCall?.args).toEqual({
            id: "POR-1",
            patch: { title: "renamed" },
        });
    });

    test("dmn_transition_status forwards canonical status to the tracker", async () => {
        const { tracker, calls } = makeMockTracker();
        const client = await connectPair(tracker);
        const result = await client.callTool({
            name: "dmn_transition_status",
            arguments: { id: "POR-1", to: "in_review" },
        });
        expect(calls).toEqual([{
            method: "transitionStatus",
            args: { id: "POR-1", status: "in_review" },
        }]);
        const text = textContent(result)[0]?.text ?? "";
        expect(text).toContain("POR-1");
        expect(text).toContain("in_review");
    });

    test("dmn_transition_status rejects an unknown canonical status", async () => {
        const { tracker } = makeMockTracker();
        const client = await connectPair(tracker);
        const result = await client.callTool({
            name: "dmn_transition_status",
            arguments: { id: "POR-1", to: "not-a-status" },
        });
        expect(result.isError).toBe(true);
    });

    test("dmn_add_comment forwards id and body to postComment", async () => {
        const { tracker, calls } = makeMockTracker();
        const client = await connectPair(tracker);
        await client.callTool({
            name: "dmn_add_comment",
            arguments: { id: "POR-1", body: "looks good" },
        });
        expect(calls).toEqual([{
            method: "postComment",
            args: { id: "POR-1", body: "looks good" },
        }]);
    });

    test("dmn_list_blockers returns the blocker ids", async () => {
        const { tracker } = makeMockTracker([
            makeIssue({ id: "POR-1", blockers: ["POR-2", "POR-3"] }),
        ]);
        const client = await connectPair(tracker);
        const result = await client.callTool({
            name: "dmn_list_blockers",
            arguments: { id: "POR-1" },
        });
        expect(decodeJsonText(result)).toEqual(["POR-2", "POR-3"]);
    });

    test("dmn_link_blocker is idempotent when the relation already exists", async () => {
        const { tracker, calls } = makeMockTracker([
            makeIssue({ id: "POR-1", blockers: ["POR-2"] }),
        ]);
        const client = await connectPair(tracker);
        const result = await client.callTool({
            name: "dmn_link_blocker",
            arguments: { from: "POR-1", to: "POR-2" },
        });
        const text = textContent(result)[0]?.text ?? "";
        expect(text).toContain("already blocked");
        expect(calls.find((c) => c.method === "setBlockers")).toBeUndefined();
    });

    test("dmn_link_blocker delegates to setBlockers with the new edge list", async () => {
        const { tracker, calls } = makeMockTracker([
            makeIssue({ id: "POR-1", blockers: ["POR-3"] }),
        ]);
        const client = await connectPair(tracker);
        const result = await client.callTool({
            name: "dmn_link_blocker",
            arguments: { from: "POR-1", to: "POR-2" },
        });
        const setCall = calls.find((c) => c.method === "setBlockers");
        expect(setCall?.args).toEqual({
            id: "POR-1",
            blockers: ["POR-3", "POR-2"],
        });
        const updated = decodeJsonText(result) as Issue;
        expect(updated.blockers).toEqual(["POR-3", "POR-2"]);
    });

    test("dmn_unlink_blocker delegates to setBlockers with the edge removed", async () => {
        const { tracker, calls } = makeMockTracker([
            makeIssue({ id: "POR-1", blockers: ["POR-2", "POR-3"] }),
        ]);
        const client = await connectPair(tracker);
        const result = await client.callTool({
            name: "dmn_unlink_blocker",
            arguments: { from: "POR-1", to: "POR-2" },
        });
        const setCall = calls.find((c) => c.method === "setBlockers");
        expect(setCall?.args).toEqual({ id: "POR-1", blockers: ["POR-3"] });
        const updated = decodeJsonText(result) as Issue;
        expect(updated.blockers).toEqual(["POR-3"]);
    });

    test("dmn_unlink_blocker is a no-op when the edge is absent", async () => {
        const { tracker, calls } = makeMockTracker([
            makeIssue({ id: "POR-1", blockers: [] }),
        ]);
        const client = await connectPair(tracker);
        const result = await client.callTool({
            name: "dmn_unlink_blocker",
            arguments: { from: "POR-1", to: "POR-2" },
        });
        const text = textContent(result)[0]?.text ?? "";
        expect(text).toContain("not blocked");
        expect(calls.find((c) => c.method === "setBlockers")).toBeUndefined();
    });

    test("dmn_link_blocker refuses when the tracker has no setBlockers", async () => {
        const { tracker } = makeMockTracker(
            [makeIssue({ id: "POR-1" })],
            { supportsBlockerMutations: false },
        );
        const client = await connectPair(tracker);
        const result = await client.callTool({
            name: "dmn_link_blocker",
            arguments: { from: "POR-1", to: "POR-2" },
        });
        expect(result.isError).toBe(true);
        const text = textContent(result)[0]?.text ?? "";
        expect(text).toContain("setBlockers");
    });

    test("dmn_unlink_blocker refuses when the tracker has no setBlockers", async () => {
        const { tracker } = makeMockTracker(
            [makeIssue({ id: "POR-1", blockers: ["POR-2"] })],
            { supportsBlockerMutations: false },
        );
        const client = await connectPair(tracker);
        const result = await client.callTool({
            name: "dmn_unlink_blocker",
            arguments: { from: "POR-1", to: "POR-2" },
        });
        expect(result.isError).toBe(true);
        const text = textContent(result)[0]?.text ?? "";
        expect(text).toContain("setBlockers");
    });
});

describe("dmn MCP server — resources/read", () => {
    test("dmn://issues/{id} renders the issue as markdown", async () => {
        const { tracker } = makeMockTracker([
            makeIssue({
                id: "POR-7",
                title: "the issue",
                description: "the body",
                status: "in_progress",
                labels: ["x"],
            }),
        ]);
        const client = await connectPair(tracker);
        const result = await client.readResource({ uri: "dmn://issues/POR-7" });
        expect(result.contents).toHaveLength(1);
        const first = textResource(result);
        expect(first.text).toContain("# POR-7 — the issue");
        expect(first.text).toContain("in_progress");
        expect(first.text).toContain("the body");
        expect(first.mimeType).toBe("text/markdown");
    });

    test("dmn://projects/{id} lists issues with their canonical status", async () => {
        const { tracker } = makeMockTracker([
            makeIssue({ id: "POR-1", title: "first", status: "queued" }),
            makeIssue({
                id: "POR-2",
                title: "second",
                status: "in_progress",
                blockers: ["POR-1"],
            }),
        ]);
        const client = await connectPair(tracker);
        const result = await client.readResource({
            uri: "dmn://projects/proj-1",
        });
        const text = textResource(result).text;
        expect(text).toContain("Project proj-1");
        expect(text).toContain("POR-1");
        expect(text).toContain("POR-2");
        expect(text).toContain("blocked by POR-1");
    });
});
