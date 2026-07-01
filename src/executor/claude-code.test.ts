import { describe, expect, test } from "bun:test";
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
    buildClaudeDockerRunArgs,
    CLAUDE_CODE_BASE_IMAGE,
    createClaudeCodeExecutor,
} from "./claude-code.ts";
import type { ExecutorTaskArgs } from "./types.ts";

const baseImplementArgs: ExecutorTaskArgs = {
    image: "dmn-runner",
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

const baseRunOpts = {
    claudeConfigFile: "/Users/athul/.claude.json",
};

describe("buildClaudeDockerRunArgs — implement task", () => {
    test("includes the standard mounts (workspace, repo-root, claude.json→tmp, bun cache)", () => {
        const cmd = buildClaudeDockerRunArgs(baseImplementArgs, baseRunOpts);
        expect(cmd).toContain("-v");
        expect(cmd).toContain(
            `${baseImplementArgs.worktreeDir}:/workspace`,
        );
        expect(cmd).toContain(
            `${baseImplementArgs.repoRoot}:${baseImplementArgs.repoRoot}`,
        );
        expect(cmd).toContain(
            `/Users/athul/.claude.json:/tmp/claude-host-config.json:ro`,
        );
        expect(cmd).toContain(
            `${baseImplementArgs.bunCacheDir}:/home/dmn/.bun/install/cache`,
        );
    });

    test("publishes 5173:5173 when publishDevPort is true and devServers is empty", () => {
        const cmd = buildClaudeDockerRunArgs(baseImplementArgs, baseRunOpts);
        const portIdx = cmd.indexOf("-p");
        expect(portIdx).toBeGreaterThanOrEqual(0);
        expect(cmd[portIdx + 1]).toBe("5173:5173");
    });

    test("does NOT publish 5173 when publishDevPort is false and devServers is empty", () => {
        const cmd = buildClaudeDockerRunArgs(
            { ...baseImplementArgs, publishDevPort: false },
            baseRunOpts,
        );
        expect(cmd).not.toContain("-p");
        expect(cmd).not.toContain("5173:5173");
    });

    test("sets DMN_TASK_TYPE, LINEAR_ID, GH_TOKEN env vars", () => {
        const cmd = buildClaudeDockerRunArgs(baseImplementArgs, baseRunOpts);
        expect(cmd).toContain("DMN_TASK_TYPE=implement");
        expect(cmd).toContain("LINEAR_ID=POR-233");
        expect(cmd).toContain("GH_TOKEN=gh_xxx");
    });

    test("forwards DMN_STATUS_FILE and DMN_VERDICT_FILE env vars from config", () => {
        const cmd = buildClaudeDockerRunArgs(baseImplementArgs, baseRunOpts);
        expect(cmd).toContain("DMN_STATUS_FILE=.dmn-status.json");
        expect(cmd).toContain("DMN_VERDICT_FILE=.dmn-review-verdict");
    });

    test("forwards DMN_DEV_SERVERS_JSON as serialized JSON", () => {
        const devServers = [
            { url: "http://localhost:5173/", startCmd: "bun run dev", port: 5173 },
        ];
        const cmd = buildClaudeDockerRunArgs(
            { ...baseImplementArgs, devServers },
            baseRunOpts,
        );
        expect(cmd).toContain(`DMN_DEV_SERVERS_JSON=${JSON.stringify(devServers)}`);
    });

    test("publishes one port per devServer when taskType=implement (devServers wins over publishDevPort)", () => {
        const cmd = buildClaudeDockerRunArgs(
            {
                ...baseImplementArgs,
                publishDevPort: false,
                devServers: [
                    { url: "http://localhost:5173/", startCmd: "bun run dev", port: 5173 },
                    { url: "http://localhost:3001/", startCmd: "bun run api", port: 3001 },
                ],
            },
            baseRunOpts,
        );
        const portFlagPositions: number[] = [];
        for (let i = 0; i < cmd.length; i++) {
            if (cmd[i] === "-p") portFlagPositions.push(i);
        }
        expect(portFlagPositions).toHaveLength(2);
        expect(cmd[portFlagPositions[0] + 1]).toBe("5173:5173");
        expect(cmd[portFlagPositions[1] + 1]).toBe("3001:3001");
    });

    test("derives port from devServer URL when port is omitted", () => {
        const cmd = buildClaudeDockerRunArgs(
            {
                ...baseImplementArgs,
                publishDevPort: false,
                devServers: [
                    { url: "http://localhost:8080/", startCmd: "bun run dev" },
                ],
            },
            baseRunOpts,
        );
        expect(cmd).toContain("-p");
        expect(cmd).toContain("8080:8080");
    });

    test("uses hostPort:port mapping when hostPort is set, leaving the in-container port intact", () => {
        const cmd = buildClaudeDockerRunArgs(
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
            baseRunOpts,
        );
        expect(cmd).toContain("-p");
        expect(cmd).toContain("25173:5173");
        // The naive HOST==CONTAINER mapping must NOT appear — the whole
        // point of hostPort is to peel the two apart.
        expect(cmd).not.toContain("5173:5173");
    });

    test("two parallel project configs with distinct hostPorts publish to non-overlapping host ports", () => {
        // Models smoke-test 4: two `dmn run` invocations against different
        // projects, both running implement containers at the same wall-
        // clock moment. With distinct hostPorts the host-side `-p`
        // mappings do not collide, so the second container's `docker run`
        // no longer fails with `bind: address already in use`.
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
        const cmdA = buildClaudeDockerRunArgs(projectA, baseRunOpts);
        const cmdB = buildClaudeDockerRunArgs(projectB, baseRunOpts);
        const hostPortsOf = (cmd: string[]) =>
            cmd
                .map((tok, i) => (tok === "-p" ? cmd[i + 1] : null))
                .filter((v): v is string => v !== null)
                .map((m) => m.split(":")[0]);
        const aHostPorts = hostPortsOf(cmdA);
        const bHostPorts = hostPortsOf(cmdB);
        expect(aHostPorts).toEqual(["25173"]);
        expect(bHostPorts).toEqual(["35173"]);
        // No overlap → no `bind: address already in use` when both
        // containers start simultaneously.
        const overlap = aHostPorts.filter((p) => bHostPorts.includes(p));
        expect(overlap).toEqual([]);
    });

    test("hostPort falls back to container port when omitted (backwards compatible default)", () => {
        const cmd = buildClaudeDockerRunArgs(
            {
                ...baseImplementArgs,
                publishDevPort: false,
                devServers: [
                    { url: "http://localhost:5173/", startCmd: "bun run dev", port: 5173 },
                ],
            },
            baseRunOpts,
        );
        expect(cmd).toContain("5173:5173");
    });

    test("forwards CLAUDE_CODE_OAUTH_TOKEN when set on the executor opts", () => {
        const cmd = buildClaudeDockerRunArgs(baseImplementArgs, {
            ...baseRunOpts,
            claudeOauthToken: "sk-ant-oat-xxx",
        });
        expect(cmd).toContain("CLAUDE_CODE_OAUTH_TOKEN=sk-ant-oat-xxx");
    });

    test("forwards LINEAR_API_KEY when set on the task", () => {
        const cmd = buildClaudeDockerRunArgs(
            { ...baseImplementArgs, linearApiKey: "lin_api_xxx" },
            baseRunOpts,
        );
        expect(cmd).toContain("LINEAR_API_KEY=lin_api_xxx");
    });

    test("forwards DMN_SKILLS_JSON as serialised JSON of the attached skills", () => {
        const skills = [
            {
                name: "github",
                description: "",
                type: "mcp" as const,
                env_required: [],
                config: { command: "npx", args: ["-y", "@modelcontextprotocol/server-github"] },
            },
        ];
        const cmd = buildClaudeDockerRunArgs(
            { ...baseImplementArgs, skills },
            baseRunOpts,
        );
        expect(cmd).toContain(`DMN_SKILLS_JSON=${JSON.stringify(skills)}`);
    });

    test("forwards DMN_SKILLS_JSON=[] when no skills are attached", () => {
        const cmd = buildClaudeDockerRunArgs(baseImplementArgs, baseRunOpts);
        expect(cmd).toContain("DMN_SKILLS_JSON=[]");
    });

    test("forwards CLAUDE_EFFORT when set on the executor opts", () => {
        const cmd = buildClaudeDockerRunArgs(baseImplementArgs, {
            ...baseRunOpts,
            effort: "max",
        });
        expect(cmd).toContain("CLAUDE_EFFORT=max");
    });

    test("defaults implement effort to xhigh and enables ultracode when unset", () => {
        const cmd = buildClaudeDockerRunArgs(baseImplementArgs, baseRunOpts);
        expect(cmd).toContain("CLAUDE_EFFORT=xhigh");
        expect(cmd).toContain("CLAUDE_ULTRACODE=1");
    });

    test("explicit effort overrides the implement xhigh default (ultracode still on)", () => {
        const cmd = buildClaudeDockerRunArgs(baseImplementArgs, {
            ...baseRunOpts,
            effort: "high",
        });
        expect(cmd).toContain("CLAUDE_EFFORT=high");
        expect(cmd.some((s) => s.startsWith("CLAUDE_EFFORT=xhigh"))).toBe(false);
        expect(cmd).toContain("CLAUDE_ULTRACODE=1");
    });

    test("ultracode=false disables ultracode on implement (effort still xhigh)", () => {
        const cmd = buildClaudeDockerRunArgs(baseImplementArgs, {
            ...baseRunOpts,
            ultracode: false,
        });
        expect(cmd.some((s) => s.startsWith("CLAUDE_ULTRACODE="))).toBe(false);
        expect(cmd).toContain("CLAUDE_EFFORT=xhigh");
    });

    test("forwards CLAUDE_MODEL when set on the executor opts", () => {
        const cmd = buildClaudeDockerRunArgs(baseImplementArgs, {
            ...baseRunOpts,
            model: "claude-opus-4-7",
        });
        expect(cmd).toContain("CLAUDE_MODEL=claude-opus-4-7");
    });

    test("uses --rm and assigns container name", () => {
        const cmd = buildClaudeDockerRunArgs(baseImplementArgs, baseRunOpts);
        expect(cmd).toContain("--rm");
        const nameIdx = cmd.indexOf("--name");
        expect(nameIdx).toBeGreaterThanOrEqual(0);
        expect(cmd[nameIdx + 1]).toBe("dmn-POR-233-implement");
    });

    test("image is the last positional arg", () => {
        const cmd = buildClaudeDockerRunArgs(baseImplementArgs, baseRunOpts);
        expect(cmd[cmd.length - 1]).toBe("dmn-runner");
    });

    test("starts with `docker run`", () => {
        const cmd = buildClaudeDockerRunArgs(baseImplementArgs, baseRunOpts);
        expect(cmd[0]).toBe("docker");
        expect(cmd[1]).toBe("run");
    });

    test("is deterministic — repeat calls with identical input return equal argv", () => {
        const a = buildClaudeDockerRunArgs(baseImplementArgs, baseRunOpts);
        const b = buildClaudeDockerRunArgs(baseImplementArgs, baseRunOpts);
        expect(a).toEqual(b);
    });

    test("throws when implement task is missing linearId", () => {
        expect(() =>
            buildClaudeDockerRunArgs(
                { ...baseImplementArgs, linearId: undefined },
                baseRunOpts,
            )
        ).toThrow(/linearId is required/);
    });
});

describe("buildClaudeDockerRunArgs — host-port offset", () => {
    test("adds the offset to the dev-server host port, leaving the in-container port intact", () => {
        const cmd = buildClaudeDockerRunArgs(
            {
                ...baseImplementArgs,
                publishDevPort: false,
                hostPortOffset: 10000,
                devServers: [
                    { url: "http://localhost:5173/", startCmd: "bun run dev", port: 5173 },
                ],
            },
            baseRunOpts,
        );
        expect(cmd).toContain("15173:5173");
        expect(cmd).not.toContain("5173:5173");
    });

    test("stacks on top of an explicit hostPort", () => {
        const cmd = buildClaudeDockerRunArgs(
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
            baseRunOpts,
        );
        expect(cmd).toContain("35173:5173");
    });

    test("shifts the 5173 fallback when publishDevPort is true and devServers is empty", () => {
        const cmd = buildClaudeDockerRunArgs(
            { ...baseImplementArgs, hostPortOffset: 10000 },
            baseRunOpts,
        );
        const portIdx = cmd.indexOf("-p");
        expect(cmd[portIdx + 1]).toBe("15173:5173");
    });

    test("offset of 0 (or omitted) is byte-for-byte identical to a pre-offset build", () => {
        const withZero = buildClaudeDockerRunArgs(
            { ...baseImplementArgs, hostPortOffset: 0 },
            baseRunOpts,
        );
        const omitted = buildClaudeDockerRunArgs(baseImplementArgs, baseRunOpts);
        expect(withZero).toEqual(omitted);
    });

    test("two runs of one project with distinct offsets publish non-overlapping host ports", () => {
        const devServers = [
            { url: "http://localhost:5173/", startCmd: "bun run dev", port: 5173 },
        ];
        const runA = buildClaudeDockerRunArgs(
            { ...baseImplementArgs, publishDevPort: false, hostPortOffset: 0, devServers },
            baseRunOpts,
        );
        const runB = buildClaudeDockerRunArgs(
            { ...baseImplementArgs, publishDevPort: false, hostPortOffset: 10000, devServers },
            baseRunOpts,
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

describe("buildClaudeDockerRunArgs — review task", () => {
    const baseReviewArgs: ExecutorTaskArgs = {
        ...baseImplementArgs,
        taskType: "review",
        linearId: undefined,
        prNumber: 42,
        containerName: "dmn-POR-233-review",
        publishDevPort: false,
    };

    test("sets PR_NUMBER and DMN_TASK_TYPE=review", () => {
        const cmd = buildClaudeDockerRunArgs(baseReviewArgs, baseRunOpts);
        expect(cmd).toContain("DMN_TASK_TYPE=review");
        expect(cmd).toContain("PR_NUMBER=42");
    });

    test("does not set LINEAR_ID for review", () => {
        const cmd = buildClaudeDockerRunArgs(baseReviewArgs, baseRunOpts);
        expect(cmd.some((s) => s.startsWith("LINEAR_ID="))).toBe(false);
    });

    test("review gets no ultracode and no default effort (entrypoint applies max)", () => {
        const cmd = buildClaudeDockerRunArgs(baseReviewArgs, baseRunOpts);
        expect(cmd.some((s) => s.startsWith("CLAUDE_ULTRACODE="))).toBe(false);
        expect(cmd.some((s) => s.startsWith("CLAUDE_EFFORT="))).toBe(false);
    });

    test("review honours an explicit effort but still gets no ultracode", () => {
        const cmd = buildClaudeDockerRunArgs(baseReviewArgs, {
            ...baseRunOpts,
            effort: "max",
        });
        expect(cmd).toContain("CLAUDE_EFFORT=max");
        expect(cmd.some((s) => s.startsWith("CLAUDE_ULTRACODE="))).toBe(false);
    });

    test("does not publish dev-server ports for review tasks even when devServers is non-empty", () => {
        const cmd = buildClaudeDockerRunArgs(
            {
                ...baseReviewArgs,
                devServers: [
                    { url: "http://localhost:5173/", startCmd: "bun run dev", port: 5173 },
                ],
            },
            baseRunOpts,
        );
        expect(cmd).not.toContain("-p");
    });

    test("throws when review task is missing prNumber", () => {
        expect(() =>
            buildClaudeDockerRunArgs(
                { ...baseReviewArgs, prNumber: undefined },
                baseRunOpts,
            )
        ).toThrow(/prNumber is required/);
    });
});

describe("createClaudeCodeExecutor", () => {
    test("imageName defaults to dmn-runner-base-claude when not overridden", () => {
        const ex = createClaudeCodeExecutor();
        expect(ex.imageName).toBe(CLAUDE_CODE_BASE_IMAGE);
    });

    test("imageName honours an explicit override", () => {
        const ex = createClaudeCodeExecutor({ imageName: "custom-claude" });
        expect(ex.imageName).toBe("custom-claude");
    });

    test("templatePack is 'claude-code'", () => {
        const ex = createClaudeCodeExecutor();
        expect(ex.templatePack).toBe("claude-code");
    });

    test("buildRunArgs threads the executor's claude opts into the env", () => {
        const ex = createClaudeCodeExecutor({
            claudeOauthToken: "sk-ant-oat-xxx",
            claudeConfigFile: "/Users/athul/.claude.json",
            effort: "high",
            model: "claude-opus-4-7",
        });
        const cmd = ex.buildRunArgs(baseImplementArgs);
        expect(cmd).toContain("CLAUDE_CODE_OAUTH_TOKEN=sk-ant-oat-xxx");
        expect(cmd).toContain("CLAUDE_EFFORT=high");
        expect(cmd).toContain("CLAUDE_MODEL=claude-opus-4-7");
        expect(cmd).toContain("/Users/athul/.claude.json:/tmp/claude-host-config.json:ro");
    });
});

describe("createClaudeCodeExecutor.parseStatus", () => {
    async function setupWorktree(): Promise<string> {
        return await fs.mkdtemp(join(tmpdir(), "dmn-claude-exec-test-"));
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
        const ex = createClaudeCodeExecutor();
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
        const ex = createClaudeCodeExecutor();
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
        const ex = createClaudeCodeExecutor();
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
        const ex = createClaudeCodeExecutor();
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
        const ex = createClaudeCodeExecutor();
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
