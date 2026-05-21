// Orchestration-tool integration tests (POR-214). Connects a real
// McpServer (with the orchestration tools registered) to an in-memory
// transport pair and drives the start→watch→review handoff end-to-end
// against fake tracker / VCS / run store fixtures.

import { describe, expect, test } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { buildDmnMcpServer } from "./server.ts";
import {
    type OrchestrationDeps,
    type RunCompletion,
    type WorkflowRunner,
} from "./orchestration.ts";
import type { RunRecord, RunStore } from "./run-store.ts";
import type {
    CanonicalStatus,
    CreateIssueInput,
    Issue,
    TrackerProvider,
    UpdateIssuePatch,
} from "../tracker/types.ts";
import type {
    OpenPrArgs,
    Pr,
    PrReview,
    ReviewComment,
    ReviewVerdict,
    VcsProvider,
} from "../vcs/types.ts";

function makeIssue(overrides: Partial<Issue> = {}): Issue {
    return {
        id: "POR-1",
        nativeId: "uuid-1",
        title: "first",
        description: "",
        status: "queued",
        labels: [],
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

function makeMockTracker(seed: Issue[] = [makeIssue()]): TrackerProvider {
    const issues = new Map<string, Issue>();
    for (const i of seed) issues.set(i.id, i);
    return {
        type: "mock",
        async listProjectIssues(projectId) {
            return [...issues.values()].filter((i) => i.project === projectId);
        },
        async getIssue(id) {
            const issue = issues.get(id);
            if (!issue) throw new Error(`not found: ${id}`);
            return issue;
        },
        async transitionStatus(id, status) {
            const issue = issues.get(id);
            if (!issue) throw new Error(`not found: ${id}`);
            issues.set(id, { ...issue, status: status as CanonicalStatus });
        },
        async addLabel() {},
        async removeLabel() {},
        async postComment() {},
        async listBlockers(id) {
            return issues.get(id)?.blockers ?? [];
        },
        async createIssue(input: CreateIssueInput) {
            const id = `POR-${issues.size + 1}`;
            const issue = makeIssue({ id, title: input.title });
            issues.set(id, issue);
            return issue;
        },
        async updateIssue(id, _patch: UpdateIssuePatch) {
            const issue = issues.get(id);
            if (!issue) throw new Error(`not found: ${id}`);
            return issue;
        },
    };
}

type VcsCall = { method: string; args: unknown };

type MockVcsOpts = {
    pr?: Pr | null;
    diff?: string;
    /** When true, findPrForIssueId returns the pr (title-search fallback). */
    onlyFindByIssueId?: boolean;
};

function makeMockVcs(opts: MockVcsOpts = {}): {
    vcs: VcsProvider;
    calls: VcsCall[];
} {
    const calls: VcsCall[] = [];
    const pr = opts.pr === undefined ? { number: 42, url: "https://example/pr/42" } : opts.pr;
    const diff = opts.diff ?? "diff --git a/x b/x\n";
    const vcs: VcsProvider = {
        async findPrForBranch(branch) {
            calls.push({ method: "findPrForBranch", args: { branch } });
            return opts.onlyFindByIssueId ? null : pr;
        },
        async findPrForIssueId(issueId) {
            calls.push({ method: "findPrForIssueId", args: { issueId } });
            return pr;
        },
        async getPrDiff(prNumber) {
            calls.push({ method: "getPrDiff", args: { prNumber } });
            return diff;
        },
        async getPrReview(prNumber) {
            calls.push({ method: "getPrReview", args: { prNumber } });
            const review: PrReview = { verdict: null, body: "", comments: [] };
            return review;
        },
        async submitPrReview(
            prNumber: number,
            verdict: ReviewVerdict,
            body: string,
            comments: ReviewComment[],
        ) {
            calls.push({
                method: "submitPrReview",
                args: { prNumber, verdict, body, comments },
            });
        },
        async openPr(_args: OpenPrArgs) {
            calls.push({ method: "openPr", args: _args });
            return pr ?? { number: 1 };
        },
        async submitPrReviewComment(_prNumber: number, _body: string) {
            // Not exercised by these tests; present so the stub satisfies
            // the VcsProvider interface added in POR-206.
        },
        async addPrComment(
            _prNumber: number,
            _body: string,
            _opts?: { path?: string; line?: number },
        ) {
            // See submitPrReviewComment note above.
        },
        async mergePr(_prNumber: number, _method: "squash" | "rebase" | "merge") {
            // See submitPrReviewComment note above.
        },
    };
    return { vcs, calls };
}

/** Synchronous in-memory RunStore used for tests so assertions can read
 *  state without disk I/O. */
function makeMemoryStore(): RunStore & { records(): RunRecord[] } {
    const records = new Map<string, RunRecord>();
    const logs = new Map<string, string>();
    const halts = new Set<string>();
    return {
        async create(record) {
            records.set(record.run_id, record);
            logs.set(record.run_id, "");
        },
        async read(id) {
            return records.get(id) ?? null;
        },
        async list() {
            return [...records.values()].sort((a, b) =>
                a.started_at.localeCompare(b.started_at),
            );
        },
        async update(id, patch) {
            const prev = records.get(id);
            if (!prev) return null;
            const next = { ...prev, ...patch };
            records.set(id, next);
            return next;
        },
        async appendLog(id, chunk) {
            logs.set(id, (logs.get(id) ?? "") + chunk);
        },
        async readLog(id, since, until) {
            const buf = logs.get(id) ?? "";
            if (since === undefined && until === undefined) return buf;
            const s = Math.max(0, Math.min(buf.length, since ?? 0));
            const e = until === undefined ? buf.length : Math.max(s, Math.min(buf.length, until));
            return buf.slice(s, e);
        },
        async setHalt(id) {
            halts.add(id);
        },
        async clearHalt(id) {
            halts.delete(id);
        },
        async isHalted(id) {
            return halts.has(id);
        },
        records: () => [...records.values()],
    };
}

/** Schedule task synchronously inside tests so the workflow completion
 *  reflects in the store before `dmn_get_run` is called. */
function syncSchedule(task: () => Promise<void>): void {
    void task();
}

async function connectClient(
    tracker: TrackerProvider,
    orchestration: OrchestrationDeps,
): Promise<Client> {
    const server = buildDmnMcpServer(tracker, { orchestration });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "test-client", version: "0.0.0" });
    await Promise.all([
        server.connect(serverTransport),
        client.connect(clientTransport),
    ]);
    return client;
}

function textContent(result: unknown): Array<{ type: "text"; text: string }> {
    const content = (result as { content: unknown }).content;
    return content as Array<{ type: "text"; text: string }>;
}

function decodeJsonText(result: unknown): unknown {
    const blocks = textContent(result);
    return JSON.parse(blocks[0]!.text);
}

function textResource(result: { contents: ReadonlyArray<unknown> }): {
    uri: string;
    text: string;
    mimeType?: string;
} {
    return result.contents[0] as { uri: string; text: string; mimeType?: string };
}

describe("orchestration — tool surface", () => {
    test("registers all orchestration tools alongside the tracker tools", async () => {
        const tracker = makeMockTracker();
        const { vcs } = makeMockVcs();
        const store = makeMemoryStore();
        const client = await connectClient(tracker, {
            store,
            vcs,
            defaultWorkflow: "implement-review",
            runWorkflow: async () => ({ status: "done" }),
            schedule: syncSchedule,
        });
        const { tools } = await client.listTools();
        const names = tools.map((t) => t.name).sort();
        for (const expected of [
            "dmn_start_task",
            "dmn_get_run",
            "dmn_list_runs",
            "dmn_get_logs",
            "dmn_halt_task",
            "dmn_resume_task",
            "dmn_get_pr",
            "dmn_get_diff",
            "dmn_review_pr",
        ]) {
            expect(names).toContain(expected);
        }
        // Tracker tools still present.
        expect(names).toContain("dmn_get_issue");
    });
});

describe("orchestration — start_task → get_run → get_logs", () => {
    test("starts a workflow, returns the run_id, and reflects done state once the runner finishes", async () => {
        const tracker = makeMockTracker();
        const { vcs } = makeMockVcs();
        const store = makeMemoryStore();
        const runner: WorkflowRunner = async ({ runId, store }) => {
            await store.appendLog(runId, "hello from workflow\n");
            return { status: "done", pr_number: 99 };
        };
        const client = await connectClient(tracker, {
            store,
            vcs,
            defaultWorkflow: "implement-review",
            runWorkflow: runner,
            schedule: syncSchedule,
        });
        const startRes = await client.callTool({
            name: "dmn_start_task",
            arguments: { id: "POR-1" },
        });
        const started = decodeJsonText(startRes) as {
            run_id: string;
            status: string;
            workflow: string;
        };
        expect(started.status).toBe("running");
        expect(started.workflow).toBe("implement-review");
        // Workflow completed synchronously inside the test; fetch the
        // current record.
        const getRes = await client.callTool({
            name: "dmn_get_run",
            arguments: { run_id: started.run_id },
        });
        const record = decodeJsonText(getRes) as RunRecord;
        expect(record.status).toBe("done");
        expect(record.pr_number).toBe(99);
        expect(record.linear_id).toBe("POR-1");
        // Logs captured.
        const logsRes = await client.callTool({
            name: "dmn_get_logs",
            arguments: { run_id: started.run_id },
        });
        expect(textContent(logsRes)[0]?.text).toBe("hello from workflow\n");
    });

    test("get_logs honours since/until slicing", async () => {
        const tracker = makeMockTracker();
        const { vcs } = makeMockVcs();
        const store = makeMemoryStore();
        const runner: WorkflowRunner = async ({ runId, store }) => {
            await store.appendLog(runId, "0123456789");
            return { status: "done" };
        };
        const client = await connectClient(tracker, {
            store,
            vcs,
            defaultWorkflow: "implement-review",
            runWorkflow: runner,
            schedule: syncSchedule,
        });
        const startRes = await client.callTool({
            name: "dmn_start_task",
            arguments: { id: "POR-1" },
        });
        const runId = (decodeJsonText(startRes) as { run_id: string }).run_id;
        const sliceRes = await client.callTool({
            name: "dmn_get_logs",
            arguments: { run_id: runId, since: 2, until: 5 },
        });
        expect(textContent(sliceRes)[0]?.text).toBe("234");
    });

    test("dmn_get_run surfaces an isError on an unknown run_id", async () => {
        const tracker = makeMockTracker();
        const { vcs } = makeMockVcs();
        const store = makeMemoryStore();
        const client = await connectClient(tracker, {
            store,
            vcs,
            defaultWorkflow: "implement-review",
            schedule: syncSchedule,
            runWorkflow: async () => ({ status: "done" }),
        });
        const result = await client.callTool({
            name: "dmn_get_run",
            arguments: { run_id: "ghost" },
        });
        expect(result.isError).toBe(true);
    });

    test("dmn_start_task refuses when a run is already in flight for the issue", async () => {
        const tracker = makeMockTracker();
        const { vcs } = makeMockVcs();
        const store = makeMemoryStore();
        // Workflow runner that never resolves — keeps the first run pinned
        // to `running` so the second start sees the conflict.
        const neverResolves: WorkflowRunner = () => new Promise<RunCompletion>(() => {});
        const client = await connectClient(tracker, {
            store,
            vcs,
            defaultWorkflow: "implement-review",
            runWorkflow: neverResolves,
            schedule: syncSchedule,
        });
        await client.callTool({
            name: "dmn_start_task",
            arguments: { id: "POR-1" },
        });
        const second = await client.callTool({
            name: "dmn_start_task",
            arguments: { id: "POR-1" },
        });
        expect(second.isError).toBe(true);
        const text = textContent(second)[0]?.text ?? "";
        expect(text).toContain("already has a running task");
    });

    test("dmn_start_task is unavailable when runWorkflow is omitted", async () => {
        const tracker = makeMockTracker();
        const { vcs } = makeMockVcs();
        const store = makeMemoryStore();
        const client = await connectClient(tracker, {
            store,
            vcs,
            defaultWorkflow: "implement-review",
        });
        const result = await client.callTool({
            name: "dmn_start_task",
            arguments: { id: "POR-1" },
        });
        expect(result.isError).toBe(true);
        expect(textContent(result)[0]?.text ?? "").toContain("workflow runner");
    });
});

describe("orchestration — halt and resume", () => {
    test("halt_task sets the sentinel and the workflow runner sees isHalted true", async () => {
        const tracker = makeMockTracker();
        const { vcs } = makeMockVcs();
        const store = makeMemoryStore();
        let observed = false;
        // Manual gate: the runner waits for `release` before sampling the
        // halt sentinel, so we can deterministically interleave
        // halt_task before the runner runs.
        let release!: () => void;
        const gate = new Promise<void>((resolve) => {
            release = resolve;
        });
        const runner: WorkflowRunner = async ({ isHalted }) => {
            await gate;
            observed = await isHalted();
            return observed
                ? { status: "paused", failure: { kind: "halted" } }
                : { status: "done" };
        };
        const client = await connectClient(tracker, {
            store,
            vcs,
            defaultWorkflow: "implement-review",
            runWorkflow: runner,
            schedule: syncSchedule,
        });
        const startRes = await client.callTool({
            name: "dmn_start_task",
            arguments: { id: "POR-1" },
        });
        const runId = (decodeJsonText(startRes) as { run_id: string }).run_id;
        const haltRes = await client.callTool({
            name: "dmn_halt_task",
            arguments: { run_id: runId },
        });
        expect(
            (decodeJsonText(haltRes) as { halt_requested: boolean }).halt_requested,
        ).toBe(true);
        // Let the runner sample the halt sentinel.
        release();
        // Yield until the orchestrator's post-completion update writes the
        // final status back to the store.
        for (let i = 0; i < 20; i++) {
            await new Promise((resolve) => setImmediate(resolve));
            if ((await store.read(runId))?.status === "paused") break;
        }
        expect(observed).toBe(true);
        const record = await store.read(runId);
        expect(record?.status).toBe("paused");
    });

    test("resume_task clears the sentinel and re-launches the workflow", async () => {
        const tracker = makeMockTracker();
        const { vcs } = makeMockVcs();
        const store = makeMemoryStore();
        let calls = 0;
        const runner: WorkflowRunner = async () => {
            calls++;
            // First call pauses; second call (after resume) completes ok.
            if (calls === 1) return { status: "paused", failure: { kind: "halted" } };
            return { status: "done" };
        };
        const client = await connectClient(tracker, {
            store,
            vcs,
            defaultWorkflow: "implement-review",
            runWorkflow: runner,
            schedule: syncSchedule,
        });
        const startRes = await client.callTool({
            name: "dmn_start_task",
            arguments: { id: "POR-1" },
        });
        const runId = (decodeJsonText(startRes) as { run_id: string }).run_id;
        // After first run, record should be paused.
        expect((await store.read(runId))?.status).toBe("paused");
        await store.setHalt(runId);
        const resumeRes = await client.callTool({
            name: "dmn_resume_task",
            arguments: { run_id: runId },
        });
        expect(resumeRes.isError).toBeFalsy();
        expect(await store.isHalted(runId)).toBe(false);
        expect(calls).toBe(2);
        expect((await store.read(runId))?.status).toBe("done");
    });

    test("resume_task refuses to act on a terminated run", async () => {
        const tracker = makeMockTracker();
        const { vcs } = makeMockVcs();
        const store = makeMemoryStore();
        const runner: WorkflowRunner = async () => ({ status: "done" });
        const client = await connectClient(tracker, {
            store,
            vcs,
            defaultWorkflow: "implement-review",
            runWorkflow: runner,
            schedule: syncSchedule,
        });
        const startRes = await client.callTool({
            name: "dmn_start_task",
            arguments: { id: "POR-1" },
        });
        const runId = (decodeJsonText(startRes) as { run_id: string }).run_id;
        const resumeRes = await client.callTool({
            name: "dmn_resume_task",
            arguments: { run_id: runId },
        });
        expect(resumeRes.isError).toBe(true);
        const text = textContent(resumeRes)[0]?.text ?? "";
        expect(text).toContain("terminated");
    });
});

describe("orchestration — PR tools", () => {
    test("dmn_get_pr resolves via the branch first, then falls back to issue id", async () => {
        const tracker = makeMockTracker();
        const { vcs, calls } = makeMockVcs({ onlyFindByIssueId: true });
        const store = makeMemoryStore();
        const client = await connectClient(tracker, {
            store,
            vcs,
            defaultWorkflow: "implement-review",
            runWorkflow: async () => ({ status: "done" }),
            schedule: syncSchedule,
        });
        const result = await client.callTool({
            name: "dmn_get_pr",
            arguments: { issue_id: "POR-1" },
        });
        const pr = decodeJsonText(result) as Pr | null;
        expect(pr?.number).toBe(42);
        expect(calls.map((c) => c.method)).toEqual([
            "findPrForBranch",
            "findPrForIssueId",
        ]);
    });

    test("dmn_get_diff returns the unified diff for the discovered PR", async () => {
        const tracker = makeMockTracker();
        const diff = "diff --git a/x b/x\n--- a/x\n+++ b/x\n";
        const { vcs, calls } = makeMockVcs({ diff });
        const store = makeMemoryStore();
        const client = await connectClient(tracker, {
            store,
            vcs,
            defaultWorkflow: "implement-review",
            runWorkflow: async () => ({ status: "done" }),
            schedule: syncSchedule,
        });
        const result = await client.callTool({
            name: "dmn_get_diff",
            arguments: { issue_id: "POR-1" },
        });
        expect(textContent(result)[0]?.text).toBe(diff);
        expect(calls.find((c) => c.method === "getPrDiff")).toBeDefined();
    });

    test("dmn_get_diff raises an error when no PR exists for the issue", async () => {
        const tracker = makeMockTracker();
        const { vcs } = makeMockVcs({ pr: null });
        const store = makeMemoryStore();
        const client = await connectClient(tracker, {
            store,
            vcs,
            defaultWorkflow: "implement-review",
            runWorkflow: async () => ({ status: "done" }),
            schedule: syncSchedule,
        });
        const result = await client.callTool({
            name: "dmn_get_diff",
            arguments: { issue_id: "POR-1" },
        });
        expect(result.isError).toBe(true);
        expect(textContent(result)[0]?.text ?? "").toContain("no open PR");
    });

    test("dmn_review_pr submits the verdict, body, and inline comments through the VCS provider", async () => {
        const tracker = makeMockTracker();
        const { vcs, calls } = makeMockVcs();
        const store = makeMemoryStore();
        const client = await connectClient(tracker, {
            store,
            vcs,
            defaultWorkflow: "implement-review",
            runWorkflow: async () => ({ status: "done" }),
            schedule: syncSchedule,
        });
        const result = await client.callTool({
            name: "dmn_review_pr",
            arguments: {
                issue_id: "POR-1",
                verdict: "changes_needed",
                body: "looks close",
                comments: [
                    { path: "src/foo.ts", line: 12, body: "rename x to y" },
                ],
            },
        });
        const decoded = decodeJsonText(result) as {
            pr_number: number;
            verdict: string;
            submitted: boolean;
        };
        expect(decoded.pr_number).toBe(42);
        expect(decoded.verdict).toBe("changes_needed");
        const submit = calls.find((c) => c.method === "submitPrReview");
        expect(submit?.args).toEqual({
            prNumber: 42,
            verdict: "changes_needed",
            body: "looks close",
            comments: [
                { path: "src/foo.ts", line: 12, body: "rename x to y" },
            ],
        });
    });
});

describe("orchestration — start → watch → review handoff", () => {
    test("happy path: start_task, get_run shows done with pr_number, review_pr submits the verdict", async () => {
        const tracker = makeMockTracker();
        const { vcs, calls } = makeMockVcs();
        const store = makeMemoryStore();
        const runner: WorkflowRunner = async ({ runId, store }) => {
            await store.appendLog(runId, "implement done\n");
            return { status: "done", pr_number: 42 };
        };
        const client = await connectClient(tracker, {
            store,
            vcs,
            defaultWorkflow: "implement-review",
            runWorkflow: runner,
            schedule: syncSchedule,
        });
        const startRes = await client.callTool({
            name: "dmn_start_task",
            arguments: { id: "POR-1", workflow: "implement-review" },
        });
        const runId = (decodeJsonText(startRes) as { run_id: string }).run_id;
        const runRes = await client.callTool({
            name: "dmn_get_run",
            arguments: { run_id: runId },
        });
        const run = decodeJsonText(runRes) as RunRecord;
        expect(run.status).toBe("done");
        expect(run.pr_number).toBe(42);
        await client.callTool({
            name: "dmn_review_pr",
            arguments: {
                issue_id: "POR-1",
                verdict: "approved",
                body: "ship it",
            },
        });
        const submit = calls.find((c) => c.method === "submitPrReview");
        expect(submit).toBeDefined();
    });
});

describe("orchestration — resources", () => {
    test("dmn://runs/{run_id} returns the JSON record", async () => {
        const tracker = makeMockTracker();
        const { vcs } = makeMockVcs();
        const store = makeMemoryStore();
        const runner: WorkflowRunner = async ({ runId, store }) => {
            await store.appendLog(runId, "hi\n");
            return { status: "done" };
        };
        const client = await connectClient(tracker, {
            store,
            vcs,
            defaultWorkflow: "implement-review",
            runWorkflow: runner,
            schedule: syncSchedule,
        });
        const startRes = await client.callTool({
            name: "dmn_start_task",
            arguments: { id: "POR-1" },
        });
        const runId = (decodeJsonText(startRes) as { run_id: string }).run_id;
        const res = await client.readResource({ uri: `dmn://runs/${runId}` });
        const first = textResource(res);
        const parsed = JSON.parse(first.text) as RunRecord;
        expect(parsed.run_id).toBe(runId);
        expect(parsed.status).toBe("done");
        expect(first.mimeType).toBe("application/json");
    });

    test("dmn://runs/{run_id}/logs returns the captured log buffer", async () => {
        const tracker = makeMockTracker();
        const { vcs } = makeMockVcs();
        const store = makeMemoryStore();
        const runner: WorkflowRunner = async ({ runId, store }) => {
            await store.appendLog(runId, "log line\n");
            return { status: "done" };
        };
        const client = await connectClient(tracker, {
            store,
            vcs,
            defaultWorkflow: "implement-review",
            runWorkflow: runner,
            schedule: syncSchedule,
        });
        const startRes = await client.callTool({
            name: "dmn_start_task",
            arguments: { id: "POR-1" },
        });
        const runId = (decodeJsonText(startRes) as { run_id: string }).run_id;
        const res = await client.readResource({
            uri: `dmn://runs/${runId}/logs`,
        });
        expect(textResource(res).text).toBe("log line\n");
    });
});
