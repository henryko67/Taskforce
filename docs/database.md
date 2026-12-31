# PostgreSQL reference

See the [private schema](../backend/migrations/002_private.sql). Guest lists
stay in browser IndexedDB until explicit import. Account records live here.

```mermaid
erDiagram
  owners ||--o{ tasks : owns
  owners ||--o{ task_rate_limits : limits_imports
  owners ||--o| task_create_buckets : limits_creates
  owners ||--o{ sessions : authenticates
  owners ||--o{ receipts : retries
  owners ||--o{ sources : imports
```

| Table               | Columns and purpose                                                                                     |
| ------------------- | ------------------------------------------------------------------------------------------------------- |
| owners              | id (UUID), uid (unique Firebase identity), email, revision and outbox_key for encrypted browser records |
| task_create_buckets | owner_id, tokens (fractional balance after debit), refilled_at (last successful debit time)             |
| task_rate_limits    | owner_id and operation identify the guest import attempt count and resets_at deadline                   |
| sessions            | digest (hashed cookie), owner_id, auth_time (epoch seconds), checked_at and expires_at                  |
| receipts            | owner_id and request_key identify a fingerprint and JSON result for retries                             |
| sources             | owner_id and source_key identify a fingerprint and original task_id to prevent re-import                |
| legacy_tasks        | Original unowned rows quarantined during upgrade. No HTTP route accesses this table.                    |
| schema_migrations   | Applied SQL filenames, recorded within the migration transaction                                        |
| taskforce_project   | Singleton project_id guard against accidental cross-project use                                         |

[Migration 004](../backend/migrations/004_create_bucket.sql) seeds active creation
windows with 20 minus the previous attempt count, floored at zero. Old create
counters are ignored after migration. New and idle accounts start full.

The [browser encryption model](authentication.md#what-encryption-protects)
explains why both the account key and database contents need protection.
Receipts outlive task deletion. A create receipt can retain the initial task
title. Restrict database access and define retention before production.

## Data dictionary

The [schema SQL](../backend/migrations/001_tasks.sql) defines the columns.
Every column is required in the stored row. The client supplies only title
and priority on creation. Express supplies owner_id from the session. PostgreSQL fills the remaining fields.
[Migration 005](../backend/migrations/005_task_version.sql) gives existing tasks
version 1. Each task has its own version. The owner revision orders whole lists
and can advance when an unrelated task changes.

| SQL column | API field | PostgreSQL type | Default           | Meaning and constraints                                                                     |
| ---------- | --------- | --------------- | ----------------- | ------------------------------------------------------------------------------------------- |
| id         | id        | uuid            | gen_random_uuid() | Primary key. Identifies the task even if its title changes.                                 |
| title      | title     | text            | None              | 1–200 characters with no leading or trailing ordinary spaces. Duplicate titles are allowed. |
| priority   | priority  | text            | None              | CHECK allows exactly low, medium or high. Medium is a UI selection, not a database default. |
| completed  | completed | boolean         | false             | True marks completion. Setting false reopens the task.                                      |
| version    | version   | integer         | 1                 | Positive. Increments on each successful PATCH. Required as If-Match on PATCH and DELETE.    |
| created_at | createdAt | timestamptz     | clock_timestamp() | Creation instant assigned at insertion. Returned as UTC ISO time.                           |
| owner_id   | internal  | uuid            | None              | Foreign key to owners.id. Never supplied by the browser.                                    |

The primary key indexes id. The composite index covers owner_id, created_at DESC and id DESC. The list query orders by created_at descending, then id descending
to break ties. A UUID tie-breaker provides consistent ordering without
implying which tied row was inserted first.

## Which layer checks what?

The [Express handlers](../backend/tasks.ts) accept Unicode letters, decimal digits
and ordinary spaces in titles. They trim outer spaces before writing. The SQL
constraint checks length and outer spaces but does not enforce the character
allowlist. For example, the API rejects `Buy milk!` even though the database
would accept it in a direct insert. Use the API for application writes.

The server also rejects unknown fields and controls which fields clients can
change. PostgreSQL defaults apply when columns are omitted. Explicit NULL
violates the required columns. See [task behavior](task-behavior.md) for the
full HTTP rules.

## Connection settings

[server.ts](../server.ts) uses database and HTTP settings alongside [identity configuration](authentication.md). [runtime.ts](../runtime.ts)
uses the resulting settings to choose the database.

| Setting      | Default | Purpose                                                                                                    |
| ------------ | ------- | ---------------------------------------------------------------------------------------------------------- |
| DATABASE_URL | Unset   | Supply a PostgreSQL connection URI to use an external database. Otherwise the app starts local PostgreSQL. |
| PORT         | 3100    | HTTP port for React, Express and Swagger. Changing it does not set the PostgreSQL port.                    |

### Local database

The paths below are for live mode. Emulator mode substitutes `.data/demo/` for `.data/`.

- Host is `127.0.0.1`. Database and role are both `postgres`.
- The runtime picks a free TCP port on each launch. To find the active port
  from the running checkout, run `sed -n '4p' .data/postgres/postmaster.pid`
  on Linux. The number can change after a restart.
- The cluster lives under `.data/postgres/`. The generated credential lives in
  `.data/password`. Keep both private. Each Git worktree has its own ignored
  data directory, so starting the app in another checkout can show an empty list.
- The [test suite](../tests/create.test.ts) starts a separate temporary cluster
  and removes it after the run.

### External database

The URI takes the form `postgresql://USER:PASSWORD@HOST:PORT/DATABASE`.
Supply it through the process environment. Keep real credentials out of Git
and screenshots. Use a dedicated database because startup runs schema SQL.
The migration uses an unqualified table name, so the connection's search path
determines which schema contains tasks.

## Inspect the running database

Run these read-only queries in a PostgreSQL client connected to the app's
database. The first confirms which instance and schema you are looking at.

```sql
SELECT current_database(), current_schema(), current_user, inet_server_port();
```

Compare the live column definitions with the dictionary above.

```sql
SELECT column_name, data_type, is_nullable, column_default
FROM information_schema.columns
WHERE table_schema = current_schema() AND table_name = 'tasks'
ORDER BY ordinal_position;
```

Inspect the primary key and check constraints.

```sql
SELECT conname, pg_get_constraintdef(oid) AS definition
FROM pg_constraint
WHERE conrelid = 'tasks'::regclass AND contype IN ('p', 'c')
ORDER BY conname;
```

Inspect global counts as a database administrator. The UI only shows one owner at a time.

```sql
SELECT count(*) AS total,
       count(*) FILTER (WHERE NOT completed) AS active,
       count(*) FILTER (WHERE completed) AS completed
FROM tasks;
```

If a column differs from this reference, check the connected instance first.
The [migration runner](../backend/migrate.ts) serializes migrations and records
each applied version. Back up persistent data before upgrading.
