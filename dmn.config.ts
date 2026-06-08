// dmn's self-test configuration. Used when `bun test` (or `dmn` itself)
// runs from this repo's root so the orchestrator's own code paths exercise
// loadConfig() against a real file. Consumer projects (Plexx, Mandala, …)
// ship their own dmn.config.ts with the same shape.

import type { DmnConfig } from "./src/config.ts";

const config: DmnConfig = {
    projectName: "dmn-self-test",
    linearTeamKey: "DMN",
    runnerImage: "dmn-runner",
    labelPrefix: "dmn",

    baseBranch: { source: "literal", value: "main" },

    commitFormat: "<type>: {{ID}} <description>",
    prTitleFormat: "{{ID}}: <title>",
    prBodyPrefix: "Closes {{ID}}",

    testCmd: "bun test",
    lintCmd: "bun run check",

    devServers: [],

    template: "render",

    vcs: { type: "github" },

    tracker: {
        type: "linear",
        statusMap: {
            queued: "Queued",
            in_progress: "In Progress",
            in_review: "In Review",
            done: "Done",
            canceled: "Canceled",
            needs_human: "Needs Human",
        },
    },
};

export default config;
