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

The owner added title and priority editing. PATCH accepts only the fields
being changed so a completion click cannot overwrite a concurrent rename.
Validate every supplied value before one parameterized update. This keeps
mixed valid and invalid edits atomic. Concurrent edits to the same field
remain last-write-wins.
