import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { LocalTrackerProvider } from "./local.ts";
import { LocalStore } from "./local/store.ts";
import { parseComments, parseIssue } from "./local/parse.ts";
import { buildSnapshot } from "../snapshot.ts";

let root: string;

beforeEach(async () => {
    root = await fs.mkdtemp(join(tmpdir(), `dmn-local-tracker-${process.pid}-`));
});

afterEach(async () => {
    await fs.rm(root, { recursive: true, force: true });
});

function makeProvider(now?: () => Date): LocalTrackerProvider {
    return new LocalTrackerProvider({ root, teamKey: "DMN", now });
}

function makeStore(now?: () => Date): LocalStore {
    return new LocalStore({ root, teamKey: "DMN", now });
}

describe("LocalTrackerProvider — listProjectIssues", () => {
    test("returns canonical Issues filtered by the project field", async () => {
        const store = makeStore(() => new Date("2026-05-21T10:00:00Z"));
        await store.createIssue({ title: "alpha", project: "p1" });
        await store.createIssue({ title: "beta", project: "p2" });
        await store.createIssue({ title: "gamma", project: "p1", status: "in_review" });

        const tracker = makeProvider();
        const p1 = await tracker.listProjectIssues("p1");
        expect(p1.map((i) => i.id)).toEqual(["DMN-1", "DMN-3"]);
        expect(p1[0].project).toBe("p1");
        expect(p1[0].nativeId).toBe("DMN-1");
        expect(p1[1].status).toBe("in_review");
    });

    test("returns empty array for unknown project", async () => {
        const store = makeStore();
        await store.createIssue({ title: "x", project: "real" });
        const tracker = makeProvider();
        expect(await tracker.listProjectIssues("nonexistent")).toEqual([]);
    });
});

describe("LocalTrackerProvider — getIssue", () => {
    test("returns the canonical Issue shape with depends_on mapped to blockers", async () => {
        const store = makeStore(() => new Date("2026-05-21T10:00:00Z"));
        await store.createIssue({ title: "Blocker" });
        await store.createIssue({
            title: "Dependent",
            description: "body content here",
            assignee: "alice@example.com",
            labels: ["bug", "p0"],
            project: "core",
            milestone: "v0.2",
            depends_on: ["DMN-1"],
        });

        const tracker = makeProvider();
        const issue = await tracker.getIssue("DMN-2");
        expect(issue.id).toBe("DMN-2");
        expect(issue.nativeId).toBe("DMN-2");
        expect(issue.title).toBe("Dependent");
        expect(issue.status).toBe("queued");
        expect(issue.labels).toEqual(["bug", "p0"]);
        expect(issue.assignee).toBe("alice@example.com");
        expect(issue.blockers).toEqual(["DMN-1"]);
        expect(issue.project).toBe("core");
        expect(issue.milestone).toBe("v0.2");
        expect(issue.createdAt).toBe("2026-05-21T10:00:00Z");
        // The description strips the leading `# title` heading so it
        // matches what Linear returns for the same field.
        expect(issue.description).toBe("body content here\n");
        expect(issue.description.startsWith("# ")).toBe(false);
    });

    test("returns empty description when the issue body is just the title heading", async () => {
        const store = makeStore();
        await store.createIssue({ title: "Empty body" });
        const tracker = makeProvider();
        const issue = await tracker.getIssue("DMN-1");
        expect(issue.description).toBe("");
    });
});

describe("LocalTrackerProvider — transitionStatus", () => {
    test("rewrites the frontmatter status atomically", async () => {
        const store = makeStore(() => new Date("2026-05-21T10:00:00Z"));
        await store.createIssue({ title: "Movable" });

        const tracker = makeProvider(() => new Date("2026-05-21T11:00:00Z"));
        await tracker.transitionStatus("DMN-1", "in_progress");

        const raw = await fs.readFile(store.issuePath("DMN-1"), "utf-8");
        const parsed = parseIssue(raw);
        expect(parsed.status).toBe("in_progress");
        expect(parsed.updated_at).toBe("2026-05-21T11:00:00Z");
    });

    test("sets completed_at on transition to done", async () => {
        const store = makeStore(() => new Date("2026-05-21T10:00:00Z"));
        await store.createIssue({ title: "Will finish" });

        const tracker = makeProvider(() => new Date("2026-05-21T12:00:00Z"));
        await tracker.transitionStatus("DMN-1", "done");
        const issue = await tracker.getIssue("DMN-1");
        expect(issue.status).toBe("done");
        expect(issue.completedAt).toBe("2026-05-21T12:00:00Z");
    });
});

describe("LocalTrackerProvider — addLabel / removeLabel", () => {
    test("addLabel appends idempotently", async () => {
        const store = makeStore();
        await store.createIssue({ title: "Label me", labels: ["existing"] });
        const tracker = makeProvider();
        await tracker.addLabel("DMN-1", "dmn/in-phase-run");
        await tracker.addLabel("DMN-1", "dmn/in-phase-run"); // no-op
        const issue = await tracker.getIssue("DMN-1");
        expect(issue.labels).toEqual(["existing", "dmn/in-phase-run"]);
    });

    test("removeLabel filters and is idempotent on absent labels", async () => {
        const store = makeStore();
        await store.createIssue({
            title: "Unlabel me",
            labels: ["a", "b", "c"],
        });
        const tracker = makeProvider();
        await tracker.removeLabel("DMN-1", "b");
        await tracker.removeLabel("DMN-1", "z"); // no-op
        const issue = await tracker.getIssue("DMN-1");
        expect(issue.labels).toEqual(["a", "c"]);
    });
});

describe("LocalTrackerProvider — postComment", () => {
    test("appends a comment under the default author 'dmn'", async () => {
        const store = makeStore(() => new Date("2026-05-21T10:00:00Z"));
        await store.createIssue({ title: "Commentable" });

        const tracker = makeProvider(() => new Date("2026-05-21T11:00:00Z"));
        await tracker.postComment("DMN-1", "first comment");
        await tracker.postComment("DMN-1", "second comment");

        const updated = await store.getIssue("DMN-1");
        const comments = parseComments(updated.body);
        expect(comments).toHaveLength(2);
        expect(comments[0].author).toBe("dmn");
        expect(comments[0].body).toBe("first comment");
        expect(comments[1].body).toBe("second comment");
    });

    test("honours the configured commentAuthor", async () => {
        const store = makeStore();
        await store.createIssue({ title: "Commentable" });
        const tracker = new LocalTrackerProvider({
            root,
            teamKey: "DMN",
            commentAuthor: "review-agent",
        });
        await tracker.postComment("DMN-1", "review notes");
        const updated = await store.getIssue("DMN-1");
        const comments = parseComments(updated.body);
        expect(comments[0].author).toBe("review-agent");
    });
});

describe("LocalTrackerProvider — blockers", () => {
    test("listBlockers returns depends_on", async () => {
        const store = makeStore();
        await store.createIssue({ title: "blocker A" });
        await store.createIssue({ title: "blocker B" });
        await store.createIssue({
            title: "dependent",
            depends_on: ["DMN-1", "DMN-2"],
        });
        const tracker = makeProvider();
        expect(await tracker.listBlockers("DMN-3")).toEqual(["DMN-1", "DMN-2"]);
    });

    test("setBlockers replaces the depends_on array on disk", async () => {
        const store = makeStore();
        await store.createIssue({ title: "A" });
        await store.createIssue({ title: "B" });
        await store.createIssue({ title: "C", depends_on: ["DMN-1"] });

        const tracker = makeProvider();
        const updated = await tracker.setBlockers!("DMN-3", ["DMN-1", "DMN-2"]);
        expect(updated.blockers).toEqual(["DMN-1", "DMN-2"]);
        const onDisk = await store.getIssue("DMN-3");
        expect(onDisk.depends_on).toEqual(["DMN-1", "DMN-2"]);
    });

    test("setBlockers can clear the blocker list", async () => {
        const store = makeStore();
        await store.createIssue({ title: "A" });
        await store.createIssue({ title: "B", depends_on: ["DMN-1"] });
        const tracker = makeProvider();
        const cleared = await tracker.setBlockers!("DMN-2", []);
        expect(cleared.blockers).toEqual([]);
    });
});

describe("LocalTrackerProvider — createIssue", () => {
    test("creates an issue with the canonical input shape (blockers → depends_on)", async () => {
        const tracker = makeProvider(() => new Date("2026-05-21T10:00:00Z"));
        const created = await tracker.createIssue({
            title: "Brand new",
            description: "Something to do.",
            labels: ["new"],
            project: "core",
            blockers: ["DMN-99"],
        });
        expect(created.id).toBe("DMN-1");
        expect(created.title).toBe("Brand new");
        expect(created.blockers).toEqual(["DMN-99"]);
        expect(created.project).toBe("core");
        expect(created.labels).toEqual(["new"]);
        expect(created.description).toBe("Something to do.\n");
    });
});

describe("LocalTrackerProvider — updateIssue", () => {
    test("updates only the patched fields", async () => {
        const store = makeStore(() => new Date("2026-05-21T10:00:00Z"));
        await store.createIssue({
            title: "Original",
            description: "Body",
            labels: ["x"],
            project: "core",
            milestone: "v0.2",
            assignee: "alice",
        });
        const tracker = makeProvider(() => new Date("2026-05-21T11:00:00Z"));
        const updated = await tracker.updateIssue("DMN-1", {
            title: "Renamed",
            status: "in_progress",
        });
        expect(updated.title).toBe("Renamed");
        expect(updated.status).toBe("in_progress");
        expect(updated.labels).toEqual(["x"]);
        expect(updated.project).toBe("core");
        expect(updated.assignee).toBe("alice");
        expect(updated.updatedAt).toBe("2026-05-21T11:00:00Z");
    });

    test("description patch rewrites the body using the effective title", async () => {
        const store = makeStore();
        await store.createIssue({ title: "Old", description: "old body" });
        const tracker = makeProvider();
        const updated = await tracker.updateIssue("DMN-1", {
            description: "fresh body",
            title: "New",
        });
        expect(updated.title).toBe("New");
        expect(updated.description).toBe("fresh body\n");
        const raw = await fs.readFile(store.issuePath("DMN-1"), "utf-8");
        expect(raw).toContain("# New");
        expect(raw).toContain("fresh body");
        expect(raw).not.toContain("old body");
    });
});

describe("LocalTrackerProvider — local-specific surface", () => {
    test("listProjects and listMilestones round-trip through the underlying store", async () => {
        const tracker = makeProvider(() => new Date("2026-05-21T10:00:00Z"));
        await tracker.store.createProject({ id: "core", name: "dmn core" });
        await tracker.store.createMilestone({
            id: "v0.2",
            name: "v0.2",
            project: "core",
            target_date: "2026-06-15",
        });
        expect((await tracker.listProjects()).map((p) => p.id)).toEqual(["core"]);
        expect((await tracker.listMilestones()).map((m) => m.id)).toEqual([
            "v0.2",
        ]);
        expect((await tracker.getProject("core")).name).toBe("dmn core");
        expect((await tracker.getMilestone("v0.2")).target_date).toBe(
            "2026-06-15",
        );
    });
});

describe("LocalTrackerProvider — integration with snapshot builder", () => {
    test("listProjectIssues output drives buildSnapshot with local depends_on as the DAG", async () => {
        // Exercise the seam the run-phase flow relies on: issues from the
        // local tracker → buildSnapshot → executable task list. The
        // dependency edges come from on-disk `depends_on`, not Linear
        // `blocks` relations.
        const store = makeStore();
        await store.createIssue({ title: "root", project: "core" });
        await store.createIssue({ title: "leaf", project: "core" });
        await store.createIssue({
            title: "trunk",
            project: "core",
            depends_on: ["DMN-1"],
        });
        await store.createIssue({
            title: "shipped",
            project: "core",
            status: "done",
        });

        const tracker = makeProvider();
        const issues = await tracker.listProjectIssues("core");
        const result = buildSnapshot(issues);
        expect(result.ok).toBe(true);
        if (!result.ok) return;
        const ids = result.snapshot.tasks.map((t) => t.id);
        expect(ids).toEqual(["DMN-1", "DMN-2", "DMN-3"]);
        const trunk = result.snapshot.tasks.find((t) => t.id === "DMN-3");
        expect(trunk?.linear_blocked_by).toEqual(["DMN-1"]);
        expect(result.snapshot.preSatisfied.has("DMN-4")).toBe(true);
    });
});
