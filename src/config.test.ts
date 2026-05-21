import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { _setConfigForTests, type DmnConfig, getConfig, loadConfig } from "./config.ts";

let tempDir: string;

beforeEach(async () => {
    tempDir = await fs.mkdtemp(join(tmpdir(), "dmn-config-test-"));
});

afterEach(async () => {
    await fs.rm(tempDir, { recursive: true, force: true });
    _setConfigForTests(null);
});

async function writeConfigFile(body: string): Promise<void> {
    await fs.writeFile(join(tempDir, "dmn.config.ts"), body);
}

const VALID_LITERAL_CONFIG = `
const config = {
    projectName: "test-project",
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
};
export default config;
`;

const VALID_PHASE_BRANCH_CONFIG = `
const config = {
    projectName: "phase-project",
    linearTeamKey: "PHS",
    runnerImage: "phase-runner",
    labelPrefix: "phase",
    baseBranch: { source: "claude-md-phase-branch" },
    commitFormat: "<type>: {{ID}} <description>",
    prTitleFormat: "{{ID}}: <title>",
    prBodyPrefix: "Closes {{ID}}",
    testCmd: "bun test",
    lintCmd: "bun run check",
    devServers: [{ url: "http://localhost:5173/", startCmd: "bun run dev" }],
    template: "opt-out",
};
export default config;
`;

describe("loadConfig", () => {
    test("loads a valid literal-base-branch config and exposes it via getConfig", async () => {
        await writeConfigFile(VALID_LITERAL_CONFIG);
        const cfg = await loadConfig(tempDir);
        expect(cfg.projectName).toBe("test-project");
        expect(cfg.linearTeamKey).toBe("TST");
        expect(cfg.runnerImage).toBe("test-runner");
        expect(cfg.labelPrefix).toBe("test");
        expect(cfg.baseBranch).toEqual({ source: "literal", value: "main" });
        expect(getConfig()).toBe(cfg);
    });

    test("loads a claude-md-phase-branch config with devServers", async () => {
        await writeConfigFile(VALID_PHASE_BRANCH_CONFIG);
        const cfg = await loadConfig(tempDir);
        expect(cfg.baseBranch).toEqual({ source: "claude-md-phase-branch" });
        expect(cfg.devServers).toHaveLength(1);
        expect(cfg.devServers[0].url).toBe("http://localhost:5173/");
    });

    test("throws a friendly error when dmn.config.ts is missing", async () => {
        await expect(loadConfig(tempDir)).rejects.toThrow(/dmn\.config\.ts not found/);
        await expect(loadConfig(tempDir)).rejects.toThrow(
            /templates\/dmn\.config\.example\.ts/,
        );
    });

    test("throws when a required string field is missing", async () => {
        await writeConfigFile(
            VALID_LITERAL_CONFIG.replace(/projectName: "test-project",\n\s*/, ""),
        );
        await expect(loadConfig(tempDir)).rejects.toThrow(
            /required field 'projectName' must be a string/,
        );
    });

    test("throws when baseBranch.source is not one of the two valid values", async () => {
        await writeConfigFile(
            VALID_LITERAL_CONFIG.replace(
                `baseBranch: { source: "literal", value: "main" }`,
                `baseBranch: { source: "git-default" }`,
            ),
        );
        await expect(loadConfig(tempDir)).rejects.toThrow(
            /baseBranch\.source must be 'literal' or 'claude-md-phase-branch'/,
        );
    });

    test("throws when baseBranch.source is 'literal' but value is missing", async () => {
        await writeConfigFile(
            VALID_LITERAL_CONFIG.replace(
                `baseBranch: { source: "literal", value: "main" }`,
                `baseBranch: { source: "literal" }`,
            ),
        );
        await expect(loadConfig(tempDir)).rejects.toThrow(
            /baseBranch\.value must be a non-empty string/,
        );
    });

    test("throws when devServers is not an array", async () => {
        await writeConfigFile(
            VALID_LITERAL_CONFIG.replace(
                "devServers: [],",
                'devServers: "none",',
            ),
        );
        await expect(loadConfig(tempDir)).rejects.toThrow(
            /'devServers' must be an array/,
        );
    });

    test("throws when template is neither 'render' nor 'opt-out'", async () => {
        await writeConfigFile(
            VALID_LITERAL_CONFIG.replace(
                `template: "render",`,
                `template: "custom",`,
            ),
        );
        await expect(loadConfig(tempDir)).rejects.toThrow(
            /template must be 'render' or 'opt-out'/,
        );
    });

    test("accepts an explicit claude-code executor block", async () => {
        await writeConfigFile(
            VALID_LITERAL_CONFIG.replace(
                `template: "render",`,
                `template: "render",\n    executor: { type: "claude-code", model: "claude-opus-4-7", effort: "max" },`,
            ),
        );
        const cfg = await loadConfig(tempDir);
        expect(cfg.executor).toEqual({
            type: "claude-code",
            model: "claude-opus-4-7",
            effort: "max",
        });
    });

    test("leaves executor undefined when the field is omitted (default applied by factory)", async () => {
        await writeConfigFile(VALID_LITERAL_CONFIG);
        const cfg = await loadConfig(tempDir);
        expect(cfg.executor).toBeUndefined();
    });

    test("accepts an explicit codex executor block", async () => {
        await writeConfigFile(
            VALID_LITERAL_CONFIG.replace(
                `template: "render",`,
                `template: "render",\n    executor: { type: "codex", model: "gpt-5", effort: "high" },`,
            ),
        );
        const cfg = await loadConfig(tempDir);
        expect(cfg.executor).toEqual({
            type: "codex",
            model: "gpt-5",
            effort: "high",
        });
    });

    test("throws when executor.type is unknown", async () => {
        await writeConfigFile(
            VALID_LITERAL_CONFIG.replace(
                `template: "render",`,
                `template: "render",\n    executor: { type: "imaginary" },`,
            ),
        );
        await expect(loadConfig(tempDir)).rejects.toThrow(
            /executor\.type must be 'claude-code' or 'codex'/,
        );
    });

    test("leaves tracker undefined when the field is omitted (default applied by factory)", async () => {
        await writeConfigFile(VALID_LITERAL_CONFIG);
        const cfg = await loadConfig(tempDir);
        expect(cfg.tracker).toBeUndefined();
    });

    test("accepts an explicit linear tracker block with statusMap override", async () => {
        const statusMapJson = `{ queued: "To Do", in_progress: "Doing", in_review: "Reviewing", done: "Shipped", needs_human: "Escalated", canceled: "Cancelled" }`;
        await writeConfigFile(
            VALID_LITERAL_CONFIG.replace(
                `template: "render",`,
                `template: "render",\n    tracker: { type: "linear", statusMap: ${statusMapJson} },`,
            ),
        );
        const cfg = await loadConfig(tempDir);
        expect(cfg.tracker?.type).toBe("linear");
        expect(cfg.tracker?.statusMap?.queued).toBe("To Do");
    });

    test("accepts a local tracker block", async () => {
        await writeConfigFile(
            VALID_LITERAL_CONFIG.replace(
                `template: "render",`,
                `template: "render",\n    tracker: { type: "local", dir: ".dmn/issues" },`,
            ),
        );
        const cfg = await loadConfig(tempDir);
        expect(cfg.tracker?.type).toBe("local");
    });

    test("throws when tracker.type is neither 'linear' nor 'local'", async () => {
        await writeConfigFile(
            VALID_LITERAL_CONFIG.replace(
                `template: "render",`,
                `template: "render",\n    tracker: { type: "imaginary" },`,
            ),
        );
        await expect(loadConfig(tempDir)).rejects.toThrow(
            /tracker\.type must be 'linear' or 'local'/,
        );
    });

    test("throws when tracker.statusMap is missing a canonical status key", async () => {
        const incomplete = `{ queued: "Q", in_progress: "P", in_review: "R", done: "D", needs_human: "N" }`;
        await writeConfigFile(
            VALID_LITERAL_CONFIG.replace(
                `template: "render",`,
                `template: "render",\n    tracker: { type: "linear", statusMap: ${incomplete} },`,
            ),
        );
        await expect(loadConfig(tempDir)).rejects.toThrow(
            /tracker\.statusMap\.canceled must be a non-empty string/,
        );
    });
});

describe("getConfig", () => {
    test("throws when loadConfig has not been called", () => {
        _setConfigForTests(null);
        expect(() => getConfig()).toThrow(/loadConfig\(\) before getConfig\(\)/);
    });

    test("returns the value injected by _setConfigForTests", () => {
        const fake: DmnConfig = {
            projectName: "injected",
            linearTeamKey: "INJ",
            runnerImage: "inj-runner",
            labelPrefix: "inj",
            baseBranch: { source: "literal", value: "trunk" },
            commitFormat: "",
            prTitleFormat: "",
            prBodyPrefix: "",
            testCmd: "",
            lintCmd: "",
            devServers: [],
            template: "render",
            vcs: { type: "github" },
        };
        _setConfigForTests(fake);
        expect(getConfig()).toBe(fake);
    });
});

describe("vcs field", () => {
    test("defaults to { type: 'github' } when omitted (backwards-compat with pre-POR-205 configs)", async () => {
        await writeConfigFile(VALID_LITERAL_CONFIG);
        const cfg = await loadConfig(tempDir);
        expect(cfg.vcs).toEqual({ type: "github" });
    });

    test("accepts an explicit { type: 'github' }", async () => {
        await writeConfigFile(
            VALID_LITERAL_CONFIG.replace(
                "template: \"render\",",
                "template: \"render\",\n    vcs: { type: \"github\" },",
            ),
        );
        const cfg = await loadConfig(tempDir);
        expect(cfg.vcs).toEqual({ type: "github" });
    });

    test("rejects an unknown vcs.type", async () => {
        await writeConfigFile(
            VALID_LITERAL_CONFIG.replace(
                "template: \"render\",",
                "template: \"render\",\n    vcs: { type: \"bitbucket\" },",
            ),
        );
        await expect(loadConfig(tempDir)).rejects.toThrow(
            /vcs\.type must be one of 'github', 'gitlab', 'gitea'/,
        );
    });

    test("rejects a non-object vcs value", async () => {
        await writeConfigFile(
            VALID_LITERAL_CONFIG.replace(
                "template: \"render\",",
                "template: \"render\",\n    vcs: \"github\",",
            ),
        );
        await expect(loadConfig(tempDir)).rejects.toThrow(
            /'vcs' must be an object with a 'type' field/,
        );
    });
});
