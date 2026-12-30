# How the ToDo backend works

See the [PostgreSQL reference](database.md) for storage details and inspection queries.

Start with two questions. **Who owns the database connection?** The runtime
creates one pool per application launch and closes it on shutdown. **Who
decides whether an edit is valid?** Express checks the request before it
borrows a connection. PostgreSQL enforces the table constraints on every write.

## Read the code in startup order

| File                                        | What to look for                                                                    | Why it lives here                                                               |
| ------------------------------------------- | ----------------------------------------------------------------------------------- | ------------------------------------------------------------------------------- |
| [server.ts](../server.ts)                   | Environment variables, port 3100, SIGINT and SIGTERM                                | Only the long-running process needs these defaults and signal handlers.         |
| [runtime.ts](../runtime.ts)                 | `launch()` returns `{ url, pool, close }`                                           | The server and tests can start the same stack with different storage and ports. |
| [backend/migrate.ts](../backend/migrate.ts) | Reads [001_tasks.sql](../backend/migrations/001_tasks.sql) and calls `pool.query()` | Startup checks database access and prepares the table before accepting traffic. |
| [backend/app.ts](../backend/app.ts)         | `createApp(pool)`, validation, routes and errors                                    | Route handlers use the supplied pool without knowing how PostgreSQL started.    |

```mermaid
flowchart TD
  S[server.ts] --> R[runtime.ts launch]
  T[tests/create.test.ts] --> R
  R -->|DATABASE_URL supplied| E[Use existing PostgreSQL]
  R -->|No connection string| L[Start local PostgreSQL]
  E --> P[Create one pg.Pool]
  L --> P
  P --> M[Run schema SQL]
  M --> A[Create Express app with pool]
  A --> H[Serve API, Swagger UI and React on loopback]
```

### Why separate launch from the routes?

Passing the pool to `createApp` is **dependency injection**. The caller supplies
a resource the routes need. If importing the routes also opened the developer's
database and bound port 3100, a test could write real tasks or collide with
a running app.

The [creation suite](../tests/create.test.ts) passes a fresh temporary directory
to `launch` and omits the connection string. Port zero lets the operating system
pick a free HTTP port. Chromium submits a real form, then the test reads the
row through the returned pool. That last step catches a handler that returns
a plausible response without saving anything.

### Who starts and stops PostgreSQL?

- **Local mode.** The runtime starts a real PostgreSQL process on loopback.
  The cluster lives in `.data/postgres` and the generated password in
  `.data/password`. Restarting the app reuses the cluster. Keep both private.
- **External mode.** The entry point passes `DATABASE_URL` to the runtime.
  The app still runs the schema SQL, so use a dedicated database. The
  external service owns its own startup and shutdown.

On shutdown, `close()` stops accepting HTTP traffic and waits for requests
to finish before ending the pool. It then stops PostgreSQL only if this
runtime started it. Startup failures also enter cleanup. An occupied connection
that never returns can delay shutdown.

**Schema limitation.** The current migration runs one SQL file on startup.
`CREATE TABLE IF NOT EXISTS` handles a fresh database and repeat starts.
It cannot add a new column to an existing table. Before changing the schema,
add ordered migration execution and record applied versions. Adding a second
file alone has no effect today.

## Follow a task edit from React to SQL

Suppose a task named “Review sprint 2” has low priority. The user raises
its priority. A client can send this minimal request to the [API](../backend/openapi.yaml).

```http
PATCH /api/tasks/57bb5289-8469-41c2-91c2-1457f9f90fc1 HTTP/1.1
Content-Type: application/json

{"priority":"high"}
```

1. Express parses JSON under `/api`. The ID handler checks UUID syntax.
   A malformed ID gets HTTP 400 before any SQL runs.
2. `parseTask` checks that the object has at least one allowed key and that
   every supplied value is valid. Sending a valid title alongside an invalid
   priority rejects the entire edit. See [field rules](task-behavior.md).
3. The handler sends one statement through `pool.query`. Values travel
   separately from the SQL text. The placeholders below correspond to title,
   priority, completion and ID, in that order.

```sql
UPDATE tasks
SET title = COALESCE($1, title),
    priority = COALESCE($2, priority),
    completed = COALESCE($3, completed)
WHERE id = $4
RETURNING id, title, priority, completed, created_at AS "createdAt";
```

The driver sends omitted values as SQL NULL. `COALESCE` takes the first
non-null value, so the row keeps its title and completion state. Explicit
JSON null is invalid. Boolean false is a real value, which lets a user
reopen a task. A missing row yields 404. Otherwise `RETURNING` gives Express
the saved row for a 200 response without a second query.

**Concurrency boundary.** Two partial updates to different fields can preserve
each other's changes. The React edit form currently sends both title and
priority, so a stale form can still overwrite a newer title. A checkbox
sends only completion. There is no version check for competing edits.

### What changes for the other routes?

| Route                  | Database work                          | Reason                                                                                                              |
| ---------------------- | -------------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| POST /api/tasks        | INSERT with RETURNING                  | The database assigns ID, timestamp and initial completion state. The caller receives them in the 201 response.      |
| GET /api/tasks         | SELECT ordered by creation time and ID | Stable ordering even when times match. Fetching every row suits a small list. A growing list would need pagination. |
| DELETE /api/tasks/{id} | DELETE by ID, then inspect rowCount    | The affected row count distinguishes 204 from 404 without a separate existence check.                               |

The UI gives fast feedback. Express must repeat validation because a direct
HTTP client can bypass React. SQL constraints cover required values, priority,
title length and trimming. The character allowlist lives in application code.
The [OpenAPI document](../backend/openapi.yaml) describes the interface and
powers Swagger UI. The handwritten Express handlers enforce it. The app has
no user authentication or per-task permissions.

## Why use a pool instead of one persistent connection?

A single persistent client already saves connection setup time. The remaining
problem is **waiting behind unrelated work**. With our normal `pg` query calls,
one client processes one query at a time. JavaScript can handle another HTTP
request while awaiting SQL, but its query still needs an available client.

Imagine three independent operations arriving together in the order below.
Assume warm connections, no lock conflicts and enough database capacity.
These are illustrative times, not measurements of this app.

| Operation   | Time occupying a client | Finish with one client | Finish with two clients |
| ----------- | ----------------------: | ---------------------: | ----------------------: |
| List tasks  |                  100 ms |                 100 ms |                  100 ms |
| Create task |                   50 ms |                 150 ms |                   50 ms |
| Delete task |                   30 ms |                 180 ms |                   80 ms |

With two clients, the delete waits 50 ms for the create to release its client,
then runs for 30 ms. A third client could remove that wait. If both writes
need a lock on the same row, another connection cannot remove the lock wait.

### What does new pg.Pool do here?

The constructor creates a manager. It starts empty. The migration makes
the first query, so startup normally opens the first connection. Each route
uses `pool.query()`, which borrows a client and releases it when the query
finishes. If all clients are busy, the pool grows up to its limit. Further
requests queue in arrival order until a client is available.

Our [runtime](../runtime.ts) leaves these [driver settings](https://node-postgres.com/apis/pool)
at their defaults.

| Setting                 | Value                  | Practical effect                                                                             |
| ----------------------- | ---------------------- | -------------------------------------------------------------------------------------------- |
| max                     | 10                     | Each pool can open up to ten clients.                                                        |
| min                     | 0                      | Idle clients can all be removed.                                                             |
| idleTimeoutMillis       | 10,000                 | A client sitting unused for ten seconds can be closed.                                       |
| connectionTimeoutMillis | No configured deadline | A request can wait indefinitely for a client. SQL execution timeouts are a separate concern. |

**When one query becomes several.** Each current write is one atomic SQL
statement. If a future write must also insert an audit entry in a separate
statement, acquire one client with `pool.connect()`. Use that same client for
BEGIN, both writes and COMMIT. Roll back on failure and release the client in
a finally block. Separate calls to `pool.query()` can use different sessions
and split the transaction. See [node-postgres transactions](https://node-postgres.com/features/transactions).

### How would we choose a different maximum?

Start by estimating average occupancy with Little's Law. In steady state,
multiply completed checkouts per second by the average seconds a client
stays checked out. Exclude time spent waiting to acquire the client.

For example, 500 checkouts per second × 0.020 seconds = **10 busy clients
on average**. That leaves no spare capacity in a ten-client pool at that
rate. It says nothing about bursts or the database's ability to run more
queries efficiently. Ten is our starting default, not a measured optimum.

1. **Budget across processes.** Five instances with one ten-client pool each
   can open 50 connections to the same database. Reserve capacity for other
   services, administration and overlapping deployments.
2. **Measure under comparable traffic.** Hold the dataset and read/write mix
   fixed. Compare pool limits such as 1, 2, 5 and 10. Record throughput, errors,
   95th-percentile response time and time waiting for a client. The app
   currently has no continuous collection of these measurements.
3. **Interpret the queue.** Sample `pool.totalCount`, `pool.idleCount` and
   `pool.waitingCount` together. Ten total, zero idle and 30 waiting means
   callers are queued. Check PostgreSQL CPU, disk activity, slow statements
   and lock waits before increasing the limit.
4. **Choose the smallest limit that meets the latency and throughput goals**
   under representative peaks. If adding clients increases latency without
   increasing throughput, investigate the expensive work before adding more.

See also [node-postgres pool sizing](https://node-postgres.com/guides/pool-sizing).
