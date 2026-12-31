# System design

[Authentication and authorization](authentication.md) explains how Express
connects Firebase identity to owner-scoped PostgreSQL rows. Guests use
IndexedDB and opt in to import. See [task behavior](task-behavior.md) and
[design decisions](decisions.md).

See [How the backend works](backend.md) for the startup sequence, a worked PATCH request and connection pool sizing.

## Components and ownership

| Component                        | Owner     | Responsibility                                                                      |
| -------------------------------- | --------- | ----------------------------------------------------------------------------------- |
| React and TypeScript             | Frontend  | Render the list, manage drafts and pending actions, call the API through one client |
| Node.js, Express and TypeScript  | Backend   | Validate HTTP input, implement task rules, map errors and serve API docs            |
| PostgreSQL                       | Backend   | Store tasks, enforce constraints and apply versioned migrations                     |
| Vitest, Playwright and Supertest | Tests     | Check user interactions, API behavior and persistence against an isolated database  |
| Shared tooling and integration   | Conductor | Coordinate dependencies, review contract changes and verify the assembled app       |

## Creating a task across tabs

```mermaid
flowchart TD
  A[Add task] --> B{Signed in?}
  B -->|No| G[Guest list in IndexedDB]
  B -->|Yes| C{Connected?}
  C -->|Yes| D[POST with request UUID]
  C -->|No| E[Encrypted pending task in IndexedDB]
  D -->|Confirmed| F[Refresh server list and notify other devices]
  D -->|Network failure or 429| E
  E --> H[After reconnect or retry delay, check session and receipts]
  H -->|Already committed| I[Remove local copy]
  H -->|Outstanding| D
  F -->|If queued| I
```

Guest imports require explicit confirmation. Account retries reuse the original
request UUID. See [the token bucket](backend.md#how-task-creation-is-throttled)
and [browser storage](authentication.md#offline-creation).

## Completing a task

1. The user selects a task's completion control. React marks the operation as
   pending and prevents a duplicate submission for that task.
2. The client sends the task ID and the desired completed state to Express.
3. Express verifies the session, CSRF value and owner, changes that row
   and publishes a revision in one transaction. A missing or foreign task
   returns 404.
4. React fetches a server-confirmed snapshot. Other authenticated devices
   refetch after receiving the revision through SSE.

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
