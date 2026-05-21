---
id: DMN-2
title: Implement LocalTrackerProvider
status: in_progress
labels:
  - tracker
  - core
assignee: alice@example.com
project: dmn-core
milestone: v0.2
depends_on:
  - DMN-1
created_at: 2026-04-15T10:30:00Z
updated_at: 2026-05-20T08:11:00Z
completed_at: null
canceled_at: null
---

# Implement LocalTrackerProvider

## Description

Concrete `TrackerProvider` that reads and writes the file layout defined in
`docs/local-tracker-schema.md`. Must satisfy every method on the interface,
including `listProjectIssues`, `createIssue` (incrementing `.dmn/counter`),
`postComment` (appending to the issue file), and `transitionStatus`
(honoring the workflow's `transitions` block when present).

## Acceptance criteria

- All `TrackerProvider` methods implemented under `src/tracker/local/`.
- Round-trip test: write an issue via the provider, parse it back, assert
  every frontmatter key survives.
- Cycle detection on `depends_on` rejects self-edges and longer cycles.
- The counter is advisory-locked during `createIssue` to serialize concurrent
  calls in the same process.

## Comments

<!-- comment id=c1 author=alice@example.com at=2026-05-18T14:00:00Z -->
Schema doc from DMN-1's follow-up just landed. Starting on the parser today.
Plan is to use a small homegrown frontmatter splitter (one regex, no
dependency) rather than pulling in `gray-matter` for ~20 lines of work.

<!-- comment id=c2 author=bob@example.com at=2026-05-19T09:15:00Z -->
+1 on no `gray-matter`. We've been burned by its YAML 1.1 quirks before.
Make sure to handle the `\r\n` case for Windows-authored issues though.

<!-- comment id=c3 author=alice@example.com at=2026-05-20T08:11:00Z -->
Branch is `feat/dmn-2-local-tracker`. WIP PR up at #131; not ready for
review yet but the round-trip test passes.
