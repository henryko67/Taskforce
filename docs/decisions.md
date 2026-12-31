# Technical decision log

Use this log for choices that affect multiple components, data integrity,
dependencies or how the team works. Accepted decisions describe the intended
system. Implementation is tracked in Git.

## ADR-001 · PostgreSQL for task storage · Accepted

The project owner selected PostgreSQL. The exercise includes running an SQL
server and verifying durable writes. PostgreSQL supports constraints and
UPDATE RETURNING, so the API can return the saved task in one query. SQLite
would simplify setup but would omit the separate database service we want
to exercise. PostgreSQL adds provisioning, migrations and test isolation work.

## ADR-002 · TypeScript across client and server · Accepted

The project owner selected TypeScript. With agents working concurrently,
type checking helps catch mismatches in task fields and client calls before
runtime. JavaScript would reduce compiler configuration. We accept that
configuration cost and use strict mode. Incoming JSON still needs runtime
validation because the compiler cannot inspect network traffic.

## ADR-003 · OpenAPI first and shared integration ownership · Accepted

Parallel teams need stable examples before either side is runnable. The
backend owns Express middleware and the contract. The frontend owns the
HTTP client. The conductor checks their compatibility. A fourth integration
specialist would add a handoff for four operations. Revisit that split if
multiple clients or services need a shared adapter. Keeping the specification
accurate requires checking live responses against it.

## ADR-004 · Vitest for client and server · Accepted

One TypeScript test runner gives both teams the same assertions and setup
conventions. Vitest fits the planned React tooling and can run server tests
in Node. Jest is also viable, but there is no existing Jest suite to preserve.
Keep browser-like component tests and Node integration tests in separate
environments. Neither replaces a full browser-to-database smoke check.

## Recording a new decision

Copy this outline into a new numbered entry. Link the entry from the change
that implements it. Preserve earlier reasoning when a decision changes.

- **Title, date and status** — proposed, accepted or superseded.
- **Context** — identify the concrete constraint or failure.
- **Options** — compare plausible alternatives against the same criteria.
- **Decision and rationale** — state the choice and why it meets the need.
- **Consequences** — capture cost, risk, verification and when to revisit.
- **References** — link related code, tests and any superseded entry.

## ADR-005 · Verify creation in Chromium · Accepted 2026-12-30

The owner wants evidence that submitting the form actually inserts a row.
A mocked component test cannot observe this. Playwright runs the built client
against Express, and Vitest compares the response with a direct database read.
This costs a browser install and cluster startup. A disposable PostgreSQL
cluster keeps the suite independent of developer data.

## ADR-006 · Partial edits · Accepted 2026-12-30

**Partially superseded.** ADR-014 supersedes the last-write-wins policy. Partial PATCH remains supported.

The owner added title and priority editing. PATCH accepts only the fields
being changed so a completion click cannot overwrite a concurrent rename.
Validate every supplied value before one parameterized update. This keeps
mixed valid and invalid edits atomic. Concurrent edits to the same field
remain last-write-wins.

## ADR-007 · Share startup and inject the database pool · Accepted 2026-12-30

The server and browser tests need the same Express handlers with separate
storage. Opening a database at module import would tie both to one environment.
[The runtime](../runtime.ts) owns startup and cleanup and passes a pool into
[createApp](../backend/app.ts). This lets the [creation test](../tests/create.test.ts)
verify the saved row in a disposable cluster. Local process management adds
port and credential handling. Revisit it if all environments provision
PostgreSQL independently. See the [backend walkthrough](backend.md).

## ADR-008 · Bound database concurrency per app instance · Accepted 2026-12-30

A single client serializes independent queries. Opening a fresh connection
per request adds startup cost and leaves connection demand unbounded. Use
one shared pool per launch and keep the driver default of ten as an initial
limit. This can queue requests under load. Before changing it or adding
replicas, compare queue wait, tail latency and database capacity using the
[pool sizing procedure](backend.md#how-would-we-choose-a-different-maximum).

## ADR-009 · Server-side Firebase exchange and private sessions · 2026-12-31

**Partially superseded.** ADR-016 supersedes the password proxy. The opaque session design remains in force.

Keep the Firebase web key out of browser bundles by calling the Auth REST
API through Express. This means Express handles passwords in transit. Never
record request bodies. Short-lived Firebase tokens establish revocable
opaque sessions. A cookie lets EventSource authenticate directly. Per-session
revocation leaves independent devices connected. See [security details](authentication.md).

## ADR-010 · Transactional guest imports · 2026-12-31

IndexedDB coordinates guest changes across tabs without server writes. Unlike
a localStorage read-modify-write, a transaction can freeze an import before
another tab modifies the same list. PostgreSQL assigns canonical IDs. Retry
receipts preserve duplicate titles while preventing duplicate deliveries.
Lost acknowledgements require a second reconciliation step because browser
and server cannot commit together.

## ADR-011 · Owner-scoped server-sent events · 2026-12-31

REST already carries mutations, so use a one-way event stream for revision
notifications. PostgreSQL LISTEN shares updates between processes. One pool
client stays occupied while streams exist. Refetch on reconnect because
notifications are not durable. Keep hosting local to avoid duration billing.

## ADR-012 · Recover interrupted task creation · 2026-12-31

**Partially superseded.** ADR-014 extends the original creation-only storage scope. The outbox remains in use.

A signed-in tab tries the server first. A lost response leaves the result
uncertain, so preserving the original request UUID matters more than matching
titles. Another task can legitimately have the same title. Store only outstanding
creates in an encrypted IndexedDB queue. Memory alone loses the retry key when
a tab closes. A full offline task cache would retain private history and require
edit and deletion conflict rules. Neither is necessary for new tasks.

An exclusive Web Lock coordinates uploaders. Receipts in PostgreSQL still enforce
idempotency across processes, crashes and interrupted responses. An authenticated
list read can acknowledge up to 100 pending keys in the same database snapshot.
A browser deletes each local record after confirmation, even if another device
has since deleted the server task. A rejected or unreadable entry requires an
explicit discard. See [recovery and limits](authentication.md#offline-creation).

## ADR-013 · Task creation token bucket · 2026-12-31

Offline queues can reconnect together. A fixed window let one account spend two
windows of requests in a short burst. Give each account a shared capacity of 20
creates and a sustained rate of one per second. This permits an initial burst
while bounding the work admitted across devices. With a full bucket, 50 queued
creates need at least 30 seconds to drain, assuming no competing writes.

[The limiter](../backend/task-limit.ts) uses a single conditional PostgreSQL
upsert per create. PostgreSQL serializes attempts on the owner's row. The first
request leaves 19 tokens. Later attempts add elapsed seconds to the balance,
cap it at 20, then spend one if available. The calculation preserves fractional
seconds and ignores backward time changes. No periodic refill job is needed.

Each admitted request spends a token before task validation, including a retry
with the same idempotency key. A rejected attempt leaves the balance and time
unchanged and returns HTTP 429 with a one-second Retry-After. The independent
IP limiter can require a longer wait. Bulk guest import retains its own
five-batch window because each request can contain hundreds of tasks.

## ADR-014 · Optimistic edits with explicit conflict resolution

**Partially superseded.** ADR-015 supersedes the single-record layout. Version checks and conflict review remain in force.

Extending offline creation to edits requires retaining a confirmed snapshot.
This supersedes the creation-only cache described in ADR-012. Use one integer
version per task. A checksum needs a canonical encoding and an owner-wide
revision would cause conflicts between unrelated tasks. Conditional writes
also avoid relying on clocks across devices.

Keep the original version through repeated offline edits. If values diverge
after a version change, show both complete versions, including edits to
different fields. Combining them silently could produce a state neither user
intended. Identical outcomes require no further write. A restore after remote
deletion uses the existing one-task import path to preserve completion and
allocate a new ID. Reuse the restore UUID as both source and request key.
The list snapshot acknowledges it through X-Restore-Keys and X-Restored-Keys,
preventing duplicate display after a lost response.

The initial design used a single encrypted record per owner.
Rewriting that record costs work proportional to list size. Revisit per-task
storage and pagination before targeting large lists.

## ADR-015 · Individually encrypted task records

The per-account snapshot in ADR-014 required encrypting the entire list for
every checkbox change. Keep one encrypted value per task, including its
confirmed state, local draft, retry details and original version. Each edit
replaces that value. We keep no append-only version history. An unrelated
task retains its exact nonce and ciphertext.

A Web Lock serializes changes for an account across tabs. Web Crypto runs
outside the IndexedDB write transaction. Once encryption succeeds, the browser
commits changed records, removals and any revised list counter together.
Single-task edits and acknowledgments select a single task key. Rendering
or reconciling a list still reads the owner's records. A session-local cache
avoids repeating decryption when the nonce and ciphertext match exactly.

Migration is deferred until the correct account key is available. If decryption
or the write transaction fails, retain the old snapshot. Automatic deletion
would risk losing unsynced edits. The server list remains available for reading.

## ADR-016 · Firebase password authentication in the browser · Accepted 2027-01-01

ADR-009 routed passwords through Express to hide the Firebase web key.
That key is public project configuration. Keeping the proxy would retain
another place where credentials could appear in logs or error reports.
Calling the provider REST API directly would also remove that exposure but
leave the application maintaining provider-specific authentication requests.

Use the [official client SDK](../frontend/src/identity.ts) with in-memory
persistence and SDK sign-out after each operation. Replace POST /api/identity
with GET /api/identity for public configuration. The browser submits a verified
user's ID token to the existing session endpoint. Express still checks it
independently. Firebase persistence would complicate per-device logout and
give the browser a second way to restore identity.

The SDK adds browser code and requires one additional connection origin for
the selected environment. Password attempts go directly to Firebase, outside
Express rate limits. The session exchange keeps its own limiter and CSRF
checks. The [browser suite](../tests/verification.test.ts) exercises the
[sign-in flow](authentication.md#one-sign-in-from-start-to-finish) against
the emulator. Revisit this boundary if a new identity provider or long-lived
Firebase access becomes necessary.
