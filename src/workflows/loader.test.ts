import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
    DEFAULT_WORKFLOW_NAME,
    listWorkflows,
    loadWorkflow,
    USER_WORKFLOWS_REL,
} from "./loader.ts";

const VALID_YAML = `
name: my-workflow
description: A custom workflow
steps:
  - name: implement
    agent_executor: claude-code
    prompt_template: implement-container
    success_criteria: status_file_ok
    outputs_to_next_step: []
    retry_policy:
      max_strikes: 1
      max_transient_retries: 1
`;

let cwd: string;

beforeEach(async () => {
    cwd = await fs.mkdtemp(join(tmpdir(), "dmn-workflow-loader-"));
});

afterEach(async () => {
    await fs.rm(cwd, { recursive: true, force: true });
});

async function writeUserWorkflow(name: string, body: string): Promise<void> {
    const dir = join(cwd, USER_WORKFLOWS_REL);
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(join(dir, `${name}.yml`), body);
}

describe("loadWorkflow", () => {
    test("loads the bundled implement-review by default", async () => {
        const wf = await loadWorkflow(DEFAULT_WORKFLOW_NAME, cwd);
        expect(wf.name).toBe("implement-review");
        expect(wf.steps).toHaveLength(2);
        expect(wf.steps[0].name).toBe("implement");
        expect(wf.steps[1].name).toBe("review");
    });

    test("loads a user-defined workflow from .dmn/workflows/", async () => {
        await writeUserWorkflow("my-workflow", VALID_YAML);
        const wf = await loadWorkflow("my-workflow", cwd);
        expect(wf.name).toBe("my-workflow");
        expect(wf.steps[0].name).toBe("implement");
    });

    test("user-defined workflow takes precedence over a same-named bundled one", async () => {
        const overriddenBody = VALID_YAML.replace(
            "max_strikes: 1",
            "max_strikes: 99",
        ).replace("description: A custom workflow", "description: Overridden!");
        await writeUserWorkflow("implement-review", overriddenBody);
        const wf = await loadWorkflow("implement-review", cwd);
        expect(wf.description).toContain("Overridden");
        expect(wf.steps[0].retry_policy.max_strikes).toBe(99);
    });

    test("throws a friendly error for a missing workflow", async () => {
        await expect(loadWorkflow("does-not-exist", cwd)).rejects.toThrow(
            /workflow 'does-not-exist' not found/,
        );
    });

    test("surfaces validation errors with file path context", async () => {
        await writeUserWorkflow(
            "broken",
            "name: broken\nsteps: []\n",
        );
        await expect(loadWorkflow("broken", cwd)).rejects.toThrow(
            /workflow 'broken'.*failed validation/s,
        );
    });
});

describe("listWorkflows", () => {
    test("includes the bundled implement-review when no user workflows exist", async () => {
        const entries = await listWorkflows(cwd);
        const names = entries.map((e) => e.name);
        expect(names).toContain("implement-review");
        const ir = entries.find((e) => e.name === "implement-review")!;
        expect(ir.source).toBe("bundled");
    });

    test("lists user workflows alongside bundled ones", async () => {
        await writeUserWorkflow("custom-one", VALID_YAML);
        const entries = await listWorkflows(cwd);
        const map = new Map(entries.map((e) => [e.name, e.source] as const));
        expect(map.get("custom-one")).toBe("user");
        expect(map.get("implement-review")).toBe("bundled");
    });

    test("hides bundled workflow when a same-named user override exists", async () => {
        await writeUserWorkflow("implement-review", VALID_YAML);
        const entries = await listWorkflows(cwd);
        const hits = entries.filter((e) => e.name === "implement-review");
        expect(hits).toHaveLength(1);
        expect(hits[0].source).toBe("user");
    });

    test("returns entries sorted by name", async () => {
        await writeUserWorkflow("zeta", VALID_YAML);
        await writeUserWorkflow("alpha", VALID_YAML);
        const entries = await listWorkflows(cwd);
        const names = entries.map((e) => e.name);
        // sorted lexicographically
        const sorted = [...names].sort((a, b) => a.localeCompare(b));
        expect(names).toEqual(sorted);
    });
});
