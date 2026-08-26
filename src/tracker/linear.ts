// Linear-backed TrackerProvider. Moved from `src/linear.ts` in POR-201 so
// the rest of the orchestrator interacts with the issue tracker through
// the canonical `TrackerProvider` seam instead of grep'ing Linear-specific
// literals. The legacy `src/linear.ts` keeps a re-export so consumer
// configs that imported `LinearClient` (etc.) keep working.
//
// All GraphQL queries below are preserved verbatim from the pre-refactor
// `src/linear.ts` — only the surface shape changed. We deliberately do
// NOT depend on the Linear MCP server: the host orchestrator runs outside
// any container and needs a path that does not require a live MCP
// connection. The skills inside containers continue to use MCP — this is
// only for the host's status flips, snapshots, and escalations.

import {
    DEFAULT_LINEAR_STATUS_MAP,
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

const LINEAR_GRAPHQL_URL = "https://api.linear.app/graphql";

export type LinearClient = {
    token: string;
    fetch?: typeof fetch;
};

type GraphqlError = { message: string };

/** Legacy fully-hydrated Linear issue record. Pre-refactor callers held
 *  the Linear UUID, team UUID, and label-id list directly; the canonical
 *  `Issue` shape omits them by design. Exposed here for the backwards-
 *  compat shim in `src/linear.ts`. */
export type IssueRef = {
    uuid: string;
    identifier: string;
    title: string;
    teamId: string;
    teamKey: string;
    stateName: string;
    labelIds: string[];
};

async function gql<T>(
    client: LinearClient,
    query: string,
    variables: Record<string, unknown>,
): Promise<T> {
    const fetchImpl = client.fetch ?? fetch;
    const res = await fetchImpl(LINEAR_GRAPHQL_URL, {
        method: "POST",
        headers: {
            "Content-Type": "application/json",
            "Authorization": client.token,
        },
        body: JSON.stringify({ query, variables }),
    });
    if (!res.ok) {
        throw new Error(`Linear API HTTP ${res.status}: ${await res.text()}`);
    }
    const json = await res.json() as {
        data?: T;
        errors?: GraphqlError[];
    };
    if (json.errors && json.errors.length > 0) {
        throw new Error(
            `Linear GraphQL errors: ${
                json.errors.map((e) => e.message).join("; ")
            }`,
        );
    }
    if (json.data === undefined) {
        throw new Error("Linear GraphQL response missing data");
    }
    return json.data;
}

/** Linear-backed concrete implementation of TrackerProvider. The class is
 *  stateless beyond the auth client and statusMap — every call round-trips
 *  to Linear's GraphQL API. Construct via `loadTracker()` so the statusMap
 *  fallback (DEFAULT_LINEAR_STATUS_MAP) is applied uniformly. */
export class LinearTrackerProvider implements TrackerProvider {
    readonly type = "linear" as const;
    private readonly client: LinearClient;
    private readonly statusMap: StatusMap;
    /** native (Linear) → canonical, inverted once at construction time so
     *  hot-path lookups in `listProjectIssues`/`getIssue` are O(1). */
    private readonly nativeToCanonical: Map<string, CanonicalStatus>;

    constructor(opts: {
        client: LinearClient;
        statusMap?: StatusMap;
    }) {
        this.client = opts.client;
        this.statusMap = opts.statusMap ?? DEFAULT_LINEAR_STATUS_MAP;
        this.nativeToCanonical = new Map();
        for (const k of Object.keys(this.statusMap) as CanonicalStatus[]) {
            this.nativeToCanonical.set(this.statusMap[k], k);
        }
    }

    /** Translate canonical → native using the configured statusMap.
     *  Throws when the canonical key is missing (the typesystem rejects
     *  this at compile-time for callers using `CanonicalStatus`). */
    toNativeStatus(status: CanonicalStatus): string {
        const native = this.statusMap[status];
        if (!native) {
            throw new Error(
                `LinearTrackerProvider: no native status mapped for canonical '${status}'`,
            );
        }
        return native;
    }

    /** Translate native (Linear state name) → canonical via the inverted
     *  statusMap. Returns null when the Linear state has no canonical
     *  mapping — e.g. "Backlog" or "Triage" with the default map; callers
     *  use this to skip out-of-model issues (snapshot's Backlog-skip
     *  behaviour). */
    toCanonicalStatus(nativeStateName: string): CanonicalStatus | null {
        return this.nativeToCanonical.get(nativeStateName) ?? null;
    }

    async listProjectIssues(projectId: string): Promise<Issue[]> {
        const query = `
            query ProjectSnapshot($projectId: String!) {
                project(id: $projectId) {
                    issues(first: 50) {
                        nodes {
                            id
                            identifier
                            title
                            description
                            state { name }
                            assignee { email }
                            team { id key }
                            labels { nodes { id name } }
                            project { id }
                            projectMilestone { id }
                            createdAt
                            updatedAt
                            completedAt
                            canceledAt
                            inverseRelations {
                                nodes {
                                    type
                                    issue { identifier }
                                }
                            }
                        }
                    }
                }
            }
        `;
        type Response = {
            project: {
                issues: {
                    nodes: Array<{
                        id: string;
                        identifier: string;
                        title: string;
                        description: string | null;
                        state: { name: string };
                        assignee: { email: string | null } | null;
                        team: { id: string; key: string };
                        labels: { nodes: Array<{ id: string; name: string }> };
                        project: { id: string } | null;
                        projectMilestone: { id: string } | null;
                        createdAt: string;
                        updatedAt: string;
                        completedAt: string | null;
                        canceledAt: string | null;
                        inverseRelations: {
                            nodes: Array<{
                                type: string;
                                issue: { identifier: string };
                            }>;
                        };
                    }>;
                };
            } | null;
        };
        const data = await gql<Response>(this.client, query, { projectId });
        if (!data.project) {
            throw new Error(`Linear project not found: ${projectId}`);
        }
        const out: Issue[] = [];
        for (const n of data.project.issues.nodes) {
            const status = this.toCanonicalStatus(n.state.name);
            // Skip issues with no canonical mapping (Backlog, Triage, etc.).
            // Snapshot relied on this skip behaviour pre-refactor via an
            // explicit "Backlog → continue" branch.
            if (status === null) continue;
            out.push({
                id: n.identifier,
                nativeId: n.id,
                title: n.title,
                description: n.description ?? "",
                status,
                labels: n.labels.nodes.map((l) => l.name),
                assignee: n.assignee?.email ?? null,
                blockers: n.inverseRelations.nodes
                    .filter((r) => r.type === "blocks")
                    .map((r) => r.issue.identifier),
                project: n.project?.id ?? null,
                milestone: n.projectMilestone?.id ?? null,
                createdAt: n.createdAt,
                updatedAt: n.updatedAt,
                completedAt: n.completedAt,
                canceledAt: n.canceledAt,
            });
        }
        return out;
    }

    async getIssue(id: string): Promise<Issue> {
        const ref = await this.fetchIssueByIdentifier(id);
        const status = this.toCanonicalStatus(ref.stateName);
        if (status === null) {
            throw new Error(
                `Linear state '${ref.stateName}' for ${id} has no canonical mapping in statusMap`,
            );
        }
        // Fetch the richer fields the canonical Issue exposes — these are
        // not used by every caller (cli.ts only reads id/title/status), so
        // an additional round-trip is acceptable here.
        const query = `
            query IssueDetail($id: String!) {
                issue(id: $id) {
                    description
                    assignee { email }
                    project { id }
                    projectMilestone { id }
                    labels { nodes { name } }
                    createdAt
                    updatedAt
                    completedAt
                    canceledAt
                    inverseRelations {
                        nodes {
                            type
                            issue { identifier }
                        }
                    }
                }
            }
        `;
        type Response = {
            issue: {
                description: string | null;
                assignee: { email: string | null } | null;
                project: { id: string } | null;
                projectMilestone: { id: string } | null;
                labels: { nodes: Array<{ name: string }> };
                createdAt: string;
                updatedAt: string;
                completedAt: string | null;
                canceledAt: string | null;
                inverseRelations: {
                    nodes: Array<{ type: string; issue: { identifier: string } }>;
                };
            } | null;
        };
        const data = await gql<Response>(this.client, query, { id: ref.uuid });
        if (!data.issue) {
            throw new Error(`Linear issue not found by uuid: ${ref.uuid}`);
        }
        return {
            id: ref.identifier,
            nativeId: ref.uuid,
            title: ref.title,
            description: data.issue.description ?? "",
            status,
            labels: data.issue.labels.nodes.map((l) => l.name),
            assignee: data.issue.assignee?.email ?? null,
            blockers: data.issue.inverseRelations.nodes
                .filter((r) => r.type === "blocks")
                .map((r) => r.issue.identifier),
            project: data.issue.project?.id ?? null,
            milestone: data.issue.projectMilestone?.id ?? null,
            createdAt: data.issue.createdAt,
            updatedAt: data.issue.updatedAt,
            completedAt: data.issue.completedAt,
            canceledAt: data.issue.canceledAt,
        };
    }

    async transitionStatus(id: string, status: CanonicalStatus): Promise<void> {
        const ref = await this.fetchIssueByIdentifier(id);
        const stateId = await this.findStateIdByName(
            ref.teamId,
            this.toNativeStatus(status),
        );
        const mutation = `
            mutation IssueUpdate($id: String!, $input: IssueUpdateInput!) {
                issueUpdate(id: $id, input: $input) { success }
            }
        `;
        await gql(this.client, mutation, {
            id: ref.uuid,
            input: { stateId },
        });
    }

    async addLabel(id: string, label: string): Promise<void> {
        const ref = await this.fetchIssueByIdentifier(id);
        const labelId = await this.findOrCreateLabel(ref.teamId, label);
        if (ref.labelIds.includes(labelId)) return;
        const nextLabelIds = [...ref.labelIds, labelId];
        const mutation = `
            mutation IssueUpdate($id: String!, $input: IssueUpdateInput!) {
                issueUpdate(id: $id, input: $input) { success }
            }
        `;
        await gql(this.client, mutation, {
            id: ref.uuid,
            input: { labelIds: nextLabelIds },
        });
    }

    async removeLabel(id: string, label: string): Promise<void> {
        const ref = await this.fetchIssueByIdentifier(id);
        const labelId = await this.findLabelId(ref.teamId, label);
        if (labelId === null) return;
        if (!ref.labelIds.includes(labelId)) return;
        const nextLabelIds = ref.labelIds.filter((lid) => lid !== labelId);
        const mutation = `
            mutation IssueUpdate($id: String!, $input: IssueUpdateInput!) {
                issueUpdate(id: $id, input: $input) { success }
            }
        `;
        await gql(this.client, mutation, {
            id: ref.uuid,
            input: { labelIds: nextLabelIds },
        });
    }

    async postComment(id: string, body: string): Promise<void> {
        const ref = await this.fetchIssueByIdentifier(id);
        const mutation = `
            mutation CommentCreate($input: CommentCreateInput!) {
                commentCreate(input: $input) { success }
            }
        `;
        await gql(this.client, mutation, {
            input: { issueId: ref.uuid, body },
        });
    }

    async listBlockers(id: string): Promise<string[]> {
        const ref = await this.fetchIssueByIdentifier(id);
        const query = `
            query IssueBlockers($id: String!) {
                issue(id: $id) {
                    inverseRelations {
                        nodes {
                            type
                            issue { identifier }
                        }
                    }
                }
            }
        `;
        type Response = {
            issue: {
                inverseRelations: {
                    nodes: Array<{ type: string; issue: { identifier: string } }>;
                };
            } | null;
        };
        const data = await gql<Response>(this.client, query, { id: ref.uuid });
        if (!data.issue) return [];
        return data.issue.inverseRelations.nodes
            .filter((r) => r.type === "blocks")
            .map((r) => r.issue.identifier);
    }

    async createIssue(_input: CreateIssueInput): Promise<Issue> {
        throw new Error(
            "LinearTrackerProvider.createIssue is not implemented; orchestrator does not create Linear issues today.",
        );
    }

    async updateIssue(_id: string, _patch: UpdateIssuePatch): Promise<Issue> {
        throw new Error(
            "LinearTrackerProvider.updateIssue is not implemented; orchestrator uses transitionStatus/addLabel/removeLabel for the patches it needs today.",
        );
    }

    // ─── projects ──────────────────────────────────────────────────────
    // Reads are implemented via GraphQL. Writes throw — Linear projects
    // and milestones are managed in the Linear UI; dmn does not
    // programmatically create or modify them. Same pattern as
    // createIssue / updateIssue above.

    async listProjects(): Promise<Project[]> {
        const query = `
            query Projects {
                projects(first: 250) {
                    nodes {
                        id
                        name
                        description
                        createdAt
                        archivedAt
                    }
                }
            }
        `;
        type Response = {
            projects: {
                nodes: Array<{
                    id: string;
                    name: string;
                    description: string | null;
                    createdAt: string;
                    archivedAt: string | null;
                }>;
            };
        };
        const data = await gql<Response>(this.client, query, {});
        return data.projects.nodes.map(toCanonicalProject);
    }

    async getProject(id: string): Promise<Project> {
        const query = `
            query Project($id: String!) {
                project(id: $id) {
                    id
                    name
                    description
                    createdAt
                    archivedAt
                }
            }
        `;
        type Response = {
            project: {
                id: string;
                name: string;
                description: string | null;
                createdAt: string;
                archivedAt: string | null;
            } | null;
        };
        const data = await gql<Response>(this.client, query, { id });
        if (!data.project) {
            throw new Error(`Linear project not found: ${id}`);
        }
        return toCanonicalProject(data.project);
    }

    async createProject(_input: CreateProjectInput): Promise<Project> {
        throw new Error(
            "LinearTrackerProvider.createProject is not implemented; create projects in the Linear UI.",
        );
    }

    async updateProject(_id: string, _patch: UpdateProjectPatch): Promise<Project> {
        throw new Error(
            "LinearTrackerProvider.updateProject is not implemented; edit projects in the Linear UI.",
        );
    }

    async archiveProject(_id: string): Promise<Project> {
        throw new Error(
            "LinearTrackerProvider.archiveProject is not implemented; archive projects in the Linear UI.",
        );
    }

    // ─── milestones ────────────────────────────────────────────────────

    async listMilestones(): Promise<Milestone[]> {
        const query = `
            query Milestones {
                projectMilestones(first: 250) {
                    nodes {
                        id
                        name
                        description
                        targetDate
                        status
                        updatedAt
                        project { id }
                    }
                }
            }
        `;
        type Response = {
            projectMilestones: {
                nodes: Array<{
                    id: string;
                    name: string;
                    description: string | null;
                    targetDate: string | null;
                    status: string;
                    updatedAt: string;
                    project: { id: string };
                }>;
            };
        };
        const data = await gql<Response>(this.client, query, {});
        return data.projectMilestones.nodes.map(toCanonicalMilestone);
    }

    async getMilestone(id: string): Promise<Milestone> {
        const query = `
            query Milestone($id: String!) {
                projectMilestone(id: $id) {
                    id
                    name
                    description
                    targetDate
                    status
                    updatedAt
                    project { id }
                }
            }
        `;
        type Response = {
            projectMilestone: {
                id: string;
                name: string;
                description: string | null;
                targetDate: string | null;
                status: string;
                updatedAt: string;
                project: { id: string };
            } | null;
        };
        const data = await gql<Response>(this.client, query, { id });
        if (!data.projectMilestone) {
            throw new Error(`Linear milestone not found: ${id}`);
        }
        return toCanonicalMilestone(data.projectMilestone);
    }

    async createMilestone(_input: CreateMilestoneInput): Promise<Milestone> {
        throw new Error(
            "LinearTrackerProvider.createMilestone is not implemented; create milestones in the Linear UI.",
        );
    }

    async updateMilestone(_id: string, _patch: UpdateMilestonePatch): Promise<Milestone> {
        throw new Error(
            "LinearTrackerProvider.updateMilestone is not implemented; edit milestones in the Linear UI.",
        );
    }

    async completeMilestone(_id: string): Promise<Milestone> {
        throw new Error(
            "LinearTrackerProvider.completeMilestone is not implemented; complete milestones in the Linear UI.",
        );
    }

    /** Post a Linear project update. Not part of the TrackerProvider
     *  interface — Linear-specific entrypoint that the run-phase finalizer
     *  calls to surface "phase complete, here are the stats" in the project
     *  feed without spamming each issue's comment thread. Callers narrow
     *  on `tracker.type === "linear"` before invoking. */
    async postProjectUpdate(projectId: string, body: string): Promise<void> {
        const mutation = `
            mutation ProjectUpdateCreate($input: ProjectUpdateCreateInput!) {
                projectUpdateCreate(input: $input) { success }
            }
        `;
        await gql(this.client, mutation, {
            input: { projectId, body },
        });
    }

    // ─── private helpers ──────────────────────────────────────────────

    private async fetchIssueByIdentifier(identifier: string): Promise<IssueRef> {
        const m = identifier.match(/^([A-Z]+)-(\d+)$/);
        if (!m) {
            throw new Error(`Invalid Linear identifier: ${identifier}`);
        }
        const teamKey = m[1];
        const number = parseInt(m[2], 10);
        const query = `
            query Issue($number: Float!, $teamKey: String!) {
                issues(filter: { number: { eq: $number }, team: { key: { eq: $teamKey } } }) {
                    nodes {
                        id
                        identifier
                        title
                        state { name }
                        team { id key }
                        labels { nodes { id } }
                    }
                }
            }
        `;
        type Response = {
            issues: {
                nodes: Array<{
                    id: string;
                    identifier: string;
                    title: string;
                    state: { name: string };
                    team: { id: string; key: string };
                    labels: { nodes: Array<{ id: string }> };
                }>;
            };
        };
        const data = await gql<Response>(this.client, query, { number, teamKey });
        const node = data.issues.nodes[0];
        if (!node) {
            throw new Error(`Issue ${identifier} not found in Linear`);
        }
        return {
            uuid: node.id,
            identifier: node.identifier,
            title: node.title,
            teamId: node.team.id,
            teamKey: node.team.key,
            stateName: node.state.name,
            labelIds: node.labels.nodes.map((n) => n.id),
        };
    }

    private async findStateIdByName(
        teamId: string,
        name: string,
    ): Promise<string> {
        const query = `
            query TeamStates($teamId: String!) {
                team(id: $teamId) {
                    states { nodes { id name } }
                }
            }
        `;
        type Response = {
            team: { states: { nodes: Array<{ id: string; name: string }> } };
        };
        const data = await gql<Response>(this.client, query, { teamId });
        const match = data.team.states.nodes.find((n) => n.name === name);
        if (!match) {
            throw new Error(
                `Linear workflow state not found: '${name}' (team ${teamId})`,
            );
        }
        return match.id;
    }

    private async findLabelId(
        teamId: string,
        name: string,
    ): Promise<string | null> {
        const query = `
            query LabelByName($teamId: ID!, $name: String!) {
                issueLabels(filter: { team: { id: { eq: $teamId } }, name: { eq: $name } }) {
                    nodes { id }
                }
            }
        `;
        type Response = { issueLabels: { nodes: Array<{ id: string }> } };
        const data = await gql<Response>(this.client, query, { teamId, name });
        return data.issueLabels.nodes[0]?.id ?? null;
    }

    private async findOrCreateLabel(
        teamId: string,
        name: string,
    ): Promise<string> {
        const existing = await this.findLabelId(teamId, name);
        if (existing) return existing;
        const mutation = `
            mutation IssueLabelCreate($input: IssueLabelCreateInput!) {
                issueLabelCreate(input: $input) {
                    success
                    issueLabel { id }
                }
            }
        `;
        type CreateResponse = {
            issueLabelCreate: { success: boolean; issueLabel: { id: string } };
        };
        const created = await gql<CreateResponse>(this.client, mutation, {
            input: { name, teamId },
        });
        return created.issueLabelCreate.issueLabel.id;
    }
}

function toCanonicalProject(p: {
    id: string;
    name: string;
    description: string | null;
    createdAt: string;
    archivedAt: string | null;
}): Project {
    const out: Project = {
        id: p.id,
        name: p.name,
        createdAt: p.createdAt,
        archivedAt: p.archivedAt,
    };
    if (p.description) out.description = p.description;
    return out;
}

/** Linear replaced ProjectMilestone.completedAt with a `status` enum
 *  (unstarted | next | overdue | done). The canonical shape keeps
 *  `completedAt` as the done marker, so a done milestone borrows
 *  `updatedAt` as its best-available completion timestamp. */
function toCanonicalMilestone(m: {
    id: string;
    name: string;
    description: string | null;
    targetDate: string | null;
    status: string;
    updatedAt: string;
    project: { id: string };
}): Milestone {
    const out: Milestone = {
        id: m.id,
        name: m.name,
        project: m.project.id,
        targetDate: m.targetDate,
        completedAt: m.status === "done" ? m.updatedAt : null,
    };
    if (m.description) out.description = m.description;
    return out;
}
