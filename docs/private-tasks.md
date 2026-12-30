# Private tasks and live updates

Proposed design · 2026-12-31 · No runtime changes yet

## What the user sees

A signed-out page shows no tasks. A user can explicitly open a local list,
sign in or register. Signing out hides all tasks without opening the local
list. Normal logout ends this browser session across its tabs and windows.
Other browsers, profiles and devices remain signed in.

A signed-in user sees a private account list shared across their authenticated
devices. If this browser has local tasks, offer an optional import showing the
destination account and item count. Signing in or registering alone must
never transmit local task data. Declining leaves the local list intact.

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
   including login, logout and imports. Reject unexpected content types.
   Never put credentials in stream URLs. Return private responses with
   Cache-Control: private, no-store. Do not cache task data in a service worker.
4. Resolve sessions on protected calls and stream open. Reject expired or
   revoked sessions. With Remember Me, persist the cookie for up to seven days. Otherwise use a session cookie with a 12-hour server maximum. Browser session restoration can preserve session cookies. Recheck
   Firebase account status and revocation on a bounded schedule, including
   on active streams. Local session revocation is immediate at the server.
   A custom session will not inherit Firebase revocation automatically.

An opaque cookie costs a session lookup and expired-row cleanup. It supports
per-device invalidation and live stream closure. A Firebase signed session
cookie is another viable choice but also needs server-side tracking for
selective logout of a single device.

## Local lists without accounts

There is no guest account, anonymous Firebase login, guest session, server
table for guests or automatic 30-day purge. While in local mode, keep task
operations in the browser. Do not start an account event stream or send task
data, counts or identifiers to APIs, logs, telemetry or crash reports.

Use [localStorage](https://developer.mozilla.org/en-US/docs/Web/API/Window/localStorage)
for a small guest list that survives browser restarts. Store a single versioned
JSON document under a dedicated key, separate from the theme. Do not duplicate
tasks in sessionStorage, IndexedDB, browser history or caches. sessionStorage
is tab-specific. IndexedDB adds value if large lists or complex transactions
later make synchronous whole-list writes too expensive.

Serialize guest writes, import transitions and cleanup across tabs with
[Web Locks](https://developer.mozilla.org/en-US/docs/Web/API/Web_Locks_API).
Inside the lock reread current storage, validate the list generation and state,
then replace the document once or remove its key. Never let an obsolete tab
recreate a removed list. Use fresh list IDs on explicit creation. Signal
changes without task data through BroadcastChannel and storage events.
Recheck on restoration. If coordination or storage fails, fail closed on import,
warn about unsaved changes and never silently discard a draft.

Explain that anyone using the same browser profile can open the local list.
It survives ordinary restarts but has no cross-device backup. Clearing site
data, eviction or ending private browsing may lose it. If durable storage is
unavailable, clearly offer memory-only mode. Never silently upload as fallback.
Keep account tasks exclusively in memory on the client. Do not copy them into
local mode on logout or connection failure.

## Ownership and explicit import

- Only registered accounts have server owners. Give each a UUID, unique
  verified Firebase UID and list revision. Each session belongs to one owner.
- Keep the global task UUID primary key. Add an owner_id foreign key and an
  index on (owner_id, created_at DESC, id DESC). Derive ownership from the
  session on every operation. Return 401 when signed out and 404 for foreign
  tasks. Quarantine legacy shared rows pending explicit ownership confirmation.
- Give each local task a stable browser-generated source key. This is import
  metadata only. PostgreSQL generates every canonical task UUID and enforces
  uniqueness. Never accept client-supplied database IDs or owner IDs.

### Import protocol

1. Confirm the destination and import the whole guest list. Under the lock
   change the sole guest document to pending, with a stable batch key and
   opaque destination binding. Freeze all local writes to this list. Release
   the lock before network I/O. A pending list cannot be displayed in guest
   mode, reimported by another account or restored from a stale tab.

2. Send the snapshot to POST /api/tasks/import. Check session, CSRF, intended
   destination, size limits and every field. Preserve title, priority and
   completion. Allow identical titles. Use server creation timestamps.
3. In one PostgreSQL transaction write tasks, revision and durable receipts.
   Enforce unique (owner_id, source_key) and (owner_id, batch_key) receipts
   with request fingerprints. A matching retry returns the prior mapping.
   Reject conflicting key reuse. Retain receipts independently of task deletion
   so a delayed retry cannot resurrect a deleted task.
4. After the server confirms the complete batch, reacquire the lock and
   verify the matching pending generation. Remove the entire guest key,
   including source IDs, batch key and import metadata. Clear drafts, editor
   state and in-memory copies across tabs. Verify cleanup before declaring
   success. Keep only server-side receipts. Never clear unrelated preferences.
5. If the connection drops after commit, do not assume failure. Keep pending
   items hidden and reconcile the batch receipt on the next authenticated
   visit by the same account. A confirmed commit triggers cleanup even if
   the original HTTP response was lost. A confirmed rollback allows recovery.
   If cleanup fails, report that it is incomplete and retry. Never silently
   restore the list on logout. The browser cannot guarantee immediate local
   erasure when it crashes or storage is unavailable. Pending localStorage
   remains accessible to someone inspecting the browser profile until removal.

Example: importing a local Buy milk into an account with Buy milk yields two
distinct database UUIDs. Replaying the same import still leaves two rows.

## Server-first account writes

React may show a pending indicator and keep a draft. Do not optimistically
insert, edit, toggle or remove a saved row. Send the mutation first. On
success reconcile by canonical UUID and revision, or fetch the latest list.
A committed SSE refresh can arrive before the HTTP response. Never append
a second copy or overwrite a newer snapshot with an older response.

Waiting for the server alone cannot prevent duplicate POSTs after a lost
response. Disable repeat submission while pending and reuse a request key
on retry. Persist the account-scoped key, payload fingerprint and result
atomically with creation. Different intentional submissions get different
keys even when the titles match. On ambiguous failures reconcile before
offering another submission. Never retry across a session change.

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

DELETE /api/session revokes only the current session and expires its cookie.
Close streams by session ID, not owner ID. Do not revoke Firebase refresh
tokens account-wide on normal logout. Task changes still fan out by owner.
Support selective session revocation separately. Password changes and an
explicit sign-out-everywhere action revoke all account sessions.
Check session validity inside write transactions before authorizing changes.

Before awaiting logout, unmount task views, counts, search results, open
dialogs and drafts. Clear private state in every affected tab, including
any in-memory copy of previously imported tasks. Never hydrate a local list
on logout. Explicitly opening guest mode after a successful migration starts
empty. Only an unimported list can be reopened deliberately. Prevent a
late fetch, queued save, SSE message, reload or history navigation from
restoring old tasks. Require a new valid session for all account API access.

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
retry revocation. Never report sign-out as complete while offline.

## Zero-billing constraint

Keep cloud charges at zero. Use Firebase Auth Emulator for development and
CI, Spark only for live email/password authentication, and self-host Express,
PostgreSQL and SSE on existing hardware. Do not link billing, enable Blaze,
use SMS or provision paid infrastructure. If quotas are reached, surface the
limitation and stop. No automatic paid fallback. The following deployment
comparisons are informational only.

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

1. Conductor and backend define the session, local import, event and error
   contracts. Add ordered migrations and test upgrades from the shared schema.
2. Backend enforces ownership and transactional transfer. Frontend implements
   sign-in, import confirmation and session resets. Use the Firebase emulator.
3. Add streaming and reconnect reconciliation. Select a deployment transport
   after measuring expected active minutes, concurrent clients and costs.
4. Verify Alice and Bob cannot access each other's tasks or events. Cover
   concurrent imports, duplicate titles, lost responses, stale requests,
   expired cookies and logout across tabs while a second device stays signed in, local-only guest writes with zero task traffic, server-first UI and lost acknowledgements. Use two independent browser
   contexts for separate devices. Exercise missed events and listener restarts.
5. Before deployment, measure change visibility and logout delay, inspect
   private response caching and document local storage limitations and recovery.

### Required privacy regression

Create a guest task in tab A and open the list in tab B. Import into an
account that already has a same-title task. Verify two distinct server IDs,
no guest key or draft in either tab and no extra row on retry. Log out in A.
Verify A and B show no tasks, including after Back, reload and explicitly
reopening local mode. A different authenticated browser stays signed in.
Repeat with a lost acknowledgement and verify the pending list stays hidden
until reconciliation. Declined imports must remain local and recoverable.

## References

- [Firebase ID token verification](https://firebase.google.com/docs/auth/admin/verify-id-tokens)
- [Firebase session management](https://firebase.google.com/docs/auth/admin/manage-sessions)
- [Firebase persistence](https://firebase.google.com/docs/auth/web/auth-state-persistence)
- [OWASP session management](https://cheatsheetseries.owasp.org/cheatsheets/Session_Management_Cheat_Sheet.html)
- [PostgreSQL NOTIFY](https://www.postgresql.org/docs/current/sql-notify.html)
- [Cloud Run billing](https://cloud.google.com/run/pricing) and [request timeouts](https://docs.cloud.google.com/run/docs/configuring/request-timeout)
- [Firebase Hosting timeouts](https://firebase.google.com/docs/hosting/functions) and [cookies](https://firebase.google.com/docs/hosting/manage-cache)
- [Realtime Database billing](https://firebase.google.com/docs/database/usage/billing)
