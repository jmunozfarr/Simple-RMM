# Initial threat model

## Purpose and limits

This threat model began before the code, and later decisions extend it. It
identifies requirements and risks. Documentation alone does not provide a
security guarantee: the tests show which requirements hold.

## Assets

- organization, membership, site, asset, and device records;
- tenant-scoped presence and health information;
- device enrollment material and active credentials;
- runbook definitions and immutable versions;
- remote-job metadata, approvals, results, and local execution records;
- audit events and their correlation context; and
- service availability and the integrity of tenant authorization decisions.

## Actors

| Actor | Trust level | Relevant capability |
| --- | --- | --- |
| Organization administrator / operator / approver | Authenticated but not trusted to exceed authorization | Manages or observes permitted tenant resources |
| Managed device | Authenticated device principal after enrollment | Sends heartbeats, polls eligible work, returns results |
| Unauthenticated internet client | Untrusted | Can attempt enrollment, heartbeat, login, or API abuse |
| Compromised user account | Authenticated adversary | Can attempt tenant escape or privileged abuse |
| Compromised device | Device-scoped adversary | Can spoof status, replay work, or misuse its credential |
| Platform vendor or provider staff | No in-product access (ADR-002) | Any future access needs its own ADR, tenant consent, time bounds and audit |

## Trust boundaries

| Boundary | What crosses it | Control |
| --- | --- | --- |
| Operator's browser or API client to control plane | Sign-in answers, the session cookie, forms, JSON, and the identifiers of organizations and records | Sign-in through one OIDC provider with MFA (ADR-007); strict validation; the statement that acts checks the membership and its role in the organization that owns the record (ADR-002); audit events for device credentials, incidents and jobs (ADR-006 lists what has none) |
| Managed device to control plane | Enrollment material, the credential, heartbeats, health snapshots, job polls, starts and outcomes | Only HTTPS; one credential per device, checked against its verifier (ADR-003); device, organization and asset derived on the server; the server's receipt time (ADR-004); limits per device and per source address (ADR-009) |
| Control plane to tenant data | Reads and writes for every organization, through one database role | `organization_id` in the row, or an enforced path to it (ADR-002); the membership check in each statement; denial tests for collections and for guessed identifiers |
| Control plane to device work | The identifiers of the job, the runbook version and its operation | A job reaches only its device, and only while it is unexpired, not revoked, approved if it needs approval, bound to the same asset, and of an active runbook version (ADR-005); the catalogue is closed, and a job carries no command or input (ADR-005) |
| Device to customer environment | The effect of an operation | The device runs only the operations that it knows, and records its decision before each effect, so a repeated delivery does not repeat it (ADR-005); no inbound connection. Only the development simulator exists, and it keeps that record in memory: a real agent needs one that survives a restart (ADR-005) |
| Identity provider to control plane | Who the operator is | Only the configured issuer; the server reads only the issuer, the subject, the authentication time and the assurance level, and discards the tokens (ADR-007) |

Users and devices are separate principals: a session does not open the device
routes, nor a device credential the operator routes. Any other external
provider, for example for notifications, telemetry or hosting, needs an analysis
of its credentials, shared data, failures and audit before it is adopted.

## Principal threats and required mitigations

| Threat | Required mitigation |
| --- | --- |
| Cross-tenant data disclosure or modification | Server-side organization-scoped authorization on every query/command; explicit ownership; integration tests for collection and direct-ID denial |
| Confused deputy through a client-supplied organization ID | Derive scope from authenticated membership and policy; validate target ownership independently |
| Device credential theft or tenant-wide credential reuse | Per-device opaque bearer credentials with non-secret identifier and verifier-only persistence; device-scoped revocation/replacement; enrollment material immutable to one organization/asset/operation, explicitly expiring and atomically consumed once; stable non-secret attempt identifier plus verifier-proven idempotent recovery after a lost response; generic authentication failure; least authority; no URL, ordinary-log, trace, metric, error, or audit-payload secrets |
| Presence spoofing or stale status | Authenticated device requests; control-plane receipt timestamps; explicit freshness/unknown policy, with `unknown` while the control plane itself is degraded; per-device and per-source rate limits and periodic summary events (ADR-009) |
| Replay or duplicate job delivery | Immutable job ID, expiry and approval checks, device-side durable decision record before unsafe effects, structured outcomes, and conservative ambiguity handling; an administrator closes an `ambiguous` or expired started job as `resolved`, with a required reason and audit, without rewriting the device outcome or delivering it again (ADR-005) |
| Cross-site request forgery through an operator's browser | `SameSite=Strict` session cookie; the exact `Origin` on every unsafe request, before authorization; no script, `form-action 'self'` and no framing; pages with forms send `Referrer-Policy: same-origin` so browsers keep their `Origin` (ADR-007, ADR-008) |
| A console creation form posted twice | The form carries a request identifier that becomes the new record's id: a repeat of the same request writes nothing and leads to the record, and any other post with that identifier is refused without saying which record has it (ADR-008) |
| Arbitrary remote execution | Versioned allowlisted runbooks only; no remote shell, command strings, uploaded ad-hoc scripts, or terminal feature |
| Unauthorized sensitive maintenance | Server-side authorization and explicit approval where policy requires; immutable runbook version; audit events |
| Audit gaps or manipulation | Persist durable tenant-owned records with actor, organization, action, target, outcome, time, approval/authorization context, and correlation; make authorized history queryable; prohibit ordinary application mutation/deletion, with the same database guards on every audit table (ADR-006); tamper evidence, retention and export are deferred by ADR-006 |
| Container escape or host exposure in development | Containers only for project runtimes; no Docker socket, privileged mode, host networking, arbitrary host mounts, or undeclared host services |
| Availability abuse | Validate and rate-limit device ingress, bound payloads, waits and device work in flight, and refuse overload with `503` before any state change; devices retry with backoff, jitter and `Retry-After` (ADR-009). The limits live in one instance's memory |

## Accepted risks

- Devices have no hardware-backed identity, certificate of their own,
  operating-system keystore or automatic credential rotation. The risk is
  constrained by an opaque bearer credential for each device. An administrator
  can revoke it or authorize its replacement (ADR-003).
- A compromised enrollment authorization may still permit malicious first use
  before its expiry. One-time consumption prevents duplicate activation but is
  not a substitute for secure delivery, rate limits, auditability, and
  authorized administrative recovery.
- Presence may be temporarily ambiguous during network partitions or device
  crashes. The product must avoid presenting a stale status as stronger
  evidence than it is.

## Deferred risks

- a stolen operator session, which lasts up to eight hours, and step-up
  authentication for remote jobs (ADR-007); sign-in leaves no audit event
  (ADR-006);
- governed membership administration with audit, before people outside one
  company's staff get access (cross-tenant support access is rejected by
  ADR-002);
- production certificates and their lifecycle, and enrollment UX;
- device-agent compromise response and local data protection; a real agent must
  keep its credential where only it can read it;
- distributed delivery leases, outbox, and scheduler/retry policy; job
  recovery after a side effect with no persisted result is limited to an
  administrator's audited resolution (ADR-005), which runs nothing;
- tamper evidence, external anchoring, retention periods and export for audit
  data (deferred by ADR-006 until a production deployment), compliance, and
  incident response;
- capacity beyond the pilot envelope on one instance (ADR-009), network-level
  denial of service, and multi-region availability.

Each deferred risk requires a later task or ADR before the associated feature
is represented as production-ready.
