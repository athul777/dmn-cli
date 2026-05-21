import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { parseIssue, parseComments } from "./parse.ts";
import { LocalStore, StoreError } from "./store.ts";
import type { WorkflowTransitions } from "./types.ts";

let root: string;

beforeEach(async () => {
    root = await fs.mkdtemp(join(tmpdir(), `dmn-store-test-${process.pid}-`));
});

afterEach(async () => {
    await fs.rm(root, { recursive: true, force: true });
});

function makeStore(now?: () => Date): LocalStore {
    return new LocalStore({ root, teamKey: "DMN", now });
}

describe("LocalStore.createIssue", () => {
    test("allocates the next id, writes the file, fills timestamps", async () => {
        const fixedNow = new Date("2026-05-21T10:00:00Z");
        const store = makeStore(() => fixedNow);
        const issue = await store.createIssue({
            title: "First",
            description: "Hello.",
            labels: ["core"],
            project: "dmn-core",
        });
        expect(issue.id).toBe("DMN-1");
        expect(issue.status).toBe("queued");
        expect(issue.created_at).toBe("2026-05-21T10:00:00Z");
        expect(issue.updated_at).toBe("2026-05-21T10:00:00Z");
        expect(issue.completed_at).toBeNull();
        expect(issue.canceled_at).toBeNull();

        const onDisk = await fs.readFile(store.issuePath("DMN-1"), "utf-8");
        // File is a parseable issue with the same id.
        expect(parseIssue(onDisk).id).toBe("DMN-1");
        expect(onDisk).toContain("# First");
        expect(onDisk).toContain("Hello.");
    });

    test("populates completed_at when created with status=done", async () => {
        const fixedNow = new Date("2026-05-21T10:00:00Z");
        const store = makeStore(() => fixedNow);
        const issue = await store.createIssue({ title: "Already shipped", status: "done" });
        expect(issue.completed_at).toBe("2026-05-21T10:00:00Z");
        expect(issue.canceled_at).toBeNull();
    });
});

describe("LocalStore.listIssues", () => {
    test("returns issues in natural id order", async () => {
        const store = makeStore();
        // Allocate sequentially so id ordering is DMN-1 .. DMN-12.
        for (let i = 0; i < 12; i++) {
            await store.createIssue({ title: `Issue ${i + 1}` });
        }
        const issues = await store.listIssues();
        expect(issues.map((i) => i.id)).toEqual([
            "DMN-1", "DMN-2", "DMN-3", "DMN-4", "DMN-5", "DMN-6",
            "DMN-7", "DMN-8", "DMN-9", "DMN-10", "DMN-11", "DMN-12",
        ]);
    });

    test("filters by status, project, milestone, assignee, label", async () => {
        const store = makeStore();
        await store.createIssue({ title: "A", status: "queued", project: "core", labels: ["bug"], assignee: "alice" });
        await store.createIssue({ title: "B", status: "in_progress", project: "core", labels: ["feature"], assignee: "alice" });
        await store.createIssue({ title: "C", status: "queued", project: "docs", labels: ["bug"], assignee: null });
        await store.createIssue({ title: "D", status: "done", project: "core", milestone: "v0.2" });

        expect((await store.listIssues({ status: "queued" })).map((i) => i.id)).toEqual(["DMN-1", "DMN-3"]);
        expect((await store.listIssues({ status: ["queued", "in_progress"] })).map((i) => i.id)).toEqual([
            "DMN-1", "DMN-2", "DMN-3",
        ]);
        expect((await store.listIssues({ project: "core" })).map((i) => i.id)).toEqual([
            "DMN-1", "DMN-2", "DMN-4",
        ]);
        // Schema-given example: status=queued AND project=core.
        expect(
            (await store.listIssues({ status: "queued", project: "core" })).map((i) => i.id),
        ).toEqual(["DMN-1"]);
        expect((await store.listIssues({ assignee: null })).map((i) => i.id)).toEqual(["DMN-3", "DMN-4"]);
        expect((await store.listIssues({ label: "bug" })).map((i) => i.id)).toEqual(["DMN-1", "DMN-3"]);
        expect((await store.listIssues({ milestone: "v0.2" })).map((i) => i.id)).toEqual(["DMN-4"]);
    });

    test("returns empty when no issues exist", async () => {
        const store = makeStore();
        expect(await store.listIssues()).toEqual([]);
    });
});

describe("LocalStore.updateIssue", () => {
    test("preserves comments and unmodified frontmatter fields", async () => {
        // First write — fixed time A. Bump time, add comment. Bump time again, update.
        let now = new Date("2026-05-21T10:00:00Z");
        const store = new LocalStore({ root, teamKey: "DMN", now: () => now });
        const created = await store.createIssue({
            title: "Preserve me",
            description: "Body content.",
            labels: ["core"],
            project: "dmn-core",
            milestone: "v0.2",
            assignee: "alice@example.com",
        });
        now = new Date("2026-05-21T11:00:00Z");
        await store.addComment(created.id, { author: "alice@example.com", body: "First comment." });
        now = new Date("2026-05-21T12:00:00Z");
        await store.addComment(created.id, { author: "bob@example.com", body: "Second comment." });

        // Now update only the title and check everything else survives.
        now = new Date("2026-05-21T13:00:00Z");
        const updated = await store.updateIssue(created.id, { title: "Renamed" });
        expect(updated.title).toBe("Renamed");
        expect(updated.created_at).toBe(created.created_at);
        expect(updated.updated_at).toBe("2026-05-21T13:00:00Z");
        expect(updated.labels).toEqual(["core"]);
        expect(updated.project).toBe("dmn-core");
        expect(updated.milestone).toBe("v0.2");
        expect(updated.assignee).toBe("alice@example.com");
        const comments = parseComments(updated.body);
        expect(comments).toHaveLength(2);
        expect(comments[0].body).toBe("First comment.");
        expect(comments[1].body).toBe("Second comment.");
    });

    test("rejects depends_on pointing to self", async () => {
        const store = makeStore();
        const issue = await store.createIssue({ title: "Self" });
        await expect(
            store.updateIssue(issue.id, { depends_on: [issue.id] }),
        ).rejects.toThrow(/cannot depend on itself/);
    });
});

describe("LocalStore.transitionStatus", () => {
    test("validates against workflow transitions and rejects illegal moves", async () => {
        const transitions: WorkflowTransitions = {
            queued: ["in_progress", "canceled"],
            in_progress: ["in_review", "needs_human", "canceled"],
            in_review: ["done", "in_progress", "needs_human", "canceled"],
            needs_human: ["queued", "in_progress", "canceled"],
            done: [],
            canceled: ["queued"],
        };
        const store = makeStore();
        const issue = await store.createIssue({ title: "Workflow test" });
        // queued → in_review is illegal under the workflow.
        await expect(
            store.transitionStatus(issue.id, "in_review", { transitions }),
        ).rejects.toThrow(/illegal status transition/);
        // queued → in_progress is allowed.
        const moved = await store.transitionStatus(issue.id, "in_progress", { transitions });
        expect(moved.status).toBe("in_progress");
    });

    test("sets completed_at on transition to done", async () => {
        const fixed = new Date("2026-05-21T15:00:00Z");
        let now = new Date("2026-05-21T10:00:00Z");
        const store = new LocalStore({ root, teamKey: "DMN", now: () => now });
        const issue = await store.createIssue({ title: "Going to done" });
        now = fixed;
        const after = await store.transitionStatus(issue.id, "done");
        expect(after.status).toBe("done");
        expect(after.completed_at).toBe("2026-05-21T15:00:00Z");
        expect(after.canceled_at).toBeNull();
    });

    test("no-op when transitioning to the same status", async () => {
        const store = makeStore();
        const issue = await store.createIssue({ title: "Idempotent" });
        const after = await store.transitionStatus(issue.id, "queued");
        expect(after.updated_at).toBe(issue.updated_at);
    });
});

describe("LocalStore.addComment", () => {
    test("assigns monotonically increasing default comment ids", async () => {
        const store = makeStore();
        const issue = await store.createIssue({ title: "Commentable" });
        await store.addComment(issue.id, { author: "a@x", body: "one" });
        await store.addComment(issue.id, { author: "a@x", body: "two" });
        const refreshed = await store.getIssue(issue.id);
        const comments = parseComments(refreshed.body);
        expect(comments.map((c) => c.id)).toEqual(["c1", "c2"]);
    });
});

describe("LocalStore projects and milestones", () => {
    test("create + list + get round-trip projects", async () => {
        const store = makeStore(() => new Date("2026-04-12T00:00:00Z"));
        await store.createProject({ id: "dmn-core", name: "dmn core" });
        await store.createProject({
            id: "dmn-docs",
            name: "dmn docs",
            description: "Documentation effort.",
        });
        const all = await store.listProjects();
        expect(all.map((p) => p.id).sort()).toEqual(["dmn-core", "dmn-docs"]);
        const docs = await store.getProject("dmn-docs");
        expect(docs.description).toBe("Documentation effort.");
    });

    test("rejects creating a duplicate project", async () => {
        const store = makeStore();
        await store.createProject({ id: "dmn-core", name: "dmn core" });
        await expect(
            store.createProject({ id: "dmn-core", name: "dmn core" }),
        ).rejects.toThrow(/already exists/);
    });

    test("create + get round-trip milestones with optional fields", async () => {
        const store = makeStore();
        await store.createMilestone({
            id: "v0.2",
            name: "dmn v0.2",
            project: "dmn-core",
            target_date: "2026-06-15",
        });
        const m = await store.getMilestone("v0.2");
        expect(m.target_date).toBe("2026-06-15");
        expect(m.project).toBe("dmn-core");
    });

    test("getProject / getMilestone throw StoreError on missing record", async () => {
        const store = makeStore();
        await expect(store.getProject("missing")).rejects.toThrow(StoreError);
        await expect(store.getMilestone("missing")).rejects.toThrow(StoreError);
        await expect(store.getIssue("DMN-999")).rejects.toThrow(StoreError);
    });
});

describe("LocalStore workflow loader", () => {
    test("getWorkflow parses a workflow file from .dmn/workflows", async () => {
        const path = join(root, ".dmn", "workflows", "implement-review.yml");
        await fs.mkdir(join(root, ".dmn", "workflows"), { recursive: true });
        await fs.writeFile(
            path,
            `name: implement-review
description: |
  Two-step.
transitions:
  queued:
    - in_progress
steps:
  - name: implement
    agent_executor: claude-code
    prompt_template: implement-container
    success_criteria: status_file_ok
    outputs_to_next_step:
      - pr_number
    retry_policy:
      max_strikes: 3
      max_transient_retries: 5
`,
        );
        const store = makeStore();
        const wf = await store.getWorkflow("implement-review");
        expect(wf.name).toBe("implement-review");
        expect(wf.transitions?.queued).toEqual(["in_progress"]);
    });
});
