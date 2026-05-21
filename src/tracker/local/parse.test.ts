import { describe, expect, test } from "bun:test";
import {
    parseComments,
    parseIssue,
    parseMilestoneYaml,
    parseProjectYaml,
    parseWorkflowYaml,
    ParseError,
} from "./parse.ts";

const CANONICAL_ISSUE = `---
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
`;

describe("parseIssue", () => {
    test("parses frontmatter and preserves body verbatim", () => {
        const issue = parseIssue(CANONICAL_ISSUE);
        expect(issue.id).toBe("DMN-42");
        expect(issue.title).toBe("Implement the file-backed local tracker");
        expect(issue.status).toBe("in_progress");
        expect(issue.labels).toEqual(["tracker", "core"]);
        expect(issue.assignee).toBe("alice@example.com");
        expect(issue.project).toBe("dmn-core");
        expect(issue.milestone).toBe("v0.2");
        expect(issue.depends_on).toEqual(["DMN-3", "DMN-7"]);
        expect(issue.created_at).toBe("2026-05-21T09:14:00Z");
        expect(issue.completed_at).toBeNull();
        expect(issue.canceled_at).toBeNull();
        expect(issue.body.startsWith("\n\n# Implement")).toBe(true);
    });

    test("rejects missing closing frontmatter delimiter", () => {
        expect(() => parseIssue("---\nid: DMN-1\n")).toThrow(ParseError);
    });

    test("rejects unknown frontmatter keys", () => {
        const bad = CANONICAL_ISSUE.replace("id: DMN-42", "id: DMN-42\nbogus: yes");
        expect(() => parseIssue(bad)).toThrow(/unknown frontmatter key/);
    });

    test("rejects invalid status", () => {
        const bad = CANONICAL_ISSUE.replace("status: in_progress", "status: pending");
        expect(() => parseIssue(bad)).toThrow(/status/);
    });

    test("rejects malformed timestamp", () => {
        const bad = CANONICAL_ISSUE.replace(
            "created_at: 2026-05-21T09:14:00Z",
            "created_at: yesterday",
        );
        expect(() => parseIssue(bad)).toThrow(/created_at/);
    });

    test("rejects malformed id", () => {
        const bad = CANONICAL_ISSUE.replace("id: DMN-42", "id: dmn-42");
        expect(() => parseIssue(bad)).toThrow(/id/);
    });

    test("normalizes CRLF to LF before splitting", () => {
        const crlf = CANONICAL_ISSUE.replace(/\n/g, "\r\n");
        const issue = parseIssue(crlf);
        expect(issue.id).toBe("DMN-42");
    });
});

describe("parseComments", () => {
    test("extracts ordered comments from body", () => {
        const issue = parseIssue(CANONICAL_ISSUE);
        const comments = parseComments(issue.body);
        expect(comments).toHaveLength(2);
        expect(comments[0]).toMatchObject({
            id: "c1",
            author: "alice@example.com",
            at: "2026-05-21T10:00:00Z",
        });
        expect(comments[0].body).toBe("Started on this.");
        expect(comments[1]).toMatchObject({
            id: "c2",
            author: "bob@example.com",
        });
        expect(comments[1].body).toBe("Sounds good.");
    });

    test("returns empty array when no comments present", () => {
        const body = "\n\n# Title\n\nNo comments here.\n";
        expect(parseComments(body)).toEqual([]);
    });
});

describe("parseProjectYaml", () => {
    test("parses a minimal project", () => {
        const text = `id: dmn-core
name: dmn core
created_at: 2026-04-12T00:00:00Z
`;
        const p = parseProjectYaml(text);
        expect(p).toEqual({
            id: "dmn-core",
            name: "dmn core",
            created_at: "2026-04-12T00:00:00Z",
        });
    });

    test("parses an optional multi-line description", () => {
        const text = `id: dmn-core
name: dmn core
description: |
  The standalone dmn orchestrator.
  Multi-line.
created_at: 2026-04-12T00:00:00Z
`;
        const p = parseProjectYaml(text);
        expect(p.description).toBe("The standalone dmn orchestrator.\nMulti-line.\n");
    });

    test("rejects unknown keys", () => {
        expect(() =>
            parseProjectYaml(`id: x\nname: y\ncreated_at: 2026-01-01T00:00:00Z\nextra: 1\n`),
        ).toThrow(/unknown project key/);
    });
});

describe("parseMilestoneYaml", () => {
    test("parses a milestone with all fields", () => {
        const text = `id: v0.2
name: dmn v0.2
project: dmn-core
target_date: 2026-06-15
description: |
  Standalone-mode launch.
`;
        const m = parseMilestoneYaml(text);
        expect(m).toEqual({
            id: "v0.2",
            name: "dmn v0.2",
            project: "dmn-core",
            target_date: "2026-06-15",
            description: "Standalone-mode launch.\n",
        });
    });

    test("rejects malformed target_date", () => {
        expect(() =>
            parseMilestoneYaml(
                `id: v0.2\nname: x\nproject: dmn-core\ntarget_date: tomorrow\n`,
            ),
        ).toThrow(/target_date/);
    });
});

describe("parseWorkflowYaml", () => {
    test("parses workflow with optional transitions block", () => {
        const text = `name: implement-review
description: Two-step.
transitions:
  queued:
    - in_progress
  in_progress:
    - in_review
    - canceled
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
`;
        const w = parseWorkflowYaml(text);
        expect(w.name).toBe("implement-review");
        expect(w.transitions).toBeDefined();
        expect(w.transitions!.queued).toEqual(["in_progress"]);
        expect(w.transitions!.in_progress).toEqual(["in_review", "canceled"]);
        expect(w.steps).toHaveLength(1);
        expect(w.steps[0].name).toBe("implement");
    });

    test("parses workflow without transitions", () => {
        const text = `name: spike
description: Implement only.
steps:
  - name: implement
    agent_executor: claude-code
    prompt_template: implement-container
    success_criteria: status_file_ok
    outputs_to_next_step: []
    retry_policy:
      max_strikes: 1
      max_transient_retries: 0
`;
        const w = parseWorkflowYaml(text);
        expect(w.transitions).toBeUndefined();
    });

    test("rejects unknown canonical status in transitions", () => {
        const text = `name: x
description: y
transitions:
  pending:
    - in_progress
steps:
  - name: s
    agent_executor: c
    prompt_template: p
    success_criteria: status_file_ok
    outputs_to_next_step: []
    retry_policy:
      max_strikes: 1
      max_transient_retries: 0
`;
        expect(() => parseWorkflowYaml(text)).toThrow(/canonical status/);
    });
});
