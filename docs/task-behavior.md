# Task behavior

The [API contract](../backend/openapi.yaml) defines the HTTP formats.
The database assigns a UUID and creation timestamp. All fields are non-null.
Two tasks may have the same title. Creation order is newest first with ID
descending as the tie-breaker.

| Input     | Rule                                                                                                                                     |
| --------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| title     | Unicode letters, decimal digits and ordinary spaces. Trim leading and trailing spaces. Require 1–200 Unicode code points after trimming. |
| priority  | Exactly low, medium or high in lowercase. The UI preselects medium.                                                                      |
| completed | Boolean. New tasks always start incomplete.                                                                                              |

POST requires title and priority. PATCH requires at least one of the three
fields and preserves omitted fields. Reject unknown keys, nulls and invalid
values before executing the write. A malformed task ID returns 400. A valid
UUID with no matching task returns 404. Errors include a code and message
and may identify a field.

## User flows

- Adding a task returns to All. Validation failures leave the draft editable.
- In an open signed-in tab, a disconnected submission, lost response or HTTP 429
  queues the new task in IndexedDB. It appears as **(not synced)** until the
  server confirms it. Pending tasks are read-only. If a pending entry becomes
  unreadable or the server permanently rejects it, confirm **Discard** to remove
  the local copy. See [offline creation](authentication.md#offline-creation).
- Edit the title or priority from the row menu. Cancel discards the draft.
  Saving retains the task ID, creation time and completion state.
- Check a task to complete it. Uncheck to reopen. The All view includes both
  states. Active and Completed show only matching rows.
- Delete from any view. Remove the row after the server confirms deletion.
- New tasks retry automatically with the same request key. For an interrupted
  edit or deletion, check the refreshed list before repeating the action.
