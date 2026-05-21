# dmn v0.1 follow-ups

Issues to file in the dmn Linear project after v0.1 ships. One-line each:
title + the trigger that promotes it from backlog to active.

- **Migrate Mandala to dmn** — deferred indefinitely; cut over when Mandala
  has bandwidth and there is a concrete reason to retire the legacy
  `mandala-orch/` package.
- **Publish `dmn-runner-common` and `dmn-runner-base-claude` to a registry**
  — promote when a second host needs to run dmn without rebuilding the
  ~2 GB common base + executor layers locally.
- **Author a `post-session` slash-command template** — render when a consumer
  project asks for end-of-session reporting (Mandala once asked; Plexx does
  not need it at MVP).
- **`dmn doctor` subcommand** — validate that `dmn.config.ts` parses, the
  runner image is built, `~/.dmn/<projectName>/` is writable, and the Linear
  team key resolves. Trigger: the first time a user files a "dmn fails
  silently" report that a one-shot diagnostic would have caught.
- **`dmn logs <run-id>` time-range filtering** — add `--since`/`--until`
  flags. Trigger: the first multi-hour run whose log is large enough that
  `tail -f` is unreadable.
- **`dmn --version` flag** — print the package version. Trigger: anyone
  needs to confirm which dmn build is on PATH (or a release-engineering
  task asks for it). Currently unimplemented; falls through to help.
- **Verbose `dmn run --dry-run` output** — include the rendered runner
  image, published ports, and `DMN_TASK_TYPE=implement` env. Trigger: the
  next time a consumer adds dmn and wants to verify the spawn shape
  without inspecting source.
- **Per-project dev-server ports** — when two orchestrators run in parallel
  they currently fight over port 5173. Allocate ports per project (e.g.
  derive offsets from `dmn.config.ts`) or skip publishing entirely when
  the host already has a dev server bound. Trigger: smoke test 4 hits the
  port collision in practice.
