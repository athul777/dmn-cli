import { describe, expect, test } from "bun:test";
import {
    addWorktree,
    buildGitWorktreeAddArgs,
    buildGitWorktreeRemoveArgs,
    spawnContainer,
} from "./spawner.ts";
import type { AgentExecutor, ExecutorTaskArgs } from "./executor/types.ts";

// Minimal mock executor: spawnContainer delegates argv construction to the
// executor and only owns process-spawn wiring + log piping. Tests here focus
// on that wiring; the executor's own arg-builder logic is exercised in
// src/executor/claude-code.test.ts.
function mockExecutor(captured: { args?: ExecutorTaskArgs }): AgentExecutor {
    return {
        imageName: "mock-image",
        templatePack: "mock",
        templateManifest() {
            return [];
        },
        buildRunArgs(task: ExecutorTaskArgs): string[] {
            captured.args = task;
            return ["docker", "run", "--rm", task.image];
        },
        async parseStatus() {
            return { outcome: "ok", status: null, verdict: null };
        },
    };
}

const baseTaskArgs: ExecutorTaskArgs = {
    image: "mock-runner",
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
    test("delegates argv construction to the executor and forwards logFile to the runner", async () => {
        const captured: { args?: ExecutorTaskArgs } = {};
        const executor = mockExecutor(captured);
        let received: { cmd: string[]; logFile?: string } | null = null;
        const runner = async (
            cmd: string[],
            opts: { logFile?: string },
        ) => {
            received = { cmd, logFile: opts.logFile };
            return { exitCode: 0 };
        };
        const result = await spawnContainer(
            executor,
            baseTaskArgs,
            { logFile: "/tmp/log" },
            { runner },
        );
        expect(result.exitCode).toBe(0);
        expect(captured.args).toBe(baseTaskArgs);
        expect(received).not.toBeNull();
        expect(received!.cmd).toEqual(["docker", "run", "--rm", "mock-runner"]);
        expect(received!.logFile).toBe("/tmp/log");
    });
});
