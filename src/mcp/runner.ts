// Production binding of the WorkflowRunner abstraction declared in
// orchestration.ts. The MCP server's `dmn_start_task` tool needs to
// launch the configured workflow as a background process whose stdout
// and stderr stream into the run's log file. To avoid duplicating the
// substantial executeTask() machinery already in cli.ts, this runner
// shells out to `dmn run <issue-id>` and lets that subprocess do the
// heavy lifting (container spawn, retries, PR discovery, status flips).
//
// The runner polls the halt sentinel between log reads — when the
// sentinel appears it sends SIGTERM to the child and reports the run
// as paused. Container teardown is the child's responsibility (the
// existing `dmn kill` machinery already handles that path).

import type { Subprocess } from "bun";
import type { RunCompletion, WorkflowRunner } from "./orchestration.ts";
import type { RunStore } from "./run-store.ts";

export type RunnerEnv = Record<string, string | undefined>;

export type SpawnFn = (args: {
    cmd: string[];
    cwd: string;
    env: RunnerEnv;
}) => SpawnedProcess;

/**
 * Slim subset of `Bun.Subprocess` the runner relies on. Lets tests
 * inject a fake that drives the runner through its halt and exit
 * branches without forking a real `dmn run`.
 */
export type SpawnedProcess = {
    pid?: number;
    exited: Promise<number>;
    stdout: ReadableStream<Uint8Array> | null;
    stderr: ReadableStream<Uint8Array> | null;
    kill(signal?: number | string): void;
};

export type ProductionRunnerOpts = {
    repoRoot: string;
    /** Path to the dmn binary. Defaults to `dmn` on $PATH. */
    dmnCmd?: string[];
    /** Subprocess spawn. Defaults to a Bun.spawn-backed implementation. */
    spawn?: SpawnFn;
    /** How often to poll the halt sentinel (ms). Defaults to 1000. */
    haltPollMs?: number;
    /** Environment forwarded to the child. Defaults to process.env. */
    env?: RunnerEnv;
};

/** Build a `WorkflowRunner` that streams `dmn run` output into the run's
 *  log file and reports the final RunCompletion. */
export function createProductionWorkflowRunner(
    opts: ProductionRunnerOpts,
): WorkflowRunner {
    const dmnCmd = opts.dmnCmd ?? ["dmn"];
    const spawn = opts.spawn ?? defaultSpawn;
    const haltPollMs = opts.haltPollMs ?? 1000;
    const env = opts.env ?? (process.env as RunnerEnv);

    return async ({ runId, linearId, store, isHalted }) => {
        await store.appendLog(runId, `[dmn mcp] starting workflow for ${linearId}\n`);
        const child = spawn({
            cmd: [...dmnCmd, "run", linearId],
            cwd: opts.repoRoot,
            env,
        });
        const pipeStdout = child.stdout
            ? pipeStreamToLog(child.stdout, store, runId)
            : Promise.resolve();
        const pipeStderr = child.stderr
            ? pipeStreamToLog(child.stderr, store, runId)
            : Promise.resolve();

        let haltDetected = false;
        const haltWatcher = (async () => {
            while (true) {
                if (await isHalted()) {
                    haltDetected = true;
                    try {
                        child.kill("SIGTERM");
                    } catch {
                        /* already exited */
                    }
                    return;
                }
                if (await raceResolved(child.exited)) return;
                await sleep(haltPollMs);
            }
        })();

        const exitCode = await child.exited;
        await Promise.all([pipeStdout, pipeStderr, haltWatcher]);
        await store.appendLog(runId, `\n[dmn mcp] dmn run exited ${exitCode}\n`);

        const completion: RunCompletion = haltDetected
            ? {
                status: "paused",
                failure: { kind: "halted", message: "halt sentinel set; child terminated" },
            }
            : exitCode === 0
            ? { status: "done" }
            : {
                status: "failed",
                failure: {
                    kind: "crashed",
                    message: `dmn run exited ${exitCode}`,
                },
            };
        return completion;
    };
}

async function pipeStreamToLog(
    stream: ReadableStream<Uint8Array>,
    store: RunStore,
    runId: string,
): Promise<void> {
    const decoder = new TextDecoder();
    const reader = stream.getReader();
    try {
        while (true) {
            const { value, done } = await reader.read();
            if (done) return;
            if (value && value.length > 0) {
                await store.appendLog(runId, decoder.decode(value, { stream: true }));
            }
        }
    } finally {
        try {
            reader.releaseLock();
        } catch { /* already released */ }
        const tail = decoder.decode();
        if (tail.length > 0) await store.appendLog(runId, tail);
    }
}

async function raceResolved(p: Promise<unknown>): Promise<boolean> {
    return await Promise.race([
        p.then(() => true),
        new Promise<boolean>((resolve) => setImmediate(() => resolve(false))),
    ]);
}

function sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

function defaultSpawn(args: {
    cmd: string[];
    cwd: string;
    env: RunnerEnv;
}): SpawnedProcess {
    const proc = Bun.spawn(args.cmd, {
        cwd: args.cwd,
        env: args.env as Record<string, string>,
        stdout: "pipe",
        stderr: "pipe",
        stdin: "ignore",
    }) as Subprocess<"ignore", "pipe", "pipe">;
    return {
        pid: proc.pid,
        exited: proc.exited,
        stdout: proc.stdout as ReadableStream<Uint8Array> | null,
        stderr: proc.stderr as ReadableStream<Uint8Array> | null,
        kill: (signal) => proc.kill(signal as never),
    };
}
