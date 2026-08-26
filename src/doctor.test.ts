import { afterEach, describe, expect, test } from "bun:test";
import {
    type CheckOutcome,
    type DoctorCheck,
    type DoctorDeps,
    exitCode,
    formatChecks,
    runChecks,
} from "./doctor.ts";
import { _setConfigForTests, type DmnConfig } from "./config.ts";

const BASE_CONFIG: DmnConfig = {
    projectName: "demo",
    linearTeamKey: "DEM",
    runnerImage: "demo-runner",
    labelPrefix: "demo",
    baseBranch: { source: "literal", value: "main" },
    commitFormat: "<type>: {{ID}} <description>",
    prTitleFormat: "{{ID}}: <title>",
    prBodyPrefix: "Closes {{ID}}",
    testCmd: "bun test",
    lintCmd: "bun run check",
    devServers: [],
    template: "render",
    vcs: { type: "github" },
};

type DepsOverrides = Partial<DoctorDeps>;

function makeDeps(overrides: DepsOverrides = {}): DoctorDeps {
    const defaults: DoctorDeps = {
        loadConfig: async () => BASE_CONFIG,
        listDockerImages: async () => ({
            images: ["demo-runner", "dmn-runner-base-claude"],
        }),
        ensureWritable: async (): Promise<CheckOutcome> => ({ ok: true }),
        verifyLinearTeam: async (): Promise<CheckOutcome> => ({ ok: true }),
        resolveGhToken: async () => "ghp_test",
        fileExists: async () => false,
        env: {
            LINEAR_API_TOKEN: "lin_test",
            CLAUDE_CODE_OAUTH_TOKEN: "claude_test",
        },
        home: "/home/test",
    };
    return { ...defaults, ...overrides };
}

function byName(checks: DoctorCheck[], substring: string): DoctorCheck {
    const hit = checks.find((c) => c.name.includes(substring));
    if (!hit) throw new Error(`no check matched '${substring}'`);
    return hit;
}

afterEach(() => {
    _setConfigForTests(null);
});

describe("runChecks", () => {
    test("all-green run returns one pass per check and exit code 0", async () => {
        const checks = await runChecks(makeDeps());
        expect(checks.every((c) => c.status === "pass")).toBe(true);
        expect(exitCode(checks)).toBe(0);
    });

    test("config-parse failure short-circuits and marks subsequent checks skipped", async () => {
        const deps = makeDeps({
            loadConfig: async () => {
                throw new Error("dmn.config.ts: required field 'projectName' must be a string.");
            },
        });
        const checks = await runChecks(deps);
        expect(checks[0].status).toBe("fail");
        expect(checks[0].name).toContain("dmn.config.ts parses");
        // Every other check is reported but marked as a skip-style fail.
        for (const c of checks.slice(1)) {
            expect(c.status).toBe("fail");
            expect(c.message).toContain("skipped: dmn.config.ts did not parse");
        }
        expect(exitCode(checks)).toBe(1);
    });

    test("missing runnerImage produces a single fail row", async () => {
        const deps = makeDeps({
            listDockerImages: async () => ({
                images: ["dmn-runner-base-claude"],
            }),
        });
        const checks = await runChecks(deps);
        const runnerCheck = byName(checks, "runnerImage built");
        expect(runnerCheck.status).toBe("fail");
        expect(runnerCheck.message).toContain("demo-runner");
        expect(runnerCheck.message).toContain("not found");
        expect(byName(checks, "base image").status).toBe("pass");
        expect(exitCode(checks)).toBe(1);
    });

    test("docker error fails both image checks with the daemon message", async () => {
        const deps = makeDeps({
            listDockerImages: async () => ({
                images: [],
                error: "Cannot connect to the Docker daemon",
            }),
        });
        const checks = await runChecks(deps);
        expect(byName(checks, "runnerImage").status).toBe("fail");
        expect(byName(checks, "runnerImage").message).toContain(
            "Cannot connect to the Docker daemon",
        );
        expect(byName(checks, "base image").status).toBe("fail");
    });

    test("missing executor base image fails check 3 specifically", async () => {
        const deps = makeDeps({
            listDockerImages: async () => ({ images: ["demo-runner"] }),
        });
        const checks = await runChecks(deps);
        expect(byName(checks, "runnerImage").status).toBe("pass");
        const base = byName(checks, "base image built");
        expect(base.status).toBe("fail");
        expect(base.message).toContain("dmn-runner-base-claude");
    });

    test("tagged image list satisfies both bare and tag-pinned names", async () => {
        // The lister emits `repo:tag`; a bare config name must still match.
        const bare = makeDeps({
            listDockerImages: async () => ({
                images: ["demo-runner:v1.0.8", "dmn-runner-base-claude:v1.0.8"],
            }),
        });
        const bareChecks = await runChecks(bare);
        expect(byName(bareChecks, "runnerImage built").status).toBe("pass");
        expect(byName(bareChecks, "base image built").status).toBe("pass");

        // A tag-pinned config name matches only its exact repo:tag entry.
        const pinned = makeDeps({
            loadConfig: async () => ({
                ...BASE_CONFIG,
                runnerImage: "demo-runner:v1.0.8",
            }),
            listDockerImages: async () => ({
                images: ["demo-runner:v1.0.8", "dmn-runner-base-claude:v1.0.8"],
            }),
        });
        const pinnedChecks = await runChecks(pinned);
        expect(byName(pinnedChecks, "runnerImage built").status).toBe("pass");

        const wrongTag = makeDeps({
            loadConfig: async () => ({
                ...BASE_CONFIG,
                runnerImage: "demo-runner:v9.9.9",
            }),
            listDockerImages: async () => ({
                images: ["demo-runner:v1.0.8"],
            }),
        });
        const wrongTagChecks = await runChecks(wrongTag);
        expect(byName(wrongTagChecks, "runnerImage built").status).toBe("fail");
    });

    test("state directory path under home/.dmn/<projectName>", async () => {
        let probed = null as string | null;
        const deps = makeDeps({
            ensureWritable: async (p) => {
                probed = p;
                return { ok: true };
            },
        });
        await runChecks(deps);
        expect(probed).toBe("/home/test/.dmn/demo");
    });

    test("state directory unwritable surfaces fs error", async () => {
        const deps = makeDeps({
            ensureWritable: async () => ({ ok: false, error: "EACCES" }),
        });
        const checks = await runChecks(deps);
        const c = byName(checks, "state directory writable");
        expect(c.status).toBe("fail");
        expect(c.message).toContain("EACCES");
    });

    test("missing Linear token fails before any API call", async () => {
        let called = false;
        const deps = makeDeps({
            env: { CLAUDE_CODE_OAUTH_TOKEN: "x" },
            verifyLinearTeam: async () => {
                called = true;
                return { ok: true };
            },
        });
        const checks = await runChecks(deps);
        const linear = byName(checks, "Linear");
        expect(linear.status).toBe("fail");
        expect(linear.message).toContain("LINEAR_API_TOKEN");
        expect(called).toBe(false);
    });

    test("LINEAR_API_KEY falls back when LINEAR_API_TOKEN is unset", async () => {
        let receivedToken = null as string | null;
        const deps = makeDeps({
            env: {
                LINEAR_API_KEY: "fallback_key",
                CLAUDE_CODE_OAUTH_TOKEN: "x",
            },
            verifyLinearTeam: async (token) => {
                receivedToken = token;
                return { ok: true };
            },
        });
        await runChecks(deps);
        expect(receivedToken).toBe("fallback_key");
    });

    test("Linear team verification failure surfaces the API error", async () => {
        const deps = makeDeps({
            verifyLinearTeam: async () => ({
                ok: false,
                error: "team 'XYZ' not found",
            }),
        });
        const checks = await runChecks(deps);
        const c = byName(checks, "Linear");
        expect(c.status).toBe("fail");
        expect(c.message).toContain("XYZ");
    });

    test("missing gh token fails check 6", async () => {
        const deps = makeDeps({ resolveGhToken: async () => null });
        const checks = await runChecks(deps);
        const c = byName(checks, "GH token");
        expect(c.status).toBe("fail");
        expect(c.message).toContain("neither GH_TOKEN");
    });

    test("CLAUDE_CODE_OAUTH_TOKEN unset is a warn, not a fail", async () => {
        const deps = makeDeps({
            env: { LINEAR_API_TOKEN: "lin_test" },
        });
        const checks = await runChecks(deps);
        const c = byName(checks, "CLAUDE_CODE_OAUTH_TOKEN");
        expect(c.status).toBe("warn");
        expect(exitCode(checks)).toBe(0);
    });

    test("codex auth passes when CODEX_AUTH_FILE points to a readable file", async () => {
        const deps = makeDeps({
            loadConfig: async () => ({
                ...BASE_CONFIG,
                executor: { type: "codex" },
            }),
            listDockerImages: async () => ({
                images: ["demo-runner", "dmn-runner-base-codex"],
            }),
            env: {
                LINEAR_API_TOKEN: "lin_test",
                CODEX_AUTH_FILE: "/home/test/.codex/auth.json",
            },
            fileExists: async (path) => path === "/home/test/.codex/auth.json",
        });
        const checks = await runChecks(deps);
        const c = byName(checks, "Codex auth");
        expect(c.status).toBe("pass");
        expect(c.message).toContain("CODEX_AUTH_FILE");
        expect(exitCode(checks)).toBe(0);
    });

    test("codex auth passes when default $HOME/.codex/auth.json exists", async () => {
        const deps = makeDeps({
            loadConfig: async () => ({
                ...BASE_CONFIG,
                executor: { type: "codex" },
            }),
            listDockerImages: async () => ({
                images: ["demo-runner", "dmn-runner-base-codex"],
            }),
            env: { LINEAR_API_TOKEN: "lin_test" },
            fileExists: async (path) => path === "/home/test/.codex/auth.json",
        });
        const checks = await runChecks(deps);
        const c = byName(checks, "Codex auth");
        expect(c.status).toBe("pass");
        expect(c.message).toContain("$HOME/.codex/auth.json");
        expect(exitCode(checks)).toBe(0);
    });

    test("codex auth passes with OPENAI_API_KEY fallback", async () => {
        const deps = makeDeps({
            loadConfig: async () => ({
                ...BASE_CONFIG,
                executor: { type: "codex" },
            }),
            listDockerImages: async () => ({
                images: ["demo-runner", "dmn-runner-base-codex"],
            }),
            env: {
                LINEAR_API_TOKEN: "lin_test",
                OPENAI_API_KEY: "sk-openai-xxx",
            },
        });
        const checks = await runChecks(deps);
        const c = byName(checks, "Codex auth");
        expect(c.status).toBe("pass");
        expect(c.message).toContain("OPENAI_API_KEY");
        expect(exitCode(checks)).toBe(0);
    });

    test("codex auth missing all sources is a warn, not a fail", async () => {
        const deps = makeDeps({
            loadConfig: async () => ({
                ...BASE_CONFIG,
                executor: { type: "codex" },
            }),
            listDockerImages: async () => ({
                images: ["demo-runner", "dmn-runner-base-codex"],
            }),
            env: { LINEAR_API_TOKEN: "lin_test" },
        });
        const checks = await runChecks(deps);
        const c = byName(checks, "Codex auth");
        expect(c.status).toBe("warn");
        expect(c.message).toContain("codex login");
        expect(exitCode(checks)).toBe(0);
    });

    test("codex auth falls back to OPENAI_API_KEY when CODEX_AUTH_FILE is missing", async () => {
        const deps = makeDeps({
            loadConfig: async () => ({
                ...BASE_CONFIG,
                executor: { type: "codex" },
            }),
            listDockerImages: async () => ({
                images: ["demo-runner", "dmn-runner-base-codex"],
            }),
            env: {
                LINEAR_API_TOKEN: "lin_test",
                CODEX_AUTH_FILE: "/missing/auth.json",
                OPENAI_API_KEY: "sk-openai-xxx",
            },
        });
        const checks = await runChecks(deps);
        const c = byName(checks, "Codex auth");
        expect(c.status).toBe("pass");
        expect(c.message).toContain("OPENAI_API_KEY");
        expect(c.message).toContain("missing file");
    });

    test("warn alone keeps exit code 0 while any fail flips it to 1", async () => {
        const deps = makeDeps({
            env: { LINEAR_API_TOKEN: "lin_test" }, // warn for missing claude token
            resolveGhToken: async () => null, // fail for missing gh
        });
        const checks = await runChecks(deps);
        expect(checks.some((c) => c.status === "warn")).toBe(true);
        expect(checks.some((c) => c.status === "fail")).toBe(true);
        expect(exitCode(checks)).toBe(1);
    });
});

describe("formatChecks", () => {
    test("renders one [TAG] name — message line per check", () => {
        const rendered = formatChecks([
            { name: "a", status: "pass", message: "ok" },
            { name: "b", status: "fail", message: "boom" },
            { name: "c", status: "warn", message: "heads up" },
        ]);
        expect(rendered.split("\n")).toEqual([
            "[PASS] a — ok",
            "[FAIL] b — boom",
            "[WARN] c — heads up",
        ]);
    });
});

describe("exitCode", () => {
    test("returns 0 when no checks fail", () => {
        expect(
            exitCode([
                { name: "a", status: "pass", message: "" },
                { name: "b", status: "warn", message: "" },
            ]),
        ).toBe(0);
    });

    test("returns 1 when any check fails", () => {
        expect(
            exitCode([
                { name: "a", status: "pass", message: "" },
                { name: "b", status: "fail", message: "" },
            ]),
        ).toBe(1);
    });
});
