# ADR-010: PostgreSQL with checksummed forward-only migrations and least-privilege roles

- Status: Accepted
- Date: 2026-07-18

## Context

All tenant data, audit trails and job states live in PostgreSQL, and the
database enforces part of the product's rules: ownership, state transitions,
immutability. Its schema must change in a reviewed, repeatable way, and a bug
in the application must not be able to change the schema or delete history.

The database also needs its own lifecycle: cleaning the toolchain must never
touch data, and the administrator's credentials must never reach the
application.

## Decision

### The database service

- PostgreSQL 18.4, from the official image pinned by digest, runs in its own
  Compose project with one data volume and one internal network, `database`.
  No port is published, and clients join that network.
- TCP connections authenticate with SCRAM. The data volume carries labels of
  its image and authentication baseline, and an unknown or older volume does
  not start.
- Stopping and cleaning keep the data. Destroying it needs its own explicit
  command, which checks the labels of what it deletes.

### Three roles

| Role | May |
|---|---|
| `remoteops_local_admin` | Bootstrap and local maintenance only. |
| `remoteops_migrator` | Own the `remoteops` schema and apply migrations. It cannot create roles or databases. |
| `remoteops_runtime` | Connect, and use exactly the tables, columns and functions that each migration grants it. |

- The runtime role is the application's. It owns nothing, cannot run DDL and
  has no `DELETE` on tenant or audit tables. Grants are column by column where
  that matters: for example, it can read three columns of heartbeat receipts
  and insert into audit tables, but never update them.
- When the runtime needs a row lock that its grants do not allow, a narrow
  `SECURITY DEFINER` function does it, with a pinned `search_path`, no dynamic
  SQL, and `EXECUTE` granted to the runtime alone.
- Default `PUBLIC` access to databases, temporary objects and functions is
  revoked.

### Migrations

- Migrations are plain SQL files, `database/migrations/NNNN_name.sql`, applied
  in order by a small runner built on `psql` from the same PostgreSQL image.
- The runner reads each file once. The SHA-256 checksum it records and the
  bytes it executes come from that single read. It sends the file as an inert
  base64 literal that the server decodes and executes, so `psql` never parses
  migration text, and PostgreSQL's own parser decides what each statement is.
- Each migration runs in one transaction with its history row, under an
  advisory lock. Transaction control inside a migration fails and rolls the
  whole migration back.
- History is checked on every run: a changed, missing, unknown or reordered
  migration is an error. An applied migration is never edited; a correction is
  a new migration.
- Migrations only move forward. There are no down migrations.
- `./scripts/database test` applies every migration to a fresh disposable
  database, checks that a second run changes nothing, and checks the role
  privileges and the development seed there, before anything reaches the
  local database.

## Alternatives considered

- **A migration framework or image.** No language had been chosen when this
  was decided, and `psql` already provides the small workflow needed without
  a dependency. Deferred.
- **A client-side check for transaction control.** It reimplemented
  PostgreSQL's lexer, and reviews kept finding cases where the two disagreed.
  Replaced by server-side execution.
- **Down migrations.** They mislead once data exists. Forward-only migrations,
  checked on a disposable database first, are safer.
- **The bootstrap administrator as the application's role.** It defeats least
  privilege. Rejected.
- **PostgreSQL inside the toolchain project, or on the host.** Cleaning the
  toolchain could touch data, and the host must stay free of project tooling.
  Rejected.
- **Row-level security.** Possible later as a second layer. It cannot replace
  the authorization in each statement (ADR-002).

## Consequences

- A migration that needs to run outside a transaction, such as
  `CREATE INDEX CONCURRENTLY`, is not supported yet.
- Comments in applied migrations cannot be corrected, because the checksum
  covers them. Migrations 0017 to 0023 cite the earlier numbers of these
  records; `docs/adr/README.md` maps them.
- Backups, restore and production credential rotation are not designed yet.

## Security

- No database port is published, credentials are Docker volumes mounted only
  where they are needed (ADR-011), and each role has a separate credential.
- A bug or an injection in the application cannot change the schema, delete
  audit rows or read columns that no grant names.
- Anyone with access to the Docker daemon has the database too. Docker access
  is treated as root on the host.

## Operations and reversal

- The normal order is provision, migrate, seed. Each is a repository command,
  and none replaces credentials silently.
- Replacing the runner needs its own decision, and must keep the migration
  identifiers and checksums, or convert them in a verified way.
- A new PostgreSQL major version needs its own migration decision.
