import { describe, expect, test } from "bun:test";
import { parseSkillYaml } from "./parser.ts";

const VALID_YAML = `
name: playwright
description: Headless browser MCP server.
type: mcp
env_required: []
config:
  command: npx
  args:
    - "-y"
    - "@playwright/mcp@latest"
    - "--headless"
`;

const VALID_WITH_ENV = `
name: linear-server
description: Linear API MCP server.
type: mcp
env_required:
  - LINEAR_API_KEY
config:
  type: http
  url: https://mcp.linear.app/mcp
  headers:
    Authorization: "Bearer \${LINEAR_API_KEY}"
`;

describe("parseSkillYaml — happy path", () => {
    test("parses a stdio-style MCP skill", () => {
        const res = parseSkillYaml(VALID_YAML);
        expect(res.ok).toBe(true);
        if (!res.ok) return;
        expect(res.skill.name).toBe("playwright");
        expect(res.skill.type).toBe("mcp");
        expect(res.skill.env_required).toEqual([]);
        expect(res.skill.config.command).toBe("npx");
    });

    test("parses an HTTP-style MCP skill with env_required and embedded env refs", () => {
        const res = parseSkillYaml(VALID_WITH_ENV);
        expect(res.ok).toBe(true);
        if (!res.ok) return;
        expect(res.skill.env_required).toEqual(["LINEAR_API_KEY"]);
        // Env refs are passed through verbatim — they're expanded by the
        // container's envsubst, not by the parser.
        expect(
            (res.skill.config.headers as Record<string, string>).Authorization,
        ).toBe("Bearer ${LINEAR_API_KEY}");
    });

    test("defaults env_required to [] when omitted", () => {
        const res = parseSkillYaml(`
name: foo
description: ""
type: mcp
config:
  command: foo
`);
        expect(res.ok).toBe(true);
        if (!res.ok) return;
        expect(res.skill.env_required).toEqual([]);
    });
});

describe("parseSkillYaml — validation errors", () => {
    test("rejects a non-mapping root", () => {
        const res = parseSkillYaml(`- a\n- b\n`);
        expect(res.ok).toBe(false);
        if (res.ok) return;
        expect(res.errors[0].path).toBe("(root)");
    });

    test("rejects a missing name", () => {
        const res = parseSkillYaml(`
description: x
type: mcp
config:
  command: x
`);
        expect(res.ok).toBe(false);
        if (res.ok) return;
        expect(res.errors.some((e) => e.path === "name")).toBe(true);
    });

    test("rejects an unknown type", () => {
        const res = parseSkillYaml(`
name: x
description: x
type: not-a-real-type
config:
  command: x
`);
        expect(res.ok).toBe(false);
        if (res.ok) return;
        expect(res.errors.some((e) => e.path === "type")).toBe(true);
    });

    test("rejects an empty config block", () => {
        const res = parseSkillYaml(`
name: x
description: x
type: mcp
config: {}
`);
        expect(res.ok).toBe(false);
        if (res.ok) return;
        expect(res.errors.some((e) => e.path === "config")).toBe(true);
    });

    test("rejects a non-array env_required", () => {
        const res = parseSkillYaml(`
name: x
description: x
type: mcp
env_required: "LINEAR_API_KEY"
config:
  command: x
`);
        expect(res.ok).toBe(false);
        if (res.ok) return;
        expect(res.errors.some((e) => e.path === "env_required")).toBe(true);
    });

    test("rejects env_required entries that aren't non-empty strings", () => {
        const res = parseSkillYaml(`
name: x
description: x
type: mcp
env_required:
  - ""
  - VALID
config:
  command: x
`);
        expect(res.ok).toBe(false);
        if (res.ok) return;
        expect(res.errors.some((e) => e.path === "env_required[0]")).toBe(true);
    });

    test("surfaces YAML syntax errors at (root)", () => {
        const res = parseSkillYaml(`name: x\nconfig: [\n`);
        expect(res.ok).toBe(false);
        if (res.ok) return;
        expect(res.errors[0].message).toMatch(/YAML parse error/);
    });
});
