# ADR-004: Presence is computed from server receipts, health is the latest report

- Status: Accepted
- Date: 2026-12-03

## Context

Operators need to know which devices are reachable and whether their service
is healthy. A device's clock cannot be trusted, and old evidence must not keep
a device looking online. A device that has never reported is not known to be
offline, and when the control plane itself is down or refusing traffic, a
silent device may be blameless.

Health could grow into a telemetry pipeline, with logs, metrics and free text.
That would bring retention, privacy and abuse problems that the product does
not need yet.

## Decision

### Presence

- Each authenticated heartbeat stores a receipt: the device, its asset and
  binding, its credential, and the server's time of receipt. The heartbeat has
  no body, and the device's clock is never read. Receipts are append-only.
- Presence is computed when it is read, from the latest receipt, with one
  evaluation time for every row of an answer:
  - `unknown`: there is no receipt;
  - `online`: the latest receipt is at most five minutes old;
  - `offline`: it is older.
- An `offline` device is shown as `unknown`, with the reason, when the
  control plane started or refused device traffic within the last five
  minutes (ADR-009). The missing heartbeat may then be the control plane's
  fault.
- Only active devices with a current binding appear, under their current
  asset.

### Health

- A device reports one value, `healthy`, `degraded` or `unhealthy`, in a
  strict versioned body of at most 512 bytes:
  `{"version":1,"service":{"state":"healthy"}}`. Unknown fields, timestamps,
  metrics, logs and free text are refused.
- The server keeps the latest report per device, with its own time of receipt.
  There is no history.
- A health report is not a heartbeat: it does not change presence.

### Reads

Presence and health have their own read actions. Both lists and single reads
check membership in the device's organization in the same statement, accept
no organization from the client, and answer 404 for another organization's
device.

## Alternatives considered

- **A stored status or `last_seen` field.** Time alone changes the status, so
  it would need a worker or writes on read, and could go stale. Rejected.
- **Online and offline only.** A device that never reported is not offline in
  the same sense as one that stopped. Rejected.
- **A two-minute or fifteen-minute window.** Two minutes assumes a heartbeat
  cadence that is not fixed and tolerates little delay. Fifteen keeps stale
  devices online too long. Five minutes is a product choice, not a service
  level.
- **Computing status in the browser.** It would move a trust decision out of
  the server. Rejected.
- **Health inside heartbeats.** Heartbeats stay bodyless connectivity evidence.
  Rejected.
- **A telemetry stream, named services or diagnostics.** Larger retention,
  schema, authorization and abuse problems. Rejected for now.
- **Trusting device timestamps.** Device clocks and replays are not handled.
  The server's time of receipt is the meaningful observation.

## Consequences

- No worker, timer or projection table: presence changes as time passes.
- The five-minute window is behaviour that clients and tests depend on.
  Changing it is a product decision.
- Health shows only the latest state. A replaced report is no longer
  queryable, although PostgreSQL may keep it in its files and backups for a
  while.
- Heartbeat receipts accumulate. There is no retention job yet.

## Security

- Presence and health are tenant data, read only through a membership in their
  organization.
- Only the server's time of receipt counts, so a device cannot fake freshness.
- The application's database role can read only three receipt columns, the
  organization, the device and the time, and cannot change receipts.
- Health accepts no free text, so it cannot carry logs, secrets or customer
  data.

## Operations and reversal

- Presence is a query over an index on the latest receipt per device. Fleet
  size and latency targets are measured with the device load test (ADR-009).
- A stored projection, a history of health or new health fields would each
  need a new decision. Health changes need a new body version; version 1 stays
  strict.
