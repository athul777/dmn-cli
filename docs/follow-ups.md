# dmn v0.1 follow-ups

Issues to file in the dmn Linear project after v0.1 ships. One-line each:
title + the trigger that promotes it from backlog to active.

- **Migrate Mandala to dmn** — deferred indefinitely; cut over when Mandala
  has bandwidth and there is a concrete reason to retire the legacy
  `mandala-orch/` package.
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
- **`dmn --version` flag** — shipped after v0.1; prints the package version.
- **Verbose `dmn run --dry-run` output** — shipped after v0.1; includes the
  rendered docker args for implement/review steps.
