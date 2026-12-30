# Private tasks and live updates

Proposed design · 2026-12-31 · No runtime changes yet

## What the user sees

A signed-out page shows no tasks. The user can sign in, register or explicitly
start a fresh guest list. Guest mode is a separate, temporary identity. Signing
out never falls back to an old guest list. A signed-in user sees one private
list shared by their authenticated devices.

On this browser, a guest who registers or signs in sees a prompt naming the
destination account and the number of tasks to bring over. Confirming adds
those tasks alongside any existing ones. This prompt protects people sharing
a computer. Do not show either list to the other identity during the transition.
Offer a way to cancel without losing the guest session.

## Session choice

Use Firebase Authentication for sign-in and a revocable application session
for Express. Serve the UI and API on one origin.

| Option          | Tradeoff                                                                                                                                    |
| --------------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| localStorage    | Persists across restarts and is readable by same-origin scripts. Keep the theme here, never the login token or private tasks.               |
| sessionStorage  | Also script-readable and scoped to one tab. Independent tabs complicate sign-in and logout.                                                 |
| HttpOnly cookie | Shared by same-origin tabs, sent with same-origin EventSource and inaccessible to JavaScript. Requires CSRF protection and explicit expiry. |

1. Configure Firebase Web Auth with in-memory persistence. After interactive
   login, send a fresh ID token to POST /api/session over HTTPS. Verify with
   the Firebase Admin SDK, including revocation and recent authentication.
   Use verified UID as the identity key. Require verified email for password
   accounts before granting access or transferring tasks.
2. Resolve the UID to an internal owner UUID using a unique index. Issue a
   random opaque session ID in a Secure, HttpOnly, SameSite=Lax, host-only
   cookie with Path=/. Store only a digest on the server. Rotate on login
   and account change. Clear the temporary Firebase client sign-in after
   successful exchange. Use __session if deployed behind Firebase Hosting.
3. Apply origin checks and session-bound CSRF protection to all mutations,
   including login, logout and guest claims. Reject unexpected content types.
   Never put credentials in stream URLs. Return private responses with
   Cache-Control: private, no-store. Do not cache task data in a service worker.
4. Resolve sessions on protected calls and stream open. Reject expired or
   revoked sessions. Plan for a seven-day absolute lifetime and recheck
   Firebase account status and revocation on a bounded schedule, including
   on active streams. Local session revocation is immediate at the server.
   A custom session will not inherit Firebase revocation automatically.

An opaque cookie costs a session lookup and expired-row cleanup. It supports
per-device invalidation and live stream closure. A Firebase signed session
cookie is another viable choice but also needs server-side tracking for
selective logout of a single device.

## Ownership and guest migration

- owners contains a UUID primary key, kind (guest or account), unique
  nullable firebase_uid, lifecycle status and a monotonically increasing
  list revision. Only account owners have a Firebase UID.
- sessions links each session digest to one owner and records creation,
  expiration and revocation. A guest gets a limited session through
  POST /api/guest. A lost or expired guest cookie cannot identify the guest
  on another device. Explain this before use and decide guest retention
  before shipping. Apply quotas to guest creation and writes.
- tasks keeps its global UUID primary key and gains an owner_id foreign key
  and an index on (owner_id, created_at DESC, id DESC). Only PostgreSQL
  generates task IDs. Reject client-supplied IDs and ownership fields.
  Derive the owner from the session on every operation, including GET,
  PATCH and DELETE. Return 401 when signed out and 404 for a foreign task.
- The original shared rows have no proof of ownership. Quarantine them
  during migration, preserve a backup and assign them only after explicit
  ownership confirmation. Never let the first registrant claim them.

### Transfer without copying

Example: a guest and an existing account each have a task called Buy milk.
Both rows already have distinct IDs. After transfer the account has both
rows with their original IDs, priorities, dates and completion states.

Verify the destination account and current guest session together. Bind
confirmation to both identities. Use one checked-out PostgreSQL client for
the entire transaction. Lock the owner rows in stable order, recheck that
the guest has not been claimed and serialize all guest writes against that
same lock. Then run the following operation with server-resolved parameters.

```sql
UPDATE tasks SET owner_id = $1 WHERE owner_id = $2;
```

Record the consumed guest identity and destination, revoke guest sessions,
increment the destination revision, create the account session and notify
both owners in the same transaction. Commit before setting the new cookie.
Roll back on failure. Never insert a copy or deduplicate by title.

Concurrent claims can succeed for only one destination. A retried claim
must never transfer from an already claimed owner. If the response is lost,
a fresh login to the successful destination recovers the merged list. An
old guest cookie alone grants no access. A racing guest write either commits
before transfer and moves with it, or fails after the lock is released.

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
   arrived during a fetch. Use an opaque session generation to prevent an
   old tab acting as a newly signed-in account after cookie rotation.
4. Refetch on reconnect, visibility restoration and network recovery.
   LISTEN/NOTIFY has no durable replay. After listener failure, reconnect
   and force a resync of attached clients. Periodically reconcile revisions
   to recover silently missed changes. Concurrent same-field edits retain
   the current last-write-wins behavior.

### Logout and privacy

Proposed default: sign out everywhere. Revoke all of the account's sessions
on the server and notify all processes to close associated streams. Provide
a separate device-only option if desired. Check session validity on writes
inside the transaction so revoked credentials cannot authorize later changes.

Immediately blank the initiating UI, discard drafts and in-memory task state,
abort pending fetches and close EventSource. Broadcast a reset across local
tabs. Ignore responses from older session generations. On other devices
process revocation events, 401s and session expiry the same way. Do not let
the browser automatically reopen a revoked stream.

An offline device cannot receive a remote logout instantly. Hide private
content on disconnect, page hide or expired heartbeat lease and require fresh
session validation before showing it again, including back/forward cache
restores. Set an explicit visibility lease, initially 60 seconds for SSE
with 20-second heartbeats. If logout cannot reach the server, say so and
retry revocation. Never report global sign-out as complete while offline.

## Hosting decision

- On the existing long-running Express process, use SSE with heartbeat,
  proxy buffering disabled, bounded reconnect backoff and connection limits.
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
  second service, Firebase client auth or a token bridge, access rules and
  reliable delivery from SQL. Budget bandwidth and connection overhead.

## Delivery and verification

1. Conductor and backend define the session, guest claim, event and error
   contracts. Add ordered migrations and test upgrades from the shared schema.
2. Backend enforces ownership and transactional transfer. Frontend implements
   sign-in, guest confirmation and session resets. Use the Firebase emulator.
3. Add streaming and reconnect reconciliation. Select a deployment transport
   after measuring expected active minutes, concurrent clients and costs.
4. Verify Alice and Bob cannot access each other's tasks or events. Cover
   concurrent claims, duplicate titles, lost responses, stale requests,
   expired cookies and logout across tabs. Use two independent browser
   contexts for separate devices. Exercise missed events and listener restarts.
5. Before deployment, measure change visibility and logout delay, inspect
   private response caching and document guest expiration and recovery.

## References

- [Firebase ID token verification](https://firebase.google.com/docs/auth/admin/verify-id-tokens)
- [Firebase session management](https://firebase.google.com/docs/auth/admin/manage-sessions)
- [Firebase persistence](https://firebase.google.com/docs/auth/web/auth-state-persistence)
- [OWASP session management](https://cheatsheetseries.owasp.org/cheatsheets/Session_Management_Cheat_Sheet.html)
- [PostgreSQL NOTIFY](https://www.postgresql.org/docs/current/sql-notify.html)
- [Cloud Run billing](https://cloud.google.com/run/pricing) and [request timeouts](https://docs.cloud.google.com/run/docs/configuring/request-timeout)
- [Firebase Hosting timeouts](https://firebase.google.com/docs/hosting/functions) and [cookies](https://firebase.google.com/docs/hosting/manage-cache)
- [Realtime Database billing](https://firebase.google.com/docs/database/usage/billing)
