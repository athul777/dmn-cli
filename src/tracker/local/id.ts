// Monotonic issue-ID allocator backed by `.dmn/counter`. The counter file
// holds the *largest* issue number ever assigned, ASCII decimal, with a
// trailing newline. `allocate()` reads the current value, increments by
// one, writes the new value, and returns the new id formatted as
// `<TEAM>-<N>`.
//
// Concurrency model:
//
//   * **In-process** — A per-path async mutex serializes calls so that
//     100 concurrent `allocate()` invocations from the same Node/Bun
//     process produce 100 distinct, gap-free ids. This is the case the
//     test suite drives.
//   * **Cross-process** — Two separate processes racing on the same
//     counter file resolve via the O_EXCL `.counter.lock` sentinel
//     described below. If the lock cannot be acquired within
//     `LOCK_TIMEOUT_MS`, allocation throws (the caller surfaces the
//     error rather than risking duplicate ids).
//   * **Cross-checkout / cross-machine** — Schema doc says: deferred to
//     `git merge`. Two worktrees both bumping the counter resolve as a
//     normal merge conflict on `.dmn/counter`, which the user resolves
//     by hand.

import { promises as fs } from "node:fs";
import * as path from "node:path";

const DEFAULT_LOCK_TIMEOUT_MS = 5000;
const LOCK_POLL_MS = 10;

export class IdAllocatorError extends Error {
    constructor(message: string) {
        super(message);
        this.name = "IdAllocatorError";
    }
}

/** Per-path in-process mutexes. Two `IdAllocator` instances pointing at
 *  the same `.dmn/counter` file share a mutex so that they cannot race
 *  inside one process. */
const inProcessMutexes = new Map<string, Promise<void>>();

async function withInProcessLock<T>(absPath: string, fn: () => Promise<T>): Promise<T> {
    const prev = inProcessMutexes.get(absPath) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolve) => {
        release = resolve;
    });
    const chained = prev.then(() => current);
    inProcessMutexes.set(absPath, chained);
    try {
        await prev;
        return await fn();
    } finally {
        release();
        // Drop the entry only when no caller extended the chain past us
        // — otherwise the next waiter still needs the head reference.
        if (inProcessMutexes.get(absPath) === chained) {
            inProcessMutexes.delete(absPath);
        }
    }
}

async function acquireFileLock(lockPath: string, timeoutMs: number): Promise<void> {
    await fs.mkdir(path.dirname(lockPath), { recursive: true });
    const deadline = Date.now() + timeoutMs;
    for (;;) {
        try {
            const fh = await fs.open(lockPath, "wx");
            await fh.close();
            return;
        } catch (e) {
            if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
            if (Date.now() > deadline) {
                throw new IdAllocatorError(
                    `timeout waiting for ${lockPath} after ${timeoutMs}ms — another process may have crashed mid-allocate; remove the lock file by hand to recover`,
                );
            }
            await new Promise((r) => setTimeout(r, LOCK_POLL_MS));
        }
    }
}

async function releaseFileLock(lockPath: string): Promise<void> {
    try {
        await fs.unlink(lockPath);
    } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
    }
}

/** Read the current counter value. Missing file or empty contents are
 *  treated as 0 — that's the "fresh repo" state per the schema. */
export async function readCounter(counterPath: string): Promise<number> {
    let text: string;
    try {
        text = await fs.readFile(counterPath, "utf-8");
    } catch (e) {
        if ((e as NodeJS.ErrnoException).code === "ENOENT") return 0;
        throw e;
    }
    const trimmed = text.trim();
    if (trimmed === "") return 0;
    if (!/^\d+$/.test(trimmed)) {
        throw new IdAllocatorError(`counter file ${counterPath} contains non-integer value: ${JSON.stringify(text)}`);
    }
    const n = parseInt(trimmed, 10);
    if (!Number.isSafeInteger(n) || n < 0) {
        throw new IdAllocatorError(`counter file ${counterPath} contains out-of-range value: ${trimmed}`);
    }
    return n;
}

async function writeCounter(counterPath: string, value: number): Promise<void> {
    await fs.mkdir(path.dirname(counterPath), { recursive: true });
    const tmp = `${counterPath}.tmp`;
    await fs.writeFile(tmp, `${value}\n`, "utf-8");
    await fs.rename(tmp, counterPath);
}

/** Allocate the next id and return it as `<teamKey>-<n>`. */
export async function allocateId(args: {
    counterPath: string;
    teamKey: string;
    /** Override the default 5s O_EXCL lock-acquisition timeout. Tests use
     *  a small value to keep the suite fast; production should leave it
     *  at the default. */
    lockTimeoutMs?: number;
}): Promise<string> {
    const abs = path.resolve(args.counterPath);
    const lockPath = `${abs}.lock`;
    const timeout = args.lockTimeoutMs ?? DEFAULT_LOCK_TIMEOUT_MS;
    return withInProcessLock(abs, async () => {
        await acquireFileLock(lockPath, timeout);
        try {
            const current = await readCounter(abs);
            const next = current + 1;
            await writeCounter(abs, next);
            return `${args.teamKey}-${next}`;
        } finally {
            await releaseFileLock(lockPath);
        }
    });
}

/** Sugar handle so callers that allocate many ids in a tight loop don't
 *  repeat the path and team key on every call. */
export class IdAllocator {
    private readonly counterPath: string;
    private readonly teamKey: string;
    private readonly lockTimeoutMs?: number;
    constructor(opts: { counterPath: string; teamKey: string; lockTimeoutMs?: number }) {
        this.counterPath = opts.counterPath;
        this.teamKey = opts.teamKey;
        this.lockTimeoutMs = opts.lockTimeoutMs;
    }
    next(): Promise<string> {
        return allocateId({
            counterPath: this.counterPath,
            teamKey: this.teamKey,
            lockTimeoutMs: this.lockTimeoutMs,
        });
    }
    read(): Promise<number> {
        return readCounter(this.counterPath);
    }
}
