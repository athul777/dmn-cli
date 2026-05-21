// Skill discovery + loading. Mirrors the workflow loader: two search
// paths, user-defined first, then bundled.
//
//   1. `<cwd>/.dmn/skills/` — project-specific skills. Takes precedence.
//   2. `<dmn-package>/templates/skills/` — bundled skills shipped with dmn.
//
// A consumer project can override the bundled `linear-server` skill (to
// point at a self-hosted Linear MCP, for example) by dropping a
// same-named file under `.dmn/skills/`.

import { promises as fs } from "node:fs";
import { join } from "node:path";
import { formatValidationErrors, parseSkillFile } from "./parser.ts";
import type { McpServerConfig, Skill } from "./types.ts";

export const USER_SKILLS_REL = ".dmn/skills";

export type SkillSource = "user" | "bundled";

export type SkillEntry = {
    name: string;
    source: SkillSource;
    path: string;
};

/** Where the bundled skills live inside the dmn package. */
export function bundledSkillsDir(): string {
    // `import.meta.dir` resolves to `<package>/src/skills`.
    return join(import.meta.dir, "..", "..", "templates", "skills");
}

/** List every discoverable skill, user-defined first, then bundled. When
 *  a name appears in both, the user copy wins and the bundled copy is
 *  omitted from the result. */
export async function listSkills(
    cwd: string = process.cwd(),
): Promise<SkillEntry[]> {
    const seen = new Set<string>();
    const entries: SkillEntry[] = [];

    for (const e of await readSkillDir(join(cwd, USER_SKILLS_REL))) {
        seen.add(e.name);
        entries.push({ ...e, source: "user" });
    }
    for (const e of await readSkillDir(bundledSkillsDir())) {
        if (seen.has(e.name)) continue;
        entries.push({ ...e, source: "bundled" });
    }

    entries.sort((a, b) => a.name.localeCompare(b.name));
    return entries;
}

/** Resolve and parse a single skill by name. Throws when the skill is
 *  missing in both search paths or fails validation. */
export async function loadSkill(
    name: string,
    cwd: string = process.cwd(),
): Promise<Skill> {
    const candidates = [
        join(cwd, USER_SKILLS_REL, `${name}.yml`),
        join(cwd, USER_SKILLS_REL, `${name}.yaml`),
        join(bundledSkillsDir(), `${name}.yml`),
        join(bundledSkillsDir(), `${name}.yaml`),
    ];
    for (const p of candidates) {
        let stat;
        try {
            stat = await fs.stat(p);
        } catch (err) {
            if ((err as NodeJS.ErrnoException).code === "ENOENT") continue;
            throw err;
        }
        if (!stat.isFile()) continue;
        const res = await parseSkillFile(p);
        if (!res.ok) {
            throw new Error(
                `skill '${name}' at ${p} failed validation:\n${formatValidationErrors(res.errors)}`,
            );
        }
        // The parser owns the `name` field; assert the on-disk record
        // matches the requested name so a `.dmn/skills/foo.yml` that
        // declared `name: bar` doesn't masquerade as `foo`.
        if (res.skill.name !== name) {
            throw new Error(
                `skill '${name}' at ${p} declares mismatched name '${res.skill.name}' — filename and 'name:' must match`,
            );
        }
        return res.skill;
    }
    throw new Error(
        `skill '${name}' not found in ${USER_SKILLS_REL}/ or bundled templates`,
    );
}

/** Load every skill in `names`, in order. Useful when materialising a
 *  workflow step's `skills:` list for handoff to the container. */
export async function loadSkills(
    names: string[],
    cwd: string = process.cwd(),
): Promise<Skill[]> {
    const out: Skill[] = [];
    for (const n of names) out.push(await loadSkill(n, cwd));
    return out;
}

/**
 * Translate a list of skill records into a Claude Code `mcp-config.json`
 * shape. Mirrors the jq pipeline in `dmn-runner-base-claude/entrypoint.sh`
 * (`{ mcpServers: (map({ (.name): .config }) | add) }`) so the orchestrator
 * can preview what the container will generate without booting docker.
 * Env-var refs inside config string values are left intact — the
 * container's envsubst step is what expands them at run time.
 *
 * Used by `dmn skill show --as-mcp` previews + the entrypoint-generation
 * tests. The actual container-side transformation lives in bash/jq so we
 * don't add a Node.js dep to the runner image.
 */
export function skillsToMcpConfig(
    skills: Skill[],
): { mcpServers: Record<string, McpServerConfig> } {
    const mcpServers: Record<string, McpServerConfig> = {};
    for (const s of skills) {
        mcpServers[s.name] = s.config;
    }
    return { mcpServers };
}

/** Drop skills whose `env_required` list contains any var not present in
 *  `availableEnv`. Returns `{ kept, dropped }` so the orchestrator can
 *  log which skills are being silently disabled — better than passing a
 *  broken Bearer-less MCP server through to the agent. */
export function filterSkillsByEnv(
    skills: Skill[],
    availableEnv: Record<string, string | undefined>,
): { kept: Skill[]; dropped: Array<{ skill: Skill; missing: string[] }> } {
    const kept: Skill[] = [];
    const dropped: Array<{ skill: Skill; missing: string[] }> = [];
    for (const s of skills) {
        const missing = s.env_required.filter((v) => !availableEnv[v]);
        if (missing.length === 0) {
            kept.push(s);
        } else {
            dropped.push({ skill: s, missing });
        }
    }
    return { kept, dropped };
}

async function readSkillDir(
    dir: string,
): Promise<Array<{ name: string; path: string }>> {
    let names: string[];
    try {
        names = await fs.readdir(dir);
    } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
        throw err;
    }
    const out: Array<{ name: string; path: string }> = [];
    for (const f of names) {
        const m = /^(.+)\.ya?ml$/.exec(f);
        if (!m) continue;
        out.push({ name: m[1], path: join(dir, f) });
    }
    return out;
}
