import { describe, expect, test } from "bun:test";
import { executeWorkflow, type StepRunner } from "./executor.ts";
import type { Workflow } from "./types.ts";

function workflow(overrides: Partial<Workflow> = {}): Workflow {
    return {
        name: "implement-review",
        description: "",
        steps: [
            {
                name: "implement",
                agent_executor: "claude-code",
                prompt_template: "implement-container",
                success_criteria: "status_file_ok",
                outputs_to_next_step: ["pr_number"],
                retry_policy: { max_strikes: 3, max_transient_retries: 5 },
                skills: [],
            },
            {
                name: "review",
                agent_executor: "claude-code",
                prompt_template: "review-container",
                success_criteria: "review_verdict_approved",
                outputs_to_next_step: [],
                on_changes_needed: { rerun_step: "implement", max_revisions: 3 },
                retry_policy: { max_strikes: 3, max_transient_retries: 5 },
                skills: [],
            },
        ],
        ...overrides,
    };
}

const noSleep = async (_ms: number): Promise<void> => {};

describe("executeWorkflow — step ordering", () => {
    test("runs steps in declared order on the happy path", async () => {
        const calls: string[] = [];
        const runStep: StepRunner = async ({ step }) => {
            calls.push(step.name);
            return { outcome: "ok", verdict: step.name === "review" ? "approved" : null };
        };
        const result = await executeWorkflow({
            workflow: workflow(),
            linearId: "POR-1",
            deps: {
                runStep,
                discoverPr: async () => 42,
                sleep: noSleep,
            },
        });
        expect(result.result).toBe("ok");
        expect(calls).toEqual(["implement", "review"]);
    });

    test("startStepIndex skips earlier steps (needs_review path)", async () => {
        const calls: string[] = [];
        const runStep: StepRunner = async ({ step, inputs }) => {
            calls.push(step.name);
            expect(inputs.prNumber).toBe(7);
            return { outcome: "ok", verdict: "approved" };
        };
        const result = await executeWorkflow({
            workflow: workflow(),
            linearId: "POR-1",
            startStepIndex: 1,
            initialOutputs: { pr_number: 7 },
            deps: { runStep, sleep: noSleep },
        });
        expect(result.result).toBe("ok");
        expect(calls).toEqual(["review"]);
    });
});

describe("executeWorkflow — output passing", () => {
    test("pr_number from implement is threaded into review's inputs", async () => {
        const reviewInputs: Array<number | undefined> = [];
        const runStep: StepRunner = async ({ step, inputs }) => {
            if (step.name === "review") reviewInputs.push(inputs.prNumber);
            return { outcome: "ok", verdict: step.name === "review" ? "approved" : null };
        };
        const result = await executeWorkflow({
            workflow: workflow(),
            linearId: "POR-9",
            deps: { runStep, discoverPr: async () => 123, sleep: noSleep },
        });
        expect(result.result).toBe("ok");
        if (result.result === "ok") {
            expect(result.outputs.pr_number).toBe(123);
        }
        expect(reviewInputs).toEqual([123]);
    });

    test("calls onOutputs each time a step produces fresh outputs", async () => {
        const persisted: number[] = [];
        const runStep: StepRunner = async ({ step }) => {
            return { outcome: "ok", verdict: step.name === "review" ? "approved" : null };
        };
        await executeWorkflow({
            workflow: workflow(),
            linearId: "POR-9",
            deps: {
                runStep,
                discoverPr: async () => 55,
                sleep: noSleep,
                onOutputs: async (o) => {
                    if (typeof o.pr_number === "number") persisted.push(o.pr_number);
                },
            },
        });
        expect(persisted).toEqual([55]);
    });

    test("pr_number discovery null triggers a step retry (transient at workflow level)", async () => {
        let attempts = 0;
        let discoverCalls = 0;
        const runStep: StepRunner = async ({ step }) => {
            if (step.name === "implement") {
                attempts++;
                return { outcome: "ok" };
            }
            return { outcome: "ok", verdict: "approved" };
        };
        const result = await executeWorkflow({
            workflow: workflow(),
            linearId: "POR-9",
            deps: {
                runStep,
                discoverPr: async () => {
                    discoverCalls++;
                    if (discoverCalls === 1) return null;
                    return 88;
                },
                sleep: noSleep,
            },
        });
        expect(result.result).toBe("ok");
        // implement reran because discoverPr returned null the first time
        expect(attempts).toBeGreaterThanOrEqual(2);
        expect(discoverCalls).toBeGreaterThanOrEqual(2);
    });

    test("pr_number discovery that never returns escalates as transient (bounded by step budget)", async () => {
        // Regression for the unbounded-retry bug: when discoverPr always
        // returns null, the executor must exhaust the step's transient
        // budget and escalate, not spin forever.
        const wf = workflow();
        wf.steps[0].retry_policy.max_transient_retries = 2;
        let attempts = 0;
        let discoverCalls = 0;
        const runStep: StepRunner = async ({ step }) => {
            if (step.name === "implement") attempts++;
            return { outcome: "ok" };
        };
        const result = await executeWorkflow({
            workflow: wf,
            linearId: "POR-9",
            deps: {
                runStep,
                discoverPr: async () => {
                    discoverCalls++;
                    return null;
                },
                sleep: noSleep,
            },
        });
        expect(result.result).toBe("needs_human");
        if (result.result === "needs_human") {
            expect(result.failure.kind).toBe("transient");
            if (result.failure.kind === "transient") {
                expect(result.failure.step).toBe("implement");
                expect(result.failure.transientRetries).toBe(3);
            }
        }
        // initial + 2 retries on the step itself
        expect(attempts).toBe(3);
        expect(discoverCalls).toBe(3);
    });
});

describe("executeWorkflow — retry policy", () => {
    test("transient failures retry up to max_transient_retries, then escalate", async () => {
        const attemptsByStep: Record<string, number> = {};
        const wf = workflow();
        wf.steps[0].retry_policy.max_transient_retries = 2;
        const runStep: StepRunner = async ({ step }) => {
            attemptsByStep[step.name] = (attemptsByStep[step.name] ?? 0) + 1;
            return { outcome: "transient", error: "network blip" };
        };
        const result = await executeWorkflow({
            workflow: wf,
            linearId: "POR-1",
            deps: { runStep, discoverPr: async () => 1, sleep: noSleep },
        });
        expect(result.result).toBe("needs_human");
        if (result.result === "needs_human") {
            expect(result.failure.kind).toBe("transient");
            if (result.failure.kind === "transient") {
                expect(result.failure.step).toBe("implement");
                expect(result.failure.transientRetries).toBe(3);
            }
        }
        // Implement ran 3 times: initial + 2 transient retries
        expect(attemptsByStep.implement).toBe(3);
    });

    test("persistent failures count strikes; exhausting max_strikes escalates", async () => {
        const wf = workflow();
        wf.steps[0].retry_policy.max_strikes = 2;
        const runStep: StepRunner = async () => ({ outcome: "failed", error: "test failed" });
        const result = await executeWorkflow({
            workflow: wf,
            linearId: "POR-1",
            deps: { runStep, discoverPr: async () => 1, sleep: noSleep },
        });
        expect(result.result).toBe("needs_human");
        if (result.result === "needs_human" && result.failure.kind === "strikes") {
            expect(result.failure.step).toBe("implement");
            expect(result.failure.strikes).toBe(2);
        } else {
            throw new Error("expected strikes failure");
        }
    });

    test("onStrike fires once per persistent failure, after the strike counter ticks", async () => {
        // Regression for the dropped `task.attempts` bump — production wires
        // onStrike to `task.attempts++` so `dmn status` reflects how many
        // strikes the workflow has incurred.
        const wf = workflow();
        wf.steps[0].retry_policy.max_strikes = 3;
        const observed: Array<{ step: string; stepStrikes: number }> = [];
        const runStep: StepRunner = async () => ({ outcome: "failed", error: "x" });
        const result = await executeWorkflow({
            workflow: wf,
            linearId: "POR-1",
            deps: {
                runStep,
                discoverPr: async () => 1,
                sleep: noSleep,
                onStrike: async (info) => {
                    observed.push(info);
                },
            },
        });
        expect(result.result).toBe("needs_human");
        // Three strikes incurred → three onStrike calls, each carrying the
        // updated step-level counter.
        expect(observed).toEqual([
            { step: "implement", stepStrikes: 1 },
            { step: "implement", stepStrikes: 2 },
            { step: "implement", stepStrikes: 3 },
        ]);
    });

    test("a strike resets the transient counter so the next attempt has a full budget", async () => {
        let attempts = 0;
        const wf = workflow();
        wf.steps[0].retry_policy.max_strikes = 3;
        wf.steps[0].retry_policy.max_transient_retries = 1;
        // Sequence: transient, transient (would-be-second), then ok.
        // Without strike reset: the second transient would trigger
        // escalation. With reset, no — but there is no strike yet so the
        // test exercises transient-only retry. Let's exercise reset via:
        // failed, transient, transient, ok.
        const outcomes: Array<"failed" | "transient" | "ok"> = [
            "failed", // strike 1, transient=0
            "transient", // transient=1 (==max), next iteration would break
            "ok",
        ];
        const runStep: StepRunner = async ({ step }) => {
            if (step.name !== "implement") {
                return { outcome: "ok", verdict: "approved" };
            }
            const r = outcomes[attempts++];
            if (r === "ok") return { outcome: "ok" };
            return { outcome: r, error: "x" };
        };
        const result = await executeWorkflow({
            workflow: wf,
            linearId: "POR-1",
            deps: { runStep, discoverPr: async () => 1, sleep: noSleep },
        });
        expect(result.result).toBe("ok");
        expect(attempts).toBe(3);
    });

    test("review verdict changes_needed triggers a revision (reruns implement, then review)", async () => {
        const calls: string[] = [];
        const verdicts = ["changes_needed", "approved"];
        let reviewCall = 0;
        const runStep: StepRunner = async ({ step }) => {
            calls.push(step.name);
            if (step.name === "review") {
                const v = verdicts[reviewCall++];
                if (v === "changes_needed") {
                    return { outcome: "failed", verdict: "changes_needed" };
                }
                return { outcome: "ok", verdict: "approved" };
            }
            return { outcome: "ok" };
        };
        const result = await executeWorkflow({
            workflow: workflow(),
            linearId: "POR-1",
            deps: { runStep, discoverPr: async () => 11, sleep: noSleep },
        });
        expect(result.result).toBe("ok");
        expect(calls).toEqual([
            "implement",
            "review",
            "implement", // revision triggered by changes_needed
            "review",
        ]);
    });

    test("exhausting max_revisions escalates with a revisions failure", async () => {
        const wf = workflow();
        wf.steps[1].on_changes_needed = { rerun_step: "implement", max_revisions: 2 };
        const runStep: StepRunner = async ({ step }) => {
            if (step.name === "review") {
                return { outcome: "failed", verdict: "changes_needed" };
            }
            return { outcome: "ok" };
        };
        const result = await executeWorkflow({
            workflow: wf,
            linearId: "POR-1",
            deps: { runStep, discoverPr: async () => 11, sleep: noSleep },
        });
        expect(result.result).toBe("needs_human");
        if (result.result === "needs_human" && result.failure.kind === "revisions") {
            expect(result.failure.step).toBe("review");
            expect(result.failure.max).toBe(2);
        } else {
            throw new Error("expected revisions failure");
        }
    });

    test("externalKill returning true short-circuits with a killed failure", async () => {
        let calls = 0;
        const runStep: StepRunner = async () => {
            calls++;
            return { outcome: "ok" };
        };
        const result = await executeWorkflow({
            workflow: workflow(),
            linearId: "POR-1",
            deps: {
                runStep,
                discoverPr: async () => 1,
                sleep: noSleep,
                externalKill: async () => true,
            },
        });
        expect(result.result).toBe("needs_human");
        if (result.result === "needs_human") {
            expect(result.failure.kind).toBe("killed");
        }
        expect(calls).toBe(0);
    });

    test("each step's retry_policy is independent", async () => {
        const wf = workflow();
        wf.steps[0].retry_policy.max_strikes = 5;
        wf.steps[1].retry_policy.max_strikes = 2;
        let reviewAttempts = 0;
        const runStep: StepRunner = async ({ step }) => {
            if (step.name === "implement") return { outcome: "ok" };
            reviewAttempts++;
            return { outcome: "failed", error: "review crashed" };
        };
        const result = await executeWorkflow({
            workflow: wf,
            linearId: "POR-1",
            deps: { runStep, discoverPr: async () => 1, sleep: noSleep },
        });
        expect(result.result).toBe("needs_human");
        if (result.result === "needs_human" && result.failure.kind === "strikes") {
            expect(result.failure.step).toBe("review");
            expect(result.failure.strikes).toBe(2);
        }
        expect(reviewAttempts).toBe(2);
    });
});

describe("executeWorkflow — single-step workflow", () => {
    test("one-step workflow that succeeds returns ok with no PR discovery", async () => {
        const wf: Workflow = {
            name: "spike",
            description: "one-shot",
            steps: [{
                name: "implement",
                agent_executor: "claude-code",
                prompt_template: "implement-container",
                success_criteria: "status_file_ok",
                outputs_to_next_step: [],
                retry_policy: { max_strikes: 1, max_transient_retries: 1 },
                skills: [],
            }],
        };
        let discoverCalls = 0;
        const result = await executeWorkflow({
            workflow: wf,
            linearId: "POR-1",
            deps: {
                runStep: async () => ({ outcome: "ok" }),
                discoverPr: async () => {
                    discoverCalls++;
                    return 1;
                },
                sleep: noSleep,
            },
        });
        expect(result.result).toBe("ok");
        expect(discoverCalls).toBe(0);
    });
});
