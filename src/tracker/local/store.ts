// LocalStore — the I/O wrapper around `parse.ts`/`serialize.ts`. Takes a
// repo root, resolves the `.dmn/` directory beneath it, and exposes
// CRUD operations over the on-disk schema. Other layers (CLI, MCP
// server, LocalTrackerProvider in POR-202) call this; nobody opens
// `.dmn/issues/*.md` directly.
//
// Filesystem model:
//
//   <root>/
//     .dmn/
//       counter
//       issues/<TEAM>-<N>.md
//       projects/<slug>.yml
//       milestones/<slug>.yml
//       workflows/<name>.yml
//
// Atomicity: every write goes through a `<file>.tmp` + rename so a
// crash mid-write never leaves a partial file in the canonical path.
// The id allocator (`id.ts`) carries its own O_EXCL lock so concurrent
// `createIssue()` calls in the same process are serialized.

import { promises as fs } from "node:fs";
import * as path from "node:path";

import { IdAllocator, IdAllocatorError, readCounter } from "./id.ts";
import {
    parseIssue,
    parseMilestoneYaml,
    parseProjectYaml,
    parseWorkflowYaml,
    ParseError,
} from "./parse.ts";
import {
    appendComment,
    serializeIssue,
    serializeMilestoneYaml,
    serializeProjectYaml,
    SerializeError,
} from "./serialize.ts";
import type {
    Comment,
    Issue,
    Milestone,
    Project,
    Workflow,
    WorkflowTransitions,
} from "./types.ts";
import type { CanonicalStatus } from "../types.ts";

export class StoreError extends Error {
    constructor(message: string) {
        super(message);
        this.name = "StoreError";
    }
}

export type IssueFilter = {
    status?: CanonicalStatus | CanonicalStatus[];
    project?: string;
    milestone?: string;
    assignee?: string | null;
    label?: string;
};

export type CreateIssueInput = {
    title: string;
    /** Free-form markdown for the body. The serializer prepends a
     *  `# <title>` heading; the description follows verbatim. */
    description?: string;
    status?: CanonicalStatus;
    labels?: string[];
    assignee?: string | null;
    project?: string | null;
    milestone?: string | null;
    depends_on?: string[];
};

export type UpdateIssuePatch = {
    title?: string;
    status?: CanonicalStatus;
    labels?: string[];
    assignee?: string | null;
    project?: string | null;
    milestone?: string | null;
    depends_on?: string[];
    /** Replace the entire body. When omitted, the body and any comments
     *  on disk are preserved unchanged. */
    body?: string;
};

export type LocalStoreOptions = {
    /** Repo root that contains `.dmn/`. */
    root: string;
    /** Team prefix for new issue ids. Required for `createIssue`. */
    teamKey: string;
    /** Optional injection point for tests / clocks. Defaults to `() => new Date()`. */
    now?: () => Date;
    /** Optional injection point for tests that want deterministic
     *  comment ids. Defaults to a monotonically incrementing `cN`
     *  counter scoped to the issue file. */
    nextCommentId?: (existing: readonly Comment[]) => string;
};

const DEFAULT_DIR = ".dmn";

export class LocalStore {
    readonly root: string;
    readonly dmnDir: string;
    readonly teamKey: string;
    private readonly idAllocator: IdAllocator;
    private readonly nowFn: () => Date;
    private readonly nextCommentIdFn: (existing: readonly Comment[]) => string;

    constructor(opts: LocalStoreOptions) {
        this.root = path.resolve(opts.root);
        this.dmnDir = path.join(this.root, DEFAULT_DIR);
        this.teamKey = opts.teamKey;
        this.idAllocator = new IdAllocator({
            counterPath: path.join(this.dmnDir, "counter"),
            teamKey: opts.teamKey,
        });
        this.nowFn = opts.now ?? (() => new Date());
        this.nextCommentIdFn = opts.nextCommentId ?? defaultNextCommentId;
    }

    // --- paths ---

    issuePath(id: string): string {
        return path.join(this.dmnDir, "issues", `${id}.md`);
    }
    projectPath(id: string): string {
        return path.join(this.dmnDir, "projects", `${id}.yml`);
    }
    milestonePath(id: string): string {
        return path.join(this.dmnDir, "milestones", `${id}.yml`);
    }
    workflowPath(name: string): string {
        return path.join(this.dmnDir, "workflows", `${name}.yml`);
    }

    // --- read helpers ---

    private async readAllIds(subdir: string, ext: string): Promise<string[]> {
        const dir = path.join(this.dmnDir, subdir);
        let names: string[];
        try {
            names = await fs.readdir(dir);
        } catch (e) {
            if ((e as NodeJS.ErrnoException).code === "ENOENT") return [];
            throw e;
        }
        const ids = names
            .filter((n) => n.endsWith(ext) && !n.startsWith("."))
            .map((n) => n.slice(0, -ext.length));
        ids.sort(naturalCompare);
        return ids;
    }

    // --- issues ---

    async getIssue(id: string): Promise<Issue> {
        const filePath = this.issuePath(id);
        let text: string;
        try {
            text = await fs.readFile(filePath, "utf-8");
        } catch (e) {
            if ((e as NodeJS.ErrnoException).code === "ENOENT") {
                throw new StoreError(`issue not found: ${id}`);
            }
            throw e;
        }
        const issue = parseIssue(text);
        if (issue.id !== id) {
            throw new StoreError(
                `issue file ${filePath} has frontmatter id ${JSON.stringify(issue.id)} but expected ${JSON.stringify(id)}`,
            );
        }
        return issue;
    }

    async listIssues(filter: IssueFilter = {}): Promise<Issue[]> {
        const ids = await this.readAllIds("issues", ".md");
        const issues: Issue[] = [];
        for (const id of ids) {
            const issue = await this.getIssue(id);
            if (matchesFilter(issue, filter)) issues.push(issue);
        }
        return issues;
    }

    /** Create a new issue. Allocates the next id from `.dmn/counter`,
     *  populates timestamps from the configured `now`, and writes the
     *  issue file atomically. Returns the created `Issue`. */
    async createIssue(input: CreateIssueInput): Promise<Issue> {
        if (!input.title || input.title.length === 0) {
            throw new StoreError("createIssue: title is required");
        }
        const id = await this.idAllocator.next();
        const nowIso = formatTimestamp(this.nowFn());
        const status = input.status ?? "queued";
        const issue: Issue = {
            id,
            title: input.title,
            status,
            labels: input.labels ?? [],
            assignee: input.assignee === undefined ? null : input.assignee,
            project: input.project === undefined ? null : input.project,
            milestone: input.milestone === undefined ? null : input.milestone,
            depends_on: input.depends_on ?? [],
            created_at: nowIso,
            updated_at: nowIso,
            completed_at: status === "done" ? nowIso : null,
            canceled_at: status === "canceled" ? nowIso : null,
            body: buildInitialBody(input.title, input.description ?? ""),
        };
        validateDependsOn(issue);
        const filePath = this.issuePath(id);
        await fs.mkdir(path.dirname(filePath), { recursive: true });
        await atomicWrite(filePath, serializeIssue(issue));
        return issue;
    }

    /** Apply a partial update to an existing issue. `updated_at` is
     *  bumped automatically; `completed_at` and `canceled_at` are set
     *  when the status transitions in/out of `done`/`canceled`. */
    async updateIssue(id: string, patch: UpdateIssuePatch): Promise<Issue> {
        const existing = await this.getIssue(id);
        const merged = applyPatch(existing, patch, this.nowFn());
        validateDependsOn(merged);
        await atomicWrite(this.issuePath(id), serializeIssue(merged));
        return merged;
    }

    /** Move an issue to a new canonical status. When `transitions` is
     *  provided (typically loaded from the configured workflow's YAML),
     *  the (from, to) edge is checked and rejected with `StoreError` if
     *  not listed. */
    async transitionStatus(
        id: string,
        to: CanonicalStatus,
        opts: { transitions?: WorkflowTransitions } = {},
    ): Promise<Issue> {
        const existing = await this.getIssue(id);
        const from = existing.status;
        if (from === to) return existing;
        if (opts.transitions !== undefined) {
            const allowed = opts.transitions[from];
            if (allowed === undefined || !allowed.includes(to)) {
                throw new StoreError(
                    `illegal status transition for ${id}: ${from} → ${to} (workflow allows ${JSON.stringify(allowed ?? [])})`,
                );
            }
        }
        return this.updateIssue(id, { status: to });
    }

    /** Append a comment to the issue body. Preserves all other frontmatter
     *  fields exactly — only `updated_at` changes and only the body
     *  grows. */
    async addComment(
        id: string,
        comment: { author: string; body: string },
    ): Promise<Issue> {
        const existing = await this.getIssue(id);
        const at = formatTimestamp(this.nowFn());
        const existingComments = parseExistingComments(existing.body);
        const newId = this.nextCommentIdFn(existingComments);
        const nextBody = appendComment(existing.body, {
            id: newId,
            author: comment.author,
            at,
            body: comment.body,
        });
        return this.updateIssue(id, { body: nextBody });
    }

    // --- projects ---

    async listProjects(): Promise<Project[]> {
        const ids = await this.readAllIds("projects", ".yml");
        const out: Project[] = [];
        for (const id of ids) out.push(await this.getProject(id));
        return out;
    }

    async getProject(id: string): Promise<Project> {
        const filePath = this.projectPath(id);
        let text: string;
        try {
            text = await fs.readFile(filePath, "utf-8");
        } catch (e) {
            if ((e as NodeJS.ErrnoException).code === "ENOENT") {
                throw new StoreError(`project not found: ${id}`);
            }
            throw e;
        }
        const p = parseProjectYaml(text);
        if (p.id !== id) {
            throw new StoreError(`project file ${filePath} has id ${JSON.stringify(p.id)} but expected ${JSON.stringify(id)}`);
        }
        return p;
    }

    async createProject(input: { id: string; name: string; description?: string }): Promise<Project> {
        if (!input.id || !input.name) {
            throw new StoreError("createProject: id and name are required");
        }
        const filePath = this.projectPath(input.id);
        if (await pathExists(filePath)) {
            throw new StoreError(`project already exists: ${input.id}`);
        }
        const project: Project = {
            id: input.id,
            name: input.name,
            created_at: formatTimestamp(this.nowFn()),
        };
        if (input.description !== undefined) project.description = input.description;
        await fs.mkdir(path.dirname(filePath), { recursive: true });
        await atomicWrite(filePath, serializeProjectYaml(project));
        return project;
    }

    async updateProject(id: string, patch: { name?: string; description?: string | null }): Promise<Project> {
        const existing = await this.getProject(id);
        const next: Project = { ...existing };
        if (patch.name !== undefined) next.name = patch.name;
        if (patch.description !== undefined) {
            if (patch.description === null) {
                delete next.description;
            } else {
                next.description = patch.description;
            }
        }
        await atomicWrite(this.projectPath(id), serializeProjectYaml(next));
        return next;
    }

    /** Stamp the project's `archived_at` with the current time. Idempotent
     *  — re-archiving an already-archived project is a no-op that returns
     *  the existing record unchanged. */
    async archiveProject(id: string): Promise<Project> {
        const existing = await this.getProject(id);
        if (existing.archived_at !== undefined) return existing;
        const next: Project = {
            ...existing,
            archived_at: formatTimestamp(this.nowFn()),
        };
        await atomicWrite(this.projectPath(id), serializeProjectYaml(next));
        return next;
    }

    // --- milestones ---

    async listMilestones(): Promise<Milestone[]> {
        const ids = await this.readAllIds("milestones", ".yml");
        const out: Milestone[] = [];
        for (const id of ids) out.push(await this.getMilestone(id));
        return out;
    }

    async getMilestone(id: string): Promise<Milestone> {
        const filePath = this.milestonePath(id);
        let text: string;
        try {
            text = await fs.readFile(filePath, "utf-8");
        } catch (e) {
            if ((e as NodeJS.ErrnoException).code === "ENOENT") {
                throw new StoreError(`milestone not found: ${id}`);
            }
            throw e;
        }
        const m = parseMilestoneYaml(text);
        if (m.id !== id) {
            throw new StoreError(`milestone file ${filePath} has id ${JSON.stringify(m.id)} but expected ${JSON.stringify(id)}`);
        }
        return m;
    }

    async createMilestone(input: {
        id: string;
        name: string;
        project: string;
        target_date?: string;
        description?: string;
    }): Promise<Milestone> {
        if (!input.id || !input.name || !input.project) {
            throw new StoreError("createMilestone: id, name, project required");
        }
        const filePath = this.milestonePath(input.id);
        if (await pathExists(filePath)) {
            throw new StoreError(`milestone already exists: ${input.id}`);
        }
        const milestone: Milestone = {
            id: input.id,
            name: input.name,
            project: input.project,
        };
        if (input.target_date !== undefined) milestone.target_date = input.target_date;
        if (input.description !== undefined) milestone.description = input.description;
        await fs.mkdir(path.dirname(filePath), { recursive: true });
        await atomicWrite(filePath, serializeMilestoneYaml(milestone));
        return milestone;
    }

    async updateMilestone(
        id: string,
        patch: { name?: string; project?: string; target_date?: string | null; description?: string | null },
    ): Promise<Milestone> {
        const existing = await this.getMilestone(id);
        const next: Milestone = { ...existing };
        if (patch.name !== undefined) next.name = patch.name;
        if (patch.project !== undefined) next.project = patch.project;
        if (patch.target_date !== undefined) {
            if (patch.target_date === null) delete next.target_date;
            else next.target_date = patch.target_date;
        }
        if (patch.description !== undefined) {
            if (patch.description === null) delete next.description;
            else next.description = patch.description;
        }
        await atomicWrite(this.milestonePath(id), serializeMilestoneYaml(next));
        return next;
    }

    /** Stamp the milestone's `completed_at` with the current time.
     *  Idempotent — re-completing an already-completed milestone is a
     *  no-op that returns the existing record unchanged. */
    async completeMilestone(id: string): Promise<Milestone> {
        const existing = await this.getMilestone(id);
        if (existing.completed_at !== undefined) return existing;
        const next: Milestone = {
            ...existing,
            completed_at: formatTimestamp(this.nowFn()),
        };
        await atomicWrite(this.milestonePath(id), serializeMilestoneYaml(next));
        return next;
    }

    // --- workflows ---

    async getWorkflow(name: string): Promise<Workflow> {
        const filePath = this.workflowPath(name);
        let text: string;
        try {
            text = await fs.readFile(filePath, "utf-8");
        } catch (e) {
            if ((e as NodeJS.ErrnoException).code === "ENOENT") {
                throw new StoreError(`workflow not found: ${name}`);
            }
            throw e;
        }
        return parseWorkflowYaml(text);
    }

    async listWorkflowNames(): Promise<string[]> {
        return this.readAllIds("workflows", ".yml");
    }

    // --- counter ---

    /** Returns the largest issue id ever allocated, regardless of current
     *  state of issue files on disk. Useful for `dmn status` / debugging. */
    counterValue(): Promise<number> {
        return readCounter(path.join(this.dmnDir, "counter"));
    }
}

// --- helpers --------------------------------------------------------------

function matchesFilter(issue: Issue, filter: IssueFilter): boolean {
    if (filter.status !== undefined) {
        const statuses = Array.isArray(filter.status) ? filter.status : [filter.status];
        if (!statuses.includes(issue.status)) return false;
    }
    if (filter.project !== undefined && issue.project !== filter.project) return false;
    if (filter.milestone !== undefined && issue.milestone !== filter.milestone) return false;
    if (filter.assignee !== undefined && issue.assignee !== filter.assignee) return false;
    if (filter.label !== undefined && !issue.labels.includes(filter.label)) return false;
    return true;
}

function applyPatch(existing: Issue, patch: UpdateIssuePatch, now: Date): Issue {
    const merged: Issue = { ...existing };
    if (patch.title !== undefined) merged.title = patch.title;
    if (patch.labels !== undefined) merged.labels = [...patch.labels];
    if (patch.assignee !== undefined) merged.assignee = patch.assignee;
    if (patch.project !== undefined) merged.project = patch.project;
    if (patch.milestone !== undefined) merged.milestone = patch.milestone;
    if (patch.depends_on !== undefined) merged.depends_on = [...patch.depends_on];
    if (patch.body !== undefined) merged.body = patch.body;
    if (patch.status !== undefined) merged.status = patch.status;

    const nowIso = formatTimestamp(now);
    merged.updated_at = nowIso;
    if (patch.status !== undefined) {
        merged.completed_at = patch.status === "done" ? nowIso : null;
        merged.canceled_at = patch.status === "canceled" ? nowIso : null;
    }
    return merged;
}

function validateDependsOn(issue: Issue): void {
    if (issue.depends_on.includes(issue.id)) {
        throw new StoreError(`issue ${issue.id} cannot depend on itself`);
    }
}

function buildInitialBody(title: string, description: string): string {
    // The body is concatenated directly after the closing `---` of the
    // frontmatter (which itself ends with no newline — the body owns the
    // trailing `\n`). Two leading newlines yield the canonical shape:
    //   ---
    //                          <-- blank line
    //   # title
    const desc = description.trim();
    if (desc === "") {
        return `\n\n# ${title}\n`;
    }
    return `\n\n# ${title}\n\n${desc}\n`;
}

function parseExistingComments(body: string): Comment[] {
    // Local re-implementation of the comment scan rather than depending
    // on parse.ts to keep store/parse separable (parse.ts has no view of
    // store-side concerns).
    const re = /<!--\s*comment\s+(.+?)\s*-->/g;
    const ids: Comment[] = [];
    for (let m = re.exec(body); m !== null; m = re.exec(body)) {
        const attrs: Record<string, string> = {};
        for (const kv of m[1].split(/\s+/)) {
            const eq = kv.indexOf("=");
            if (eq < 0) continue;
            attrs[kv.slice(0, eq)] = kv.slice(eq + 1);
        }
        if (attrs.id && attrs.author && attrs.at) {
            ids.push({ id: attrs.id, author: attrs.author, at: attrs.at, body: "" });
        }
    }
    return ids;
}

function defaultNextCommentId(existing: readonly Comment[]): string {
    let max = 0;
    for (const c of existing) {
        const m = /^c(\d+)$/.exec(c.id);
        if (m) {
            const n = parseInt(m[1], 10);
            if (n > max) max = n;
        }
    }
    return `c${max + 1}`;
}

function formatTimestamp(d: Date): string {
    return d.toISOString().replace(/\.\d{3}Z$/, "Z");
}

async function atomicWrite(filePath: string, contents: string): Promise<void> {
    const tmp = `${filePath}.tmp`;
    await fs.writeFile(tmp, contents, "utf-8");
    await fs.rename(tmp, filePath);
}

async function pathExists(p: string): Promise<boolean> {
    try {
        await fs.stat(p);
        return true;
    } catch (e) {
        if ((e as NodeJS.ErrnoException).code === "ENOENT") return false;
        throw e;
    }
}

/** Sort `DMN-2`, `DMN-10`, `DMN-11` rather than the lexicographic
 *  `DMN-10, DMN-11, DMN-2`. */
function naturalCompare(a: string, b: string): number {
    const splitter = /(\d+)/;
    const ap = a.split(splitter);
    const bp = b.split(splitter);
    for (let i = 0; i < Math.max(ap.length, bp.length); i++) {
        const x = ap[i] ?? "";
        const y = bp[i] ?? "";
        if (x === y) continue;
        const nx = /^\d+$/.test(x) ? parseInt(x, 10) : NaN;
        const ny = /^\d+$/.test(y) ? parseInt(y, 10) : NaN;
        if (!Number.isNaN(nx) && !Number.isNaN(ny)) {
            if (nx !== ny) return nx - ny;
        } else {
            if (x < y) return -1;
            if (x > y) return 1;
        }
    }
    return 0;
}

// Re-export error classes so consumers have one place to catch from.
export { IdAllocatorError, ParseError, SerializeError };
