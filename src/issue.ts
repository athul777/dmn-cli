// `dmn issue` subcommands. The universal CLI fallback over the
// `TrackerProvider` seam: humans run these from a shell, AI agents that
// cannot yet speak MCP pipe `--json` outputs through `jq`. All commands
// route through the canonical provider interface — the local file-backed
// tracker and Linear share one implementation here.
//
// Exit code policy (documented in POR-203):
//   0  success
//   1  not found (issue id, project, …)
//   2  invalid status transition (workflow refused the move)
//   3  validation error (bad flag value, malformed template, missing arg)
//
// The CLI wrapper in `cli.ts` instantiates the tracker via `loadTracker()`
// and forwards `process.argv.slice(3)` here; this module is otherwise
// dependency-free at the I/O boundary so tests can exercise every code
// path against a `LocalTrackerProvider` backed by a tmpdir.

import { promises as fs } from "node:fs";
import { spawnSync } from "node:child_process";
import * as os from "node:os";
import * as path from "node:path";
import type {
    CanonicalStatus,
    CreateIssueInput,
    Issue,
    TrackerProvider,
    UpdateIssuePatch,
} from "./tracker/types.ts";
import type { Pr, VcsProvider } from "./vcs/types.ts";

export const EXIT_OK = 0;
export const EXIT_NOT_FOUND = 1;
export const EXIT_INVALID_TRANSITION = 2;
export const EXIT_VALIDATION = 3;

const CANONICAL_STATUSES: readonly CanonicalStatus[] = [
    "queued",
    "in_progress",
    "in_review",
    "done",
    "needs_human",
    "canceled",
];

function isCanonicalStatus(s: string): s is CanonicalStatus {
    return (CANONICAL_STATUSES as readonly string[]).includes(s);
}

/** Editor invocation seam. Default opens `$EDITOR` on a temp file; tests
 *  inject a deterministic fake that returns the post-edit content
 *  synchronously. */
export type EditorFn = (template: string) => Promise<string>;

export type IssueIO = {
    out: (s: string) => void;
    err: (s: string) => void;
    /** Editor function used by `new`/`edit`. Defaults to `$EDITOR` on a tempfile. */
    edit?: EditorFn;
    /** Optional VCS provider used by `show` to surface the open PR
     *  number. Omitted in tests that don't exercise the PR-lookup path. */
    vcs?: VcsProvider;
    /** Identity for `--assignee me`. Defaults to env-derived. */
    me?: string;
};

const HELP_TEXT = `dmn issue — manage issues from the shell

Usage:
  dmn issue new                                            open $EDITOR on a frontmatter template
  dmn issue list [--status X] [--project Y] [--label Z]    list issues, optionally filtered
                  [--assignee A] [--json]
  dmn issue show <id> [--json]                             render an issue (markdown + computed fields)
  dmn issue edit <id>                                      reopen issue in $EDITOR; updateIssue on close
  dmn issue update <id> [--status X] [--label +foo]        non-interactive partial update
                        [--label -bar] [--title T]
                        [--description D] [--assignee A]
                        [--milestone M]
  dmn issue transition <id> <canonical-status>             alias: update --status <canonical>
  dmn issue comment <id> <body>                            post a comment on the issue

Filters:
  --status     queued | in_progress | in_review | done | needs_human | canceled
  --assignee   user identifier; pass "me" to resolve from $DMN_USER / $USER

Labels in update:
  +foo  add label 'foo'
  -bar  remove label 'bar'
  foo   (no prefix) same as +foo

Exit codes:
  0  success
  1  issue (or referenced object) not found
  2  invalid status transition (workflow rejected the move)
  3  validation error (bad flag value, malformed template, missing arg)
`;

export async function issueCmd(
    args: string[],
    tracker: TrackerProvider,
    io: IssueIO,
): Promise<number> {
    const [sub, ...rest] = args;
    if (!sub) {
        io.err(HELP_TEXT);
        return EXIT_VALIDATION;
    }
    if (sub === "--help" || sub === "-h" || sub === "help") {
        io.out(HELP_TEXT);
        return EXIT_OK;
    }
    switch (sub) {
        case "new":
            return issueNew(rest, tracker, io);
        case "list":
            return issueList(rest, tracker, io);
        case "show":
            return issueShow(rest, tracker, io);
        case "edit":
            return issueEdit(rest, tracker, io);
        case "update":
            return issueUpdate(rest, tracker, io);
        case "transition":
            return issueTransition(rest, tracker, io);
        case "comment":
            return issueComment(rest, tracker, io);
        default:
            io.err(`error: unknown issue subcommand '${sub}'`);
            io.err(HELP_TEXT);
            return EXIT_VALIDATION;
    }
}

// ─────────── argv parsing ───────────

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

/** Lightweight argv parser scoped to the `issue` subcommand. Supports
 *  `--key value`, `--key=value`, and `--bool` (when listed in
 *  `booleanFlags`). Repeated `--key` values accumulate into an array so
 *  `dmn issue update <id> --label +foo --label -bar` round-trips both
 *  ops. The shared `parseArgv` in `cli.ts` can't do this — it discards
 *  flag values entirely. A non-boolean flag with no following value
 *  raises `ArgParseError` rather than silently no-op'ing — otherwise
 *  `dmn issue update TEST-1 --status` would land in `bools`, vanish from
 *  `getFlagOnce`, and the command would print `updated TEST-1` with no
 *  change applied. */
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
            appendFlag(flags, a.slice(0, eq), a.slice(eq + 1));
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

/** Wrap `parseSubArgs` with the standard error-to-exit-code translation
 *  every subcommand needs. Returns either the parsed args or an exit
 *  code; subcommands branch on the discriminant and return immediately
 *  on the error path. */
function tryParseSubArgs(
    args: string[],
    booleanFlags: Set<string>,
    io: IssueIO,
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

function appendFlag(flags: Map<string, string[]>, k: string, v: string): void {
    const cur = flags.get(k);
    if (cur) cur.push(v);
    else flags.set(k, [v]);
}

function getFlagOnce(p: ParsedArgs, key: string): string | undefined {
    return p.flags.get(key)?.[0];
}

function getFlagAll(p: ParsedArgs, key: string): string[] {
    return p.flags.get(key) ?? [];
}

// ─────────── subcommands ───────────

async function issueNew(
    args: string[],
    tracker: TrackerProvider,
    io: IssueIO,
): Promise<number> {
    const r = tryParseSubArgs(args, new Set(["--json"]), io);
    if (!r.ok) return r.code;
    const parsed = r.parsed;
    const editFn = io.edit ?? defaultEditor;
    let edited: string;
    try {
        edited = await editFn(NEW_TEMPLATE);
    } catch (e) {
        io.err(`error: editor failed: ${(e as Error).message}`);
        return EXIT_VALIDATION;
    }
    let template: ParsedTemplate;
    try {
        template = parseTemplate(edited);
    } catch (e) {
        io.err(`error: invalid issue template: ${(e as Error).message}`);
        return EXIT_VALIDATION;
    }
    if (!template.title) {
        io.err("error: title is required");
        return EXIT_VALIDATION;
    }
    const input: CreateIssueInput = { title: template.title };
    if (template.description) input.description = template.description;
    if (template.status) input.status = template.status;
    if (template.labels) input.labels = template.labels;
    if (template.assignee !== undefined) input.assignee = template.assignee;
    if (template.project !== undefined) input.project = template.project;
    if (template.milestone !== undefined) input.milestone = template.milestone;
    if (template.blockers) input.blockers = template.blockers;

    let created: Issue;
    try {
        created = await tracker.createIssue(input);
    } catch (e) {
        io.err(`error: ${(e as Error).message}`);
        return EXIT_VALIDATION;
    }
    if (parsed.bools.has("--json")) {
        io.out(JSON.stringify(created, null, 2));
    } else {
        io.out(`created ${created.id}: ${created.title}`);
    }
    return EXIT_OK;
}

async function issueList(
    args: string[],
    tracker: TrackerProvider,
    io: IssueIO,
): Promise<number> {
    const r = tryParseSubArgs(args, new Set(["--json"]), io);
    if (!r.ok) return r.code;
    const parsed = r.parsed;
    const statusFilter = getFlagOnce(parsed, "--status");
    if (statusFilter !== undefined && !isCanonicalStatus(statusFilter)) {
        io.err(
            `error: --status must be one of ${CANONICAL_STATUSES.join(" | ")}`,
        );
        return EXIT_VALIDATION;
    }
    const projectFilter = getFlagOnce(parsed, "--project");
    const labelFilter = getFlagOnce(parsed, "--label");
    const assigneeFilterRaw = getFlagOnce(parsed, "--assignee");
    const json = parsed.bools.has("--json");

    let issues: Issue[];
    try {
        if (projectFilter !== undefined) {
            issues = await tracker.listProjectIssues(projectFilter);
        } else if (typeof tracker.listAllIssues === "function") {
            issues = await tracker.listAllIssues();
        } else {
            io.err(
                `error: --project is required for the '${tracker.type}' tracker; ` +
                    `cross-project listing is only supported by trackers that ` +
                    `implement listAllIssues().`,
            );
            return EXIT_VALIDATION;
        }
    } catch (e) {
        io.err(`error: ${(e as Error).message}`);
        return EXIT_NOT_FOUND;
    }

    let filtered = issues;
    if (statusFilter !== undefined) {
        filtered = filtered.filter((i) => i.status === statusFilter);
    }
    if (labelFilter !== undefined) {
        filtered = filtered.filter((i) => i.labels.includes(labelFilter));
    }
    if (assigneeFilterRaw !== undefined) {
        const target = assigneeFilterRaw === "me"
            ? io.me ?? resolveMeIdentity()
            : assigneeFilterRaw;
        if (assigneeFilterRaw === "me" && !target) {
            io.err(
                "error: --assignee me requires $DMN_USER, $USER, or io.me to be set",
            );
            return EXIT_VALIDATION;
        }
        filtered = filtered.filter((i) => i.assignee === target);
    }

    if (json) {
        io.out(JSON.stringify(filtered, null, 2));
    } else {
        renderIssueTable(filtered, io);
    }
    return EXIT_OK;
}

async function issueShow(
    args: string[],
    tracker: TrackerProvider,
    io: IssueIO,
): Promise<number> {
    const r = tryParseSubArgs(args, new Set(["--json"]), io);
    if (!r.ok) return r.code;
    const parsed = r.parsed;
    const id = parsed.positional[0];
    if (!id) {
        io.err("error: dmn issue show requires <id>");
        return EXIT_VALIDATION;
    }
    let issue: Issue;
    try {
        issue = await tracker.getIssue(id);
    } catch (e) {
        io.err(`error: ${(e as Error).message}`);
        return EXIT_NOT_FOUND;
    }
    const branch = deriveSlug(issue);
    let pr: Pr | null = null;
    if (io.vcs) {
        try {
            pr = await io.vcs.findPrForBranch(branch);
            if (pr === null) pr = await io.vcs.findPrForIssueId(issue.id);
        } catch {
            pr = null;
        }
    }
    if (parsed.bools.has("--json")) {
        io.out(
            JSON.stringify(
                { ...issue, branch, pr_number: pr?.number ?? null },
                null,
                2,
            ),
        );
    } else {
        io.out(renderIssueShow(issue, branch, pr?.number ?? null));
    }
    return EXIT_OK;
}

async function issueEdit(
    args: string[],
    tracker: TrackerProvider,
    io: IssueIO,
): Promise<number> {
    const r = tryParseSubArgs(args, new Set(), io);
    if (!r.ok) return r.code;
    const parsed = r.parsed;
    const id = parsed.positional[0];
    if (!id) {
        io.err("error: dmn issue edit requires <id>");
        return EXIT_VALIDATION;
    }
    let issue: Issue;
    try {
        issue = await tracker.getIssue(id);
    } catch (e) {
        io.err(`error: ${(e as Error).message}`);
        return EXIT_NOT_FOUND;
    }
    const editFn = io.edit ?? defaultEditor;
    let edited: string;
    try {
        edited = await editFn(renderTemplateForEdit(issue));
    } catch (e) {
        io.err(`error: editor failed: ${(e as Error).message}`);
        return EXIT_VALIDATION;
    }
    let template: ParsedTemplate;
    try {
        template = parseTemplate(edited);
    } catch (e) {
        io.err(`error: invalid issue template: ${(e as Error).message}`);
        return EXIT_VALIDATION;
    }

    // Apply each delta field through the canonical interface. Labels and
    // blockers go through addLabel/removeLabel/setBlockers so providers
    // that store them as typed edges (Linear native blockers, local
    // depends_on) don't get clobbered through the generic body path.
    if (template.labels !== undefined) {
        const before = new Set(issue.labels);
        const after = new Set(template.labels);
        for (const l of after) {
            if (!before.has(l)) await tracker.addLabel(id, l);
        }
        for (const l of before) {
            if (!after.has(l)) await tracker.removeLabel(id, l);
        }
    }
    if (
        template.blockers !== undefined &&
        typeof tracker.setBlockers === "function"
    ) {
        await tracker.setBlockers(id, template.blockers);
    }

    if (template.status !== undefined && template.status !== issue.status) {
        try {
            await tracker.transitionStatus(id, template.status);
        } catch (e) {
            return reportTransitionError(e as Error, io);
        }
    }
    const patch: UpdateIssuePatch = {};
    if (template.title !== undefined && template.title !== issue.title) {
        patch.title = template.title;
    }
    if (
        template.description !== undefined &&
        template.description !== issue.description
    ) {
        patch.description = template.description;
    }
    if (
        template.assignee !== undefined &&
        template.assignee !== issue.assignee
    ) {
        patch.assignee = template.assignee;
    }
    if (
        template.milestone !== undefined &&
        template.milestone !== issue.milestone
    ) {
        patch.milestone = template.milestone;
    }
    if (Object.keys(patch).length > 0) {
        try {
            await tracker.updateIssue(id, patch);
        } catch (e) {
            io.err(`error: ${(e as Error).message}`);
            return EXIT_VALIDATION;
        }
    }
    io.out(`updated ${id}`);
    return EXIT_OK;
}

async function issueUpdate(
    args: string[],
    tracker: TrackerProvider,
    io: IssueIO,
): Promise<number> {
    const r = tryParseSubArgs(args, new Set(), io);
    if (!r.ok) return r.code;
    const parsed = r.parsed;
    const id = parsed.positional[0];
    if (!id) {
        io.err("error: dmn issue update requires <id>");
        return EXIT_VALIDATION;
    }
    const status = getFlagOnce(parsed, "--status");
    if (status !== undefined && !isCanonicalStatus(status)) {
        io.err(
            `error: --status must be one of ${CANONICAL_STATUSES.join(" | ")}`,
        );
        return EXIT_VALIDATION;
    }
    try {
        await tracker.getIssue(id);
    } catch (e) {
        io.err(`error: ${(e as Error).message}`);
        return EXIT_NOT_FOUND;
    }

    for (const op of getFlagAll(parsed, "--label")) {
        const isRemove = op.startsWith("-");
        const isAdd = op.startsWith("+");
        const name = isRemove || isAdd ? op.slice(1) : op;
        if (name === "") {
            io.err(`error: empty label name in --label '${op}'`);
            return EXIT_VALIDATION;
        }
        if (isRemove) await tracker.removeLabel(id, name);
        else await tracker.addLabel(id, name);
    }

    if (status !== undefined) {
        try {
            await tracker.transitionStatus(id, status);
        } catch (e) {
            return reportTransitionError(e as Error, io);
        }
    }

    const patch: UpdateIssuePatch = {};
    const title = getFlagOnce(parsed, "--title");
    if (title !== undefined) patch.title = title;
    const description = getFlagOnce(parsed, "--description");
    if (description !== undefined) patch.description = description;
    const assignee = getFlagOnce(parsed, "--assignee");
    if (assignee !== undefined) patch.assignee = assignee === "" ? null : assignee;
    const milestone = getFlagOnce(parsed, "--milestone");
    if (milestone !== undefined) {
        patch.milestone = milestone === "" ? null : milestone;
    }
    if (Object.keys(patch).length > 0) {
        try {
            await tracker.updateIssue(id, patch);
        } catch (e) {
            io.err(`error: ${(e as Error).message}`);
            return EXIT_VALIDATION;
        }
    }
    io.out(`updated ${id}`);
    return EXIT_OK;
}

async function issueTransition(
    args: string[],
    tracker: TrackerProvider,
    io: IssueIO,
): Promise<number> {
    const r = tryParseSubArgs(args, new Set(), io);
    if (!r.ok) return r.code;
    const parsed = r.parsed;
    const id = parsed.positional[0];
    const target = parsed.positional[1];
    if (!id || !target) {
        io.err("error: dmn issue transition requires <id> <canonical-status>");
        return EXIT_VALIDATION;
    }
    if (!isCanonicalStatus(target)) {
        io.err(
            `error: status must be one of ${CANONICAL_STATUSES.join(" | ")}`,
        );
        return EXIT_VALIDATION;
    }
    try {
        await tracker.getIssue(id);
    } catch (e) {
        io.err(`error: ${(e as Error).message}`);
        return EXIT_NOT_FOUND;
    }
    try {
        await tracker.transitionStatus(id, target);
    } catch (e) {
        return reportTransitionError(e as Error, io);
    }
    io.out(`transitioned ${id} → ${target}`);
    return EXIT_OK;
}

async function issueComment(
    args: string[],
    tracker: TrackerProvider,
    io: IssueIO,
): Promise<number> {
    const r = tryParseSubArgs(args, new Set(), io);
    if (!r.ok) return r.code;
    const parsed = r.parsed;
    const id = parsed.positional[0];
    if (!id) {
        io.err("error: dmn issue comment requires <id> <body>");
        return EXIT_VALIDATION;
    }
    const body = parsed.positional.slice(1).join(" ");
    if (!body) {
        io.err("error: dmn issue comment requires a non-empty <body>");
        return EXIT_VALIDATION;
    }
    try {
        await tracker.getIssue(id);
    } catch (e) {
        io.err(`error: ${(e as Error).message}`);
        return EXIT_NOT_FOUND;
    }
    try {
        await tracker.postComment(id, body);
    } catch (e) {
        io.err(`error: ${(e as Error).message}`);
        return EXIT_VALIDATION;
    }
    io.out(`comment posted on ${id}`);
    return EXIT_OK;
}

// ─────────── helpers ───────────

function reportTransitionError(e: Error, io: IssueIO): number {
    const msg = e.message;
    io.err(`error: ${msg}`);
    if (/illegal status transition|invalid transition|workflow allows/i.test(msg)) {
        return EXIT_INVALID_TRANSITION;
    }
    return EXIT_VALIDATION;
}

function renderIssueTable(issues: Issue[], io: IssueIO): void {
    if (issues.length === 0) {
        io.out("(no issues)");
        return;
    }
    const idWidth = Math.max(2, ...issues.map((i) => i.id.length));
    const statusWidth = Math.max(
        6,
        ...issues.map((i) => i.status.length),
    );
    io.out(
        `${"ID".padEnd(idWidth)}  ${"STATUS".padEnd(statusWidth)}  TITLE`,
    );
    for (const i of issues) {
        io.out(
            `${i.id.padEnd(idWidth)}  ${i.status.padEnd(statusWidth)}  ${i.title}`,
        );
    }
}

function renderIssueShow(
    issue: Issue,
    branch: string,
    pr: number | null,
): string {
    const lines: string[] = [];
    lines.push(`# ${issue.id} — ${issue.title}`);
    lines.push("");
    lines.push(`- status:    ${issue.status}`);
    lines.push(`- assignee:  ${issue.assignee ?? "(unassigned)"}`);
    lines.push(`- project:   ${issue.project ?? "(none)"}`);
    lines.push(`- milestone: ${issue.milestone ?? "(none)"}`);
    lines.push(`- labels:    [${issue.labels.join(", ")}]`);
    lines.push(`- blockers:  [${issue.blockers.join(", ")}]`);
    lines.push(`- branch:    ${branch}`);
    lines.push(`- pr:        ${pr !== null ? `#${pr}` : "(none)"}`);
    lines.push(`- created:   ${issue.createdAt}`);
    lines.push(`- updated:   ${issue.updatedAt}`);
    if (issue.completedAt) lines.push(`- completed: ${issue.completedAt}`);
    if (issue.canceledAt) lines.push(`- canceled:  ${issue.canceledAt}`);
    lines.push("");
    lines.push("---");
    lines.push("");
    lines.push(issue.description || "(no description)");
    return lines.join("\n");
}

/** Canonical issue→branch slug shared by `issue show`, `pr`, `diff`, and
 *  `branch`. Exported so sibling CLI modules don't fork a third copy of
 *  the same logic. The one in `cli.ts` predates POR-203 and is left in
 *  place by design — the cli runtime never imports back from `issue.ts`
 *  to keep the dependency graph one-way. */
export function deriveSlug(issue: Issue): string {
    const titleSlug = issue.title
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "-")
        .replace(/^-+|-+$/g, "")
        .split("-")
        .slice(0, 6)
        .join("-");
    return `${issue.id.toLowerCase()}-${titleSlug}`;
}

function resolveMeIdentity(): string | undefined {
    return process.env.DMN_USER ?? process.env.USER ?? process.env.LOGNAME;
}

// ─────────── template ↔ struct ───────────

type ParsedTemplate = {
    title?: string;
    description?: string;
    status?: CanonicalStatus;
    labels?: string[];
    assignee?: string | null;
    project?: string | null;
    milestone?: string | null;
    blockers?: string[];
};

const NEW_TEMPLATE = `---
title:
status: queued
labels: []
assignee:
project:
milestone:
blockers: []
---
# Description

Replace this paragraph with the issue body in Markdown. Lines above the
second '---' are the frontmatter; the body follows. Save and quit to
create the issue. Empty out the file to abort.
`;

function renderTemplateForEdit(issue: Issue): string {
    const lines = [
        "---",
        `title: ${issue.title}`,
        `status: ${issue.status}`,
        `labels: [${issue.labels.join(", ")}]`,
        `assignee: ${issue.assignee ?? ""}`,
        `project: ${issue.project ?? ""}`,
        `milestone: ${issue.milestone ?? ""}`,
        `blockers: [${issue.blockers.join(", ")}]`,
        "---",
    ];
    return `${lines.join("\n")}\n${issue.description}\n`;
}

/** Parse a CLI issue template (YAML-lite frontmatter + markdown body).
 *  Intentionally narrow — accepts only the keys this CLI emits, with
 *  string scalars, comma-separated `[a, b]` lists, and the rest of the
 *  file as the body. The local-tracker schema parser/serializer is the
 *  authority for issue files on disk; this is only for the editor
 *  template the CLI hands the user. */
function parseTemplate(text: string): ParsedTemplate {
    const stripped = text.replace(/^﻿/, "");
    const lines = stripped.split("\n");
    let i = 0;
    while (i < lines.length && lines[i].trim() === "") i++;
    if (lines[i] !== "---") {
        throw new Error("template missing opening '---' line");
    }
    i++;
    const fields: Record<string, string> = {};
    let closed = false;
    while (i < lines.length) {
        if (lines[i] === "---") {
            closed = true;
            i++;
            break;
        }
        const line = lines[i];
        i++;
        const trimmed = line.trim();
        if (trimmed === "" || trimmed.startsWith("#")) continue;
        const eq = line.indexOf(":");
        if (eq < 0) {
            throw new Error(`invalid frontmatter line: ${line}`);
        }
        const key = line.slice(0, eq).trim();
        const value = line.slice(eq + 1).trim();
        fields[key] = value;
    }
    if (!closed) {
        throw new Error("template missing closing '---' line");
    }
    const body = lines.slice(i).join("\n").trim();

    const out: ParsedTemplate = {};
    if (fields.title !== undefined && fields.title !== "") {
        out.title = fields.title;
    }
    if (body !== "") out.description = body;
    if (fields.status !== undefined && fields.status !== "") {
        if (!isCanonicalStatus(fields.status)) {
            throw new Error(`invalid status: ${fields.status}`);
        }
        out.status = fields.status;
    }
    if (fields.labels !== undefined) out.labels = parseListField(fields.labels);
    if (fields.assignee !== undefined) {
        out.assignee = fields.assignee === "" ? null : fields.assignee;
    }
    if (fields.project !== undefined) {
        out.project = fields.project === "" ? null : fields.project;
    }
    if (fields.milestone !== undefined) {
        out.milestone = fields.milestone === "" ? null : fields.milestone;
    }
    if (fields.blockers !== undefined) {
        out.blockers = parseListField(fields.blockers);
    }
    return out;
}

function parseListField(raw: string): string[] {
    const trimmed = raw.trim();
    if (trimmed === "" || trimmed === "[]") return [];
    if (trimmed.startsWith("[") && trimmed.endsWith("]")) {
        const inner = trimmed.slice(1, -1).trim();
        if (inner === "") return [];
        return inner
            .split(",")
            .map((x) => x.trim())
            .filter((x) => x !== "");
    }
    return [trimmed];
}

async function defaultEditor(template: string): Promise<string> {
    const editor = process.env.EDITOR || "vi";
    const tmpFile = path.join(
        os.tmpdir(),
        `dmn-issue-${Date.now()}-${process.pid}.md`,
    );
    await fs.writeFile(tmpFile, template, "utf-8");
    try {
        const result = spawnSync(editor, [tmpFile], { stdio: "inherit" });
        if (result.status !== 0) {
            throw new Error(
                `editor '${editor}' exited with code ${result.status ?? "null"}`,
            );
        }
        return await fs.readFile(tmpFile, "utf-8");
    } finally {
        await fs.unlink(tmpFile).catch(() => {});
    }
}
