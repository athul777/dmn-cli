// Per-task executor overrides parsed from namespaced Linear labels.
//
// An issue can carry labels of the form
//
//   <labelPrefix>/<role>-<knob>:<value>
//
// where <role> ∈ { implement, review } and <knob> ∈ { model, effort,
// ultracode }, to override the executor model / effort / ultracode for just
// that one issue. This lets an operator right-size compute per task ("this
// one is trivial, run it cheap; that one is gnarly, give it max") without
// touching dmn.config.ts or re-specifying CLI flags on every run.
//
// Examples (labelPrefix "mandala"):
//   mandala/implement-effort:low
//   mandala/implement-ultracode:false
//   mandala/review-model:claude-sonnet-5
//
// Parsing is intentionally forgiving: labels that don't match the grammar —
// including dmn's own bookkeeping labels like `<prefix>/in-phase-run` — are
// ignored silently, and a recognised key with a bad value is dropped with a
// warning rather than failing the run. Precedence against config/CLI is
// resolved downstream (see createStepRuntimeResolver); this module only turns
// labels into structured overrides.

export type StepRole = "implement" | "review";

/**
 * Executor knobs overridable per issue. All optional — only the knobs a
 * label actually sets are populated. Mirrors the subset of ExecutorConfig
 * that meaningfully varies per task: `model`/`effort` for every executor,
 * `ultracode` for claude-code (ignored by other executors).
 */
export type StepOverride = {
    model?: string;
    effort?: string;
    ultracode?: boolean;
};

export type TaskOverrides = {
    implement?: StepOverride;
    review?: StepOverride;
};

export type ParsedTaskOverrides = {
    /** Undefined when no override labels were present, so callers can leave
     *  `Task.overrides` unset (and out of the persisted active-run.json). */
    overrides: TaskOverrides | undefined;
    warnings: string[];
};

/** Effort levels dmn accepts in a label. Kept permissive enough to cover
 *  every Claude effort tier; codex users typically stay within low/medium/
 *  high, all of which are included. */
const EFFORT_LEVELS: readonly string[] = ["low", "medium", "high", "xhigh", "max"];
const EFFORT_SET: ReadonlySet<string> = new Set(EFFORT_LEVELS);

function ensure(out: TaskOverrides, role: StepRole): StepOverride {
    const existing = out[role];
    if (existing) return existing;
    const created: StepOverride = {};
    out[role] = created;
    return created;
}

/**
 * Parse per-task executor overrides out of an issue's labels.
 *
 * @param labels      The issue's label names (e.g. from `Issue.labels`).
 * @param labelPrefix The project's `labelPrefix` config — the namespace the
 *                    override labels must live under, matching the bookkeeping
 *                    labels (`<prefix>/in-phase-run`, etc.).
 */
export function parseTaskOverrides(
    labels: readonly string[],
    labelPrefix: string,
): ParsedTaskOverrides {
    const warnings: string[] = [];
    // An empty prefix would make `startsWith(prefix)` match every label; treat
    // it as "no override namespace configured" and parse nothing.
    if (!labelPrefix) return { overrides: undefined, warnings };

    const prefix = `${labelPrefix}/`;
    const out: TaskOverrides = {};

    for (const label of labels) {
        if (!label.startsWith(prefix)) continue;
        const rest = label.slice(prefix.length);

        const colon = rest.indexOf(":");
        // No `:` → not an override label (e.g. `<prefix>/in-phase-run`).
        if (colon < 0) continue;
        const key = rest.slice(0, colon);
        const value = rest.slice(colon + 1).trim();

        const dash = key.indexOf("-");
        if (dash < 0) continue;
        // Trim role and knob as well as the value — an operator typo like
        // `implement-effort :low` or `implement -effort:low` should resolve the
        // same as the clean form, not vanish silently through the unknown-knob
        // fall-through below.
        const role = key.slice(0, dash).trim();
        const knob = key.slice(dash + 1).trim();
        if (role !== "implement" && role !== "review") continue;

        if (knob === "model") {
            if (value === "") {
                warnings.push(`ignoring label '${label}': empty model value`);
                continue;
            }
            const o = ensure(out, role);
            if (o.model !== undefined) {
                warnings.push(`ignoring label '${label}': ${role} model already set`);
                continue;
            }
            o.model = value;
        } else if (knob === "effort") {
            if (!EFFORT_SET.has(value)) {
                warnings.push(
                    `ignoring label '${label}': effort must be one of ${EFFORT_LEVELS.join(", ")}`,
                );
                continue;
            }
            const o = ensure(out, role);
            if (o.effort !== undefined) {
                warnings.push(`ignoring label '${label}': ${role} effort already set`);
                continue;
            }
            o.effort = value;
        } else if (knob === "ultracode") {
            if (value !== "true" && value !== "false") {
                warnings.push(
                    `ignoring label '${label}': ultracode must be true or false`,
                );
                continue;
            }
            const o = ensure(out, role);
            if (o.ultracode !== undefined) {
                warnings.push(`ignoring label '${label}': ${role} ultracode already set`);
                continue;
            }
            o.ultracode = value === "true";
        }
        // Unknown knob under a valid role → ignore silently; keeps the door
        // open for future knobs without spamming warnings on older dmn builds.
    }

    const hasAny = out.implement !== undefined || out.review !== undefined;
    return { overrides: hasAny ? out : undefined, warnings };
}
