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

## Identity and storage boundaries

One Express process serves the built UI, Swagger and REST on `127.0.0.1`.
Changing PORT does not change that binding. The same process hosts SSE.
See the [security roadmap](security-roadmap.md) before considering public access.

```mermaid
flowchart LR
  G[Guest UI] --> L[Local IndexedDB list]
  L -->|Confirmed import only| R[Signed-in React UI]
  R -->|Email and password via SDK| F[Firebase Auth or emulator]
  F -->|ID token in memory| R
  R -->|Session exchange| E[Express]
  E -->|Verify via Admin SDK| F
  E -->|HttpOnly cookie| R
  R -->|Cookie and REST| E
  E -->|Owner-scoped SQL| P[(PostgreSQL)]
  P -->|Notifications| E
  E -->|SSE signals| R
  R -->|Encrypted records and pending operations| C[Account IndexedDB]
```

PostgreSQL is authoritative for account tasks. The browser holds decrypted
working data in memory and persists encrypted records, including pending
changes. A guest list stays separate even if its owner logs in. The browser
can preview it without transmitting it to Express.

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
  H -->|Already committed| I[Remove pending create from outbox]
  H -->|Outstanding| D
  F -->|If queued| I
```

Guest imports require explicit confirmation. Account retries reuse the original
request UUID. See [the token bucket](backend.md#how-task-creation-is-throttled)
and [browser storage](authentication.md#offline-creation).

## Completing a task

1. React records the desired state in the encrypted [task cache](../frontend/src/task-cache.ts)
   along with the original task and version. Repeated offline edits update the
   same draft. A pending deletion supersedes those changes.
2. After a session check and reconnect, a list read reconciles local drafts.
   A matching result already on the server needs no write. Different task
   versions with different values require [user review](task-behavior.md#conflict-resolution).
3. Express validates the session, CSRF value and owner. The database compares
   the version inside the write. The task change, account revision and SSE
   notification commit together. Another writer can still race the user’s
   choice, so even an explicit override checks the version just reviewed.
4. Other authenticated devices refetch after the revision arrives. Browser
   tabs share drafts through IndexedDB and send only change notifications.
   Separate Web Locks serialize storage changes and uploads per account.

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
