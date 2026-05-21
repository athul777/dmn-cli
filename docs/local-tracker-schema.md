# Local tracker schema (`.dmn/`)

**Status:** Accepted — 2026-05-21
**Issue:** [POR-198](https://linear.app/labyrinthlabs/issue/POR-198)
**Implements:** the file layout consumed by `LocalTrackerProvider` (POR-202)

This document specifies the on-disk schema for dmn's standalone tracker mode.
It is **schema only** — the parser/serializer is the next issue (POR-202), and
the SQLite index is deferred until query performance demands it.

A fully-populated fixture lives at
[`templates/local-tracker-example/`](../templates/local-tracker-example/).
That tree is the authoritative example; this doc is the prose explaining it.

## Why a file-backed tracker

Today dmn requires a Linear workspace, API token, and team setup to do
anything. That excludes solo developers, OSS contributors, air-gapped
environments, and anyone evaluating dmn. A file-backed tracker living in the
repo gives us zero-friction onboarding and a true standalone mode, while the
existing Linear integration becomes one of several `TrackerProvider`
implementations behind the seam defined in
[`src/tracker/types.ts`](../src/tracker/types.ts).

## Design principles

1. **Issues are files, not database rows.** Each issue is one
   markdown-with-frontmatter file. A human can `cat` it, an agent can `Read`
   it, a script can `grep` it. No daemon, no schema migration.
2. **Git is the sync, collab, and history layer.** No separate replication or
   audit log — `git log -- .dmn/issues/DMN-12.md` is the issue history.
   Concurrent edits surface as merge conflicts, which is acceptable for the
   solo / small-team / OSS scale this provider targets.
3. **Canonical model is shared with all other providers.** The frontmatter
   keys mirror the `Issue` shape in `src/tracker/types.ts`. The local
   provider's `statusMap` is the identity map (see
   `DEFAULT_LOCAL_STATUS_MAP`), so on-disk strings are exactly the canonical
   names — no per-provider translation layer.
4. **YAML for records, markdown for prose.** Projects, milestones, and
   workflows are pure YAML. Issues are markdown so the body (the actual
   human-readable description, comments) gets first-class formatting.
5. **No derived state on disk.** Counters and IDs are stored; rendered views,
   indexes, and aggregates are computed at read time. A SQLite index may
   appear under `.dmn/.cache/` later, but it is always rebuildable from the
   source-of-truth files and never committed.

## Directory layout

```
.dmn/
├── counter                          # monotonic issue counter (single integer)
├── projects/
│   └── <project-slug>.yml           # one project per file
├── milestones/
│   └── <milestone-slug>.yml         # one milestone per file
├── workflows/
│   └── <workflow-name>.yml          # consumer-defined workflow overrides
└── issues/
    └── <TEAM>-<N>.md                # one issue per file (e.g. DMN-42.md)
```

All files are UTF-8, LF line endings, and committed to the repo. There is no
hidden `.dmn/.cache/` directory in this schema — caches, if/when introduced,
are gitignored and out of scope.

### Counter

`.dmn/counter` is a single file containing one ASCII decimal integer and a
trailing newline. It holds the *largest issue number ever assigned* in this
repo. `createIssue()` reads it, increments by one, writes the new value, and
uses the new value as the suffix of the issue ID. The counter never resets,
even when issues are deleted — IDs are append-only.

A fresh repo with no issues yet stores `0\n`.

Concurrent `createIssue()` calls in the same checkout are serialized by the
provider (advisory file lock in POR-202). Concurrent calls across worktrees
or machines that race on the same counter resolve via git merge conflict on
the counter file, which the user must resolve manually — same model as any
other tracked file.

### Workflows

`.dmn/workflows/` shadows `templates/workflows/` from the dmn install. The
schema for workflow YAML is already defined in POR-207
([`src/workflows/types.ts`](../src/workflows/types.ts)) — this layout adds
nothing new there; it only specifies the *location* where a consuming repo
keeps its overrides. Files in this directory are loaded by the workflow
loader exactly as the bundled templates are.

Workflows are independent of the file-backed tracker — even a Linear-backed
project keeps overrides here. They live under `.dmn/` rather than next to
issues because they describe how *any* tracker's issues get worked, not just
local ones.

## Issue file format

An issue is a markdown file with a YAML frontmatter block. The filename is
the issue ID with `.md` appended: `DMN-42.md`.

```markdown
---
id: DMN-42
title: Implement the file-backed local tracker
status: in_progress
labels:
  - tracker
  - core
assignee: alice@example.com
project: dmn-core
milestone: v0.2
depends_on:
  - DMN-3
  - DMN-7
created_at: 2026-05-21T09:14:00Z
updated_at: 2026-05-21T18:02:00Z
completed_at: null
canceled_at: null
---

# Implement the file-backed local tracker

## Description

Free-form markdown. Headings, code blocks, links, images — all fair game.
This is the issue body the agent reads when picking up the task.

## Acceptance criteria

- A concrete `LocalTrackerProvider` exists under `src/tracker/local/`.
- It implements every method on `TrackerProvider`.

## Comments

<!-- comment id=c1 author=alice@example.com at=2026-05-21T10:00:00Z -->
Started on this — pulling the schema from POR-198 first.

<!-- comment id=c2 author=bob@example.com at=2026-05-21T14:30:00Z -->
Make sure the counter survives `git stash` cleanly.
```

### Frontmatter keys

| Key | Type | Required | Notes |
| --- | --- | --- | --- |
| `id` | string | yes | Must equal the filename without `.md`. `<TEAM>-<N>` format. |
| `title` | string | yes | One-line human title. |
| `status` | enum | yes | One of the canonical statuses below. |
| `labels` | string[] | yes | May be empty (`[]`). |
| `assignee` | string \| null | yes | Email, login, or provider-native id; `null` when unassigned. |
| `project` | string \| null | yes | Slug matching a `.dmn/projects/<slug>.yml`, or `null`. |
| `milestone` | string \| null | yes | Slug matching a `.dmn/milestones/<slug>.yml`, or `null`. |
| `depends_on` | string[] | yes | Issue IDs that block this one. May be empty. |
| `created_at` | ISO-8601 | yes | UTC, second precision, `Z` suffix. |
| `updated_at` | ISO-8601 | yes | UTC, second precision. Bumped on any write. |
| `completed_at` | ISO-8601 \| null | yes | Set when status transitions to `done`; cleared otherwise. |
| `canceled_at` | ISO-8601 \| null | yes | Set when status transitions to `canceled`; cleared otherwise. |

All keys are required (with `null` permitted where the column is nullable) so
the provider can hydrate the canonical `Issue` shape without per-key defaults.
Unknown keys are rejected at parse time — adding a field is a schema change
coordinated with the `Issue` type.

The frontmatter is the canonical source for these fields. The body is
**descriptive prose** only; nothing in the body is parsed as state.

### Body sections

Sections are convention, not schema — the provider does not parse them. We
recommend a `## Description` and an optional `## Comments` section, but a
consumer is free to use any structure that suits their workflow (e.g. an
`## Acceptance criteria` heading the agent grep's for).

## Comment storage

**Decision:** comments are appended sections in the issue file, not separate
files.

```markdown
## Comments

<!-- comment id=c1 author=alice@example.com at=2026-05-21T10:00:00Z -->
First comment body. Standard markdown.

<!-- comment id=c2 author=bob@example.com at=2026-05-21T14:30:00Z -->
Second comment body.
```

### Why in-file over one-file-per-comment

- **Locality.** Everything about an issue lives in one file. `cat DMN-42.md`
  shows the whole conversation. `git log -- DMN-42.md` shows the full
  evolution. An agent reading the issue gets the comment thread for free
  without a second read.
- **Smaller tree.** A 200-issue project with 5 comments each is 200 files,
  not 1200. `ls .dmn/issues/` stays readable.
- **Conflict behavior.** Comment appends concentrate in the bottom of the
  file, so concurrent appends from two branches almost always merge cleanly
  (different lines, no overlap). A separate-file model also merges cleanly,
  but trades it for the locality cost above.

### Why not in-file

- **Large issues get long.** A 50-comment ticket is one long file. We accept
  this — a future SQLite index can paginate views without changing storage.
- **Comment-only updates rewrite the whole issue file.** Marginal — issue
  files are small and git handles this fine.

### Comment marker format

Each comment begins with an HTML comment line whose attributes are key=value
pairs separated by spaces:

```
<!-- comment id=<unique> author=<id> at=<ISO-8601> -->
```

`id` is unique within the issue (the provider may use `c1`, `c2`, … or any
opaque token). `author` matches the assignee identifier scheme. `at` uses
the same ISO-8601 format as the frontmatter timestamps. The body of the
comment is every line after the marker up to the next `<!-- comment …` line
or end-of-file.

## ID scheme

Issue IDs are `<TEAM>-<N>` where:

- `<TEAM>` is a short uppercase identifier — for the dmn repo itself, `DMN`.
  The team key comes from `DmnConfig.linearTeamKey` (yes, even for the
  local provider — the key is general; the name predates this design).
- `<N>` is the value of `.dmn/counter` at the moment the issue was created,
  monotonically increasing.

The counter is **not** reset when issues are deleted or canceled; IDs are
permanent. This matches Linear's behavior and makes external references
(commit messages, PR titles, cross-issue `depends_on`) stable.

## Canonical statuses

The local tracker uses the exact canonical names from `CanonicalStatus`
in [`src/tracker/types.ts`](../src/tracker/types.ts):

| Status | Meaning |
| --- | --- |
| `queued` | Ready to be picked up by an agent. |
| `in_progress` | An agent is actively working on it (or a human is). |
| `in_review` | PR open, awaiting review. |
| `done` | Merged / closed successfully. |
| `needs_human` | Escalated — requires a human decision. |
| `canceled` | Won't fix / superseded. |

Because the local provider uses the identity `statusMap`
(`DEFAULT_LOCAL_STATUS_MAP`), these strings appear verbatim in issue
frontmatter — no translation.

### Workflow-defined transitions

A workflow YAML may declare which transitions are allowed by adding an
optional `transitions` block alongside `steps`:

```yaml
name: implement-review
description: …
transitions:
  queued:        [in_progress, canceled]
  in_progress:   [in_review, needs_human, canceled]
  in_review:     [done, in_progress, needs_human, canceled]
  needs_human:   [queued, in_progress, canceled]
  done:          []
  canceled:      [queued]
steps:
  - name: implement
    …
```

When `transitions` is present, the provider rejects any
`transitionStatus(id, target)` call whose `(currentStatus, target)` edge is
not listed. When `transitions` is omitted, all transitions are permitted
(the v0 default — keeps existing workflows working without modification).
The transitions block is a **per-workflow** policy, not a global one, so a
consumer can ship multiple workflows with different state machines.

## Blocker representation

Blockers live in the issue's frontmatter as `depends_on`:

```yaml
depends_on:
  - DMN-3
  - DMN-7
```

This is the *inverse* of the field name on the canonical `Issue` type
(`blockers`); the schema uses `depends_on` because the YAML key reads more
naturally in the on-disk form ("this issue depends on DMN-3"), while the
in-memory `Issue.blockers` reads more naturally in the consuming code
("issue.blockers includes DMN-3"). The provider maps between the two names
during load/save.

`depends_on` is the **only** edge representation in the schema. There is no
inverse `blocks` field — the inverse is derived at read time by scanning all
issues. This keeps writes single-file (atomic w.r.t. git) and avoids the
"forgot to update the other side" failure mode.

Cycles in the dependency graph are detected by the provider on write and
rejected with a parse-time error. Self-edges (`DMN-42` depending on itself)
are likewise rejected.

## Project file format

```yaml
# .dmn/projects/dmn-core.yml
id: dmn-core
name: dmn core
description: |
  The standalone dmn orchestrator — runner, tracker, executors, workflows.
created_at: 2026-04-12T00:00:00Z
```

| Key | Type | Required | Notes |
| --- | --- | --- | --- |
| `id` | string | yes | Slug; matches the filename without `.yml`. |
| `name` | string | yes | Human-readable. |
| `description` | string | no | Multiline allowed. |
| `created_at` | ISO-8601 | yes | UTC. |

## Milestone file format

```yaml
# .dmn/milestones/v0.2.yml
id: v0.2
name: dmn v0.2
project: dmn-core
target_date: 2026-06-15
description: |
  Standalone-mode launch: local tracker + first OSS release.
```

| Key | Type | Required | Notes |
| --- | --- | --- | --- |
| `id` | string | yes | Slug; matches the filename without `.yml`. |
| `name` | string | yes | Human-readable. |
| `project` | string | yes | Slug of the owning project. |
| `target_date` | YYYY-MM-DD | no | Pure date, no time component. |
| `description` | string | no | Multiline allowed. |

## Configuration

The tracker is selected in `dmn.config.ts`:

```ts
export default {
  // … other fields …
  tracker: {
    type: "local",
    // Optional: override the issues directory. Defaults to `.dmn/issues`.
    dir: ".dmn/issues",
  },
};
```

Note that `tracker.dir` points at the *issues* subdirectory specifically —
the rest of the layout (`projects/`, `milestones/`, `workflows/`,
`counter`) is resolved relative to the parent of `dir`. A future config
revision may add a single `root` option once we have a real reason to move
the whole tree out of `.dmn/`.

## Out of scope

These intentionally do **not** appear in v1 of this schema, per the issue:

- The parser/serializer library — POR-202.
- A SQLite index — deferred until query performance demands it.
- Multi-tenant / multi-repo merging of trackers.
- Comment threading or `@`-mentions.
- File attachments / uploads.
- Custom fields beyond the canonical set above.

These exclusions are firm — adding any of them is a separate, designed-for
change. In particular, do not add ad-hoc frontmatter keys for project-local
needs; route them through a label or a body convention until there is a
documented case for promoting them.

## Examples

See [`templates/local-tracker-example/.dmn/`](../templates/local-tracker-example/.dmn/)
for a fully-populated tree showing:

- Three issues spanning multiple statuses (`done`, `in_progress`, `queued`).
- A non-trivial `depends_on` chain.
- An issue with multiple comments.
- A project and milestone the issues reference.
- A workflow override demonstrating the `transitions` block.
- The counter file at the correct value.
