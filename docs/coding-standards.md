# Coding standards

These rules apply to every contributor, including agents.

## Before every push

**Run tests on the exact commit you intend to push.** The conductor owns
pushes. A passing run on a worker branch cannot establish that a merge works.

1. Verify the checkout, branch, clean working tree and commit with
   `git status --short --branch` and `git rev-parse HEAD`. Review the outgoing
   diff for unrelated files, secrets and generated output.
2. Install from the committed lockfile. Run formatting checks, lint, strict
   type checking, the full Vitest suite and the production build. Include
   PostgreSQL integration tests against a disposable database.
3. For API changes, validate OpenAPI and compare live responses with the spec.
   For user-visible changes, exercise the affected flow in a browser.
4. Record the commit, commands, results and any failures in the handoff.
   If a check fails, is skipped or cannot run, stop the push and report why.
   Fix the issue and rerun the checks. A new commit requires a fresh run.
5. Push only the reviewed branch when authorized. Never bypass checks or
   force-push shared history. CI repeats the checks after push.

The repository has no runnable application or test scripts yet. Until the
conductor wires them up, report this gap explicitly. For documentation,
check links, examples and whitespace locally. These checks do not replace
the test gate or authorize a push.

## TypeScript and formatting

- Enable strict mode. Prefer inferred local types and explicit types at public
  boundaries. Parse external data as unknown and narrow it with validation.
- Use two spaces, single quotes, semicolons, trailing commas where supported
  and a 100-column formatting target. Let Prettier handle layout and ESLint
  catch code issues once configured.
- Use PascalCase for React components and types, camelCase for functions,
  variables and JSON fields, and snake_case for SQL identifiers. Map names at
  the database boundary. Name hooks with the use prefix.
- Prefer const, named exports and small functions with one responsibility.
  Explain surprising constraints in comments. Remove dead code and debug logs.

## Layer boundaries

- Use semantic controls, visible focus and accessible names. Keep API calls
  in the client module and handle pending, empty, success and failure states.
- Validate every write on the server. Use parameterized SQL. Put schema
  changes in new versioned migrations. Keep applied migrations immutable.
- Never commit credentials, local database files or real user data. Use
  disposable fixtures and refuse destructive tests against shared databases.

## Tests and review

- Add behavior tests with each feature and a regression test for each bug fix.
  Assert user-visible outcomes or HTTP responses. Avoid sleeps and assumptions
  about execution order.
- Use Testing Library for React and Supertest for Express. Include failure
  paths and verify database effects. Keep tests independent and clean up fixtures.
- Keep commits focused. Explain the reason for the change in the commit body
  or handoff. For consequential choices, add a [decision record](decisions.md)
  with alternatives, costs and evidence before merging.
