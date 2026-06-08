# dmn — AI agent context

## What this project is

`dmn` is a standalone autonomous-agent orchestrator for Linear-driven development. It descends from `mandala-orch` (inside the Mandala repo) and is being generalized so any Linear project can adopt it via a typed `dmn.config.ts`.

At this stage the source is a verbatim copy of `mandala-orch` — Mandala-specific identifiers (`MANDALA_*`, `mandala-runner`, `.mandala-status`, etc.) are still present and that is expected. Subsequent issues replace them.

## Stack

- **Runtime:** Bun (≥1.3). Never npm.
- **Language:** TypeScript strict.
- Tests live next to source: `foo.ts` + `foo.test.ts`. Run with `bun test`.

## Agent workflow

Tasks live as **Linear issues** in the **DMN** team's **dmn v2 — desktop platform** project. Issue identifiers look like `DMN-NN`.

Linear project: https://linear.app/labyrinthlabs/project/dmn-v2-desktop-platform-b551aa5895da

### Branch & commit convention

- **Branch off `main`** per issue. No phase branches.
- **Branch name:** `<type>/<dmn-id-lowercase>-<short-slug>` — e.g. `chore/dmn-2-repoint-dmn-team`
- **Worktrees:** `git worktree add .worktrees/<short-slug> -b <branch-name> origin/main`
- **Commit format:** `<type>: DMN-NN <description>` — one-line subject only, no body, no Co-Authored-By.
  - Non-issue work: `<type>: <description>`
  - `<type>` ∈ `feat`, `fix`, `docs`, `refactor`, `test`, `chore`, `ci`
- **PR title:** `DMN-NN: <title>`
- **PR body** opens with `Closes DMN-NN` so Linear auto-closes on merge.
- **Squash-merge** to `main`; delete the branch.
- **No "Generated with Claude Code"** attribution in commits or PR bodies.

### Picking up an issue

1. **PICK** — find a Linear issue with no open `blockedBy`. Read description and acceptance criteria.
2. **REBASE** — `git fetch origin && git switch main && git pull origin main`
3. **BRANCH** — `git worktree add .worktrees/<short-slug> -b <type>/<dmn-id-lc>-<short-slug> origin/main`
4. **MARK IN PROGRESS** — set the Linear issue to `In Progress`.
5. **ORIENT** — `cd` into the worktree, read the files the issue references.
6. **IMPLEMENT** — per the acceptance criteria. Do not over-build.
7. **TEST** — `bun test`. Fix failures before proceeding.
8. **COMMIT** — `<type>: DMN-NN <description>`.
9. **PUSH** — `git push -u origin <branch-name>`
10. **PR** — `gh pr create --base main --title "DMN-NN: <title>" --body "Closes DMN-NN\n\n<approach summary>"`. No auto-merge.

### Issue routing & the autonomous track

Issues carry two orthogonal label axes:

- **Capability — `auto` vs `human`.** `auto` = well-scoped, additive, headlessly test-gated work suitable for autonomous execution by dmn (the builder). `human` = needs interactive/hands-on work: scaffolding, GUI, protocol design, engine hot-paths.
- **Readiness — `ready-for-agent`.** Triaged and specced enough that an agent (or contributor) can pick it up and start immediately. Orthogonal to the capability axis.

The scheduler is **label-blind**: it selects issues purely by Linear **status** (`Queued`, plus escalations sitting in `Needs Human`) and the `blockedBy` DAG — never by label. Routing is therefore enforced by *which status an issue sits in*: promote only `auto` issues into **`Queued`**; keep `human` issues in `Todo`/`Backlog` so the builder never picks them up.

### Builder ≠ target

The autonomous track runs a **pinned, stable** dmn (the *builder*) against this repo (the *target*) — compiler-bootstrap discipline. Don't drive a run with the v2-in-progress checkout in a worktree. When the suite is green on `main`, promote the builder to a new tag. Every dmn escalation to `Needs Human` becomes a hardening issue.

## Key constraints

- **Package manager:** Always `bun`, never `npm`.
- **Don't rename Mandala-specific identifiers ad hoc.** Rename behind a config in a dedicated issue, not piecemeal.
- **Tests are baseline.** The 722-test suite must keep passing on every PR.
