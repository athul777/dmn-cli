import { describe, expect, test } from "bun:test";
import { GitHubVcsProvider } from "./github.ts";
import type { Spawn } from "./types.ts";

function captureSpawn(
    responses: Array<{ exitCode: number; stdout: string }>,
): { spawn: Spawn; calls: string[][] } {
    const calls: string[][] = [];
    let i = 0;
    const spawn: Spawn = async (cmd) => {
        calls.push(cmd);
        const r = responses[i] ?? { exitCode: 0, stdout: "" };
        i++;
        return r;
    };
    return { spawn, calls };
}

describe("GitHubVcsProvider.findPrForBranch", () => {
    test("issues a REST query against /pulls and parses the JSON object", async () => {
        const { spawn, calls } = captureSpawn([{
            exitCode: 0,
            stdout: JSON.stringify({
                number: 42,
                headRef: "por-233-foo",
                baseRef: "main",
                title: "POR-233: foo",
                body: "Closes POR-233",
                url: "https://github.com/o/r/pull/42",
            }) + "\n",
        }]);
        const provider = new GitHubVcsProvider({ cwd: "/repo", spawn });
        const pr = await provider.findPrForBranch("por-233-foo");
        expect(pr).toEqual({
            number: 42,
            headRef: "por-233-foo",
            baseRef: "main",
            title: "POR-233: foo",
            body: "Closes POR-233",
            url: "https://github.com/o/r/pull/42",
        });
        expect(calls).toHaveLength(1);
        expect(calls[0]).toContain("gh");
        expect(calls[0]).toContain("api");
        // The branch must be interpolated into the URL path because gh api
        // only expands {owner}/{repo}, not arbitrary --raw-field values.
        expect(calls[0].some((s) => s.includes("head={owner}:por-233-foo"))).toBe(true);
        expect(calls[0].some((s) => s.includes("state=open"))).toBe(true);
    });

    test("returns null on empty stdout (no matching PR)", async () => {
        const { spawn } = captureSpawn([{ exitCode: 0, stdout: "\n" }]);
        const provider = new GitHubVcsProvider({ cwd: "/repo", spawn });
        expect(await provider.findPrForBranch("nope")).toBeNull();
    });

    test("returns null when --jq selects nothing (literal 'null')", async () => {
        const { spawn } = captureSpawn([{ exitCode: 0, stdout: "null\n" }]);
        const provider = new GitHubVcsProvider({ cwd: "/repo", spawn });
        expect(await provider.findPrForBranch("nope")).toBeNull();
    });

    test("returns null when gh exits non-zero", async () => {
        const { spawn } = captureSpawn([{ exitCode: 1, stdout: "boom" }]);
        const provider = new GitHubVcsProvider({ cwd: "/repo", spawn });
        expect(await provider.findPrForBranch("anything")).toBeNull();
    });
});

describe("GitHubVcsProvider.findPrForIssueId", () => {
    test("uses /search/issues (REST) scoped to the resolved repo", async () => {
        const { spawn, calls } = captureSpawn([
            // First call resolves owner/repo
            { exitCode: 0, stdout: "acme/widget\n" },
            // Second call is the actual search
            {
                exitCode: 0,
                stdout: JSON.stringify({
                    number: 181,
                    title: "POR-250: foo",
                    body: "",
                    url: "https://github.com/acme/widget/pull/181",
                }) + "\n",
            },
        ]);
        const provider = new GitHubVcsProvider({ cwd: "/repo", spawn });
        const pr = await provider.findPrForIssueId("POR-250");
        expect(pr?.number).toBe(181);
        expect(calls).toHaveLength(2);
        // The search URL must include the resolved repo scope.
        expect(calls[1].some((s) => s.includes("repo:acme/widget"))).toBe(true);
        expect(calls[1].some((s) => s.includes("POR-250"))).toBe(true);
        // Must be REST search, not graphql.
        expect(calls[1].some((s) => s.includes("search/issues"))).toBe(true);
    });

    test("returns null when search finds nothing", async () => {
        const { spawn } = captureSpawn([
            { exitCode: 0, stdout: "acme/widget\n" },
            { exitCode: 0, stdout: "\n" },
        ]);
        const provider = new GitHubVcsProvider({ cwd: "/repo", spawn });
        expect(await provider.findPrForIssueId("POR-999")).toBeNull();
    });

    test("caches the owner/repo resolution across calls", async () => {
        const { spawn, calls } = captureSpawn([
            { exitCode: 0, stdout: "acme/widget\n" },
            { exitCode: 0, stdout: "\n" },
            { exitCode: 0, stdout: "\n" },
        ]);
        const provider = new GitHubVcsProvider({ cwd: "/repo", spawn });
        await provider.findPrForIssueId("POR-1");
        await provider.findPrForIssueId("POR-2");
        const repoViewCalls = calls.filter(
            (c) => c.includes("repo") && c.includes("view"),
        );
        expect(repoViewCalls.length).toBe(1);
    });
});

describe("GitHubVcsProvider.getPrDiff", () => {
    test("requests the diff media type from /pulls/{n}", async () => {
        const { spawn, calls } = captureSpawn([{
            exitCode: 0,
            stdout: "diff --git a/x b/x\n",
        }]);
        const provider = new GitHubVcsProvider({ cwd: "/repo", spawn });
        const out = await provider.getPrDiff(42);
        expect(out).toContain("diff --git");
        const acceptHeaderIdx = calls[0].findIndex((s) => s.startsWith("Accept:"));
        expect(acceptHeaderIdx).toBeGreaterThan(-1);
        expect(calls[0][acceptHeaderIdx]).toContain("application/vnd.github.diff");
        expect(calls[0].some((s) => s.includes("pulls/42"))).toBe(true);
    });

    test("throws when gh exits non-zero (diff is required, not optional)", async () => {
        const { spawn } = captureSpawn([{ exitCode: 1, stdout: "permission denied" }]);
        const provider = new GitHubVcsProvider({ cwd: "/repo", spawn });
        await expect(provider.getPrDiff(42)).rejects.toThrow(/getPrDiff failed/);
    });
});

describe("GitHubVcsProvider.getPrReview", () => {
    test("returns the latest non-PENDING review's verdict", async () => {
        const { spawn } = captureSpawn([
            {
                exitCode: 0,
                stdout: JSON.stringify([
                    { id: 1, state: "COMMENTED", body: "old" },
                    { id: 2, state: "APPROVED", body: "lgtm" },
                ]),
            },
            { exitCode: 0, stdout: "[]" },
        ]);
        const provider = new GitHubVcsProvider({ cwd: "/repo", spawn });
        const r = await provider.getPrReview(42);
        expect(r.verdict).toBe("approved");
        expect(r.body).toBe("lgtm");
    });

    test("maps CHANGES_REQUESTED → changes_needed", async () => {
        const { spawn } = captureSpawn([
            {
                exitCode: 0,
                stdout: JSON.stringify([
                    { id: 1, state: "CHANGES_REQUESTED", body: "fix this" },
                ]),
            },
            { exitCode: 0, stdout: "[]" },
        ]);
        const provider = new GitHubVcsProvider({ cwd: "/repo", spawn });
        const r = await provider.getPrReview(42);
        expect(r.verdict).toBe("changes_needed");
    });

    test("verdict=null when no non-PENDING review exists", async () => {
        const { spawn } = captureSpawn([
            {
                exitCode: 0,
                stdout: JSON.stringify([
                    { id: 1, state: "PENDING", body: "" },
                ]),
            },
            { exitCode: 0, stdout: "[]" },
        ]);
        const provider = new GitHubVcsProvider({ cwd: "/repo", spawn });
        const r = await provider.getPrReview(42);
        expect(r.verdict).toBeNull();
    });

    test("includes inline review comments", async () => {
        const { spawn } = captureSpawn([
            { exitCode: 0, stdout: "[]" },
            {
                exitCode: 0,
                stdout: JSON.stringify([
                    { path: "src/foo.ts", line: 10, body: "rename this" },
                    { path: "src/bar.ts", original_line: 5, body: "explain" },
                ]),
            },
        ]);
        const provider = new GitHubVcsProvider({ cwd: "/repo", spawn });
        const r = await provider.getPrReview(42);
        expect(r.comments).toHaveLength(2);
        expect(r.comments[0]).toEqual({
            path: "src/foo.ts",
            line: 10,
            body: "rename this",
        });
        expect(r.comments[1].line).toBe(5);
    });
});

describe("GitHubVcsProvider.openPr", () => {
    test("POSTs JSON payload via stdin and returns the parsed PR", async () => {
        let receivedStdin: string | undefined;
        let receivedCmd: string[] | undefined;
        const provider = new GitHubVcsProvider({
            cwd: "/repo",
            spawn: async (cmd, opts) => {
                receivedCmd = cmd;
                receivedStdin = opts.stdin;
                return {
                    exitCode: 0,
                    stdout: JSON.stringify({
                        number: 7,
                        html_url: "https://github.com/o/r/pull/7",
                        head: { ref: "feat/x" },
                        base: { ref: "main" },
                        title: "t",
                        body: "b",
                    }),
                };
            },
        });
        const pr = await provider.openPr({
            base: "main",
            head: "feat/x",
            title: "t",
            body: "b",
        });
        expect(pr).toEqual({
            number: 7,
            url: "https://github.com/o/r/pull/7",
            headRef: "feat/x",
            baseRef: "main",
            title: "t",
            body: "b",
        });
        expect(receivedCmd).toContain("--input");
        expect(receivedCmd).toContain("-");
        // Sanity-check the JSON payload makes it through unchanged.
        const payload = JSON.parse(receivedStdin ?? "");
        expect(payload).toEqual({
            base: "main",
            head: "feat/x",
            title: "t",
            body: "b",
        });
    });

    test("throws when gh exits non-zero", async () => {
        const provider = new GitHubVcsProvider({
            cwd: "/repo",
            spawn: async () => ({ exitCode: 1, stdout: "forbidden" }),
        });
        await expect(
            provider.openPr({ base: "main", head: "x", title: "t", body: "b" }),
        ).rejects.toThrow(/openPr failed/);
    });
});

describe("GitHubVcsProvider.submitPrReview", () => {
    test("maps verdict 'approved' to event APPROVE and posts inline comments", async () => {
        let receivedStdin: string | undefined;
        const provider = new GitHubVcsProvider({
            cwd: "/repo",
            spawn: async (_cmd, opts) => {
                receivedStdin = opts.stdin;
                return { exitCode: 0, stdout: "{}" };
            },
        });
        await provider.submitPrReview(42, "approved", "lgtm", [
            { path: "src/a.ts", line: 10, body: "nit" },
        ]);
        const payload = JSON.parse(receivedStdin ?? "{}");
        expect(payload.event).toBe("APPROVE");
        expect(payload.body).toBe("lgtm");
        expect(payload.comments).toEqual([
            { path: "src/a.ts", line: 10, body: "nit" },
        ]);
    });

    test("maps verdict 'changes_needed' to event REQUEST_CHANGES", async () => {
        let receivedStdin: string | undefined;
        const provider = new GitHubVcsProvider({
            cwd: "/repo",
            spawn: async (_cmd, opts) => {
                receivedStdin = opts.stdin;
                return { exitCode: 0, stdout: "{}" };
            },
        });
        await provider.submitPrReview(42, "changes_needed", "fix", []);
        const payload = JSON.parse(receivedStdin ?? "{}");
        expect(payload.event).toBe("REQUEST_CHANGES");
    });

    test("folds orphan comments (no path/line) into the body so reviewer content is never lost", async () => {
        let receivedStdin: string | undefined;
        const provider = new GitHubVcsProvider({
            cwd: "/repo",
            spawn: async (_cmd, opts) => {
                receivedStdin = opts.stdin;
                return { exitCode: 0, stdout: "{}" };
            },
        });
        await provider.submitPrReview(42, "changes_needed", "top-level", [
            { path: "src/a.ts", line: 10, body: "inline ok" },
            { body: "no path or line" },
        ]);
        const payload = JSON.parse(receivedStdin ?? "{}");
        expect(payload.comments).toEqual([
            { path: "src/a.ts", line: 10, body: "inline ok" },
        ]);
        expect(payload.body).toContain("top-level");
        expect(payload.body).toContain("no path or line");
    });

    test("throws when gh exits non-zero", async () => {
        const provider = new GitHubVcsProvider({
            cwd: "/repo",
            spawn: async () => ({ exitCode: 1, stdout: "boom" }),
        });
        await expect(
            provider.submitPrReview(42, "approved", "", []),
        ).rejects.toThrow(/submitPrReview failed/);
    });
});

describe("GitHubVcsProvider.openPr — draft flag", () => {
    test("includes draft:true in the JSON payload when args.draft is true", async () => {
        let stdin: string | undefined;
        const provider = new GitHubVcsProvider({
            cwd: "/repo",
            spawn: async (_cmd, opts) => {
                stdin = opts.stdin;
                return {
                    exitCode: 0,
                    stdout: JSON.stringify({
                        number: 1,
                        html_url: "u",
                        head: { ref: "h" },
                        base: { ref: "main" },
                    }),
                };
            },
        });
        await provider.openPr({
            base: "main",
            head: "h",
            title: "t",
            body: "b",
            draft: true,
        });
        const payload = JSON.parse(stdin ?? "{}");
        expect(payload.draft).toBe(true);
    });

    test("omits draft from the payload when not requested (back-compat)", async () => {
        let stdin: string | undefined;
        const provider = new GitHubVcsProvider({
            cwd: "/repo",
            spawn: async (_cmd, opts) => {
                stdin = opts.stdin;
                return {
                    exitCode: 0,
                    stdout: JSON.stringify({
                        number: 1,
                        html_url: "u",
                        head: { ref: "h" },
                        base: { ref: "main" },
                    }),
                };
            },
        });
        await provider.openPr({ base: "main", head: "h", title: "t", body: "b" });
        const payload = JSON.parse(stdin ?? "{}");
        expect(payload.draft).toBeUndefined();
    });
});

describe("GitHubVcsProvider.submitPrReviewComment", () => {
    test("posts a COMMENT-event review with the supplied body", async () => {
        let stdin: string | undefined;
        let cmd: string[] | undefined;
        const provider = new GitHubVcsProvider({
            cwd: "/repo",
            spawn: async (c, opts) => {
                cmd = c;
                stdin = opts.stdin;
                return { exitCode: 0, stdout: "{}" };
            },
        });
        await provider.submitPrReviewComment(42, "thinking about it");
        const payload = JSON.parse(stdin ?? "{}");
        expect(payload).toEqual({
            event: "COMMENT",
            body: "thinking about it",
        });
        expect(cmd?.some((s) => s.includes("/pulls/42/reviews"))).toBe(true);
    });

    test("throws when gh exits non-zero", async () => {
        const provider = new GitHubVcsProvider({
            cwd: "/repo",
            spawn: async () => ({ exitCode: 1, stdout: "boom" }),
        });
        await expect(
            provider.submitPrReviewComment(42, "x"),
        ).rejects.toThrow(/submitPrReviewComment failed/);
    });
});

describe("GitHubVcsProvider.addPrComment", () => {
    test("posts to issues/{n}/comments for a top-level conversation comment", async () => {
        let stdin: string | undefined;
        let cmd: string[] | undefined;
        const provider = new GitHubVcsProvider({
            cwd: "/repo",
            spawn: async (c, opts) => {
                cmd = c;
                stdin = opts.stdin;
                return { exitCode: 0, stdout: "{}" };
            },
        });
        await provider.addPrComment(42, "hello");
        const payload = JSON.parse(stdin ?? "{}");
        expect(payload).toEqual({ body: "hello" });
        expect(cmd?.some((s) => s.includes("/issues/42/comments"))).toBe(true);
    });

    test("inline comment resolves head SHA and posts to pulls/{n}/comments", async () => {
        const calls: { cmd: string[]; stdin?: string }[] = [];
        const provider = new GitHubVcsProvider({
            cwd: "/repo",
            spawn: async (cmd, opts) => {
                calls.push({ cmd, stdin: opts.stdin });
                if (cmd.some((s) => s.endsWith("/pulls/42") && !s.includes("/comments"))) {
                    return { exitCode: 0, stdout: "abc123\n" };
                }
                return { exitCode: 0, stdout: "{}" };
            },
        });
        await provider.addPrComment(42, "rename this", {
            path: "src/foo.ts",
            line: 10,
        });
        // First call resolves the head sha; second call posts the comment.
        expect(calls.length).toBe(2);
        const postCall = calls[1];
        const payload = JSON.parse(postCall.stdin ?? "{}");
        expect(payload).toEqual({
            body: "rename this",
            commit_id: "abc123",
            path: "src/foo.ts",
            line: 10,
            side: "RIGHT",
        });
        expect(postCall.cmd.some((s) => s.includes("/pulls/42/comments"))).toBe(true);
    });

    test("throws when gh exits non-zero for top-level comment", async () => {
        const provider = new GitHubVcsProvider({
            cwd: "/repo",
            spawn: async () => ({ exitCode: 1, stdout: "boom" }),
        });
        await expect(provider.addPrComment(42, "x")).rejects.toThrow(/addPrComment failed/);
    });
});

describe("GitHubVcsProvider.mergePr", () => {
    test("PUTs to /pulls/{n}/merge with merge_method", async () => {
        let stdin: string | undefined;
        let cmd: string[] | undefined;
        const provider = new GitHubVcsProvider({
            cwd: "/repo",
            spawn: async (c, opts) => {
                cmd = c;
                stdin = opts.stdin;
                return { exitCode: 0, stdout: "{}" };
            },
        });
        await provider.mergePr(42, "squash");
        const payload = JSON.parse(stdin ?? "{}");
        expect(payload).toEqual({ merge_method: "squash" });
        const xIdx = cmd?.indexOf("-X") ?? -1;
        expect(xIdx).toBeGreaterThan(-1);
        expect(cmd?.[xIdx + 1]).toBe("PUT");
        expect(cmd?.some((s) => s.includes("/pulls/42/merge"))).toBe(true);
    });

    test("throws when merge endpoint rejects", async () => {
        const provider = new GitHubVcsProvider({
            cwd: "/repo",
            spawn: async () => ({ exitCode: 1, stdout: "405 not mergeable" }),
        });
        await expect(provider.mergePr(42, "rebase")).rejects.toThrow(/mergePr failed/);
    });
});

describe("GitHubVcsProvider rate-limit handling", () => {
    test("does not retry on a regular non-zero exit (no rate-limit signal)", async () => {
        let calls = 0;
        const provider = new GitHubVcsProvider({
            cwd: "/repo",
            spawn: async () => {
                calls++;
                return { exitCode: 1, stdout: "404 not found" };
            },
        });
        const pr = await provider.findPrForBranch("does-not-exist");
        expect(pr).toBeNull();
        expect(calls).toBe(1);
    });
});
