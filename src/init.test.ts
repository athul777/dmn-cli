import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { _setConfigForTests, type DmnConfig } from "./config.ts";
import { init, renderTemplate } from "./init.ts";

type Argv = {
    subcommand: string | undefined;
    positional: string[];
    flags: Set<string>;
};

let tempDir: string;

beforeEach(async () => {
    tempDir = await fs.mkdtemp(join(tmpdir(), "dmn-init-test-"));
});

afterEach(async () => {
    await fs.rm(tempDir, { recursive: true, force: true });
    _setConfigForTests(null);
});

// Plexx-shaped runtime config for renderTemplate tests. Real Plexx uses a
// distinct linearTeamKey from the dmn-self-test config so substitution drift
// is observable.
const PLEXX_CONFIG: DmnConfig = {
    projectName: "plexx",
    linearTeamKey: "PLX",
    runnerImage: "plexx-runner",
    labelPrefix: "plexx",
    baseBranch: { source: "literal", value: "main" },
    commitFormat: "<type>: {{ID}} <description>",
    prTitleFormat: "{{ID}}: <title>",
    prBodyPrefix: "Closes {{ID}}",
    testCmd: "bun test",
    lintCmd: "bun run check",
    devServers: [{ url: "http://localhost:5173/", startCmd: "bun run dev" }],
    browserVerification: {
        enabled: true,
        triggerGlobs: ["**/*.tsx", "**/*.css"],
    },
    template: "render",
    vcs: { type: "github" },
};

// Same shape but serialised for writing to a real on-disk dmn.config.ts the
// init() entry point can load through the config loader. Mirrors PLEXX_CONFIG.
const PLEXX_CONFIG_BODY = `
const config = {
    projectName: "plexx",
    linearTeamKey: "PLX",
    runnerImage: "plexx-runner",
    labelPrefix: "plexx",
    baseBranch: { source: "literal", value: "main" },
    commitFormat: "<type>: {{ID}} <description>",
    prTitleFormat: "{{ID}}: <title>",
    prBodyPrefix: "Closes {{ID}}",
    testCmd: "bun test",
    lintCmd: "bun run check",
    devServers: [{ url: "http://localhost:5173/", startCmd: "bun run dev" }],
    browserVerification: { enabled: true, triggerGlobs: ["**/*.tsx", "**/*.css"] },
    template: "render",
};
export default config;
`;

const OPT_OUT_CONFIG_BODY = `
const config = {
    projectName: "plexx",
    linearTeamKey: "PLX",
    runnerImage: "plexx-runner",
    labelPrefix: "plexx",
    baseBranch: { source: "literal", value: "main" },
    commitFormat: "<type>: {{ID}} <description>",
    prTitleFormat: "{{ID}}: <title>",
    prBodyPrefix: "Closes {{ID}}",
    testCmd: "bun test",
    lintCmd: "bun run check",
    devServers: [],
    template: "opt-out",
};
export default config;
`;

async function writeConfig(dir: string, body: string): Promise<void> {
    await fs.writeFile(join(dir, "dmn.config.ts"), body);
}

function emptyArgv(flags: string[] = []): Argv {
    return {
        subcommand: "init",
        positional: [],
        flags: new Set(flags),
    };
}

async function readPackageTemplate(name: string): Promise<string> {
    return await fs.readFile(
        join(import.meta.dir, "..", "templates", "agents", "claude-code", name),
        "utf-8",
    );
}

async function exists(path: string): Promise<boolean> {
    try {
        await fs.access(path);
        return true;
    } catch {
        return false;
    }
}

describe("renderTemplate", () => {
    test("substitutes every placeholder in the implement template", async () => {
        const template = await readPackageTemplate(
            "implement-container.template.md",
        );
        const out = renderTemplate(template, PLEXX_CONFIG);

        // Single-token substitutions
        expect(out).toContain("PLX-67"); // {{TEAM_KEY}}-67 in usage doc line
        expect(out).toContain("<type>: PLX-XX <description>"); // commitFormat
        expect(out).toContain("PLX-XX: <title>"); // prTitleFormat
        expect(out).toContain("Closes PLX-XX"); // prBodyPrefix
        expect(out).toContain("`bun test`"); // testCmd inside the browser block
        expect(out).toContain("origin/main"); // baseBranch literal in worktree-add wording
        expect(out).toContain('-f base="main"'); // baseBranch literal in REST PR call
        expect(out).toContain("http://localhost:5173/"); // dev server url
        expect(out).toContain("- **/*.tsx"); // trigger glob bullet
        expect(out).toContain("- **/*.css");

        // No orphans, no Mandala leftovers
        expect(out).not.toContain("{{");
        expect(out).not.toMatch(/\bMAN-\d/);
    });

    test("substitutes every placeholder in the review template", async () => {
        const template = await readPackageTemplate(
            "review-container.template.md",
        );
        const out = renderTemplate(template, PLEXX_CONFIG);

        expect(out).toContain("chore: PLX-XX rebase resolution"); // commit format snippet
        expect(out).toContain("PLX-XX prefix"); // {{TEAM_KEY}}-XX prefix wording
        expect(out).toContain("bun test"); // testCmd
        expect(out).toContain("bun run check"); // lintCmd
        expect(out).not.toContain("{{");
    });

    test("keeps the browser-verification block when enabled (delimiters stripped)", () => {
        const template =
            `Before\n\n<!-- BEGIN BROWSER_VERIFICATION -->\nInside the block\n<!-- END BROWSER_VERIFICATION -->\nAfter\n`;
        const out = renderTemplate(template, PLEXX_CONFIG);
        expect(out).toContain("Inside the block");
        expect(out).not.toContain("<!-- BEGIN BROWSER_VERIFICATION -->");
        expect(out).not.toContain("<!-- END BROWSER_VERIFICATION -->");
    });

    test("drops the browser-verification block when disabled", () => {
        const template =
            `Before\n\n<!-- BEGIN BROWSER_VERIFICATION -->\nInside the block\n<!-- END BROWSER_VERIFICATION -->\nAfter\n`;
        const config: DmnConfig = {
            ...PLEXX_CONFIG,
            browserVerification: { enabled: false, triggerGlobs: [] },
        };
        const out = renderTemplate(template, config);
        expect(out).not.toContain("Inside the block");
        expect(out).not.toContain("<!-- BEGIN BROWSER_VERIFICATION -->");
        expect(out).not.toContain("<!-- END BROWSER_VERIFICATION -->");
        expect(out).toContain("Before");
        expect(out).toContain("After");
    });

    test("drops the browser-verification block when browserVerification is undefined", () => {
        const template =
            `Before\n\n<!-- BEGIN BROWSER_VERIFICATION -->\nInside the block\n<!-- END BROWSER_VERIFICATION -->\nAfter\n`;
        const config: DmnConfig = {
            ...PLEXX_CONFIG,
            browserVerification: undefined,
        };
        const out = renderTemplate(template, config);
        expect(out).not.toContain("Inside the block");
        expect(out).not.toContain("<!-- BEGIN BROWSER_VERIFICATION -->");
    });

    test("uses claude-md-phase-branch wording when baseBranch.source is claude-md-phase-branch", () => {
        const template = `Desc: {{BASE_BRANCH_DESC}}\nName: {{BASE_BRANCH_NAME}}\n`;
        const config: DmnConfig = {
            ...PLEXX_CONFIG,
            baseBranch: { source: "claude-md-phase-branch" },
        };
        const out = renderTemplate(template, config);
        expect(out).toContain("Desc: PHASE_BRANCH (read from CLAUDE.md)");
        expect(out).toContain("Name: ${PHASE_BRANCH}");
    });

    test("defaults DEV_SERVER_URL when no devServers configured", () => {
        const template = `Server: {{DEV_SERVER_URL}}\n`;
        const config: DmnConfig = { ...PLEXX_CONFIG, devServers: [] };
        const out = renderTemplate(template, config);
        expect(out).toContain("Server: http://localhost:5173/");
    });

    test("PR_BODY_PREFIX renders empty when config value is empty", () => {
        const template = `Body: '{{PR_BODY_PREFIX}}'\n`;
        const config: DmnConfig = { ...PLEXX_CONFIG, prBodyPrefix: "" };
        const out = renderTemplate(template, config);
        expect(out).toContain("Body: ''");
    });

    test("throws when an unknown placeholder survives substitution", () => {
        const template = `Hello {{UNKNOWN_PLACEHOLDER}}\n`;
        expect(() => renderTemplate(template, PLEXX_CONFIG)).toThrow(
            /UNKNOWN_PLACEHOLDER/,
        );
    });
});

describe("init", () => {
    test("writes both files with rendered content from dmn.config.ts", async () => {
        await writeConfig(tempDir, PLEXX_CONFIG_BODY);
        const code = await init(emptyArgv(), tempDir);
        expect(code).toBe(0);

        const implementPath = join(
            tempDir,
            ".claude/commands/implement-container.md",
        );
        const reviewPath = join(
            tempDir,
            ".claude/commands/review-container.md",
        );
        const implement = await fs.readFile(implementPath, "utf-8");
        const review = await fs.readFile(reviewPath, "utf-8");

        expect(implement).toContain("PLX-XX");
        expect(implement).not.toContain("{{");
        expect(review).toContain("PLX-XX");
        expect(review).not.toContain("{{");
    });

    test("second run is byte-identical and skips writing", async () => {
        await writeConfig(tempDir, PLEXX_CONFIG_BODY);
        await init(emptyArgv(), tempDir);
        const implementPath = join(
            tempDir,
            ".claude/commands/implement-container.md",
        );
        const firstContent = await fs.readFile(implementPath, "utf-8");

        const code = await init(emptyArgv(), tempDir);
        expect(code).toBe(0);

        const secondContent = await fs.readFile(implementPath, "utf-8");
        expect(secondContent).toBe(firstContent);
    });

    test("drift detection: hand-edit + no --force preserves edit, returns 0", async () => {
        await writeConfig(tempDir, PLEXX_CONFIG_BODY);
        await init(emptyArgv(), tempDir);
        const implementPath = join(
            tempDir,
            ".claude/commands/implement-container.md",
        );
        const hand = "hand-edited content\n";
        await fs.writeFile(implementPath, hand);

        const code = await init(emptyArgv(), tempDir);
        expect(code).toBe(0);

        const after = await fs.readFile(implementPath, "utf-8");
        expect(after).toBe(hand);
    });

    test("--force overwrites a hand-edited file", async () => {
        await writeConfig(tempDir, PLEXX_CONFIG_BODY);
        await init(emptyArgv(), tempDir);
        const implementPath = join(
            tempDir,
            ".claude/commands/implement-container.md",
        );
        await fs.writeFile(implementPath, "hand-edited\n");

        const code = await init(emptyArgv(["--force"]), tempDir);
        expect(code).toBe(0);

        const after = await fs.readFile(implementPath, "utf-8");
        expect(after).not.toBe("hand-edited\n");
        expect(after).toContain("Implementation Agent Protocol");
    });

    test("opt-out skips render and does not create .claude/commands/", async () => {
        await writeConfig(tempDir, OPT_OUT_CONFIG_BODY);
        const code = await init(emptyArgv(), tempDir);
        expect(code).toBe(0);

        expect(await exists(join(tempDir, ".claude/commands"))).toBe(false);
        expect(await exists(join(tempDir, ".claude"))).toBe(false);
    });

    test("codex executor renders prompts into .dmn/prompts/, not .claude/commands/", async () => {
        const codexConfigBody = `
const config = {
    projectName: "plexx",
    linearTeamKey: "PLX",
    runnerImage: "plexx-runner",
    labelPrefix: "plexx",
    baseBranch: { source: "literal", value: "main" },
    commitFormat: "<type>: {{ID}} <description>",
    prTitleFormat: "{{ID}}: <title>",
    prBodyPrefix: "Closes {{ID}}",
    testCmd: "bun test",
    lintCmd: "bun run check",
    devServers: [],
    template: "render",
    executor: { type: "codex" },
};
export default config;
`;
        await writeConfig(tempDir, codexConfigBody);
        const code = await init(emptyArgv(), tempDir);
        expect(code).toBe(0);

        // Codex output paths
        expect(await exists(join(tempDir, ".dmn/prompts/implement.md"))).toBe(true);
        expect(await exists(join(tempDir, ".dmn/prompts/review.md"))).toBe(true);
        // Claude output paths should not be created when executor is codex
        expect(await exists(join(tempDir, ".claude/commands/implement-container.md"))).toBe(false);
        expect(await exists(join(tempDir, ".claude/commands/review-container.md"))).toBe(false);

        const implement = await fs.readFile(
            join(tempDir, ".dmn/prompts/implement.md"),
            "utf-8",
        );
        // The {{...}} placeholders should have been substituted at init time
        // but the ${TASK_IDENTIFIER} bash-style placeholder must survive
        // because the runner entrypoint substitutes it at container start.
        expect(implement).not.toContain("{{");
        expect(implement).toContain("${TASK_IDENTIFIER}");
    });

    test("missing dmn.config.ts returns 1 with a pointer to the example template", async () => {
        const errors: string[] = [];
        const origError = console.error;
        console.error = (...args: unknown[]) => {
            errors.push(args.map(String).join(" "));
        };
        try {
            const code = await init(emptyArgv(), tempDir);
            expect(code).toBe(1);
            expect(errors.join("\n")).toMatch(/dmn\.config\.example\.ts/);
        } finally {
            console.error = origError;
        }
    });
});
