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
};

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
