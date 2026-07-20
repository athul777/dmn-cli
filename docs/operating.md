# Operating dmn

A practical guide to running dmn against a real consumer project — from a
clean machine through "Plexx PR #42 just merged itself."

## Prerequisites

- **Docker** (Engine 27+). Containers are the unit of agent execution; no
  containers, no orchestration.
- **Bun** ≥1.3. dmn is Bun-native; do not substitute Node/npm.
- **GitHub CLI** authenticated for the consumer's repo. `gh auth login`,
  then `gh auth status` should report a green line.
- **Linear API token.** Create at
  <https://linear.app/settings/account/security> → "Personal API keys."
  Export as either `LINEAR_API_TOKEN` or `LINEAR_API_KEY` (dmn accepts
  either name).
- **Claude Code OAuth token** (strongly recommended). Run
  `claude setup-token` on the host and export the result as
  `CLAUDE_CODE_OAUTH_TOKEN`. Without it the container falls back to the
  read-only mounted `~/.claude` config — short tasks usually survive, long
  runs can stall on token refresh.
- Optional: **`GH_TOKEN`** environment variable. When unset, dmn shells out
  to `gh auth token` to resolve one.

A typical shell rc looks like:

```bash
export LINEAR_API_TOKEN="lin_api_…"
export CLAUDE_CODE_OAUTH_TOKEN="…"
# GH_TOKEN intentionally unset — dmn will use `gh auth token` instead
```

## One-time host setup

```bash
cd ~/Developer/projects/dmn
bun install
bun test                                 # confirm the suite is green
bun link                                 # registers `dmn` on PATH

# Preferred: pull the prebuilt base images from GHCR. The orchestrator
# resolves them by local tag, so retag after pulling.
docker pull ghcr.io/athul777/dmn-runner-base-claude:v1.0.4
docker tag  ghcr.io/athul777/dmn-runner-base-claude:v1.0.4 dmn-runner-base-claude:latest
docker pull ghcr.io/athul777/dmn-runner-base-codex:v1.0.4
docker tag  ghcr.io/athul777/dmn-runner-base-codex:v1.0.4 dmn-runner-base-codex:latest
# Fallback: build from source (~5–10 min, ~2.0 GB the first time)
# docker build -t dmn-runner-common dmn-runner-common/
# docker build -t dmn-runner-base-claude dmn-runner-base-claude/
```

`dmn-runner-common` is the universal base (Ubuntu, gh, Bun, the
dispatcher script that mounts host config into the container) shared
by every executor. `dmn-runner-base-claude` layers Anthropic's `claude`
CLI on top; `dmn-runner-base-codex` layers OpenAI's `codex` CLI on top.
Future executors ship as sibling images that share the same common base.
The published per-executor base images already contain the common layer,
so a `docker pull` of the image you use is enough — you do not need to
also pull `dmn-runner-common` separately.
You only rebuild the common layer when its `Dockerfile` changes locally.

## Onboarding a new consumer project

A consumer needs four files:

1. **`dmn.config.ts`** at the repo root — the typed contract. Mirror
   Plexx's shape (see `~/Developer/projects/portfolio/plexx/dmn.config.ts`)
   and adjust `projectName`, `linearTeamKey`, `runnerImage`, `devServers`,
   etc.
2. **`.<project>-runner/Dockerfile`** — usually 5 lines, `FROM
   dmn-runner-base-claude` plus any project-specific tooling.
3. **`.claude/commands/implement-container.md`** and
4. **`.claude/commands/review-container.md`** — *do not hand-author*;
   `dmn init` renders them from dmn's bundled templates using your config.

Bootstrap commands:

```bash
cd ~/Developer/projects/<consumer>
dmn init                                 # renders the two slash-command files
docker build -t <consumer>-runner .<consumer>-runner/    # seconds, cached
dmn run --dry-run <TEAM>-1               # sanity check
```

The first time you onboard, `dmn init` will write fresh files; re-runs are
no-ops unless the templates change. If you hand-edit a rendered file dmn
refuses to overwrite it — pass `dmn init --force` once you're sure the
hand-edit is obsolete.

## Running tasks

dmn has two top-level run modes:

### `dmn run <task-id> [<task-id>...]`

Run an explicit, ordered list of tasks. Each task must already be in Linear
status `Queued`. Use this when you want to drive a single ticket or a small
hand-picked batch.

```bash
dmn run POR-42
dmn run POR-42 POR-43 POR-44             # runs in the given order
dmn run --dry-run POR-42                 # preview without spawning containers
dmn run --lint POR-42                    # pre-flight lint the issue body first
```

### `dmn run-phase <linear-project-id>`

Snapshot all `Queued` + `Todo` issues in a Linear project, flip Todos to
Queued, label them with `<labelPrefix>/in-phase-run`, and drive them all to
done — respecting `blockedBy` relationships. Use this when you want a whole
project chunk to land while you're AFK.

```bash
dmn run-phase 493d0cba-09e1-499f-b39b-80e19b06689f
dmn run-phase <project-id> --dry-run
dmn run-phase <project-id> --lint
```

Get the project id from the Linear URL or via the Linear API. The phase
snapshot is **immutable**: issues created mid-run inside the same project
are picked up via the dynamic-discovery loop after each task completes, but
the original snapshot's task list does not shrink.

### Per-task model / effort / ultracode overrides

Model, effort, and (claude-code) ultracode normally resolve once per run from
`dmn.config.ts` and the `--implement-*` / `--review-*` flags — the same value
for every task. When you know some issues in a phase are trivial and others are
gnarly, right-size each one by labelling the Linear issue, namespaced under the
project's `labelPrefix`:

```
<labelPrefix>/implement-effort:low        # low | medium | high | xhigh | max
<labelPrefix>/implement-model:claude-opus-4-8
<labelPrefix>/implement-ultracode:false   # true | false
<labelPrefix>/review-effort:max
<labelPrefix>/review-model:claude-sonnet-5
<labelPrefix>/review-ultracode:true
```

Each knob is optional and merges independently — set only `implement-effort`
and the model still comes from config. Resolution precedence, most-local wins:

```
CLI flag  >  per-issue label  >  config.executor  >  built-in default
```

- A `--implement-effort max` flag overrides the label on every task that run;
  the label overrides `config.executor`; the config overrides dmn's defaults
  (implement → `ultracode` on + `xhigh`; review → `max`).
- Implement defaults to `ultracode` **on**, which forces xhigh + workflow
  orchestration. To make an easy implement task genuinely cheap, pair
  `implement-effort:low` with `implement-ultracode:false`.
- Malformed labels (an unknown effort tier, a non-boolean ultracode) are
  dropped with a `warning: <ID>: ignoring label …` on stderr — the run still
  proceeds with the remaining valid overrides.
- The scheduler stays **label-blind**: these labels affect only *how* a task
  runs, never *whether* or *when* it is selected. Bookkeeping labels
  (`<labelPrefix>/in-phase-run`, `<labelPrefix>/needs-human`) are ignored by
  the parser.

Applies to `dmn run` and `dmn run-phase`. `dmn run --dry-run` stays offline and
does not fetch labels, so its preview reflects config + flags only.

### What happens during a task

Per task: dmn creates a worktree (`.worktrees/<slug>/`), spawns an
**implement** container, watches the status file the container writes,
opens or updates the PR, then spawns a **review** container against that
PR. The review can request changes — dmn re-runs implement on the same
worktree (a "revision") up to `MAX_REVISIONS=3` times before escalating.
A persistent failure escalates to a "strike"; three strikes (or five
consecutive transient failures) marks the task `needs_human` and continues
with the next task (skip-and-continue policy).

## Monitoring a live run

```bash
dmn status                               # table: per-task status, attempts, PR, blockers
dmn logs <task-id>                       # tail -f the latest container log for that task
```

State and logs live under `~/.dmn/<projectName>/`:

```
~/.dmn/<projectName>/
├─ active-run.json          # currently-running orchestration (one at a time per project)
├─ runs/                    # archived completed runs
│  └─ <run-id>.json
└─ logs/
   └─ <run-id>/
      ├─ <task-id>-implement-2026-05-16T13-00-00Z.log
      └─ <task-id>-review-2026-05-16T13-15-00Z.log
```

Each project gets its own subtree — two consumers can run side by side
without colliding on the `active-run.json` lock file. The macOS notifier
fires a desktop notification on phase completion or any `needs_human`
escalation.

## Stopping a run

```bash
dmn halt                                 # graceful drain — current task finishes, no new tasks
dmn kill <task-id>                       # docker kill the one in-flight container; mark needs_human
```

- `halt` writes `status: "halted"` into `active-run.json`; the orchestrator
  picks it up at the next iteration of the scheduler loop. It does not
  touch the in-flight container — that task finishes naturally.
- `kill` is the emergency stop. It mutates the task's persisted status to
  `needs_human` *first*, then `docker kill`s the container, so the
  orchestrator's retry policy treats the SIGKILL as an operator-imposed
  halt rather than a transient failure to retry.

Both are idempotent and safe to invoke from a second terminal while a run
is in flight.

## Failure recovery

When a task can't complete, dmn:

1. Sets the Linear issue back to `Todo` (so it leaves the Queued lane).
2. Applies the `<labelPrefix>/needs-human` label.
3. Posts a comment on the issue with the last error message and a pointer
   to the worktree + log file.
4. Fires a desktop notification with the `Basso` sound.

To recover:

```bash
# 1. Inspect the failure
dmn logs <task-id>                       # tail the latest log
cat ~/.dmn/<projectName>/active-run.json | jq '.tasks[] | select(.id=="POR-42")'

# 2. Fix the underlying cause in the worktree (or in dmn config, etc.)
cd ~/Developer/projects/<consumer>/.worktrees/<slug>
# … edit, commit, push as needed

# 3. Re-queue and re-run
# (in Linear UI: flip the issue back to Queued, remove the needs-human label)
dmn run POR-42
```

The 3-strike / 5-transient policy: a "strike" is a persistent failure
(test failed, lint failed, PR review explicitly requested changes too many
times). A "transient" is anything dmn deems retriable (rate limit, network
blip, worktree-add race). Strikes cap at 3, transients at 5 — exhausting
either escalates to `needs_human`.

## Optional pre-flight checks

```bash
dmn lint POR-42                          # validate a single Linear issue body (or a markdown file path) against the dmn issue spec
dmn validate-phase-plan plan.json        # validate a JSON phase-plan file
```

Both are useful before committing to a long run — they fail fast on issues
that wouldn't have produced runnable work anyway. `dmn run --lint` and
`dmn run-phase --lint` fold the same check into the run pipeline.

## A first Plexx run, end to end

```bash
# Host setup (once)
cd ~/Developer/projects/dmn && bun link
docker pull ghcr.io/athul777/dmn-runner-base-claude:v1.0.4
docker tag  ghcr.io/athul777/dmn-runner-base-claude:v1.0.4 dmn-runner-base-claude:latest
cd ~/Developer/projects/portfolio/plexx && docker build -t plexx-runner .plexx-runner/

# Env (in your shell rc)
export LINEAR_API_TOKEN="lin_api_…"
export CLAUDE_CODE_OAUTH_TOKEN="…"

# Pick a small Plexx issue in Queued (e.g. POR-123).
cd ~/Developer/projects/portfolio/plexx
dmn run --dry-run POR-123                # confirm the state path / config resolves
dmn run POR-123                          # real run

# In a second terminal:
dmn status                               # live progress
dmn logs POR-123                         # tail what the container is doing

# If it goes sideways:
dmn kill POR-123                         # emergency stop
# … fix … flip back to Queued …
dmn run POR-123
```

When `dmn status` reports the task `done` and the macOS notification
arrives, the Plexx PR is merged and the Linear issue is at `Done`. The run
is archived at `~/.dmn/plexx/runs/<run-id>.json` for the record.

## Reference: `dmn --help`

The CLI surface is also documented in-tree — run `dmn --help` from any
directory for the canonical command list and flags. Commands documented
here:

- `dmn init [--force]`
- `dmn run <task-id> [<task-id>...] [--dry-run] [--lint] [--implement-executor <type>] [--review-executor <type>]`
- `dmn run-phase <linear-project-id> [--dry-run] [--lint] [--implement-executor <type>] [--review-executor <type>]`
- `dmn status`
- `dmn halt`
- `dmn kill <task-id>`
- `dmn logs <task-id>`
- `dmn lint <task-id-or-path>`
- `dmn validate-phase-plan <plan-path>`
