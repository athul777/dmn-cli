// macOS notifications + log path discovery.
//
// Notifier is intentionally thin: the orchestrator decides *when* to notify
// (3-strike escalation, run completion); this module only knows *how* to
// emit a notification on macOS via `osascript` and where each task's log
// file should land. Logs go to `~/.dmn/<projectName>/logs/<run-id>/<task-
// id>-<task-type>-<timestamp>.log` so the user can `tail -f` an active task
// or archaeologise a dead one. Logs are never deleted by the orchestrator —
// "aggressive keep-everything for v1" per the design plan.

import { promises as fs } from "node:fs";
import { join } from "node:path";
import { projectStateBaseDir } from "./state.ts";

export type NotifyArgs = {
    title: string;
    message: string;
    sound?: string;
};

export type LogPathArgs = {
    runId: string;
    taskId: string;
    taskType: "implement" | "review";
};

export type NotifierDeps = {
    spawn?: (cmd: string[]) => Promise<number>;
    logsRoot?: string;
};

export function getDefaultLogsRoot(): string {
    // Anchored to the project's state base dir so a `DMN_RUN_SLOT` run keeps
    // its logs under the same slot as its lock and run history.
    return join(projectStateBaseDir(), "logs");
}

export async function notify(
    args: NotifyArgs,
    deps: NotifierDeps = {},
): Promise<void> {
    const spawn = deps.spawn ?? defaultSpawn;
    const escapedTitle = escapeForOsascript(args.title);
    const escapedMessage = escapeForOsascript(args.message);
    const soundClause = args.sound
        ? ` sound name "${escapeForOsascript(args.sound)}"`
        : "";
    const script =
        `display notification "${escapedMessage}" with title "${escapedTitle}"${soundClause}`;
    // We deliberately swallow non-zero exits — failing to notify must never
    // crash the orchestrator. The user's terminal output is the source of
    // truth for run progress; notifications are a courtesy.
    try {
        await spawn(["osascript", "-e", script]);
    } catch {
        // ignore
    }
}

export async function logPath(
    args: LogPathArgs,
    deps: NotifierDeps = {},
): Promise<string> {
    const root = deps.logsRoot ?? getDefaultLogsRoot();
    const runDir = join(root, args.runId);
    await fs.mkdir(runDir, { recursive: true });
    const ts = new Date().toISOString().replace(/[:.]/g, "-");
    return join(runDir, `${args.taskId}-${args.taskType}-${ts}.log`);
}

function escapeForOsascript(s: string): string {
    return s.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}

async function defaultSpawn(cmd: string[]): Promise<number> {
    const proc = Bun.spawn(cmd, { stdout: "ignore", stderr: "ignore" });
    return await proc.exited;
}
