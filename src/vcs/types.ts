// VCS provider abstraction. dmn ships a GitHub implementation today; this
// interface lets future providers (GitLab, Gitea, Forgejo) plug in without
// changing the orchestrator. Methods are deliberately narrow — only what
// the orchestrator actually needs to drive its implement / review cycle.

export type Pr = {
    /** Numeric identifier (e.g. GitHub PR number, GitLab MR iid). */
    number: number;
    /** Branch / ref the PR proposes to merge from. */
    headRef?: string;
    /** Branch / ref the PR targets. */
    baseRef?: string;
    /** Human-readable title. */
    title?: string;
    /** PR body / description as rendered by the host. */
    body?: string;
    /** Web URL — useful for log lines and notifications. */
    url?: string;
};

/**
 * The decision encoded in a review. dmn intentionally collapses the host's
 * richer state machine (e.g. GitHub's pending / commented / dismissed) down
 * to the two states the orchestrator acts on.
 */
export type ReviewVerdict = "approved" | "changes_needed";

export type ReviewComment = {
    /** File path the comment is anchored to. Omit for top-level review comments. */
    path?: string;
    /** 1-based line number in the diff. Omit for top-level review comments. */
    line?: number;
    body: string;
};

export type PrReview = {
    /** Resolved verdict; null when the latest review is neither approval nor a change request. */
    verdict: ReviewVerdict | null;
    /** Body text of the review. */
    body: string;
    /** Inline comments attached to the review. */
    comments: ReviewComment[];
};

export type OpenPrArgs = {
    base: string;
    head: string;
    title: string;
    body: string;
    /** When true, open as a draft PR. Defaults to false. */
    draft?: boolean;
};

/** Strategy used when merging a PR via the host's REST merge endpoint. */
export type MergeMethod = "squash" | "rebase" | "merge";

export interface VcsProvider {
    /**
     * Look up an open PR by source branch. Returns null when no open PR
     * exists for that branch.
     */
    findPrForBranch(branch: string): Promise<Pr | null>;
    /**
     * Title-search fallback used when branch lookup fails (e.g. cross-fork
     * PRs where the head ref is `<fork>/branch`). Returns the most recent
     * open PR whose title contains `issueId`, or null.
     */
    findPrForIssueId(issueId: string): Promise<Pr | null>;
    /** Unified diff for the PR. */
    getPrDiff(prNumber: number): Promise<string>;
    /** Most recent review state for the PR (verdict + comments). */
    getPrReview(prNumber: number): Promise<PrReview>;
    /** Submit a review. */
    submitPrReview(
        prNumber: number,
        verdict: ReviewVerdict,
        body: string,
        comments: ReviewComment[],
    ): Promise<void>;
    /** Open a new PR. Returns the freshly created PR. */
    openPr(args: OpenPrArgs): Promise<Pr>;
    /**
     * Submit a comment-only review (event=COMMENT) — used by
     * `dmn pr review --comment "body"`. Distinct from `submitPrReview`
     * because the orchestrator's `ReviewVerdict` deliberately models only
     * the two states it acts on (approved / changes_needed); a COMMENT
     * event is neither.
     */
    submitPrReviewComment(prNumber: number, body: string): Promise<void>;
    /**
     * Add a single comment on the PR. With `path` and `line` set, posts
     * an inline review comment anchored to the diff; otherwise posts a
     * top-level conversation comment. Distinct from `submitPrReview` in
     * that no verdict is submitted.
     */
    addPrComment(
        prNumber: number,
        body: string,
        opts?: { path?: string; line?: number },
    ): Promise<void>;
    /**
     * Merge the PR using the requested strategy. Throws on rejection
     * (e.g. failing checks, branch protection); callers surface the
     * error message to the user.
     */
    mergePr(prNumber: number, method: MergeMethod): Promise<void>;
}

/**
 * Subprocess spawn signature used by provider implementations. Kept generic
 * so tests can inject fakes without touching real CLIs. `stdin` is optional
 * — providers pass it when piping JSON bodies into `gh api --input -`.
 */
export type Spawn = (
    cmd: string[],
    opts: { cwd: string; stdin?: string },
) => Promise<{ exitCode: number; stdout: string }>;
