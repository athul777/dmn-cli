# dmn

Standalone autonomous-agent orchestrator for Linear-driven development. `dmn` reads a Linear project (or an ordered task list), spawns Claude Code in headless containers per issue, runs implement → review cycles, and drives the board from `Queued` to `Done` without human intervention.

`dmn` descends from `mandala-orch` — the orchestrator built inside the [Mandala](https://github.com/athul777/mandala) project — extracted into its own repository so it can be generalized for any Linear project. Subsequent issues replace Mandala-specific constants with a typed config so a fresh project can adopt `dmn` by writing a single `dmn.config.ts`.

Work tracker: [Linear — dmn project](https://linear.app/labyrinthlabs/project/dmn-5f05964d4a60).

## Quick start

```bash
bun install
bun test
```

123 tests across 7 suites (state, lint, validate-plan, watcher, snapshot, scheduler, spawner) should pass — that's the unchanged baseline carried over from `mandala-orch`.
