import { afterEach, describe, expect, test } from "bun:test";
import { promises as fs } from "node:fs";
import { join } from "node:path";
import { _setConfigForTests, type DmnConfig } from "./config.ts";
import { buildDryRunDockerArgs, versionText } from "./cli.ts";

const BASE_CONFIG: DmnConfig = {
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
    devServers: [
        { url: "http://localhost:5173/", startCmd: "bun run dev", port: 5173 },
        { url: "http://localhost:8787/", startCmd: "bun run api", port: 8787 },
    ],
    template: "render",
    vcs: { type: "github" },
};

afterEach(() => {
    _setConfigForTests(null);
});

describe("buildDryRunDockerArgs", () => {
    test("starts with `docker run --rm` and ends with the configured runner image", () => {
        _setConfigForTests(BASE_CONFIG);
        const argv = buildDryRunDockerArgs(BASE_CONFIG, "PLX-42", {
            repoRoot: "/repo",
        });
        expect(argv.slice(0, 3)).toEqual(["docker", "run", "--rm"]);
        expect(argv[argv.length - 1]).toBe("plexx-runner");
    });

    test("surfaces DMN_TASK_TYPE, LINEAR_ID, and placeholder GH_TOKEN env vars", () => {
        _setConfigForTests(BASE_CONFIG);
        const argv = buildDryRunDockerArgs(BASE_CONFIG, "PLX-42", {
            repoRoot: "/repo",
        });
        expect(argv).toContain("DMN_TASK_TYPE=implement");
        expect(argv).toContain("LINEAR_ID=PLX-42");
        expect(argv).toContain("GH_TOKEN=<gh-token>");
    });

    test("publishes one port per configured dev server", () => {
        _setConfigForTests(BASE_CONFIG);
        const argv = buildDryRunDockerArgs(BASE_CONFIG, "PLX-42", {
            repoRoot: "/repo",
        });
        // Two dev servers → two -p mappings.
        const portFlags = argv
            .map((tok, i) => (tok === "-p" ? argv[i + 1] : null))
            .filter((v): v is string => v !== null);
        expect(portFlags).toEqual(["5173:5173", "8787:8787"]);
    });

    test("applies the host-port offset to every published dev-server port", () => {
        _setConfigForTests(BASE_CONFIG);
        const argv = buildDryRunDockerArgs(BASE_CONFIG, "PLX-42", {
            repoRoot: "/repo",
            hostPortOffset: 10000,
        });
        const portFlags = argv
            .map((tok, i) => (tok === "-p" ? argv[i + 1] : null))
            .filter((v): v is string => v !== null);
        // Host side shifted by 10000; in-container side untouched.
        expect(portFlags).toEqual(["15173:5173", "18787:8787"]);
    });

    test("falls back to 5173:5173 when devServers is empty", () => {
        _setConfigForTests({ ...BASE_CONFIG, devServers: [] });
        const argv = buildDryRunDockerArgs(
            { ...BASE_CONFIG, devServers: [] },
            "PLX-42",
            { repoRoot: "/repo" },
        );
        const portIdx = argv.indexOf("-p");
        expect(portIdx).toBeGreaterThanOrEqual(0);
        expect(argv[portIdx + 1]).toBe("5173:5173");
    });

    test("worktree mount derives from <repoRoot>/.worktrees/<task-id-lc>-<slug>", () => {
        _setConfigForTests(BASE_CONFIG);
        const argv = buildDryRunDockerArgs(BASE_CONFIG, "PLX-42", {
            repoRoot: "/repo",
        });
        expect(argv).toContain("/repo/.worktrees/plx-42-<slug>:/workspace");
    });

    test("uses placeholder secret values so the argv is never confused for a live invocation", () => {
        _setConfigForTests(BASE_CONFIG);
        const argv = buildDryRunDockerArgs(BASE_CONFIG, "PLX-42", {
            repoRoot: "/repo",
        });
        // Each placeholder is wrapped in <…> so a grep for "<" in the dry-run
        // output makes the substitutions obvious.
        expect(argv).toContain("GH_TOKEN=<gh-token>");
        expect(argv).toContain("LINEAR_API_KEY=<linear-api-key>");
        expect(argv).toContain("CLAUDE_CODE_OAUTH_TOKEN=<claude-code-oauth-token>");
    });
});

describe("versionText", () => {
    test("returns `dmn <version>` sourced from package.json", async () => {
        const pkgPath = join(import.meta.dir, "..", "package.json");
        const pkg = JSON.parse(await fs.readFile(pkgPath, "utf-8")) as {
            version: string;
        };
        expect(await versionText()).toBe(`dmn ${pkg.version}`);
    });
});

describe("dmn --version (subprocess)", () => {
    const cliPath = join(import.meta.dir, "cli.ts");

    test("`--version` prints `dmn <version>` and exits 0", async () => {
        const proc = Bun.spawn(["bun", cliPath, "--version"], {
            stdout: "pipe",
            stderr: "pipe",
        });
        const stdout = await new Response(proc.stdout).text();
        const exitCode = await proc.exited;
        expect(exitCode).toBe(0);
        expect(stdout.trim()).toMatch(/^dmn \d+\.\d+\.\d+/);
    });

    test("`-v` is an alias for `--version`", async () => {
        const proc = Bun.spawn(["bun", cliPath, "-v"], {
            stdout: "pipe",
            stderr: "pipe",
        });
        const stdout = await new Response(proc.stdout).text();
        const exitCode = await proc.exited;
        expect(exitCode).toBe(0);
        expect(stdout.trim()).toMatch(/^dmn \d+\.\d+\.\d+/);
    });
});
