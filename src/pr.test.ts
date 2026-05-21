// `dmn pr` / `dmn diff` / `dmn branch` CLI tests. Exercises the
// resolution chain (issueId → branch → PR) against a real
// `LocalTrackerProvider` and a stub `VcsProvider` so the assertions flow
// through the same code path that runs in production. The stub captures
// every call so tests can verify the inputs the CLI hands to the
// provider — the GitHub-specific wire format is exercised in
// `vcs/github.test.ts`.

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
    branchCmd,
    diffCmd,
    EXIT_NOT_FOUND,
    EXIT_OK,
    EXIT_VALIDATION,
    type PrDeps,
    type PrIO,
    prCmd,
} from "./pr.ts";
import { LocalTrackerProvider } from "./tracker/local.ts";
import type {
    MergeMethod,
    OpenPrArgs,
    Pr,
    PrReview,
    ReviewComment,
    ReviewVerdict,
    VcsProvider,
} from "./vcs/types.ts";
import type { Issue } from "./tracker/types.ts";

type Sink = {
    io: PrIO;
    stdout: string[];
    stderr: string[];
};

function makeSink(): Sink {
    const stdout: string[] = [];
    const stderr: string[] = [];
    const io: PrIO = {
        out: (s) => stdout.push(s),
        err: (s) => stderr.push(s),
    };
    return { io, stdout, stderr };
}

type StubCall =
    | { kind: "findPrForBranch"; branch: string }
    | { kind: "findPrForIssueId"; issueId: string }
    | { kind: "getPrDiff"; prNumber: number }
    | { kind: "getPrReview"; prNumber: number }
    | {
        kind: "submitPrReview";
        prNumber: number;
        verdict: ReviewVerdict;
        body: string;
        comments: ReviewComment[];
    }
    | { kind: "submitPrReviewComment"; prNumber: number; body: string }
    | {
        kind: "addPrComment";
        prNumber: number;
        body: string;
        opts?: { path?: string; line?: number };
    }
    | { kind: "openPr"; args: OpenPrArgs }
    | { kind: "mergePr"; prNumber: number; method: MergeMethod };

type StubVcsOptions = {
    branchPr?: Pr | null;
    issueIdPr?: Pr | null;
    review?: PrReview;
    diff?: string;
    openPrResult?: Pr;
    openPrError?: string;
    mergePrError?: string;
};

function makeStubVcs(opts: StubVcsOptions = {}): {
    vcs: VcsProvider;
    calls: StubCall[];
} {
    const calls: StubCall[] = [];
    const vcs: VcsProvider = {
        async findPrForBranch(branch: string): Promise<Pr | null> {
            calls.push({ kind: "findPrForBranch", branch });
            return opts.branchPr ?? null;
        },
        async findPrForIssueId(issueId: string): Promise<Pr | null> {
            calls.push({ kind: "findPrForIssueId", issueId });
            return opts.issueIdPr ?? null;
        },
        async getPrDiff(prNumber: number): Promise<string> {
            calls.push({ kind: "getPrDiff", prNumber });
            return opts.diff ?? "";
        },
        async getPrReview(prNumber: number): Promise<PrReview> {
            calls.push({ kind: "getPrReview", prNumber });
            return opts.review ?? { verdict: null, body: "", comments: [] };
        },
        async submitPrReview(
            prNumber: number,
            verdict: ReviewVerdict,
            body: string,
            comments: ReviewComment[],
        ): Promise<void> {
            calls.push({ kind: "submitPrReview", prNumber, verdict, body, comments });
        },
        async openPr(args: OpenPrArgs): Promise<Pr> {
            calls.push({ kind: "openPr", args });
            if (opts.openPrError) throw new Error(opts.openPrError);
            return (
                opts.openPrResult ?? {
                    number: 99,
                    headRef: args.head,
                    baseRef: args.base,
                    title: args.title,
                    body: args.body,
                    url: `https://example/pull/99`,
                }
            );
        },
        async submitPrReviewComment(
            prNumber: number,
            body: string,
        ): Promise<void> {
            calls.push({ kind: "submitPrReviewComment", prNumber, body });
        },
        async addPrComment(
            prNumber: number,
            body: string,
            commentOpts?: { path?: string; line?: number },
        ): Promise<void> {
            calls.push({
                kind: "addPrComment",
                prNumber,
                body,
                opts: commentOpts,
            });
        },
        async mergePr(prNumber: number, method: MergeMethod): Promise<void> {
            calls.push({ kind: "mergePr", prNumber, method });
            if (opts.mergePrError) throw new Error(opts.mergePrError);
        },
    };
    return { vcs, calls };
}

async function makeRepo(): Promise<string> {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "dmn-pr-test-"));
    await fs.mkdir(path.join(root, ".dmn", "issues"), { recursive: true });
    return root;
}

async function rmrf(p: string): Promise<void> {
    await fs.rm(p, { recursive: true, force: true });
}

describe("dmn pr — help and dispatch", () => {
    test("no subcommand prints help to stderr and exits 3", async () => {
        const sink = makeSink();
        const code = await prCmd([], {
            tracker: {} as never,
            vcs: {} as never,
            io: sink.io,
        });
        expect(code).toBe(EXIT_VALIDATION);
        expect(sink.stderr.join("\n")).toMatch(/dmn pr/);
    });

    test("--help exits 0 and prints to stdout", async () => {
        const sink = makeSink();
        const code = await prCmd(["--help"], {
            tracker: {} as never,
            vcs: {} as never,
            io: sink.io,
        });
        expect(code).toBe(EXIT_OK);
        expect(sink.stdout.join("\n")).toMatch(/dmn pr/);
    });

    test("unknown subcommand exits 3", async () => {
        const sink = makeSink();
        const code = await prCmd(["bogus"], {
            tracker: {} as never,
            vcs: {} as never,
            io: sink.io,
        });
        expect(code).toBe(EXIT_VALIDATION);
        expect(sink.stderr.join("\n")).toMatch(/unknown pr subcommand/);
    });
});

describe("dmn pr — resolution chain (issueId → branch → PR)", () => {
    let root: string;
    let tracker: LocalTrackerProvider;
    let issue: Issue;

    beforeEach(async () => {
        root = await makeRepo();
        tracker = new LocalTrackerProvider({ root, teamKey: "TEST" });
        issue = await tracker.createIssue({
            title: "First Issue",
            status: "queued",
            labels: [],
        });
    });

    afterEach(async () => {
        await rmrf(root);
    });

    test("pr show resolves issueId via tracker then queries vcs by derived branch", async () => {
        const expectedBranch = `${issue.id.toLowerCase()}-first-issue`;
        const { vcs, calls } = makeStubVcs({
            branchPr: {
                number: 7,
                headRef: expectedBranch,
                baseRef: "main",
                title: "POR: First",
                body: "",
                url: "https://example/pull/7",
            },
            review: { verdict: "approved", body: "lgtm", comments: [] },
        });
        const sink = makeSink();
        const code = await prCmd(["show", issue.id], {
            tracker,
            vcs,
            io: sink.io,
        });
        expect(code).toBe(EXIT_OK);
        const branchCalls = calls.filter((c) => c.kind === "findPrForBranch");
        expect(branchCalls).toHaveLength(1);
        expect(branchCalls[0]).toEqual({
            kind: "findPrForBranch",
            branch: expectedBranch,
        });
        const reviewCalls = calls.filter((c) => c.kind === "getPrReview");
        expect(reviewCalls).toHaveLength(1);
        expect(reviewCalls[0]).toEqual({ kind: "getPrReview", prNumber: 7 });
    });

    test("pr show falls back to title-search when branch lookup yields nothing", async () => {
        const { vcs, calls } = makeStubVcs({
            branchPr: null,
            issueIdPr: {
                number: 12,
                headRef: "other-name",
                baseRef: "main",
            },
            review: { verdict: null, body: "", comments: [] },
        });
        const sink = makeSink();
        const code = await prCmd(["show", issue.id], { tracker, vcs, io: sink.io });
        expect(code).toBe(EXIT_OK);
        expect(calls.some((c) => c.kind === "findPrForBranch")).toBe(true);
        const fallback = calls.filter((c) => c.kind === "findPrForIssueId");
        expect(fallback).toHaveLength(1);
        expect(fallback[0]).toEqual({
            kind: "findPrForIssueId",
            issueId: issue.id,
        });
    });

    test("pr show exits NOT_FOUND when issue does not exist", async () => {
        const { vcs } = makeStubVcs();
        const sink = makeSink();
        const code = await prCmd(["show", "TEST-9999"], {
            tracker,
            vcs,
            io: sink.io,
        });
        expect(code).toBe(EXIT_NOT_FOUND);
    });

    test("pr show exits NOT_FOUND when no open PR exists", async () => {
        const { vcs } = makeStubVcs({ branchPr: null, issueIdPr: null });
        const sink = makeSink();
        const code = await prCmd(["show", issue.id], {
            tracker,
            vcs,
            io: sink.io,
        });
        expect(code).toBe(EXIT_NOT_FOUND);
        expect(sink.stderr.join("\n")).toMatch(/no open PR/);
    });

    test("pr show --json emits structured payload", async () => {
        const branch = `${issue.id.toLowerCase()}-first-issue`;
        const { vcs } = makeStubVcs({
            branchPr: {
                number: 21,
                headRef: branch,
                baseRef: "main",
                title: "t",
                body: "b",
                url: "https://example/pull/21",
            },
            review: { verdict: "approved", body: "lgtm", comments: [] },
        });
        const sink = makeSink();
        const code = await prCmd(["show", issue.id, "--json"], {
            tracker,
            vcs,
            io: sink.io,
        });
        expect(code).toBe(EXIT_OK);
        const payload = JSON.parse(sink.stdout.join(""));
        expect(payload.issue_id).toBe(issue.id);
        expect(payload.branch).toBe(branch);
        expect(payload.pr.number).toBe(21);
        expect(payload.review.verdict).toBe("approved");
    });
});

describe("dmn pr open", () => {
    let root: string;
    let tracker: LocalTrackerProvider;
    let issue: Issue;

    beforeEach(async () => {
        root = await makeRepo();
        tracker = new LocalTrackerProvider({ root, teamKey: "TEST" });
        issue = await tracker.createIssue({
            title: "Open Me",
            status: "queued",
        });
    });

    afterEach(async () => {
        await rmrf(root);
    });

    test("opens a PR with derived branch as head and templated title/body", async () => {
        const { vcs, calls } = makeStubVcs({
            branchPr: null,
            issueIdPr: null,
        });
        const sink = makeSink();
        const code = await prCmd(["open", issue.id], {
            tracker,
            vcs,
            io: sink.io,
            prTitleFormat: "{{ID}}: <title>",
            prBodyPrefix: "Closes {{ID}}",
        });
        expect(code).toBe(EXIT_OK);
        const openCalls = calls.filter((c) => c.kind === "openPr");
        expect(openCalls).toHaveLength(1);
        const args = (openCalls[0] as { args: OpenPrArgs }).args;
        expect(args.head).toBe(`${issue.id.toLowerCase()}-open-me`);
        expect(args.base).toBe("main");
        expect(args.title).toBe(`${issue.id}: Open Me`);
        expect(args.body).toBe(`Closes ${issue.id}`);
        expect(args.draft).toBeFalsy();
    });

    test("--draft propagates to VcsProvider.openPr", async () => {
        const { vcs, calls } = makeStubVcs({});
        const sink = makeSink();
        const code = await prCmd(["open", issue.id, "--draft"], {
            tracker,
            vcs,
            io: sink.io,
        });
        expect(code).toBe(EXIT_OK);
        const args = (calls.find((c) => c.kind === "openPr") as
            | { args: OpenPrArgs }
            | undefined)?.args;
        expect(args?.draft).toBe(true);
    });

    test("--title and --body override the templated defaults", async () => {
        const { vcs, calls } = makeStubVcs({});
        const sink = makeSink();
        const code = await prCmd(
            [
                "open",
                issue.id,
                "--title",
                "Custom Title",
                "--body",
                "Custom body",
            ],
            { tracker, vcs, io: sink.io },
        );
        expect(code).toBe(EXIT_OK);
        const args = (calls.find((c) => c.kind === "openPr") as
            | { args: OpenPrArgs }
            | undefined)?.args;
        expect(args?.title).toBe("Custom Title");
        expect(args?.body).toBe("Custom body");
    });

    test("--base overrides the default base branch", async () => {
        const { vcs, calls } = makeStubVcs({});
        const sink = makeSink();
        const code = await prCmd(
            ["open", issue.id, "--base", "develop"],
            { tracker, vcs, io: sink.io },
        );
        expect(code).toBe(EXIT_OK);
        const args = (calls.find((c) => c.kind === "openPr") as
            | { args: OpenPrArgs }
            | undefined)?.args;
        expect(args?.base).toBe("develop");
    });

    test("refuses when a PR already exists for the issue", async () => {
        const { vcs, calls } = makeStubVcs({
            branchPr: { number: 5, url: "https://example/pull/5" },
        });
        const sink = makeSink();
        const code = await prCmd(["open", issue.id], {
            tracker,
            vcs,
            io: sink.io,
        });
        expect(code).toBe(EXIT_VALIDATION);
        expect(sink.stderr.join("\n")).toMatch(/already open/);
        expect(calls.filter((c) => c.kind === "openPr")).toHaveLength(0);
    });
});

describe("dmn pr review", () => {
    let root: string;
    let tracker: LocalTrackerProvider;
    let issue: Issue;

    beforeEach(async () => {
        root = await makeRepo();
        tracker = new LocalTrackerProvider({ root, teamKey: "TEST" });
        issue = await tracker.createIssue({ title: "Review Me", status: "queued" });
    });

    afterEach(async () => {
        await rmrf(root);
    });

    function vcsWithPr() {
        return makeStubVcs({
            branchPr: {
                number: 42,
                headRef: `${issue.id.toLowerCase()}-review-me`,
                baseRef: "main",
            },
        });
    }

    test("--approve submits APPROVED verdict", async () => {
        const { vcs, calls } = vcsWithPr();
        const sink = makeSink();
        const code = await prCmd(["review", issue.id, "--approve"], {
            tracker,
            vcs,
            io: sink.io,
        });
        expect(code).toBe(EXIT_OK);
        const review = calls.find((c) => c.kind === "submitPrReview") as
            | { verdict: ReviewVerdict; prNumber: number }
            | undefined;
        expect(review?.verdict).toBe("approved");
        expect(review?.prNumber).toBe(42);
    });

    test("--request-changes submits CHANGES_NEEDED verdict", async () => {
        const { vcs, calls } = vcsWithPr();
        const sink = makeSink();
        const code = await prCmd(
            ["review", issue.id, "--request-changes", "--body", "fix this"],
            { tracker, vcs, io: sink.io },
        );
        expect(code).toBe(EXIT_OK);
        const review = calls.find((c) => c.kind === "submitPrReview") as
            | { verdict: ReviewVerdict; body: string }
            | undefined;
        expect(review?.verdict).toBe("changes_needed");
        expect(review?.body).toBe("fix this");
    });

    test("--comment 'body' submits a comment-only review", async () => {
        const { vcs, calls } = vcsWithPr();
        const sink = makeSink();
        const code = await prCmd(
            ["review", issue.id, "--comment", "neither yes nor no"],
            { tracker, vcs, io: sink.io },
        );
        expect(code).toBe(EXIT_OK);
        const commentReview = calls.find((c) =>
            c.kind === "submitPrReviewComment"
        ) as { body: string; prNumber: number } | undefined;
        expect(commentReview?.body).toBe("neither yes nor no");
        expect(commentReview?.prNumber).toBe(42);
        // Must not also call the verdict path
        expect(calls.some((c) => c.kind === "submitPrReview")).toBe(false);
    });

    test("missing verdict flag exits VALIDATION", async () => {
        const { vcs } = vcsWithPr();
        const sink = makeSink();
        const code = await prCmd(["review", issue.id], {
            tracker,
            vcs,
            io: sink.io,
        });
        expect(code).toBe(EXIT_VALIDATION);
    });

    test("combining --approve with --comment exits VALIDATION", async () => {
        const { vcs } = vcsWithPr();
        const sink = makeSink();
        const code = await prCmd(
            ["review", issue.id, "--approve", "--comment", "huh"],
            { tracker, vcs, io: sink.io },
        );
        expect(code).toBe(EXIT_VALIDATION);
        expect(sink.stderr.join("\n")).toMatch(/mutually exclusive/);
    });

    test("exits NOT_FOUND when no PR exists for the issue", async () => {
        const { vcs } = makeStubVcs({ branchPr: null, issueIdPr: null });
        const sink = makeSink();
        const code = await prCmd(["review", issue.id, "--approve"], {
            tracker,
            vcs,
            io: sink.io,
        });
        expect(code).toBe(EXIT_NOT_FOUND);
    });
});

describe("dmn pr comment", () => {
    let root: string;
    let tracker: LocalTrackerProvider;
    let issue: Issue;

    beforeEach(async () => {
        root = await makeRepo();
        tracker = new LocalTrackerProvider({ root, teamKey: "TEST" });
        issue = await tracker.createIssue({ title: "Talk To Me", status: "queued" });
    });

    afterEach(async () => {
        await rmrf(root);
    });

    function vcsWithPr() {
        return makeStubVcs({
            branchPr: {
                number: 8,
                headRef: `${issue.id.toLowerCase()}-talk-to-me`,
                baseRef: "main",
            },
        });
    }

    test("posts a top-level comment when --file/--line are absent", async () => {
        const { vcs, calls } = vcsWithPr();
        const sink = makeSink();
        const code = await prCmd(
            ["comment", issue.id, "hello", "from", "the", "agent"],
            { tracker, vcs, io: sink.io },
        );
        expect(code).toBe(EXIT_OK);
        const c = calls.find((x) => x.kind === "addPrComment") as
            | {
                prNumber: number;
                body: string;
                opts?: { path?: string; line?: number };
            }
            | undefined;
        expect(c?.prNumber).toBe(8);
        expect(c?.body).toBe("hello from the agent");
        expect(c?.opts?.path).toBeUndefined();
        expect(c?.opts?.line).toBeUndefined();
    });

    test("inline comment forwards path and line", async () => {
        const { vcs, calls } = vcsWithPr();
        const sink = makeSink();
        const code = await prCmd(
            [
                "comment",
                issue.id,
                "rename this",
                "--file",
                "src/foo.ts",
                "--line",
                "42",
            ],
            { tracker, vcs, io: sink.io },
        );
        expect(code).toBe(EXIT_OK);
        const c = calls.find((x) => x.kind === "addPrComment") as
            | {
                body: string;
                opts?: { path?: string; line?: number };
            }
            | undefined;
        expect(c?.body).toBe("rename this");
        expect(c?.opts?.path).toBe("src/foo.ts");
        expect(c?.opts?.line).toBe(42);
    });

    test("--file without --line exits VALIDATION", async () => {
        const { vcs, calls } = vcsWithPr();
        const sink = makeSink();
        const code = await prCmd(
            ["comment", issue.id, "hi", "--file", "x.ts"],
            { tracker, vcs, io: sink.io },
        );
        expect(code).toBe(EXIT_VALIDATION);
        expect(calls.some((c) => c.kind === "addPrComment")).toBe(false);
    });

    test("--line without --file exits VALIDATION", async () => {
        const { vcs } = vcsWithPr();
        const sink = makeSink();
        const code = await prCmd(
            ["comment", issue.id, "hi", "--line", "10"],
            { tracker, vcs, io: sink.io },
        );
        expect(code).toBe(EXIT_VALIDATION);
    });

    test("non-numeric --line exits VALIDATION", async () => {
        const { vcs } = vcsWithPr();
        const sink = makeSink();
        const code = await prCmd(
            [
                "comment",
                issue.id,
                "hi",
                "--file",
                "x.ts",
                "--line",
                "abc",
            ],
            { tracker, vcs, io: sink.io },
        );
        expect(code).toBe(EXIT_VALIDATION);
    });

    test("missing body exits VALIDATION", async () => {
        const { vcs } = vcsWithPr();
        const sink = makeSink();
        const code = await prCmd(["comment", issue.id], {
            tracker,
            vcs,
            io: sink.io,
        });
        expect(code).toBe(EXIT_VALIDATION);
    });
});

describe("dmn pr merge", () => {
    let root: string;
    let tracker: LocalTrackerProvider;
    let issue: Issue;

    beforeEach(async () => {
        root = await makeRepo();
        tracker = new LocalTrackerProvider({ root, teamKey: "TEST" });
        issue = await tracker.createIssue({ title: "Land Me", status: "queued" });
    });

    afterEach(async () => {
        await rmrf(root);
    });

    function vcsWithPr() {
        return makeStubVcs({
            branchPr: {
                number: 99,
                headRef: `${issue.id.toLowerCase()}-land-me`,
                baseRef: "main",
            },
        });
    }

    test("defaults to squash when no strategy flag given", async () => {
        const { vcs, calls } = vcsWithPr();
        const sink = makeSink();
        const code = await prCmd(["merge", issue.id], {
            tracker,
            vcs,
            io: sink.io,
        });
        expect(code).toBe(EXIT_OK);
        const m = calls.find((c) => c.kind === "mergePr") as
            | { method: MergeMethod; prNumber: number }
            | undefined;
        expect(m?.method).toBe("squash");
        expect(m?.prNumber).toBe(99);
    });

    test("respects --rebase", async () => {
        const { vcs, calls } = vcsWithPr();
        const sink = makeSink();
        const code = await prCmd(["merge", issue.id, "--rebase"], {
            tracker,
            vcs,
            io: sink.io,
        });
        expect(code).toBe(EXIT_OK);
        const m = calls.find((c) => c.kind === "mergePr") as
            | { method: MergeMethod }
            | undefined;
        expect(m?.method).toBe("rebase");
    });

    test("respects --merge", async () => {
        const { vcs, calls } = vcsWithPr();
        const sink = makeSink();
        const code = await prCmd(["merge", issue.id, "--merge"], {
            tracker,
            vcs,
            io: sink.io,
        });
        expect(code).toBe(EXIT_OK);
        const m = calls.find((c) => c.kind === "mergePr") as
            | { method: MergeMethod }
            | undefined;
        expect(m?.method).toBe("merge");
    });

    test("--squash and --rebase together exit VALIDATION", async () => {
        const { vcs } = vcsWithPr();
        const sink = makeSink();
        const code = await prCmd(
            ["merge", issue.id, "--squash", "--rebase"],
            { tracker, vcs, io: sink.io },
        );
        expect(code).toBe(EXIT_VALIDATION);
    });

    test("uses configured defaultMergeMethod when no flag given", async () => {
        const { vcs, calls } = vcsWithPr();
        const sink = makeSink();
        const code = await prCmd(["merge", issue.id], {
            tracker,
            vcs,
            io: sink.io,
            defaultMergeMethod: "rebase",
        });
        expect(code).toBe(EXIT_OK);
        const m = calls.find((c) => c.kind === "mergePr") as
            | { method: MergeMethod }
            | undefined;
        expect(m?.method).toBe("rebase");
    });

    test("propagates host-side merge errors as VALIDATION", async () => {
        const { vcs } = makeStubVcs({
            branchPr: {
                number: 99,
                headRef: `${issue.id.toLowerCase()}-land-me`,
                baseRef: "main",
            },
            mergePrError: "failing checks",
        });
        const sink = makeSink();
        const code = await prCmd(["merge", issue.id], {
            tracker,
            vcs,
            io: sink.io,
        });
        expect(code).toBe(EXIT_VALIDATION);
        expect(sink.stderr.join("\n")).toMatch(/failing checks/);
    });
});

describe("dmn diff", () => {
    let root: string;
    let tracker: LocalTrackerProvider;
    let issue: Issue;

    beforeEach(async () => {
        root = await makeRepo();
        tracker = new LocalTrackerProvider({ root, teamKey: "TEST" });
        issue = await tracker.createIssue({ title: "Compare", status: "queued" });
    });

    afterEach(async () => {
        await rmrf(root);
    });

    test("returns the host's PR diff when an open PR exists", async () => {
        const { vcs, calls } = makeStubVcs({
            branchPr: {
                number: 11,
                headRef: `${issue.id.toLowerCase()}-compare`,
                baseRef: "main",
            },
            diff: "diff --git a/foo b/foo\n",
        });
        const sink = makeSink();
        const code = await diffCmd([issue.id], {
            tracker,
            vcs,
            io: sink.io,
        });
        expect(code).toBe(EXIT_OK);
        expect(sink.stdout.join("\n")).toMatch(/diff --git a\/foo b\/foo/);
        expect(calls.some((c) => c.kind === "getPrDiff")).toBe(true);
    });

    test("falls back to local git diff when no PR exists", async () => {
        const { vcs } = makeStubVcs({ branchPr: null, issueIdPr: null });
        const sink = makeSink();
        const spawnedCmds: string[][] = [];
        const code = await diffCmd([issue.id], {
            tracker,
            vcs,
            io: sink.io,
            cwd: "/some/repo",
            defaultBase: "trunk",
            spawn: async (cmd) => {
                spawnedCmds.push(cmd);
                return {
                    exitCode: 0,
                    stdout: "diff --git a/local b/local\n",
                };
            },
        });
        expect(code).toBe(EXIT_OK);
        expect(spawnedCmds).toHaveLength(1);
        const expectedBranch = `${issue.id.toLowerCase()}-compare`;
        expect(spawnedCmds[0]).toEqual([
            "git",
            "diff",
            `trunk...${expectedBranch}`,
        ]);
        expect(sink.stdout.join("\n")).toMatch(/diff --git a\/local b\/local/);
    });

    test("returns NOT_FOUND when no PR and no spawn injector", async () => {
        const { vcs } = makeStubVcs({ branchPr: null, issueIdPr: null });
        const sink = makeSink();
        const code = await diffCmd([issue.id], {
            tracker,
            vcs,
            io: sink.io,
        });
        expect(code).toBe(EXIT_NOT_FOUND);
    });

    test("--json emits structured payload", async () => {
        const expectedBranch = `${issue.id.toLowerCase()}-compare`;
        const { vcs } = makeStubVcs({
            branchPr: { number: 11, headRef: expectedBranch, baseRef: "main" },
            diff: "DIFF_BODY",
        });
        const sink = makeSink();
        const code = await diffCmd([issue.id, "--json"], {
            tracker,
            vcs,
            io: sink.io,
        });
        expect(code).toBe(EXIT_OK);
        const payload = JSON.parse(sink.stdout.join(""));
        expect(payload.issue_id).toBe(issue.id);
        expect(payload.branch).toBe(expectedBranch);
        expect(payload.pr_number).toBe(11);
        expect(payload.source).toBe("pr");
        expect(payload.diff).toBe("DIFF_BODY");
    });

    test("missing id exits VALIDATION", async () => {
        const { vcs } = makeStubVcs();
        const sink = makeSink();
        const code = await diffCmd([], { tracker, vcs, io: sink.io });
        expect(code).toBe(EXIT_VALIDATION);
    });
});

describe("dmn branch", () => {
    let root: string;
    let tracker: LocalTrackerProvider;
    let issue: Issue;

    beforeEach(async () => {
        root = await makeRepo();
        tracker = new LocalTrackerProvider({ root, teamKey: "TEST" });
        issue = await tracker.createIssue({
            title: "Branch Me!!",
            status: "queued",
        });
    });

    afterEach(async () => {
        await rmrf(root);
    });

    test("prints the canonical branch slug for the issue", async () => {
        const { vcs } = makeStubVcs();
        const sink = makeSink();
        const code = await branchCmd([issue.id], {
            tracker,
            vcs,
            io: sink.io,
        });
        expect(code).toBe(EXIT_OK);
        expect(sink.stdout.join("\n")).toBe(
            `${issue.id.toLowerCase()}-branch-me`,
        );
    });

    test("--json emits a structured payload", async () => {
        const { vcs } = makeStubVcs();
        const sink = makeSink();
        const code = await branchCmd([issue.id, "--json"], {
            tracker,
            vcs,
            io: sink.io,
        });
        expect(code).toBe(EXIT_OK);
        const payload = JSON.parse(sink.stdout.join(""));
        expect(payload.issue_id).toBe(issue.id);
        expect(payload.branch).toBe(`${issue.id.toLowerCase()}-branch-me`);
    });

    test("unknown issue exits NOT_FOUND", async () => {
        const { vcs } = makeStubVcs();
        const sink = makeSink();
        const code = await branchCmd(["TEST-9999"], {
            tracker,
            vcs,
            io: sink.io,
        });
        expect(code).toBe(EXIT_NOT_FOUND);
    });
});
