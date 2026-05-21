// Skill YAML parser + validator. Same shape as the workflow parser: a
// pure text-in/struct-out function, no filesystem coupling, returns a
// typed result or a list of `ValidationError`s. YAML parsing is
// delegated to `Bun.YAML.parse` (Bun ≥1.3 is mandated by CLAUDE.md).

import { promises as fs } from "node:fs";
import type { Skill } from "./types.ts";

const VALID_SKILL_TYPES = new Set(["mcp"]);

export type ValidationError = {
    /** Dotted JSONPath-ish location, e.g. `env_required[1]`. */
    path: string;
    message: string;
};

export type ParseResult =
    | { ok: true; skill: Skill }
    | { ok: false; errors: ValidationError[] };

/** Parse + validate a YAML string. */
export function parseSkillYaml(yamlText: string): ParseResult {
    let raw: unknown;
    try {
        raw = (Bun as unknown as { YAML: { parse: (s: string) => unknown } }).YAML.parse(yamlText);
    } catch (e) {
        return {
            ok: false,
            errors: [{ path: "(root)", message: `YAML parse error: ${(e as Error).message}` }],
        };
    }
    return validateSkill(raw);
}

/** Convenience: read a file from disk and parse it. */
export async function parseSkillFile(path: string): Promise<ParseResult> {
    const text = await fs.readFile(path, "utf-8");
    return parseSkillYaml(text);
}

/** Render a validation-error list as a human-friendly multi-line string. */
export function formatValidationErrors(errors: ValidationError[]): string {
    return errors.map((e) => `  ${e.path}: ${e.message}`).join("\n");
}

function validateSkill(raw: unknown): ParseResult {
    const errors: ValidationError[] = [];
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
        return { ok: false, errors: [{ path: "(root)", message: "must be a mapping object" }] };
    }
    const s = raw as Record<string, unknown>;

    if (typeof s.name !== "string" || s.name.length === 0) {
        errors.push({ path: "name", message: "must be a non-empty string" });
    }
    if (typeof s.description !== "string") {
        errors.push({ path: "description", message: "must be a string" });
    }
    if (typeof s.type !== "string" || !VALID_SKILL_TYPES.has(s.type)) {
        errors.push({
            path: "type",
            message: `must be one of: ${[...VALID_SKILL_TYPES].sort().join(", ")}`,
        });
    }
    if (!s.config || typeof s.config !== "object" || Array.isArray(s.config)) {
        errors.push({ path: "config", message: "must be a non-empty mapping object" });
    } else if (Object.keys(s.config as Record<string, unknown>).length === 0) {
        errors.push({ path: "config", message: "must be a non-empty mapping object" });
    }
    if (s.env_required !== undefined) {
        if (!Array.isArray(s.env_required)) {
            errors.push({ path: "env_required", message: "must be an array of strings" });
        } else {
            for (let i = 0; i < s.env_required.length; i++) {
                const v = s.env_required[i];
                if (typeof v !== "string" || v.length === 0) {
                    errors.push({
                        path: `env_required[${i}]`,
                        message: "must be a non-empty string",
                    });
                }
            }
        }
    }

    if (errors.length > 0) return { ok: false, errors };
    // Default env_required to [] so downstream consumers don't need to
    // null-check. Mutating the validated object is fine here — the parser
    // owns the returned record.
    const normalised = { env_required: [], ...s } as unknown as Skill;
    return { ok: true, skill: normalised };
}
