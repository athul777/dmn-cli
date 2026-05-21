// TrackerProvider — dependency-inversion boundary between the orchestrator
// and the issue tracker (Linear today; a file-backed local tracker, Jira,
// GitHub Issues, Plane, Shortcut, etc. tomorrow). Today everything that
// touches issues calls `linear.ts` directly and grep's literals like
// "Queued" / "In Review" / "Done". This module defines the seam.
//
// The canonical state model is the orchestrator's lingua franca: each
// provider supplies a `statusMap` that translates these canonical states
// to/from its native vocabulary (Linear "Queued" → `queued`; Jira "To Do"
// → `queued`; GitHub Issues `open + label:queued` → `queued`).
//
// This file is types-only. Concrete providers — `LinearTrackerProvider`
// (POR-201) and `LocalTrackerProvider` (POR-202) — implement this
// interface in follow-up issues. Call-site migration (snapshot.ts, cli.ts)
// lands incrementally after that.

/**
 * Canonical orchestrator states. Every provider must map every native
 * tracker state to one of these (or omit the issue from snapshots).
 * Adding a value here is a coordinated change across all providers.
 */
export type CanonicalStatus =
    | "queued"
    | "in_progress"
    | "in_review"
    | "done"
    | "needs_human"
    | "canceled";

/**
 * Translation table from canonical → provider-native status name. The
 * provider uses this in transitionStatus() to call its native API, and
 * (inverted) when mapping fetched issues back into the canonical model.
 */
export type StatusMap = Record<CanonicalStatus, string>;

/**
 * Provider-agnostic issue shape. Every TrackerProvider returns Issues in
 * this shape regardless of the underlying tracker. Provider-specific
 * fields (Linear UUID, GitHub node id, Jira key) live in `nativeId` for
 * round-tripping back into provider API calls.
 */
export type Issue = {
    /** Public identifier callers use (e.g. "POR-200" for Linear). */
    id: string;
    /** Provider-native identifier for round-tripping into the tracker's
     *  own API (Linear UUID, Jira issue key, GitHub node id). Same as
     *  `id` for trackers without a separate internal id. */
    nativeId: string;
    title: string;
    description: string;
    status: CanonicalStatus;
    labels: string[];
    /** User identifier (email, login, or provider-native id). Null when
     *  the issue is unassigned. */
    assignee: string | null;
    /** Ids of issues that block this one (the snapshot's dep edges). */
    blockers: string[];
    /** Project identifier the issue belongs to. */
    project: string | null;
    /** Milestone / cycle identifier when the tracker supports them. */
    milestone: string | null;
    /** ISO-8601 timestamps from the tracker. `completedAt` / `canceledAt`
     *  are null for issues that have not yet reached those states. */
    createdAt: string;
    updatedAt: string;
    completedAt: string | null;
    canceledAt: string | null;
};

/** Input shape for createIssue. All fields except `title` are optional —
 *  providers pick sensible defaults (e.g. status = "queued"). */
export type CreateIssueInput = {
    title: string;
    description?: string;
    status?: CanonicalStatus;
    labels?: string[];
    assignee?: string | null;
    blockers?: string[];
    project?: string | null;
    milestone?: string | null;
};

/** Partial update applied to an existing issue. Omitted fields are left
 *  untouched. `status` is canonical; provider translates via statusMap. */
export type UpdateIssuePatch = {
    title?: string;
    description?: string;
    status?: CanonicalStatus;
    assignee?: string | null;
    milestone?: string | null;
};

/** Provider-agnostic project shape. Mirrors the on-disk local project plus
 *  an `archived_at` marker. Linear-backed providers map their own
 *  archive/state semantics into this. */
export type Project = {
    id: string;
    name: string;
    description?: string;
    createdAt: string;
    /** ISO-8601 timestamp when the project was archived; `null` while
     *  active. Linear-side semantics: populated when Linear's `archivedAt`
     *  is set. */
    archivedAt: string | null;
};

export type CreateProjectInput = {
    id: string;
    name: string;
    description?: string;
};

export type UpdateProjectPatch = {
    name?: string;
    description?: string | null;
};

/** Provider-agnostic milestone shape. */
export type Milestone = {
    id: string;
    name: string;
    project: string;
    /** YYYY-MM-DD, optional. */
    targetDate: string | null;
    description?: string;
    /** ISO-8601 timestamp when the milestone was marked complete; `null`
     *  while open. */
    completedAt: string | null;
};

export type CreateMilestoneInput = {
    id: string;
    name: string;
    project: string;
    target_date?: string;
    description?: string;
};

export type UpdateMilestonePatch = {
    name?: string;
    project?: string;
    target_date?: string | null;
    description?: string | null;
};

/**
 * The dependency-inversion boundary itself. Every method is async because
 * the local provider will round-trip to disk and remote providers to a
 * network. Return types use the canonical `Issue` shape; providers map
 * their native types into it.
 */
export interface TrackerProvider {
    /** Human-friendly tag for logs and error messages, e.g. "linear",
     *  "local". Matches the discriminant on `DmnConfig.tracker.type`. */
    readonly type: string;

    /** Snapshot-build entry point: fetch every issue in a project that
     *  the snapshot stage may need to classify (active, blocked, done,
     *  in-progress in a parallel session, …). */
    listProjectIssues(projectId: string): Promise<Issue[]>;

    /** List every issue the provider can see, regardless of project.
     *  Optional because some trackers (Linear) only expose project-scoped
     *  listing APIs; file-backed providers can enumerate the whole tree.
     *  The `dmn issue list` CLI feature-detects this method (rather than
     *  branching on provider class) to decide whether `--project` is
     *  required. */
    listAllIssues?(): Promise<Issue[]>;

    /** Fetch one issue by its public identifier. */
    getIssue(id: string): Promise<Issue>;

    /** Move an issue to a canonical status. Provider translates via its
     *  statusMap to whatever the native tracker calls that state. */
    transitionStatus(id: string, status: CanonicalStatus): Promise<void>;

    addLabel(id: string, label: string): Promise<void>;
    removeLabel(id: string, label: string): Promise<void>;
    postComment(id: string, body: string): Promise<void>;

    /** List the ids of issues that block the given issue. Equivalent to
     *  reading `issue.blockers`, but exposed as a method so providers
     *  with cheaper "just the edges" queries can avoid hydrating the
     *  full Issue payload. */
    listBlockers(id: string): Promise<string[]>;

    createIssue(input: CreateIssueInput): Promise<Issue>;
    updateIssue(id: string, patch: UpdateIssuePatch): Promise<Issue>;

    /** Replace the blocker edge set for an issue. Optional because not
     *  every tracker exposes a typed blocker-relation API — Linear has
     *  native blocker edges (a follow-up provider patch); the local
     *  tracker (POR-202) persists them in the on-disk record. The MCP
     *  `dmn_link_blocker` / `dmn_unlink_blocker` tools refuse to run
     *  against a provider that omits this method, rather than silently
     *  scribbling the new list into the issue description. */
    setBlockers?(id: string, blockers: string[]): Promise<Issue>;

    // ─── Projects ─────────────────────────────────────────────────────
    // Project/milestone management is optional on the interface because
    // the orchestrator runtime only needs status flips and labels; the
    // `dmn project` / `dmn milestone` CLI subcommands (POR-204) feature-
    // detect these and exit with a clear error against providers that
    // do not implement them. The local file-backed tracker implements
    // them fully; Linear implements reads via GraphQL and rejects writes
    // (Linear projects/milestones are managed in the Linear UI).

    listProjects?(): Promise<Project[]>;
    getProject?(id: string): Promise<Project>;
    createProject?(input: CreateProjectInput): Promise<Project>;
    updateProject?(id: string, patch: UpdateProjectPatch): Promise<Project>;
    archiveProject?(id: string): Promise<Project>;

    // ─── Milestones ───────────────────────────────────────────────────

    listMilestones?(): Promise<Milestone[]>;
    getMilestone?(id: string): Promise<Milestone>;
    createMilestone?(input: CreateMilestoneInput): Promise<Milestone>;
    updateMilestone?(id: string, patch: UpdateMilestonePatch): Promise<Milestone>;
    completeMilestone?(id: string): Promise<Milestone>;
}

/**
 * The default canonical → Linear native status mapping. Mirrors the
 * literals that snapshot.ts and cli.ts grep for today, so existing
 * Mandala/Portfolio teams keep the same behavior once linear.ts is
 * refactored onto the interface in POR-201. Projects with custom Linear
 * workflows override via `config.tracker.statusMap`.
 */
export const DEFAULT_LINEAR_STATUS_MAP: StatusMap = {
    queued: "Queued",
    in_progress: "In Progress",
    in_review: "In Review",
    done: "Done",
    needs_human: "Todo",
    canceled: "Canceled",
};

/**
 * The default canonical → local-tracker status mapping. The local
 * tracker (POR-202) stores statuses as the canonical names themselves,
 * so this is the identity map. Exposed as a constant so the validation
 * layer can hand it to providers without hardcoding strings.
 */
export const DEFAULT_LOCAL_STATUS_MAP: StatusMap = {
    queued: "queued",
    in_progress: "in_progress",
    in_review: "in_review",
    done: "done",
    needs_human: "needs_human",
    canceled: "canceled",
};
