// `dmn project` subcommands. Companion to `dmn issue` for the project
// entity — the grouping above issues. Same exit-code policy, same
// `--json` discipline, same provider-agnostic dispatch via
// `TrackerProvider`.
//
// Project mutating methods are optional on the TrackerProvider seam: the
// local file-backed tracker implements them fully, Linear implements
// reads (via GraphQL) and rejects writes (Linear projects are managed in
// the Linear UI). When a configured provider lacks a method, the CLI
// surfaces a clear error and exits 3 (validation) rather than crashing.
//
// Exit code policy (mirrors POR-203):
//   0  success
//   1  not found (project id, referenced issue, …)
//   2  reserved (no illegal-transition concept on projects)
//   3  validation error (bad flag value, malformed template, missing arg,
//      or operation not supported by the configured provider)

import { promises as fs } from "node:fs";
import { spawnSync } from "node:child_process";
import * as os from "node:os";
import * as path from "node:path";

import type {
    CanonicalStatus,
    CreateProjectInput,
    Issue,
    Project,
    TrackerProvider,
    UpdateProjectPatch,
} from "./tracker/types.ts";

export const EXIT_OK = 0;
export const EXIT_NOT_FOUND = 1;
export const EXIT_VALIDATION = 3;

const CANONICAL_STATUSES: readonly CanonicalStatus[] = [
    "queued",
    "in_progress",
    "in_review",
    "done",
    "needs_human",
    "canceled",
];

export type EditorFn = (template: string) => Promise<string>;

export type ProjectIO = {
    out: (s: string) => void;
    err: (s: string) => void;
    /** Editor function used by `new`/`edit`. Defaults to `$EDITOR` on a tempfile. */
    edit?: EditorFn;
};

const HELP_TEXT = `dmn project — manage projects from the shell

Usage:
  dmn project new                          open $EDITOR on a project template
  dmn project list [--json]                list every project the tracker exposes
  dmn project show <id> [--json]           render a project + its issues (grouped by status)
  dmn project edit <id>                    reopen the project in $EDITOR
  dmn project archive <id>                 mark a project archived (stamps archived_at)

Exit codes:
  0  success
  1  project (or referenced object) not found
  3  validation error or operation not supported by the configured tracker
`;

export async function projectCmd(
    args: string[],
    tracker: TrackerProvider,
    io: ProjectIO,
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
            return projectNew(rest, tracker, io);
        case "list":
            return projectList(rest, tracker, io);
        case "show":
            return projectShow(rest, tracker, io);
        case "edit":
            return projectEdit(rest, tracker, io);
        case "archive":
            return projectArchive(rest, tracker, io);
        default:
            io.err(`error: unknown project subcommand '${sub}'`);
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
    io: ProjectIO,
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

// ─────────── subcommands ───────────

async function projectNew(
    args: string[],
    tracker: TrackerProvider,
    io: ProjectIO,
): Promise<number> {
    if (typeof tracker.createProject !== "function") {
        io.err(unsupportedMsg(tracker, "create projects"));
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
        io.err(`error: invalid project template: ${(e as Error).message}`);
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
    const input: CreateProjectInput = { id: template.id, name: template.name };
    if (template.description !== undefined) input.description = template.description;
    let created: Project;
    try {
        created = await tracker.createProject(input);
    } catch (e) {
        io.err(`error: ${(e as Error).message}`);
        return EXIT_VALIDATION;
    }
    if (parsed.bools.has("--json")) {
        io.out(JSON.stringify(created, null, 2));
    } else {
        io.out(`created project ${created.id}: ${created.name}`);
    }
    return EXIT_OK;
}

async function projectList(
    args: string[],
    tracker: TrackerProvider,
    io: ProjectIO,
): Promise<number> {
    if (typeof tracker.listProjects !== "function") {
        io.err(unsupportedMsg(tracker, "list projects"));
        return EXIT_VALIDATION;
    }
    const r = tryParseSubArgs(args, new Set(["--json"]), io);
    if (!r.ok) return r.code;
    const parsed = r.parsed;
    let projects: Project[];
    try {
        projects = await tracker.listProjects();
    } catch (e) {
        io.err(`error: ${(e as Error).message}`);
        return EXIT_NOT_FOUND;
    }
    if (parsed.bools.has("--json")) {
        io.out(JSON.stringify(projects, null, 2));
    } else {
        renderProjectTable(projects, io);
    }
    return EXIT_OK;
}

async function projectShow(
    args: string[],
    tracker: TrackerProvider,
    io: ProjectIO,
): Promise<number> {
    if (typeof tracker.getProject !== "function") {
        io.err(unsupportedMsg(tracker, "fetch projects"));
        return EXIT_VALIDATION;
    }
    const r = tryParseSubArgs(args, new Set(["--json"]), io);
    if (!r.ok) return r.code;
    const parsed = r.parsed;
    const id = parsed.positional[0];
    if (!id) {
        io.err("error: dmn project show requires <id>");
        return EXIT_VALIDATION;
    }
    let project: Project;
    try {
        project = await tracker.getProject(id);
    } catch (e) {
        io.err(`error: ${(e as Error).message}`);
        return EXIT_NOT_FOUND;
    }
    let issues: Issue[] = [];
    try {
        issues = await tracker.listProjectIssues(id);
    } catch {
        // Listing failures are non-fatal for `show` — the project record
        // itself fetched fine; the issue grouping is supplementary.
        issues = [];
    }
    const grouped = groupByStatus(issues);
    if (parsed.bools.has("--json")) {
        io.out(
            JSON.stringify(
                {
                    ...project,
                    issues_by_status: grouped,
                    issue_count: issues.length,
                },
                null,
                2,
            ),
        );
    } else {
        io.out(renderProjectShow(project, grouped));
    }
    return EXIT_OK;
}

async function projectEdit(
    args: string[],
    tracker: TrackerProvider,
    io: ProjectIO,
): Promise<number> {
    if (
        typeof tracker.getProject !== "function" ||
        typeof tracker.updateProject !== "function"
    ) {
        io.err(unsupportedMsg(tracker, "edit projects"));
        return EXIT_VALIDATION;
    }
    const r = tryParseSubArgs(args, new Set(), io);
    if (!r.ok) return r.code;
    const parsed = r.parsed;
    const id = parsed.positional[0];
    if (!id) {
        io.err("error: dmn project edit requires <id>");
        return EXIT_VALIDATION;
    }
    let project: Project;
    try {
        project = await tracker.getProject(id);
    } catch (e) {
        io.err(`error: ${(e as Error).message}`);
        return EXIT_NOT_FOUND;
    }
    const editFn = io.edit ?? defaultEditor;
    let edited: string;
    try {
        edited = await editFn(renderTemplateForEdit(project));
    } catch (e) {
        io.err(`error: editor failed: ${(e as Error).message}`);
        return EXIT_VALIDATION;
    }
    let template: ParsedTemplate;
    try {
        template = parseTemplate(edited);
    } catch (e) {
        io.err(`error: invalid project template: ${(e as Error).message}`);
        return EXIT_VALIDATION;
    }
    const patch: UpdateProjectPatch = {};
    if (template.name !== undefined && template.name !== project.name) {
        patch.name = template.name;
    }
    if (template.description !== undefined) {
        const existingDescription = project.description ?? "";
        if (template.description !== existingDescription) {
            patch.description = template.description === "" ? null : template.description;
        }
    }
    if (Object.keys(patch).length === 0) {
        io.out(`no changes to ${id}`);
        return EXIT_OK;
    }
    try {
        await tracker.updateProject(id, patch);
    } catch (e) {
        io.err(`error: ${(e as Error).message}`);
        return EXIT_VALIDATION;
    }
    io.out(`updated project ${id}`);
    return EXIT_OK;
}

async function projectArchive(
    args: string[],
    tracker: TrackerProvider,
    io: ProjectIO,
): Promise<number> {
    if (typeof tracker.archiveProject !== "function") {
        io.err(unsupportedMsg(tracker, "archive projects"));
        return EXIT_VALIDATION;
    }
    const r = tryParseSubArgs(args, new Set(), io);
    if (!r.ok) return r.code;
    const parsed = r.parsed;
    const id = parsed.positional[0];
    if (!id) {
        io.err("error: dmn project archive requires <id>");
        return EXIT_VALIDATION;
    }
    let archived: Project;
    try {
        archived = await tracker.archiveProject(id);
    } catch (e) {
        const msg = (e as Error).message;
        io.err(`error: ${msg}`);
        if (/not found/i.test(msg)) return EXIT_NOT_FOUND;
        return EXIT_VALIDATION;
    }
    io.out(`archived ${archived.id} at ${archived.archivedAt}`);
    return EXIT_OK;
}

// ─────────── render helpers ───────────

function renderProjectTable(projects: Project[], io: ProjectIO): void {
    if (projects.length === 0) {
        io.out("(no projects)");
        return;
    }
    const idWidth = Math.max(2, ...projects.map((p) => p.id.length));
    const statusWidth = 8; // "archived" / "active"
    io.out(
        `${"ID".padEnd(idWidth)}  ${"STATUS".padEnd(statusWidth)}  NAME`,
    );
    for (const p of projects) {
        const status = p.archivedAt ? "archived" : "active";
        io.out(
            `${p.id.padEnd(idWidth)}  ${status.padEnd(statusWidth)}  ${p.name}`,
        );
    }
}

function renderProjectShow(
    project: Project,
    grouped: Record<CanonicalStatus, string[]>,
): string {
    const lines: string[] = [];
    lines.push(`# ${project.id} — ${project.name}`);
    lines.push("");
    lines.push(`- status:   ${project.archivedAt ? `archived (${project.archivedAt})` : "active"}`);
    lines.push(`- created:  ${project.createdAt}`);
    if (project.description) {
        lines.push("");
        lines.push("## Description");
        lines.push("");
        lines.push(project.description);
    }
    lines.push("");
    lines.push("## Issues");
    lines.push("");
    let total = 0;
    for (const status of CANONICAL_STATUSES) {
        const ids = grouped[status];
        if (ids.length === 0) continue;
        total += ids.length;
        lines.push(`- ${status} (${ids.length}): ${ids.join(", ")}`);
    }
    if (total === 0) lines.push("(no issues)");
    return lines.join("\n");
}

function groupByStatus(issues: Issue[]): Record<CanonicalStatus, string[]> {
    const out: Record<CanonicalStatus, string[]> = {
        queued: [],
        in_progress: [],
        in_review: [],
        done: [],
        needs_human: [],
        canceled: [],
    };
    for (const i of issues) out[i.status].push(i.id);
    return out;
}

function unsupportedMsg(tracker: TrackerProvider, action: string): string {
    return `error: the '${tracker.type}' tracker does not support '${action}'.`;
}

// ─────────── template ↔ struct ───────────

type ParsedTemplate = {
    id?: string;
    name?: string;
    description?: string;
};

const NEW_TEMPLATE = `---
id:
name:
---
# Description

Replace this paragraph with the project description in Markdown. Lines
above the second '---' are the frontmatter; the body is treated as the
description. Save and quit to create the project. Empty out the file to
abort.
`;

function renderTemplateForEdit(project: Project): string {
    const lines = [
        "---",
        `id: ${project.id}`,
        `name: ${project.name}`,
        "---",
    ];
    return `${lines.join("\n")}\n${project.description ?? ""}\n`;
}

/** Minimal YAML-lite frontmatter parser scoped to the keys this CLI emits.
 *  Mirrors the parser in `src/issue.ts` so the two CLIs share parsing
 *  shape without dragging in a YAML dependency. */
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
    if (fields.id !== undefined && fields.id !== "") out.id = fields.id;
    if (fields.name !== undefined && fields.name !== "") out.name = fields.name;
    if (body !== "") out.description = body;
    else if (fields.id !== undefined || fields.name !== undefined) {
        // An edit template with an empty body explicitly clears the
        // description. Distinguish from "no fields touched" by always
        // emitting an empty-string description when the frontmatter
        // section closed cleanly.
        out.description = "";
    }
    return out;
}

async function defaultEditor(template: string): Promise<string> {
    const editor = process.env.EDITOR || "vi";
    const tmpFile = path.join(
        os.tmpdir(),
        `dmn-project-${Date.now()}-${process.pid}.md`,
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
