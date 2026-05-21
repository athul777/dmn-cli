// `dmn milestone` CLI tests. Exercises every subcommand against a real
// `LocalTrackerProvider` backed by a temp directory.

import {
    afterEach,
    beforeEach,
    describe,
    expect,
    test,
} from "bun:test";
import { promises as fs } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import {
    EXIT_NOT_FOUND,
    EXIT_OK,
    EXIT_VALIDATION,
    type MilestoneIO,
    milestoneCmd,
} from "./milestone.ts";
import { LocalTrackerProvider } from "./tracker/local.ts";

type Sink = {
    io: MilestoneIO;
    stdout: string[];
    stderr: string[];
};

function makeSink(extra: Partial<MilestoneIO> = {}): Sink {
    const stdout: string[] = [];
    const stderr: string[] = [];
    const io: MilestoneIO = {
        out: (s) => stdout.push(s),
        err: (s) => stderr.push(s),
        ...extra,
    };
    return { io, stdout, stderr };
}

async function makeRepo(): Promise<string> {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "dmn-milestone-test-"));
    await fs.mkdir(path.join(root, ".dmn", "issues"), { recursive: true });
    await fs.mkdir(path.join(root, ".dmn", "projects"), { recursive: true });
    await fs.mkdir(path.join(root, ".dmn", "milestones"), { recursive: true });
    return root;
}

async function rmrf(p: string): Promise<void> {
    await fs.rm(p, { recursive: true, force: true });
}

describe("dmn milestone — help and dispatch", () => {
    test("no subcommand prints help to stderr and exits 3", async () => {
        const sink = makeSink();
        const code = await milestoneCmd([], {} as never, sink.io);
        expect(code).toBe(EXIT_VALIDATION);
        expect(sink.stderr.join("\n")).toMatch(/dmn milestone/);
    });

    test("--help prints to stdout and exits 0", async () => {
        const sink = makeSink();
        const code = await milestoneCmd(["--help"], {} as never, sink.io);
        expect(code).toBe(EXIT_OK);
        expect(sink.stdout.join("\n")).toMatch(/dmn milestone/);
    });

    test("unknown subcommand exits 3", async () => {
        const sink = makeSink();
        const code = await milestoneCmd(["bogus"], {} as never, sink.io);
        expect(code).toBe(EXIT_VALIDATION);
        expect(sink.stderr.join("\n")).toMatch(/unknown milestone subcommand/);
    });
});

describe("dmn milestone — against LocalTrackerProvider", () => {
    let root: string;
    let tracker: LocalTrackerProvider;

    beforeEach(async () => {
        root = await makeRepo();
        tracker = new LocalTrackerProvider({
            root,
            teamKey: "TEST",
            now: () => new Date("2026-05-21T10:00:00Z"),
        });
        await tracker.createProject({ id: "alpha", name: "Alpha project" });
        await tracker.createMilestone({
            id: "v0.1",
            name: "alpha 0.1",
            project: "alpha",
            target_date: "2026-06-15",
        });
        await tracker.createMilestone({
            id: "v0.2",
            name: "alpha 0.2",
            project: "alpha",
        });
        // Three issues on v0.1: one done, one in_progress, one canceled.
        // Completion: done=1, active=1, canceled excluded → 50%.
        await tracker.createIssue({
            title: "first",
            status: "done",
            project: "alpha",
            milestone: "v0.1",
        });
        await tracker.createIssue({
            title: "second",
            status: "in_progress",
            project: "alpha",
            milestone: "v0.1",
        });
        await tracker.createIssue({
            title: "third",
            status: "canceled",
            project: "alpha",
            milestone: "v0.1",
        });
        // Issue not pointing at any milestone — must not appear in show.
        await tracker.createIssue({
            title: "outsider",
            status: "queued",
            project: "alpha",
        });
    });

    afterEach(async () => {
        await rmrf(root);
    });

    // ── list ──────────────────────────────────────────────────────────

    test("list returns every milestone", async () => {
        const sink = makeSink();
        const code = await milestoneCmd(["list"], tracker, sink.io);
        expect(code).toBe(EXIT_OK);
        const out = sink.stdout.join("\n");
        expect(out).toMatch(/v0\.1/);
        expect(out).toMatch(/v0\.2/);
        expect(out).toMatch(/2026-06-15/);
    });

    test("list --project filters to a single project", async () => {
        await tracker.createProject({ id: "beta", name: "Beta" });
        await tracker.createMilestone({
            id: "beta-v1",
            name: "beta v1",
            project: "beta",
        });
        const sink = makeSink();
        const code = await milestoneCmd(
            ["list", "--project", "beta"],
            tracker,
            sink.io,
        );
        expect(code).toBe(EXIT_OK);
        const out = sink.stdout.join("\n");
        expect(out).toMatch(/beta-v1/);
        expect(out).not.toMatch(/v0\.1/);
    });

    test("list --json emits canonical Milestone array", async () => {
        const sink = makeSink();
        const code = await milestoneCmd(["list", "--json"], tracker, sink.io);
        expect(code).toBe(EXIT_OK);
        const parsed = JSON.parse(sink.stdout.join("\n")) as Array<{
            id: string;
            name: string;
            project: string;
            targetDate: string | null;
            completedAt: string | null;
        }>;
        expect(parsed.map((m) => m.id).sort()).toEqual(["v0.1", "v0.2"]);
        const v01 = parsed.find((m) => m.id === "v0.1")!;
        expect(v01.targetDate).toBe("2026-06-15");
        expect(v01.completedAt).toBeNull();
    });

    test("list with empty tree prints the empty-set marker", async () => {
        const otherRoot = await makeRepo();
        const otherTracker = new LocalTrackerProvider({
            root: otherRoot,
            teamKey: "TEST",
        });
        const sink = makeSink();
        const code = await milestoneCmd(["list"], otherTracker, sink.io);
        await rmrf(otherRoot);
        expect(code).toBe(EXIT_OK);
        expect(sink.stdout.join("\n")).toMatch(/no milestones/);
    });

    // ── show ──────────────────────────────────────────────────────────

    test("show renders milestone with completion percent and issues", async () => {
        const sink = makeSink();
        const code = await milestoneCmd(["show", "v0.1"], tracker, sink.io);
        expect(code).toBe(EXIT_OK);
        const out = sink.stdout.join("\n");
        expect(out).toMatch(/v0\.1 — alpha 0\.1/);
        expect(out).toMatch(/target_date:\s+2026-06-15/);
        expect(out).toMatch(/completion:\s+50%/);
        expect(out).toMatch(/done \(1\)/);
        expect(out).toMatch(/in_progress \(1\)/);
        expect(out).toMatch(/canceled \(1\)/);
        // Issue without milestone must not appear.
        expect(out).not.toMatch(/outsider/);
    });

    test("show --json carries summary alongside the milestone", async () => {
        const sink = makeSink();
        const code = await milestoneCmd(
            ["show", "v0.1", "--json"],
            tracker,
            sink.io,
        );
        expect(code).toBe(EXIT_OK);
        const parsed = JSON.parse(sink.stdout.join("\n")) as {
            id: string;
            targetDate: string | null;
            completion_percent: number;
            issue_count: number;
            issues_by_status: Record<string, string[]>;
        };
        expect(parsed.id).toBe("v0.1");
        expect(parsed.targetDate).toBe("2026-06-15");
        expect(parsed.completion_percent).toBe(50);
        expect(parsed.issue_count).toBe(3);
        expect(parsed.issues_by_status.done).toHaveLength(1);
    });

    test("show on milestone with no issues reports 0%", async () => {
        const sink = makeSink();
        const code = await milestoneCmd(["show", "v0.2"], tracker, sink.io);
        expect(code).toBe(EXIT_OK);
        const out = sink.stdout.join("\n");
        expect(out).toMatch(/completion:\s+0%/);
        expect(out).toMatch(/no issues targeting this milestone/);
    });

    test("show missing id exits 1", async () => {
        const sink = makeSink();
        const code = await milestoneCmd(["show", "ghost"], tracker, sink.io);
        expect(code).toBe(EXIT_NOT_FOUND);
    });

    test("show with no id exits 3", async () => {
        const sink = makeSink();
        const code = await milestoneCmd(["show"], tracker, sink.io);
        expect(code).toBe(EXIT_VALIDATION);
    });

    // ── new (editor injection) ────────────────────────────────────────

    test("new creates a milestone from the edited template", async () => {
        const editorOutput =
            "---\n" +
            "id: v1.0\n" +
            "name: alpha 1.0\n" +
            "project: alpha\n" +
            "target_date: 2026-12-31\n" +
            "---\n" +
            "Major release.\n";
        const sink = makeSink({ edit: async () => editorOutput });
        const code = await milestoneCmd(["new"], tracker, sink.io);
        expect(code).toBe(EXIT_OK);
        const fetched = await tracker.getMilestone("v1.0");
        expect(fetched.name).toBe("alpha 1.0");
        expect(fetched.targetDate).toBe("2026-12-31");
        expect(fetched.description).toBe("Major release.");
    });

    test("new without id exits 3", async () => {
        const editorOutput =
            "---\nid:\nname: x\nproject: alpha\ntarget_date:\n---\n";
        const sink = makeSink({ edit: async () => editorOutput });
        const code = await milestoneCmd(["new"], tracker, sink.io);
        expect(code).toBe(EXIT_VALIDATION);
        expect(sink.stderr.join("\n")).toMatch(/id is required/);
    });

    test("new without project exits 3", async () => {
        const editorOutput =
            "---\nid: x\nname: y\nproject:\ntarget_date:\n---\n";
        const sink = makeSink({ edit: async () => editorOutput });
        const code = await milestoneCmd(["new"], tracker, sink.io);
        expect(code).toBe(EXIT_VALIDATION);
        expect(sink.stderr.join("\n")).toMatch(/project is required/);
    });

    test("new with malformed target_date exits 3", async () => {
        const editorOutput =
            "---\nid: x\nname: y\nproject: alpha\ntarget_date: tomorrow\n---\n";
        const sink = makeSink({ edit: async () => editorOutput });
        const code = await milestoneCmd(["new"], tracker, sink.io);
        expect(code).toBe(EXIT_VALIDATION);
        expect(sink.stderr.join("\n")).toMatch(/target_date must be YYYY-MM-DD/);
    });

    // ── edit ──────────────────────────────────────────────────────────

    test("edit updates name and target_date", async () => {
        const editorOutput =
            "---\nid: v0.1\nname: renamed\nproject: alpha\ntarget_date: 2026-07-01\n---\nNew description.\n";
        const sink = makeSink({ edit: async () => editorOutput });
        const code = await milestoneCmd(["edit", "v0.1"], tracker, sink.io);
        expect(code).toBe(EXIT_OK);
        const after = await tracker.getMilestone("v0.1");
        expect(after.name).toBe("renamed");
        expect(after.targetDate).toBe("2026-07-01");
        expect(after.description).toBe("New description.");
    });

    test("edit can clear target_date", async () => {
        const editorOutput =
            "---\nid: v0.1\nname: alpha 0.1\nproject: alpha\ntarget_date:\n---\n";
        const sink = makeSink({ edit: async () => editorOutput });
        const code = await milestoneCmd(["edit", "v0.1"], tracker, sink.io);
        expect(code).toBe(EXIT_OK);
        const after = await tracker.getMilestone("v0.1");
        expect(after.targetDate).toBeNull();
    });

    test("edit missing id exits 1", async () => {
        const sink = makeSink({ edit: async () => "" });
        const code = await milestoneCmd(["edit", "ghost"], tracker, sink.io);
        expect(code).toBe(EXIT_NOT_FOUND);
    });

    // ── complete ──────────────────────────────────────────────────────

    test("complete stamps completed_at", async () => {
        const sink = makeSink();
        const code = await milestoneCmd(["complete", "v0.1"], tracker, sink.io);
        expect(code).toBe(EXIT_OK);
        const after = await tracker.getMilestone("v0.1");
        expect(after.completedAt).not.toBeNull();
        expect(sink.stdout.join("\n")).toMatch(/completed v0\.1/);
    });

    test("complete is idempotent", async () => {
        await milestoneCmd(["complete", "v0.1"], tracker, makeSink().io);
        const first = await tracker.getMilestone("v0.1");
        await milestoneCmd(["complete", "v0.1"], tracker, makeSink().io);
        const second = await tracker.getMilestone("v0.1");
        expect(second.completedAt).toBe(first.completedAt);
    });

    test("complete missing id exits 1", async () => {
        const sink = makeSink();
        const code = await milestoneCmd(["complete", "ghost"], tracker, sink.io);
        expect(code).toBe(EXIT_NOT_FOUND);
    });

    test("complete with no id exits 3", async () => {
        const sink = makeSink();
        const code = await milestoneCmd(["complete"], tracker, sink.io);
        expect(code).toBe(EXIT_VALIDATION);
    });
});

describe("dmn milestone — provider feature-detection", () => {
    test("new errors gracefully when provider lacks createMilestone", async () => {
        const tracker = {
            type: "linear" as const,
            async listProjectIssues() {
                return [];
            },
            async getIssue() {
                throw new Error("unused");
            },
            async transitionStatus() {},
            async addLabel() {},
            async removeLabel() {},
            async postComment() {},
            async listBlockers() {
                return [];
            },
            async createIssue() {
                throw new Error("unused");
            },
            async updateIssue() {
                throw new Error("unused");
            },
        };
        const sink = makeSink();
        const code = await milestoneCmd(
            ["new"],
            tracker as never,
            sink.io,
        );
        expect(code).toBe(EXIT_VALIDATION);
        expect(sink.stderr.join("\n")).toMatch(/does not support 'create milestones'/);
    });

    test("complete errors gracefully when provider lacks completeMilestone", async () => {
        const tracker = {
            type: "linear" as const,
            async listProjectIssues() {
                return [];
            },
            async getIssue() {
                throw new Error("unused");
            },
            async transitionStatus() {},
            async addLabel() {},
            async removeLabel() {},
            async postComment() {},
            async listBlockers() {
                return [];
            },
            async createIssue() {
                throw new Error("unused");
            },
            async updateIssue() {
                throw new Error("unused");
            },
        };
        const sink = makeSink();
        const code = await milestoneCmd(
            ["complete", "anything"],
            tracker as never,
            sink.io,
        );
        expect(code).toBe(EXIT_VALIDATION);
        expect(sink.stderr.join("\n")).toMatch(/does not support 'complete milestones'/);
    });
});
