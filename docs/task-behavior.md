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
values before executing the write. A malformed task ID returns 400. PATCH
and DELETE require If-Match (428 if missing, 400 if malformed). With a valid
version header, an absent or foreign task returns 404. A stale version on an
owned task returns 412. Errors include a code and message
and may identify a field.

## User flows

- Adding a task returns to All. Validation failures leave the draft editable.
- In an open signed-in tab, a disconnected submission, lost response or HTTP 429
  queues the new task in IndexedDB. It appears as **(not synced)** until the
  server confirms it. Pending creations are read-only. If a pending entry becomes
  unreadable or the server permanently rejects it, confirm **Discard** to remove
  the local copy. See [offline creation](authentication.md#offline-creation).
- Edit the title or priority from the row menu. Cancel discards the draft.
  Saving retains the task ID, creation time and completion state.
- Check a task to complete it. Uncheck to reopen. The All view includes both
  states. Active and Completed show only matching rows.
- Delete from any view. A queued account deletion shows **Deletion pending**
  until synchronization or conflict resolution.
- New tasks retry automatically with the same request key. Edits and deletions
  retry against the version you saw. Review any conflict before repeating the action.

## Conflict resolution

If a laptop changes medium priority to high while a phone saves low, the
laptop shows both versions at reconnect. The comparison highlights differences
in title, priority and completion. It appears even when the current filter
would hide that task. Other tasks continue to sync.

- **Keep mine** saves the complete local version against the reviewed server
  version. A newer competing edit requires review again.
- **Use server** discards the local draft and keeps the current server state.
- If you deleted the task locally, **Keep mine** deletes the reviewed server
  version. If someone deleted it remotely, **Keep mine** restores your edit
  as a new task with a new UUID. **Use server** accepts the deletion.

The same final values or two deletions converge without prompting. A conflict
stays pending across reloads until the user decides or both versions agree.
