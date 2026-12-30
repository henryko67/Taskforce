# Task behavior

**Draft for contract review.** The four operations are in scope. The field
rules and HTTP details below are proposals for the first OpenAPI document.

## Data model

| Field | PostgreSQL | Rule |
| --- | --- | --- |
| id | uuid | Server-generated primary key, immutable |
| title | text | Trim on input. Require 1–200 Unicode code points after trimming |
| completed | boolean | Required, defaults to false |
| created_at | timestamptz | Database creation time, exposed as createdAt in UTC |

Use NOT NULL for every field. Add a database check for nonblank titles and
the length limit. Enforce trimming in the API too. Allow repeated titles
because two tasks can describe the same errand. Order by creation time
descending and use the ID as a stable tie-breaker.

## Acceptance examples

| User action | Proposed HTTP behavior | Observable result |
| --- | --- | --- |
| Open an empty list | GET /api/tasks returns 200 and [] | Show an empty state after loading |
| Submit “  Buy milk  ” | POST /api/tasks returns 201 and the saved task | Show “Buy milk” once, incomplete, and clear the draft |
| Submit whitespace or 201 characters | Reject invalid input with 400 if sent | Preserve the draft and explain the limit |
| Complete an existing task | PATCH /api/tasks/{id} with completed set to true returns 200 and the saved task | Mark it complete. Repeating the request leaves it complete |
| Delete a task | DELETE /api/tasks/{id} returns 204 with no body | Remove only that row, including after refresh |
| Act on a missing task | A valid but unknown ID returns 404 | Explain that the list changed and offer a refresh |

Reject malformed IDs, unknown write fields and invalid types with 400.
Return a consistent JSON error object with a machine-readable code and
a user-safe message. Keep database errors and stack traces out of responses.

## Failure cases

- A failed list request should offer retry. An empty state would imply success.
- A failed create should preserve the draft. Avoid automatic POST retries
  because the first request may already have committed.
- A failed completion or deletion should leave the row available for recovery.
- Test both 200 and 201 code points, including supplementary Unicode characters.

Reopening, editing, priorities, accounts and multi-user synchronization are
outside this first slice. Review those separately before extending the contract.
