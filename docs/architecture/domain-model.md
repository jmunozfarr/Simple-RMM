# Domain model and ownership

## Ownership model

An organization is the initial tenant root. A user is a global identity and
participates in a tenant through an organization membership. Tenant scope must
be resolved and authorized by the server for every query and command.

Direct organization ownership is the default because it makes authorization,
retention, and cross-tenant tests straightforward. Ownership through a
narrow association is permitted only when the relation is enforced and its
organization path is documented.

| Entity | Ownership | Notes |
| --- | --- | --- |
| Organization | Tenant root | Defines one isolation boundary |
| User | Global identity | Not tenant-owned by itself |
| Membership | Proven ownership path to organization | Links one user and one organization; never grants implicit global access |
| Site | Direct `organization_id` | Customer location or logical site |
| Asset | Direct `organization_id` | May reference a site within the same organization |
| Device | Direct `organization_id` | Immutable device principal with exactly one current active binding to an asset in the same organization |
| Enrollment record | Direct `organization_id` and intended `asset_id` | One-time authorization for one enrollment operation; never grants general device or user authority |
| Completed enrollment attempt | Proven ownership through enrollment record | Stable non-secret retry identity, resulting public device/credential identifiers, completion status, and recovery-retention metadata; never stores the credential secret |
| Device credential | Proven ownership through immutable device reference | Non-secret identifier and verifier; device-scoped, revocable, and replaceable without changing device identity |
| Presence projection | Direct `organization_id` | Derived from authenticated receipt activity for a device |
| Incident | Direct `organization_id` | About an asset and, optionally, its device; the target never changes (ADR-006) |
| Runbook definition/version | Platform-curated global resource | Closed registry-backed immutable `(runbook_id, version)` contract; no tenant authoring or organization assignment |
| Remote job | Direct `organization_id` | Immutable target, runbook version, expiry, authorization context |
| Approval | Part of its remote job | Reviewer, time and optional reason (ADR-005) |
| Job result | Direct `organization_id` | References a job/device in the same organization |
| Audit event | Direct `organization_id` for tenant activity | Carries actor, action, target, outcome, and correlation context |

## Core relationship invariants

- An asset cannot reference a site from another organization.
- A device cannot reference an asset from another organization.
- A device has one current active asset binding. A binding change must not
  silently retarget nonterminal work: a job whose binding is no longer the
  active one is neither delivered nor started (ADR-005).
- Device identity material cannot be reassigned to another organization by a
  normal update path.
- An enrollment record is immutable to one organization, one intended active
  asset, and one enrollment operation. Only a successful enrollment can consume
  it, and the server derives those bindings from the record rather than a
  client-provided asset or organization value.
- A completed enrollment attempt is unique within its enrollment record. A
  consumed record may recover only that exact attempt after verifier proof of
  the locally retained credential secret; it cannot create another device or
  credential, re-enable enrollment, or reveal the secret. Recovery retention
  and cleanup must be explicit and cannot make the consumed record reusable.
- A credential identifies and authenticates one immutable device principal.
  Organization and current asset context are derived through that device; a
  credential cannot carry client-controlled tenant or asset authority.
- A presence projection, job, approval, result, or audit event cannot point
  to an entity in another organization.
- Direct-ID lookup must check organization authorization before exposing a
  resource, including when the resource’s owner appears inferable from a
  parent relationship.

## Presence model

An authenticated heartbeat records a server-observed receipt time for its
bound device. Presence is computed on read from the latest one (ADR-004):
`online` if it is at most five minutes old, `offline` if it is older, and
`unknown` if there is none. For five minutes after the control plane starts or
refuses device traffic, `unknown` also replaces `offline` (ADR-009).
Device-reported timestamps are never used.

## Runbook catalogue model

The platform curates one global catalogue through reviewed forward migrations.
A definition has an immutable UUID and stable key. Each published version has a
positive, strictly increasing version number; closed operation, input-contract,
and result-contract identifiers and revisions; bounded display-only text; an
immutable approval-required classification; and a server publication time.
Publication atomically creates the immutable version and active eligibility.

Eligibility is global catalogue status rather than tenant entitlement. Active
versions appear in the authorized selection list. A one-way withdrawal retains
the exact historical version and records server time plus a bounded reason.
Neither catalogue visibility, active status, nor the approval-required value
grants job creation, approval, delivery, or execution authority. The runtime is
read-only; catalogue publication and withdrawal are migrator-owned. The exact
contract and authorization boundary are recorded in ADR-005.

## Remote-job model

A remote job contains immutable identity, organization ownership, target asset
and device, the validated current active device-to-asset binding identity
or revision, allowlisted runbook identifier and immutable version, creation and
expiry time, authorization context, approval state when needed, execution
state, structured result, and audit events. A job is created only when the
target device is currently bound to that exact asset; delivery and execution
eligibility revalidate that binding.

`revoked` is a terminal execution state. A current authorized administrator or
current authorized originating requester may revoke eligible work before the
authoritative execution-start decision; the state transition records actor,
time, authorization context, and audit evidence. A late request after
execution start is recorded honestly without rewriting execution history. The
states and the schema are in ADR-005. Tests cover
expiry, cross-tenant denial, asset-device mismatch, approval rejection,
revocation races, and duplicate delivery.

`resolved` is also terminal (ADR-005). A current administrator of the job's
organization may close an `ambiguous` job, or an `execution_started` job after
it expires, with a resolution (`effect-applied`, `effect-not-applied` or
`unverified`) and a required reason. The resolution records what a person
found on the asset; it never becomes a device outcome or a result, keeps the
execution records, and the job is never delivered again.

## Deferred modeling decisions

A customer hierarchy and service-provider support access are rejected for the
MVP (ADR-002). Asset taxonomy and retention are not settled here.
Organization-specific runbook entitlement, tenant authoring, and a runtime
catalogue-management authority are also deferred beyond the accepted
platform-curated catalogue. Database row-level policy may become defense in
depth, but it cannot replace application/server authorization.
