# Taskforce team

The parent agent conducts the current milestone. Keep planning, contract design,
implementation and review distinct. When the user asks to plan or set up the
team, stop at that milestone. Keep the user informed of decisions and evidence.

## Coordination

- Before delegating, run git worktree list. Give each specialist its absolute
  checkout path, branch, scope and acceptance criteria. Use todo/integration
  for the conductor and todo/frontend, todo/backend and todo/tests for workers.
- Each worker verifies its branch and working directory before editing. Work
  only in the assigned checkout. Commit focused changes locally. Report the
  commit hash, checks run, failures and remaining assumptions. Never discard
  someone else's edits. Leave integration and remote operations to the conductor.
- The conductor owns root tooling, shared lockfiles, CI and cross-layer wiring.
  Coordinate dependencies centrally. Review each diff, merge accepted commits
  into integration and run the combined checks. Report results before release.
  Leave main and the remote alone unless the user requests a merge or push.

## Delivery order

1. Review the proposed task semantics. Have backend draft
   backend/openapi.yaml covering list, create, complete and delete, with example
   responses and errors. Review the contract with frontend and tests.
2. Make the agreed contract available in each checkout before parallel work.
   Route contract changes through the conductor. Include priority and title edits in PATCH.
3. Verify the React flows against the real Express API and an isolated SQL
   database. Check persistence across restarts and live documentation.

## Required reading

Read the [coding standards](docs/coding-standards.md) before changing files.
Follow the [architecture](docs/architecture.md) and [decision log](docs/decisions.md).
Use PostgreSQL and strict TypeScript. Treat [task behavior](docs/task-behavior.md)
as the agreed task rules. Record important choices and their tradeoffs.
The conductor must run the full pre-push gate on the exact outgoing commit.

## Independent review

The conductor assigns an idle agent that did not author the change as reviewer.
Provide a local PR summary with the base commit, checkout, intended behavior,
tradeoffs and test results. The reviewer reads the diff and relevant surrounding
code without editing it, checking correctness, privacy, regressions and missing
tests. Return APPROVE with rationale or REQUEST CHANGES with specific findings.
The conductor resolves blockers and requests another review of any revised code.
Record the review outcome and checks in the handoff. Local agent approval
does not authorize a push or count as a GitHub review.

## Test design

For each feature, the test agent identifies the starting states and what should
change after success, failure, cancellation or a repeated action. Include users
who enter a flow partway through another one, such as requesting a password
reset before verifying an email. Check what must stay unchanged as well as what
must change. For one-time links, distinguish requesting, using and reusing the
link. Report uncovered cases and propose tests outside the approved scope.
Use isolated fixtures and keep credentials and action links out of test output.
