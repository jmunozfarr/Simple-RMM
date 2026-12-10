# Personas and permissions

## Scope of this document

This document says who uses RemoteOps and what each one may do. The actions of
each role are in ADR-002 and ADR-005, and a test checks that the
code has the same. Operators sign in through an OIDC provider (ADR-007). The
server enforces every tenant authorization decision.

## Personas

| Persona | Relationship | Capabilities | Explicit limits |
| --- | --- | --- | --- |
| Organization administrator | Membership in one organization | Everything that an operator may do; manage sites, assets and device credentials; revoke any job, resolve those whose outcome is unknown, and act as an approver | Cannot access another organization or bypass approval policy; cannot manage memberships yet (ADR-002) |
| Operator | Membership in one organization | View sites, assets, devices, status, health, runbooks, results, and audit history; record incidents and move them along; request maintenance and revoke their own requests | Cannot manage sites, assets, device credentials or memberships; cannot execute arbitrary commands |
| Approver | An administrator who did not request the job (ADR-005) | Approve or reject maintenance classified as sensitive | Cannot approve outside its organization or change a runbook's version after review |
| Managed device | Device-scoped technical principal bound to one organization and asset | Authenticate, send heartbeats, poll for eligible work, and return structured results | Is not a user; cannot administer an organization or access unrelated devices |

## Authorization requirements

- A global user identity may have memberships in more than one organization.
  Every action acts in exactly one organization: the one named by a creation
  route, or the one owning the target of a direct operation. Every row and
  action is authorized by a membership in the organization that owns it, in
  the same statement. A collection may combine the caller's own memberships
  (ADR-002).
- Server-side policy must authorize the principal, requested action, and
  target resource. URL parameters, request bodies, UI routing, and client
  filtering are not authorization evidence.
- Direct resource lookup and collection queries must apply the same tenant
  boundary. A guessed identifier must not cross organizations.
- Device credentials carry only device-scoped authority and are bound to one
  device and one organization. They never confer user or organization
  administration authority.
- Privileged actions, including enrollment, credential revocation, approval,
  job creation, and execution-state changes, leave audit events (ADR-006).

## Explicit non-permissions

- No anonymous device ingress.
- No cross-organization access (ADR-002): no platform superuser, support or
  vendor bypass, parent-child organization hierarchy, delegation between
  organizations, fleet view beyond the caller's own memberships, or role whose
  authority spans organizations. Platform-vendor support goes through the
  tenant's administrator.
- No arbitrary shell, remote terminal, uploaded ad-hoc script, or free-form
  command payload is a permission.
- No client can choose an organization scope without a matching membership
  and server-side authorization decision.

## Open decisions

Memberships need an administration with audit before people outside one
company's staff get access (ADR-002), and approval delegation is not defined.
Both must preserve the requirements above and add relevant cross-tenant denial
tests. Support access and break-glass workflows are rejected for the MVP
(ADR-002).
