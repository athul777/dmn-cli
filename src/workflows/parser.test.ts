import { describe, expect, test } from "bun:test";
import { parseWorkflowYaml } from "./parser.ts";

const VALID_YAML = `
name: implement-review
description: Standard two-step workflow
steps:
  - name: implement
    agent_executor: claude-code
    prompt_template: implement-container
    success_criteria: status_file_ok
    outputs_to_next_step:
      - pr_number
    retry_policy:
      max_strikes: 3
      max_transient_retries: 5
  - name: review
    agent_executor: claude-code
    prompt_template: review-container
    success_criteria: review_verdict_approved
    outputs_to_next_step: []
    on_changes_needed:
      rerun_step: implement
      max_revisions: 3
    retry_policy:
      max_strikes: 3
      max_transient_retries: 5
`;

describe("parseWorkflowYaml — happy path", () => {
    test("parses the canonical implement-review YAML", () => {
        const res = parseWorkflowYaml(VALID_YAML);
        expect(res.ok).toBe(true);
        if (!res.ok) return;
        expect(res.workflow.name).toBe("implement-review");
        expect(res.workflow.steps).toHaveLength(2);
        expect(res.workflow.steps[0].name).toBe("implement");
        expect(res.workflow.steps[0].outputs_to_next_step).toEqual(["pr_number"]);
        expect(res.workflow.steps[1].on_changes_needed?.rerun_step).toBe("implement");
        expect(res.workflow.steps[1].on_changes_needed?.max_revisions).toBe(3);
        expect(res.workflow.steps[1].retry_policy.max_strikes).toBe(3);
    });

    test("preserves step ordering as written", () => {
        const yaml = `
name: triage-then-fix
description: Three-step
steps:
  - name: triage
    agent_executor: claude-code
    prompt_template: triage-container
    success_criteria: status_file_ok
    outputs_to_next_step: []
    retry_policy:
      max_strikes: 2
      max_transient_retries: 3
  - name: implement
    agent_executor: claude-code
    prompt_template: implement-container
    success_criteria: status_file_ok
    outputs_to_next_step:
      - pr_number
    retry_policy:
      max_strikes: 3
      max_transient_retries: 5
  - name: review
    agent_executor: claude-code
    prompt_template: review-container
    success_criteria: review_verdict_approved
    outputs_to_next_step: []
    on_changes_needed:
      rerun_step: implement
      max_revisions: 2
    retry_policy:
      max_strikes: 3
      max_transient_retries: 5
`;
        const res = parseWorkflowYaml(yaml);
        expect(res.ok).toBe(true);
        if (!res.ok) return;
        expect(res.workflow.steps.map((s) => s.name)).toEqual([
            "triage",
            "implement",
            "review",
        ]);
    });

    test("accepts a one-step workflow (no review)", () => {
        const yaml = `
name: spike
description: One-shot prototype, no review
steps:
  - name: implement
    agent_executor: claude-code
    prompt_template: implement-container
    success_criteria: status_file_ok
    outputs_to_next_step: []
    retry_policy:
      max_strikes: 1
      max_transient_retries: 2
`;
        const res = parseWorkflowYaml(yaml);
        expect(res.ok).toBe(true);
    });
});

describe("parseWorkflowYaml — validation errors", () => {
    test("rejects a non-mapping root", () => {
        const res = parseWorkflowYaml(`- a\n- b\n`);
        expect(res.ok).toBe(false);
        if (res.ok) return;
        expect(res.errors[0].path).toBe("(root)");
    });

    test("rejects missing name", () => {
        const res = parseWorkflowYaml(`
description: foo
steps:
  - name: a
    agent_executor: claude-code
    prompt_template: foo
    success_criteria: status_file_ok
    outputs_to_next_step: []
    retry_policy:
      max_strikes: 1
      max_transient_retries: 1
`);
        expect(res.ok).toBe(false);
        if (res.ok) return;
        expect(res.errors.some((e) => e.path === "name")).toBe(true);
    });

    test("rejects empty steps array", () => {
        const res = parseWorkflowYaml(`
name: empty
description: ""
steps: []
`);
        expect(res.ok).toBe(false);
        if (res.ok) return;
        expect(res.errors[0].path).toBe("steps");
    });

    test("rejects duplicate step names", () => {
        const res = parseWorkflowYaml(`
name: dup
description: ""
steps:
  - name: implement
    agent_executor: claude-code
    prompt_template: implement-container
    success_criteria: status_file_ok
    outputs_to_next_step: []
    retry_policy:
      max_strikes: 1
      max_transient_retries: 1
  - name: implement
    agent_executor: claude-code
    prompt_template: implement-container
    success_criteria: status_file_ok
    outputs_to_next_step: []
    retry_policy:
      max_strikes: 1
      max_transient_retries: 1
`);
        expect(res.ok).toBe(false);
        if (res.ok) return;
        expect(res.errors.some((e) => /duplicate step name/.test(e.message))).toBe(true);
    });

    test("rejects an unknown success_criteria value", () => {
        const res = parseWorkflowYaml(`
name: w
description: ""
steps:
  - name: a
    agent_executor: claude-code
    prompt_template: foo
    success_criteria: somethingsomething
    outputs_to_next_step: []
    retry_policy:
      max_strikes: 1
      max_transient_retries: 1
`);
        expect(res.ok).toBe(false);
        if (res.ok) return;
        expect(res.errors.some((e) => e.path === "steps[0].success_criteria")).toBe(true);
    });

    test("rejects an unknown output token", () => {
        const res = parseWorkflowYaml(`
name: w
description: ""
steps:
  - name: a
    agent_executor: claude-code
    prompt_template: foo
    success_criteria: status_file_ok
    outputs_to_next_step:
      - frobnicator
    retry_policy:
      max_strikes: 1
      max_transient_retries: 1
`);
        expect(res.ok).toBe(false);
        if (res.ok) return;
        expect(
            res.errors.some((e) =>
                /steps\[0\]\.outputs_to_next_step\[0\]/.test(e.path)
            ),
        ).toBe(true);
    });

    test("rejects retry_policy.max_strikes < 1", () => {
        const res = parseWorkflowYaml(`
name: w
description: ""
steps:
  - name: a
    agent_executor: claude-code
    prompt_template: foo
    success_criteria: status_file_ok
    outputs_to_next_step: []
    retry_policy:
      max_strikes: 0
      max_transient_retries: 1
`);
        expect(res.ok).toBe(false);
        if (res.ok) return;
        expect(
            res.errors.some((e) =>
                e.path === "steps[0].retry_policy.max_strikes"
            ),
        ).toBe(true);
    });

    test("rejects on_changes_needed pointing at an unknown step", () => {
        const res = parseWorkflowYaml(`
name: w
description: ""
steps:
  - name: implement
    agent_executor: claude-code
    prompt_template: implement-container
    success_criteria: status_file_ok
    outputs_to_next_step: []
    retry_policy:
      max_strikes: 1
      max_transient_retries: 1
  - name: review
    agent_executor: claude-code
    prompt_template: review-container
    success_criteria: review_verdict_approved
    outputs_to_next_step: []
    on_changes_needed:
      rerun_step: doesnotexist
      max_revisions: 3
    retry_policy:
      max_strikes: 1
      max_transient_retries: 1
`);
        expect(res.ok).toBe(false);
        if (res.ok) return;
        expect(
            res.errors.some((e) =>
                /references unknown step/.test(e.message)
            ),
        ).toBe(true);
    });

    test("rejects on_changes_needed pointing at a later (or same) step", () => {
        const res = parseWorkflowYaml(`
name: w
description: ""
steps:
  - name: implement
    agent_executor: claude-code
    prompt_template: implement-container
    success_criteria: status_file_ok
    outputs_to_next_step: []
    on_changes_needed:
      rerun_step: review
      max_revisions: 2
    retry_policy:
      max_strikes: 1
      max_transient_retries: 1
  - name: review
    agent_executor: claude-code
    prompt_template: review-container
    success_criteria: review_verdict_approved
    outputs_to_next_step: []
    retry_policy:
      max_strikes: 1
      max_transient_retries: 1
`);
        expect(res.ok).toBe(false);
        if (res.ok) return;
        expect(
            res.errors.some((e) =>
                /must reference an earlier step/.test(e.message)
            ),
        ).toBe(true);
    });

    test("collects multiple errors in a single pass", () => {
        const res = parseWorkflowYaml(`
name: ""
description: ""
steps:
  - name: ""
    agent_executor: ""
    prompt_template: ""
    success_criteria: bogus
    outputs_to_next_step: []
    retry_policy:
      max_strikes: -1
      max_transient_retries: -1
`);
        expect(res.ok).toBe(false);
        if (res.ok) return;
        expect(res.errors.length).toBeGreaterThanOrEqual(5);
    });

    test("surfaces YAML syntax errors", () => {
        const res = parseWorkflowYaml(`name: implement-review\nsteps:\n  - name: implement\n    agent_executor: [\n`);
        expect(res.ok).toBe(false);
        if (res.ok) return;
        expect(res.errors[0].message).toMatch(/YAML parse error/);
    });
});

describe("parseWorkflowYaml — skills field (POR-208)", () => {
    test("accepts a step with a `skills` list", () => {
        const res = parseWorkflowYaml(`
name: w
description: ""
steps:
  - name: implement
    agent_executor: claude-code
    prompt_template: implement-container
    success_criteria: status_file_ok
    outputs_to_next_step: []
    skills:
      - playwright
      - linear-server
    retry_policy:
      max_strikes: 1
      max_transient_retries: 1
`);
        expect(res.ok).toBe(true);
        if (!res.ok) return;
        expect(res.workflow.steps[0].skills).toEqual(["playwright", "linear-server"]);
    });

    test("defaults skills to [] when omitted", () => {
        const res = parseWorkflowYaml(`
name: w
description: ""
steps:
  - name: implement
    agent_executor: claude-code
    prompt_template: implement-container
    success_criteria: status_file_ok
    outputs_to_next_step: []
    retry_policy:
      max_strikes: 1
      max_transient_retries: 1
`);
        expect(res.ok).toBe(true);
        if (!res.ok) return;
        expect(res.workflow.steps[0].skills).toEqual([]);
    });

    test("rejects a non-array skills value", () => {
        const res = parseWorkflowYaml(`
name: w
description: ""
steps:
  - name: implement
    agent_executor: claude-code
    prompt_template: implement-container
    success_criteria: status_file_ok
    outputs_to_next_step: []
    skills: "playwright"
    retry_policy:
      max_strikes: 1
      max_transient_retries: 1
`);
        expect(res.ok).toBe(false);
        if (res.ok) return;
        expect(res.errors.some((e) => e.path === "steps[0].skills")).toBe(true);
    });

    test("rejects empty-string entries in skills", () => {
        const res = parseWorkflowYaml(`
name: w
description: ""
steps:
  - name: implement
    agent_executor: claude-code
    prompt_template: implement-container
    success_criteria: status_file_ok
    outputs_to_next_step: []
    skills:
      - ""
      - playwright
    retry_policy:
      max_strikes: 1
      max_transient_retries: 1
`);
        expect(res.ok).toBe(false);
        if (res.ok) return;
        expect(res.errors.some((e) => e.path === "steps[0].skills[0]")).toBe(true);
    });
});
