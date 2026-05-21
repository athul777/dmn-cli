---
id: DMN-1
title: Scaffold the .dmn/ directory on first run
status: done
labels:
  - tracker
  - bootstrap
assignee: alice@example.com
project: dmn-core
milestone: v0.2
depends_on: []
created_at: 2026-04-12T09:00:00Z
updated_at: 2026-04-14T17:42:00Z
completed_at: 2026-04-14T17:42:00Z
canceled_at: null
---

# Scaffold the .dmn/ directory on first run

## Description

When a consumer runs `dmn init` against a repo with no `.dmn/` directory,
create the skeleton (`issues/`, `projects/`, `milestones/`, `workflows/`,
and an empty `counter`) so the local tracker has somewhere to write.

## Acceptance criteria

- `dmn init` is idempotent: running twice does not clobber existing files.
- The created `counter` file contains `0\n`.
- The created `.dmn/` is committed to git (not gitignored).

## Comments

<!-- comment id=c1 author=alice@example.com at=2026-04-14T17:42:00Z -->
Landed in #112. Closing.
