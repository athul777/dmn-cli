import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { allocateId, IdAllocator, IdAllocatorError, readCounter } from "./id.ts";

let baseDir: string;
let counterPath: string;

beforeEach(async () => {
    baseDir = await fs.mkdtemp(join(tmpdir(), `dmn-id-test-${process.pid}-`));
    counterPath = join(baseDir, ".dmn", "counter");
});

afterEach(async () => {
    await fs.rm(baseDir, { recursive: true, force: true });
});

describe("readCounter", () => {
    test("returns 0 when the file does not exist", async () => {
        expect(await readCounter(counterPath)).toBe(0);
    });

    test("returns 0 for an empty file", async () => {
        await fs.mkdir(join(baseDir, ".dmn"), { recursive: true });
        await fs.writeFile(counterPath, "");
        expect(await readCounter(counterPath)).toBe(0);
    });

    test("parses an existing counter value", async () => {
        await fs.mkdir(join(baseDir, ".dmn"), { recursive: true });
        await fs.writeFile(counterPath, "42\n");
        expect(await readCounter(counterPath)).toBe(42);
    });

    test("rejects non-integer contents", async () => {
        await fs.mkdir(join(baseDir, ".dmn"), { recursive: true });
        await fs.writeFile(counterPath, "DMN-42\n");
        await expect(readCounter(counterPath)).rejects.toThrow(IdAllocatorError);
    });
});

describe("allocateId", () => {
    test("creates the counter file on first allocate and returns the formatted id", async () => {
        const id = await allocateId({ counterPath, teamKey: "DMN" });
        expect(id).toBe("DMN-1");
        expect(await readCounter(counterPath)).toBe(1);
    });

    test("sequential allocates increment monotonically", async () => {
        const ids: string[] = [];
        for (let i = 0; i < 5; i++) {
            ids.push(await allocateId({ counterPath, teamKey: "DMN" }));
        }
        expect(ids).toEqual(["DMN-1", "DMN-2", "DMN-3", "DMN-4", "DMN-5"]);
    });

    test("100 concurrent allocates produce 100 distinct ids with no gaps", async () => {
        const alloc = new IdAllocator({ counterPath, teamKey: "DMN" });
        const ids = await Promise.all(
            Array.from({ length: 100 }, () => alloc.next()),
        );
        const numbers = ids.map((id) => parseInt(id.split("-")[1], 10)).sort((a, b) => a - b);
        expect(numbers).toEqual(Array.from({ length: 100 }, (_, i) => i + 1));
        expect(new Set(ids).size).toBe(100);
        expect(await readCounter(counterPath)).toBe(100);
    });

    test("ids never re-use a number even after the counter file is rewritten", async () => {
        const first = await allocateId({ counterPath, teamKey: "DMN" });
        const second = await allocateId({ counterPath, teamKey: "DMN" });
        // Simulate someone manually re-writing the counter to a smaller
        // value (a buggy migration script, say). The allocator must
        // still hand out a new id larger than what was in the file —
        // because that's what's in the file when it reads.
        await fs.writeFile(counterPath, "100\n");
        const third = await allocateId({ counterPath, teamKey: "DMN" });
        expect(first).toBe("DMN-1");
        expect(second).toBe("DMN-2");
        expect(third).toBe("DMN-101");
    });

    test("rejects allocation when a stale lock file blocks acquisition", async () => {
        await fs.mkdir(join(baseDir, ".dmn"), { recursive: true });
        // Pre-create the lock file to simulate a crashed peer.
        await fs.writeFile(`${counterPath}.lock`, "");
        await expect(
            allocateId({ counterPath, teamKey: "DMN", lockTimeoutMs: 50 }),
        ).rejects.toThrow(/timeout/);
    });
});
