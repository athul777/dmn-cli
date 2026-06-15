import { describe, expect, test } from "bun:test";
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
    buildCodexDockerRunArgs,
    CODEX_BASE_IMAGE,
    CODEX_TEMPLATE_MANIFEST,
    createCodexExecutor,
} from "./codex.ts";
import type { ExecutorTaskArgs } from "./types.ts";

const baseImplementArgs: ExecutorTaskArgs = {
    image: "codex-runner",
    taskType: "implement",
    linearId: "POR-233",
    ghToken: "gh_xxx",
    bunCacheDir: "/Users/athul/.bun/install/cache",
    worktreeDir: "/repo/.worktrees/por-233-pipeline",
    repoRoot: "/repo",
    containerName: "dmn-POR-233-implement",
    devServers: [],
    publishDevPort: true,
    statusFile: ".dmn-status.json",
    verdictFile: ".dmn-review-verdict",
    skills: [],
};

describe("buildCodexDockerRunArgs — implement task", () => {
    test("includes standard mounts (workspace, repo-root, bun cache); no claude.json mount", () => {
        const cmd = buildCodexDockerRunArgs(baseImplementArgs, {});
        expect(cmd).toContain(
            `${baseImplementArgs.worktreeDir}:/workspace`,
        );
        expect(cmd).toContain(
            `${baseImplementArgs.repoRoot}:${baseImplementArgs.repoRoot}`,
        );
        expect(cmd).toContain(
            `${baseImplementArgs.bunCacheDir}:/home/dmn/.bun/install/cache`,
        );
        expect(cmd.some((s) => s.includes("claude-host-config"))).toBe(false);
        expect(cmd.some((s) => s.includes("codex-host-auth"))).toBe(false);
    });

    test("mounts the host Codex auth file read-only when provided", () => {
        const cmd = buildCodexDockerRunArgs(baseImplementArgs, {
            codexAuthFile: "/Users/athul/.codex/auth.json",
        });
        expect(cmd).toContain(
            "/Users/athul/.codex/auth.json:/tmp/codex-host-auth.json:ro",
        );
    });

    test("publishes 5173:5173 when publishDevPort is true and devServers is empty", () => {
        const cmd = buildCodexDockerRunArgs(baseImplementArgs, {});
        const portIdx = cmd.indexOf("-p");
        expect(portIdx).toBeGreaterThanOrEqual(0);
        expect(cmd[portIdx + 1]).toBe("5173:5173");
    });

    test("does NOT publish 5173 when publishDevPort is false and devServers is empty", () => {
        const cmd = buildCodexDockerRunArgs(
            { ...baseImplementArgs, publishDevPort: false },
            {},
        );
        expect(cmd).not.toContain("-p");
        expect(cmd).not.toContain("5173:5173");
    });

    test("sets DMN_TASK_TYPE, LINEAR_ID, GH_TOKEN env vars", () => {
        const cmd = buildCodexDockerRunArgs(baseImplementArgs, {});
        expect(cmd).toContain("DMN_TASK_TYPE=implement");
        expect(cmd).toContain("LINEAR_ID=POR-233");
        expect(cmd).toContain("GH_TOKEN=gh_xxx");
    });

    test("forwards DMN_STATUS_FILE and DMN_VERDICT_FILE env vars from config", () => {
        const cmd = buildCodexDockerRunArgs(baseImplementArgs, {});
        expect(cmd).toContain("DMN_STATUS_FILE=.dmn-status.json");
        expect(cmd).toContain("DMN_VERDICT_FILE=.dmn-review-verdict");
    });

    test("forwards DMN_DEV_SERVERS_JSON as serialized JSON", () => {
        const devServers = [
            { url: "http://localhost:5173/", startCmd: "bun run dev", port: 5173 },
        ];
        const cmd = buildCodexDockerRunArgs(
            { ...baseImplementArgs, devServers },
            {},
        );
        expect(cmd).toContain(`DMN_DEV_SERVERS_JSON=${JSON.stringify(devServers)}`);
    });

    test("publishes one port per devServer when implement (devServers wins over publishDevPort)", () => {
        const cmd = buildCodexDockerRunArgs(
            {
                ...baseImplementArgs,
                publishDevPort: false,
                devServers: [
                    { url: "http://localhost:5173/", startCmd: "bun run dev", port: 5173 },
                    { url: "http://localhost:3001/", startCmd: "bun run api", port: 3001 },
                ],
            },
            {},
        );
        const portFlagPositions: number[] = [];
        for (let i = 0; i < cmd.length; i++) {
            if (cmd[i] === "-p") portFlagPositions.push(i);
        }
        expect(portFlagPositions).toHaveLength(2);
        expect(cmd[portFlagPositions[0] + 1]).toBe("5173:5173");
        expect(cmd[portFlagPositions[1] + 1]).toBe("3001:3001");
    });

    test("uses hostPort:port mapping when hostPort is set, leaving the in-container port intact", () => {
        const cmd = buildCodexDockerRunArgs(
            {
                ...baseImplementArgs,
                publishDevPort: false,
                devServers: [
                    {
                        url: "http://localhost:5173/",
                        startCmd: "bun run dev",
                        port: 5173,
                        hostPort: 25173,
                    },
                ],
            },
            {},
        );
        expect(cmd).toContain("-p");
        expect(cmd).toContain("25173:5173");
        expect(cmd).not.toContain("5173:5173");
    });

    test("two parallel project configs with distinct hostPorts publish to non-overlapping host ports", () => {
        const projectA: ExecutorTaskArgs = {
            ...baseImplementArgs,
            containerName: "dmn-PLX-1-implement",
            publishDevPort: false,
            devServers: [
                { url: "http://localhost:5173/", startCmd: "bun run dev", port: 5173, hostPort: 25173 },
            ],
        };
        const projectB: ExecutorTaskArgs = {
            ...baseImplementArgs,
            containerName: "dmn-MAN-1-implement",
            publishDevPort: false,
            devServers: [
                { url: "http://localhost:5173/", startCmd: "bun run dev", port: 5173, hostPort: 35173 },
            ],
        };
        const cmdA = buildCodexDockerRunArgs(projectA, {});
        const cmdB = buildCodexDockerRunArgs(projectB, {});
        const hostPortsOf = (cmd: string[]) =>
            cmd
                .map((tok, i) => (tok === "-p" ? cmd[i + 1] : null))
                .filter((v): v is string => v !== null)
                .map((m) => m.split(":")[0]);
        const aHostPorts = hostPortsOf(cmdA);
        const bHostPorts = hostPortsOf(cmdB);
        expect(aHostPorts).toEqual(["25173"]);
        expect(bHostPorts).toEqual(["35173"]);
        const overlap = aHostPorts.filter((p) => bHostPorts.includes(p));
        expect(overlap).toEqual([]);
    });

    test("hostPort falls back to container port when omitted (backwards compatible default)", () => {
        const cmd = buildCodexDockerRunArgs(
            {
                ...baseImplementArgs,
                publishDevPort: false,
                devServers: [
                    { url: "http://localhost:5173/", startCmd: "bun run dev", port: 5173 },
                ],
            },
            {},
        );
        expect(cmd).toContain("5173:5173");
    });

    test("forwards OPENAI_API_KEY when set on the executor opts", () => {
        const cmd = buildCodexDockerRunArgs(baseImplementArgs, {
            openaiApiKey: "sk-openai-xxx",
        });
        expect(cmd).toContain("OPENAI_API_KEY=sk-openai-xxx");
    });

    test("allows ChatGPT auth file and OPENAI_API_KEY fallback together", () => {
        const cmd = buildCodexDockerRunArgs(baseImplementArgs, {
            codexAuthFile: "/Users/athul/.codex/auth.json",
            openaiApiKey: "sk-openai-xxx",
        });
        expect(cmd).toContain(
            "/Users/athul/.codex/auth.json:/tmp/codex-host-auth.json:ro",
        );
        expect(cmd).toContain("OPENAI_API_KEY=sk-openai-xxx");
    });

    test("forwards LINEAR_API_KEY when set on the task", () => {
        const cmd = buildCodexDockerRunArgs(
            { ...baseImplementArgs, linearApiKey: "lin_api_xxx" },
            {},
        );
        expect(cmd).toContain("LINEAR_API_KEY=lin_api_xxx");
    });

    test("forwards CODEX_EFFORT and CODEX_MODEL when set on the executor opts", () => {
        const cmd = buildCodexDockerRunArgs(baseImplementArgs, {
            effort: "high",
            model: "gpt-5",
        });
        expect(cmd).toContain("CODEX_EFFORT=high");
        expect(cmd).toContain("CODEX_MODEL=gpt-5");
    });

    test("never sets claude-only env vars", () => {
        const cmd = buildCodexDockerRunArgs(baseImplementArgs, {
            openaiApiKey: "sk-openai-xxx",
            model: "gpt-5",
            effort: "high",
        });
        expect(cmd.some((s) => s.startsWith("CLAUDE_CODE_OAUTH_TOKEN="))).toBe(false);
        expect(cmd.some((s) => s.startsWith("CLAUDE_EFFORT="))).toBe(false);
        expect(cmd.some((s) => s.startsWith("CLAUDE_MODEL="))).toBe(false);
    });

    test("uses --rm and assigns container name", () => {
        const cmd = buildCodexDockerRunArgs(baseImplementArgs, {});
        expect(cmd).toContain("--rm");
        const nameIdx = cmd.indexOf("--name");
        expect(nameIdx).toBeGreaterThanOrEqual(0);
        expect(cmd[nameIdx + 1]).toBe("dmn-POR-233-implement");
    });

    test("image is the last positional arg", () => {
        const cmd = buildCodexDockerRunArgs(baseImplementArgs, {});
        expect(cmd[cmd.length - 1]).toBe("codex-runner");
    });

    test("starts with `docker run`", () => {
        const cmd = buildCodexDockerRunArgs(baseImplementArgs, {});
        expect(cmd[0]).toBe("docker");
        expect(cmd[1]).toBe("run");
    });

    test("is deterministic — repeat calls with identical input return equal argv", () => {
        const a = buildCodexDockerRunArgs(baseImplementArgs, {});
        const b = buildCodexDockerRunArgs(baseImplementArgs, {});
        expect(a).toEqual(b);
    });

    test("throws when implement task is missing linearId", () => {
        expect(() =>
            buildCodexDockerRunArgs(
                { ...baseImplementArgs, linearId: undefined },
                {},
            )
        ).toThrow(/linearId is required/);
    });
});

describe("buildCodexDockerRunArgs — host-port offset", () => {
    test("adds the offset to the dev-server host port, leaving the in-container port intact", () => {
        const cmd = buildCodexDockerRunArgs(
            {
                ...baseImplementArgs,
                publishDevPort: false,
                hostPortOffset: 10000,
                devServers: [
                    { url: "http://localhost:5173/", startCmd: "bun run dev", port: 5173 },
                ],
            },
            {},
        );
        expect(cmd).toContain("15173:5173");
        expect(cmd).not.toContain("5173:5173");
    });

    test("stacks on top of an explicit hostPort", () => {
        const cmd = buildCodexDockerRunArgs(
            {
                ...baseImplementArgs,
                publishDevPort: false,
                hostPortOffset: 10000,
                devServers: [
                    {
                        url: "http://localhost:5173/",
                        startCmd: "bun run dev",
                        port: 5173,
                        hostPort: 25173,
                    },
                ],
            },
            {},
        );
        expect(cmd).toContain("35173:5173");
    });

    test("shifts the 5173 fallback when publishDevPort is true and devServers is empty", () => {
        const cmd = buildCodexDockerRunArgs(
            { ...baseImplementArgs, hostPortOffset: 10000 },
            {},
        );
        const portIdx = cmd.indexOf("-p");
        expect(cmd[portIdx + 1]).toBe("15173:5173");
    });

    test("offset of 0 (or omitted) is byte-for-byte identical to a pre-offset build", () => {
        const withZero = buildCodexDockerRunArgs(
            { ...baseImplementArgs, hostPortOffset: 0 },
            {},
        );
        const omitted = buildCodexDockerRunArgs(baseImplementArgs, {});
        expect(withZero).toEqual(omitted);
    });

    test("two runs of one project with distinct offsets publish non-overlapping host ports", () => {
        const devServers = [
            { url: "http://localhost:5173/", startCmd: "bun run dev", port: 5173 },
        ];
        const runA = buildCodexDockerRunArgs(
            { ...baseImplementArgs, publishDevPort: false, hostPortOffset: 0, devServers },
            {},
        );
        const runB = buildCodexDockerRunArgs(
            { ...baseImplementArgs, publishDevPort: false, hostPortOffset: 10000, devServers },
            {},
        );
        const hostPortsOf = (cmd: string[]) =>
            cmd
                .map((tok, i) => (tok === "-p" ? cmd[i + 1] : null))
                .filter((v): v is string => v !== null)
                .map((m) => m.split(":")[0]);
        expect(hostPortsOf(runA)).toEqual(["5173"]);
        expect(hostPortsOf(runB)).toEqual(["15173"]);
        const overlap = hostPortsOf(runA).filter((p) => hostPortsOf(runB).includes(p));
        expect(overlap).toEqual([]);
    });
});

describe("buildCodexDockerRunArgs — review task", () => {
    const baseReviewArgs: ExecutorTaskArgs = {
        ...baseImplementArgs,
        taskType: "review",
        linearId: undefined,
        prNumber: 42,
        containerName: "dmn-POR-233-review",
        publishDevPort: false,
    };

    test("sets PR_NUMBER and DMN_TASK_TYPE=review", () => {
        const cmd = buildCodexDockerRunArgs(baseReviewArgs, {});
        expect(cmd).toContain("DMN_TASK_TYPE=review");
        expect(cmd).toContain("PR_NUMBER=42");
    });

    test("does not set LINEAR_ID for review", () => {
        const cmd = buildCodexDockerRunArgs(baseReviewArgs, {});
        expect(cmd.some((s) => s.startsWith("LINEAR_ID="))).toBe(false);
    });

    test("does not publish dev-server ports for review tasks even when devServers is non-empty", () => {
        const cmd = buildCodexDockerRunArgs(
            {
                ...baseReviewArgs,
                devServers: [
                    { url: "http://localhost:5173/", startCmd: "bun run dev", port: 5173 },
                ],
            },
            {},
        );
        expect(cmd).not.toContain("-p");
    });

    test("throws when review task is missing prNumber", () => {
        expect(() =>
            buildCodexDockerRunArgs(
                { ...baseReviewArgs, prNumber: undefined },
                {},
            )
        ).toThrow(/prNumber is required/);
    });
});

describe("createCodexExecutor", () => {
    test("imageName defaults to dmn-runner-base-codex when not overridden", () => {
        const ex = createCodexExecutor();
        expect(ex.imageName).toBe(CODEX_BASE_IMAGE);
    });

    test("imageName honours an explicit override", () => {
        const ex = createCodexExecutor({ imageName: "custom-codex" });
        expect(ex.imageName).toBe("custom-codex");
    });

    test("templatePack is 'codex'", () => {
        const ex = createCodexExecutor();
        expect(ex.templatePack).toBe("codex");
    });

    test("templateManifest renders prompts under .dmn/prompts/ (not .claude/commands/)", () => {
        const ex = createCodexExecutor();
        const manifest = ex.templateManifest();
        expect(manifest).toEqual(CODEX_TEMPLATE_MANIFEST);
        for (const entry of manifest) {
            expect(entry.out.startsWith(".dmn/prompts/")).toBe(true);
            expect(entry.out.startsWith(".claude/commands/")).toBe(false);
        }
    });

    test("buildRunArgs threads the executor's codex opts into the env", () => {
        const ex = createCodexExecutor({
            openaiApiKey: "sk-openai-xxx",
            codexAuthFile: "/Users/athul/.codex/auth.json",
            effort: "high",
            model: "gpt-5",
        });
        const cmd = ex.buildRunArgs(baseImplementArgs);
        expect(cmd).toContain("OPENAI_API_KEY=sk-openai-xxx");
        expect(cmd).toContain(
            "/Users/athul/.codex/auth.json:/tmp/codex-host-auth.json:ro",
        );
        expect(cmd).toContain("CODEX_EFFORT=high");
        expect(cmd).toContain("CODEX_MODEL=gpt-5");
    });
});

describe("dmn-runner-base-codex entrypoint", () => {
    test("bypasses Codex's inner sandbox because Docker is the runner sandbox", async () => {
        const entrypoint = await fs.readFile(
            join(import.meta.dir, "../../dmn-runner-base-codex/entrypoint.sh"),
            "utf-8",
        );
        expect(entrypoint).toContain("--dangerously-bypass-approvals-and-sandbox");
        expect(entrypoint).not.toContain('"--full-auto"');
    });
});

describe("createCodexExecutor.parseStatus", () => {
    async function setupWorktree(): Promise<string> {
        return await fs.mkdtemp(join(tmpdir(), "dmn-codex-exec-test-"));
    }

    test("returns outcome=ok when status file says result=ok and exitCode=0", async () => {
        const dir = await setupWorktree();
        await fs.writeFile(
            join(dir, ".dmn-status.json"),
            JSON.stringify({
                task_type: "implement",
                linear_id: "POR-233",
                pr_number: "",
                result: "ok",
                error: "",
                ended_at: "2026-05-21T00:00:00Z",
            }),
        );
        const ex = createCodexExecutor();
        const res = await ex.parseStatus({
            worktreeDir: dir,
            statusFile: ".dmn-status.json",
            verdictFile: ".dmn-review-verdict",
            exitCode: 0,
            taskType: "implement",
        });
        expect(res.outcome).toBe("ok");
        expect(res.status?.result).toBe("ok");
        await fs.rm(dir, { recursive: true, force: true });
    });

    test("returns outcome=failed when status file says result=failed", async () => {
        const dir = await setupWorktree();
        await fs.writeFile(
            join(dir, ".dmn-status.json"),
            JSON.stringify({
                task_type: "implement",
                linear_id: "POR-233",
                pr_number: "",
                result: "failed",
                error: "tests failed",
                ended_at: "2026-05-21T00:00:00Z",
            }),
        );
        const ex = createCodexExecutor();
        const res = await ex.parseStatus({
            worktreeDir: dir,
            statusFile: ".dmn-status.json",
            verdictFile: ".dmn-review-verdict",
            exitCode: 1,
            taskType: "implement",
        });
        expect(res.outcome).toBe("failed");
        expect(res.error).toContain("tests failed");
        await fs.rm(dir, { recursive: true, force: true });
    });

    test("returns outcome=transient when status file says result=crashed", async () => {
        const dir = await setupWorktree();
        await fs.writeFile(
            join(dir, ".dmn-status.json"),
            JSON.stringify({
                task_type: "implement",
                linear_id: "POR-233",
                pr_number: "",
                result: "crashed",
                error: "OOM",
                ended_at: "2026-05-21T00:00:00Z",
            }),
        );
        const ex = createCodexExecutor();
        const res = await ex.parseStatus({
            worktreeDir: dir,
            statusFile: ".dmn-status.json",
            verdictFile: ".dmn-review-verdict",
            exitCode: 137,
            taskType: "implement",
        });
        expect(res.outcome).toBe("transient");
        await fs.rm(dir, { recursive: true, force: true });
    });

    test("returns outcome=transient when status file is absent and exitCode != 0", async () => {
        const dir = await setupWorktree();
        const ex = createCodexExecutor();
        const res = await ex.parseStatus({
            worktreeDir: dir,
            statusFile: ".dmn-status.json",
            verdictFile: ".dmn-review-verdict",
            exitCode: 137,
            taskType: "implement",
        });
        expect(res.outcome).toBe("transient");
        expect(res.status).toBeNull();
        expect(res.error).toContain("137");
        await fs.rm(dir, { recursive: true, force: true });
    });

    test("reads review verdict when taskType=review", async () => {
        const dir = await setupWorktree();
        await fs.writeFile(
            join(dir, ".dmn-status.json"),
            JSON.stringify({
                task_type: "review",
                linear_id: "",
                pr_number: "42",
                result: "ok",
                error: "",
                ended_at: "2026-05-21T00:00:00Z",
            }),
        );
        await fs.writeFile(join(dir, ".dmn-review-verdict"), "approved");
        const ex = createCodexExecutor();
        const res = await ex.parseStatus({
            worktreeDir: dir,
            statusFile: ".dmn-status.json",
            verdictFile: ".dmn-review-verdict",
            exitCode: 0,
            taskType: "review",
        });
        expect(res.outcome).toBe("ok");
        expect(res.verdict).toBe("approved");
        await fs.rm(dir, { recursive: true, force: true });
    });
});
