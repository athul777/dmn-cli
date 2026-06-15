import { describe, expect, test } from "bun:test";
import type { DmnConfig } from "../config.ts";
import { CLAUDE_CODE_BASE_IMAGE } from "./claude-code.ts";
import { CODEX_BASE_IMAGE } from "./codex.ts";
import { createExecutor } from "./index.ts";

function baseConfig(overrides: Partial<DmnConfig> = {}): DmnConfig {
    return {
        projectName: "test",
        linearTeamKey: "TST",
        runnerImage: "test-runner",
        labelPrefix: "test",
        baseBranch: { source: "literal", value: "main" },
        commitFormat: "<type>: {{ID}} <description>",
        prTitleFormat: "{{ID}}: <title>",
        prBodyPrefix: "Closes {{ID}}",
        testCmd: "bun test",
        lintCmd: "bun run check",
        devServers: [],
        template: "render",
        ...overrides,
    };
}

describe("createExecutor", () => {
    test("defaults to claude-code when DmnConfig.executor is unset", () => {
        const ex = createExecutor(baseConfig());
        expect(ex.imageName).toBe(CLAUDE_CODE_BASE_IMAGE);
        expect(ex.templatePack).toBe("claude-code");
    });

    test("dispatches to claude-code when type='claude-code'", () => {
        const ex = createExecutor(
            baseConfig({ executor: { type: "claude-code" } }),
        );
        expect(ex.imageName).toBe(CLAUDE_CODE_BASE_IMAGE);
    });

    test("honours executor.imageName override", () => {
        const ex = createExecutor(
            baseConfig({
                executor: { type: "claude-code", imageName: "custom" },
            }),
        );
        expect(ex.imageName).toBe("custom");
    });

    test("threads claudeOauthToken from env through to the executor", () => {
        const ex = createExecutor(baseConfig(), {
            claudeOauthToken: "sk-ant-oat-xxx",
            claudeConfigFile: "/home/u/.claude.json",
        });
        const cmd = ex.buildRunArgs({
            image: "test-runner",
            taskType: "implement",
            linearId: "TST-1",
            ghToken: "gh_xxx",
            bunCacheDir: "/cache",
            worktreeDir: "/w",
            repoRoot: "/r",
            containerName: "c",
            devServers: [],
            publishDevPort: false,
            statusFile: ".dmn-status.json",
            verdictFile: ".dmn-review-verdict",
            skills: [],
        });
        expect(cmd).toContain("CLAUDE_CODE_OAUTH_TOKEN=sk-ant-oat-xxx");
    });

    test("dispatches to codex when type='codex'", () => {
        const ex = createExecutor(
            baseConfig({ executor: { type: "codex" } }),
        );
        expect(ex.imageName).toBe(CODEX_BASE_IMAGE);
        expect(ex.templatePack).toBe("codex");
    });

    test("codex executor honours imageName override", () => {
        const ex = createExecutor(
            baseConfig({
                executor: { type: "codex", imageName: "custom-codex" },
            }),
        );
        expect(ex.imageName).toBe("custom-codex");
    });

    test("threads openaiApiKey from env into the codex executor", () => {
        const ex = createExecutor(
            baseConfig({ executor: { type: "codex" } }),
            { openaiApiKey: "sk-openai-xxx" },
        );
        const cmd = ex.buildRunArgs({
            image: "test-runner",
            taskType: "implement",
            linearId: "TST-1",
            ghToken: "gh_xxx",
            bunCacheDir: "/cache",
            worktreeDir: "/w",
            repoRoot: "/r",
            containerName: "c",
            devServers: [],
            publishDevPort: false,
            statusFile: ".dmn-status.json",
            verdictFile: ".dmn-review-verdict",
            skills: [],
        });
        expect(cmd).toContain("OPENAI_API_KEY=sk-openai-xxx");
    });

    test("threads codexAuthFile from env into the codex executor", () => {
        const ex = createExecutor(
            baseConfig({ executor: { type: "codex" } }),
            { codexAuthFile: "/home/u/.codex/auth.json" },
        );
        const cmd = ex.buildRunArgs({
            image: "test-runner",
            taskType: "implement",
            linearId: "TST-1",
            ghToken: "gh_xxx",
            bunCacheDir: "/cache",
            worktreeDir: "/w",
            repoRoot: "/r",
            containerName: "c",
            devServers: [],
            publishDevPort: false,
            statusFile: ".dmn-status.json",
            verdictFile: ".dmn-review-verdict",
            skills: [],
        });
        expect(cmd).toContain(
            "/home/u/.codex/auth.json:/tmp/codex-host-auth.json:ro",
        );
    });

    test("threads codex executor.effort and executor.model through to env vars", () => {
        const ex = createExecutor(
            baseConfig({
                executor: {
                    type: "codex",
                    effort: "medium",
                    model: "gpt-5",
                },
            }),
        );
        const cmd = ex.buildRunArgs({
            image: "test-runner",
            taskType: "implement",
            linearId: "TST-1",
            ghToken: "gh_xxx",
            bunCacheDir: "/cache",
            worktreeDir: "/w",
            repoRoot: "/r",
            containerName: "c",
            devServers: [],
            publishDevPort: false,
            statusFile: ".dmn-status.json",
            verdictFile: ".dmn-review-verdict",
            skills: [],
        });
        expect(cmd).toContain("CODEX_EFFORT=medium");
        expect(cmd).toContain("CODEX_MODEL=gpt-5");
    });

    test("threads executor.effort and executor.model through to env vars", () => {
        const ex = createExecutor(
            baseConfig({
                executor: {
                    type: "claude-code",
                    effort: "medium",
                    model: "claude-opus-4-7",
                },
            }),
        );
        const cmd = ex.buildRunArgs({
            image: "test-runner",
            taskType: "implement",
            linearId: "TST-1",
            ghToken: "gh_xxx",
            bunCacheDir: "/cache",
            worktreeDir: "/w",
            repoRoot: "/r",
            containerName: "c",
            devServers: [],
            publishDevPort: false,
            statusFile: ".dmn-status.json",
            verdictFile: ".dmn-review-verdict",
            skills: [],
        });
        expect(cmd).toContain("CLAUDE_EFFORT=medium");
        expect(cmd).toContain("CLAUDE_MODEL=claude-opus-4-7");
    });
});
