// Executor factory. Maps `config.executor.type` to a concrete
// AgentExecutor instance, threading runtime auth (Claude OAuth token,
// etc.) in from the env. Centralised here so cli.ts has a single seam to
// call when picking up a task.

import type { DmnConfig, ExecutorConfig } from "../config.ts";
import { createClaudeCodeExecutor } from "./claude-code.ts";
import type { AgentExecutor } from "./types.ts";

/** Runtime auth + env values pulled from process.env, threaded into the
 *  executor at construction. Kept separate from DmnConfig so secrets do
 *  not need to live in the config file. */
export type ExecutorEnv = {
    claudeOauthToken?: string;
    claudeConfigFile?: string;
};

/** Default executor type when DmnConfig.executor is unset — preserves
 *  the pre-POR-209 behavior for projects that haven't migrated their
 *  config yet. */
export const DEFAULT_EXECUTOR_TYPE = "claude-code";

export function createExecutor(
    config: DmnConfig,
    env: ExecutorEnv = {},
): AgentExecutor {
    const ec: ExecutorConfig = config.executor ?? { type: DEFAULT_EXECUTOR_TYPE };
    switch (ec.type) {
        case "claude-code":
            return createClaudeCodeExecutor({
                imageName: ec.imageName,
                model: ec.model,
                effort: ec.effort,
                claudeOauthToken: env.claudeOauthToken,
                claudeConfigFile: env.claudeConfigFile,
            });
        default: {
            // Exhaustiveness check — when a new executor type is added to
            // the discriminated union but not handled here, the assignment
            // to `_unreachable` becomes a compile error.
            const _unreachable: never = ec.type;
            throw new Error(`unknown executor type: ${_unreachable}`);
        }
    }
}

export type { AgentExecutor, ExecutorTaskArgs, ParseStatusArgs, RunResult } from "./types.ts";
