import { describe, expect, test } from "bun:test";
import { parseTaskOverrides } from "./task-overrides.ts";

const PREFIX = "mandala";

describe("parseTaskOverrides", () => {
    test("no labels → undefined, no warnings", () => {
        const r = parseTaskOverrides([], PREFIX);
        expect(r.overrides).toBeUndefined();
        expect(r.warnings).toEqual([]);
    });

    test("labels outside the prefix are ignored", () => {
        const r = parseTaskOverrides(["auto", "ready-for-agent", "priority/high"], PREFIX);
        expect(r.overrides).toBeUndefined();
        expect(r.warnings).toEqual([]);
    });

    test("a prefix that is only a substring does not match", () => {
        // `mandalax/...` must not be treated as living under the `mandala` prefix.
        const r = parseTaskOverrides(["mandalax/implement-effort:high"], PREFIX);
        expect(r.overrides).toBeUndefined();
    });

    test("bookkeeping labels under the prefix are ignored silently", () => {
        const r = parseTaskOverrides(
            ["mandala/in-phase-run", "mandala/needs-human"],
            PREFIX,
        );
        expect(r.overrides).toBeUndefined();
        expect(r.warnings).toEqual([]);
    });

    test("implement effort", () => {
        const r = parseTaskOverrides(["mandala/implement-effort:low"], PREFIX);
        expect(r.overrides).toEqual({ implement: { effort: "low" } });
        expect(r.warnings).toEqual([]);
    });

    test("review model", () => {
        const r = parseTaskOverrides(["mandala/review-model:claude-sonnet-5"], PREFIX);
        expect(r.overrides).toEqual({ review: { model: "claude-sonnet-5" } });
    });

    test("implement ultracode false / true parse as booleans", () => {
        expect(parseTaskOverrides(["mandala/implement-ultracode:false"], PREFIX).overrides)
            .toEqual({ implement: { ultracode: false } });
        expect(parseTaskOverrides(["mandala/review-ultracode:true"], PREFIX).overrides)
            .toEqual({ review: { ultracode: true } });
    });

    test("multiple knobs on the same role merge", () => {
        const r = parseTaskOverrides(
            [
                "mandala/implement-model:claude-opus-4-8",
                "mandala/implement-effort:xhigh",
                "mandala/implement-ultracode:true",
            ],
            PREFIX,
        );
        expect(r.overrides).toEqual({
            implement: { model: "claude-opus-4-8", effort: "xhigh", ultracode: true },
        });
    });

    test("both roles populate independently", () => {
        const r = parseTaskOverrides(
            ["mandala/implement-effort:max", "mandala/review-effort:low"],
            PREFIX,
        );
        expect(r.overrides).toEqual({
            implement: { effort: "max" },
            review: { effort: "low" },
        });
    });

    test("all five effort tiers are accepted", () => {
        for (const tier of ["low", "medium", "high", "xhigh", "max"]) {
            const r = parseTaskOverrides([`mandala/implement-effort:${tier}`], PREFIX);
            expect(r.overrides).toEqual({ implement: { effort: tier } });
            expect(r.warnings).toEqual([]);
        }
    });

    test("invalid effort is dropped with a warning", () => {
        const r = parseTaskOverrides(["mandala/implement-effort:banana"], PREFIX);
        expect(r.overrides).toBeUndefined();
        expect(r.warnings).toHaveLength(1);
        expect(r.warnings[0]).toContain("effort must be one of");
    });

    test("invalid ultracode is dropped with a warning", () => {
        const r = parseTaskOverrides(["mandala/review-ultracode:maybe"], PREFIX);
        expect(r.overrides).toBeUndefined();
        expect(r.warnings).toHaveLength(1);
        expect(r.warnings[0]).toContain("ultracode must be true or false");
    });

    test("empty model value is dropped with a warning", () => {
        const r = parseTaskOverrides(["mandala/implement-model:"], PREFIX);
        expect(r.overrides).toBeUndefined();
        expect(r.warnings).toHaveLength(1);
        expect(r.warnings[0]).toContain("empty model");
    });

    test("a valid label still parses when a sibling is invalid", () => {
        const r = parseTaskOverrides(
            ["mandala/implement-effort:high", "mandala/review-effort:nope"],
            PREFIX,
        );
        expect(r.overrides).toEqual({ implement: { effort: "high" } });
        expect(r.warnings).toHaveLength(1);
    });

    test("conflicting duplicate knob keeps the first and warns", () => {
        const r = parseTaskOverrides(
            ["mandala/implement-effort:high", "mandala/implement-effort:low"],
            PREFIX,
        );
        expect(r.overrides).toEqual({ implement: { effort: "high" } });
        expect(r.warnings).toHaveLength(1);
        expect(r.warnings[0]).toContain("already set");
    });

    test("value whitespace is trimmed", () => {
        const r = parseTaskOverrides(["mandala/implement-effort: high "], PREFIX);
        expect(r.overrides).toEqual({ implement: { effort: "high" } });
    });

    test("whitespace around the knob and role is trimmed too", () => {
        // Operator typos that previously vanished silently now resolve normally.
        expect(parseTaskOverrides(["mandala/implement-effort :low"], PREFIX).overrides)
            .toEqual({ implement: { effort: "low" } });
        expect(parseTaskOverrides(["mandala/implement -effort:low"], PREFIX).overrides)
            .toEqual({ implement: { effort: "low" } });
        expect(parseTaskOverrides(["mandala/implement- effort:low"], PREFIX).overrides)
            .toEqual({ implement: { effort: "low" } });
    });

    test("unknown knob under a valid role is ignored silently", () => {
        const r = parseTaskOverrides(["mandala/implement-temperature:0.5"], PREFIX);
        expect(r.overrides).toBeUndefined();
        expect(r.warnings).toEqual([]);
    });

    test("unknown role is ignored", () => {
        const r = parseTaskOverrides(["mandala/deploy-effort:high"], PREFIX);
        expect(r.overrides).toBeUndefined();
    });

    test("model ids containing dashes survive intact", () => {
        const r = parseTaskOverrides(["mandala/implement-model:claude-opus-4-8"], PREFIX);
        expect(r.overrides).toEqual({ implement: { model: "claude-opus-4-8" } });
    });

    test("empty prefix parses nothing", () => {
        const r = parseTaskOverrides(["/implement-effort:high"], "");
        expect(r.overrides).toBeUndefined();
        expect(r.warnings).toEqual([]);
    });

    test("respects a different configured prefix", () => {
        const r = parseTaskOverrides(["por/review-effort:max"], "por");
        expect(r.overrides).toEqual({ review: { effort: "max" } });
    });
});
