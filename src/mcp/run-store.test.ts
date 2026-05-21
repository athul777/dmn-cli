import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FsRunStore, newRunId, type RunRecord } from "./run-store.ts";

function sampleRecord(overrides: Partial<RunRecord> = {}): RunRecord {
    return {
        run_id: "por-1-2026-05-21t000000-000z-abcdef",
        linear_id: "POR-1",
        workflow: "implement-review",
        status: "running",
        started_at: "2026-05-21T00:00:00.000Z",
        ended_at: null,
        pr_number: null,
        failure: null,
        ...overrides,
    };
}

describe("newRunId", () => {
    test("produces a stable lowercase, sortable id derived from the linear id", () => {
        const id = newRunId("POR-42", new Date("2026-05-21T01:02:03.456Z"));
        expect(id.startsWith("por-42-2026-05-21T01-02-03-456Z-")).toBe(true);
    });

    test("two calls within the same millisecond still differ", () => {
        const a = newRunId("POR-1", new Date("2026-01-01T00:00:00.000Z"));
        const b = newRunId("POR-1", new Date("2026-01-01T00:00:00.000Z"));
        expect(a).not.toBe(b);
    });
});

describe("FsRunStore", () => {
    let root: string;
    beforeEach(async () => {
        root = await fs.mkdtemp(join(tmpdir(), "dmn-runstore-"));
    });
    afterEach(async () => {
        await fs.rm(root, { recursive: true, force: true });
    });

    test("create + read round-trip", async () => {
        const store = new FsRunStore(root);
        const rec = sampleRecord();
        await store.create(rec);
        const back = await store.read(rec.run_id);
        expect(back).toEqual(rec);
    });

    test("read returns null for an unknown run", async () => {
        const store = new FsRunStore(root);
        expect(await store.read("does-not-exist")).toBeNull();
    });

    test("update patches only the provided fields", async () => {
        const store = new FsRunStore(root);
        const rec = sampleRecord();
        await store.create(rec);
        const updated = await store.update(rec.run_id, {
            status: "done",
            ended_at: "2026-05-21T01:00:00.000Z",
            pr_number: 17,
        });
        expect(updated?.status).toBe("done");
        expect(updated?.pr_number).toBe(17);
        expect(updated?.linear_id).toBe(rec.linear_id);
        // The on-disk record should reflect the patch.
        const back = await store.read(rec.run_id);
        expect(back?.status).toBe("done");
    });

    test("update returns null when the run is missing", async () => {
        const store = new FsRunStore(root);
        expect(await store.update("missing", { status: "done" })).toBeNull();
    });

    test("list returns every recorded run sorted by started_at", async () => {
        const store = new FsRunStore(root);
        await store.create(sampleRecord({
            run_id: "b",
            started_at: "2026-05-21T00:00:01.000Z",
        }));
        await store.create(sampleRecord({
            run_id: "a",
            started_at: "2026-05-21T00:00:00.000Z",
        }));
        const ids = (await store.list()).map((r) => r.run_id);
        expect(ids).toEqual(["a", "b"]);
    });

    test("list returns an empty array when the root has not been created", async () => {
        const store = new FsRunStore(join(root, "nope"));
        expect(await store.list()).toEqual([]);
    });

    test("appendLog then readLog returns the concatenated buffer", async () => {
        const store = new FsRunStore(root);
        await store.create(sampleRecord());
        await store.appendLog("por-1-2026-05-21t000000-000z-abcdef", "hello ");
        await store.appendLog("por-1-2026-05-21t000000-000z-abcdef", "world\n");
        expect(
            await store.readLog("por-1-2026-05-21t000000-000z-abcdef"),
        ).toBe("hello world\n");
    });

    test("readLog with since/until slices the buffer", async () => {
        const store = new FsRunStore(root);
        const id = "por-1-2026-05-21t000000-000z-abcdef";
        await store.create(sampleRecord({ run_id: id }));
        await store.appendLog(id, "0123456789");
        expect(await store.readLog(id, 3)).toBe("3456789");
        expect(await store.readLog(id, 3, 7)).toBe("3456");
        expect(await store.readLog(id, 100)).toBe("");
        expect(await store.readLog(id, 0, 100)).toBe("0123456789");
    });

    test("readLog on a missing run returns an empty string", async () => {
        const store = new FsRunStore(root);
        expect(await store.readLog("nope")).toBe("");
    });

    test("setHalt / isHalted / clearHalt manage the kill sentinel", async () => {
        const store = new FsRunStore(root);
        const id = "por-1-2026-05-21t000000-000z-abcdef";
        await store.create(sampleRecord({ run_id: id }));
        expect(await store.isHalted(id)).toBe(false);
        await store.setHalt(id);
        expect(await store.isHalted(id)).toBe(true);
        await store.clearHalt(id);
        expect(await store.isHalted(id)).toBe(false);
        // Clearing a non-existent halt is a no-op.
        await store.clearHalt(id);
    });
});
