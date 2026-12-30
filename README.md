# ToDo

A small task list built as an experiment in multi-agent software development.
The first release will let you create a task, see it after a refresh, mark it
complete and delete it. Keeping the feature set small makes it easier to study
how agents divide work, agree on interfaces and catch integration problems.

**Status — design and contract review.** The repository contains the project
design, working agreements and agent definitions. There is no application to
run yet. The next milestone is to turn the [proposed task behavior](docs/task-behavior.md)
into a reviewed OpenAPI contract.

## How a task will move through the system

When you check off a task, the React client will send its ID and desired
completion state to a Node.js API. Express will validate the request and
update the matching PostgreSQL row. The client will display the saved result.
If the request fails, the task will stay visible so you can recover.

Both the client and server will use strict TypeScript. The backend will
publish the contract from `backend/openapi.yaml` at `/openapi.yaml` and serve
interactive documentation at `/docs`.

## How the team works

The project owner chooses the milestone. The conductor assigns each specialist
a separate Git worktree, a scope and acceptance criteria. Each specialist
returns a focused commit and the results of their checks.

| Role | Branch | Responsibility |
| --- | --- | --- |
| [Conductor](AGENTS.md) | `todo/integration` | Coordinate shared tooling, review changes and verify the assembled application |
| [Frontend](.codex/agents/frontend.toml) | `todo/frontend` | Build the React interface and browser API client |
| [Backend](.codex/agents/backend.toml) | `todo/backend` | Own Express middleware, the REST API, PostgreSQL migrations and OpenAPI |
| [Tests](.codex/agents/tests.toml) | `todo/tests` | Verify user flows and API behavior with Vitest, Testing Library and Supertest |

The backend drafts the contract first. The frontend and test agents review
examples and error cases before implementation begins in parallel. The
conductor integrates the resulting commits and checks the full flow against
an isolated PostgreSQL database. Changes reach `main` only after approval.

## Contributing

1. Read the [architecture](docs/architecture.md) and [team workflow](AGENTS.md).
   Run `git worktree list` and `git status -sb` to confirm your checkout and branch.
2. Follow the [coding standards](docs/coding-standards.md). Add tests for changed
   behavior and document consequential choices in the [decision log](docs/decisions.md).
3. Before pushing, run formatting, lint, type checks, the full test suite and
   the production build on the exact outgoing commit. Report any blocked or
   failing checks and hold the push until they pass.

Setup and test commands will be added when the tooling is available.
