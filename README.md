# dmn

Standalone autonomous-agent orchestrator for Linear-driven development. `dmn` reads a Linear project (or an ordered task list), spawns headless agent containers per issue, runs implement → review cycles, and drives the board from `Queued` to `Done` without human intervention.

`dmn` descends from `mandala-orch` — the orchestrator built inside the [Mandala](https://github.com/athul777/mandala) project — extracted into its own repository and generalized so any Linear project can adopt it by writing a single `dmn.config.ts`.

Work tracker: [Linear — dmn project](https://linear.app/labyrinthlabs/project/dmn-5f05964d4a60).

## Status

**v0.1 — shipped 2026-05-16.** First green smoke run against the [Plexx](https://github.com/athul777/plexx) repo. The orchestrator boots from a typed config, renders consumer slash-command templates with `dmn init`, and tracks per-project state under `~/.dmn/<projectName>/` so multiple consumers can coexist without colliding on the active-run lock file.

See [docs/operating.md](docs/operating.md) for the full operator guide (prerequisites, every CLI command, monitoring, halt/kill, failure recovery, state layout, and a first-Plexx-run walkthrough), [docs/smoke-tests.md](docs/smoke-tests.md) for the four manual smoke tests that gate every release, and [docs/follow-ups.md](docs/follow-ups.md) for the v0.1-discovered backlog.

## Consumers

- [Plexx](https://github.com/athul777/plexx) — first non-Mandala consumer; bootstrapped in [POR-167](https://linear.app/labyrinthlabs/issue/POR-167).

## Quick start

```bash
bun install
bun test       # full test suite
bun link       # registers `dmn` on PATH
```

Then in a consumer project that has a `dmn.config.ts` at its root:

```bash
dmn init                       # render bundled Claude Code + Codex prompts
dmn run --dry-run POR-123      # preview the spawn without containers
dmn run POR-123                # real run: spawn implement → review → merge
```

Per-run executor overrides let one task use Codex for implementation and
Claude Code for review:

```bash
dmn run POR-123 \
  --implement-executor codex \
  --implement-runner-image my-project-runner-codex \
  --review-executor claude-code \
  --review-runner-image my-project-runner-claude
```

## Runner images

The orchestrator spawns each task inside a runner container. Pull the
prebuilt base images from GHCR — they bake in Ubuntu, Node 22, Bun, gh,
and (per executor) the Claude Code or Codex CLI.

```bash
docker pull ghcr.io/athul777/dmn-runner-base-claude:latest
docker pull ghcr.io/athul777/dmn-runner-base-codex:latest
# or, pin a version:
docker pull ghcr.io/athul777/dmn-runner-base-claude:v1.0.4
docker pull ghcr.io/athul777/dmn-runner-base-codex:v1.0.4
```

Consumer runner Dockerfiles then `FROM` the pinned image:

```dockerfile
FROM ghcr.io/athul777/dmn-runner-base-claude:v1.0.4
# project-specific tooling here
```

If GHCR is unreachable, build locally instead — same Dockerfiles, just
slower the first time (the common layer alone is ~5–10 min, ~2.0 GB):

```bash
docker build -t dmn-runner-common dmn-runner-common/
docker build -t dmn-runner-base-claude dmn-runner-base-claude/
docker build -t dmn-runner-base-codex dmn-runner-base-codex/
```

Publishing is handled by `scripts/publish-runner-images.sh <version>`.
The script builds all three images for `linux/amd64` + `linux/arm64`
with `docker buildx` and pushes them to GHCR. Authenticate first with a
GitHub PAT carrying the `write:packages` scope:

```bash
echo "$GHCR_TOKEN" | docker login ghcr.io -u athul777 --password-stdin
scripts/publish-runner-images.sh v1.0.4
```
