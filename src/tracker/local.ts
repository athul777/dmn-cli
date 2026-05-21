// Local-tracker-backed TrackerProvider. Wraps the file-backed `LocalStore`
// (POR-199) so the orchestrator can drive a project end-to-end with zero
// external dependencies — issues live in `.dmn/issues/`, blockers are the
// on-disk `depends_on` field, status transitions are atomic markdown
// rewrites.
//
// Translation strategy: the local schema's snake_case shape (`depends_on`,
// `created_at`, …) maps trivially onto the canonical `Issue` shape; this
// module is a thin field-renaming layer plus a few small enrichments:
//
//   * `nativeId` is the same as `id` — the local tracker has no separate
//     internal identifier.
//   * `blockers` is sourced from `depends_on`.
//   * `description` is the body markdown with the leading `# title`
//     heading stripped, matching what Linear returns in its `description`
//     field. The title lives in `Issue.title`, so the heading would be
//     duplicate context for downstream consumers.
//
// Status mapping: the default `DEFAULT_LOCAL_STATUS_MAP` is the identity
// map (canonical names == on-disk names); workflows can override via
// `dmn.config.ts → tracker.statusMap`.

import { LocalStore } from "./local/store.ts";
import type {
    Issue as LocalIssue,
    Milestone as LocalMilestone,
    Project as LocalProject,
} from "./local/types.ts";
import {
    DEFAULT_LOCAL_STATUS_MAP,
    type CanonicalStatus,
    type CreateIssueInput,
    type CreateMilestoneInput,
    type CreateProjectInput,
    type Issue,
    type Milestone,
    type Project,
    type StatusMap,
    type TrackerProvider,
    type UpdateIssuePatch,
    type UpdateMilestonePatch,
    type UpdateProjectPatch,
} from "./types.ts";

/** Default author for orchestrator-posted comments. The local tracker
 *  requires an author on every comment marker, but the canonical
 *  `postComment(id, body)` API doesn't carry that context. We default to
 *  a stable system-actor name so review feedback / escalations show up
 *  with a consistent attribution in the issue file. Override via the
 *  constructor's `commentAuthor` option when a different attribution is
 *  desired. */
const DEFAULT_COMMENT_AUTHOR = "dmn";

export type LocalTrackerProviderOptions = {
    /** Repo root containing the `.dmn/` directory. */
    root: string;
    /** Team prefix used by the id allocator for new issues (e.g. `DMN`). */
    teamKey: string;
    /** Canonical → native status map. Defaults to the identity map. */
    statusMap?: StatusMap;
    /** Author attached to comments posted via `postComment()`. */
    commentAuthor?: string;
    /** Clock override for tests. Forwarded to the underlying `LocalStore`. */
    now?: () => Date;
};

/** File-backed concrete TrackerProvider. All operations round-trip
 *  through `LocalStore`, which serialises atomic writes via `<file>.tmp`
 *  + rename so concurrent reads never see a partial file. */
export class LocalTrackerProvider implements TrackerProvider {
    readonly type = "local" as const;
    readonly store: LocalStore;
    private readonly statusMap: StatusMap;
    private readonly commentAuthor: string;

    constructor(opts: LocalTrackerProviderOptions) {
        this.store = new LocalStore({
            root: opts.root,
            teamKey: opts.teamKey,
            now: opts.now,
        });
        this.statusMap = opts.statusMap ?? DEFAULT_LOCAL_STATUS_MAP;
        this.commentAuthor = opts.commentAuthor ?? DEFAULT_COMMENT_AUTHOR;
    }

    /** Returns every issue whose frontmatter `project:` field matches
     *  `projectId`. The local store reads each `.dmn/issues/<id>.md`
     *  sequentially — fine for a v1 single-machine tracker; sharding is
     *  out of scope until project sizes warrant it. */
    async listProjectIssues(projectId: string): Promise<Issue[]> {
        const localIssues = await this.store.listIssues({ project: projectId });
        return localIssues.map(toCanonicalIssue);
    }

    /** List every issue in the .dmn/ tree regardless of project. Not part
     *  of the canonical `TrackerProvider` interface — exposed so the
     *  `dmn issue list` CLI (with no `--project` flag) can enumerate every
     *  issue, which is meaningful for a file-backed tracker but not for
     *  Linear (whose listing API is project-scoped). */
    async listAllIssues(): Promise<Issue[]> {
        const localIssues = await this.store.listIssues({});
        return localIssues.map(toCanonicalIssue);
    }

    async getIssue(id: string): Promise<Issue> {
        return toCanonicalIssue(await this.store.getIssue(id));
    }

    async transitionStatus(id: string, status: CanonicalStatus): Promise<void> {
        await this.store.transitionStatus(id, status);
    }

    async addLabel(id: string, label: string): Promise<void> {
        const local = await this.store.getIssue(id);
        if (local.labels.includes(label)) return;
        await this.store.updateIssue(id, { labels: [...local.labels, label] });
    }

    async removeLabel(id: string, label: string): Promise<void> {
        const local = await this.store.getIssue(id);
        if (!local.labels.includes(label)) return;
        await this.store.updateIssue(id, {
            labels: local.labels.filter((l) => l !== label),
        });
    }

    /** Append a `<!-- comment … -->` marker to the issue body. Uses the
     *  configured `commentAuthor` (default `"dmn"`) because the canonical
     *  TrackerProvider API carries no per-call author. */
    async postComment(id: string, body: string): Promise<void> {
        await this.store.addComment(id, {
            author: this.commentAuthor,
            body,
        });
    }

    async listBlockers(id: string): Promise<string[]> {
        const local = await this.store.getIssue(id);
        return [...local.depends_on];
    }

    async createIssue(input: CreateIssueInput): Promise<Issue> {
        const created = await this.store.createIssue({
            title: input.title,
            description: input.description,
            status: input.status,
            labels: input.labels,
            assignee: input.assignee,
            project: input.project,
            milestone: input.milestone,
            depends_on: input.blockers,
        });
        return toCanonicalIssue(created);
    }

    /** Apply a partial update. When `patch.description` is set, the body
     *  is rewritten as `\n\n# <title>\n\n<description>\n` — this is
     *  destructive over the existing `## Comments` section. Callers
     *  preserving comments should use `postComment()` instead of routing
     *  a new body through this path. */
    async updateIssue(id: string, patch: UpdateIssuePatch): Promise<Issue> {
        const localPatch: Parameters<LocalStore["updateIssue"]>[1] = {};
        if (patch.title !== undefined) localPatch.title = patch.title;
        if (patch.status !== undefined) localPatch.status = patch.status;
        if (patch.assignee !== undefined) localPatch.assignee = patch.assignee;
        if (patch.milestone !== undefined) localPatch.milestone = patch.milestone;
        if (patch.description !== undefined) {
            const existing = await this.store.getIssue(id);
            const effectiveTitle = patch.title ?? existing.title;
            localPatch.body = buildBody(effectiveTitle, patch.description);
        }
        const updated = await this.store.updateIssue(id, localPatch);
        return toCanonicalIssue(updated);
    }

    /** Replace the on-disk `depends_on` array. The optional
     *  `TrackerProvider.setBlockers` is implemented because the local
     *  schema persists blockers as a typed frontmatter list — there is no
     *  risk of scribbling them into the body. */
    async setBlockers(id: string, blockers: string[]): Promise<Issue> {
        const updated = await this.store.updateIssue(id, {
            depends_on: [...blockers],
        });
        return toCanonicalIssue(updated);
    }

    // ─── projects ──────────────────────────────────────────────────────

    async listProjects(): Promise<Project[]> {
        const locals = await this.store.listProjects();
        return locals.map(toCanonicalProject);
    }

    async getProject(id: string): Promise<Project> {
        return toCanonicalProject(await this.store.getProject(id));
    }

    async createProject(input: CreateProjectInput): Promise<Project> {
        const created = await this.store.createProject({
            id: input.id,
            name: input.name,
            description: input.description,
        });
        return toCanonicalProject(created);
    }

    async updateProject(id: string, patch: UpdateProjectPatch): Promise<Project> {
        const updated = await this.store.updateProject(id, {
            name: patch.name,
            description: patch.description,
        });
        return toCanonicalProject(updated);
    }

    async archiveProject(id: string): Promise<Project> {
        return toCanonicalProject(await this.store.archiveProject(id));
    }

    // ─── milestones ────────────────────────────────────────────────────

    async listMilestones(): Promise<Milestone[]> {
        const locals = await this.store.listMilestones();
        return locals.map(toCanonicalMilestone);
    }

    async getMilestone(id: string): Promise<Milestone> {
        return toCanonicalMilestone(await this.store.getMilestone(id));
    }

    async createMilestone(input: CreateMilestoneInput): Promise<Milestone> {
        const created = await this.store.createMilestone({
            id: input.id,
            name: input.name,
            project: input.project,
            target_date: input.target_date,
            description: input.description,
        });
        return toCanonicalMilestone(created);
    }

    async updateMilestone(id: string, patch: UpdateMilestonePatch): Promise<Milestone> {
        const updated = await this.store.updateMilestone(id, {
            name: patch.name,
            project: patch.project,
            target_date: patch.target_date,
            description: patch.description,
        });
        return toCanonicalMilestone(updated);
    }

    async completeMilestone(id: string): Promise<Milestone> {
        return toCanonicalMilestone(await this.store.completeMilestone(id));
    }

    /** Canonical → native translation. The local tracker stores statuses
     *  as the canonical names themselves under the default map; exposed
     *  for parity with `LinearTrackerProvider.toNativeStatus`. */
    toNativeStatus(status: CanonicalStatus): string {
        const native = this.statusMap[status];
        if (!native) {
            throw new Error(
                `LocalTrackerProvider: no native status mapped for canonical '${status}'`,
            );
        }
        return native;
    }
}

function toCanonicalIssue(local: LocalIssue): Issue {
    return {
        id: local.id,
        nativeId: local.id,
        title: local.title,
        description: stripTitleHeading(local.body, local.title),
        status: local.status,
        labels: [...local.labels],
        assignee: local.assignee,
        blockers: [...local.depends_on],
        project: local.project,
        milestone: local.milestone,
        createdAt: local.created_at,
        updatedAt: local.updated_at,
        completedAt: local.completed_at,
        canceledAt: local.canceled_at,
    };
}

function stripTitleHeading(body: string, title: string): string {
    const leading = body.replace(/^\n+/, "");
    const heading = `# ${title}`;
    if (leading.startsWith(`${heading}\n`)) {
        return leading.slice(heading.length + 1).replace(/^\n+/, "");
    }
    if (leading === heading) return "";
    return leading;
}

function buildBody(title: string, description: string): string {
    const desc = description.trim();
    if (desc === "") return `\n\n# ${title}\n`;
    return `\n\n# ${title}\n\n${desc}\n`;
}

function toCanonicalProject(local: LocalProject): Project {
    const out: Project = {
        id: local.id,
        name: local.name,
        createdAt: local.created_at,
        archivedAt: local.archived_at ?? null,
    };
    if (local.description !== undefined) out.description = local.description;
    return out;
}

function toCanonicalMilestone(local: LocalMilestone): Milestone {
    const out: Milestone = {
        id: local.id,
        name: local.name,
        project: local.project,
        targetDate: local.target_date ?? null,
        completedAt: local.completed_at ?? null,
    };
    if (local.description !== undefined) out.description = local.description;
    return out;
}
