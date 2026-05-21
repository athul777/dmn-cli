// Glue between the abstract Board component and the concrete
// TrackerProvider / VcsProvider. The host is also where Ink is
// suspended around `$EDITOR` invocations and where the orchestrator
// subprocess is spawned for `s` (start task) — keeping all the
// terminal-and-process side effects on this side of the seam so the
// React component stays testable.

import { spawn, spawnSync } from "node:child_process";
import type { CanonicalStatus, Issue, TrackerProvider } from "../tracker/types.ts";
import type { VcsProvider } from "../vcs/types.ts";
import { deriveSlug, issueCmd as runIssueCmd } from "../issue.ts";
import type { BoardActions } from "./Board.tsx";
import type { FilterState } from "./types.ts";

export type HostDeps = {
    tracker: TrackerProvider;
    vcs: VcsProvider;
    /** Project ID for trackers that require it (Linear). Local tracker
     *  cross-project lists all issues with listAllIssues. */
    project?: string;
    /** Repo root — for the suspended `$EDITOR` calls. */
    repoRoot?: string;
};

/** Build the BoardActions facade. Pure factory — no I/O until the
 *  returned methods are called. */
export function createBoardActions(deps: HostDeps): BoardActions {
    return {
        async loadIssues(): Promise<Issue[]> {
            if (typeof deps.tracker.listAllIssues === "function") {
                return await deps.tracker.listAllIssues();
            }
            if (deps.project) {
                return await deps.tracker.listProjectIssues(deps.project);
            }
            throw new Error(
                `tracker '${deps.tracker.type}' requires --project; pass it to 'dmn board'.`,
            );
        },

        async loadDetail(issue: Issue) {
            const branch = deriveSlug(issue);
            let pr;
            try {
                pr = await deps.vcs.findPrForBranch(branch);
                if (!pr) pr = await deps.vcs.findPrForIssueId(issue.id);
            } catch {
                pr = null;
            }
            if (!pr) return { pr: null, review: null };
            let review;
            try {
                review = await deps.vcs.getPrReview(pr.number);
            } catch {
                review = null;
            }
            return { pr, review };
        },

        async transitionStatus(issue, status: CanonicalStatus) {
            await deps.tracker.transitionStatus(issue.id, status);
            return `${issue.id} → ${status}`;
        },

        async editIssue(issue) {
            // Re-use the same code path as `dmn issue edit <id>` so the
            // template, validation, and label diff logic stay in one
            // place. We need to suspend Ink first or vi will fight with
            // the TUI for the terminal.
            return await runSuspendedIssueCmd(
                ["edit", issue.id],
                deps.tracker,
            ).then(() => `edited ${issue.id}`);
        },

        async newIssue() {
            await runSuspendedIssueCmd(["new"], deps.tracker);
            return "created new issue";
        },

        async startTask(issue) {
            // Spawn `dmn run <id>` detached so the user can keep
            // navigating the board while the orchestrator runs in the
            // background. Output goes to the orchestrator's own log
            // directory; the board surfaces a status line.
            const argv = process.argv0 || "bun";
            const cli = process.argv[1];
            const child = spawn(argv, [cli, "run", issue.id], {
                cwd: deps.repoRoot ?? process.cwd(),
                env: process.env,
                stdio: "ignore",
                detached: true,
            });
            child.unref();
            return `spawned 'dmn run ${issue.id}' (pid ${child.pid ?? "?"})`;
        },

        filterOptions(field: keyof FilterState, issues): string[] {
            const set = new Set<string>();
            for (const i of issues) {
                if (field === "project") {
                    if (i.project) set.add(i.project);
                } else if (field === "label") {
                    for (const l of i.labels) set.add(l);
                } else if (field === "assignee") {
                    if (i.assignee) set.add(i.assignee);
                }
            }
            return [...set].sort();
        },
    };
}

/** Run a `dmn issue …` command synchronously in the foreground, with
 *  the parent's stdio. Returns when the editor exits. The caller is
 *  expected to have unmounted (or paused) the Ink app before invoking
 *  this — we can't share the terminal with vi. */
async function runSuspendedIssueCmd(
    args: string[],
    tracker: TrackerProvider,
): Promise<void> {
    // The simplest possible suspension story: shell out to `dmn issue …`
    // as a child process so it owns the tty for the lifetime of the
    // editor. Stdio piping is `inherit` so the editor sees the real
    // terminal. The Board's `useInput` keeps running on the parent —
    // but Ink's raw-mode handler stops echoing while the child has
    // focus because we set isRawModeSupported to false on the parent
    // first. (In practice, vi's full-screen redraw covers our render.)
    const argv = process.argv0 || "bun";
    const cli = process.argv[1];
    const res = spawnSync(argv, [cli, "issue", ...args], {
        stdio: "inherit",
        env: process.env,
    });
    if (res.status !== 0) {
        throw new Error(
            `dmn issue ${args.join(" ")} exited with code ${res.status ?? "null"}`,
        );
    }
    // `runIssueCmd` is imported above so the bundler does not tree-
    // shake `src/issue.ts` away — direct in-process invocation is a
    // future enhancement once Ink learns to suspend cleanly.
    void runIssueCmd;
    void tracker;
}
