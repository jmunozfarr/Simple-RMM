# ADR-006: Bounded incidents, and an audit trail that claims only what it enforces

- Status: Accepted
- Date: 2026-12-03

## Context

Operators who see a device in trouble need to record the problem and follow
it to its end. A small record is enough. A ticketing system, with comments,
assignees and custom workflows, is a different product.

Remote maintenance, device credentials and incidents also need an audit trail
that a service company can show its customers. It is easy to claim more for an
audit trail than it delivers. Stronger guarantees, such as tamper evidence,
retention periods or export, need a deployment and legal input that do not
exist yet.

## Decision

### Incidents

- An incident belongs to one organization and one asset, optionally with the
  device and the device's binding at that moment. Its target never changes.
  Its summary has 1 to 1,024 characters. There are no comments, assignees,
  tags, severity or deletion.
- States: `open`, `acknowledged` and `resolved`. Creation is `open`. The only
  transitions are `open` to `acknowledged`, `open` to `resolved`, and
  `acknowledged` to `resolved`.
- A transition names the state it expects. A stale or invalid one answers 409
  and writes nothing, so two operators cannot overwrite each other.
- Administrators and operators of the organization record incidents and move
  them, through the JSON API or the console. The console's form carries a
  request identifier, so sending it twice records one incident.
- Creation checks, in one statement, the caller's membership and that the
  asset, the device and the binding belong together in that organization.
  Any failure answers 404 and writes nothing.

### Audit trail

- Three audit tables: device lifecycle (ADR-003), incident transitions, and
  remote jobs (ADR-005). Each row has its organization, an event type from a
  closed list, the actor, the outcome, the authorization context or reason,
  and a correlation id. Rows hold identifiers and closed values only: no
  request payloads, error messages, secrets or free text beyond a bounded
  reason.
- Each event is written in the same transaction as the change it records. If
  the audit write fails, the change rolls back.
- The application's database role can only insert audit rows and read them.
  Database triggers refuse `UPDATE`, `DELETE` and `TRUNCATE` on every audit
  table, for every role.
- Members of the organization read a job's audit timeline and an incident's
  transitions. Device lifecycle events have no read route yet.
- **What is claimed:** audit data is durable, owned by its organization,
  readable only within it, and no application path can change or delete it.
- **What is not claimed:** the database owner and a superuser can disable the
  triggers, and nothing would reveal a change they made. There is no tamper
  evidence, no non-repudiation, no retention period and no export.
- Audit rows are kept indefinitely. A retention period needs its own decision,
  with a purge that is itself audited.

### Not audited yet

Operator sign-in and failed authentication, membership and role changes, and
site and asset changes are not audited. Membership changes will be audited
when membership administration exists (ADR-002). The runbook catalogue changes
only through reviewed migrations, which the version history records.

## Alternatives considered

- **A full ticketing workflow.** Comments, reassignment and custom states make
  an unbounded surface. Rejected.
- **Transitions without an expected state.** A stale operator could overwrite
  another's change. Rejected.
- **One generic audit table.** The three domains have different event types and
  actors. Separate tables with closed event types are easier to constrain and
  test.
- **A hash chain now.** It protects only against people with database access,
  who could rewrite the chain too unless its head is anchored outside the
  database, and there is no deployment to anchor to. Deferred.
- **A retention period now.** It would be a guess without legal and product
  input. Deferred.
- **Administrator-only audit reads.** They would hide job history from the
  operators who request and follow the jobs. Rejected.
- **Auditing sign-in now.** It needs a store for unauthenticated attempts, with
  rate limits and its own privacy review. Deferred.

## Consequences

- Each incident and each remote job has a complete, ordered history in its
  organization.
- Audit tables grow without bound. That is negligible at the current scale; a
  production deployment needs a retention decision first.
- Tests that create audit rows remove them through one documented path that
  disables a guard inside one transaction. No application path can do that.

## Security

- Failed, unauthorized and hidden-target requests write no audit row, so they
  leave nothing to probe.
- Each incident and audit read checks membership in its organization in the
  same statement. Cross-tenant tests cover lists, single reads, transitions and
  timelines.
- People with database ownership or Docker access stay trusted. The threat
  model records this.

## Operations and reversal

- Stronger properties can be added without losing history: a hash chain can
  start at a recorded point, and retention can start with a first audited
  purge.
- Guards can be removed only by a reviewed migration. Changing the incident
  states or the audit event types needs a new decision, and existing records
  must stay readable.
