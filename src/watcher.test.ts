import { afterEach, describe, expect, test } from "bun:test";
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
    classifyOutcome,
    classifyOutcomeWithHistory,
    discoverPrNumber,
    readStatus,
    type StatusFile,
} from "./watcher.ts";

const TEST_BASE = join(tmpdir(), `mandala-orch-watcher-test-${process.pid}`);

afterEach(async () => {
    await fs.rm(TEST_BASE, { recursive: true, force: true });
});

async function writeStatusFixture(payload: StatusFile): Promise<string> {
    await fs.mkdir(TEST_BASE, { recursive: true });
    const path = join(TEST_BASE, ".mandala-status.json");
    await fs.writeFile(path, JSON.stringify(payload));
    return TEST_BASE;
}

const okStatus: StatusFile = {
    task_type: "implement",
    linear_id: "MAN-233",
    pr_number: "",
    result: "ok",
    error: "",
    ended_at: "2026-05-09T12:00:00Z",
};

describe("readStatus", () => {
    test("returns null when status file is absent", async () => {
        await fs.mkdir(TEST_BASE, { recursive: true });
        expect(await readStatus(TEST_BASE)).toBeNull();
    });

    test("parses a written status file faithfully", async () => {
        const dir = await writeStatusFixture(okStatus);
        const back = await readStatus(dir);
        expect(back).toEqual(okStatus);
    });
});

describe("classifyOutcome — ok cases", () => {
    test("result=ok + exit 0 → ok", () => {
        expect(classifyOutcome({ exitCode: 0, status: okStatus })).toBe("ok");
    });

    test("result=ok but exit non-zero → not ok (treat as failed)", () => {
        // Exit-code/result mismatch is suspicious; we should not approve.
        expect(classifyOutcome({ exitCode: 1, status: okStatus })).toBe(
            "failed",
        );
    });
});

describe("classifyOutcome — transient cases", () => {
    test("result=crashed → transient", () => {
        const status: StatusFile = {
            ...okStatus,
            result: "crashed",
            error: "entrypoint exited unexpectedly (code 1)",
        };
        expect(classifyOutcome({ exitCode: 1, status })).toBe("transient");
    });

    test("missing status file + abnormal exit (137 OOM) → transient", () => {
        expect(classifyOutcome({ exitCode: 137, status: null })).toBe(
            "transient",
        );
    });

    test("missing status file + arbitrary non-zero exit → transient", () => {
        // Container killed before writing status — treat as transient.
        expect(classifyOutcome({ exitCode: 1, status: null })).toBe(
            "transient",
        );
    });

    test("error message contains HTTP 5xx → transient", () => {
        const status: StatusFile = {
            ...okStatus,
            result: "failed",
            error: "Linear API HTTP 503: Service Unavailable",
        };
        expect(classifyOutcome({ exitCode: 1, status })).toBe("transient");
    });

    test("error message contains ECONNRESET → transient", () => {
        const status: StatusFile = {
            ...okStatus,
            result: "failed",
            error: "fetch failed: ECONNRESET",
        };
        expect(classifyOutcome({ exitCode: 1, status })).toBe("transient");
    });

    test("error message says 'rate limit' → transient", () => {
        const status: StatusFile = {
            ...okStatus,
            result: "failed",
            error: "Anthropic API rate-limit exceeded",
        };
        expect(classifyOutcome({ exitCode: 1, status })).toBe("transient");
    });

    test("SIGKILL exit code with failed status → transient", () => {
        const status: StatusFile = {
            ...okStatus,
            result: "failed",
            error: "claude exited with code 137",
        };
        expect(classifyOutcome({ exitCode: 137, status })).toBe("transient");
    });
});

describe("classifyOutcome — persistent failures", () => {
    test("result=failed + non-transient error → failed", () => {
        const status: StatusFile = {
            ...okStatus,
            result: "failed",
            error: "claude exited with code 1",
        };
        expect(classifyOutcome({ exitCode: 1, status })).toBe("failed");
    });

    test("missing status + clean exit 0 → failed (suspicious)", () => {
        expect(classifyOutcome({ exitCode: 0, status: null })).toBe("failed");
    });

    test("test failures are persistent, not transient", () => {
        const status: StatusFile = {
            ...okStatus,
            result: "failed",
            error: "claude exited with code 2 — bun test reported 3 failures",
        };
        expect(classifyOutcome({ exitCode: 2, status })).toBe("failed");
    });
});

describe("classifyOutcomeWithHistory — deterministic failure shortcut", () => {
    test("same no-status-file exit code repeated → failed (short-circuit)", () => {
        const previous = { exitCode: 1, statusAbsent: true };
        const exit = { exitCode: 1, status: null };
        expect(classifyOutcomeWithHistory(exit, previous)).toBe("failed");
    });

    test("different exit codes on consecutive no-status-file exits → transient (no short-circuit)", () => {
        const previous = { exitCode: 1, statusAbsent: true };
        const exit = { exitCode: 2, status: null };
        expect(classifyOutcomeWithHistory(exit, previous)).toBe("transient");
    });

    test("no-status-file exit with no history → transient (delegates to classifyOutcome)", () => {
        expect(classifyOutcomeWithHistory({ exitCode: 1, status: null })).toBe(
            "transient",
        );
    });

    test("no-status-file exit where previous had status file → transient (previous.statusAbsent=false)", () => {
        const previous = { exitCode: 1, statusAbsent: false };
        const exit = { exitCode: 1, status: null };
        expect(classifyOutcomeWithHistory(exit, previous)).toBe("transient");
    });

    test("normal ok exit with history is unaffected → ok", () => {
        const previous = { exitCode: 0, statusAbsent: false };
        expect(
            classifyOutcomeWithHistory({ exitCode: 0, status: okStatus }, previous),
        ).toBe("ok");
    });

    test("signal-exit (137 OOM) repeating → failed (same-exit-code shortcut applies)", () => {
        // OOM kills are infrastructure-level; we do not short-circuit them
        // even if they repeat — the host could just be under memory pressure.
        const previous = { exitCode: 137, statusAbsent: true };
        const exit = { exitCode: 137, status: null };
        // classifyOutcome returns "transient" for 137; classifyOutcomeWithHistory
        // short-circuits to "failed" when codes match. This is a deliberate
        // trade-off: repeated OOM is unusual, and treating it as failed is
        // more conservative than burning more retries.
        expect(classifyOutcomeWithHistory(exit, previous)).toBe("failed");
    });
});

describe("discoverPrNumber", () => {
    test("returns the PR number when branch probe succeeds", async () => {
        // gh api + --jq outputs the scalar "42", not raw JSON array
        const fakeSpawn = async () => ({ exitCode: 0, stdout: "42\n" });
        const n = await discoverPrNumber("man-233-foo", "/repo", {
            spawn: fakeSpawn,
        });
        expect(n).toBe(42);
    });

    test("returns null when branch probe returns empty and no linearId", async () => {
        // jq .[0].number on an empty array outputs "null"
        const fakeSpawn = async () => ({ exitCode: 0, stdout: "null\n" });
        const n = await discoverPrNumber("man-233-foo", "/repo", {
            spawn: fakeSpawn,
        });
        expect(n).toBeNull();
    });

    test("returns null when branch probe exits non-zero and no linearId fallback", async () => {
        const fakeSpawn = async () => ({ exitCode: 1, stdout: "" });
        const n = await discoverPrNumber("man-233-foo", "/repo", {
            spawn: fakeSpawn,
        });
        expect(n).toBeNull();
    });

    test("primary probe uses REST API URL with query params", async () => {
        const captured: string[][] = [];
        const fakeSpawn = async (cmd: string[]) => {
            captured.push(cmd);
            return { exitCode: 0, stdout: "7\n" };
        };
        await discoverPrNumber("man-233-foo", "/repo", { spawn: fakeSpawn });
        expect(captured).toHaveLength(1);
        expect(captured[0]).toEqual([
            "gh", "api",
            "repos/{owner}/{repo}/pulls?head={owner}:man-233-foo&state=open",
            "--jq", ".[0].number",
        ]);
    });

    test("falls back to title search when branch probe returns empty and linearId provided", async () => {
        // Simulates a fork PR where branch probe finds nothing but the PR
        // exists and can be located by Linear ID title search.
        const captured: string[][] = [];
        const fakeSpawn = async (cmd: string[]) => {
            captured.push(cmd);
            // First call (branch probe) returns null (empty); second (title search) returns PR.
            return cmd.includes("repos/{owner}/{repo}/pulls")
                ? { exitCode: 0, stdout: "null\n" }
                : { exitCode: 0, stdout: '[{"number":181}]' };
        };
        const n = await discoverPrNumber("man-250-foo", "/repo", {
            linearId: "MAN-250",
            spawn: fakeSpawn,
        });
        expect(n).toBe(181);
        expect(captured).toHaveLength(2);
        expect(captured[1]).toEqual([
            "gh", "pr", "list",
            "--state", "open",
            "--search", "MAN-250",
            "--json", "number",
            "--limit", "1",
        ]);
    });

    test("does NOT call fallback when branch probe succeeds", async () => {
        const captured: string[][] = [];
        const fakeSpawn = async (cmd: string[]) => {
            captured.push(cmd);
            return { exitCode: 0, stdout: "42\n" };
        };
        await discoverPrNumber("man-233-foo", "/repo", {
            linearId: "MAN-233",
            spawn: fakeSpawn,
        });
        // Branch probe returned a result — no second call needed.
        expect(captured).toHaveLength(1);
    });

    test("returns null when both probes return empty", async () => {
        const captured: string[][] = [];
        const fakeSpawn = async (cmd: string[]) => {
            captured.push(cmd);
            // Branch probe: null (empty array); fallback: empty list
            return cmd.includes("repos/{owner}/{repo}/pulls")
                ? { exitCode: 0, stdout: "null\n" }
                : { exitCode: 0, stdout: "[]" };
        };
        const n = await discoverPrNumber("man-233-foo", "/repo", {
            linearId: "MAN-233",
            spawn: fakeSpawn,
        });
        expect(n).toBeNull();
    });
});
