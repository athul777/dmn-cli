---
id: DMN-3
title: Document the local tracker in the dmn README
status: queued
labels:
  - docs
assignee: null
project: dmn-core
milestone: v0.2
depends_on:
  - DMN-2
created_at: 2026-05-01T11:00:00Z
updated_at: 2026-05-01T11:00:00Z
completed_at: null
canceled_at: null
---

# Document the local tracker in the dmn README

## Description

Once `LocalTrackerProvider` lands (DMN-2), the top-level README needs a
"Standalone mode" section that walks a new user through:

1. Adding `tracker: { type: "local" }` to `dmn.config.ts`.
2. Running `dmn init` to scaffold `.dmn/`.
3. Creating their first issue with `dmn issue new`.
4. Picking it up with `dmn run <id>`.

Link the schema doc (`docs/local-tracker-schema.md`) for the full reference.

## Acceptance criteria

- README section is end-to-end runnable on a fresh repo — copy/paste the
  commands and it works.
- No mention of Linear in the standalone section.
- Cross-links to the schema doc and the example tree
  (`templates/local-tracker-example/`).
