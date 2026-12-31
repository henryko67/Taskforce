# How the Taskforce backend works

See the [PostgreSQL reference](database.md) for storage details and inspection queries.

Start with two questions. **Who owns the database connection?** The runtime
creates one pool per application launch and closes it on shutdown. **Who
decides whether an edit is valid?** Express checks the session against PostgreSQL, then validates
the edit before opening the task transaction. PostgreSQL enforces the table constraints on every write.

## Read the code in startup order

| File                                        | What to look for                                      | Why it lives here                                                               |
| ------------------------------------------- | ----------------------------------------------------- | ------------------------------------------------------------------------------- |
| [server.ts](../server.ts)                   | Environment variables, port 3100, SIGINT and SIGTERM  | Only the long-running process needs these defaults and signal handlers.         |
| [runtime.ts](../runtime.ts)                 | `launch()` returns `{ url, pool, close }`             | The server and tests can start the same stack with different storage and ports. |
| [backend/migrate.ts](../backend/migrate.ts) | Runs ordered SQL migrations in one locked transaction | Startup checks database access and prepares the table before accepting traffic. |
| [backend/app.ts](../backend/app.ts)         | `createApp`, validation, routes and errors            | Route handlers use the supplied pool without knowing how PostgreSQL started.    |

```mermaid
flowchart TD
  S[server.ts] --> R[runtime.ts launch]
  T[tests/create.test.ts] --> R
  R -->|DATABASE_URL supplied| E[Use existing PostgreSQL]
  R -->|No connection string| L[Start local PostgreSQL]
  E --> P[Create one pg.Pool]
  L --> P
  P --> B[Bind database to Firebase project]
  B --> M[Run schema SQL]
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
  The demo app uses `.data/demo` for PostgreSQL. In live local mode the cluster lives in `.data/postgres` and the generated password in
  `.data/password`. Restarting the app reuses the cluster. Keep both private.
- **External mode.** Only live mode accepts `DATABASE_URL`.
  The app still runs the schema SQL, so use a dedicated database. The
  external service owns its own startup and shutdown.

On shutdown, `close()` stops accepting HTTP traffic and waits for requests
to finish before ending the pool. It then stops PostgreSQL only if this
runtime started it. Startup failures also enter cleanup. An occupied connection
that never returns can delay shutdown.

The migration runner serializes startup with an advisory lock. It records
applied filenames in schema_migrations. Register each new migration in the
runner. The second migration quarantines formerly shared tasks. See
[database ownership](database.md) and [session checks](authentication.md).

## Follow a task edit from React to SQL

Suppose a task named “Review sprint 2” has low priority. The user raises
its priority. A client can send this minimal request to the [API](../backend/openapi.yaml).

```http
PATCH /api/tasks/57bb5289-8469-41c2-91c2-1457f9f90fc1 HTTP/1.1
Content-Type: application/json
If-Match: "3"

{"priority":"high"}
```

The example omits the required cookie, Origin and X-CSRF-Token. Express
verifies them, checks UUID syntax, validates the supplied fields and locks
the owner and session in one transaction. The sixth parameter comes from
the quoted version the client saw when editing began.

```sql
UPDATE tasks
SET title = COALESCE($3, title),
    priority = COALESCE($4, priority),
    completed = COALESCE($5, completed),
    version = version + 1
WHERE owner_id = $1 AND id = $2 AND version = $6
RETURNING id, title, priority, completed, version, created_at AS "createdAt";
```

The driver sends omitted values as SQL NULL. `COALESCE` keeps those fields
unchanged. Explicit JSON null is invalid. Boolean false reopens a task.
This example returns version 4 if the row still has version 3. Testing the
version in the write prevents a second client from updating that same version.

PATCH and DELETE require a single strong quoted decimal version. A missing
header returns 428 and a malformed value returns 400. If no row changes, an
owner-scoped lookup distinguishes a stale version (412) from an absent or
foreign task (404). The browser fetches the current list before offering a
[choice of versions](task-behavior.md#conflict-resolution).

### What changes for the other routes?

| Route                  | Database work                               | Reason                                                                                                              |
| ---------------------- | ------------------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| POST /api/tasks        | INSERT with RETURNING                       | The database assigns ID, timestamp and initial completion state. The caller receives them in the 201 response.      |
| GET /api/tasks         | SELECT ordered by creation time and ID      | Stable ordering even when times match. Fetching every row suits a small list. A growing list would need pagination. |
| DELETE /api/tasks/{id} | Conditional DELETE by owner, ID and version | A matching version returns 204. A stale version leaves the task intact.                                             |

The API validates each write even when a client bypasses React. SQL enforces
constraints and the application scopes all private operations by owner.
[OpenAPI](../backend/openapi.yaml) documents the routes. The handlers enforce them.

## How task creation is throttled

After the IP and session checks, [the limiter](../backend/task-limit.ts)
charges one token for each admitted POST to `/api/tasks`. All sessions for
the same account draw from one PostgreSQL row. The balance starts at 20.
Calculate available credit as the smaller of 20 and the stored balance plus
elapsed seconds. If at least one token is available, subtract one and save
the new balance and timestamp atomically.

For example, spending the last token at 10:00:00 leaves 0. At 10:00:00.750
the account has 0.75 tokens, so Express returns HTTP 429 with `Retry-After: 1`.
The rejection leaves the timestamp untouched. A retry one second later has
1.75 tokens available and leaves 0.75 after admission.

The limiter runs before task validation and receipt lookup. A retried POST
spends a token even if its receipt already exists. After a lost response,
the client can send pending request UUIDs in `X-Pending-Keys` on GET
`/api/tasks`. Express returns committed keys in `X-Confirmed-Keys` from the
same snapshot. This avoids replaying confirmed requests and preserves
intentional duplicate titles. See [the database reference](database.md)
and [the design rationale](decisions.md).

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

The pool starts empty. Project binding opens the first connection.
Single statements can borrow clients with pool.query(). Transactions reserve
one client until completion and the event listener holds one while active.
If all clients are busy, additional requests wait.

Our [runtime](../runtime.ts) leaves these [driver settings](https://node-postgres.com/apis/pool)
at their defaults.

| Setting                 | Value                  | Practical effect                                                                             |
| ----------------------- | ---------------------- | -------------------------------------------------------------------------------------------- |
| max                     | 10                     | Each pool can open up to ten clients.                                                        |
| min                     | 0                      | Idle clients can all be removed.                                                             |
| idleTimeoutMillis       | 10,000                 | A client sitting unused for ten seconds can be closed.                                       |
| connectionTimeoutMillis | No configured deadline | A request can wait indefinitely for a client. SQL execution timeouts are a separate concern. |

**Transactions.** [The transaction helper](../backend/db.ts) uses one client
for BEGIN, owner checks, the task operation, revision update and COMMIT.
On failure it rolls back and always releases the connection. Independent calls
to pool.query() could land on different sessions.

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
   fixed. With SSE active, reserve a listener connection and compare limits such as 2, 5 and 10. Record throughput, errors,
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
