import { describe, expect, test } from "bun:test";
import {
    parseIssue,
    parseMilestoneYaml,
    parseProjectYaml,
    parseWorkflowYaml,
} from "./parse.ts";
import {
    appendComment,
    serializeIssue,
    serializeMilestoneYaml,
    serializeProjectYaml,
    serializeWorkflowYaml,
    SerializeError,
} from "./serialize.ts";
import type { Issue } from "./types.ts";

const ISSUE_FIXTURES = [
    // Minimal issue: all-null optional fields, empty arrays.
    `---
id: DMN-1
title: First issue
status: queued
labels: []
assignee: null
project: null
milestone: null
depends_on: []
created_at: 2026-04-12T09:00:00Z
updated_at: 2026-04-12T09:00:00Z
completed_at: null
canceled_at: null
---

# First issue
`,
    // Populated issue with labels, depends_on, comments in body.
    `---
id: DMN-42
title: Implement the file-backed local tracker
status: in_progress
labels:
  - tracker
  - core
assignee: alice@example.com
project: dmn-core
milestone: v0.2
depends_on:
  - DMN-3
  - DMN-7
created_at: 2026-05-21T09:14:00Z
updated_at: 2026-05-21T18:02:00Z
completed_at: null
canceled_at: null
---

# Implement the file-backed local tracker

## Description

Free-form markdown.

## Comments

<!-- comment id=c1 author=alice@example.com at=2026-05-21T10:00:00Z -->
Started on this.

<!-- comment id=c2 author=bob@example.com at=2026-05-21T14:30:00Z -->
Sounds good.
`,
    // Completed issue: timestamps populated, body has no comments section.
    `---
id: DMN-9
title: Ship v0.2
status: done
labels:
  - release
assignee: alice@example.com
project: dmn-core
milestone: v0.2
depends_on: []
created_at: 2026-04-01T00:00:00Z
updated_at: 2026-06-10T18:00:00Z
completed_at: 2026-06-10T18:00:00Z
canceled_at: null
---

# Ship v0.2

Cut the release.
`,
];

describe("serializeIssue round-trip", () => {
    for (let i = 0; i < ISSUE_FIXTURES.length; i++) {
        const fixture = ISSUE_FIXTURES[i];
        test(`fixture #${i} parses and re-emits byte-identical bytes`, () => {
            const parsed = parseIssue(fixture);
            const reemitted = serializeIssue(parsed);
            expect(reemitted).toBe(fixture);
        });
    }
});

describe("serializeIssue", () => {
    test("emits keys in the canonical order regardless of input object shape", () => {
        const issue: Issue = {
            // Construct in a scrambled order — the serializer must
            // ignore the iteration order of the input object.
            canceled_at: null,
            completed_at: null,
            updated_at: "2026-04-12T09:00:00Z",
            created_at: "2026-04-12T09:00:00Z",
            depends_on: [],
            milestone: null,
            project: null,
            assignee: null,
            labels: [],
            status: "queued",
            title: "Order test",
            id: "DMN-99",
            body: "\n\n# Order test\n",
        };
        const out = serializeIssue(issue);
        const keysInOrder = out
            .split("\n")
            .filter((l) => /^[a-z_]+:/.test(l))
            .map((l) => l.split(":")[0]);
        expect(keysInOrder).toEqual([
            "id",
            "title",
            "status",
            "labels",
            "assignee",
            "project",
            "milestone",
            "depends_on",
            "created_at",
            "updated_at",
            "completed_at",
            "canceled_at",
        ]);
    });

    test("quotes strings that contain a colon-space", () => {
        const issue: Issue = {
            id: "DMN-1",
            title: "POR-199: implement",
            status: "queued",
            labels: [],
            assignee: null,
            project: null,
            milestone: null,
            depends_on: [],
            created_at: "2026-05-21T09:14:00Z",
            updated_at: "2026-05-21T09:14:00Z",
            completed_at: null,
            canceled_at: null,
            body: "\n\n# t\n",
        };
        const out = serializeIssue(issue);
        expect(out).toContain("title: 'POR-199: implement'");
    });

    test("quotes strings that look like YAML reserved words", () => {
        const issue: Issue = {
            id: "DMN-1",
            title: "no",
            status: "queued",
            labels: ["yes", "regular"],
            assignee: null,
            project: null,
            milestone: null,
            depends_on: [],
            created_at: "2026-05-21T09:14:00Z",
            updated_at: "2026-05-21T09:14:00Z",
            completed_at: null,
            canceled_at: null,
            body: "\n\n# t\n",
        };
        const out = serializeIssue(issue);
        expect(out).toContain("title: 'no'");
        expect(out).toContain("- 'yes'");
        expect(out).toContain("- regular");
        // Round-trip must survive.
        expect(parseIssue(out)).toMatchObject({
            title: "no",
            labels: ["yes", "regular"],
        });
    });
});

const PROJECT_FIXTURE = `id: dmn-core
name: dmn core
description: |
  The standalone dmn orchestrator — runner, tracker, executors, workflows.
created_at: 2026-04-12T00:00:00Z
`;

describe("serializeProjectYaml", () => {
    test("round-trips a project with multi-line description", () => {
        const p = parseProjectYaml(PROJECT_FIXTURE);
        expect(serializeProjectYaml(p)).toBe(PROJECT_FIXTURE);
    });

    test("round-trips a minimal project (no description)", () => {
        const text = `id: dmn-core
name: dmn core
created_at: 2026-04-12T00:00:00Z
`;
        const p = parseProjectYaml(text);
        expect(serializeProjectYaml(p)).toBe(text);
    });
});

const MILESTONE_FIXTURE = `id: v0.2
name: dmn v0.2
project: dmn-core
target_date: 2026-06-15
description: |
  Standalone-mode launch.
`;

describe("serializeMilestoneYaml", () => {
    test("round-trips a milestone with all fields", () => {
        const m = parseMilestoneYaml(MILESTONE_FIXTURE);
        expect(serializeMilestoneYaml(m)).toBe(MILESTONE_FIXTURE);
    });
});

const WORKFLOW_FIXTURE = `name: implement-review
description: |
  Standard two-step workflow.
transitions:
  queued:
    - in_progress
    - canceled
  in_progress:
    - in_review
    - needs_human
    - canceled
  in_review:
    - done
    - in_progress
    - needs_human
    - canceled
  done: []
  canceled:
    - queued
steps:
  - name: implement
    agent_executor: claude-code
    prompt_template: implement-container
    success_criteria: status_file_ok
    outputs_to_next_step:
      - pr_number
    skills:
      - dmn-tracker
    retry_policy:
      max_strikes: 3
      max_transient_retries: 5
  - name: review
    agent_executor: claude-code
    prompt_template: review-container
    success_criteria: review_verdict_approved
    outputs_to_next_step: []
    skills:
      - dmn-tracker
    on_changes_needed:
      rerun_step: implement
      max_revisions: 3
    retry_policy:
      max_strikes: 3
      max_transient_retries: 5
`;

describe("serializeWorkflowYaml", () => {
    test("round-trips a workflow including transitions", () => {
        const w = parseWorkflowYaml(WORKFLOW_FIXTURE);
        expect(serializeWorkflowYaml(w)).toBe(WORKFLOW_FIXTURE);
    });
});

describe("appendComment", () => {
    test("creates a Comments section when one is not present", () => {
        const body = "\n\n# Title\n\nDescription.\n";
        const next = appendComment(body, {
            id: "c1",
            author: "alice@example.com",
            at: "2026-05-21T10:00:00Z",
            body: "Hello.",
        });
        expect(next).toContain("## Comments");
        expect(next).toContain("<!-- comment id=c1 author=alice@example.com at=2026-05-21T10:00:00Z -->");
        expect(next).toContain("Hello.");
    });

    test("appends to an existing Comments section without duplicating it", () => {
        const body = `

# Title

Description.

## Comments

<!-- comment id=c1 author=alice@example.com at=2026-05-21T10:00:00Z -->
First.
`;
        const next = appendComment(body, {
            id: "c2",
            author: "bob@example.com",
            at: "2026-05-21T11:00:00Z",
            body: "Second.",
        });
        const commentSectionCount = (next.match(/## Comments/g) ?? []).length;
        expect(commentSectionCount).toBe(1);
        expect(next).toContain("First.");
        expect(next).toContain("Second.");
    });
});

describe("SerializeError on unsupported scalar", () => {
    test("rejects emitting a non-finite number", () => {
        // Reach into the serializer via the workflow path: an
        // out-of-spec retry policy with NaN should be rejected.
        const wf = {
            name: "x",
            description: "y",
            steps: [
                {
                    name: "s",
                    agent_executor: "c",
                    prompt_template: "p",
                    success_criteria: "status_file_ok" as const,
                    outputs_to_next_step: [],
                    retry_policy: { max_strikes: Number.NaN, max_transient_retries: 0 },
                },
            ],
        };
        expect(() => serializeWorkflowYaml(wf)).toThrow(SerializeError);
    });
});
