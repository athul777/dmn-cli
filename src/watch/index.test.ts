// Arg-parse + help-print tests for the watch CLI entry. The full
// runWatch path mounts Ink and reads /home/<user>/.dmn/... — covered
// indirectly by the host tests above; here we only assert the surface
// the dispatcher in cli.ts depends on.

import { describe, expect, it } from "bun:test";
import { parseArgs } from "./index.ts";

describe("dmn watch: parseArgs", () => {
    it("accepts --recent", () => {
        expect(parseArgs(["--recent"])).toEqual({ recent: true });
    });

    it("--help short-circuits", () => {
        expect(parseArgs(["--help"])).toEqual({ help: true });
        expect(parseArgs(["-h"])).toEqual({ help: true });
    });

    it("returns an empty object when no flags are passed", () => {
        expect(parseArgs([])).toEqual({});
    });

    it("rejects unknown flags", () => {
        expect(parseArgs(["--bogus"])).toEqual({
            error: "unknown argument '--bogus'",
        });
    });
});
