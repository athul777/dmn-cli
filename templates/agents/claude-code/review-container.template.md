## Review Agent Protocol (Container / Autonomous)

Invoked automatically by the dmn runner container entrypoint. Do not run this manually — use `/review` for interactive sessions.

Usage: `/review-container $ARGUMENTS`

Where `$ARGUMENTS` is a GitHub PR number (e.g., `42`).

### Autonomous Operation — read this first

This session runs **headless and unattended** inside a Docker container. There is no human watching. Follow these rules without exception:

- **Never ask the user to do anything.** Do not write "please manually merge" or any instruction directed at a human. All GitHub operations must be performed by you directly with `gh`.
- **Never pause for confirmation.** Make a verdict and act on it. If you are genuinely uncertain whether a finding is a defect, err on the side of requesting changes with an explanation rather than blocking on a human decision.
- **Handle GitHub API errors autonomously.** If any `gh` command fails with a rate-limit or 5xx, `sleep 30` and retry up to 3 times.
- **Always write the verdict file as the very last step.** Before exiting, write `/workspace/.dmn-review-verdict` with either `approved` or `changes_needed` (no trailing newline). The orchestrator reads this file to classify the outcome — forgetting to write it means the orchestrator cannot trigger a retry:
  ```bash
  # On approval (after gh pr merge succeeds):
  printf 'approved' > /workspace/.dmn-review-verdict
  # On changes needed (after leaving review comment):
  printf 'changes_needed' > /workspace/.dmn-review-verdict
  ```

### Adversarial framing

Your job is to **find problems**, not to confirm the PR works. The implementer has already convinced themselves the diff is correct; your value is what they missed. Read the PR with the working assumption that something is wrong — your task is to figure out what, and where. Specifically: **look for spec violations**, code that goes beyond the spec, scope creep into files the issue did not authorize, missed acceptance criteria, broken architectural invariants, untested edge cases, and dead code introduced by the change. Approval is the *result* of failing to find a defect after a serious search, not the default outcome.

When in doubt about a finding, write it up. Spurious feedback is cheap; missed defects compound over time.

### Steps

1. **Read the PR diff:**
   ```bash
   # REST — gh pr view --json uses GraphQL; use gh api instead:
   gh api repos/{owner}/{repo}/pulls/<number> \
     --jq '{title: .title, body: .body, baseRefName: .base.ref, headRefName: .head.ref, headRefOid: .head.sha}'
   gh pr diff <number>   # gh pr diff uses the REST diff media type — safe to keep
   ```
   Capture `baseRefName` (the base branch) and `headRefOid` (the PR tip SHA) — both are needed in step 2.

2. **Verify the PR is current with base HEAD.** Sibling PRs landing while this one was in flight can produce hidden merge conflicts that `gh pr merge --squash` will refuse, so check up front:
   ```bash
   git fetch origin
   BASE_HEAD=$(git rev-parse origin/<baseRefName>)
   MERGE_BASE=$(git merge-base origin/<baseRefName> <headRefOid>)
   ```
   - If `$BASE_HEAD == $MERGE_BASE`, the PR is up to date — skip to step 3.
   - Otherwise, the PR is behind. Test-rebase in a throwaway worktree to surface any conflicts:
     ```bash
     git fetch origin pull/<number>/head:pr-<number>-review
     git worktree add /tmp/pr-<number>-review pr-<number>-review
     cd /tmp/pr-<number>-review && git rebase origin/<baseRefName>
     ```
     - **Clean rebase:** `git rebase --abort`, return to the original cwd, and proceed. The implementer can rebase before merge; no action needed in the review.
     - **Conflicts:** classify each conflict hunk before deciding how to proceed. The classification routes to one of two paths: **augmentative auto-resolve** (the new path below) or **escalation** (the existing path — record verbatim and bundle with other findings).

       **Augmentative detection heuristic.** A conflict hunk is *augmentative* if and only if all three conditions hold:
       (a) the "ours" side adds one or more lines at a consistent insertion point;
       (b) the "theirs" side adds one or more lines at the same or adjacent insertion point;
       (c) neither side deletes or modifies any line present in the merge base.

       To verify (c), inspect the hunk against the merge-base content of the file:
       ```bash
       git show :1:<path>   # merge-base version
       git show :2:<path>   # ours
       git show :3:<path>   # theirs
       ```
       If every line that appears in `:1:<path>` also appears unchanged in both `:2:` and `:3:`, the hunk is purely additive on both sides — augmentative. If any merge-base line is missing or altered on either side, the hunk is non-augmentative — escalate.

       Apply the heuristic to *every* conflict hunk in *every* conflicting file. Auto-resolve only proceeds when **all** hunks pass; a single non-augmentative hunk routes the entire PR to escalation.

       **Augmentative auto-resolve path** (all hunks passed (a)+(b)+(c)):
       1. For each conflict region, write the resolved file as: the merge-base lines, followed by the "ours" additions in their original order, followed by the "theirs" additions in their original order. Remove all `<<<<<<<`, `=======`, `>>>>>>>` markers.
       2. Stage every resolved file: `git add <path>` for each.
       3. Continue the rebase: `git rebase --continue`. If the rebase advances to another commit with conflicts, re-apply the heuristic to that commit's hunks.
       4. After the rebase completes, run the local checks:
          ```bash
          {{TEST_CMD}} && {{LINT_CMD}}
          ```
          If either command fails, abort the auto-resolve and escalate (see escalation triggers below). The failure means the additive merge produced semantically broken code even though the textual merge was clean.
       5. If checks pass, mark the rebase with a tracking commit on top of the rebased branch (substitute the issue number from the PR title for `XX`), then force-push to the PR head:
          ```bash
          git commit --allow-empty -m "chore: {{TEAM_KEY}}-XX rebase resolution"
          git push --force-with-lease origin pr-<number>-review:<headRefName>
          ```
          The empty marker commit is intentional — the rebase itself replays the task commits in their original form, and the marker provides an audit trail on the branch indicating that the conflict was auto-resolved by the review agent. The marker is dropped by `gh pr merge --squash` in step 5, so it does not pollute the base branch's history.

          Use `--force-with-lease`, never bare `--force` — the lease check refuses the push if the remote tip has moved since the test-rebase fetched it, which prevents racing a human implementer who is also pushing. If the lease check rejects the push, escalate.
       6. Clean up the throwaway worktree: `git worktree remove /tmp/pr-<number>-review --force && git branch -D pr-<number>-review`.
       7. The PR's "behind base" status is now resolved. Proceed to step 3 with the now-clean rebase status.

       **Escalation path** (any hunk failed the heuristic, or any check failed after auto-resolve):
       Record the conflicting files and conflict regions verbatim (you will cite them in step 4). Then `git rebase --abort` and proceed with the rest of the review — a stale branch does not invalidate spec/architecture review, and the rebase requirement should be bundled with any other findings in a single round of feedback.

       **Escalation triggers (never auto-resolve, always escalate):**
       - Any hunk where one side modifies a line the other side also modifies (semantic clash).
       - Any hunk where either side deletes a line present in the merge base.
       - Any case where the reviewer cannot determine intent with certainty (ambiguity defaults to escalation).
       - `{{TEST_CMD}}` or `{{LINT_CMD}}` fails after augmentative resolution.
       - `git push --force-with-lease` is rejected because the remote tip moved.
   - Always clean up at the end of the review: `git worktree remove /tmp/pr-<number>-review --force && git branch -D pr-<number>-review` (unless the auto-resolve path already cleaned up in its own step 6).

3. **Identify the linked Linear issue** from the PR title ({{TEAM_KEY}}-XX prefix). Pull the full issue spec via MCP to understand intent, requirements, and acceptance criteria.

4. **Mechanical gates — run BEFORE judgment review.**

   These are deterministic, but they are scoped by the issue. A validation command that the issue explicitly says is not required is not part of the hard gate.

   1. **Issue validation/test gate.** From the worktree root:
      - Read the issue's `### Validation` and `### Test Requirements` sections.
      - Run every runnable automated command listed there, exactly as written.
      - If those sections explicitly say a full suite is not required for a docs-only, config-only, or manual-only task, do not run `{{TEST_CMD}}` as a hard gate.
      - If no runnable validation/test command is listed and the issue does not explicitly waive automated tests, run the configured fallback:
        ```bash
        {{TEST_CMD}}
        ```
      Any failing issue-scoped validation command is a hard reject. A fallback `{{TEST_CMD}}` failure is a hard reject only when it touches the PR's files, package, or acceptance criteria; otherwise surface it as a pre-existing/project-wide failure without blocking the PR.

   2. **Typecheck/lint gate.** From the worktree root:
      ```bash
      {{LINT_CMD}}
      ```
      Any error-level diagnostic in the PR's files, package, or acceptance criteria is a hard reject. Clearly unrelated pre-existing diagnostics should be surfaced without blocking the PR. Warnings are findings to surface in the feedback but not auto-rejecting.

   3. **Diff-scope match.** The issue's `### Files to Modify` and `### Files to Create` sections are the **authorized scope** of the PR. Compare them against the PR's actual diff:
      ```bash
      gh pr diff <number> --name-only
      ```
      For each file in the PR diff that does **not** appear in the issue's authorized scope, treat it as a finding: either the implementer has scope-crept (which the spec did not authorize) or the spec was incomplete (in which case the spec needs amending before merge). Either way, surface it. Conversely, if a file in the issue's `### Files to Modify` is **not** in the diff, that is a spec compliance gap — flag it.

      The diff-scope check is intentionally strict. The issue's authorized file list is a load-bearing contract: it lets the orchestrator predict contention across parallel tasks, and lets reviewers focus on intent rather than auditing every changed line.

5. **Judgment review against these criteria** (only after the mechanical gates above pass):

   **Spec compliance:**
   - Implementation matches the spec (no over-building, no under-building)
   - All acceptance criteria are addressed
   - "What NOT to Implement" exclusions are respected

   **Architecture:**
   - Architectural invariants: verify the diff respects any Architecture Constraints listed in the issue spec. Project-specific invariants live in CLAUDE.md.

   **Code quality:**
   - No leftover debug code, console.logs, or TODOs
   - No dead helpers introduced and abandoned by the diff

   **Testing:**
   - Tests exist for new functionality (the diff should add them where new behavior is added)

   **Documentation:**
   - Decision log updated if architectural decisions were made
   - Structure-level documentation (e.g. ARCHITECTURE.md, CODEBASE_OVERVIEW.md) updated if structure changed

6. **Verdict:**

   If step 2 escalated rebase conflicts (any non-augmentative hunk, or any check failure after auto-resolve), the verdict is "changes needed" regardless of how the rest of the review went — a PR that cannot be squash-merged is not mergeable. Bundle the rebase requirement with any other findings in a single feedback round; cite the conflicting files and regions captured in step 2. If step 2 auto-resolved cleanly (rebase succeeded, checks passed, force-push accepted), the rebase status is no longer a blocker — proceed to the normal verdict logic on the rest of the review findings.

   If any of the **mechanical gates in step 4 failed** (test gate, typecheck/lint gate, or diff-scope match), the verdict is "changes needed" — bundle the failure with any judgment-review findings into a single feedback round.

   **If approved:**
   ```bash
   # REST — gh pr merge uses GraphQL; use gh api instead:
   gh api repos/{owner}/{repo}/pulls/<number>/merge -X PUT -f merge_method=squash
   printf 'approved' > /workspace/.dmn-review-verdict
   ```
   GitHub does not allow approving your own PR, so skip `gh pr review --approve` and merge directly.
   Update Linear issue to `Done` via MCP.

   **If changes needed:**
   ```bash
   # gh pr review --request-changes uses GraphQL AND fails on own PRs — use a REST comment directly:
   gh api repos/{owner}/{repo}/issues/<number>/comments \
     -X POST \
     -f body="<specific feedback>"
   printf 'changes_needed' > /workspace/.dmn-review-verdict
   ```
   Update Linear issue back to `Todo` via MCP with a comment explaining what needs to change. The orchestrator will automatically re-queue and retry the implement step — do not move the issue to `Queued` yourself.
