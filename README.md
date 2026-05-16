# dmn

Standalone autonomous-agent orchestrator for Linear-driven development. `dmn` reads a Linear project (or an ordered task list), spawns Claude Code in headless containers per issue, runs implement → review cycles, and drives the board from `Queued` to `Done` without human intervention.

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
bun test       # 153 tests across 9 files
bun link       # registers `dmn` on PATH
```

Then in a consumer project that has a `dmn.config.ts` at its root:

```bash
dmn init                       # render .claude/commands/{implement,review}-container.md
dmn run --dry-run POR-123      # preview the spawn without containers
dmn run POR-123                # real run: spawn implement → review → merge
```
