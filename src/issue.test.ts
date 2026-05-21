// `dmn issue` CLI tests. Exercises every subcommand against a real
// `LocalTrackerProvider` backed by a temp directory so the assertions
// flow through the same code path that runs in production (no mock
// trackers — the local file-backed tracker is concrete enough that
// tests can read the on-disk state to confirm the writes landed).
//
// The editor flow (`new`, `edit`) is exercised through the `edit`
// injection point on `IssueIO` so no `$EDITOR` actually spawns; the
// non-editor paths cover argv parsing, exit-code policy, label/blocker
// patches, transition rejection, and the `--json` output shape.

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
    EXIT_INVALID_TRANSITION,
    EXIT_NOT_FOUND,
    EXIT_OK,
    EXIT_VALIDATION,
    type IssueIO,
    issueCmd,
} from "./issue.ts";
import { LocalTrackerProvider } from "./tracker/local.ts";

type Sink = {
    io: IssueIO;
    stdout: string[];
    stderr: string[];
};

function makeSink(extra: Partial<IssueIO> = {}): Sink {
    const stdout: string[] = [];
    const stderr: string[] = [];
    const io: IssueIO = {
        out: (s) => stdout.push(s),
        err: (s) => stderr.push(s),
        ...extra,
    };
    return { io, stdout, stderr };
}

async function makeRepo(): Promise<string> {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "dmn-issue-test-"));
    await fs.mkdir(path.join(root, ".dmn", "issues"), { recursive: true });
    return root;
}

async function rmrf(p: string): Promise<void> {
    await fs.rm(p, { recursive: true, force: true });
}

describe("dmn issue — help and dispatch", () => {
    test("no subcommand prints help to stderr and exits 3", async () => {
        const sink = makeSink();
        const code = await issueCmd([], {} as never, sink.io);
        expect(code).toBe(EXIT_VALIDATION);
        expect(sink.stderr.join("\n")).toMatch(/dmn issue/);
    });

    test("--help prints to stdout and exits 0", async () => {
        const sink = makeSink();
        const code = await issueCmd(["--help"], {} as never, sink.io);
        expect(code).toBe(EXIT_OK);
        expect(sink.stdout.join("\n")).toMatch(/dmn issue/);
    });

    test("unknown subcommand exits 3", async () => {
        const sink = makeSink();
        const code = await issueCmd(["bogus"], {} as never, sink.io);
        expect(code).toBe(EXIT_VALIDATION);
        expect(sink.stderr.join("\n")).toMatch(/unknown issue subcommand/);
    });
});

describe("dmn issue — against LocalTrackerProvider", () => {
    let root: string;
    let tracker: LocalTrackerProvider;

    beforeEach(async () => {
        root = await makeRepo();
        tracker = new LocalTrackerProvider({ root, teamKey: "TEST" });
        await tracker.createIssue({
            title: "first issue",
            status: "queued",
            labels: ["alpha"],
            project: "proj-a",
        });
        await tracker.createIssue({
            title: "second issue",
            status: "done",
            labels: ["beta"],
            project: "proj-a",
            assignee: "alice@example.com",
        });
        await tracker.createIssue({
            title: "third issue",
            status: "in_progress",
            labels: ["alpha", "beta"],
            project: "proj-b",
        });
    });

    afterEach(async () => {
        await rmrf(root);
    });

    // ── list ──────────────────────────────────────────────────────────

    test("list with no filters returns every issue", async () => {
        const sink = makeSink();
        const code = await issueCmd(["list"], tracker, sink.io);
        expect(code).toBe(EXIT_OK);
        const out = sink.stdout.join("\n");
        expect(out).toMatch(/first issue/);
        expect(out).toMatch(/second issue/);
        expect(out).toMatch(/third issue/);
    });

    test("list --status filters by canonical status", async () => {
        const sink = makeSink();
        const code = await issueCmd(
            ["list", "--status", "done"],
            tracker,
            sink.io,
        );
        expect(code).toBe(EXIT_OK);
        const out = sink.stdout.join("\n");
        expect(out).toMatch(/second issue/);
        expect(out).not.toMatch(/first issue/);
        expect(out).not.toMatch(/third issue/);
    });

    test("list --status=queued (equals form) works", async () => {
        const sink = makeSink();
        const code = await issueCmd(
            ["list", "--status=queued"],
            tracker,
            sink.io,
        );
        expect(code).toBe(EXIT_OK);
        const out = sink.stdout.join("\n");
        expect(out).toMatch(/first issue/);
        expect(out).not.toMatch(/second issue/);
    });

    test("list --project filters by project id", async () => {
        const sink = makeSink();
        const code = await issueCmd(
            ["list", "--project", "proj-b"],
            tracker,
            sink.io,
        );
        expect(code).toBe(EXIT_OK);
        const out = sink.stdout.join("\n");
        expect(out).toMatch(/third issue/);
        expect(out).not.toMatch(/first issue/);
    });

    test("list --label filters by label membership", async () => {
        const sink = makeSink();
        const code = await issueCmd(
            ["list", "--label", "beta"],
            tracker,
            sink.io,
        );
        expect(code).toBe(EXIT_OK);
        const out = sink.stdout.join("\n");
        expect(out).toMatch(/second issue/);
        expect(out).toMatch(/third issue/);
        expect(out).not.toMatch(/first issue/);
    });

    test("list --assignee filters by exact assignee", async () => {
        const sink = makeSink();
        const code = await issueCmd(
            ["list", "--assignee", "alice@example.com"],
            tracker,
            sink.io,
        );
        expect(code).toBe(EXIT_OK);
        const out = sink.stdout.join("\n");
        expect(out).toMatch(/second issue/);
        expect(out).not.toMatch(/first issue/);
    });

    test("list --assignee me uses the IO identity hook", async () => {
        const sink = makeSink({ me: "alice@example.com" });
        const code = await issueCmd(
            ["list", "--assignee", "me"],
            tracker,
            sink.io,
        );
        expect(code).toBe(EXIT_OK);
        expect(sink.stdout.join("\n")).toMatch(/second issue/);
    });

    test("list combines --status and --label filters", async () => {
        const sink = makeSink();
        const code = await issueCmd(
            ["list", "--status", "in_progress", "--label", "alpha"],
            tracker,
            sink.io,
        );
        expect(code).toBe(EXIT_OK);
        const out = sink.stdout.join("\n");
        expect(out).toMatch(/third issue/);
        expect(out).not.toMatch(/first issue/);
        expect(out).not.toMatch(/second issue/);
    });

    test("list --json emits canonical Issue array", async () => {
        const sink = makeSink();
        const code = await issueCmd(["list", "--json"], tracker, sink.io);
        expect(code).toBe(EXIT_OK);
        const parsed = JSON.parse(sink.stdout.join("\n")) as Array<
            { id: string; title: string; status: string }
        >;
        expect(parsed).toHaveLength(3);
        const ids = parsed.map((i) => i.id).sort();
        expect(ids).toEqual(["TEST-1", "TEST-2", "TEST-3"]);
        // Stability: every record has the canonical Issue keys we promise.
        for (const i of parsed) {
            expect(i.id).toMatch(/^TEST-\d+$/);
            expect(typeof i.title).toBe("string");
            expect(typeof i.status).toBe("string");
        }
    });

    test("list --status with invalid value exits 3", async () => {
        const sink = makeSink();
        const code = await issueCmd(
            ["list", "--status", "not-a-status"],
            tracker,
            sink.io,
        );
        expect(code).toBe(EXIT_VALIDATION);
        expect(sink.stderr.join("\n")).toMatch(/--status must be one of/);
    });

    test("list with no matches prints the empty-set marker", async () => {
        const sink = makeSink();
        const code = await issueCmd(
            ["list", "--status", "canceled"],
            tracker,
            sink.io,
        );
        expect(code).toBe(EXIT_OK);
        expect(sink.stdout.join("\n")).toMatch(/no issues/);
    });

    // ── show ──────────────────────────────────────────────────────────

    test("show prints the requested issue with computed branch", async () => {
        const sink = makeSink();
        const code = await issueCmd(["show", "TEST-1"], tracker, sink.io);
        expect(code).toBe(EXIT_OK);
        const out = sink.stdout.join("\n");
        expect(out).toMatch(/TEST-1 — first issue/);
        expect(out).toMatch(/branch:\s+test-1-first-issue/);
        // No VCS configured → pr line says (none) rather than crashing.
        expect(out).toMatch(/pr:\s+\(none\)/);
    });

    test("show --json carries branch + pr_number alongside Issue", async () => {
        const sink = makeSink();
        const code = await issueCmd(
            ["show", "TEST-1", "--json"],
            tracker,
            sink.io,
        );
        expect(code).toBe(EXIT_OK);
        const parsed = JSON.parse(sink.stdout.join("\n")) as {
            id: string;
            branch: string;
            pr_number: number | null;
        };
        expect(parsed.id).toBe("TEST-1");
        expect(parsed.branch).toBe("test-1-first-issue");
        expect(parsed.pr_number).toBeNull();
    });

    test("show missing id exits 1", async () => {
        const sink = makeSink();
        const code = await issueCmd(
            ["show", "TEST-999"],
            tracker,
            sink.io,
        );
        expect(code).toBe(EXIT_NOT_FOUND);
        expect(sink.stderr.join("\n")).toMatch(/issue not found|not found/);
    });

    test("show with no id exits 3", async () => {
        const sink = makeSink();
        const code = await issueCmd(["show"], tracker, sink.io);
        expect(code).toBe(EXIT_VALIDATION);
    });

    // ── transition ────────────────────────────────────────────────────

    test("transition flips the status through the canonical map", async () => {
        const sink = makeSink();
        const code = await issueCmd(
            ["transition", "TEST-1", "in_review"],
            tracker,
            sink.io,
        );
        expect(code).toBe(EXIT_OK);
        const after = await tracker.getIssue("TEST-1");
        expect(after.status).toBe("in_review");
    });

    test("transition to invalid status exits 3", async () => {
        const sink = makeSink();
        const code = await issueCmd(
            ["transition", "TEST-1", "made-up"],
            tracker,
            sink.io,
        );
        expect(code).toBe(EXIT_VALIDATION);
    });

    test("transition on missing issue exits 1", async () => {
        const sink = makeSink();
        const code = await issueCmd(
            ["transition", "TEST-999", "in_review"],
            tracker,
            sink.io,
        );
        expect(code).toBe(EXIT_NOT_FOUND);
    });

    test("transition through a workflow validator rejects with exit 2", async () => {
        // Build a tracker that surfaces the local store's "illegal status
        // transition" error from `transitionStatus`. The local provider
        // ignores workflow transitions today, so wrap it with a stub that
        // routes the canonical→native call through the store with a
        // transitions allow-list configured.
        const wrapped: typeof tracker = Object.create(tracker);
        wrapped.transitionStatus = async (id, status) => {
            await tracker.store.transitionStatus(id, status, {
                transitions: { queued: ["in_progress"] },
            });
        };
        const sink = makeSink();
        const code = await issueCmd(
            ["transition", "TEST-1", "done"],
            wrapped,
            sink.io,
        );
        expect(code).toBe(EXIT_INVALID_TRANSITION);
        expect(sink.stderr.join("\n")).toMatch(/illegal status transition/);
    });

    // ── update ────────────────────────────────────────────────────────

    test("update --status + --label patches work together", async () => {
        const sink = makeSink();
        const code = await issueCmd(
            [
                "update",
                "TEST-1",
                "--status",
                "in_progress",
                "--label",
                "+beta",
                "--label",
                "-alpha",
            ],
            tracker,
            sink.io,
        );
        expect(code).toBe(EXIT_OK);
        const after = await tracker.getIssue("TEST-1");
        expect(after.status).toBe("in_progress");
        expect(after.labels).toContain("beta");
        expect(after.labels).not.toContain("alpha");
    });

    test("update with bare --label adds (no prefix === '+')", async () => {
        const sink = makeSink();
        const code = await issueCmd(
            ["update", "TEST-1", "--label", "gamma"],
            tracker,
            sink.io,
        );
        expect(code).toBe(EXIT_OK);
        const after = await tracker.getIssue("TEST-1");
        expect(after.labels).toContain("gamma");
    });

    test("update --assignee + --title applies the patch", async () => {
        const sink = makeSink();
        const code = await issueCmd(
            [
                "update",
                "TEST-1",
                "--assignee",
                "bob@example.com",
                "--title",
                "renamed",
            ],
            tracker,
            sink.io,
        );
        expect(code).toBe(EXIT_OK);
        const after = await tracker.getIssue("TEST-1");
        expect(after.title).toBe("renamed");
        expect(after.assignee).toBe("bob@example.com");
    });

    test("update --status with bad value exits 3", async () => {
        const sink = makeSink();
        const code = await issueCmd(
            ["update", "TEST-1", "--status", "wat"],
            tracker,
            sink.io,
        );
        expect(code).toBe(EXIT_VALIDATION);
    });

    test("update missing issue exits 1", async () => {
        const sink = makeSink();
        const code = await issueCmd(
            ["update", "TEST-999", "--status", "done"],
            tracker,
            sink.io,
        );
        expect(code).toBe(EXIT_NOT_FOUND);
    });

    // ── comment ───────────────────────────────────────────────────────

    test("comment appends to the issue body", async () => {
        const sink = makeSink();
        const code = await issueCmd(
            ["comment", "TEST-1", "looks", "good", "to", "me"],
            tracker,
            sink.io,
        );
        expect(code).toBe(EXIT_OK);
        const after = await tracker.getIssue("TEST-1");
        expect(after.description).toMatch(/looks good to me/);
    });

    test("comment on missing issue exits 1", async () => {
        const sink = makeSink();
        const code = await issueCmd(
            ["comment", "TEST-999", "hi"],
            tracker,
            sink.io,
        );
        expect(code).toBe(EXIT_NOT_FOUND);
    });

    test("comment without body exits 3", async () => {
        const sink = makeSink();
        const code = await issueCmd(
            ["comment", "TEST-1"],
            tracker,
            sink.io,
        );
        expect(code).toBe(EXIT_VALIDATION);
    });

    // ── new (editor injection) ────────────────────────────────────────

    test("new creates an issue from the edited template", async () => {
        const editorOutput =
            "---\n" +
            "title: a fresh issue\n" +
            "status: queued\n" +
            "labels: [foo, bar]\n" +
            "assignee:\n" +
            "project: proj-a\n" +
            "milestone:\n" +
            "blockers: []\n" +
            "---\n" +
            "the body of the new issue\n";
        const sink = makeSink({ edit: async () => editorOutput });
        const code = await issueCmd(["new"], tracker, sink.io);
        expect(code).toBe(EXIT_OK);
        const all = await tracker.listAllIssues();
        const created = all.find((i) => i.title === "a fresh issue");
        expect(created).toBeDefined();
        expect(created!.labels).toEqual(["foo", "bar"]);
        expect(created!.project).toBe("proj-a");
        expect(created!.description).toMatch(/the body of the new issue/);
    });

    test("new without a title exits 3", async () => {
        const editorOutput =
            "---\ntitle:\nstatus: queued\nlabels: []\nassignee:\nproject:\nmilestone:\nblockers: []\n---\n";
        const sink = makeSink({ edit: async () => editorOutput });
        const code = await issueCmd(["new"], tracker, sink.io);
        expect(code).toBe(EXIT_VALIDATION);
        expect(sink.stderr.join("\n")).toMatch(/title is required/);
    });

    test("new with broken template exits 3", async () => {
        const sink = makeSink({ edit: async () => "not a template" });
        const code = await issueCmd(["new"], tracker, sink.io);
        expect(code).toBe(EXIT_VALIDATION);
        expect(sink.stderr.join("\n")).toMatch(/invalid issue template/);
    });

    test("new --json emits the canonical Issue", async () => {
        const editorOutput =
            "---\ntitle: json out\nstatus: queued\nlabels: []\nassignee:\nproject:\nmilestone:\nblockers: []\n---\nbody\n";
        const sink = makeSink({ edit: async () => editorOutput });
        const code = await issueCmd(["new", "--json"], tracker, sink.io);
        expect(code).toBe(EXIT_OK);
        const parsed = JSON.parse(sink.stdout.join("\n")) as { id: string; title: string };
        expect(parsed.title).toBe("json out");
        expect(parsed.id).toMatch(/^TEST-\d+$/);
    });

    // ── edit (editor injection) ───────────────────────────────────────

    test("edit applies a partial diff back through tracker.updateIssue", async () => {
        const editorOutput =
            "---\n" +
            "title: edited title\n" +
            "status: in_progress\n" +
            "labels: [alpha, gamma]\n" +
            "assignee:\n" +
            "project: proj-a\n" +
            "milestone:\n" +
            "blockers: []\n" +
            "---\n" +
            "new body content\n";
        const sink = makeSink({ edit: async () => editorOutput });
        const code = await issueCmd(["edit", "TEST-1"], tracker, sink.io);
        expect(code).toBe(EXIT_OK);
        const after = await tracker.getIssue("TEST-1");
        expect(after.title).toBe("edited title");
        expect(after.status).toBe("in_progress");
        expect(after.labels).toContain("gamma");
        expect(after.labels).toContain("alpha");
        expect(after.description).toMatch(/new body content/);
    });

    test("edit on missing issue exits 1", async () => {
        const sink = makeSink({ edit: async () => "" });
        const code = await issueCmd(["edit", "TEST-999"], tracker, sink.io);
        expect(code).toBe(EXIT_NOT_FOUND);
    });
});

describe("dmn issue list — Linear-shaped tracker without --project", () => {
    test("rejects with exit 3 when no --project is supplied", async () => {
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
        const code = await issueCmd(
            ["list"],
            tracker as never,
            sink.io,
        );
        expect(code).toBe(EXIT_VALIDATION);
        expect(sink.stderr.join("\n")).toMatch(/--project is required/);
    });
});

describe("dmn issue — flag-parser edge cases", () => {
    let root: string;
    let tracker: LocalTrackerProvider;

    beforeEach(async () => {
        root = await makeRepo();
        tracker = new LocalTrackerProvider({ root, teamKey: "TEST" });
        await tracker.createIssue({
            title: "first issue",
            status: "queued",
            project: "proj-a",
        });
    });

    afterEach(async () => {
        await rmrf(root);
    });

    test("dangling --status with no value exits 3 instead of silently no-op'ing", async () => {
        const sink = makeSink();
        const code = await issueCmd(
            ["update", "TEST-1", "--status"],
            tracker,
            sink.io,
        );
        expect(code).toBe(EXIT_VALIDATION);
        expect(sink.stderr.join("\n")).toMatch(/--status requires a value/);
        const after = await tracker.getIssue("TEST-1");
        expect(after.status).toBe("queued");
    });

    test("dangling --label as last arg exits 3", async () => {
        const sink = makeSink();
        const code = await issueCmd(
            ["update", "TEST-1", "--label"],
            tracker,
            sink.io,
        );
        expect(code).toBe(EXIT_VALIDATION);
        expect(sink.stderr.join("\n")).toMatch(/--label requires a value/);
    });
});
