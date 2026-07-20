import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { _setConfigForTests, type DmnConfig } from "./config.ts";
import {
    buildDryRunDockerArgs,
    type RunStepSettings,
    resolveCodexAuthFile,
    taskOverridesFor,
    versionText,
} from "./cli.ts";
import type { Issue } from "./tracker/types.ts";

/** Minimal Issue fixture — only id + labels matter to taskOverridesFor. */
function issueWithLabels(id: string, labels: string[]): Issue {
    return {
        id,
        nativeId: id,
        title: "t",
        description: "",
        status: "queued",
        labels,
        assignee: null,
        blockers: [],
        project: null,
        milestone: null,
        createdAt: "2026-01-01T00:00:00Z",
        updatedAt: "2026-01-01T00:00:00Z",
        completedAt: null,
        canceledAt: null,
    };
}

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

    test("codex dry-run shows placeholder auth-file and API-key wiring without a real auth path", () => {
        const config: DmnConfig = {
            ...BASE_CONFIG,
            executor: { type: "codex", model: "gpt-5", effort: "high" },
        };
        _setConfigForTests(config);
        const argv = buildDryRunDockerArgs(config, "PLX-42", {
            repoRoot: "/repo",
        });
        expect(argv).toContain(
            "<codex-auth-file>:/tmp/codex-host-auth.json:ro",
        );
        expect(argv).toContain("OPENAI_API_KEY=<openai-api-key>");
        expect(argv).toContain("CODEX_MODEL=gpt-5");
        expect(argv).toContain("CODEX_EFFORT=high");
        expect(argv.some((s) => s.includes(".codex/auth.json"))).toBe(false);
    });

    test("per-role settings can build Codex implement and Claude review commands", () => {
        const settings: RunStepSettings = {
            implement: {
                executor: "codex",
                model: "gpt-5",
                effort: "high",
                runnerImage: "plexx-runner-codex",
            },
            review: {
                executor: "claude-code",
                model: "claude-opus-4-7",
                effort: "max",
                runnerImage: "plexx-runner-claude",
            },
        };
        _setConfigForTests(BASE_CONFIG);

        const implement = buildDryRunDockerArgs(BASE_CONFIG, "PLX-42", {
            repoRoot: "/repo",
            stepSettings: settings,
            taskType: "implement",
        });
        expect(implement).toContain("CODEX_MODEL=gpt-5");
        expect(implement).toContain("CODEX_EFFORT=high");
        expect(implement).toContain("plexx-runner-codex");
        expect(implement).toContain("LINEAR_ID=PLX-42");

        const review = buildDryRunDockerArgs(BASE_CONFIG, "PLX-42", {
            repoRoot: "/repo",
            stepSettings: settings,
            taskType: "review",
            prNumber: 99,
        });
        expect(review).toContain("CLAUDE_MODEL=claude-opus-4-7");
        expect(review).toContain("CLAUDE_EFFORT=max");
        expect(review).toContain("plexx-runner-claude");
        expect(review).toContain("PR_NUMBER=99");
        expect(review).not.toContain("LINEAR_ID=PLX-42");
        expect(review).not.toContain("-p");
    });

    test("implement runs default to ultracode + xhigh through the resolver", () => {
        _setConfigForTests(BASE_CONFIG);
        const argv = buildDryRunDockerArgs(BASE_CONFIG, "PLX-42", {
            repoRoot: "/repo",
            taskType: "implement",
        });
        expect(argv).toContain("CLAUDE_ULTRACODE=1");
        expect(argv).toContain("CLAUDE_EFFORT=xhigh");
    });

    test("executor.ultracode=false disables ultracode on implement through the resolver", () => {
        const config: DmnConfig = {
            ...BASE_CONFIG,
            executor: { type: "claude-code", ultracode: false },
        };
        _setConfigForTests(config);
        const argv = buildDryRunDockerArgs(config, "PLX-42", {
            repoRoot: "/repo",
            taskType: "implement",
        });
        expect(argv.some((s) => s.startsWith("CLAUDE_ULTRACODE="))).toBe(false);
    });

    test("review runs never get ultracode through the resolver", () => {
        _setConfigForTests(BASE_CONFIG);
        const argv = buildDryRunDockerArgs(BASE_CONFIG, "PLX-42", {
            repoRoot: "/repo",
            taskType: "review",
            prNumber: 7,
        });
        expect(argv.some((s) => s.startsWith("CLAUDE_ULTRACODE="))).toBe(false);
    });
});

describe("per-task label overrides through the resolver", () => {
    test("implement effort label overrides the xhigh default", () => {
        _setConfigForTests(BASE_CONFIG);
        const argv = buildDryRunDockerArgs(BASE_CONFIG, "PLX-42", {
            repoRoot: "/repo",
            taskType: "implement",
            taskOverrides: { implement: { effort: "low" } },
        });
        expect(argv).toContain("CLAUDE_EFFORT=low");
        expect(argv).not.toContain("CLAUDE_EFFORT=xhigh");
    });

    test("implement model label sets CLAUDE_MODEL", () => {
        _setConfigForTests(BASE_CONFIG);
        const argv = buildDryRunDockerArgs(BASE_CONFIG, "PLX-42", {
            repoRoot: "/repo",
            taskType: "implement",
            taskOverrides: { implement: { model: "claude-opus-4-8" } },
        });
        expect(argv).toContain("CLAUDE_MODEL=claude-opus-4-8");
    });

    test("implement ultracode:false label turns off the ultracode default", () => {
        _setConfigForTests(BASE_CONFIG);
        const argv = buildDryRunDockerArgs(BASE_CONFIG, "PLX-42", {
            repoRoot: "/repo",
            taskType: "implement",
            taskOverrides: { implement: { ultracode: false } },
        });
        expect(argv.some((s) => s.startsWith("CLAUDE_ULTRACODE="))).toBe(false);
    });

    test("review labels apply to review and do not leak from the implement role", () => {
        _setConfigForTests(BASE_CONFIG);
        const argv = buildDryRunDockerArgs(BASE_CONFIG, "PLX-42", {
            repoRoot: "/repo",
            taskType: "review",
            prNumber: 7,
            taskOverrides: {
                implement: { effort: "low" },
                review: { model: "claude-sonnet-5", effort: "max" },
            },
        });
        expect(argv).toContain("CLAUDE_MODEL=claude-sonnet-5");
        expect(argv).toContain("CLAUDE_EFFORT=max");
    });

    test("a CLI flag beats a per-task label (more-local signal wins)", () => {
        _setConfigForTests(BASE_CONFIG);
        const argv = buildDryRunDockerArgs(BASE_CONFIG, "PLX-42", {
            repoRoot: "/repo",
            taskType: "implement",
            stepSettings: { implement: { effort: "max" }, review: {} },
            taskOverrides: { implement: { effort: "low" } },
        });
        expect(argv).toContain("CLAUDE_EFFORT=max");
        expect(argv).not.toContain("CLAUDE_EFFORT=low");
    });

    test("a per-task label beats the config executor block, field by field", () => {
        const config: DmnConfig = {
            ...BASE_CONFIG,
            executor: {
                type: "claude-code",
                effort: "high",
                model: "claude-opus-4-7",
            },
        };
        _setConfigForTests(config);
        const argv = buildDryRunDockerArgs(config, "PLX-42", {
            repoRoot: "/repo",
            taskType: "implement",
            taskOverrides: { implement: { effort: "max" } },
        });
        // label wins on effort …
        expect(argv).toContain("CLAUDE_EFFORT=max");
        // … but the un-overridden model still falls through to config.
        expect(argv).toContain("CLAUDE_MODEL=claude-opus-4-7");
    });

    test("effort/model labels apply across a codex executor too", () => {
        const config: DmnConfig = {
            ...BASE_CONFIG,
            executor: { type: "codex", model: "gpt-5" },
        };
        _setConfigForTests(config);
        const argv = buildDryRunDockerArgs(config, "PLX-42", {
            repoRoot: "/repo",
            taskType: "implement",
            taskOverrides: { implement: { effort: "low" } },
        });
        expect(argv).toContain("CODEX_EFFORT=low");
        expect(argv).toContain("CODEX_MODEL=gpt-5");
    });

    test("absent taskOverrides preserves the default implement behaviour", () => {
        _setConfigForTests(BASE_CONFIG);
        const argv = buildDryRunDockerArgs(BASE_CONFIG, "PLX-42", {
            repoRoot: "/repo",
            taskType: "implement",
        });
        expect(argv).toContain("CLAUDE_ULTRACODE=1");
        expect(argv).toContain("CLAUDE_EFFORT=xhigh");
    });

    test("review-ultracode:true enables ultracode on a review run", () => {
        _setConfigForTests(BASE_CONFIG);
        const argv = buildDryRunDockerArgs(BASE_CONFIG, "PLX-42", {
            repoRoot: "/repo",
            taskType: "review",
            prNumber: 7,
            taskOverrides: { review: { ultracode: true } },
        });
        expect(argv).toContain("CLAUDE_ULTRACODE=1");
    });

    test("an ultracode label wins over an explicit config executor.ultracode, both directions", () => {
        // label true beats config false
        const optOut: DmnConfig = {
            ...BASE_CONFIG,
            executor: { type: "claude-code", ultracode: false },
        };
        _setConfigForTests(optOut);
        const on = buildDryRunDockerArgs(optOut, "PLX-42", {
            repoRoot: "/repo",
            taskType: "implement",
            taskOverrides: { implement: { ultracode: true } },
        });
        expect(on).toContain("CLAUDE_ULTRACODE=1");

        // label false beats config true
        const optIn: DmnConfig = {
            ...BASE_CONFIG,
            executor: { type: "claude-code", ultracode: true },
        };
        _setConfigForTests(optIn);
        const off = buildDryRunDockerArgs(optIn, "PLX-42", {
            repoRoot: "/repo",
            taskType: "implement",
            taskOverrides: { implement: { ultracode: false } },
        });
        expect(off.some((s) => s.startsWith("CLAUDE_ULTRACODE="))).toBe(false);
    });

    test("implement-side labels apply and the review sibling does not leak in", () => {
        _setConfigForTests(BASE_CONFIG);
        const argv = buildDryRunDockerArgs(BASE_CONFIG, "PLX-42", {
            repoRoot: "/repo",
            taskType: "implement",
            taskOverrides: {
                implement: { effort: "low" },
                review: { model: "claude-sonnet-5", effort: "max" },
            },
        });
        expect(argv).toContain("CLAUDE_EFFORT=low");
        expect(argv).not.toContain("CLAUDE_MODEL=claude-sonnet-5");
        expect(argv).not.toContain("CLAUDE_EFFORT=max");
    });

    test("a CLI executor-type switch drops the per-issue label model (no cross-executor leak)", () => {
        // config is claude-code; CLI switches review to codex. A Claude model
        // label on the issue must NOT reach the codex container.
        const config: DmnConfig = {
            ...BASE_CONFIG,
            executor: { type: "claude-code", model: "claude-opus-4-8" },
        };
        _setConfigForTests(config);
        const argv = buildDryRunDockerArgs(config, "PLX-42", {
            repoRoot: "/repo",
            taskType: "review",
            prNumber: 7,
            stepSettings: { implement: {}, review: { executor: "codex" } },
            taskOverrides: { review: { model: "claude-sonnet-5" } },
        });
        expect(argv).not.toContain("CODEX_MODEL=claude-sonnet-5");
        expect(argv.some((s) => s.startsWith("CODEX_MODEL="))).toBe(false);
    });
});

describe("taskOverridesFor", () => {
    test("reads the namespace from config.labelPrefix and returns parsed overrides", () => {
        _setConfigForTests(BASE_CONFIG); // labelPrefix: "plexx"
        const overrides = taskOverridesFor(
            issueWithLabels("PLX-1", ["plexx/implement-effort:low", "auto"]),
        );
        expect(overrides).toEqual({ implement: { effort: "low" } });
    });

    test("returns undefined when the issue has no override labels", () => {
        _setConfigForTests(BASE_CONFIG);
        expect(taskOverridesFor(issueWithLabels("PLX-2", ["auto", "ready"])))
            .toBeUndefined();
    });

    test("surfaces a malformed-label warning to stderr, prefixed with the issue id", () => {
        _setConfigForTests(BASE_CONFIG);
        const errSpy = spyOn(console, "error").mockImplementation(() => {});
        try {
            const overrides = taskOverridesFor(
                issueWithLabels("PLX-3", ["plexx/implement-effort:banana"]),
            );
            expect(overrides).toBeUndefined();
            const msgs = errSpy.mock.calls.map((c) => String(c[0]));
            expect(
                msgs.some((m) =>
                    m.includes("warning: PLX-3:") && m.includes("effort must be one of")
                ),
            ).toBe(true);
        } finally {
            errSpy.mockRestore();
        }
    });
});

describe("resolveCodexAuthFile", () => {
    test("uses CODEX_AUTH_FILE when it points to an existing file", async () => {
        const dir = await fs.mkdtemp(join(tmpdir(), "dmn-codex-auth-"));
        const authFile = join(dir, "auth.json");
        await fs.writeFile(authFile, "{}");
        expect(await resolveCodexAuthFile({ CODEX_AUTH_FILE: authFile }, dir))
            .toEqual({ authFile });
        await fs.rm(dir, { recursive: true, force: true });
    });

    test("reports a missing explicit CODEX_AUTH_FILE without falling back", async () => {
        const dir = await fs.mkdtemp(join(tmpdir(), "dmn-codex-auth-"));
        const missing = join(dir, "missing.json");
        const defaultAuth = join(dir, ".codex", "auth.json");
        await fs.mkdir(join(dir, ".codex"), { recursive: true });
        await fs.writeFile(defaultAuth, "{}");
        expect(await resolveCodexAuthFile({ CODEX_AUTH_FILE: missing }, dir))
            .toEqual({ missingExplicitAuthFile: missing });
        await fs.rm(dir, { recursive: true, force: true });
    });

    test("falls back to $HOME/.codex/auth.json when it exists", async () => {
        const dir = await fs.mkdtemp(join(tmpdir(), "dmn-codex-auth-"));
        const authFile = join(dir, ".codex", "auth.json");
        await fs.mkdir(join(dir, ".codex"), { recursive: true });
        await fs.writeFile(authFile, "{}");
        expect(await resolveCodexAuthFile({}, dir)).toEqual({ authFile });
        await fs.rm(dir, { recursive: true, force: true });
    });

    test("returns no auth file when neither source exists", async () => {
        const dir = await fs.mkdtemp(join(tmpdir(), "dmn-codex-auth-"));
        expect(await resolveCodexAuthFile({}, dir)).toEqual({});
        await fs.rm(dir, { recursive: true, force: true });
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
