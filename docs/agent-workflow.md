# How Taskforce used Codex agents

Taskforce began as a deliberate multi-agent experiment. The project owner
chose TypeScript and PostgreSQL, supplied the design reference, set privacy
and zero-billing constraints, and decided when to add tests, publish branches
and enable live authentication. Agents implemented and challenged those
decisions. The owner retained release authority.

## What the development record shows

The [team instructions](../AGENTS.md) describe the intended workflow.
Commit IDs below identify examples in local Git history. Role assignments
and review observations also draw on the development conversation. A Git
author field alone does not identify which agent wrote a change.

| Responsibility          | How work was divided                                                                                                                                                                                                      |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Conductor               | Defined interfaces, assigned checkouts, owned shared dependencies and runtime wiring, reviewed diffs, integrated commits and ran the combined checks.                                                                     |
| Frontend                | Built React interactions and the typed client (199135d), then worked on offline editing and conflict choices (0aa4759).                                                                                                   |
| Backend                 | Implemented validation, Express handlers and PostgreSQL storage (2b5356e), including conditional writes in a later iteration (42aba52).                                                                                   |
| API and OpenAPI         | The backend drafted the original [contract](../backend/openapi.yaml) in b0c6147. The conductor coordinated changes across consumers and handled the password proxy retirement. This role could overlap with backend work. |
| Testing                 | Independently exercised UI and SQL persistence (5a5be6f) and later device conflicts (b32126e). Implementation agents also contributed targeted coverage, including cache upgrades (567f7f9).                              |
| Technical documentation | The conductor recorded decisions and coordinated documentation with implementation. A documentation specialist checked existing claims against source and drafted the security roadmap during hardening.                  |
| Independent review      | A non-author reviewed a local change summary and diff against a named base. Findings went back for fixes and another review. Local approval grants no GitHub permissions.                                                 |

### From contract to integration

The original API contract preceded the client, server and browser tests.
Separate Git worktrees let specialists work on their own branches while the
conductor managed the integration branch. OpenAPI defined wire formats and
status codes. [Task behavior](task-behavior.md) supplied semantics such as
what to show when a write conflicts. Neither document alone specifies the
whole browser experience.

For example, versioned edits required agreement on conditional requests,
a server-side version check, UI choices and tests with two browser contexts.
The separate changes converged in 659eac4. Review prompted additional work on
damaged caches, interrupted restores and retries (c587904, 0ede9ba, a8b03ed).
A successful write with a lost response had to be distinguished from a
write that never happened.

During the Firebase refactor, the conductor saved the OpenAPI baseline at
f887937 and shared the public settings response and session exchange with
the client and testing agents. They worked in parallel while the conductor
owned Express, headers and the lockfile. A separate checkout was reused for
documentation. Assigning files explicitly kept the SDK implementation and
the tests independent. Changes to a shared interface required coordination
before integration. The conductor compared the final spec with the baseline
outside the changed identity operation.

### Verification and release

The [pre-push rules](coding-standards.md) apply to the integrated commit.
Install locked dependencies and Chromium, then run `npm run check`. This
covers formatting, lint, strict typing, OpenAPI validation, production
builds and Vitest, including Chromium, the Auth emulator and disposable
PostgreSQL. Review links, whitespace, the diff and generated output too.
A worker's scoped check cannot establish that its consumers still work.

The [GitHub Actions workflow](../.github/workflows/ci.yml) repeats checks
on pushes and pull requests. It does not deploy. For the earlier integration
release, the owner requested pushing integration first and updating main
only after CI passed. Each new publication needs its own authorization.

## Retrospective observations

- Functional roles worked well once the API was agreed. A cross-layer feature
  such as offline sync still needed one person or agent to follow the full
  sequence across tabs, storage, HTTP and SQL. Giving one specialist a bounded
  feature can reduce handoffs when those interfaces are changing together.
- Parallel work duplicated context. Each specialist needed the same ownership,
  emulator and privacy constraints. Short interface briefs and shared documents
  help control token use. No reliable per-agent token totals, elapsed-time
  comparison or productivity measurements are available.
- Parallel development and parallel test execution have different costs.
  Disposable PostgreSQL clusters collided over ports. Commit f887937 serialized
  Vitest files while retaining isolated databases. Independent test design and
  a combined run remain valuable even when execution is serial.
- Human review determined which trade-offs were acceptable, including keeping
  guests local and requiring explicit import consent. Automated checks cannot
  decide those product boundaries or establish security against every threat.
