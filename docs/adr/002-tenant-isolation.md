# ADR-002: The organization is the tenant boundary, checked in every statement

- Status: Accepted
- Date: 2026-11-30

## Context

RemoteOps serves technical service companies that maintain devices at their
customers' sites. Each company is a tenant, and all of them share one
database. A client chooses routes and identifiers, so it can ask for any
organization's data. Isolation must hold however a request is built.

One person can work for several companies, for example a contractor. Some
actions, such as approving remote maintenance or managing a device's
credential, must be limited to fewer people than reading the fleet is.

## Decision

### Ownership

- The organization is the tenant root. Users are global identities, linked to
  organizations by memberships.
- Every tenant resource carries its organization directly: sites, assets,
  devices and their credentials, presence, health, incidents, remote jobs,
  results and audit events. Composite foreign keys on
  `(organization_id, id)` keep each child in its parent's organization.

### Roles

Each membership has exactly one role, `administrator` or `operator`. One table
in the code maps each action to the roles allowed to take it:

| Action | Operator | Administrator |
|---|---|---|
| Read sites, assets, devices, health, incidents, runbooks and jobs | yes | yes |
| Record and update incidents, request maintenance | yes | yes |
| Revoke a job before it starts | own jobs | any job |
| Create and edit sites and assets | no | yes |
| Issue device registrations, revoke credentials, authorize recovery | no | yes |
| Approve, reject and resolve jobs | no | yes |

### Enforcement in the statement that acts

- The policy turns the requested action into its allowed roles. Each
  repository statement then joins the target's organization to a membership
  of the caller with one of those roles, in the same SQL statement as the read
  or the write. There is no separate check before the query, so the check and
  the action cannot disagree.
- A role held in one organization never applies in another.
- Creation routes name the organization in the path. Operations on one
  resource take it from the resource. Lists return the union of the caller's
  memberships, and each row passes its own membership check. Reads accept no
  organization chosen by the client, and the session carries none.
- A resource of another organization answers 404, like one that does not
  exist. A caller with no membership that allows the action gets 403.

### No access across organizations

Two relationships are supported, both through ordinary memberships: a
company's own staff, and one person in several companies. There is no platform
superuser, no vendor support bypass, no parent organization, no delegation of
sites or devices between organizations, and no role whose authority spans
organizations. Letting a company's end customer see only its own sites is
deferred.

## Alternatives considered

- **Filtering by an organization the client sends.** Not an authorization
  boundary, and it invites confused-deputy bugs. Rejected.
- **Ownership only through long chains of relations.** It makes isolation
  harder to prove and to test. Rejected as the default.
- **PostgreSQL row-level security as the only control.** Each path would still
  need the right principal and organization. Not adopted; it could be added
  later as a second layer.
- **A database per organization.** No scale or isolation need justifies the
  operational cost. Deferred.
- **Roles and permissions as database tables.** More flexible, but authority
  changes would leave code review. Rejected for now.
- **A role check in TypeScript before the query.** A time-of-check to
  time-of-use gap. Rejected.
- **A policy engine, such as OPA or Cedar.** A new dependency for a table
  that the code handles. Rejected.
- **Vendor support access, organization hierarchies or delegation.** The
  riskiest capability, with no current user. Rejected. A future one needs its
  own ADR, with consent by the target organization, time limits, audit and
  revocation that takes effect on the next request.

## Consequences

- Each tenant feature has tests that deny another organization's reads and
  writes, including guessed identifiers.
- Memberships are created only by database tooling and the development seed.
  There is no membership administration and no audit of membership changes
  yet. Both are needed before people outside one company's staff use the
  product.

## Security

- Authority is decided on the server, in the same statement as the data
  access.
- Tests check that every action maps to the roles in the table, that every SQL
  statement that checks a membership also checks its role, that a role applies
  only in its own organization, and that removed access stops at the next
  request.
- Nothing here protects against platform operators with access to the
  database or to Docker.

## Operations and reversal

- Roles live in the code, so changing what a role may do is a reviewed code
  change, with no data migration.
- A new role or relationship needs its own ADR and a migration plan that keeps
  past audit records meaningful and never widens access during the migration.
