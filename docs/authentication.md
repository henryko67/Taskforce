# Authentication and authorization

[The API contract](../backend/openapi.yaml) describes the wire format. The
[privacy design](private-tasks.md) explains why the application has both local
and signed-in modes. The two modes never share a task cache.

## Development and live authentication

Run `npm run dev` for the loopback-only demo. It uses a demo project on port 9098. The separate test emulator runs on 9099. [Emulated tokens](https://firebase.google.com/docs/emulator-suite/connect_auth)
are unsigned. Never trust these outside a throwaway local environment. Each
emulator starts with fresh accounts. Guest data remains in the browser. The
development SQL cluster is separate from the live cluster and may contain
orphaned demo tasks after an emulator restart.

For live Firebase, enable only Email/Password in the intended Spark project.
Use an owner-readable, ignored `.env` at the checkout root with
`FIREBASE_PROJECT_ID` and `FIREBASE_WEB_API_KEY`. Provide
[Firebase Admin Application Default Credentials](https://firebase.google.com/docs/admin/setup)
with access to look up Firebase Auth users in that project. Where file-based
credentials are necessary, set `GOOGLE_APPLICATION_CREDENTIALS` to a private
absolute path outside the repository. Firebase CLI login alone does not
configure the Admin SDK. Never use a VITE_ prefix for secrets.

Run `npm run build` then `npm start`. The live entry point checks Admin access
before opening a database. The server binds to loopback. For any deployment
beyond the developer machine, require HTTPS, secure cookies, a trusted origin
and explicit proxy configuration. Never log request bodies, headers, provider
URLs, verification links, reset codes or environment files. No hosting,
paid cloud database or SMS service is required.

## One sign-in from start to finish

1. The browser gets a pre-login HttpOnly nonce and a CSRF value from
   GET /api/session. This creates no owner or guest record.
2. [The browser](../frontend/src/identity.ts) reads public configuration from
   GET /api/identity (`projectId`, `apiKey` and `emulatorUrl`, null in live mode).
   The [Firebase web key](https://firebase.google.com/docs/projects/api-keys)
   identifies the project. It grants no Admin privileges. Keep service account
   credentials exclusively on the server.
3. The [Firebase client SDK](https://firebase.google.com/docs/auth/web/password-auth)
   handles registration, password sign-in, verification mail and reset requests
   directly. [In-memory persistence](https://firebase.google.com/docs/auth/web/auth-state-persistence)
   and SDK sign-out after each flow keep Firebase sign-in separate from Remember Me.
   Only a verified login proceeds to POST /api/session with `idToken` and
   `remember`. [Admin verification](../identity.ts) checks the token, revocation,
   authentication age (at most five minutes with limited clock skew), verified
   email and current account status. Express resolves the UID to an owner and
   rotates the host-only `__session` cookie (HttpOnly, SameSite=Lax, Path=/).
   Secure is omitted for loopback HTTP. PostgreSQL stores only a digest of the
   random session identifier.
4. A remembered session lasts at most seven days. Otherwise the browser session
   cookie has a twelve-hour server limit. The browser can restore session cookies
   after restarting. Each new account session gets a fresh CSRF value in memory.
5. [Session middleware](../backend/session.ts) checks the database and rechecks
   Firebase on use after one minute. A password change therefore has a detection
   window. A revoked session cannot open a stream or read or write tasks. A
   foreign task ID returns 404. Every mutation requires an exact Origin and the
   cookie-bound X-CSRF-Token. Task creation and import also require a UUID
   Idempotency-Key.

[Helmet](../runtime.ts) restricts connections to the same origin plus
`https://identitytoolkit.googleapis.com` in live mode or the configured
loopback Auth emulator in demo and test modes. A CSP violation during login
is a reason to check the destination and SDK configuration before changing
the allowlist. Never use a wildcard to work around it. Scripts and form
actions are restricted to the same origin. Base URLs, embedded objects
and framing are blocked. Only Swagger resources and SVG files receive
an inline style exception.

## Logout and live updates

After a successful session exchange, the signing-in tab broadcasts only the word
`login`. Each sibling tab checks `GET /api/session` with its shared HttpOnly cookie
before opening the account. Restoring a session never rebroadcasts the event.
Logout uses a separate `reset` signal to hide tasks immediately, even while
the server is still processing the sign-out. A pending logout takes priority.

A normal logout revokes the current session only. Sign out everywhere revokes
every session for the same owner. React aborts requests, clears the task UI
and signals sibling tabs via BroadcastChannel. A database trigger tells Express
to close the affected streams. Offline logout hides the list immediately.
A nonsecret localStorage marker tells the next open tab to finish revocation
before restoring a session. If storage is blocked, keep the signing-out tab
open until it reconnects. Offline revocation cannot reach the server immediately.

The server uses one checked-out LISTEN connection per active Express instance.
Task transactions advance an owner revision and publish a notification.
[EventSource](../frontend/src/api.ts) carries revisions, never task titles.
Authenticated GETs return the task list and X-Revision in a consistent snapshot.
The client refreshes on newer revisions, reconnects and periodically reconciles.
An already signed-in tab can keep working while disconnected. It cannot learn
about a remote logout until it reconnects. A fresh page load, session check
and sync require a connection. No background worker runs after the last tab closes.

## Offline creation

Pending creates are read-only until the server assigns a UUID. Previously
synced tasks remain editable. Both show **(not synced)** when changes are pending.

[The outbox](../frontend/src/outbox.ts) holds up to 100 unsynced tasks per
account in IndexedDB. AES-GCM binds each encrypted payload to the owner and
request UUID. The account key comes from the authenticated session and stays
in memory on the client. Storage still reveals identifiers and retry timing.
This protects against casual inspection after logout. It cannot defend against
scripts running in a signed-in page. Clearing browser storage loses unsent tasks.
Signing out leaves encrypted pending records recoverable by the same account.

Tabs signal changes without sending task data. After a session check and SSE
reconnection the client checks receipts, retries outstanding creates with their
original keys and removes confirmed entries. Network failures back off. A 429
pauses uploads across tabs for the Retry-After interval. All devices share a
[20-token creation bucket](decisions.md#adr-013--task-creation-token-bucket--2026-12-31)
that refills at one token per second. Guest imports retain their separate limit
of 5 attempts per account per 60-second window. Each server process also limits
each IP to 600 API requests per minute.
These application limits bound writes. A public deployment still needs upstream
traffic filtering for distributed floods.

## Encrypted snapshots and edits

[Task records](../frontend/src/task-records.ts) use IndexedDB database
`taskforce-cache`, version 2. The `tasks` store has one entry per pair of
owner UUID and task UUID. The confirmed task and its latest pending change
share an AES-GCM payload. A pending deletion or a conflict with a remote
deletion keeps its record until resolved. The `revisions` store holds the
encrypted list revision separately. New tasks awaiting their first server ID
remain in the creation outbox.

Each write uses a fresh 96-bit nonce. Authenticated data binds each payload to
its purpose, owner and, for task records, task ID. Task content stays encrypted
on disk. Record counts, identifiers and approximate sizes are visible. The
account key and decrypted working data stay in memory during the session.
Signing out hides tasks and leaves encrypted records recoverable by the same
account. Someone using an unlocked offline tab can still see its tasks.

The browser upgrades an older snapshot on that owner's next authenticated
visit. It saves the records and revision and removes that owner's legacy
snapshot in one transaction. Other accounts migrate when they return. Refresh
older open tabs after upgrading. An older client cannot open the v2 database.

If local storage fails, the server list remains readable. **Reset local cache**
requires confirmation and removes this account's cached list, unsynced edits
and pending deletions. It leaves pending creations and guest tasks alone.
Refresh online to fetch the account list again.

### What encryption protects

Both the outbox and task cache import the authenticated session response's
`outboxKey` as a non-extractable AES-GCM CryptoKey. Taskforce never writes
the raw key to browser storage. The raw value still reaches JavaScript.
Session teardown drops the working state and abort clears the task decryption
cache. Garbage collection provides no guarantee of immediate memory erasure.
The protection is against reading an inactive profile's account records
without its key. A valid session can fetch the key again. XSS in a signed-in
tab, access to a running browser or control of the server defeats that boundary.

PostgreSQL stores `owners.outbox_key` alongside plaintext account tasks and
[creation receipts](database.md). A database dump exposes those tasks and
the keys needed to read any corresponding encrypted records also obtained
from a browser. Separating keys could help protect browser-only drafts in
that combined compromise. It would leave the database tasks exposed and
introduce key backup, recovery and migration risks for unsynced changes.
For a trusted local machine we accept this trade-off. This is not end-to-end
encryption. Revisit the threat model before hosting or rotating keys.

## Browser data and guest imports

Taskforce uses localStorage for the theme and an outstanding logout marker.
Its derived session tag cannot authorize a request. Taskforce stores no
credentials or task contents there or in sessionStorage.
[IndexedDB](../frontend/src/guest.ts) holds one local list and any pending
import marker. Anyone sharing that profile can open a guest list before sign-in.
Choosing **No** deletes the reviewed list. Explicitly signing out in this
browser also deletes an unanswered list. Both actions preserve pending imports.
Automatic expiry, session rotation and revocation from another device do not
delete guest data on this browser.
A guest can work without a server after the application loads. An initial
session check may contact Express. Guest task contents never leave the browser
before confirmation.

Import freezes a snapshot with a destination and retry key in one transaction.
The server validates up to 500 records, issues new UUIDs and commits all rows
and receipts together. Identical titles are valid. Replaying the same key
returns the committed result, and a source receipt prevents copying the same
record under another retry key for the same owner. Only after confirmation
does IndexedDB delete the entire snapshot. Lost acknowledgements leave it
locked until the same account reconciles it. Local records are removed at
the application level. Browser storage does not promise forensic erasure.

## Email action links

For live accounts, open the newest verification email, complete the confirmation
on Firebase's hosted page and return to sign in. After the SDK accepts a password, React checks
the verified flag. An unverified user sees a verification prompt before any
session exchange. Express independently rejects unverified tokens.
Choose **Resend verification email** to request another
link. Failed sign-ins do not automatically send email.

**Forgot password?** works before email verification. Requesting a link leaves
the account unverified. Completing the reset proves access to the mailbox, so
Firebase marks the address verified. The user can then sign in with the new
password without a separate verification step. The previous password and the
used reset code no longer work.

Existing links do not change when configuration
changes. Never paste an action link into a support ticket or application form.

Firebase includes its web API key in hosted action URLs. This project identifier
is distinct from the Admin private key. Treat the entire link as sensitive
because it contains a one-time code. When diagnosing invalid page modes, check
the mode, code and key for presence without logging them. The provider's
read-only key mapping is under client.apiKey in the Admin v2 project config.

### Hosted verification check

Run `npm run test:hosted` only with local live Firebase settings and Chromium installed.
It creates a disposable Firebase user, checks the generated link for a nonblank API key
and action code, opens the project's hosted page and checks the account's verified flag.
It deletes the test account in a finally block. It sends no mail and does not test inbox
delivery. The regular suite uses the emulator, whose synthetic key can mask a broken
live link. Keep the hosted check out of CI.
