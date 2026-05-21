// `dmn pr`, `dmn diff`, `dmn branch` — VCS subcommands surfaced as a
// thin layer on top of `VcsProvider`. The orchestrator already knows
// which branch belongs to which issue (the worktree), so showing "the
// diff for POR-N" or "the open PR for POR-N" is one command instead of
// a context-switch through Linear's GitHub integration.
//
// Resolution chain (issueId → branch → pr): every subcommand starts by
// fetching the canonical `Issue` from the tracker, derives the branch
// slug via `deriveSlug`, then asks the `VcsProvider` for the matching
// open PR — first by head ref, then by title-search fallback for cases
// where the head ref diverged (cross-fork PRs, manual renames). The
// `pr show`/`diff` reads are tolerant of "no PR yet"; `pr review`,
// `pr comment`, `pr merge`, and `pr open` (when a PR already exists)
// refuse to proceed and exit `EXIT_NOT_FOUND`.
//
// Exit code policy:
//   0  success
//   1  not found (issue, PR, or referenced object)
//   3  validation error (bad flag value, missing arg, malformed input)

import type { TrackerProvider } from "./tracker/types.ts";
import type {
    MergeMethod,
    Pr,
    PrReview,
    VcsProvider,
} from "./vcs/types.ts";
import { deriveSlug } from "./issue.ts";
import type { Issue } from "./tracker/types.ts";

export const EXIT_OK = 0;
export const EXIT_NOT_FOUND = 1;
export const EXIT_VALIDATION = 3;

/** Subprocess shape used by `dmn diff` when no PR exists yet — we shell
 *  out to `git diff` against the configured base branch. Injectable so
 *  tests don't have to fork real processes. */
export type PrSpawn = (
    cmd: string[],
    opts: { cwd: string },
) => Promise<{ exitCode: number; stdout: string }>;

export type PrIO = {
    out: (s: string) => void;
    err: (s: string) => void;
};

export type PrDeps = {
    tracker: TrackerProvider;
    vcs: VcsProvider;
    io: PrIO;
    /** Working directory for the `git diff` fallback in `dmn diff`. */
    cwd?: string;
    /** Override for the local-git fallback inside `dmn diff`. */
    spawn?: PrSpawn;
    /** Base branch used when opening a PR or running the local-git diff
     *  fallback. Defaults to `"main"`. */
    defaultBase?: string;
    /** Default merge strategy when `dmn pr merge` is called without an
     *  explicit `--squash|--rebase|--merge` flag. Defaults to `"squash"`
     *  matching the convention in CLAUDE.md. */
    defaultMergeMethod?: MergeMethod;
    /** Template applied to `dmn pr open` PR titles. `{{ID}}` is the
     *  issue identifier; the remainder of the template is dropped in
     *  favour of the issue's own title. Defaults to `"{{ID}}: <title>"`. */
    prTitleFormat?: string;
    /** Prefix prepended to `dmn pr open` PR bodies. `{{ID}}` is the
     *  issue identifier. Defaults to `"Closes {{ID}}"`. */
    prBodyPrefix?: string;
};

const PR_HELP_TEXT = `dmn pr — work with the open PR for an issue

Usage:
  dmn pr show <id> [--json]                        render PR metadata + review state
  dmn pr open <id> [--draft] [--base BRANCH]       open a PR from the issue's branch
                   [--title T] [--body B]
  dmn pr review <id> --approve | --request-changes submit a review verdict; with
                   | --comment "body" [--body B]   --comment, posts a no-verdict review
  dmn pr comment <id> "body" [--file path]         add a single comment on the PR;
                   [--line N]                      with --file/--line, inline on the diff
  dmn pr merge <id> [--squash|--rebase|--merge]    merge with the project's default strategy

Exit codes:
  0  success
  1  PR (or issue) not found
  3  validation error
`;

// ─────────── shared argv parser ───────────

type ParsedArgs = {
    positional: string[];
    flags: Map<string, string[]>;
    bools: Set<string>;
};

class ArgParseError extends Error {
    constructor(message: string) {
        super(message);
        this.name = "ArgParseError";
    }
}

function parseSubArgs(args: string[], booleanFlags: Set<string>): ParsedArgs {
    const positional: string[] = [];
    const flags = new Map<string, string[]>();
    const bools = new Set<string>();
    for (let i = 0; i < args.length; i++) {
        const a = args[i];
        if (!a.startsWith("--")) {
            positional.push(a);
            continue;
        }
        if (booleanFlags.has(a)) {
            bools.add(a);
            continue;
        }
        const eq = a.indexOf("=");
        if (eq >= 0) {
            const k = a.slice(0, eq);
            const v = a.slice(eq + 1);
            appendFlag(flags, k, v);
            continue;
        }
        const next = args[i + 1];
        if (next === undefined) {
            throw new ArgParseError(`flag ${a} requires a value`);
        }
        appendFlag(flags, a, next);
        i++;
    }
    return { positional, flags, bools };
}

function appendFlag(flags: Map<string, string[]>, k: string, v: string): void {
    const cur = flags.get(k);
    if (cur) cur.push(v);
    else flags.set(k, [v]);
}

function getFlagOnce(p: ParsedArgs, key: string): string | undefined {
    return p.flags.get(key)?.[0];
}

function tryParseSubArgs(
    args: string[],
    booleanFlags: Set<string>,
    io: PrIO,
): { ok: true; parsed: ParsedArgs } | { ok: false; code: number } {
    try {
        return { ok: true, parsed: parseSubArgs(args, booleanFlags) };
    } catch (e) {
        if (e instanceof ArgParseError) {
            io.err(`error: ${e.message}`);
            return { ok: false, code: EXIT_VALIDATION };
        }
        throw e;
    }
}

// ─────────── dispatch ───────────

export async function prCmd(args: string[], deps: PrDeps): Promise<number> {
    const [sub, ...rest] = args;
    if (!sub) {
        deps.io.err(PR_HELP_TEXT);
        return EXIT_VALIDATION;
    }
    if (sub === "--help" || sub === "-h" || sub === "help") {
        deps.io.out(PR_HELP_TEXT);
        return EXIT_OK;
    }
    switch (sub) {
        case "show":
            return prShow(rest, deps);
        case "open":
            return prOpen(rest, deps);
        case "review":
            return prReview(rest, deps);
        case "comment":
            return prComment(rest, deps);
        case "merge":
            return prMerge(rest, deps);
        default:
            deps.io.err(`error: unknown pr subcommand '${sub}'`);
            deps.io.err(PR_HELP_TEXT);
            return EXIT_VALIDATION;
    }
}

// ─────────── shared resolution helpers ───────────

/** Resolve an issue id to its canonical `Issue` record. Returns either the
 *  issue or an exit-code-bearing error result so the caller can pass it
 *  straight back to the CLI runtime. */
async function resolveIssue(
    id: string | undefined,
    deps: PrDeps,
    usage: string,
): Promise<{ ok: true; issue: Issue } | { ok: false; code: number }> {
    if (!id) {
        deps.io.err(`error: ${usage}`);
        return { ok: false, code: EXIT_VALIDATION };
    }
    try {
        const issue = await deps.tracker.getIssue(id);
        return { ok: true, issue };
    } catch (e) {
        deps.io.err(`error: ${(e as Error).message}`);
        return { ok: false, code: EXIT_NOT_FOUND };
    }
}

/** Resolve `issue → branch → open Pr` using the two-step lookup the
 *  VcsProvider exposes: by head ref first, falling back to title-search.
 *  Returns `null` for "no PR yet" (caller decides whether that's an
 *  error). The branch slug is returned separately so callers (e.g.
 *  `dmn diff`'s local-git fallback) can use it even when no PR exists. */
async function resolvePr(
    issue: Issue,
    vcs: VcsProvider,
): Promise<{ branch: string; pr: Pr | null }> {
    const branch = deriveSlug(issue);
    let pr: Pr | null = null;
    try {
        pr = await vcs.findPrForBranch(branch);
        if (pr === null) pr = await vcs.findPrForIssueId(issue.id);
    } catch {
        pr = null;
    }
    return { branch, pr };
}

// ─────────── pr show ───────────

async function prShow(args: string[], deps: PrDeps): Promise<number> {
    const r = tryParseSubArgs(args, new Set(["--json"]), deps.io);
    if (!r.ok) return r.code;
    const issueRes = await resolveIssue(
        r.parsed.positional[0],
        deps,
        "dmn pr show requires <id>",
    );
    if (!issueRes.ok) return issueRes.code;
    const { branch, pr } = await resolvePr(issueRes.issue, deps.vcs);
    if (pr === null) {
        deps.io.err(`error: no open PR found for ${issueRes.issue.id} (branch '${branch}')`);
        return EXIT_NOT_FOUND;
    }
    let review: PrReview;
    try {
        review = await deps.vcs.getPrReview(pr.number);
    } catch (e) {
        deps.io.err(`error: ${(e as Error).message}`);
        return EXIT_NOT_FOUND;
    }
    if (r.parsed.bools.has("--json")) {
        deps.io.out(
            JSON.stringify(
                {
                    issue_id: issueRes.issue.id,
                    branch,
                    pr,
                    review,
                },
                null,
                2,
            ),
        );
    } else {
        deps.io.out(renderPrShow(issueRes.issue.id, branch, pr, review));
    }
    return EXIT_OK;
}

function renderPrShow(
    issueId: string,
    branch: string,
    pr: Pr,
    review: PrReview,
): string {
    const lines: string[] = [];
    lines.push(`# ${issueId} — PR #${pr.number}${pr.title ? `: ${pr.title}` : ""}`);
    lines.push("");
    lines.push(`- url:       ${pr.url ?? "(none)"}`);
    lines.push(`- head:      ${pr.headRef ?? branch}`);
    lines.push(`- base:      ${pr.baseRef ?? "(unknown)"}`);
    lines.push(`- verdict:   ${review.verdict ?? "(no verdict)"}`);
    lines.push("");
    if (review.body) {
        lines.push("## Review body");
        lines.push("");
        lines.push(review.body);
        lines.push("");
    }
    if (review.comments.length > 0) {
        lines.push("## Inline comments");
        lines.push("");
        for (const c of review.comments) {
            const anchor = c.path
                ? `${c.path}${c.line !== undefined ? `:${c.line}` : ""}`
                : "(top-level)";
            lines.push(`- ${anchor}`);
            for (const line of c.body.split("\n")) lines.push(`  ${line}`);
        }
        lines.push("");
    }
    if (pr.body) {
        lines.push("## PR body");
        lines.push("");
        lines.push(pr.body);
    }
    return lines.join("\n");
}

// ─────────── pr open ───────────

async function prOpen(args: string[], deps: PrDeps): Promise<number> {
    const r = tryParseSubArgs(args, new Set(["--draft"]), deps.io);
    if (!r.ok) return r.code;
    const issueRes = await resolveIssue(
        r.parsed.positional[0],
        deps,
        "dmn pr open requires <id>",
    );
    if (!issueRes.ok) return issueRes.code;
    const { branch, pr } = await resolvePr(issueRes.issue, deps.vcs);
    if (pr !== null) {
        deps.io.err(
            `error: PR #${pr.number} is already open for ${issueRes.issue.id} (${pr.url ?? "no url"})`,
        );
        return EXIT_VALIDATION;
    }
    const base = getFlagOnce(r.parsed, "--base") ?? deps.defaultBase ?? "main";
    const title = getFlagOnce(r.parsed, "--title") ??
        renderPrTitle(deps.prTitleFormat, issueRes.issue);
    const body = getFlagOnce(r.parsed, "--body") ??
        renderPrBody(deps.prBodyPrefix, issueRes.issue);
    const draft = r.parsed.bools.has("--draft");
    let created: Pr;
    try {
        created = await deps.vcs.openPr({ base, head: branch, title, body, draft });
    } catch (e) {
        deps.io.err(`error: ${(e as Error).message}`);
        return EXIT_VALIDATION;
    }
    deps.io.out(
        `opened PR #${created.number}${created.url ? ` ${created.url}` : ""}`,
    );
    return EXIT_OK;
}

function renderPrTitle(format: string | undefined, issue: Issue): string {
    // Template intentionally narrow: `{{ID}}` and the trailing slot are
    // the only knobs. `<title>` is the literal placeholder used in
    // dmn.config.ts; substitute it with the issue title.
    const template = format ?? "{{ID}}: <title>";
    return template.replace(/\{\{ID\}\}/g, issue.id).replace(/<title>/g, issue.title);
}

function renderPrBody(prefix: string | undefined, issue: Issue): string {
    const rendered = (prefix ?? "Closes {{ID}}").replace(/\{\{ID\}\}/g, issue.id);
    return rendered;
}

// ─────────── pr review ───────────

async function prReview(args: string[], deps: PrDeps): Promise<number> {
    const r = tryParseSubArgs(
        args,
        new Set(["--approve", "--request-changes"]),
        deps.io,
    );
    if (!r.ok) return r.code;
    const parsed = r.parsed;
    const approve = parsed.bools.has("--approve");
    const requestChanges = parsed.bools.has("--request-changes");
    const comment = getFlagOnce(parsed, "--comment");
    const verdictCount = (approve ? 1 : 0) +
        (requestChanges ? 1 : 0) +
        (comment !== undefined ? 1 : 0);
    if (verdictCount === 0) {
        deps.io.err(
            "error: dmn pr review requires one of --approve, --request-changes, or --comment \"body\"",
        );
        return EXIT_VALIDATION;
    }
    if (verdictCount > 1) {
        deps.io.err(
            "error: --approve, --request-changes, and --comment are mutually exclusive",
        );
        return EXIT_VALIDATION;
    }

    const issueRes = await resolveIssue(
        parsed.positional[0],
        deps,
        "dmn pr review requires <id>",
    );
    if (!issueRes.ok) return issueRes.code;
    const { branch, pr } = await resolvePr(issueRes.issue, deps.vcs);
    if (pr === null) {
        deps.io.err(`error: no open PR found for ${issueRes.issue.id} (branch '${branch}')`);
        return EXIT_NOT_FOUND;
    }
    const body = getFlagOnce(parsed, "--body") ?? "";
    try {
        if (comment !== undefined) {
            await deps.vcs.submitPrReviewComment(pr.number, comment);
        } else if (approve) {
            await deps.vcs.submitPrReview(pr.number, "approved", body, []);
        } else {
            await deps.vcs.submitPrReview(pr.number, "changes_needed", body, []);
        }
    } catch (e) {
        deps.io.err(`error: ${(e as Error).message}`);
        return EXIT_VALIDATION;
    }
    const verdictLabel = approve
        ? "approve"
        : requestChanges
        ? "request-changes"
        : "comment";
    deps.io.out(`submitted ${verdictLabel} review on PR #${pr.number}`);
    return EXIT_OK;
}

// ─────────── pr comment ───────────

async function prComment(args: string[], deps: PrDeps): Promise<number> {
    const r = tryParseSubArgs(args, new Set(), deps.io);
    if (!r.ok) return r.code;
    const parsed = r.parsed;
    const id = parsed.positional[0];
    const body = parsed.positional.slice(1).join(" ");
    if (!id || !body) {
        deps.io.err(`error: dmn pr comment requires <id> <body>`);
        return EXIT_VALIDATION;
    }
    const filePath = getFlagOnce(parsed, "--file");
    const lineStr = getFlagOnce(parsed, "--line");
    if ((filePath === undefined) !== (lineStr === undefined)) {
        deps.io.err(
            "error: --file and --line must be provided together for an inline comment",
        );
        return EXIT_VALIDATION;
    }
    let line: number | undefined;
    if (lineStr !== undefined) {
        const parsedLine = Number.parseInt(lineStr, 10);
        if (!Number.isFinite(parsedLine) || parsedLine <= 0) {
            deps.io.err(`error: --line must be a positive integer (got ${JSON.stringify(lineStr)})`);
            return EXIT_VALIDATION;
        }
        line = parsedLine;
    }
    const issueRes = await resolveIssue(
        id,
        deps,
        "dmn pr comment requires <id> <body>",
    );
    if (!issueRes.ok) return issueRes.code;
    const { branch, pr } = await resolvePr(issueRes.issue, deps.vcs);
    if (pr === null) {
        deps.io.err(`error: no open PR found for ${issueRes.issue.id} (branch '${branch}')`);
        return EXIT_NOT_FOUND;
    }
    try {
        await deps.vcs.addPrComment(pr.number, body, {
            path: filePath,
            line,
        });
    } catch (e) {
        deps.io.err(`error: ${(e as Error).message}`);
        return EXIT_VALIDATION;
    }
    const where = filePath !== undefined
        ? ` (${filePath}:${line})`
        : "";
    deps.io.out(`comment posted on PR #${pr.number}${where}`);
    return EXIT_OK;
}

// ─────────── pr merge ───────────

async function prMerge(args: string[], deps: PrDeps): Promise<number> {
    const r = tryParseSubArgs(
        args,
        new Set(["--squash", "--rebase", "--merge"]),
        deps.io,
    );
    if (!r.ok) return r.code;
    const parsed = r.parsed;
    const methods: MergeMethod[] = [];
    if (parsed.bools.has("--squash")) methods.push("squash");
    if (parsed.bools.has("--rebase")) methods.push("rebase");
    if (parsed.bools.has("--merge")) methods.push("merge");
    if (methods.length > 1) {
        deps.io.err("error: --squash, --rebase, and --merge are mutually exclusive");
        return EXIT_VALIDATION;
    }
    const method: MergeMethod = methods[0] ?? deps.defaultMergeMethod ?? "squash";

    const issueRes = await resolveIssue(
        parsed.positional[0],
        deps,
        "dmn pr merge requires <id>",
    );
    if (!issueRes.ok) return issueRes.code;
    const { branch, pr } = await resolvePr(issueRes.issue, deps.vcs);
    if (pr === null) {
        deps.io.err(`error: no open PR found for ${issueRes.issue.id} (branch '${branch}')`);
        return EXIT_NOT_FOUND;
    }
    try {
        await deps.vcs.mergePr(pr.number, method);
    } catch (e) {
        deps.io.err(`error: ${(e as Error).message}`);
        return EXIT_VALIDATION;
    }
    deps.io.out(`merged PR #${pr.number} (${method})`);
    return EXIT_OK;
}

// ─────────── diff ───────────

export async function diffCmd(args: string[], deps: PrDeps): Promise<number> {
    const r = tryParseSubArgs(args, new Set(["--json"]), deps.io);
    if (!r.ok) return r.code;
    const parsed = r.parsed;
    if (parsed.positional[0] === undefined) {
        deps.io.err("error: dmn diff requires <id>");
        return EXIT_VALIDATION;
    }
    const issueRes = await resolveIssue(
        parsed.positional[0],
        deps,
        "dmn diff requires <id>",
    );
    if (!issueRes.ok) return issueRes.code;
    const { branch, pr } = await resolvePr(issueRes.issue, deps.vcs);
    let diff: string;
    let source: "pr" | "git";
    if (pr !== null) {
        try {
            diff = await deps.vcs.getPrDiff(pr.number);
        } catch (e) {
            deps.io.err(`error: ${(e as Error).message}`);
            return EXIT_NOT_FOUND;
        }
        source = "pr";
    } else {
        // No PR yet — fall back to `git diff <base>...<branch>`. The triple-
        // dot form (vs `..`) shows changes on the issue branch since it
        // diverged from base, matching what GitHub renders for a PR.
        const base = deps.defaultBase ?? "main";
        const spawn = deps.spawn;
        if (!spawn) {
            deps.io.err(
                `error: no PR found for ${issueRes.issue.id} and no spawn function configured to fall back on local git diff`,
            );
            return EXIT_NOT_FOUND;
        }
        const cwd = deps.cwd ?? process.cwd();
        const result = await spawn(
            ["git", "diff", `${base}...${branch}`],
            { cwd },
        );
        if (result.exitCode !== 0) {
            deps.io.err(
                `error: git diff ${base}...${branch} failed (exit ${result.exitCode}): ${result.stdout.slice(0, 500)}`,
            );
            return EXIT_NOT_FOUND;
        }
        diff = result.stdout;
        source = "git";
    }
    if (parsed.bools.has("--json")) {
        deps.io.out(
            JSON.stringify(
                {
                    issue_id: issueRes.issue.id,
                    branch,
                    pr_number: pr?.number ?? null,
                    source,
                    diff,
                },
                null,
                2,
            ),
        );
    } else {
        deps.io.out(diff);
    }
    return EXIT_OK;
}

// ─────────── branch ───────────

export async function branchCmd(args: string[], deps: PrDeps): Promise<number> {
    const r = tryParseSubArgs(args, new Set(["--json"]), deps.io);
    if (!r.ok) return r.code;
    const parsed = r.parsed;
    const issueRes = await resolveIssue(
        parsed.positional[0],
        deps,
        "dmn branch requires <id>",
    );
    if (!issueRes.ok) return issueRes.code;
    const branch = deriveSlug(issueRes.issue);
    if (parsed.bools.has("--json")) {
        deps.io.out(
            JSON.stringify(
                { issue_id: issueRes.issue.id, branch },
                null,
                2,
            ),
        );
    } else {
        deps.io.out(branch);
    }
    return EXIT_OK;
}
