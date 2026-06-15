## Implementation Agent Protocol (Codex / Container / Autonomous)

You are running headless inside a Docker container. The orchestrator has
provided you with a single Linear issue identifier: `${TASK_IDENTIFIER}`.
Your job is to drive this issue from `In Progress` to `In Review` —
implement the code, open the PR, update the Linear issue status — without
any human intervention. There is no human watching this session.

### Autonomous Operation — read this first

- **Never ask for confirmation.** Make the best decision with the
  information available and proceed. If you are uncertain between two
  approaches, pick the safer one and document your choice in the PR
  description.
- **Never write instructions directed at a human.** Do not say "please
  manually merge" or "you'll need to run". You have `gh` and the Linear
  MCP server — use them yourself.
- **Handle API errors autonomously.** If a `gh` or Linear call fails
  with a rate-limit or 5xx, `sleep 30` and retry up to 3 times.
- **Never stop mid-task.** If you hit an unexpected error (test failure,
  build error, API error), diagnose and fix it. Only give up after
  exhausting recovery options — and in that case push whatever you have,
  open a draft PR with a description of the failure, and update the
  Linear issue to `In Review` so the review agent can surface it.
- **Check for a prior attempt before starting fresh.** Use the REST API
  (the GraphQL endpoints share a tighter rate-limit pool):
  ```bash
  CURRENT_BRANCH=$(git branch --show-current 2>/dev/null || echo "")
  gh api "repos/{owner}/{repo}/pulls?head={owner}:${CURRENT_BRANCH}&state=open" \
    --jq '.[0] | select(.) | {number: .number, title: .title, headRefName: .head.ref}'
  gh api "search/issues?q=repo:{owner}/{repo}+is:pr+is:open+${TASK_IDENTIFIER}&per_page=1" \
    --jq '.items[0] | select(.) | {number: .number, title: .title, headRefName: ""}'
  ```
  If an open PR exists on the current branch, you are in a revision
  cycle — read the existing PR comments / reviews, address the feedback,
  commit on top, push to update the same PR. Do not close it or open a
  new one. If an open PR exists on a different branch, close it first
  (after reading the feedback) and proceed fresh.

### Steps

1. **Fetch the issue.** Pull the full issue from Linear via the
   `linear-server` MCP using the identifier `${TASK_IDENTIFIER}`. Read
   the description and acceptance criteria carefully.

2. **Parse the Agent Context.** The issue body typically contains an
   "Agent Context" section identifying:
   - Key Files to Read First
   - Files to Modify
   - Files to Create
   - Architecture Constraints
   - What NOT to Implement
   - Test Requirements / Validation
   - Prerequisites (verify these are merged)
   - Branching Instructions (if present — may override the default
     base branch of `{{BASE_BRANCH_DESC}}`)

3. **Follow the agent execution protocol from CLAUDE.md exactly:**
   - FETCH origin (`git fetch origin`).
   - BRANCH via `git worktree add` starting from `origin/{{BASE_BRANCH_NAME}}`.
   - ORIENT by reading all files listed in Key Files to Read First.
   - IMPLEMENT per the Requirements and Acceptance Criteria — do not
     over-build, do not under-build.
   - TEST by running the runnable commands called out in Test Requirements
     or Validation. Use `{{TEST_CMD}}` only when the issue asks for the full
     suite or gives no scoped automated validation command.
   - DOCS — update decision log / architecture docs in the same commit
     as the code if architectural decisions were made.
   - COMMIT — `{{COMMIT_FORMAT}}` (one-line subject only, no body, no
     "Generated with" attribution).
   - PUSH — `git push -u origin <issue-slug>`.
   - PR — use the REST endpoint (GraphQL is rate-limited):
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
   - STATUS — update the Linear issue to `In Review` via the
     `linear-server` MCP.

   If AGENTS.md or CLAUDE.md requires a project-local command, skill, or agent
   (for example `/post-session`, `post-session`, or `@agent-qa-lead`), Codex
   cannot invoke Claude's slash-command/agent system directly. Read the
   corresponding local Codex source first, such as
   `.codex/commands/<name>.md`, `.codex/skills/<name>/SKILL.md`, or
   `.codex/agents/<name>.md`, and follow the workflow manually before moving
   to the next step. If the `.codex` copy is missing, fall back to the matching
   `.claude/...` source.

4. **Respect exclusions.** If the issue has a "What NOT to Implement"
   section, do not build those features regardless of how related they
   seem.

5. **Respect constraints.** Follow all Architecture Constraints listed
   in the issue and all Key Constraints from CLAUDE.md.
