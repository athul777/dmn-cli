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

### Tracker surface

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

### Orchestration surface (POR-214)

The orchestration tools turn the MCP from "yet another tracker MCP"
into a remote control surface for the agent runner: an outer agent can
pick an issue, kick off the configured workflow, watch the log stream,
fetch the diff, and submit a review verdict — all over the protocol.

| Tool                | Behavior                                                                                                                                                                                                       |
| ------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `dmn_start_task`    | Kick off the configured workflow against an issue in the background. Returns a `run_id`. Refuses to start a second run for an issue with one already in flight.                                                |
| `dmn_get_run`       | Return the current state of a run (`running`, `paused`, `awaiting_review`, `done`, `failed`). Includes started/ended timestamps, `pr_number`, and failure details when applicable.                              |
| `dmn_list_runs`     | List every run the server has recorded. Optional filters: `linear_id`, `status`.                                                                                                                                |
| `dmn_get_logs`      | Return the combined stdout/stderr captured for a run. Supply `since`/`until` byte offsets to page through large logs. `follow` is reserved for the streaming variant but currently a no-op — poll with an advancing `since` cursor until subscription streaming lands. |
| `dmn_halt_task`     | Set the halt sentinel for a running task. The workflow executor's `externalKill` polls this; the task transitions to `paused` at the next checkpoint.                                                            |
| `dmn_resume_task`   | Clear the halt sentinel and re-launch the workflow. Refuses to resume a run that is currently running or has already terminated.                                                                                  |
| `dmn_get_pr`        | Look up the PR opened for an issue. Tries the branch first, then falls back to a title search by issue id. Returns `null` when none exists.                                                                       |
| `dmn_get_diff`      | Return the unified diff for the PR opened for an issue.                                                                                                                                                          |
| `dmn_review_pr`     | Submit a review on the PR for an issue. `verdict` is `approved` or `changes_needed` (the canonical states the orchestrator acts on). Inline comments require `path` + `line`; orphans fold into the review body. |

Background runs persist across `dmn mcp serve` restarts in
`~/.dmn/<projectName>/mcp-runs/<run-id>/` — one subdir per run, holding
`run.json` (state), `log` (append-only stdout/stderr), and a `halt`
sentinel.

## Resources

| URI template                | What it returns                                                |
| --------------------------- | -------------------------------------------------------------- |
| `dmn://issues/{id}`         | Rendered issue (canonical metadata + markdown body).            |
| `dmn://projects/{id}`       | Project view: list of issues with status, title, and blockers. |
| `dmn://runs/{run_id}`       | Run record JSON (status, timestamps, pr_number, failure).      |
| `dmn://runs/{run_id}/logs`  | Combined stdout/stderr buffer captured for the run.            |

Resources are read-only views — they exist so an agent that wants to
"show me POR-211" or "tail run X" gets a structured rendering without
invoking a tool and parsing the JSON.

## Example: a meta-orchestrator agent loop

The orchestration tools are designed for an "outer" agent that picks an
issue, drives the implementation, reviews the diff, and posts a verdict
without human intervention. The minimal loop looks like this:

```text
1. issues = dmn_list_issues(project=PROJECT_ID, status="queued")
2. issue  = first issue with no open blockers
3. run    = dmn_start_task(id=issue.id)
4. loop every 30s:
       state = dmn_get_run(run_id=run.run_id)
       if state.status in {"done", "failed", "paused"}: break
       (optionally) tail = dmn_get_logs(run_id=run.run_id, since=cursor)
5. if state.status == "done":
       diff = dmn_get_diff(issue_id=issue.id)
       verdict, body, comments = <agent reviews the diff>
       dmn_review_pr(issue_id=issue.id, verdict=verdict, body=body, comments=comments)
6. else:
       <surface the failure to a human; halt the loop>
```

Hosts that prefer a code shape see the same surface as ordinary MCP
tools. From an agent's perspective:

```ts
// Pseudo-code: an MCP-capable agent driving the dmn server.
const { tools } = await client.listTools();

const queued = await call(client, "dmn_list_issues", {
    project: PROJECT_ID,
    status: "queued",
});
const issue = queued.find((i) => i.blockers.length === 0)!;
const { run_id } = await call(client, "dmn_start_task", { id: issue.id });

let cursor = 0;
let status = "running";
while (status === "running" || status === "awaiting_review") {
    await sleep(30_000);
    const run = await call(client, "dmn_get_run", { run_id });
    const tail = await call(client, "dmn_get_logs", { run_id, since: cursor });
    cursor += tail.length;
    status = run.status;
}

if (status === "done") {
    const diff = await call(client, "dmn_get_diff", { issue_id: issue.id });
    const { verdict, body, comments } = await reviewWithLLM(diff);
    await call(client, "dmn_review_pr", {
        issue_id: issue.id,
        verdict,
        body,
        comments,
    });
}
```

This is the unique value of the dmn MCP versus a generic tracker MCP:
the same agent that picks the issue can start the worker, watch the
worker, and review the worker's output — all over the protocol, with
no shell-out and no per-host glue.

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
* Live log streaming via MCP resource subscriptions. `dmn_get_logs` and
  `dmn://runs/{run_id}/logs` return the buffer at read time today; the
  SDK's streaming notifications over stdio land in a follow-up.
  `dmn_get_logs` already accepts a `follow?: boolean` arg for
  forward-compatibility with that variant, but the flag is currently a
  no-op — clients should poll with `since` advancing past the previous
  response's length.
* Cross-machine orchestration. The host-side server stays single-machine
  (it shells out to the local docker / git tooling); a future
  remote-broker provider can layer on top without changing the tool
  surface.
* Multi-tenant mode (one server, many projects). The server reads the
  caller's `dmn.config.ts` so it is bound to a single project.
* Auth beyond inheriting the user's env / config. The MCP server runs in
  the user's own shell context, so there is no separate API-key surface.
