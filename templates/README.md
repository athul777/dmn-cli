# dmn agent prompt templates

This directory holds the per-executor prompt-template *packs* that `dmn init`
renders into each consuming project's `.claude/commands/` directory (or the
equivalent prompt directory for non-Claude executors). Each subdirectory under
`agents/` is one pack:

```
templates/agents/
└── claude-code/
    ├── implement-container.template.md  — autonomous implementation protocol for a Linear-issue task
    └── review-container.template.md     — autonomous review protocol for a GitHub PR
```

The pack `dmn init` reads is selected by the configured executor's
`templatePack` field (see `src/executor/types.ts`). Today the only executor is
`claude-code` (pack: `claude-code`); future executors (Codex, Aider, …) ship
their own pack alongside it under `templates/agents/<pack-name>/`, and the
executor factory in `src/executor/index.ts` decides which one to render.

The templates encode the *autonomous-loop protocol* (never-ask-user rules, REST-only
GitHub probing, prior-attempt PR detection, verdict-file convention, augmentative
conflict-resolution heuristic, mechanical gates) and leave project-specific details
as `{{PLACEHOLDER}}` substitutions.

## Placeholder syntax

Placeholders are doubled curly braces around an UPPER_SNAKE_CASE identifier:
`{{TEAM_KEY}}`, `{{TEST_CMD}}`, etc. The renderer is a simple string replace — no
templating engine, no expression language, no partials.

All recognised placeholders, sourced from `dmn.config.ts`:

| Placeholder                              | Source                                                                                          |
| ---------------------------------------- | ----------------------------------------------------------------------------------------------- |
| `{{TEAM_KEY}}`                           | `linearTeamKey`                                                                                 |
| `{{TEST_CMD}}`                           | `testCmd`                                                                                       |
| `{{LINT_CMD}}`                           | `lintCmd`                                                                                       |
| `{{BASE_BRANCH_NAME}}`                   | `baseBranch` — literal value, or `${PHASE_BRANCH}` shell expansion for `claude-md-phase-branch` |
| `{{BASE_BRANCH_DESC}}`                   | `baseBranch` — literal value, or `PHASE_BRANCH (read from CLAUDE.md)` for the latter mode       |
| `{{COMMIT_FORMAT}}`                      | `commitFormat`, with internal `{{ID}}` resolved to `{{TEAM_KEY}}-XX`                            |
| `{{PR_TITLE_FORMAT}}`                    | `prTitleFormat`, same resolution                                                                |
| `{{PR_BODY_PREFIX}}`                     | `prBodyPrefix` (empty string permitted)                                                         |
| `{{DEV_SERVER_URL}}`                     | first entry of `devServers`                                                                     |
| `{{BROWSER_VERIFICATION_TRIGGER_GLOBS}}` | `browserVerification.triggerGlobs`, rendered as a markdown bulleted list                        |

After substitution, any leftover `{{` in the rendered output is a failed render and
should be treated as a fatal error by `dmn init`.

## Browser-verification block (conditional)

The implement template wraps the optional browser-verification block in HTML-comment
delimiters:

```
<!-- BEGIN BROWSER_VERIFICATION -->
…full block…
<!-- END BROWSER_VERIFICATION -->
```

When `browserVerification.enabled === true`, the renderer keeps the inner content and
strips the delimiter lines. When the flag is false (or `browserVerification` is
absent), the renderer drops the entire block, delimiters included. This is Approach A
from the issue spec — chosen over a separate `*.partial.md` file because keeping the
block in the parent template makes the protocol easier to read end-to-end.

## Opt-out

A project can set `template: 'opt-out'` in `dmn.config.ts` to suppress template
rendering altogether. In that mode the project is expected to hand-author its own
`.claude/commands/implement-container.md` and `.claude/commands/review-container.md`,
which lets a project diverge from the shared protocol when it must (e.g. an existing
codebase with strong existing review conventions that the shared template would
override).

## Protocol vs. project

The cut line between *protocol* (in these templates) and *project* (in each repo's
`CLAUDE.md`) is intentional. Protocol is the general-purpose stuff that any
Linear+GitHub+PR-cycle project benefits from:

- Autonomous-operation rules (never ask the user, retry rate-limits, etc.)
- REST-only GitHub probing for prior attempts.
- Verdict-file write convention.
- Augmentative-conflict-resolution heuristic — the canonical example. The heuristic
  is identical for every project; only the post-rebase check commands change.
- Mechanical gates: test, typecheck/lint, diff-scope match.

Project-specific stuff (onion architecture, CRDT tier isolation, framework
conventions, structural docs, etc.) lives in each repo's `CLAUDE.md` and surfaces
through the issue's `Architecture Constraints` section, not through these templates.
If you find yourself wanting to add a project-specific rule to these templates, push
it into `CLAUDE.md` instead.
