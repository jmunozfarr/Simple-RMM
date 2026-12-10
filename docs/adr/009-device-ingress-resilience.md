# ADR-009: Device ingress refuses fast under load, within a measured envelope

- Status: Accepted
- Date: 2026-12-07

## Context

One instance serves both devices and operators. After an outage, a whole
fleet reconnects within seconds. Without limits, requests would wait in memory
without bound, a burst of devices could take every database connection from
the operators, and anyone who knows a device's credential identifier, which is
not secret, could try to exhaust that device's allowance.

A queue or broker would add a component to operate and is not justified
without evidence. Presence must also stay truthful when the control plane
itself is the reason devices were not heard (ADR-004).

## Decision

### Workload envelope

RemoteOps is designed and tested for 1,000 devices on one instance, each
sending one heartbeat and one poll a minute, with bursts after outages. This
is an assumption that a load test checks, not a commitment. More needs a new
decision, with more instances and shared limits.

### Bounded waits and fast refusal

- The server times out a request after 30 seconds, and an idle connection
  after 75, above the 72-second keep-alive.
- The database pool has 10 connections. A request waits at most 2 seconds for
  one, and each statement is cancelled and rolled back after 5 seconds.
- At most 8 device transactions run at once, so that operators keep 2
  connections. Others wait in arrival order for up to 2 seconds, with at most
  2,000 waiting.
- A device request beyond these bounds, or one whose transaction cannot start
  because the database is unreachable, gets `503` with `Retry-After: 5`,
  before any state changes.

### Rate limits

- **Per source address**, or per /64 for IPv6: a bucket of 60, refilled at
  one per second, that counts only `401` answers and enrollment attempts. It
  bounds credential guessing and enrollment from one address. Devices that
  share an address behind a site's NAT do not limit each other.
- **Per device**: a bucket of 10, refilled at 30 a minute across the device's
  routes. It is spent only after the credential is verified, inside the
  transaction and before any write. A wrong secret spends nothing, so knowing
  an identifier is not enough to throttle a device.
- An exceeded limit answers `429` with `Retry-After`. Each table tracks at
  most 10,000 keys; beyond that a new key is not tracked, and admission still
  bounds its work.
- Operator routes are outside both limits.

### Device retry contract

- Heartbeats and polls run every 60 seconds, ±10. A device waits a random 0
  to 60 seconds before its first heartbeat.
- After a network error, a timeout, `429` or `5xx`, the device backs off
  exponentially with full jitter, from 2 seconds to 5 minutes, or waits for
  `Retry-After` if that is longer. It does not retry `400`, `404` or `409`,
  and a `401` stops it.
- A retry reuses its identifiers and its body: the enrollment attempt, the
  execution attempt, the outcome report. The idempotency of ADR-003 and
  ADR-005 makes those retries safe.
- The device simulator implements the contract and is its reference.

### Truthful presence and visibility

- The instance remembers when it started and when it last refused device
  traffic. Within five minutes of either, a device with a stale receipt is
  shown as `unknown`, with the reason, rather than `offline` (ADR-004).
- Once a minute the instance logs one summary: for each device route
  pattern, the counts by status class, the `401`, `429` and `503` counts, the
  server time's p50, p95, p99 and maximum, and the pool's and admission's
  state. It holds route patterns and numbers only.
- A lost database connection does not stop the server. It logs the error's
  class and code, without its text.

### Measurement

`./scripts/control-plane device-load` enrolls 1,000 synthetic devices against
the production build and a disposable database, runs them for five minutes at
the envelope's cadence, then sends one heartbeat from every device at the same
moment. On the development PC, with the control plane limited to 1 CPU and
512 MiB:

| Phase | Requests | Results | Devices' p95 | Server's p95 | Maximum, devices / server |
|---|---|---|---|---|---|
| Steady, 5 minutes | 5,011 heartbeats, 5,011 polls | all `2xx` | 6 ms | 3.4 to 4.2 ms | 37 ms / 25 ms |
| Burst | 1,000 heartbeats in 1.8 s | all `204` | 1,447 ms | 583 ms | 1,459 ms / 588 ms |

In the burst, up to 657 heartbeats waited for admission at once, and none was
refused. The difference between the devices' and the server's times is
connection setup and TLS handshakes. The command fails unless every steady
response is a `2xx` and each route's p95 stays within 50 ms.

## Alternatives considered

- **Waiting in memory, as before.** It hides overload, lets latency grow
  without bound and keeps working for clients that gave up. Rejected.
- **A queue or broker.** No evidence requires one. Rejected.
- **`@fastify/rate-limit`.** A new dependency that runs before authentication,
  so its per-device keys would be unverified. Rejected.
- **Limits keyed on the presented credential identifier.** Anyone could
  throttle a device. Rejected.
- **A per-source limit on all traffic.** It would refuse a site's legitimate
  burst, and one generous enough for that would protect little. Rejected in
  favour of counting failures and enrollments.
- **A separate pool for devices.** Its queue has no length bound. Rejected.
- **Limits in a reverse proxy, a metrics endpoint, or OpenTelemetry.** They
  belong to a production deployment, which does not exist yet. Deferred.
- **Keeping `offline` while the control plane is degraded, or one fleet-wide
  notice.** Both present stale evidence as stronger than it is. Rejected.
- **A cadence advertised by the server.** It changes the device protocol, and
  no real agent exists to use it. Deferred.

## Consequences

- The device protocol includes `429`, `503` and `Retry-After`.
- The single instance is an explicit assumption. Limits and the degraded
  presence state live in memory and reset when the instance restarts.
- At the envelope, heartbeat receipts grow by about 1.4 million rows a day. A
  retention decision is needed before production.
- The limits are configuration. Changing them needs no new decision, but a
  measurement should back the change.

## Security

- Refusals act before authentication work or after verification, never
  instead of it. A bad credential gets `401`, `429` or `503`, never a `2xx`,
  and a refusal changes nothing.
- Before verification, a `429` or `503` reveals nothing about a credential.
- Summaries carry no credential identifiers, secrets or tenant data. A test
  checks that a job identifier in a URL never reaches them, and the load test
  checks the logs for disclosure.
- A restart resets the limits, but admission and the timeouts still bound the
  work.

## Operations and reversal

- Re-run the load test after changes to device routes.
- The limits and timeouts can be relaxed or removed. The retry contract is
  additive: a device that ignores `Retry-After` is still bounded by the limits.
  Without the degraded reason, presence returns to plain freshness.
