// `dmn milestone` subcommands. Companion to `dmn project` for the
// time-bound goal entity. Same exit-code policy, same `--json`
// discipline, same provider-agnostic dispatch via `TrackerProvider`.
//
// Like `dmn project`, milestone mutating methods are optional on the
// TrackerProvider seam: the local file-backed tracker implements them
// fully, Linear implements reads (via GraphQL) and rejects writes
// (Linear milestones are managed in the Linear UI).
//
// Exit code policy (mirrors POR-203):
//   0  success
//   1  not found (milestone id, referenced object, …)
//   2  reserved
//   3  validation error (bad flag value, malformed template, missing arg,
//      or operation not supported by the configured provider)

import { promises as fs } from "node:fs";
import { spawnSync } from "node:child_process";
import * as os from "node:os";
import * as path from "node:path";

import type {
    CanonicalStatus,
    CreateMilestoneInput,
    Issue,
    Milestone,
    TrackerProvider,
    UpdateMilestonePatch,
} from "./tracker/types.ts";

export const EXIT_OK = 0;
export const EXIT_NOT_FOUND = 1;
export const EXIT_VALIDATION = 3;

const DONE_STATUSES: ReadonlySet<CanonicalStatus> = new Set(["done"]);
const TERMINAL_STATUSES: ReadonlySet<CanonicalStatus> = new Set(["done", "canceled"]);

const CANONICAL_STATUSES: readonly CanonicalStatus[] = [
    "queued",
    "in_progress",
    "in_review",
    "done",
    "needs_human",
    "canceled",
];

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

export type EditorFn = (template: string) => Promise<string>;

export type MilestoneIO = {
    out: (s: string) => void;
    err: (s: string) => void;
    /** Editor function used by `new`/`edit`. Defaults to `$EDITOR` on a tempfile. */
    edit?: EditorFn;
};

const HELP_TEXT = `dmn milestone — manage milestones from the shell

Usage:
  dmn milestone new                          open $EDITOR on a milestone template
  dmn milestone list [--project P] [--json]  list milestones, optionally filtered
  dmn milestone show <id> [--json]           render milestone + targeting issues
  dmn milestone edit <id>                    reopen the milestone in $EDITOR
  dmn milestone complete <id>                mark milestone complete (stamps completed_at)

Exit codes:
  0  success
  1  milestone (or referenced object) not found
  3  validation error or operation not supported by the configured tracker
`;

export async function milestoneCmd(
    args: string[],
    tracker: TrackerProvider,
    io: MilestoneIO,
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
            return milestoneNew(rest, tracker, io);
        case "list":
            return milestoneList(rest, tracker, io);
        case "show":
            return milestoneShow(rest, tracker, io);
        case "edit":
            return milestoneEdit(rest, tracker, io);
        case "complete":
            return milestoneComplete(rest, tracker, io);
        default:
            io.err(`error: unknown milestone subcommand '${sub}'`);
            io.err(HELP_TEXT);
            return EXIT_VALIDATION;
    }
}

// ─────────── argv parsing (mirrors src/issue.ts) ───────────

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
            const cur = flags.get(k);
            if (cur) cur.push(v);
            else flags.set(k, [v]);
            continue;
        }
        const next = args[i + 1];
        if (next === undefined) {
            throw new ArgParseError(`flag ${a} requires a value`);
        }
        const cur = flags.get(a);
        if (cur) cur.push(next);
        else flags.set(a, [next]);
        i++;
    }
    return { positional, flags, bools };
}

function tryParseSubArgs(
    args: string[],
    booleanFlags: Set<string>,
    io: MilestoneIO,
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

function getFlagOnce(p: ParsedArgs, key: string): string | undefined {
    return p.flags.get(key)?.[0];
}

// ─────────── subcommands ───────────

async function milestoneNew(
    args: string[],
    tracker: TrackerProvider,
    io: MilestoneIO,
): Promise<number> {
    if (typeof tracker.createMilestone !== "function") {
        io.err(unsupportedMsg(tracker, "create milestones"));
        return EXIT_VALIDATION;
    }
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
        io.err(`error: invalid milestone template: ${(e as Error).message}`);
        return EXIT_VALIDATION;
    }
    if (!template.id) {
        io.err("error: id is required");
        return EXIT_VALIDATION;
    }
    if (!template.name) {
        io.err("error: name is required");
        return EXIT_VALIDATION;
    }
    if (!template.project) {
        io.err("error: project is required");
        return EXIT_VALIDATION;
    }
    if (template.target_date !== undefined && !DATE_RE.test(template.target_date)) {
        io.err("error: target_date must be YYYY-MM-DD");
        return EXIT_VALIDATION;
    }
    const input: CreateMilestoneInput = {
        id: template.id,
        name: template.name,
        project: template.project,
    };
    if (template.target_date !== undefined) input.target_date = template.target_date;
    if (template.description !== undefined) input.description = template.description;
    let created: Milestone;
    try {
        created = await tracker.createMilestone(input);
    } catch (e) {
        io.err(`error: ${(e as Error).message}`);
        return EXIT_VALIDATION;
    }
    if (parsed.bools.has("--json")) {
        io.out(JSON.stringify(created, null, 2));
    } else {
        io.out(`created milestone ${created.id}: ${created.name}`);
    }
    return EXIT_OK;
}

async function milestoneList(
    args: string[],
    tracker: TrackerProvider,
    io: MilestoneIO,
): Promise<number> {
    if (typeof tracker.listMilestones !== "function") {
        io.err(unsupportedMsg(tracker, "list milestones"));
        return EXIT_VALIDATION;
    }
    const r = tryParseSubArgs(args, new Set(["--json"]), io);
    if (!r.ok) return r.code;
    const parsed = r.parsed;
    const projectFilter = getFlagOnce(parsed, "--project");
    let milestones: Milestone[];
    try {
        milestones = await tracker.listMilestones();
    } catch (e) {
        io.err(`error: ${(e as Error).message}`);
        return EXIT_NOT_FOUND;
    }
    if (projectFilter !== undefined) {
        milestones = milestones.filter((m) => m.project === projectFilter);
    }
    if (parsed.bools.has("--json")) {
        io.out(JSON.stringify(milestones, null, 2));
    } else {
        renderMilestoneTable(milestones, io);
    }
    return EXIT_OK;
}

async function milestoneShow(
    args: string[],
    tracker: TrackerProvider,
    io: MilestoneIO,
): Promise<number> {
    if (typeof tracker.getMilestone !== "function") {
        io.err(unsupportedMsg(tracker, "fetch milestones"));
        return EXIT_VALIDATION;
    }
    const r = tryParseSubArgs(args, new Set(["--json"]), io);
    if (!r.ok) return r.code;
    const parsed = r.parsed;
    const id = parsed.positional[0];
    if (!id) {
        io.err("error: dmn milestone show requires <id>");
        return EXIT_VALIDATION;
    }
    let milestone: Milestone;
    try {
        milestone = await tracker.getMilestone(id);
    } catch (e) {
        io.err(`error: ${(e as Error).message}`);
        return EXIT_NOT_FOUND;
    }
    const issues = await collectMilestoneIssues(tracker, milestone);
    const summary = summarizeIssues(issues);
    if (parsed.bools.has("--json")) {
        io.out(
            JSON.stringify(
                {
                    ...milestone,
                    issue_count: issues.length,
                    completion_percent: summary.percent,
                    issues_by_status: summary.byStatus,
                },
                null,
                2,
            ),
        );
    } else {
        io.out(renderMilestoneShow(milestone, summary));
    }
    return EXIT_OK;
}

async function milestoneEdit(
    args: string[],
    tracker: TrackerProvider,
    io: MilestoneIO,
): Promise<number> {
    if (
        typeof tracker.getMilestone !== "function" ||
        typeof tracker.updateMilestone !== "function"
    ) {
        io.err(unsupportedMsg(tracker, "edit milestones"));
        return EXIT_VALIDATION;
    }
    const r = tryParseSubArgs(args, new Set(), io);
    if (!r.ok) return r.code;
    const parsed = r.parsed;
    const id = parsed.positional[0];
    if (!id) {
        io.err("error: dmn milestone edit requires <id>");
        return EXIT_VALIDATION;
    }
    let milestone: Milestone;
    try {
        milestone = await tracker.getMilestone(id);
    } catch (e) {
        io.err(`error: ${(e as Error).message}`);
        return EXIT_NOT_FOUND;
    }
    const editFn = io.edit ?? defaultEditor;
    let edited: string;
    try {
        edited = await editFn(renderTemplateForEdit(milestone));
    } catch (e) {
        io.err(`error: editor failed: ${(e as Error).message}`);
        return EXIT_VALIDATION;
    }
    let template: ParsedTemplate;
    try {
        template = parseTemplate(edited);
    } catch (e) {
        io.err(`error: invalid milestone template: ${(e as Error).message}`);
        return EXIT_VALIDATION;
    }
    if (template.target_date !== undefined && template.target_date !== "" && !DATE_RE.test(template.target_date)) {
        io.err("error: target_date must be YYYY-MM-DD");
        return EXIT_VALIDATION;
    }
    const patch: UpdateMilestonePatch = {};
    if (template.name !== undefined && template.name !== milestone.name) {
        patch.name = template.name;
    }
    if (template.project !== undefined && template.project !== milestone.project) {
        patch.project = template.project;
    }
    if (template.target_date !== undefined) {
        const cur = milestone.targetDate ?? "";
        if (template.target_date !== cur) {
            patch.target_date = template.target_date === "" ? null : template.target_date;
        }
    }
    if (template.description !== undefined) {
        const cur = milestone.description ?? "";
        if (template.description !== cur) {
            patch.description = template.description === "" ? null : template.description;
        }
    }
    if (Object.keys(patch).length === 0) {
        io.out(`no changes to ${id}`);
        return EXIT_OK;
    }
    try {
        await tracker.updateMilestone(id, patch);
    } catch (e) {
        io.err(`error: ${(e as Error).message}`);
        return EXIT_VALIDATION;
    }
    io.out(`updated milestone ${id}`);
    return EXIT_OK;
}

async function milestoneComplete(
    args: string[],
    tracker: TrackerProvider,
    io: MilestoneIO,
): Promise<number> {
    if (typeof tracker.completeMilestone !== "function") {
        io.err(unsupportedMsg(tracker, "complete milestones"));
        return EXIT_VALIDATION;
    }
    const r = tryParseSubArgs(args, new Set(), io);
    if (!r.ok) return r.code;
    const parsed = r.parsed;
    const id = parsed.positional[0];
    if (!id) {
        io.err("error: dmn milestone complete requires <id>");
        return EXIT_VALIDATION;
    }
    let completed: Milestone;
    try {
        completed = await tracker.completeMilestone(id);
    } catch (e) {
        const msg = (e as Error).message;
        io.err(`error: ${msg}`);
        if (/not found/i.test(msg)) return EXIT_NOT_FOUND;
        return EXIT_VALIDATION;
    }
    io.out(`completed ${completed.id} at ${completed.completedAt}`);
    return EXIT_OK;
}

// ─────────── helpers ───────────

type IssueSummary = {
    percent: number;
    byStatus: Record<CanonicalStatus, string[]>;
};

async function collectMilestoneIssues(
    tracker: TrackerProvider,
    milestone: Milestone,
): Promise<Issue[]> {
    // Prefer cross-project enumeration when supported (local). Otherwise
    // fall back to listing the milestone's parent project — the canonical
    // listProjectIssues is mandatory on TrackerProvider, so this works on
    // both Linear and local without a separate Linear-specific path. We
    // then filter by milestone id to mirror what the local enumeration
    // returns natively.
    let candidates: Issue[];
    try {
        if (typeof tracker.listAllIssues === "function") {
            candidates = await tracker.listAllIssues();
        } else {
            candidates = await tracker.listProjectIssues(milestone.project);
        }
    } catch {
        return [];
    }
    return candidates.filter((i) => i.milestone === milestone.id);
}

function summarizeIssues(issues: Issue[]): IssueSummary {
    const byStatus: Record<CanonicalStatus, string[]> = {
        queued: [],
        in_progress: [],
        in_review: [],
        done: [],
        needs_human: [],
        canceled: [],
    };
    let done = 0;
    let active = 0;
    for (const i of issues) {
        byStatus[i.status].push(i.id);
        if (DONE_STATUSES.has(i.status)) done++;
        if (!TERMINAL_STATUSES.has(i.status)) active++;
    }
    // Completion percent is `done / (done + active)`. Canceled issues
    // are excluded from the denominator — a canceled ticket should not
    // count against the milestone's progress the same way a queued one
    // does. With zero counted issues, percent is 0 (not NaN).
    const denominator = done + active;
    const percent = denominator === 0 ? 0 : Math.round((done * 100) / denominator);
    return { percent, byStatus };
}

function renderMilestoneTable(milestones: Milestone[], io: MilestoneIO): void {
    if (milestones.length === 0) {
        io.out("(no milestones)");
        return;
    }
    const idWidth = Math.max(2, ...milestones.map((m) => m.id.length));
    const projectWidth = Math.max(7, ...milestones.map((m) => m.project.length));
    const dateWidth = 10; // YYYY-MM-DD
    io.out(
        `${"ID".padEnd(idWidth)}  ${"PROJECT".padEnd(projectWidth)}  ${"TARGET".padEnd(dateWidth)}  STATUS  NAME`,
    );
    for (const m of milestones) {
        const date = m.targetDate ?? "";
        const status = m.completedAt ? "done" : "open";
        io.out(
            `${m.id.padEnd(idWidth)}  ${m.project.padEnd(projectWidth)}  ${date.padEnd(dateWidth)}  ${status.padEnd(6)}  ${m.name}`,
        );
    }
}

function renderMilestoneShow(milestone: Milestone, summary: IssueSummary): string {
    const lines: string[] = [];
    lines.push(`# ${milestone.id} — ${milestone.name}`);
    lines.push("");
    lines.push(`- project:        ${milestone.project}`);
    lines.push(`- target_date:    ${milestone.targetDate ?? "(none)"}`);
    lines.push(`- status:         ${milestone.completedAt ? `completed (${milestone.completedAt})` : "open"}`);
    lines.push(`- completion:     ${summary.percent}%`);
    if (milestone.description) {
        lines.push("");
        lines.push("## Description");
        lines.push("");
        lines.push(milestone.description);
    }
    lines.push("");
    lines.push("## Issues");
    lines.push("");
    let total = 0;
    for (const status of CANONICAL_STATUSES) {
        const ids = summary.byStatus[status];
        if (ids.length === 0) continue;
        total += ids.length;
        lines.push(`- ${status} (${ids.length}): ${ids.join(", ")}`);
    }
    if (total === 0) lines.push("(no issues targeting this milestone)");
    return lines.join("\n");
}

function unsupportedMsg(tracker: TrackerProvider, action: string): string {
    return `error: the '${tracker.type}' tracker does not support '${action}'.`;
}

// ─────────── template ↔ struct ───────────

type ParsedTemplate = {
    id?: string;
    name?: string;
    project?: string;
    target_date?: string;
    description?: string;
};

const NEW_TEMPLATE = `---
id:
name:
project:
target_date:
---
# Description

Replace this paragraph with the milestone description in Markdown. Lines
above the second '---' are the frontmatter; the body is treated as the
description. Save and quit to create the milestone. Empty out the file
to abort.
`;

function renderTemplateForEdit(m: Milestone): string {
    const lines = [
        "---",
        `id: ${m.id}`,
        `name: ${m.name}`,
        `project: ${m.project}`,
        `target_date: ${m.targetDate ?? ""}`,
        "---",
    ];
    return `${lines.join("\n")}\n${m.description ?? ""}\n`;
}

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
    const seen = new Set<string>();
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
        seen.add(key);
    }
    if (!closed) {
        throw new Error("template missing closing '---' line");
    }
    const body = lines.slice(i).join("\n").trim();
    const out: ParsedTemplate = {};
    if (fields.id !== undefined && fields.id !== "") out.id = fields.id;
    if (fields.name !== undefined && fields.name !== "") out.name = fields.name;
    if (fields.project !== undefined && fields.project !== "") out.project = fields.project;
    // target_date: distinguish "key absent" from "key set to empty". The
    // former leaves the existing date untouched on edit; the latter
    // clears it.
    if (seen.has("target_date")) out.target_date = fields.target_date;
    if (body !== "") out.description = body;
    else if (seen.size > 0) out.description = "";
    return out;
}

async function defaultEditor(template: string): Promise<string> {
    const editor = process.env.EDITOR || "vi";
    const tmpFile = path.join(
        os.tmpdir(),
        `dmn-milestone-${Date.now()}-${process.pid}.md`,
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
