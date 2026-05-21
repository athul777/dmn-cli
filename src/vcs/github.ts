// GitHub implementation of VcsProvider. Wraps the `gh` CLI plus the GitHub
// REST API. REST (not GraphQL) is used wherever possible because the two
// pools have independent rate limits and GraphQL is the easier one to
// exhaust in a long-running orchestrator session.

import type {
    MergeMethod,
    OpenPrArgs,
    Pr,
    PrReview,
    ReviewComment,
    ReviewVerdict,
    Spawn,
    VcsProvider,
} from "./types.ts";

export type GitHubProviderOpts = {
    /** Working directory passed to spawned `gh` calls — determines which repo gh resolves. */
    cwd: string;
    /** Injectable spawn (defaults to a Bun.spawn-backed implementation). */
    spawn?: Spawn;
};

/**
 * Default rate-limit backoff schedule (ms). Tuned to match the orchestrator's
 * other GitHub-call retry loops — 30s, 1m, 2m, then give up.
 */
const RATE_LIMIT_BACKOFFS_MS = [30_000, 60_000, 120_000];

export class GitHubVcsProvider implements VcsProvider {
    private readonly cwd: string;
    private readonly spawn: Spawn;

    constructor(opts: GitHubProviderOpts) {
        this.cwd = opts.cwd;
        this.spawn = opts.spawn ?? defaultSpawn;
    }

    async findPrForBranch(branch: string): Promise<Pr | null> {
        // REST API by head ref — separate rate-limit pool from GraphQL so a
        // depleted GraphQL quota does not block PR discovery. Query params are
        // embedded in the URL because `gh api` only expands {owner}/{repo}
        // template variables in the URL, not in -f field values.
        const result = await this.runWithRateLimitRetry([
            "gh",
            "api",
            `repos/{owner}/{repo}/pulls?head={owner}:${branch}&state=open`,
            "--jq",
            ".[0] | select(.) | {number: .number, headRef: .head.ref, baseRef: .base.ref, title: .title, body: .body, url: .html_url}",
        ]);
        if (result.exitCode !== 0) return null;
        return parsePr(result.stdout);
    }

    async findPrForIssueId(issueId: string): Promise<Pr | null> {
        // REST search by title — handles cross-fork PRs and naming-convention
        // divergence. The `gh search` and `gh pr list` commands both go via
        // GraphQL, so use the search REST endpoint directly.
        const ownerRepo = await this.resolveOwnerRepo();
        if (ownerRepo === null) return null;
        const result = await this.runWithRateLimitRetry([
            "gh",
            "api",
            `search/issues?q=repo:${ownerRepo}+is:pr+is:open+${issueId}&per_page=1`,
            "--jq",
            ".items[0] | select(.) | {number: .number, title: .title, body: .body, url: .html_url}",
        ]);
        if (result.exitCode !== 0) return null;
        return parsePr(result.stdout);
    }

    async getPrDiff(prNumber: number): Promise<string> {
        // The diff media type returns the unified diff body directly.
        const result = await this.runWithRateLimitRetry([
            "gh",
            "api",
            `repos/{owner}/{repo}/pulls/${prNumber}`,
            "-H",
            "Accept: application/vnd.github.diff",
        ]);
        if (result.exitCode !== 0) {
            throw new Error(
                `getPrDiff failed (exit ${result.exitCode}): ${result.stdout.slice(0, 500)}`,
            );
        }
        return result.stdout;
    }

    async getPrReview(prNumber: number): Promise<PrReview> {
        // Fetch the most recent review. GitHub orders reviews chronologically;
        // we pick the last one with a non-PENDING state and treat it as the
        // current verdict.
        const reviewsResult = await this.runWithRateLimitRetry([
            "gh",
            "api",
            `repos/{owner}/{repo}/pulls/${prNumber}/reviews`,
        ]);
        if (reviewsResult.exitCode !== 0) {
            throw new Error(
                `getPrReview reviews fetch failed (exit ${reviewsResult.exitCode}): ${reviewsResult.stdout.slice(0, 500)}`,
            );
        }
        let reviews: Array<{ id: number; state: string; body: string }>;
        try {
            reviews = JSON.parse(reviewsResult.stdout);
        } catch {
            reviews = [];
        }
        // Latest non-PENDING review wins. APPROVED → approved,
        // CHANGES_REQUESTED → changes_needed, anything else → null.
        let verdict: ReviewVerdict | null = null;
        let body = "";
        for (let i = reviews.length - 1; i >= 0; i--) {
            const r = reviews[i];
            if (r.state === "PENDING") continue;
            body = r.body ?? "";
            if (r.state === "APPROVED") verdict = "approved";
            else if (r.state === "CHANGES_REQUESTED") verdict = "changes_needed";
            else verdict = null;
            break;
        }

        const commentsResult = await this.runWithRateLimitRetry([
            "gh",
            "api",
            `repos/{owner}/{repo}/pulls/${prNumber}/comments`,
            "--paginate",
        ]);
        let comments: ReviewComment[] = [];
        if (commentsResult.exitCode === 0) {
            try {
                const raw = JSON.parse(commentsResult.stdout) as Array<{
                    path?: string;
                    line?: number;
                    original_line?: number;
                    body?: string;
                }>;
                comments = raw.map((c) => ({
                    path: c.path,
                    line: c.line ?? c.original_line,
                    body: c.body ?? "",
                }));
            } catch {
                comments = [];
            }
        }

        return { verdict, body, comments };
    }

    async submitPrReview(
        prNumber: number,
        verdict: ReviewVerdict,
        body: string,
        comments: ReviewComment[],
    ): Promise<void> {
        const event = verdict === "approved" ? "APPROVE" : "REQUEST_CHANGES";
        // Inline comments require both path and line; anything missing those
        // is folded into the body so we never silently drop reviewer content.
        const inlineComments: Array<{ path: string; line: number; body: string }> = [];
        const orphanBodies: string[] = [];
        for (const c of comments) {
            if (c.path !== undefined && c.line !== undefined) {
                inlineComments.push({ path: c.path, line: c.line, body: c.body });
            } else {
                orphanBodies.push(c.body);
            }
        }
        const mergedBody = orphanBodies.length === 0
            ? body
            : [body, ...orphanBodies].filter((s) => s.length > 0).join("\n\n");

        const payload = JSON.stringify({
            event,
            body: mergedBody,
            comments: inlineComments,
        });

        const result = await this.runWithRateLimitRetry([
            "gh",
            "api",
            `repos/{owner}/{repo}/pulls/${prNumber}/reviews`,
            "-X",
            "POST",
            "-H",
            "Content-Type: application/json",
            "--input",
            "-",
        ], { stdin: payload });
        if (result.exitCode !== 0) {
            throw new Error(
                `submitPrReview failed (exit ${result.exitCode}): ${result.stdout.slice(0, 500)}`,
            );
        }
    }

    async openPr(args: OpenPrArgs): Promise<Pr> {
        // `draft` is only included when true so the JSON payload matches
        // the pre-POR-206 shape on the non-draft path. Keeps existing
        // tests and recorded fixtures stable.
        const payload = JSON.stringify({
            base: args.base,
            head: args.head,
            title: args.title,
            body: args.body,
            ...(args.draft ? { draft: true } : {}),
        });
        const result = await this.runWithRateLimitRetry([
            "gh",
            "api",
            "repos/{owner}/{repo}/pulls",
            "-X",
            "POST",
            "-H",
            "Content-Type: application/json",
            "--input",
            "-",
        ], { stdin: payload });
        if (result.exitCode !== 0) {
            throw new Error(
                `openPr failed (exit ${result.exitCode}): ${result.stdout.slice(0, 500)}`,
            );
        }
        let parsed: { number?: number; html_url?: string; head?: { ref?: string }; base?: { ref?: string }; title?: string; body?: string };
        try {
            parsed = JSON.parse(result.stdout);
        } catch {
            throw new Error(`openPr returned non-JSON response: ${result.stdout.slice(0, 500)}`);
        }
        if (typeof parsed.number !== "number") {
            throw new Error(`openPr response missing 'number': ${result.stdout.slice(0, 500)}`);
        }
        return {
            number: parsed.number,
            url: parsed.html_url,
            headRef: parsed.head?.ref,
            baseRef: parsed.base?.ref,
            title: parsed.title,
            body: parsed.body ?? "",
        };
    }

    async submitPrReviewComment(prNumber: number, body: string): Promise<void> {
        // event=COMMENT is the GitHub way to submit a review with no
        // verdict change. Same endpoint as `submitPrReview`, different
        // event name; kept distinct so the orchestrator-facing
        // `ReviewVerdict` stays a two-state value.
        const payload = JSON.stringify({ event: "COMMENT", body });
        const result = await this.runWithRateLimitRetry([
            "gh",
            "api",
            `repos/{owner}/{repo}/pulls/${prNumber}/reviews`,
            "-X",
            "POST",
            "-H",
            "Content-Type: application/json",
            "--input",
            "-",
        ], { stdin: payload });
        if (result.exitCode !== 0) {
            throw new Error(
                `submitPrReviewComment failed (exit ${result.exitCode}): ${result.stdout.slice(0, 500)}`,
            );
        }
    }

    async addPrComment(
        prNumber: number,
        body: string,
        opts: { path?: string; line?: number } = {},
    ): Promise<void> {
        if (opts.path !== undefined && opts.line !== undefined) {
            // Inline review comment. The pulls/{n}/comments endpoint
            // requires a commit_id; resolve it from the PR head SHA.
            const headSha = await this.resolvePrHeadSha(prNumber);
            if (headSha === null) {
                throw new Error(
                    `addPrComment: could not resolve head commit for PR #${prNumber} (needed for inline comment)`,
                );
            }
            const payload = JSON.stringify({
                body,
                commit_id: headSha,
                path: opts.path,
                line: opts.line,
                side: "RIGHT",
            });
            const result = await this.runWithRateLimitRetry([
                "gh",
                "api",
                `repos/{owner}/{repo}/pulls/${prNumber}/comments`,
                "-X",
                "POST",
                "-H",
                "Content-Type: application/json",
                "--input",
                "-",
            ], { stdin: payload });
            if (result.exitCode !== 0) {
                throw new Error(
                    `addPrComment failed (exit ${result.exitCode}): ${result.stdout.slice(0, 500)}`,
                );
            }
            return;
        }
        // Top-level conversation comment. GitHub models PR conversations as
        // issue comments, so the endpoint is issues/{n}/comments (PR
        // numbers and issue numbers share a namespace in the same repo).
        const payload = JSON.stringify({ body });
        const result = await this.runWithRateLimitRetry([
            "gh",
            "api",
            `repos/{owner}/{repo}/issues/${prNumber}/comments`,
            "-X",
            "POST",
            "-H",
            "Content-Type: application/json",
            "--input",
            "-",
        ], { stdin: payload });
        if (result.exitCode !== 0) {
            throw new Error(
                `addPrComment failed (exit ${result.exitCode}): ${result.stdout.slice(0, 500)}`,
            );
        }
    }

    async mergePr(prNumber: number, method: MergeMethod): Promise<void> {
        const payload = JSON.stringify({ merge_method: method });
        const result = await this.runWithRateLimitRetry([
            "gh",
            "api",
            `repos/{owner}/{repo}/pulls/${prNumber}/merge`,
            "-X",
            "PUT",
            "-H",
            "Content-Type: application/json",
            "--input",
            "-",
        ], { stdin: payload });
        if (result.exitCode !== 0) {
            throw new Error(
                `mergePr failed (exit ${result.exitCode}): ${result.stdout.slice(0, 500)}`,
            );
        }
    }

    /** Look up the head commit SHA for an inline-comment anchor. */
    private async resolvePrHeadSha(prNumber: number): Promise<string | null> {
        const result = await this.runWithRateLimitRetry([
            "gh",
            "api",
            `repos/{owner}/{repo}/pulls/${prNumber}`,
            "--jq",
            ".head.sha",
        ]);
        if (result.exitCode !== 0) return null;
        const sha = result.stdout.trim();
        return sha.length > 0 ? sha : null;
    }

    /**
     * Cached owner/repo lookup. `gh repo view` is one of the few gh
     * commands that does not accept a `--repo` flag substitution for the
     * search endpoint, so we resolve it once per provider instance.
     */
    private ownerRepoCache: string | null | undefined = undefined;
    private async resolveOwnerRepo(): Promise<string | null> {
        if (this.ownerRepoCache !== undefined) return this.ownerRepoCache;
        const result = await this.runWithRateLimitRetry([
            "gh",
            "repo",
            "view",
            "--json",
            "nameWithOwner",
            "--jq",
            ".nameWithOwner",
        ]);
        const value = result.exitCode === 0 ? result.stdout.trim() : "";
        this.ownerRepoCache = value.length > 0 ? value : null;
        return this.ownerRepoCache;
    }

    private async runWithRateLimitRetry(
        cmd: string[],
        opts: { stdin?: string } = {},
    ): Promise<{ exitCode: number; stdout: string }> {
        for (let attempt = 0; ; attempt++) {
            const result = await this.spawn(cmd, {
                cwd: this.cwd,
                stdin: opts.stdin,
            });
            if (result.exitCode === 0) return result;
            const rateLimited = /rate.?limit|secondary rate/i.test(result.stdout);
            if (!rateLimited || attempt >= RATE_LIMIT_BACKOFFS_MS.length) {
                return result;
            }
            await sleep(RATE_LIMIT_BACKOFFS_MS[attempt]);
        }
    }
}

function parsePr(stdout: string): Pr | null {
    const trimmed = stdout.trim();
    if (trimmed === "" || trimmed === "null") return null;
    try {
        const obj = JSON.parse(trimmed) as Partial<Pr> & { number?: number };
        if (typeof obj.number !== "number") return null;
        return {
            number: obj.number,
            headRef: obj.headRef,
            baseRef: obj.baseRef,
            title: obj.title,
            body: obj.body,
            url: obj.url,
        };
    } catch {
        return null;
    }
}

function sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

async function defaultSpawn(
    cmd: string[],
    opts: { cwd: string; stdin?: string },
): Promise<{ exitCode: number; stdout: string }> {
    if (opts.stdin === undefined) {
        return await spawnAndCapture(cmd, opts.cwd);
    }
    return await spawnWithStdinAndCapture(cmd, opts.cwd, opts.stdin);
}

async function spawnAndCapture(
    cmd: string[],
    cwd: string,
): Promise<{ exitCode: number; stdout: string }> {
    const proc = Bun.spawn(cmd, {
        cwd,
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
    });
    return await collectExit(proc);
}

async function spawnWithStdinAndCapture(
    cmd: string[],
    cwd: string,
    stdin: string,
): Promise<{ exitCode: number; stdout: string }> {
    const proc = Bun.spawn(cmd, {
        cwd,
        stdin: "pipe",
        stdout: "pipe",
        stderr: "pipe",
    });
    proc.stdin.write(stdin);
    await proc.stdin.end();
    return await collectExit(proc);
}

async function collectExit(
    proc: { stdout: ReadableStream; stderr: ReadableStream; exited: Promise<number> },
): Promise<{ exitCode: number; stdout: string }> {
    // Capture both streams — gh writes rate-limit errors to stderr, but the
    // retry check reads only stdout. Concatenating stderr into stdout keeps
    // the rate-limit heuristic visible regardless of which stream gh used.
    const [stdout, stderr] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
    ]);
    const exitCode = await proc.exited;
    return { exitCode, stdout: stdout + stderr };
}
