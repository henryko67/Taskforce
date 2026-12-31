# Taskforce

Private account lists and browser-local guest tasks for exploring multi-agent development. Create a task with a
priority, edit it, mark it complete or reopen it. Filter by status and use the
row menu to edit or delete a task from any view.

Read [How the backend works](docs/backend.md) for a guided tour of startup, request validation, SQL and connection pooling.
See the [PostgreSQL reference](docs/database.md) for column definitions, connection settings and read-only inspection queries.

## Run locally

Use Node.js 24 and npm as a regular user. From the repository root run

```sh
npm ci
npm run dev
```

Open [Taskforce](http://127.0.0.1:3100) or [Swagger UI](http://127.0.0.1:3100/docs/).
The demo runs a local Firebase Auth emulator and PostgreSQL. Use **Continue as guest**
or register a disposable address ending in `@example.test` with a unique test
password. In another terminal in this checkout, verify the test address, then
sign in. For example, if you registered reader@example.test, run

```sh
npm run demo:verify -- reader@example.test
```

The emulator sends no real email. Demo accounts reset on emulator restart.
Never enter real credentials in demo mode. Live login requires separate
[Admin credentials and server configuration](docs/authentication.md).
On an existing live database, back up first. Previously shared tasks are
preserved in legacy_tasks without assigning them to the first account.

## Offline tasks and syncing

A signed-in tab stores each task in its own encrypted IndexedDB record. Offline, you can
add tasks and edit, complete, reopen or delete previously synced tasks.
Changes marked **(not synced)** retry automatically. When two versions disagree,
compare the highlighted differences and choose **Keep mine** or **Use server**.
Each choice applies to the entire task. Identical results sync without a prompt.

A fresh page load requires a connection. Guest tasks stay local until you approve import.
Choosing **No** or signing out without accepting permanently deletes the guest list.

See [offline creation](docs/authentication.md#offline-creation) for local
storage and logout behavior and [the backend guide](docs/backend.md#how-task-creation-is-throttled)
for the token bucket and retry policy.

## API

The [Firebase client](frontend/src/identity.ts) handles passwords directly.
Express publishes public configuration at GET /api/identity and accepts a
Firebase ID token at POST /api/session. See [OpenAPI](backend/openapi.yaml)
for all 11 operations, including session revocation, guest import and live events. Sign in before calling task
routes. Mutations require a matching Origin and X-CSRF-Token. Creation and
import also require a unique Idempotency-Key per intended operation.
Reuse that key when retrying the same submission.

| Method | Path            | Success                           |
| ------ | --------------- | --------------------------------- |
| POST   | /api/tasks      | 201 with the new task             |
| GET    | /api/tasks      | 200 with your tasks, newest first |
| PATCH  | /api/tasks/{id} | 200 with the updated task         |
| DELETE | /api/tasks/{id} | 204 without a body                |

PATCH and DELETE require a quoted task version such as `If-Match: "3"`.
Read `version` from the task returned by GET, POST or PATCH. On HTTP 412,
refresh the list and review the differences before retrying. PATCH accepts
any nonempty subset of title, priority and completed. See the
[OpenAPI contract](backend/openapi.yaml) and [validation rules](docs/task-behavior.md).

## Verification

```sh
npx playwright install chromium --only-shell
npm test
npm run check
```

Database suites start disposable PostgreSQL clusters independent of your
normal data. Test files run sequentially to avoid competing for the same
local database port during startup. Individual tests still exercise concurrent
requests and multiple browser tabs and devices. The suites cover the following behaviors.

- [Creation and writes](tests/create.test.ts) checks browser submission against
  the saved SQL row, input validation, atomic edits and deletion by ID.
- [API cases](tests/api.test.ts) covers empty lists, ordering, failed requests,
  completion, reopening and concurrent edits to separate fields.
- [Browser cases](tests/frontend.test.ts) covers retry after a failed save,
  theme persistence and task filters.
- [Security](tests/private.test.ts) checks identity, CSRF, ownership, SSE and retry behavior.
- [Guest migration](tests/guest.test.ts) checks local privacy, import, logout and reconnection.
- [Account recovery](tests/verification.test.ts) covers registration, email
  verification, password recovery and single-use links in the emulator.
- [Offline sync](tests/offline.test.ts) covers cross-tab recovery, lost responses,
  account changes and cleanup of confirmed tasks.
- [Cache migration](tests/cache-migration.test.ts) checks that an upgrade preserves
  pending changes, respects account boundaries and retains unreadable snapshots.
- [Conflict handling](tests/offline-edits.test.ts) checks offline changes, competing
  devices, interrupted responses, restoration, account isolation and cache recovery.
- [Rate limits](tests/limits.test.ts) checks token refill, concurrent requests,
  account isolation, migration and guest import limits.
- [Restart](tests/restart.test.ts) stops both Express and PostgreSQL and
  verifies the edited task after reopening the same data directory.

[GitHub Actions](.github/workflows/ci.yml) runs on pushes and pull requests.
It installs locked dependencies and Chromium, checks formatting, lint and
types, then builds and runs Vitest against the compiled frontend. To reproduce
the full check locally, run `npm run check` after installing dependencies and
Chromium. On a fresh Linux runner use
`npx playwright install --with-deps chromium --only-shell`.

## Team workflow

| Role                                     | Branch             | Responsibility                                                   |
| ---------------------------------------- | ------------------ | ---------------------------------------------------------------- |
| [Conductor](AGENTS.md)                   | `todo/integration` | Shared tooling, code review and full verification                |
| [Frontend](.codex/agents/frontend.toml)  | `todo/frontend`    | React interface and API client                                   |
| [Backend](.codex/agents/backend.toml)    | `todo/backend`     | Express middleware, PostgreSQL and OpenAPI                       |
| [Tests](.codex/agents/tests.toml)        | `todo/tests`       | Browser and HTTP coverage                                        |
| [Reviewer](AGENTS.md#independent-review) | Read-only          | Review the diff, flag regressions and approve or request changes |

See [how the agents collaborated](docs/agent-workflow.md) and the
[security roadmap](docs/security-roadmap.md) for the limits of this single-process,
loopback-only design. Review the [architecture](docs/architecture.md),
[coding standards](docs/coding-standards.md) and [decision log](docs/decisions.md)
before contributing. Run the full gate on the outgoing commit before a push.
