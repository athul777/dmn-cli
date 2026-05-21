// dmn MCP server (POR-211). Exposes the configured TrackerProvider's
// read/write surface as MCP tools and resources so any MCP-capable agent
// (Claude Code, Codex, Antigravity, Cursor, Continue, Goose, …) can
// drive dmn over a typed protocol instead of shelling out to the CLI.
//
// The server is a thin shim over `TrackerProvider`: every tool delegates
// to the provider returned by `loadTracker()`, so the same code paths
// work against both the Linear and (forthcoming) local backends. The
// transport is stdio today; the McpServer instance is exported separately
// from the stdio wiring so tests can attach an in-memory transport pair.
//
// Tool surface mirrors the Linear MCP server's shape so an agent can
// switch trackers seamlessly:
//   dmn_list_issues, dmn_get_issue, dmn_create_issue, dmn_update_issue,
//   dmn_transition_status, dmn_add_comment, dmn_list_blockers,
//   dmn_link_blocker, dmn_unlink_blocker.
// Resources:
//   dmn://issues/{id}     — rendered issue body
//   dmn://projects/{id}   — project view (issue list)

import { McpServer, ResourceTemplate } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import * as z from "zod/v4";
import type {
    CanonicalStatus,
    CreateIssueInput,
    Issue,
    TrackerProvider,
    UpdateIssuePatch,
} from "../tracker/types.ts";

/** Server name + version reported in the MCP `initialize` handshake. */
export const SERVER_INFO = {
    name: "dmn",
    version: "0.0.1",
} as const;

/** The set of canonical status strings, as a Zod enum, for tool inputs. */
const canonicalStatusEnum = z.enum([
    "queued",
    "in_progress",
    "in_review",
    "done",
    "needs_human",
    "canceled",
]);

function renderIssueMarkdown(issue: Issue): string {
    const lines: string[] = [];
    lines.push(`# ${issue.id} — ${issue.title}`);
    lines.push("");
    lines.push(`- status:    ${issue.status}`);
    lines.push(`- assignee:  ${issue.assignee ?? "(unassigned)"}`);
    lines.push(`- project:   ${issue.project ?? "(none)"}`);
    lines.push(`- milestone: ${issue.milestone ?? "(none)"}`);
    lines.push(`- labels:    [${issue.labels.join(", ")}]`);
    lines.push(`- blockers:  [${issue.blockers.join(", ")}]`);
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

function renderProjectMarkdown(projectId: string, issues: Issue[]): string {
    const lines: string[] = [];
    lines.push(`# Project ${projectId}`);
    lines.push("");
    lines.push(`${issues.length} issue(s):`);
    lines.push("");
    for (const i of issues) {
        const blockers = i.blockers.length > 0
            ? ` (blocked by ${i.blockers.join(", ")})`
            : "";
        lines.push(`- **${i.id}** [${i.status}] ${i.title}${blockers}`);
    }
    return lines.join("\n");
}

function asJsonText(value: unknown): { type: "text"; text: string } {
    return { type: "text", text: JSON.stringify(value, null, 2) };
}

/** Build a configured McpServer instance bound to the given tracker. The
 *  caller is responsible for attaching a transport (stdio in production,
 *  the in-memory pair in tests) via `server.connect(transport)`. */
export function buildDmnMcpServer(tracker: TrackerProvider): McpServer {
    const server = new McpServer(SERVER_INFO);

    server.registerTool(
        "dmn_list_issues",
        {
            description:
                "List issues from a project, optionally filtered by status. Returns the canonical Issue shape (id, title, status, labels, assignee, blockers, project, milestone, timestamps).",
            inputSchema: {
                project: z.string().describe(
                    "Project identifier the tracker uses (Linear project UUID or local project slug).",
                ),
                status: canonicalStatusEnum.optional().describe(
                    "Optional canonical status filter (queued | in_progress | in_review | done | needs_human | canceled).",
                ),
            },
        },
        async ({ project, status }) => {
            const issues = await tracker.listProjectIssues(project);
            const filtered = status
                ? issues.filter((i) => i.status === status)
                : issues;
            return { content: [asJsonText(filtered)] };
        },
    );

    server.registerTool(
        "dmn_get_issue",
        {
            description:
                "Fetch a single issue by its public identifier (e.g. POR-211). Returns the full canonical Issue payload.",
            inputSchema: {
                id: z.string().describe("Public issue identifier, e.g. POR-211."),
            },
        },
        async ({ id }) => {
            const issue = await tracker.getIssue(id);
            return { content: [asJsonText(issue)] };
        },
    );

    server.registerTool(
        "dmn_create_issue",
        {
            description:
                "Create a new issue. Title is required; all other fields are optional and the tracker picks defaults (status defaults to queued).",
            inputSchema: {
                title: z.string().describe("Issue title."),
                description: z.string().optional().describe("Issue description (markdown)."),
                status: canonicalStatusEnum.optional(),
                labels: z.array(z.string()).optional(),
                assignee: z.string().nullable().optional().describe(
                    "Assignee identifier (email/login/native id) or null to leave unassigned.",
                ),
                blockers: z.array(z.string()).optional().describe(
                    "List of issue ids that block this one.",
                ),
                project: z.string().nullable().optional(),
                milestone: z.string().nullable().optional(),
            },
        },
        async (args) => {
            const input: CreateIssueInput = { title: args.title };
            if (args.description !== undefined) input.description = args.description;
            if (args.status !== undefined) input.status = args.status as CanonicalStatus;
            if (args.labels !== undefined) input.labels = args.labels;
            if (args.assignee !== undefined) input.assignee = args.assignee;
            if (args.blockers !== undefined) input.blockers = args.blockers;
            if (args.project !== undefined) input.project = args.project;
            if (args.milestone !== undefined) input.milestone = args.milestone;
            const created = await tracker.createIssue(input);
            return { content: [asJsonText(created)] };
        },
    );

    server.registerTool(
        "dmn_update_issue",
        {
            description:
                "Apply a partial update to an existing issue. Omitted fields are left untouched. For status changes prefer dmn_transition_status, which is the canonical channel.",
            inputSchema: {
                id: z.string().describe("Public issue identifier."),
                title: z.string().optional(),
                description: z.string().optional(),
                status: canonicalStatusEnum.optional(),
                assignee: z.string().nullable().optional(),
                milestone: z.string().nullable().optional(),
            },
        },
        async (args) => {
            const patch: UpdateIssuePatch = {};
            if (args.title !== undefined) patch.title = args.title;
            if (args.description !== undefined) patch.description = args.description;
            if (args.status !== undefined) patch.status = args.status as CanonicalStatus;
            if (args.assignee !== undefined) patch.assignee = args.assignee;
            if (args.milestone !== undefined) patch.milestone = args.milestone;
            const updated = await tracker.updateIssue(args.id, patch);
            return { content: [asJsonText(updated)] };
        },
    );

    server.registerTool(
        "dmn_transition_status",
        {
            description:
                "Move an issue to a canonical status. The tracker translates to its native vocabulary via the configured statusMap.",
            inputSchema: {
                id: z.string().describe("Public issue identifier."),
                to: canonicalStatusEnum.describe("Target canonical status."),
            },
        },
        async ({ id, to }) => {
            await tracker.transitionStatus(id, to as CanonicalStatus);
            return {
                content: [{ type: "text", text: `transitioned ${id} → ${to}` }],
            };
        },
    );

    server.registerTool(
        "dmn_add_comment",
        {
            description: "Post a comment on an issue.",
            inputSchema: {
                id: z.string().describe("Public issue identifier."),
                body: z.string().describe("Comment body (markdown)."),
            },
        },
        async ({ id, body }) => {
            await tracker.postComment(id, body);
            return {
                content: [{ type: "text", text: `comment posted on ${id}` }],
            };
        },
    );

    server.registerTool(
        "dmn_list_blockers",
        {
            description: "List the ids of issues that block the given issue.",
            inputSchema: {
                id: z.string().describe("Public issue identifier."),
            },
        },
        async ({ id }) => {
            const blockers = await tracker.listBlockers(id);
            return { content: [asJsonText(blockers)] };
        },
    );

    server.registerTool(
        "dmn_link_blocker",
        {
            description:
                "Add a blocker relation: `from` becomes blocked by `to`. Implemented as a patch through updateIssue's blockers field; trackers that lack a typed relation API persist this in the issue body.",
            inputSchema: {
                from: z.string().describe("Issue that will be blocked."),
                to: z.string().describe("Issue that blocks `from`."),
            },
        },
        async ({ from, to }) => {
            const issue = await tracker.getIssue(from);
            if (issue.blockers.includes(to)) {
                return {
                    content: [{
                        type: "text",
                        text: `${from} already blocked by ${to}; no change`,
                    }],
                };
            }
            const next = [...issue.blockers, to];
            const updated = await tracker.updateIssue(from, {
                description: serializeBlockersPatch(issue, next),
            });
            return { content: [asJsonText(updated)] };
        },
    );

    server.registerTool(
        "dmn_unlink_blocker",
        {
            description:
                "Remove a blocker relation: `from` is no longer blocked by `to`.",
            inputSchema: {
                from: z.string().describe("Issue currently blocked."),
                to: z.string().describe("Issue that was blocking `from`."),
            },
        },
        async ({ from, to }) => {
            const issue = await tracker.getIssue(from);
            if (!issue.blockers.includes(to)) {
                return {
                    content: [{
                        type: "text",
                        text: `${from} not blocked by ${to}; no change`,
                    }],
                };
            }
            const next = issue.blockers.filter((b) => b !== to);
            const updated = await tracker.updateIssue(from, {
                description: serializeBlockersPatch(issue, next),
            });
            return { content: [asJsonText(updated)] };
        },
    );

    server.registerResource(
        "dmn-issue",
        new ResourceTemplate("dmn://issues/{id}", { list: undefined }),
        {
            title: "dmn issue",
            description:
                "Rendered view of a dmn issue (canonical metadata plus markdown body).",
            mimeType: "text/markdown",
        },
        async (uri, variables) => {
            const id = String(variables.id);
            const issue = await tracker.getIssue(id);
            return {
                contents: [{
                    uri: uri.href,
                    mimeType: "text/markdown",
                    text: renderIssueMarkdown(issue),
                }],
            };
        },
    );

    server.registerResource(
        "dmn-project",
        new ResourceTemplate("dmn://projects/{id}", { list: undefined }),
        {
            title: "dmn project",
            description:
                "Project view: lists all issues in the project with their canonical status.",
            mimeType: "text/markdown",
        },
        async (uri, variables) => {
            const id = String(variables.id);
            const issues = await tracker.listProjectIssues(id);
            return {
                contents: [{
                    uri: uri.href,
                    mimeType: "text/markdown",
                    text: renderProjectMarkdown(id, issues),
                }],
            };
        },
    );

    return server;
}

/** Serialize the new blocker list into a description patch. The canonical
 *  UpdateIssuePatch surface (POR-200) does not include a `blockers` field
 *  — the orchestrator never mutated blockers historically — so providers
 *  that want real edge-table updates must implement it themselves. We
 *  encode the new list as a fenced block at the bottom of the
 *  description so the local tracker's parser (POR-202) can round-trip it.
 *  This is a pragmatic seam for the MCP today; replacing it with a typed
 *  `setBlockers` method on TrackerProvider is its own follow-up. */
function serializeBlockersPatch(issue: Issue, blockers: string[]): string {
    const fence = "```dmn:blockers";
    const closing = "```";
    const stripped = issue.description.replace(
        new RegExp(`\\n*${escapeRegExp(fence)}[\\s\\S]*?${escapeRegExp(closing)}\\n*$`),
        "",
    );
    const body = stripped.trimEnd();
    const block = `${fence}\n${blockers.join("\n")}\n${closing}`;
    return body.length > 0 ? `${body}\n\n${block}` : block;
}

function escapeRegExp(s: string): string {
    return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Production entrypoint: build the server bound to the tracker and wire
 *  it to a stdio transport. Returns after the connect handshake; the
 *  process stays alive because the transport keeps the stdin handle
 *  open. Callers should `await` this and then let the event loop run. */
export async function serveStdio(tracker: TrackerProvider): Promise<void> {
    const server = buildDmnMcpServer(tracker);
    const transport = new StdioServerTransport();
    await server.connect(transport);
}
