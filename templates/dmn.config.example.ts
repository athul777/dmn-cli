// Annotated template for a project's dmn.config.ts. Copy this file to
// your repo root as `dmn.config.ts` and edit the fields. Every consumer
// of dmn (Plexx, Mandala, future projects) needs one of these.

import type { DmnConfig } from "../src/config.ts";

const config: DmnConfig = {
    // Stable slug used in the per-project state directory
    // (~/.dmn/<projectName>/). Pick something filesystem-safe; whatever
    // you choose namespaces this project's active-run.json and runs/
    // history away from every other dmn consumer on the same host.
    projectName: "example",

    // Linear team key — the prefix on issue identifiers (e.g. "POR-163",
    // "PLX-42"). The orchestrator uses this to format commit messages and
    // validate which issues belong to this project.
    linearTeamKey: "EX",

    // Docker image tag the runner container is built as for this project.
    // For a single-executor project this is your project overlay on top of
    // `dmn-runner-base-claude` or `dmn-runner-base-codex`. Mixed runs can
    // override this per invocation with --implement-runner-image and
    // --review-runner-image.
    runnerImage: "example-runner",

    // Namespace for orchestrator-managed Linear labels. Yields
    // "<prefix>/in-phase-run", "<prefix>/needs-human", "<prefix>/halt",
    // "<prefix>/auto-discovered-bug" — one label per orchestrator
    // lifecycle state.
    labelPrefix: "example",

    // How dmn decides the base branch for new worktrees.
    //   - { source: "literal", value: "main" }
    //       Always branch off the named branch. Simplest mode; fits
    //       projects that ship trunk-based to one long-lived line.
    //   - { source: "claude-md-phase-branch" }
    //       Read PHASE_BRANCH=… from CLAUDE.md at repo root (the legacy
    //       mandala-orch convention). Useful when the project organises
    //       work into phase branches rather than direct-to-main.
    baseBranch: { source: "literal", value: "main" },

    // Format strings the runner uses inside the container. `{{ID}}` is
    // replaced with the Linear identifier (e.g. "EX-42") at commit time.
    commitFormat: "<type>: {{ID}} <description>",
    prTitleFormat: "{{ID}}: <title>",
    prBodyPrefix: "Closes {{ID}}",

    // Project-local commands the runner invokes inside the worktree.
    testCmd: "bun test",
    lintCmd: "bun run check",

    // Dev servers the runner starts before the implement step exercises
    // the app. Empty means no dev server is needed. The orchestrator
    // publishes each declared port back to the host so HTTP probes from
    // within the container can hit the running app.
    //
    // If you run more than one dmn consumer on the same host (e.g. two
    // projects with implement tasks in flight at the same time), give
    // each project a distinct `hostPort` so the `-p HOST:CONTAINER`
    // mappings don't collide. `port` stays at whatever the dev server
    // actually binds to inside the container; `hostPort` is the only
    // value the host sees.
    devServers: [
        // {
        //     url: "http://localhost:5173/",
        //     startCmd: "bun run dev",
        //     port: 5173,
        //     // hostPort: 25173, // uncomment + pick a project-unique port to coexist with another dmn consumer
        // },
    ],

    // Controls how `dmn init` materialises this template into a new
    // consumer repo. "render" rewrites placeholders with project-specific
    // values; "opt-out" leaves the template untouched so the operator
    // can hand-edit. Wired up by a later issue.
    template: "render",

    // VCS provider behind PR / branch / review operations. GitHub is the
    // only implemented backend today; `gitlab` and `gitea` are reserved
    // placeholders for future providers. Omit to default to `{ type: "github" }`.
    vcs: { type: "github" },

    // Optional overrides. Default filenames are `.dmn-status.json` and
    // `.dmn-review-verdict` — change only if they clash with files your
    // project already uses at the worktree root.
    // statusFile: ".dmn-status.json",
    // verdictFile: ".dmn-review-verdict",

    // Optional global executor selection. When unset, the workflow step's
    // `agent_executor` is used (the bundled workflow defaults to
    // claude-code). Set `model` / `effort` to override CLI defaults.
    // `dmn run` and `dmn run-phase` can override implementation/review
    // settings for one invocation with --implement-executor,
    // --review-executor, --implement-model, --review-model,
    // --implement-effort, and --review-effort.
    // executor: { type: "claude-code", model: "claude-opus-4-7", effort: "max" },

    // Optional tracker selection. When unset, defaults to
    // `{ type: "linear" }`, matching the historical behavior. Switch to
    // `{ type: "local" }` to use the file-backed local tracker (good for
    // greenfield projects that don't have a Linear workspace yet).
    //
    // `statusMap` overrides the canonical → tracker-native status names.
    // The canonical states are: queued | in_progress | in_review | done
    // | needs_human | canceled. Defaults match Linear's stock workflow
    // ("Queued", "In Progress", "In Review", "Done", ...).
    // tracker: { type: "linear" },
};

export default config;
