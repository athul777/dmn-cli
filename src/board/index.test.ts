import { describe, expect, it } from "bun:test";
import { parseArgs } from "./index.ts";

describe("dmn board: parseArgs", () => {
    it("accepts --project and --interval", () => {
        expect(parseArgs(["--project", "P1", "--interval", "1234"])).toEqual({
            project: "P1",
            intervalMs: 1234,
        });
    });

    it("accepts --key=value form", () => {
        expect(parseArgs(["--project=foo", "--interval=42"])).toEqual({
            project: "foo",
            intervalMs: 42,
        });
    });

    it("--help short-circuits", () => {
        expect(parseArgs(["--help"])).toEqual({ help: true });
        expect(parseArgs(["-h"])).toEqual({ help: true });
    });

    it("rejects --interval that isn't a positive integer", () => {
        expect(parseArgs(["--interval", "0"])).toEqual({
            error: "--interval must be a positive integer (got 0)",
        });
        expect(parseArgs(["--interval", "abc"])).toEqual({
            error: "--interval must be a positive integer (got abc)",
        });
    });

    it("rejects missing values", () => {
        expect(parseArgs(["--project"])).toEqual({
            error: "--project requires a value",
        });
        expect(parseArgs(["--interval"])).toEqual({
            error: "--interval requires a value",
        });
    });

    it("rejects unknown flags", () => {
        expect(parseArgs(["--bogus"])).toEqual({
            error: "unknown argument '--bogus'",
        });
    });
});
