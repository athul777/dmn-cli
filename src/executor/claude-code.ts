// ClaudeCodeExecutor — the AgentExecutor implementation for Anthropic's
// `claude` CLI. Encapsulates the bits that used to be hardcoded across
// spawner.ts and the runner entrypoint: ~/.claude.json seeding,
// CLAUDE_CODE_OAUTH_TOKEN env, the dmn-runner-base-claude base image,
// and the slash-command-based prompt contract (/implement-container,
// /review-container).

import { homedir } from "node:os";
import { join } from "node:path";
import type {
    AgentExecutor,
    ExecutorTaskArgs,
    ParseStatusArgs,
    RunResult,
    TemplateManifestEntry,
} from "./types.ts";
import { classifyOutcome, readReviewVerdict, readStatus } from "../watcher.ts";

export const CLAUDE_CODE_BASE_IMAGE = "dmn-runner-base-claude";
export const CLAUDE_CODE_TEMPLATE_PACK = "claude-code";
export const CLAUDE_CODE_TEMPLATE_MANIFEST: TemplateManifestEntry[] = [
    {
        src: "implement-container.template.md",
        out: ".claude/commands/implement-container.md",
    },
    {
        src: "review-container.template.md",
        out: ".claude/commands/review-container.md",
    },
];

export type ClaudeCodeExecutorOptions = {
    /** Base image to docker-run when the project hasn't supplied a custom
     *  overlay. Defaults to `dmn-runner-base-claude`. */
    imageName?: string;
    /** When set, forwarded as CLAUDE_CODE_OAUTH_TOKEN — primary auth path. */
    claudeOauthToken?: string;
    /** Absolute host path to ~/.claude.json (mounted at /tmp/claude-host-config.json:ro
     *  and copied to /home/dmn/.claude.json by the entrypoint so claude has
     *  a writable config). */
    claudeConfigFile?: string;
    /** Claude effort level, passed as CLAUDE_EFFORT env var. When unset, a
     *  per-role default is applied: implement → "xhigh", review → the
     *  entrypoint's "max" default. */
    effort?: string;
    /** Claude model id to use. Defaults to whatever the entrypoint script
     *  hardcodes if unset. */
    model?: string;
    /** Ultracode toggle (xhigh reasoning + autonomous workflow
     *  orchestration), forwarded as CLAUDE_ULTRACODE. When unset, defaults
     *  on for implement tasks and off for review. */
    ultracode?: boolean;
};

export const DEFAULT_CLAUDE_CONFIG_FILE = join(homedir(), ".claude.json");

export function createClaudeCodeExecutor(
    opts: ClaudeCodeExecutorOptions = {},
): AgentExecutor {
    const imageName = opts.imageName ?? CLAUDE_CODE_BASE_IMAGE;
    const claudeConfigFile = opts.claudeConfigFile ?? DEFAULT_CLAUDE_CONFIG_FILE;

    return {
        imageName,
        templatePack: CLAUDE_CODE_TEMPLATE_PACK,
        templateManifest(): TemplateManifestEntry[] {
            return CLAUDE_CODE_TEMPLATE_MANIFEST;
        },
        buildRunArgs(task: ExecutorTaskArgs): string[] {
            return buildClaudeDockerRunArgs(task, {
                claudeOauthToken: opts.claudeOauthToken,
                claudeConfigFile,
                effort: opts.effort,
                model: opts.model,
                ultracode: opts.ultracode,
            });
        },
        async parseStatus(args: ParseStatusArgs): Promise<RunResult> {
            const status = await readStatus(args.worktreeDir, args.statusFile);
            const verdict = args.taskType === "review"
                ? await readReviewVerdict(args.worktreeDir, args.verdictFile)
                : null;
            const outcome = classifyOutcome({ exitCode: args.exitCode, status });
            return {
                outcome,
                status,
                verdict,
                error: status?.error ||
                    (status === null
                        ? `runner container exited ${args.exitCode} with no status file`
                        : undefined),
            };
        },
    };
}

type ClaudeRunArgs = {
    claudeOauthToken?: string;
    claudeConfigFile: string;
    effort?: string;
    model?: string;
    ultracode?: boolean;
};

/**
 * Pure arg-builder. Returns the full `docker run ...` argv for a Claude
 * Code container. Kept pure so tests assert mounts/env/port mapping
 * without invoking docker.
 */
export function buildClaudeDockerRunArgs(
    task: ExecutorTaskArgs,
    opts: ClaudeRunArgs,
): string[] {
    const env: Record<string, string> = {
        DMN_TASK_TYPE: task.taskType,
        DMN_STATUS_FILE: task.statusFile,
        DMN_VERDICT_FILE: task.verdictFile,
        DMN_DEV_SERVERS_JSON: JSON.stringify(task.devServers),
        // Skill records the entrypoint expands into mcp-config.json. An
        // empty array is forwarded explicitly so the entrypoint can tell
        // "no skills configured" apart from "ad-hoc docker run" and pick
        // the right MCP-config source.
        DMN_SKILLS_JSON: JSON.stringify(task.skills),
        GH_TOKEN: task.ghToken,
    };
    if (task.taskType === "implement") {
        if (!task.linearId) {
            throw new Error("linearId is required for implement tasks");
        }
        env.LINEAR_ID = task.linearId;
    }
    if (task.taskType === "review") {
        if (task.prNumber === undefined) {
            throw new Error("prNumber is required for review tasks");
        }
        env.PR_NUMBER = String(task.prNumber);
    }
    if (opts.claudeOauthToken) {
        env.CLAUDE_CODE_OAUTH_TOKEN = opts.claudeOauthToken;
    }
    if (task.linearApiKey) {
        env.LINEAR_API_KEY = task.linearApiKey;
    }
    // Implement runs default to ultracode — Claude's xhigh reasoning plus
    // autonomous workflow orchestration — since picking up a Linear issue is
    // exactly the multi-step work it's built for. Review runs stay on the
    // entrypoint's "max" default with no orchestration. An explicit
    // `opts.effort` / `opts.ultracode` (from config) overrides the default.
    const isImplement = task.taskType === "implement";
    const effort = opts.effort ?? (isImplement ? "xhigh" : undefined);
    if (effort) {
        env.CLAUDE_EFFORT = effort;
    }
    const ultracode = opts.ultracode ?? isImplement;
    if (ultracode) {
        env.CLAUDE_ULTRACODE = "1";
    }
    if (opts.model) {
        env.CLAUDE_MODEL = opts.model;
    }

    const cmd: string[] = [
        "docker",
        "run",
        "--rm",
        "--name",
        task.containerName,
        "-v",
        `${task.worktreeDir}:/workspace`,
        // Mount the repo root at the same absolute path so git worktree
        // gitdir pointers (which embed host-absolute paths) resolve inside
        // the container.
        "-v",
        `${task.repoRoot}:${task.repoRoot}`,
        // Mount ~/.claude.json to a neutral read-only path; the entrypoint
        // copies it to the real location before Claude starts so Claude
        // Code gets a writable config file and doesn't hit EROFS.
        "-v",
        `${opts.claudeConfigFile}:/tmp/claude-host-config.json:ro`,
        "-v",
        `${task.bunCacheDir}:/home/dmn/.bun/install/cache`,
    ];

    if (task.taskType === "implement") {
        // Shift only the host side; the in-container port is left intact so
        // health checks (which target the container) are unaffected. 0 when
        // unset → byte-for-byte identical mappings.
        const hostPortOffset = task.hostPortOffset ?? 0;
        if (task.devServers.length > 0) {
            for (const ds of task.devServers) {
                const containerPort = ds.port ?? derivePortFromUrl(ds.url);
                if (containerPort !== null) {
                    const hostPort = (ds.hostPort ?? containerPort) + hostPortOffset;
                    cmd.push("-p", `${hostPort}:${containerPort}`);
                }
            }
        } else if (task.publishDevPort) {
            cmd.push("-p", `${5173 + hostPortOffset}:5173`);
        }
    }

    for (const [k, v] of Object.entries(env)) {
        cmd.push("-e", `${k}=${v}`);
    }

    cmd.push(task.image);
    return cmd;
}

function derivePortFromUrl(url: string): number | null {
    try {
        const parsed = new URL(url);
        if (parsed.port) return parseInt(parsed.port, 10);
        if (parsed.protocol === "http:") return 80;
        if (parsed.protocol === "https:") return 443;
        return null;
    } catch {
        return null;
    }
}

