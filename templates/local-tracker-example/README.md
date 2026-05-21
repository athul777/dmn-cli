# Local tracker example

A fully-populated `.dmn/` tree demonstrating every part of the local-tracker
schema. Use it as a reference when authoring your own issues by hand, when
implementing the parser/serializer (POR-202), or when reviewing a PR that
touches the schema.

The authoritative prose specification is
[`docs/local-tracker-schema.md`](../../docs/local-tracker-schema.md). This
directory is the worked example that doc points at.

## What's here

```
.dmn/
├── counter                          # 3 — three issues have been created
├── projects/
│   └── dmn-core.yml
├── milestones/
│   └── v0.2.yml
├── workflows/
│   └── implement-review.yml         # adds a `transitions` policy
└── issues/
    ├── DMN-1.md                     # done
    ├── DMN-2.md                     # in_progress, depends on DMN-1, has comments
    └── DMN-3.md                     # queued, depends on DMN-2
```

## Coverage

| Schema element                                                     | Where to look                      |
| ------------------------------------------------------------------ | ---------------------------------- |
| Counter file format                                                | `.dmn/counter`                     |
| Project YAML                                                       | `.dmn/projects/dmn-core.yml`       |
| Milestone YAML (with `target_date`)                                | `.dmn/milestones/v0.2.yml`         |
| Workflow override with `transitions` block                         | `.dmn/workflows/implement-review.yml` |
| Issue in `done` state with `completed_at` set                      | `.dmn/issues/DMN-1.md`             |
| Issue in `in_progress`, with `depends_on` and a comment thread     | `.dmn/issues/DMN-2.md`             |
| Issue in `queued`, with `depends_on`, no comments, no assignee     | `.dmn/issues/DMN-3.md`             |

## Not implemented yet

These files are illustrative only. The parser/serializer that reads and
writes them lands in POR-202. Pointing `tracker.type = "local"` at this
directory today will fail at `loadTracker()` with a clear "not yet
implemented" error from `src/tracker/index.ts`.
