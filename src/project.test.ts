// `dmn project` CLI tests. Exercises every subcommand against a real
// `LocalTrackerProvider` backed by a temp directory so writes round-trip
// through the same code path that runs in production.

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
    type ProjectIO,
    projectCmd,
} from "./project.ts";
import { LocalTrackerProvider } from "./tracker/local.ts";

type Sink = {
    io: ProjectIO;
    stdout: string[];
    stderr: string[];
};

function makeSink(extra: Partial<ProjectIO> = {}): Sink {
    const stdout: string[] = [];
    const stderr: string[] = [];
    const io: ProjectIO = {
        out: (s) => stdout.push(s),
        err: (s) => stderr.push(s),
        ...extra,
    };
    return { io, stdout, stderr };
}

async function makeRepo(): Promise<string> {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "dmn-project-test-"));
    await fs.mkdir(path.join(root, ".dmn", "issues"), { recursive: true });
    await fs.mkdir(path.join(root, ".dmn", "projects"), { recursive: true });
    return root;
}

async function rmrf(p: string): Promise<void> {
    await fs.rm(p, { recursive: true, force: true });
}

describe("dmn project — help and dispatch", () => {
    test("no subcommand prints help to stderr and exits 3", async () => {
        const sink = makeSink();
        const code = await projectCmd([], {} as never, sink.io);
        expect(code).toBe(EXIT_VALIDATION);
        expect(sink.stderr.join("\n")).toMatch(/dmn project/);
    });

    test("--help prints to stdout and exits 0", async () => {
        const sink = makeSink();
        const code = await projectCmd(["--help"], {} as never, sink.io);
        expect(code).toBe(EXIT_OK);
        expect(sink.stdout.join("\n")).toMatch(/dmn project/);
    });

    test("unknown subcommand exits 3", async () => {
        const sink = makeSink();
        const code = await projectCmd(["bogus"], {} as never, sink.io);
        expect(code).toBe(EXIT_VALIDATION);
        expect(sink.stderr.join("\n")).toMatch(/unknown project subcommand/);
    });
});

describe("dmn project — against LocalTrackerProvider", () => {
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
        await tracker.createProject({
            id: "beta",
            name: "Beta project",
            description: "Beta description",
        });
        await tracker.createIssue({
            title: "first",
            status: "queued",
            project: "alpha",
        });
        await tracker.createIssue({
            title: "second",
            status: "in_progress",
            project: "alpha",
        });
        await tracker.createIssue({
            title: "third",
            status: "done",
            project: "alpha",
        });
        await tracker.createIssue({
            title: "outsider",
            status: "queued",
            project: "beta",
        });
    });

    afterEach(async () => {
        await rmrf(root);
    });

    // ── list ──────────────────────────────────────────────────────────

    test("list returns every project", async () => {
        const sink = makeSink();
        const code = await projectCmd(["list"], tracker, sink.io);
        expect(code).toBe(EXIT_OK);
        const out = sink.stdout.join("\n");
        expect(out).toMatch(/alpha/);
        expect(out).toMatch(/beta/);
        expect(out).toMatch(/active/);
    });

    test("list --json emits canonical Project array", async () => {
        const sink = makeSink();
        const code = await projectCmd(["list", "--json"], tracker, sink.io);
        expect(code).toBe(EXIT_OK);
        const parsed = JSON.parse(sink.stdout.join("\n")) as Array<{
            id: string;
            name: string;
            createdAt: string;
            archivedAt: string | null;
        }>;
        expect(parsed.map((p) => p.id).sort()).toEqual(["alpha", "beta"]);
        for (const p of parsed) {
            expect(typeof p.createdAt).toBe("string");
            expect(p.archivedAt).toBeNull();
        }
    });

    test("list with empty tree prints the empty-set marker", async () => {
        const otherRoot = await makeRepo();
        const otherTracker = new LocalTrackerProvider({
            root: otherRoot,
            teamKey: "TEST",
        });
        const sink = makeSink();
        const code = await projectCmd(["list"], otherTracker, sink.io);
        await rmrf(otherRoot);
        expect(code).toBe(EXIT_OK);
        expect(sink.stdout.join("\n")).toMatch(/no projects/);
    });

    // ── show ──────────────────────────────────────────────────────────

    test("show renders project with issues grouped by status", async () => {
        const sink = makeSink();
        const code = await projectCmd(["show", "alpha"], tracker, sink.io);
        expect(code).toBe(EXIT_OK);
        const out = sink.stdout.join("\n");
        expect(out).toMatch(/alpha — Alpha project/);
        expect(out).toMatch(/queued \(1\)/);
        expect(out).toMatch(/in_progress \(1\)/);
        expect(out).toMatch(/done \(1\)/);
        // Issue from project beta should not appear under alpha.
        expect(out).not.toMatch(/TEST-4/);
    });

    test("show --json carries issues_by_status alongside the project", async () => {
        const sink = makeSink();
        const code = await projectCmd(
            ["show", "alpha", "--json"],
            tracker,
            sink.io,
        );
        expect(code).toBe(EXIT_OK);
        const parsed = JSON.parse(sink.stdout.join("\n")) as {
            id: string;
            name: string;
            issue_count: number;
            issues_by_status: Record<string, string[]>;
        };
        expect(parsed.id).toBe("alpha");
        expect(parsed.issue_count).toBe(3);
        expect(parsed.issues_by_status.queued).toHaveLength(1);
        expect(parsed.issues_by_status.done).toHaveLength(1);
        expect(parsed.issues_by_status.in_progress).toHaveLength(1);
    });

    test("show with no id exits 3", async () => {
        const sink = makeSink();
        const code = await projectCmd(["show"], tracker, sink.io);
        expect(code).toBe(EXIT_VALIDATION);
    });

    test("show missing id exits 1", async () => {
        const sink = makeSink();
        const code = await projectCmd(["show", "ghost"], tracker, sink.io);
        expect(code).toBe(EXIT_NOT_FOUND);
        expect(sink.stderr.join("\n")).toMatch(/project not found|not found/);
    });

    // ── new (editor injection) ────────────────────────────────────────

    test("new creates a project from the edited template", async () => {
        const editorOutput =
            "---\n" +
            "id: gamma\n" +
            "name: Gamma project\n" +
            "---\n" +
            "Gamma description body.\n";
        const sink = makeSink({ edit: async () => editorOutput });
        const code = await projectCmd(["new"], tracker, sink.io);
        expect(code).toBe(EXIT_OK);
        const fetched = await tracker.getProject("gamma");
        expect(fetched.name).toBe("Gamma project");
        expect(fetched.description).toBe("Gamma description body.");
    });

    test("new without id exits 3", async () => {
        const editorOutput = "---\nid:\nname: x\n---\nbody\n";
        const sink = makeSink({ edit: async () => editorOutput });
        const code = await projectCmd(["new"], tracker, sink.io);
        expect(code).toBe(EXIT_VALIDATION);
        expect(sink.stderr.join("\n")).toMatch(/id is required/);
    });

    test("new without name exits 3", async () => {
        const editorOutput = "---\nid: x\nname:\n---\n";
        const sink = makeSink({ edit: async () => editorOutput });
        const code = await projectCmd(["new"], tracker, sink.io);
        expect(code).toBe(EXIT_VALIDATION);
        expect(sink.stderr.join("\n")).toMatch(/name is required/);
    });

    test("new with broken template exits 3", async () => {
        const sink = makeSink({ edit: async () => "not a template" });
        const code = await projectCmd(["new"], tracker, sink.io);
        expect(code).toBe(EXIT_VALIDATION);
        expect(sink.stderr.join("\n")).toMatch(/invalid project template/);
    });

    test("new --json emits canonical Project", async () => {
        const editorOutput =
            "---\nid: delta\nname: Delta\n---\nDelta body.\n";
        const sink = makeSink({ edit: async () => editorOutput });
        const code = await projectCmd(["new", "--json"], tracker, sink.io);
        expect(code).toBe(EXIT_OK);
        const parsed = JSON.parse(sink.stdout.join("\n")) as { id: string; name: string };
        expect(parsed.id).toBe("delta");
        expect(parsed.name).toBe("Delta");
    });

    // ── edit ──────────────────────────────────────────────────────────

    test("edit updates name and description", async () => {
        const editorOutput =
            "---\nid: alpha\nname: Alpha renamed\n---\nNew description.\n";
        const sink = makeSink({ edit: async () => editorOutput });
        const code = await projectCmd(["edit", "alpha"], tracker, sink.io);
        expect(code).toBe(EXIT_OK);
        const after = await tracker.getProject("alpha");
        expect(after.name).toBe("Alpha renamed");
        expect(after.description).toBe("New description.");
    });

    test("edit missing id exits 1", async () => {
        const sink = makeSink({ edit: async () => "" });
        const code = await projectCmd(["edit", "ghost"], tracker, sink.io);
        expect(code).toBe(EXIT_NOT_FOUND);
    });

    test("edit with no changes returns OK without an update", async () => {
        const before = await tracker.getProject("beta");
        const editorOutput =
            `---\nid: beta\nname: ${before.name}\n---\n${before.description ?? ""}\n`;
        const sink = makeSink({ edit: async () => editorOutput });
        const code = await projectCmd(["edit", "beta"], tracker, sink.io);
        expect(code).toBe(EXIT_OK);
        expect(sink.stdout.join("\n")).toMatch(/no changes/);
    });

    // ── archive ───────────────────────────────────────────────────────

    test("archive stamps archived_at on the project", async () => {
        const sink = makeSink();
        const code = await projectCmd(["archive", "alpha"], tracker, sink.io);
        expect(code).toBe(EXIT_OK);
        const after = await tracker.getProject("alpha");
        expect(after.archivedAt).not.toBeNull();
        expect(sink.stdout.join("\n")).toMatch(/archived alpha/);
    });

    test("archive is idempotent — re-archiving keeps the original timestamp", async () => {
        const sink1 = makeSink();
        await projectCmd(["archive", "alpha"], tracker, sink1.io);
        const first = await tracker.getProject("alpha");
        const sink2 = makeSink();
        await projectCmd(["archive", "alpha"], tracker, sink2.io);
        const second = await tracker.getProject("alpha");
        expect(second.archivedAt).toBe(first.archivedAt);
    });

    test("archive missing id exits 1", async () => {
        const sink = makeSink();
        const code = await projectCmd(["archive", "ghost"], tracker, sink.io);
        expect(code).toBe(EXIT_NOT_FOUND);
    });

    test("archive with no id exits 3", async () => {
        const sink = makeSink();
        const code = await projectCmd(["archive"], tracker, sink.io);
        expect(code).toBe(EXIT_VALIDATION);
    });
});

describe("dmn project — provider feature-detection", () => {
    test("new errors gracefully when provider lacks createProject", async () => {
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
        const code = await projectCmd(
            ["new"],
            tracker as never,
            sink.io,
        );
        expect(code).toBe(EXIT_VALIDATION);
        expect(sink.stderr.join("\n")).toMatch(/does not support 'create projects'/);
    });

    test("archive errors gracefully when provider lacks archiveProject", async () => {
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
        const code = await projectCmd(
            ["archive", "anything"],
            tracker as never,
            sink.io,
        );
        expect(code).toBe(EXIT_VALIDATION);
        expect(sink.stderr.join("\n")).toMatch(/does not support 'archive projects'/);
    });
});
