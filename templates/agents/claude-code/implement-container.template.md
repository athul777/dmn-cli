## Implementation Agent Protocol (Container / Autonomous)

Invoked automatically by the dmn runner container entrypoint. Do not run this manually — use `/implement` for interactive sessions.

Usage: `/implement-container $ARGUMENTS`

Where `$ARGUMENTS` is a Linear issue identifier (e.g., `{{TEAM_KEY}}-67`).

### Autonomous Operation — read this first

This session runs **headless and unattended** inside a Docker container. There is no human watching. Follow these rules without exception:

- **Never ask the user to do anything.** Do not write "please manually merge", "you'll need to run", or any instruction directed at a human. If you need a GitHub operation, do it yourself with `gh`.
- **Never pause for confirmation.** Make the best decision you can with the information available and proceed. If you are uncertain between two approaches, pick the safer one and document your choice in the PR description.
- **Handle GitHub API errors autonomously.** If any `gh` command fails with a rate-limit error or a 5xx, run `sleep 30` and retry up to 3 times before giving up. Never surface a rate-limit as a blocker to the user.
- **Check for a prior attempt.** All `gh pr list/view/create/close` subcommands use GraphQL and share the tighter GraphQL rate-limit pool — use REST equivalents instead. Run:
  ```bash
  CURRENT_BRANCH=$(git branch --show-current 2>/dev/null || echo "")
  # Probe 1: open PRs on the current branch (REST, not GraphQL)
  gh api "repos/{owner}/{repo}/pulls?head={owner}:${CURRENT_BRANCH}&state=open" \
    --jq '.[0] | select(.) | {number: .number, title: .title, headRefName: .head.ref}'
  # Probe 2: if probe 1 returns nothing, search by Linear ID via REST search API
  gh api "search/issues?q=repo:{owner}/{repo}+is:pr+is:open+${LINEAR_ID}&per_page=1" \
    --jq '.items[0] | select(.) | {number: .number, title: .title, headRefName: ""}'
  ```
  Three cases:

  **Case 1 — Open PR on the current branch** (`headRefName` matches `CURRENT_BRANCH`): You are in a **revision cycle** — the orchestrator re-ran implement on the existing worktree after review requested changes. Read the feedback and address it:
  ```bash
  # REST: get issue comments (regular PR comments and review feedback)
  gh api repos/{owner}/{repo}/issues/<number>/comments --jq '[.[].body] | join("\n---\n")'
  gh api repos/{owner}/{repo}/pulls/<number>/reviews --jq '[.[] | select(.body != "") | .body] | join("\n---\n")'
  ```
  Make targeted fixes, commit on top of existing commits, and `git push` to update the open PR. Do **not** close the PR or create a new one.

  **Case 2 — Open PR on a different branch**: A stale prior attempt was rejected. Close it, read the feedback, and proceed fresh on the current branch:
  ```bash
  # REST: read feedback first
  gh api repos/{owner}/{repo}/issues/<number>/comments --jq '[.[].body] | join("\n---\n")'
  gh api repos/{owner}/{repo}/pulls/<number>/reviews --jq '[.[] | select(.body != "") | .body] | join("\n---\n")'
  # REST: close the stale PR
  gh api -X PATCH repos/{owner}/{repo}/pulls/<number> -f state=closed
  ```

  **Case 3 — No open PR**: Fresh implementation. Proceed normally.
- **Never stop mid-task.** If you hit an unexpected error (test failure, build error, API error), diagnose it and fix it. Only give up if you have genuinely exhausted all recovery options — in that case, push whatever you have, open a draft PR with a description of what went wrong, and update the Linear issue to `In Review` so the review agent can surface the failure.

### Steps

1. **Fetch issue** — Pull the full issue from Linear via MCP using the provided identifier.

2. **Parse Agent Context** — Extract the Agent Context section from the issue description. Identify:
   - Key Files to Read First
   - Files to Modify
   - Files to Create
   - Architecture Constraints
   - What NOT to Implement
   - Test Requirements
   - Prerequisites (verify these are merged)
   - Branching Instructions (if present — may override default {{BASE_BRANCH_DESC}})

3. **Follow the agent execution protocol from CLAUDE.md exactly:**
   - FETCH origin (`git fetch origin`) — do **not** `git rebase` from the primary checkout. The primary may be on a different branch, and rebasing it would silently rewrite that branch's history and break in-flight worktrees.
   - BRANCH via worktree using the issue slug; the worktree-add starts the new branch from `origin/{{BASE_BRANCH_NAME}}` tip, so the new branch is current with origin without any rebase from the primary checkout.
   - ORIENT by reading all files listed in Key Files to Read First
   - IMPLEMENT per the Requirements and Acceptance Criteria — do not over-build, do not under-build
   - TEST by running the specific test files called out in Test Requirements
   - DOCS — update decision log / architecture docs if needed (same commit as code)
   - COMMIT — `{{COMMIT_FORMAT}}` (one-line subject, no body, no Co-Authored-By)
   - PUSH — `git push -u origin <issue-slug>`
   - PR — use the REST endpoint (not `gh pr create`, which uses GraphQL):
     ```bash
     gh api repos/{owner}/{repo}/pulls \
       -X POST \
       -f title="{{PR_TITLE_FORMAT}}" \
       -f head="<issue-slug>" \
       -f base="{{BASE_BRANCH_NAME}}" \
       -f body="{{PR_BODY_PREFIX}}

     ## Summary
     <1-3 bullet points>

     ## Test plan
     <checklist>"
     ```
     (Use `--base <branch>` per Branching Instructions if different from default; omit "Generated with Claude Code")
   - STATUS — Update Linear issue to `In Review` via MCP

4. **Respect exclusions** — If the issue has a "What NOT to Implement" section, do not build those features regardless of how related they seem.

5. **Respect constraints** — Follow all Architecture Constraints listed in the issue and all Key Constraints from CLAUDE.md.

<!-- BEGIN BROWSER_VERIFICATION -->
### Browser verification (mandatory for UI-touching tasks)

This step is **required** if the task modifies any of these paths:

{{BROWSER_VERIFICATION_TRIGGER_GLOBS}}

If none of these paths are touched, skip this section entirely.

The goal is sanity-checking — proving the feature you implemented loads, behaves correctly on the happy path, and does not throw console errors. It is **not** a regression test for the rest of the app; cross-cutting regressions are the developer's job to catch via project-specific review tooling.

After the implementation is complete and `{{TEST_CMD}}` passes, before opening the PR:

1. **Confirm the dev server is healthy.** The autonomous-run entrypoint already started the dev server on `{{DEV_SERVER_URL}}` and waited for it to respond. Verify with:
   ```bash
   curl -sf {{DEV_SERVER_URL}} > /dev/null && echo OK
   ```
   If the curl fails, abort browser verification and report the error in the PR description — the dev server crashed or never came up, which is itself a regression worth surfacing.

2. **Open a browser via the Playwright MCP server.** The container scopes a `playwright` MCP server in `/etc/dmn-runner/mcp-config.json`. Use the MCP tools to drive a Chromium instance against `{{DEV_SERVER_URL}}`. Reset client-side storage (e.g. IndexedDB, localStorage) before exercising the feature so each verification starts from a clean state.

3. **Capture console errors throughout.** Subscribe to console events at the start of the session and keep a running buffer. Any `error`-level entry from your changes (filter out unrelated noise like Vite HMR pings) is a defect.

4. **Exercise the happy path of the changed feature.** Walk through whatever the acceptance criteria describe — open a route, click a button, type into an input, drag a card. Use the most direct path to the assertion the criteria make. You do not need to test edge cases here; unit/integration tests cover those.

5. **Verify behavior matches acceptance criteria.** Read each `- [ ]` line in the issue's Acceptance Criteria. For each one that involves user-visible behavior, confirm what you see matches the description.

6. **Take a screenshot, attach to the PR description.** Save the screenshot under any path the orchestrator can later upload (e.g., `/tmp/<task-id>-screenshot.png`) and reference it in the PR body. Inline image attachment via `gh pr edit` is acceptable.

7. **If anything failed in steps 3–5, fix and re-verify.** Console errors, behavioral mismatches, or hard crashes are all blockers — do not open the PR until the rudimentary check is clean.

This block is sanity-checking only. It catches: pages that crash, console errors from your changes, obvious behavioral regressions in the feature you just built. It does **not** catch: regressions in features outside your scope.
<!-- END BROWSER_VERIFICATION -->
