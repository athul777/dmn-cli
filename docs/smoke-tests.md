# dmn smoke tests

Four manual smoke tests that validate the dmn v0.1 stack end-to-end. Run them
in order; halt on the first failure. There is no CI for these — they exercise
real docker containers, real Linear, and real GitHub, so they run locally on
demand whenever a dmn change might affect orchestration behaviour.

## 1. Standalone build + tests

```bash
cd ~/Developer/projects/dmn
bun install
bun test
bun link
```

Expect: all suites green, `dmn` resolved on PATH (`which dmn` → `~/.bun/bin/dmn`).
The suite count is the source of truth — at the time of v0.1 the baseline was
**153 tests across 9 files** (the 123 carried over from `mandala-orch` plus the
new config / init / template suites).

> Known gap: `dmn --version` is unimplemented; it falls through to the help
> path and exits 1. Filed as a follow-up rather than fixed here. Use
> `dmn --help` to confirm the binary is wired.

## 2. Plexx bootstrap + dry-run

```bash
cd ~/Developer/projects/dmn
# Pull the prebuilt base image from GHCR (preferred) — or build locally
# from the Dockerfiles below as a fallback when GHCR is unreachable.
docker pull ghcr.io/athul777/dmn-runner-base-claude:v0.1
docker tag  ghcr.io/athul777/dmn-runner-base-claude:v0.1 dmn-runner-base-claude:latest
# docker build -t dmn-runner-common dmn-runner-common/
# docker build -t dmn-runner-base-claude dmn-runner-base-claude/

cd ~/Developer/projects/portfolio/plexx
dmn init                                 # no-op once POR-167 has rendered the templates
docker build -t plexx-runner .plexx-runner/
dmn run --dry-run POR-XXX                # any id; dry-run does not call Linear
```

Expect:
- `dmn init` prints `is up to date` for both `.claude/commands/*.md` files.
- `dmn run --dry-run` prints `Verify no active run at /Users/<you>/.dmn/plexx/active-run.json`
  — i.e. the per-project state path resolved from Plexx's `dmn.config.ts`.

> Known gap: the dry-run output is a generic step list. It does not echo the
> runner image (`plexx-runner`), the published dev-server ports
> (`-p 5173:5173 -p 8787:8787`), or the `DMN_TASK_TYPE=implement` env var. The
> values are all derived correctly at live-run time; only the dry-run preview
> is sparse. Filed as a follow-up.

## 3. One real Plexx task end-to-end

Pick a small Plexx Linear issue in `Queued` (docs typo, README polish, etc.).
If nothing fits, file a fresh trivial issue first.

```bash
cd ~/Developer/projects/portfolio/plexx
dmn run POR-XXX
```

Expect, post-run:
- `docker ps -a | head` shows the `plexx-runner` container exited 0.
- A Plexx PR titled `POR-XXX: <title>`, body starting `Closes POR-XXX`, branch
  `<type>/por-xxx-<slug>` off `main`.
- Linear issue moved to `Done` (review approved + PR merged).
- `~/.dmn/plexx/runs/<run-id>.json` archived.
- No labels with the `mandala/` prefix were applied (only `plexx/`).
- `~/Developer/projects/labyrinth/mandala/` is clean (Mandala untouched).

Prerequisites: `LINEAR_API_TOKEN` (or `LINEAR_API_KEY`), `gh auth login`, and
ideally `CLAUDE_CODE_OAUTH_TOKEN` so the container can refresh its own token
mid-run. Without the OAuth token the container falls back to the host's
`~/.claude` mount and may stall on token refresh in long sessions.

## 4. dmn + mandala-orch coexistence

Run two orchestrators in parallel — one per repo — and verify no interference.

```bash
# Terminal A
cd ~/Developer/projects/portfolio/plexx
dmn run POR-YYY

# Terminal B (simultaneously)
cd ~/Developer/projects/labyrinth/mandala
bun mandala-orch/src/cli.ts run MAN-ZZZ
```

Expect:
- `docker ps` shows both `plexx-runner` and `mandala-runner` containers.
- `~/.dmn/plexx/active-run.json` and `~/.mandala-orch/active-run.json` both
  exist with different `run_id`s.
- `dmn status` shows only the Plexx run; mandala-orch's CLI shows only the
  Mandala run.
- Both runs complete (or fail) independently.

> Both orchestrators publish dev-server ports from `implement` containers.
> The state-dir layer is collision-free by construction (different roots:
> `~/.dmn/<projectName>/` vs `~/.mandala-orch/`). For the port layer, set
> a project-unique `hostPort` on each `devServers` entry in
> `dmn.config.ts` so the two implement containers publish to distinct
> host ports (e.g. Plexx → 25173, Mandala stays on legacy 5173). See
> POR-177.
