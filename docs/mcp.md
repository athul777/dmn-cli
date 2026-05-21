# `dmn mcp serve` — MCP server

`dmn mcp serve` runs a stdio-based [Model Context
Protocol](https://modelcontextprotocol.io) server that exposes the
configured `TrackerProvider`'s read/write surface as typed tool calls and
browsable resources.

Any MCP-capable agent — Claude Code, Codex, Antigravity, Cursor,
Continue, Goose, … — can attach the dmn MCP and read or modify issues,
projects, and milestones through the protocol instead of shelling out to
the CLI. The same library powers the CLI, the MCP server, and the
orchestrator, so the server is a thin shim on top of `loadTracker()`.

The MCP shape mirrors Linear's hosted MCP server where the operations
overlap, so agents that already know `linear_get_issue` /
`linear_update_issue` can switch trackers with minimal prompt changes.

## Running

```bash
# Inside a project with a dmn.config.ts (and a LINEAR_API_TOKEN if the
# tracker is "linear")
LINEAR_API_TOKEN=lin_… dmn mcp serve
```

The server speaks stdio JSON-RPC, so an interactive shell is not the
right place to launch it — register it with an MCP-capable agent instead
(see below).

## Tools

| Tool                     | Behavior                                                                                       |
| ------------------------ | ---------------------------------------------------------------------------------------------- |
| `dmn_list_issues`        | List issues in a project (`project`), optionally filtered by canonical `status`.                |
| `dmn_get_issue`          | Fetch a single issue by id (e.g. `POR-211`).                                                    |
| `dmn_create_issue`       | Create a new issue. `title` required; everything else optional.                                 |
| `dmn_update_issue`       | Partial update (`title`, `description`, `status`, `assignee`, `milestone`).                     |
| `dmn_transition_status`  | Move an issue to a canonical status — the tracker maps to its native vocabulary via `statusMap`. |
| `dmn_add_comment`        | Post a comment on an issue.                                                                     |
| `dmn_list_blockers`      | List the ids of issues that block the given issue.                                              |
| `dmn_link_blocker`       | Add a blocker edge (`from` becomes blocked by `to`). Idempotent.                                |
| `dmn_unlink_blocker`     | Remove a blocker edge. Idempotent.                                                              |

The canonical status enum is the same one used by the orchestrator:
`queued`, `in_progress`, `in_review`, `done`, `needs_human`, `canceled`.

## Resources

| URI template            | What it returns                                                |
| ----------------------- | -------------------------------------------------------------- |
| `dmn://issues/{id}`     | Rendered issue (canonical metadata + markdown body).            |
| `dmn://projects/{id}`   | Project view: list of issues with status, title, and blockers. |

Resources are read-only views — they exist so an agent that wants to
"show me POR-211" gets a structured rendering without invoking a tool
and parsing the JSON.

## Registering with agents

The exact registration UX varies per host, but every MCP-capable agent
supports the same underlying transport (stdio command). The snippets
below all assume `dmn` is on `$PATH` and that the project's environment
(e.g. `LINEAR_API_TOKEN`) is forwarded.

### Claude Code (`.mcp.json` or `--mcp-config`)

```json
{
  "mcpServers": {
    "dmn": {
      "command": "dmn",
      "args": ["mcp", "serve"]
    }
  }
}
```

Drop this in your project's `.mcp.json` and Claude Code will spawn `dmn
mcp serve` on session start. Tools appear as `mcp__dmn__dmn_get_issue`,
etc.

### Codex (`~/.codex/config.toml`)

```toml
[mcp_servers.dmn]
command = "dmn"
args = ["mcp", "serve"]
```

### Antigravity (`mcp.json` under the workspace settings)

```json
{
  "servers": {
    "dmn": {
      "command": "dmn",
      "args": ["mcp", "serve"]
    }
  }
}
```

### Cursor / Continue / Goose

All three accept the same `command` + `args` shape under their own
`mcpServers` (Cursor / Continue) or `mcp` (Goose) keys. Refer to each
host's documentation for the exact JSON path.

## Inside a dmn runner container

The orchestrator's per-step skill system already knows how to attach an
MCP server to a runner container — see `templates/skills/dmn-tracker.yml`.
That skill resolves to `dmn mcp serve`, so an agent running inside a dmn
container can read other dmn issues over MCP. This is the recommended
plumbing for cross-issue reads (e.g. an implement step that needs to
look up a sibling ticket's acceptance criteria).

## What's not here yet

* Project / milestone tools: `dmn_list_projects`, `dmn_get_project`,
  `dmn_create_project`, `dmn_list_milestones`, `dmn_get_milestone`.
  The POR-211 spec listed these but they need a matching extension of
  `TrackerProvider` (POR-200) plus a concrete implementation on
  `LinearTrackerProvider` (POR-201), so they ship in a follow-up
  alongside that interface extension. The `dmn://projects/{id}` resource
  is implemented in this PR and covers the read-side use case for now.
* Typed blocker mutations (`TrackerProvider.setBlockers`) backed by the
  Linear provider. `dmn_link_blocker` / `dmn_unlink_blocker` are wired
  to a capability check today; they refuse to run when the configured
  tracker doesn't implement `setBlockers`, rather than scribbling a
  blocker list into the issue description and silently losing the edit.
* `--http` transport (SSE / Streamable HTTP). Stdio is the only transport
  today — sufficient for every local-agent integration.
* Orchestration tools (`dmn_start_task`, `dmn_get_logs`, `dmn_review_pr`).
  Tracked separately under POR-214.
* Multi-tenant mode (one server, many projects). The server reads the
  caller's `dmn.config.ts` so it is bound to a single project.
* Auth beyond inheriting the user's env / config. The MCP server runs in
  the user's own shell context, so there is no separate API-key surface.
