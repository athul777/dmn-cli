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
- **`dmn --version` flag** — print the package version. Trigger: anyone
  needs to confirm which dmn build is on PATH (or a release-engineering
  task asks for it). Currently unimplemented; falls through to help.
- **Verbose `dmn run --dry-run` output** — include the rendered runner
  image, published ports, and `DMN_TASK_TYPE=implement` env. Trigger: the
  next time a consumer adds dmn and wants to verify the spawn shape
  without inspecting source.
