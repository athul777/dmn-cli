# dmn — AI agent context

## What this project is

`dmn` is a standalone autonomous-agent orchestrator for Linear-driven development. It descends from `mandala-orch` (inside the Mandala repo) and is being generalized so any Linear project can adopt it via a typed `dmn.config.ts`.

At this stage the source is a verbatim copy of `mandala-orch` — Mandala-specific identifiers (`MANDALA_*`, `mandala-runner`, `.mandala-status`, etc.) are still present and that is expected. Subsequent issues replace them.

## Stack

- **Runtime:** Bun (≥1.3). Never npm.
- **Language:** TypeScript strict.
- Tests live next to source: `foo.ts` + `foo.test.ts`. Run with `bun test`.

## Agent workflow

Tasks live as **Linear issues** in the **Portfolio** team's **dmn** project. Issue identifiers look like `POR-NN`.

Linear project: https://linear.app/labyrinthlabs/project/dmn-5f05964d4a60

### Branch & commit convention

- **Branch off `main`** per issue. No phase branches.
- **Branch name:** `<type>/<por-id-lowercase>-<short-slug>` — e.g. `chore/por-162-bootstrap-dmn`
- **Worktrees:** `git worktree add .worktrees/<short-slug> -b <branch-name> origin/main`
- **Commit format:** `<type>: POR-NN <description>` — one-line subject only, no body, no Co-Authored-By.
  - Non-issue work: `<type>: <description>`
  - `<type>` ∈ `feat`, `fix`, `docs`, `refactor`, `test`, `chore`, `ci`
- **PR title:** `POR-NN: <title>`
- **PR body** opens with `Closes POR-NN` so Linear auto-closes on merge.
- **Squash-merge** to `main`; delete the branch.
- **No "Generated with Claude Code"** attribution in commits or PR bodies.

### Picking up an issue

1. **PICK** — find a Linear issue with no open `blockedBy`. Read description and acceptance criteria.
2. **REBASE** — `git fetch origin && git switch main && git pull origin main`
3. **BRANCH** — `git worktree add .worktrees/<short-slug> -b <type>/<por-id-lc>-<short-slug> origin/main`
4. **MARK IN PROGRESS** — set the Linear issue to `In Progress`.
5. **ORIENT** — `cd` into the worktree, read the files the issue references.
6. **IMPLEMENT** — per the acceptance criteria. Do not over-build.
7. **TEST** — `bun test`. Fix failures before proceeding.
8. **COMMIT** — `<type>: POR-NN <description>`.
9. **PUSH** — `git push -u origin <branch-name>`
10. **PR** — `gh pr create --base main --title "POR-NN: <title>" --body "Closes POR-NN\n\n<approach summary>"`. No auto-merge.

## Key constraints

- **Package manager:** Always `bun`, never `npm`.
- **Don't rename Mandala-specific identifiers ad hoc.** That work is tracked as its own issue (POR-163) — rename behind a config, not piecemeal.
- **Tests are baseline.** The 123-test suite carried over from `mandala-orch` must keep passing on every PR.
