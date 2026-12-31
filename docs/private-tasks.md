# Private tasks and live updates

See the [authentication guide](authentication.md) for the session protocol,
storage details and limitations.

## What the user sees

A signed-out page shows no tasks. A user can explicitly open a local list,
sign in or register. Signing out hides all tasks without opening the local
list. Normal logout ends this browser session across its tabs and windows.
Other browsers, profiles and devices remain signed in.

A signed-in user sees a private account list shared across their authenticated
devices. If this browser has local tasks, offer an optional import showing the
destination account and the tasks to be imported. Signing in or registering alone must
never transmit local task data. Choosing **No** deletes the reviewed list locally. Signing out also deletes an unanswered list.

## Session choice

Use Firebase Authentication for sign-in and a revocable application session
for Express. Serve the UI and API on one origin.

| Option          | Tradeoff                                                                                                                                         |
| --------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| localStorage    | Persists across restarts and is readable by same-origin scripts. Stores the theme and a pending logout marker. No login tokens or private tasks. |
| sessionStorage  | Also script-readable and scoped to one tab. Independent tabs complicate sign-in and logout.                                                      |
| HttpOnly cookie | Shared by same-origin tabs, sent with same-origin EventSource and inaccessible to JavaScript. Requires CSRF protection and explicit expiry.      |

The [Firebase SDK](../frontend/src/identity.ts) handles passwords. Express
verifies a recent ID token, resolves the account and rotates the opaque cookie.
See [the sign-in sequence](authentication.md#one-sign-in-from-start-to-finish)
for cookie flags, lifetimes and CSRF. API responses use
`Cache-Control: private, no-store`. EventSource uses the cookie, so no
credentials appear in the stream URL.

An opaque cookie costs a session lookup and expired-row cleanup. It supports
per-device invalidation and live stream closure. A Firebase signed session
cookie is another viable choice but also needs server-side tracking for
selective logout of a single device.

## Local lists without accounts

There is no guest account, anonymous Firebase login, guest session, server
table for guests or automatic 30-day purge. While in local mode, keep task
operations in the browser. Do not start an account event stream or send task
data, counts or identifiers to APIs, logs, telemetry or crash reports.

Use IndexedDB for the local list. One read-write transaction coordinates
each edit or pending import transition across tabs. Recheck the generation
inside the transaction. Signal changes through BroadcastChannel without
including task data. Keep theme preferences in localStorage.
Explain that anyone using the same browser profile can open the local list.
It survives ordinary restarts but has no cross-device backup. Clearing site
data, eviction or ending private browsing may lose it. If durable storage is
unavailable, clearly offer memory-only mode. Never silently upload as fallback.
Account records never become guest tasks, even during disconnection or logout.

## Signed-in storage

PostgreSQL owns confirmed tasks. IndexedDB stores an encrypted record per
account and task, a separate encrypted revision and an encrypted outbox for
new tasks. The task record combines the confirmed version with any pending
edit or deletion and its synchronization state. Decrypted working copies
live in browser memory during a session. Logout removes access through the
application while retaining encrypted records for that account's next login.
See [what encryption protects](authentication.md#what-encryption-protects).

## Ownership and explicit import

- Only registered accounts have server owners. Give each a UUID, unique
  verified Firebase UID and list revision. Each session belongs to one owner.
- Keep the global task UUID primary key. Add an owner_id foreign key and an
  index on (owner_id, created_at DESC, id DESC). Derive ownership from the
  session on every operation. Return 401 when signed out and 404 for foreign
  tasks. Quarantine legacy shared rows pending explicit ownership confirmation.
- Give each local task a stable browser-generated source key. This is import
  metadata only. PostgreSQL generates every canonical task UUID and enforces
  uniqueness. Derive owner IDs from sessions and generate new IDs for imported tasks.

### Import protocol

1. Confirm the destination and import the whole guest list. In a transaction
   change the sole guest document to pending, with a stable batch key and
   opaque destination binding. Freeze all local writes to this list. Release
   the transaction before network I/O. A pending list cannot be displayed in guest
   mode, reimported by another account or restored from a stale tab.

2. Send the snapshot to POST /api/tasks/import. Check the session,
   CSRF token, size limits and every field. The session determines the
   destination. Preserve title, priority and completion. Allow identical titles. Use server creation timestamps.
3. In one PostgreSQL transaction write tasks, revision and durable receipts.
   Enforce unique (owner_id, source_key) and (owner_id, request_key) receipts
   with request fingerprints. A matching retry returns the prior import count.
   Reject conflicting key reuse. Retain receipts independently of task deletion
   so a delayed retry cannot resurrect a deleted task.
4. After the server confirms the complete batch, begin a new transaction and
   verify the matching pending generation. Remove the entire guest key,
   including source IDs, batch key and import metadata. Clear drafts, editor
   state and in-memory copies across tabs. Verify cleanup before declaring
   success. Keep only server-side receipts. Never clear unrelated preferences.
5. If the connection drops after commit, do not assume failure. Keep pending
   items hidden and reconcile the batch receipt on the next authenticated
   visit by the same account. The client repeats the import with the same
   request key and checks the count before cleanup. An unresolved failure
   leaves the list frozen for retry. Pending IndexedDB data
   remains accessible to someone inspecting the browser profile until removal.

Example: importing a local Buy milk into an account with Buy milk yields two
distinct database UUIDs. Replaying the same import still leaves two rows.

## Account writes and offline drafts

Creation normally tries the server first. Existing tasks use optimistic local
edits with conditional PATCH and DELETE. See [conflict handling](task-behavior.md#conflict-resolution)
and the [storage model](authentication.md#encrypted-snapshots-and-edits).

Waiting for the server alone cannot prevent duplicate POSTs after a lost
response. Disable repeat submission while pending and reuse a request key
on retry. Persist the account-scoped key, payload fingerprint and result
atomically with creation. Different intentional submissions get different
keys even when the titles match. On ambiguous failures reconcile before
offering another submission. Recheck the session before resuming retries for the original owner.

## Live updates across devices

The client writes through REST. The server sends change signals in one
direction, so a same-origin GET /api/events SSE stream is sufficient.
Firebase verifies identity. PostgreSQL remains authoritative for tasks.

1. Each task mutation and its owner's revision increment commit together.
   Publish a PostgreSQL notification containing an internal owner key and
   revision only. A rolled-back write must produce no event.
2. Each Express process keeps one dedicated LISTEN connection and routes
   changes to authenticated streams for that owner. Never hold a pooled
   database client per browser. Recheck active sessions during heartbeats.
3. Subscribe before fetching the initial snapshot. Send a ready event after
   subscription. GET /api/tasks returns a consistent list and revision from
   one snapshot. Keep the array response and expose revision in a header.
   Coalesce bursts, ignore stale responses and retry when a newer revision
   arrived during a fetch. Check the current owner and session-bound CSRF
   value before reconnecting and reject stream events for another owner.
4. Refetch on reconnect, visibility restoration and network recovery.
   LISTEN/NOTIFY has no durable replay. A lost listener closes the streams,
   triggering client reconnect and resync. Heartbeats also carry the current
   revision. Divergent edits require [conflict resolution](task-behavior.md#conflict-resolution).

### Logout and privacy

DELETE /api/session revokes only the current session and expires its cookie.
Close streams by session ID, not owner ID. Do not revoke Firebase refresh
tokens account-wide on normal logout. Task changes still fan out by owner.
Sign-out-everywhere deletes the current owner's application sessions.
Password changes are detected on subsequent Firebase status checks.
Check session validity inside write transactions before authorizing changes.

Explicitly opening guest mode after a successful migration starts empty.
An accepted import awaiting confirmation stays locked for reconciliation.

Immediately blank the initiating UI, discard drafts and in-memory task state,
abort pending fetches and close EventSource. Broadcast a reset across local
tabs. Ignore responses from older session generations. On other devices
process revocation events, 401s and session expiry the same way. Do not let
the browser automatically reopen a revoked stream.

An offline device cannot receive a remote logout instantly. A previously
authenticated open tab can access its encrypted list during disconnection.
Recheck the session before syncing or restoring a page from browser history.
If logout cannot reach the server, say so and
retry revocation. Never report sign-out as complete while offline.

## Zero-billing constraint

Keep cloud charges at zero. Use Firebase Auth Emulator for development and
CI, Spark only for live email/password authentication, and self-host Express,
PostgreSQL and SSE on existing hardware. Do not link billing, enable Blaze,
use SMS or provision paid infrastructure. If quotas are reached, surface the
limitation and stop. No automatic paid fallback. The following deployment
comparisons are informational only.

## Hosting decision and alternatives

- On the existing long-running Express process, use SSE with heartbeat,
  a no-buffering response hint, bounded reconnect backoff and connection limits.
  Confirm proxy streaming and account for HTTP/1.1 tab connection limits.
- On request-duration billing, an idle stream may keep compute billable.
  Cloud Run can share an instance across streams but has request timeouts.
  Firebase Hosting rewrites impose a 60-second timeout. Avoid assuming that
  Firebase Authentication provides free streaming.
- For a metered deployment, start with conditional GET and an owner-scoped
  ETag every 15–30 seconds while visible, plus refresh on focus and local
  tab notifications. Check authorization before returning 304. A 304 saves
  payload but still incurs a request. This trades immediacy for simplicity.
- For near-instant updates without persistent Express requests, evaluate
  Firebase Realtime Database as a per-user revision channel. This adds a
  second service, longer-lived Firebase access or a token bridge, access rules and
  reliable delivery from SQL. Budget bandwidth and connection overhead.

## Verification

The [test guide](../README.md#verification) lists the suites. Use separate
browser contexts for independent devices. Check the [security roadmap](security-roadmap.md)
before changing the deployment model.

### Required privacy regression

Create a guest task in tab A and open the list in tab B. Import into an
account that already has a same-title task. Verify two distinct server IDs,
no guest key or draft in either tab and no extra row on retry. Log out in A.
Verify A and B show no tasks, including after Back, reload and explicitly
reopening local mode. A different authenticated browser stays signed in.
Repeat with a lost acknowledgement and verify the pending list stays hidden
until reconciliation. Declined lists must be removed without uploading tasks.

## References

- [Firebase ID token verification](https://firebase.google.com/docs/auth/admin/verify-id-tokens)
- [Firebase session management](https://firebase.google.com/docs/auth/admin/manage-sessions)
- [Firebase persistence](https://firebase.google.com/docs/auth/web/auth-state-persistence)
- [OWASP session management](https://cheatsheetseries.owasp.org/cheatsheets/Session_Management_Cheat_Sheet.html)
- [PostgreSQL NOTIFY](https://www.postgresql.org/docs/current/sql-notify.html)
- [Cloud Run billing](https://cloud.google.com/run/pricing) and [request timeouts](https://docs.cloud.google.com/run/docs/configuring/request-timeout)
- [Firebase Hosting timeouts](https://firebase.google.com/docs/hosting/functions) and [cookies](https://firebase.google.com/docs/hosting/manage-cache)
- [Realtime Database billing](https://firebase.google.com/docs/database/usage/billing)
