import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
    filterSkillsByEnv,
    listSkills,
    loadSkill,
    loadSkills,
    skillsToMcpConfig,
    USER_SKILLS_REL,
} from "./loader.ts";
import type { Skill } from "./types.ts";

const VALID_YAML = `
name: custom-skill
description: Test fixture
type: mcp
env_required: []
config:
  command: echo
  args: ["hello"]
`;

let cwd: string;

beforeEach(async () => {
    cwd = await fs.mkdtemp(join(tmpdir(), "dmn-skill-loader-"));
});

afterEach(async () => {
    await fs.rm(cwd, { recursive: true, force: true });
});

async function writeUserSkill(name: string, body: string): Promise<void> {
    const dir = join(cwd, USER_SKILLS_REL);
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(join(dir, `${name}.yml`), body);
}

describe("loadSkill", () => {
    test("loads the bundled playwright skill", async () => {
        const s = await loadSkill("playwright", cwd);
        expect(s.name).toBe("playwright");
        expect(s.type).toBe("mcp");
        expect(s.config.command).toBe("npx");
    });

    test("loads the bundled linear-server skill with env_required", async () => {
        const s = await loadSkill("linear-server", cwd);
        expect(s.env_required).toEqual(["LINEAR_API_KEY"]);
        expect(s.config.type).toBe("http");
    });

    test("loads a user-defined skill from .dmn/skills/", async () => {
        await writeUserSkill("custom-skill", VALID_YAML);
        const s = await loadSkill("custom-skill", cwd);
        expect(s.name).toBe("custom-skill");
        expect(s.config.command).toBe("echo");
    });

    test("user-defined skill takes precedence over a same-named bundled one", async () => {
        const override = `
name: playwright
description: Overridden!
type: mcp
env_required: []
config:
  command: my-playwright
`;
        await writeUserSkill("playwright", override);
        const s = await loadSkill("playwright", cwd);
        expect(s.description).toContain("Overridden");
        expect(s.config.command).toBe("my-playwright");
    });

    test("throws a friendly error for a missing skill", async () => {
        await expect(loadSkill("does-not-exist", cwd)).rejects.toThrow(
            /skill 'does-not-exist' not found/,
        );
    });

    test("surfaces validation errors with file path context", async () => {
        await writeUserSkill("broken", "name: broken\ntype: unknown\n");
        await expect(loadSkill("broken", cwd)).rejects.toThrow(
            /skill 'broken'.*failed validation/s,
        );
    });

    test("rejects a file whose `name:` does not match the filename", async () => {
        const mismatched = VALID_YAML.replace(
            "name: custom-skill",
            "name: something-else",
        );
        await writeUserSkill("custom-skill", mismatched);
        await expect(loadSkill("custom-skill", cwd)).rejects.toThrow(
            /declares mismatched name 'something-else'/,
        );
    });
});

describe("loadSkills (bulk)", () => {
    test("loads in declared order", async () => {
        const skills = await loadSkills(["linear-server", "playwright"], cwd);
        expect(skills.map((s) => s.name)).toEqual([
            "linear-server",
            "playwright",
        ]);
    });

    test("propagates a missing-skill error", async () => {
        await expect(loadSkills(["playwright", "no-such-skill"], cwd)).rejects
            .toThrow(/skill 'no-such-skill' not found/);
    });
});

describe("listSkills", () => {
    test("includes the bundled playwright and linear-server", async () => {
        const entries = await listSkills(cwd);
        const names = entries.map((e) => e.name);
        expect(names).toContain("playwright");
        expect(names).toContain("linear-server");
        expect(names).toContain("github");
        expect(names).toContain("dmn-tracker");
    });

    test("lists user skills alongside bundled ones", async () => {
        await writeUserSkill("custom-skill", VALID_YAML);
        const entries = await listSkills(cwd);
        const map = new Map(entries.map((e) => [e.name, e.source] as const));
        expect(map.get("custom-skill")).toBe("user");
        expect(map.get("playwright")).toBe("bundled");
    });

    test("hides bundled skill when a same-named user override exists", async () => {
        const override = VALID_YAML.replace(
            "name: custom-skill",
            "name: playwright",
        );
        await writeUserSkill("playwright", override);
        const entries = await listSkills(cwd);
        const hits = entries.filter((e) => e.name === "playwright");
        expect(hits).toHaveLength(1);
        expect(hits[0].source).toBe("user");
    });

    test("returns entries sorted by name", async () => {
        await writeUserSkill("zeta", VALID_YAML.replace("name: custom-skill", "name: zeta"));
        await writeUserSkill("alpha", VALID_YAML.replace("name: custom-skill", "name: alpha"));
        const entries = await listSkills(cwd);
        const names = entries.map((e) => e.name);
        const sorted = [...names].sort((a, b) => a.localeCompare(b));
        expect(names).toEqual(sorted);
    });
});

describe("skillsToMcpConfig", () => {
    test("emits the mcp-config.json shape the entrypoint's jq pipeline produces", () => {
        const skills: Skill[] = [
            {
                name: "playwright",
                description: "",
                type: "mcp",
                env_required: [],
                config: { command: "npx", args: ["-y", "@playwright/mcp@latest"] },
            },
            {
                name: "linear-server",
                description: "",
                type: "mcp",
                env_required: ["LINEAR_API_KEY"],
                config: {
                    type: "http",
                    url: "https://mcp.linear.app/mcp",
                    headers: { Authorization: "Bearer ${LINEAR_API_KEY}" },
                },
            },
        ];
        expect(skillsToMcpConfig(skills)).toEqual({
            mcpServers: {
                playwright: { command: "npx", args: ["-y", "@playwright/mcp@latest"] },
                "linear-server": {
                    type: "http",
                    url: "https://mcp.linear.app/mcp",
                    headers: { Authorization: "Bearer ${LINEAR_API_KEY}" },
                },
            },
        });
    });

    test("leaves env-var refs intact (container envsubst expands them)", () => {
        const skills: Skill[] = [{
            name: "linear-server",
            description: "",
            type: "mcp",
            env_required: ["LINEAR_API_KEY"],
            config: { headers: { Authorization: "Bearer ${LINEAR_API_KEY}" } },
        }];
        const mcp = skillsToMcpConfig(skills);
        expect(
            (mcp.mcpServers["linear-server"].headers as Record<string, string>)
                .Authorization,
        ).toBe("Bearer ${LINEAR_API_KEY}");
    });

    test("produces { mcpServers: {} } for an empty skills list", () => {
        expect(skillsToMcpConfig([])).toEqual({ mcpServers: {} });
    });
});

describe("entrypoint jq pipeline (DMN_SKILLS_JSON → mcp-config.json)", () => {
    // Sanity-check the jq command embedded in
    // `dmn-runner-base-claude/entrypoint.sh` against a real `jq` install.
    // If `jq` isn't on $PATH we just skip — the JSON-shape unit test above
    // is the canonical contract; this one defends against typos in the jq
    // string drift between TS and the shell script.
    const JQ_EXPR = `if length == 0 then { mcpServers: {} } else { mcpServers: (map({ (.name): .config }) | add) } end`;

    async function runJq(input: string): Promise<string> {
        const proc = Bun.spawn(["jq", JQ_EXPR], {
            stdin: new TextEncoder().encode(input),
            stdout: "pipe",
            stderr: "pipe",
        });
        const stdout = await new Response(proc.stdout).text();
        const stderr = await new Response(proc.stderr).text();
        await proc.exited;
        if (proc.exitCode !== 0) {
            throw new Error(`jq exit ${proc.exitCode}: ${stderr}`);
        }
        return stdout;
    }

    test("jq pipeline emits the same shape as skillsToMcpConfig", async () => {
        const skills: Skill[] = [
            {
                name: "playwright",
                description: "",
                type: "mcp",
                env_required: [],
                config: { command: "npx", args: ["-y", "@playwright/mcp@latest"] },
            },
            {
                name: "linear-server",
                description: "",
                type: "mcp",
                env_required: ["LINEAR_API_KEY"],
                config: {
                    type: "http",
                    headers: { Authorization: "Bearer ${LINEAR_API_KEY}" },
                },
            },
        ];
        let jqOut: string;
        try {
            jqOut = await runJq(JSON.stringify(skills));
        } catch (e) {
            // jq missing on this host — TS-side test still covers the contract.
            if (/ENOENT|spawn jq/.test((e as Error).message)) return;
            throw e;
        }
        expect(JSON.parse(jqOut)).toEqual(skillsToMcpConfig(skills));
    });

    test("jq pipeline emits { mcpServers: {} } for an empty array", async () => {
        let jqOut: string;
        try {
            jqOut = await runJq("[]");
        } catch (e) {
            if (/ENOENT|spawn jq/.test((e as Error).message)) return;
            throw e;
        }
        expect(JSON.parse(jqOut)).toEqual({ mcpServers: {} });
    });
});

describe("filterSkillsByEnv", () => {
    function fixture(name: string, env_required: string[]): Skill {
        return {
            name,
            description: "",
            type: "mcp",
            env_required,
            config: { command: "x" },
        };
    }

    test("keeps skills whose env_required vars are all present", () => {
        const skills = [
            fixture("no-env", []),
            fixture("has-env", ["FOO"]),
        ];
        const { kept, dropped } = filterSkillsByEnv(skills, { FOO: "value" });
        expect(kept.map((s) => s.name)).toEqual(["no-env", "has-env"]);
        expect(dropped).toEqual([]);
    });

    test("drops skills with any missing env var, reporting which", () => {
        const skills = [
            fixture("no-env", []),
            fixture("needs-foo", ["FOO"]),
            fixture("needs-both", ["FOO", "BAR"]),
        ];
        const { kept, dropped } = filterSkillsByEnv(skills, { FOO: "x" });
        expect(kept.map((s) => s.name)).toEqual(["no-env", "needs-foo"]);
        expect(dropped).toHaveLength(1);
        expect(dropped[0].skill.name).toBe("needs-both");
        expect(dropped[0].missing).toEqual(["BAR"]);
    });

    test("treats empty-string env values as absent (matches the !value check)", () => {
        const skills = [fixture("needs-foo", ["FOO"])];
        const { kept, dropped } = filterSkillsByEnv(skills, { FOO: "" });
        expect(kept).toEqual([]);
        expect(dropped[0].missing).toEqual(["FOO"]);
    });
});
