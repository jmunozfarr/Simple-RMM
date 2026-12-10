# ADR-005: Remote maintenance through allowlisted jobs that start at most once

- Status: Accepted
- Date: 2026-12-04

## Context

Remote maintenance is the most dangerous capability of the platform. Whoever
controls it can act on the network of every customer that a service company
manages. A stolen operator account, a mistake or a replayed request must not
become an arbitrary command on a customer's machine.

Three constraints shape the design:

- **No remote shell.** The product runs only reviewed, versioned operations,
  never commands, scripts or free-form input.
- **Devices connect out.** Devices cannot be reached from the internet
  (ADR-003). They poll the control plane over HTTPS, so the server cannot push
  work, and it cannot see a device crash halfway through a job.
- **Messages get lost and repeated.** A response can be lost after the device
  acted, and a device can restart in the middle of a job. Exactly-once
  execution cannot be guaranteed. What can be guaranteed is that a job never
  starts twice.

## Decision

### A closed catalogue of runbooks

- Operations are runbooks in one catalogue that the platform curates. Tenants
  cannot author them.
- A runbook version is immutable and identified by its runbook and version
  number. It names an operation, an input contract and a result contract from
  closed registries, and states whether its jobs need approval. It holds no
  command, script, URL or arbitrary schema.
- A correction is a new version. A version can be withdrawn, never edited or
  deleted, so old jobs stay readable.
- Versions are published and withdrawn only by reviewed database migrations.
  The application cannot change the catalogue.
- The production catalogue is empty. A real operation needs three reviewed
  parts: its catalogue migration, its device adapter and its result validator.
  The development database seeds two synthetic runbooks, one that needs
  approval and one that does not.

### The job

A job is one row, owned by one organization. It fixes at creation, for good:

- its target: the asset, the device and the device's binding to that asset;
- the exact runbook version, and whether it needs approval;
- who created it, with which role and when, and its expiry, at most 24 hours
  later.

One SQL statement creates the job only if, at that moment, the creator holds
the role in that organization, the asset and the device belong to it, the
device is bound to that asset, and the runbook version is active. Otherwise it
writes nothing and answers 404, as for another organization's asset. The
console's form carries a request identifier that becomes the job's id, so
sending the form twice creates one job.

Jobs take no input yet. No input contract is published, and free-form input
would be a path to arbitrary execution.

### States

```text
create ─┬─ needs approval ──> pending_approval ─┬─ approve ──> eligible
        │                                       └─ reject ───> rejected
        └─ needs no approval ─────────────────────────────────> eligible

eligible ── first poll ──> claimed ── start ──> execution_started
eligible ── start ─────────────────────────────> execution_started
claimed ── device lacks the adapter ──> declined
execution_started ── device report ──> succeeded | failed | ambiguous
pending_approval | eligible | claimed ── revoke ──> revoked
ambiguous | execution_started after expiry ── resolve ──> resolved
```

- Expiry is not a state. Each decision compares the expiry with the database
  clock: an expired job cannot be approved, claimed or started, and keeps its
  last state. No background worker is needed.
- A PostgreSQL trigger allows only these transitions and refuses any change to
  the fixed fields, whatever the application does.

### Approval by a second person

- A job whose runbook version needs approval waits for an administrator of
  its organization other than its creator. A database constraint enforces this
  too.
- Administrators and operators create jobs. Before a job starts, an
  administrator can revoke any job of the organization, and an operator only
  their own.
- Membership and role are checked in the same statement as each change, so
  access that was taken away stops at the next request.

### Delivery and start

A device has three routes, authenticated with its own credential:

1. **Poll** returns up to 10 jobs that are still deliverable: eligible or
   claimed, not expired, for this device through its current binding, and with
   an active runbook version. The first poll moves a job to `claimed`. Later
   polls return it again, so delivery is at least once.
2. **Start** is the only decision to run. One conditional update moves the job
   to `execution_started` after checking everything again: revocation, expiry,
   binding and catalogue status. The device sends an attempt identifier of its
   own, so a retry after a lost response gets the same answer, and any other
   attempt is refused.
3. **Report** records the outcome: `succeeded` or `failed` with a result, or
   `ambiguous` when the device does not know whether the effect happened. A
   device that lacks the operation's adapter reports `declined` instead of
   starting.

PostgreSQL row locks order competing changes to a job: revocation against
claim or start, two start attempts, a late report against a resolution.
Exactly one wins, and the other gets an answer that says so.

A device keeps a journal around each effect, and after a restart acts on its
last entry:

| Last entry | What the device does |
|---|---|
| intent to start | asks to start again, with the same attempt |
| started, no effect recorded | reports `ambiguous`, and never runs the job again |
| effect recorded, not reported | reports the recorded outcome and result |

### Results

- `succeeded` and `failed` carry a result. `ambiguous` and `declined` carry
  none.
- A result is a JSON object of at most 512 bytes. A validator in the code
  checks it, chosen by the job's runbook version and never by the request. It
  accepts only known keys, closed values and bounded numbers. With no free
  text, a result cannot carry logs, paths or secrets.
- The outcome, its result and its audit event are written in one transaction.
  The same report again changes nothing. A different one is refused, recorded
  in the audit trail and never stored as the outcome: `ambiguous` never becomes
  `succeeded`.

### Resolution

A device can lose its journal or disappear, and `ambiguous` leaves a question
open. An administrator can resolve an `ambiguous` job, or a started job after
its expiry, as `effect-applied`, `effect-not-applied` or `unverified`, with a
required reason. `resolved` is a state of its own: it records what a person
declared, and it never turns into `succeeded` or `failed`.

### Audit trail

Each transition writes an audit event in the same statement. The event records
the actor (a user or a device), the role, the states before and after, the
outcome, the reason and the job's correlation id. Refusals are recorded too: a
refused start, a refused report, and a revocation that arrived after the start.
The application can only insert audit events and results, and triggers refuse
to update, delete or truncate them for every database role.

## Alternatives considered

- **Commands or scripts in the job.** The most flexible design, and the one
  that turns a stolen account into code execution on every customer's network.
  Rejected.
- **Runbooks written by tenants.** It needs an authoring role, a review
  process and a sandbox. Deferred until a customer needs it.
- **A `latest` alias for runbooks.** What an approved job runs could change
  after its approval. Rejected: a job names an exact version.
- **A message queue with leases.** A lease frees a stuck job by running it
  again, which is the repetition this design forbids. Polling one row per
  device needs no broker at the measured load (ADR-009). Rejected.
- **A stored `expired` state.** It needs a worker, and leaves a window in
  which an expired job still looks eligible. Rejected.
- **Self-approval by administrators.** Simpler for an organization with one
  administrator, but approval would no longer involve a second person.
  Rejected as the default. It could become a setting per organization.
- **An administrator sets `succeeded` or `failed`.** It would overwrite the
  device's outcome without its evidence. Rejected in favour of `resolved`.
- **Device logs as the result.** Free text can carry secrets and customer
  data, and it is a step towards a remote shell. Rejected.

## Consequences

- No job starts twice, and every started job ends: by its device's report, or
  by an administrator after `ambiguous` or after expiry.
- An interruption after the effect ends as `ambiguous`, not as a second run. A
  failed job is not retried: another attempt is a new job, with a new approval
  when its runbook needs one.
- Runbooks that need approval need two people. An organization with one
  administrator can approve its operators' jobs, but not the administrator's
  own.
- The job's row is the only authority. Lists, dashboards and the device routes
  all read its state, and no other store can disagree with it.
- The only device today is the simulator. Its journal lives in memory, like
  its credential. Unit tests crash it at each step of the journal and restart
  it with the same journal.

## Security

- **Tenant isolation.** Each operator statement that reads or changes a job
  carries the organization and membership check. Another organization's job
  answers 404, like one that does not exist. Integration tests show that one
  organization cannot read, approve, reject, revoke or resolve another's jobs,
  nor read their results or audit events.
- **Devices.** A device sees and acts on its own jobs only. A device
  credential opens no operator route, and an operator session opens no device
  route.
- **Duplicate delivery.** A job starts once. The journal turns an interrupted
  run into `ambiguous` instead of a second run.
- **Stopping work.** Revoking a job, withdrawing its runbook version,
  rebinding its device and reaching its expiry all stop a job that has not
  started, because the start checks all four.
- **What is not claimed.** The table owner and a database superuser can
  disable the audit triggers. The audit trail is not tamper-evident (ADR-006).

## Operations and reversal

- Migrations only add. A new state extends the check constraint and the
  trigger, and existing jobs and audit events stay readable.
- Audit events cannot be deleted, so a state that is retired must stay
  accepted by the audit check.
- To stop remote maintenance, withdraw every runbook version or remove the
  device routes. Existing jobs stay readable.
