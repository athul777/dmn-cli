import { describe, expect, test } from "bun:test";
import {
    addWorktree,
    buildDockerRunArgs,
    buildGitWorktreeAddArgs,
    buildGitWorktreeRemoveArgs,
    type DockerSpawnArgs,
    spawnContainer,
} from "./spawner.ts";

const baseImplementArgs: DockerSpawnArgs = {
    image: "dmn-runner",
    taskType: "implement",
    linearId: "POR-233",
    ghToken: "gh_xxx",
    claudeDir: "/Users/athul/.claude",
    bunCacheDir: "/Users/athul/.bun/install/cache",
    worktreeDir: "/repo/.worktrees/por-233-pipeline",
    repoRoot: "/repo",
    containerName: "dmn-POR-233-implement",
    devServers: [],
    publishDevPort: true,
    statusFile: ".dmn-status.json",
    verdictFile: ".dmn-review-verdict",
};

describe("buildDockerRunArgs — implement task", () => {
    test("includes the standard mounts (workspace, repo-root, claude.json→tmp, bun cache)", () => {
        const cmd = buildDockerRunArgs(baseImplementArgs);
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
        expect(cmd).not.toContain(
            `${baseImplementArgs.claudeDir}:/home/dmn/.claude:ro`,
        );
        expect(cmd).toContain(
            `${baseImplementArgs.bunCacheDir}:/home/dmn/.bun/install/cache`,
        );
    });

    test("publishes 5173:5173 when publishDevPort is true and devServers is empty", () => {
        const cmd = buildDockerRunArgs(baseImplementArgs);
        const portIdx = cmd.indexOf("-p");
        expect(portIdx).toBeGreaterThanOrEqual(0);
        expect(cmd[portIdx + 1]).toBe("5173:5173");
    });

    test("does NOT publish 5173 when publishDevPort is false and devServers is empty", () => {
        const cmd = buildDockerRunArgs({
            ...baseImplementArgs,
            publishDevPort: false,
        });
        expect(cmd).not.toContain("-p");
        expect(cmd).not.toContain("5173:5173");
    });

    test("sets DMN_TASK_TYPE, LINEAR_ID, GH_TOKEN env vars", () => {
        const cmd = buildDockerRunArgs(baseImplementArgs);
        expect(cmd).toContain("DMN_TASK_TYPE=implement");
        expect(cmd).toContain("LINEAR_ID=POR-233");
        expect(cmd).toContain("GH_TOKEN=gh_xxx");
    });

    test("forwards DMN_STATUS_FILE and DMN_VERDICT_FILE env vars from config", () => {
        const cmd = buildDockerRunArgs(baseImplementArgs);
        expect(cmd).toContain("DMN_STATUS_FILE=.dmn-status.json");
        expect(cmd).toContain("DMN_VERDICT_FILE=.dmn-review-verdict");
    });

    test("forwards DMN_DEV_SERVERS_JSON as serialized JSON", () => {
        const devServers = [
            { url: "http://localhost:5173/", startCmd: "bun run dev", port: 5173 },
        ];
        const cmd = buildDockerRunArgs({
            ...baseImplementArgs,
            devServers,
        });
        expect(cmd).toContain(`DMN_DEV_SERVERS_JSON=${JSON.stringify(devServers)}`);
    });

    test("publishes one port per devServer when taskType=implement (devServers wins over publishDevPort)", () => {
        const cmd = buildDockerRunArgs({
            ...baseImplementArgs,
            publishDevPort: false,
            devServers: [
                { url: "http://localhost:5173/", startCmd: "bun run dev", port: 5173 },
                { url: "http://localhost:3001/", startCmd: "bun run api", port: 3001 },
            ],
        });
        const portFlagPositions: number[] = [];
        for (let i = 0; i < cmd.length; i++) {
            if (cmd[i] === "-p") portFlagPositions.push(i);
        }
        expect(portFlagPositions).toHaveLength(2);
        expect(cmd[portFlagPositions[0] + 1]).toBe("5173:5173");
        expect(cmd[portFlagPositions[1] + 1]).toBe("3001:3001");
    });

    test("derives port from devServer URL when port is omitted", () => {
        const cmd = buildDockerRunArgs({
            ...baseImplementArgs,
            publishDevPort: false,
            devServers: [
                { url: "http://localhost:8080/", startCmd: "bun run dev" },
            ],
        });
        expect(cmd).toContain("-p");
        expect(cmd).toContain("8080:8080");
    });

    test("forwards CLAUDE_CODE_OAUTH_TOKEN when set", () => {
        const cmd = buildDockerRunArgs({
            ...baseImplementArgs,
            claudeOauthToken: "sk-ant-oat-xxx",
        });
        expect(cmd).toContain("CLAUDE_CODE_OAUTH_TOKEN=sk-ant-oat-xxx");
    });

    test("forwards LINEAR_API_KEY when set", () => {
        const cmd = buildDockerRunArgs({
            ...baseImplementArgs,
            linearApiKey: "lin_api_xxx",
        });
        expect(cmd).toContain("LINEAR_API_KEY=lin_api_xxx");
    });

    test("uses --rm and assigns container name", () => {
        const cmd = buildDockerRunArgs(baseImplementArgs);
        expect(cmd).toContain("--rm");
        const nameIdx = cmd.indexOf("--name");
        expect(nameIdx).toBeGreaterThanOrEqual(0);
        expect(cmd[nameIdx + 1]).toBe("dmn-POR-233-implement");
    });

    test("image is the last positional arg", () => {
        const cmd = buildDockerRunArgs(baseImplementArgs);
        expect(cmd[cmd.length - 1]).toBe("dmn-runner");
    });

    test("starts with `docker run`", () => {
        const cmd = buildDockerRunArgs(baseImplementArgs);
        expect(cmd[0]).toBe("docker");
        expect(cmd[1]).toBe("run");
    });

    test("throws when implement task is missing linearId", () => {
        expect(() =>
            buildDockerRunArgs({
                ...baseImplementArgs,
                linearId: undefined,
            })
        ).toThrow(/linearId is required/);
    });
});

describe("buildDockerRunArgs — review task", () => {
    const baseReviewArgs: DockerSpawnArgs = {
        ...baseImplementArgs,
        taskType: "review",
        linearId: undefined,
        prNumber: 42,
        containerName: "dmn-POR-233-review",
        publishDevPort: false,
    };

    test("sets PR_NUMBER and DMN_TASK_TYPE=review", () => {
        const cmd = buildDockerRunArgs(baseReviewArgs);
        expect(cmd).toContain("DMN_TASK_TYPE=review");
        expect(cmd).toContain("PR_NUMBER=42");
    });

    test("does not set LINEAR_ID for review", () => {
        const cmd = buildDockerRunArgs(baseReviewArgs);
        expect(cmd.some((s) => s.startsWith("LINEAR_ID="))).toBe(false);
    });

    test("does not publish dev-server ports for review tasks even when devServers is non-empty", () => {
        const cmd = buildDockerRunArgs({
            ...baseReviewArgs,
            devServers: [
                { url: "http://localhost:5173/", startCmd: "bun run dev", port: 5173 },
            ],
        });
        expect(cmd).not.toContain("-p");
    });

    test("throws when review task is missing prNumber", () => {
        expect(() =>
            buildDockerRunArgs({
                ...baseReviewArgs,
                prNumber: undefined,
            })
        ).toThrow(/prNumber is required/);
    });
});

describe("buildGitWorktreeAddArgs", () => {
    test("composes `git worktree add .worktrees/<slug> -B <slug> origin/<phase>`", () => {
        const cmd = buildGitWorktreeAddArgs({
            repoRoot: "/repo",
            slug: "por-233-pipeline",
            phaseBranch: "autonomous-agent-workflow",
        });
        expect(cmd).toEqual([
            "git",
            "worktree",
            "add",
            ".worktrees/por-233-pipeline",
            "-B",
            "por-233-pipeline",
            "origin/autonomous-agent-workflow",
        ]);
    });

    test("uses -B (force-create), not -b — retries must survive branch persistence after worktree removal", () => {
        // Regression for PR #175 review Defect 2: `git worktree remove` does
        // not delete the branch, so a second `git worktree add -b <slug>`
        // fails with "branch already exists" and the 3-strike escalation
        // path is unreachable. -B resets the existing branch in place.
        const cmd = buildGitWorktreeAddArgs({
            repoRoot: "/repo",
            slug: "por-233-pipeline",
            phaseBranch: "autonomous-agent-workflow",
        });
        expect(cmd).toContain("-B");
        expect(cmd).not.toContain("-b");
    });
});

describe("buildGitWorktreeRemoveArgs", () => {
    test("composes `git worktree remove --force`", () => {
        const cmd = buildGitWorktreeRemoveArgs("por-233-pipeline");
        expect(cmd).toEqual([
            "git",
            "worktree",
            "remove",
            ".worktrees/por-233-pipeline",
            "--force",
        ]);
    });
});

describe("addWorktree", () => {
    test("invokes the runner with the assembled args + cwd", async () => {
        let received: { cmd: string[]; cwd?: string } | null = null;
        const runner = async (
            cmd: string[],
            opts: { cwd?: string },
        ) => {
            received = { cmd, cwd: opts.cwd };
            return { exitCode: 0 };
        };
        await addWorktree(
            {
                repoRoot: "/repo",
                slug: "por-233-pipeline",
                phaseBranch: "autonomous-agent-workflow",
            },
            { runner },
        );
        expect(received).not.toBeNull();
        expect(received!.cwd).toBe("/repo");
        expect(received!.cmd[0]).toBe("git");
        expect(received!.cmd).toContain(".worktrees/por-233-pipeline");
    });

    test("throws when git worktree add exits non-zero", async () => {
        const runner = async () => ({ exitCode: 128 });
        await expect(
            addWorktree(
                {
                    repoRoot: "/repo",
                    slug: "por-233-pipeline",
                    phaseBranch: "autonomous-agent-workflow",
                },
                { runner },
            ),
        ).rejects.toThrow(/exit 128/);
    });

    test("retry-collision: a second add with the same slug succeeds when the branch already exists", async () => {
        // Regression for PR #175 review Defect 2. The runner mock simulates
        // git's real behavior: `-b <branch>` errors when the branch already
        // exists; `-B <branch>` resets it in place. If buildGitWorktreeAddArgs
        // ever regresses from -B to -b, the second addWorktree call rejects
        // and this test fails.
        const seenBranches = new Set<string>();
        const runner = async (cmd: string[]) => {
            const bIdx = cmd.indexOf("-b");
            const upperIdx = cmd.indexOf("-B");
            if (bIdx >= 0) {
                const branch = cmd[bIdx + 1];
                if (seenBranches.has(branch)) return { exitCode: 128 };
                seenBranches.add(branch);
                return { exitCode: 0 };
            }
            if (upperIdx >= 0) {
                seenBranches.add(cmd[upperIdx + 1]);
                return { exitCode: 0 };
            }
            return { exitCode: 0 };
        };
        const args = {
            repoRoot: "/repo",
            slug: "por-233-pipeline",
            phaseBranch: "autonomous-agent-workflow",
        };
        await addWorktree(args, { runner });
        await addWorktree(args, { runner });
    });
});

describe("spawnContainer", () => {
    test("forwards the assembled docker args + logFile to the runner", async () => {
        let received: { cmd: string[]; logFile?: string } | null = null;
        const runner = async (
            cmd: string[],
            opts: { logFile?: string },
        ) => {
            received = { cmd, logFile: opts.logFile };
            return { exitCode: 0 };
        };
        const result = await spawnContainer(
            baseImplementArgs,
            { logFile: "/tmp/log" },
            { runner },
        );
        expect(result.exitCode).toBe(0);
        expect(received).not.toBeNull();
        expect(received!.cmd[0]).toBe("docker");
        expect(received!.logFile).toBe("/tmp/log");
    });
});
