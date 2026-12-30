# System design

See the [proposed private task design](private-tasks.md) for the next iteration. The current app still uses a shared list.

The first release has one task list. A user can view tasks, create a task,
edit it, complete it and delete it. See [task behavior](task-behavior.md) for the
rules and [decisions](decisions.md) for the rationale.

See [How the backend works](backend.md) for the startup sequence, a worked PATCH request and connection pool sizing.

## Components and ownership

| Component                        | Owner     | Responsibility                                                                      |
| -------------------------------- | --------- | ----------------------------------------------------------------------------------- |
| React and TypeScript             | Frontend  | Render the list, manage drafts and pending actions, call the API through one client |
| Node.js, Express and TypeScript  | Backend   | Validate HTTP input, implement task rules, map errors and serve API docs            |
| PostgreSQL                       | Backend   | Store tasks, enforce constraints and apply versioned migrations                     |
| Vitest, Playwright and Supertest | Tests     | Check user interactions, API behavior and persistence against an isolated database  |
| Shared tooling and integration   | Conductor | Coordinate dependencies, review contract changes and verify the assembled app       |

## Completing a task

1. The user selects a task's completion control. React marks the operation as
   pending and prevents a duplicate submission for that task.
2. The client sends the task ID and the desired completed state to Express.
3. Express validates the request. A parameterized UPDATE targets that ID and
   returns the saved row. No matching row produces a missing-task response.
4. React replaces its local copy with the returned task. On failure it keeps
   the previous state visible and offers recovery. If the connection drops
   after the write, reloading the list resolves the uncertain outcome.

Only the server connects to PostgreSQL. External connections use `DATABASE_URL`. Local mode stores a generated password in `.data/password`. Keep the initial shared list local until authentication
and access rules have been designed.

## Contract and integration

The backend owns the source of truth at `backend/openapi.yaml`.
Serve that document at `/openapi.yaml` and render it at `/docs`. Describe
request and response schemas, examples, status codes and errors for each
operation. The frontend and test agents review the contract before parallel
implementation. When behavior changes, update the spec, client and tests
together on integration.

Verify the full path by creating a task in React, restarting the API against
the same database, completing the saved task and deleting it. Refresh after
each write to distinguish persistent results from local UI state.
