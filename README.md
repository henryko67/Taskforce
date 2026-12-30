# ToDo · Taskforce

A shared task list for exploring multi-agent development. Create a task with a
priority, edit it, mark it complete or reopen it. Filter by status and use the
row menu to edit or delete a task from any view.

Read [How the backend works](docs/backend.md) for a guided tour of startup, request validation, SQL and connection pooling.
See the [PostgreSQL reference](docs/database.md) for column definitions, connection settings and read-only inspection queries.

## Run locally

Use Node.js 24 and npm as a regular user. From the integration checkout run

```sh
npm ci
npm run dev
```

Open [Taskforce](http://127.0.0.1:3100) or [Swagger UI](http://127.0.0.1:3100/docs/).
The development command compiles React once and starts Express. Restart after
source changes. To run compiled server code, use `npm run build` then `npm start`.

The default configuration starts a PostgreSQL process on loopback and saves
your tasks and a generated database password under ignored `.data/`. Keep this
directory private. Set `DATABASE_URL` to use a dedicated PostgreSQL 13+ database
with table creation privileges instead. Startup applies the schema automatically.
Set `PORT` to change the HTTP port. There is no login. Anyone with API access
can read and change the entire list, so keep this development app local.

## API

Send JSON for writes. Both title and priority are required when creating a task.

```sh
curl -i http://127.0.0.1:3100/api/tasks \
  -H 'Content-Type: application/json' \
  -d '{"title":"Review sprint 2","priority":"high"}'
```

| Method | Path            | Success                          |
| ------ | --------------- | -------------------------------- |
| POST   | /api/tasks      | 201 with the new task            |
| GET    | /api/tasks      | 200 with all tasks, newest first |
| PATCH  | /api/tasks/{id} | 200 with the updated task        |
| DELETE | /api/tasks/{id} | 204 without a body               |

PATCH accepts any nonempty subset of title, priority and completed. See the
[OpenAPI contract](backend/openapi.yaml) and [validation rules](docs/task-behavior.md).

## Verification

```sh
npx playwright install chromium --only-shell
npm test
npm run check
```

Each Vitest file starts a disposable PostgreSQL cluster independent of your
normal data. The suites cover the following behaviors.

- [Creation and writes](tests/create.test.ts) checks browser submission against
  the saved SQL row, input validation, atomic edits and deletion by ID.
- [API cases](tests/api.test.ts) covers empty lists, ordering, failed requests,
  completion, reopening and concurrent edits to separate fields.
- [Browser cases](tests/frontend.test.ts) covers retry after a failed save,
  theme persistence and task filters.
- [Restart](tests/restart.test.ts) stops both Express and PostgreSQL and
  verifies the edited task after reopening the same data directory.

[GitHub Actions](.github/workflows/ci.yml) runs on pushes and pull requests.
It installs locked dependencies and Chromium, checks formatting, lint and
types, then builds and runs Vitest against the compiled frontend. To reproduce
the full check locally, run `npm run check` after installing dependencies and
Chromium. On a fresh Linux runner use
`npx playwright install --with-deps chromium --only-shell`.

## Team workflow

| Role                                    | Branch             | Responsibility                                    |
| --------------------------------------- | ------------------ | ------------------------------------------------- |
| [Conductor](AGENTS.md)                  | `todo/integration` | Shared tooling, code review and full verification |
| [Frontend](.codex/agents/frontend.toml) | `todo/frontend`    | React interface and API client                    |
| [Backend](.codex/agents/backend.toml)   | `todo/backend`     | Express middleware, PostgreSQL and OpenAPI        |
| [Tests](.codex/agents/tests.toml)       | `todo/tests`       | Browser and HTTP coverage                         |

Each specialist works in a separate Git worktree. Review the [architecture](docs/architecture.md),
[coding standards](docs/coding-standards.md) and [decision log](docs/decisions.md)
before contributing. Run the full gate on the outgoing commit before a push.
