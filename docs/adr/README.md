# Architecture decision records

Each record states one decision: its context, the decision, the alternatives
considered, its consequences, its security implications, and how to operate
or reverse it. When a decision changes, its record changes with it, in the
same pull request.

| Record | Decision |
|---|---|
| [ADR-001](001-modular-monolith.md) | One modular service in TypeScript, Fastify and PostgreSQL |
| [ADR-002](002-tenant-isolation.md) | The organization is the tenant boundary, checked in every statement |
| [ADR-003](003-device-identity-and-transport.md) | Devices connect out over HTTPS, each with one revocable credential |
| [ADR-004](004-presence-and-health.md) | Presence is computed from server receipts, health is the latest report |
| [ADR-005](005-remote-jobs.md) | Remote maintenance through allowlisted jobs that start at most once |
| [ADR-006](006-incidents-and-audit.md) | Bounded incidents, and an audit trail that claims only what it enforces |
| [ADR-007](007-operator-authentication.md) | Operators sign in through OpenID Connect, with revocable server-side sessions |
| [ADR-008](008-operator-console.md) | A server-rendered operator console without JavaScript |
| [ADR-009](009-device-ingress-resilience.md) | Device ingress refuses fast under load, within a measured envelope |
| [ADR-010](010-database-migrations-and-roles.md) | PostgreSQL with checksummed forward-only migrations and least-privilege roles |
| [ADR-011](011-development-environment-secrets-and-ci.md) | Containers for every tool, secrets in Docker volumes, and CI on GitHub Actions |

## Earlier numbers in migrations

An applied migration is never edited, because its checksum covers every byte
(ADR-010). Migrations 0017 to 0023 therefore cite these records by the
numbers they had when the migrations were written:

| In a migration | Now |
|---|---|
| ADR-0016 | ADR-002 |
| ADR-0018, ADR-0019, ADR-0020, ADR-0025 | ADR-005 |
| ADR-0023 | ADR-006 |

Their `TASK-` numbers name the work items in which they were written.
