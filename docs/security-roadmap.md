# Security roadmap

Taskforce assumes one Express process bound to `127.0.0.1` on a trusted
computer. Live sign-in contacts Firebase. Account tasks stay in the configured
PostgreSQL database. Anyone who can use the browser profile can open an
unimported guest list. The following are deployment decisions, not findings
that an attacker has bypassed the current controls. No hosted service or
paid plan is required for local use.

## Before allowing remote connections

### Network boundary

Loopback HTTP omits Secure on the local cookie and disables HSTS. The app
checks Origin against the serving protocol and host and requires a CSRF
header on mutations. Loopback limits inbound access but offers no isolation
from other software on the machine. Exposing this HTTP listener would put
credentials such as the session cookie at risk in transit.

Before any remote access, terminate TLS at a controlled edge, restrict the
backend to that edge, firewall other ports and reject unknown hosts and
origins against configured public values. Trust forwarded headers only from
known proxies. Require Secure cookies and enable HSTS after HTTPS works
across the intended host scope. Verify SSE delivery through the proxy.

### Browser and dependencies

Today's app uses Helmet, self-hosted scripts, restricted connection origins,
React text rendering and CI regression checks. The [account cache](authentication.md#what-encryption-protects)
protects stored records while signed out. Injected JavaScript in a live
session could still access data. That is a consequence of the trust model,
not evidence of a current XSS flaw.

Keep CSP enforced and check for violations as UI dependencies change.
Before public use, add continuous dependency and supply-chain scanning,
review lockfile changes and workflow permissions, monitor security headers
and add regression cases for new rendering paths and authentication flows.
Avoid inserting untrusted HTML. Reassess any inline style exceptions.

### Database and retention

The embedded cluster runs locally as postgres. Startup applies migrations.
External database access is optional. Plaintext tasks, receipts and browser
keys share a database. A create receipt can retain a deleted task's original
title. This is real exposure if the database or a backup is compromised.
It does not establish an authorization bypass in the API.

Before holding other people's data, isolate the database network, use
separate migration and least-privilege runtime roles, rotate credentials,
define receipt retention consistent with retry semantics and encrypt backups.
Test restoration into an isolated environment. Include key recovery, revoked
sessions and pending browser changes in restore drills so a rollback cannot
silently restore access or lose edits.

### Secrets and recovery

Local file permissions and Git exclusions protect developer settings against
accidental publication. They cannot protect a compromised OS account.
The Firebase web key is public configuration. Admin credentials, database
passwords and account keys are private.

When more operators or hosts need access, use a secret manager, scoped
service identities, audited access and rotation procedures. Evaluate key
separation if browser-only changes also need protection against a database
leak. Moving the browser key alone leaves server tasks readable. Design and
test recovery of existing encrypted records before replacing any key.

### Monitoring and incident response

Current diagnostics and tests help identify failures. They provide no
central audit trail or on-call alerting. This is a detection and response
gap for an operated service. Before launch, log security events such as
failed exchanges, authorization denials and revocations with minimal
identifiers. Exclude bodies, cookies, tokens, one-time links, keys and task
contents. Limit access and retention. Alert on unusual rates or repeated
failures and assign a responder. Rehearse containment, credential revocation,
rotation, session invalidation, evidence preservation, notification and
verified recovery.

## Before serving more users or adding replicas

### Abuse controls

[IP limits](../backend/http.ts) reset on process restart and multiply
across replicas. PostgreSQL already shares the [creation bucket](backend.md#how-task-creation-is-throttled)
and import window by account. These write controls cannot absorb distributed
traffic or limit direct Firebase requests. This is a capacity boundary.

Before public traffic, cap connections and requests at the edge, monitor
provider quotas and combine account and IP limits. Derive client addresses
only from trusted infrastructure. Before scaling out, move process-local
counters to shared atomic state in PostgreSQL or Redis and test burst,
restart and retry behavior across replicas.

### Sessions and event streams

[Sessions](authentication.md) already share PostgreSQL storage, rotate on
login and expire on fixed deadlines. Active streams recheck sessions.
Notification delivery can be interrupted and disconnected tabs cannot
observe remote logout immediately. This is a revocation delay to account
for when handling more sensitive data.

Before adding instances, test coordinated revocation across listeners,
including missed events and database failover. Set a revocation deadline.
For higher-risk use, shorten idle and absolute lifetimes, require fresh
authentication and session rotation at privilege changes and investigate
suspicious session patterns. Avoid using browser identifiers as authorization.

## Before sharing a task between accounts

### Tenant and resource permissions

Today a verified account maps to a single owner. SQL uses that owner for
tasks, receipts and revisions. This is sufficient for private lists. No
workspace authorization model exists.

Before adding collaboration, define workspace membership, roles and
resource-level permissions. Check them on every read, write, import,
receipt lookup and stream. Scope invitations, expire them and prevent
reuse. Revoking membership must also invalidate active subscriptions and
block queued offline writes. Test cross-tenant isolation and concurrent
membership changes before enabling sharing.
