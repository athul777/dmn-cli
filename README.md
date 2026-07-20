# dmn

Autonomous-agent orchestrator for Linear-driven development. `dmn` reads a Linear project (or an ordered task list), spawns a headless agent container per issue, runs implement → review cycles, and drives the board from `Queued` to `Done`.

Any project can adopt it by adding a `dmn.config.ts` at its root.

## Install

```bash
bun install
bun test       # full test suite
bun link       # registers `dmn` on PATH
```

## Usage

Run these from a consumer project that has a `dmn.config.ts` at its root:

```bash
dmn init                       # render bundled Claude Code + Codex prompts
dmn run --dry-run POR-123      # preview the spawn without containers
dmn run POR-123                # real run: spawn implement → review → merge
```

### Per-run executor overrides

Mix executors within a single run — e.g. Codex for implementation, Claude Code for review:

```bash
dmn run POR-123 \
  --implement-executor codex \
  --implement-runner-image my-project-runner-codex \
  --review-executor claude-code \
  --review-runner-image my-project-runner-claude
```

### Per-task overrides (Linear labels)

When a phase mixes trivial and gnarly tasks, encode the effort per issue in Linear instead of re-specifying flags every run. Add labels namespaced under your project's `labelPrefix`:

```
<labelPrefix>/implement-effort:low        # low | medium | high | xhigh | max
<labelPrefix>/implement-model:claude-opus-4-8
<labelPrefix>/implement-ultracode:false   # true | false
<labelPrefix>/review-effort:max
<labelPrefix>/review-model:claude-sonnet-5
<labelPrefix>/review-ultracode:true
```

Every knob is optional and merges field-by-field. An easy ticket can carry just `implement-effort:low` + `implement-ultracode:false` to run cheap (implement defaults to `ultracode` on, so turn it off to actually dial down); a hard one, `implement-effort:max`. Precedence, most-local first:

```
CLI flag  >  per-issue label  >  config.executor  >  built-in default
```

So `--implement-effort max` still overrides every label for that run, and a label overrides the `dmn.config.ts` executor block. Malformed labels (unknown effort tier, non-boolean ultracode) are ignored with a warning rather than failing the run, and dmn's own bookkeeping labels (`<labelPrefix>/in-phase-run`, …) are left untouched. Applies to `dmn run` and `dmn run-phase`.

See [docs/operating.md](docs/operating.md) for the full operator guide: every CLI command, monitoring, halt/kill, failure recovery, and state layout.

## Runner images

Each task runs inside a runner container. Pull the prebuilt base images from GHCR — they bake in Ubuntu, Node 22, Bun, gh, and (per executor) the Claude Code or Codex CLI:

```bash
docker pull ghcr.io/athul777/dmn-runner-base-claude:latest
docker pull ghcr.io/athul777/dmn-runner-base-codex:latest
# or pin a version:
docker pull ghcr.io/athul777/dmn-runner-base-claude:v1.0.4
docker pull ghcr.io/athul777/dmn-runner-base-codex:v1.0.4
```

Consumer runner Dockerfiles `FROM` the pinned image:

```dockerfile
FROM ghcr.io/athul777/dmn-runner-base-claude:v1.0.4
# project-specific tooling here
```

If GHCR is unreachable, build locally — same Dockerfiles, slower the first time (~5–10 min, ~2.0 GB for the common layer):

```bash
docker build -t dmn-runner-common dmn-runner-common/
docker build -t dmn-runner-base-claude dmn-runner-base-claude/
docker build -t dmn-runner-base-codex dmn-runner-base-codex/
```

### Publishing runner images

`scripts/publish-runner-images.sh <version>` builds all three images for `linux/amd64` + `linux/arm64` with `docker buildx` and pushes them to GHCR. Authenticate first with a GitHub PAT carrying the `write:packages` scope:

```bash
echo "$GHCR_TOKEN" | docker login ghcr.io -u athul777 --password-stdin
scripts/publish-runner-images.sh v1.0.4
```
