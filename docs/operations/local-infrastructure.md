# Local infrastructure

The PostgreSQL of local development, the roles and migrations of its database, and
the versions that the repository pins. It is not a production topology: it has no
backups, TLS or high availability.

Run the commands from the repository root, after `./scripts/dev build`.

## PostgreSQL

One PostgreSQL, in its own Compose project, `remoteops-infrastructure` (ADR-010):

| Command | What it does |
|---|---|
| `./scripts/infra start` | Creates the password if there is no data yet, starts PostgreSQL, waits until it is healthy and checks its access |
| `./scripts/infra health` | Checks the password, the container and the access again, without starting anything |
| `./scripts/infra status`, `./scripts/infra logs` | Print the state of the container and its last 200 log lines |
| `./scripts/infra stop` | Stops the container |
| `./scripts/infra clean` | Removes the stopped container and the network |
| `./scripts/infra config` | Checks the Compose file without creating anything |
| `./scripts/infra validate` | Tries all of this on a disposable PostgreSQL, in about half a minute |
| `./scripts/infra reset --confirm-destructive-reset` | Deletes the container, the network, the data and the password |

Only `reset` deletes data or the password. Do not use `docker compose down
--volumes` or `docker volume prune --all` instead: they can delete the data without
any of the checks below.

The container, the network and the volumes have fixed names. If something else has
one of them, no command uses it or deletes it: they check the labels that
`compose.infrastructure.yaml` and the scripts give.

### Administrator password

The administrator is `remoteops_local_admin`, a maintenance identity that the
application never uses. Its password, 32 random bytes in hexadecimal, is in the
volume `remoteops-secret-postgres-bootstrap` (ADR-011). PostgreSQL and the
administrator clients of `compose.database.yaml` mount it read-only, and no other
service does. The scripts never print it.

A password is never replaced. If there is data but no password, `start` refuses to
create another one, because it would not open that data: restore the original, or
delete the data with `reset`.

### Access

- PostgreSQL publishes no port. Its only network is the internal `database`, where
  clients connect to `postgres:5432`. Whoever controls Docker can still reach it.
- Every TCP connection needs the password (SCRAM-SHA-256). `POSTGRES_INITDB_ARGS`
  sets this when the data is created. `start` and `health` then ask PostgreSQL how
  it reads its own rules, in `pg_hba_file_rules`. If any rule lets a TCP connection
  in without the password, `start` stops the container and keeps its data.
- The Unix socket inside the container needs no password. No other container mounts
  it.

### Reset

`reset` checks everything before its first deletion. It refuses if something with
one of the names is not RemoteOps', or if another container, such as the
development server, still uses the network or a volume. Then it deletes the
container, the network, the data and, last, the password. If it stops halfway, run
it again.

The device verifier pepper and the passwords of the application's roles survive, and
`./scripts/database provision` reuses those passwords.

### Container

- The image is [pinned by digest](#pinned-versions).
- PostgreSQL 18 keeps its data in `/var/lib/postgresql/18/docker`, so the volume is
  mounted at `/var/lib/postgresql`. Its labels record the version and the access
  rules that it was created with, and `start` refuses a volume without them.
- The root file system is read-only, and `/tmp`, `/run` and `/var/run/postgresql` are
  in memory. It has `no-new-privileges` and `pids_limit: 128`.
- The official image starts as root, to prepare the data, and then switches to its
  `postgres` user. It therefore keeps Docker's default capabilities, unlike the other
  containers of the project.

## Roles and migrations

`./scripts/database` works on a PostgreSQL that is already running (ADR-010):

| Command | What it does |
|---|---|
| `./scripts/database provision` | Creates the two roles of the application, their passwords and the schema. If they exist, it keeps them and sets their basic rights again |
| `./scripts/database migrate` | Applies the missing migrations, and refuses if an applied one has changed |
| `./scripts/database seed` | Adds the synthetic development data, without changing existing rows (ADR-011) |
| `./scripts/database verify` | Checks the history of migrations and the rights of the roles |
| `./scripts/database health` | The same as `./scripts/infra health` |
| `./scripts/database config` | Checks the Compose file and the list of migrations, without connecting |
| `./scripts/database test` | Tries the migrations, the rights and the seed on a disposable database |
| `./scripts/database validate` | Runs all of these except `seed` |

### Roles

| Role | Use |
|---|---|
| `remoteops_local_admin` | Creates the other two and the disposable databases |
| `remoteops_migrator` | Owns the schema `remoteops` and applies the migrations. It cannot create roles or databases |
| `remoteops_runtime` | The application. It has only the rights that the migrations grant: it cannot change the schema, read the history of migrations, add users or memberships, or change audit events |

These rights do not separate organizations. The server does, in every statement
(ADR-002).

The commands connect from one-shot containers, in `compose.database.yaml`. Each one
mounts, read-only, only the passwords that it needs, and `psql` reads them from
files, never from an argument or an environment variable.

### Role passwords

The migrator and the runtime role have one password each, with 48 characters, in the
volumes `remoteops-secret-database-migrator` and `remoteops-secret-database-runtime`
(ADR-011). A container without network generates them. The scripts never print or
replace them, and cannot rotate them.

`provision` accepts two states: the roles, the schema and both passwords exist, or
there are no roles and no schema. In the second one it creates them, with both
passwords if they survived a `reset`, or with two new ones. It refuses anything in
between, such as a role without its password, and a person has to decide how to
recover. At the end it checks that each password opens its role.

### Writing a migration

- Name it `NNNN_name.sql`, with the next number. The number identifies it.
- Never edit an applied migration: `remoteops.schema_migrations` keeps its SHA-256,
  and `migrate` refuses any difference. There is no undo either; add a new one.
- The pending migrations and their history run in one transaction, under a lock. If
  one fails, none of them stays.
- PostgreSQL runs each file inside that transaction, so some things always fail:
  `BEGIN`, `COMMIT`, savepoints and the like; `COPY … FROM STDIN`; `psql` commands;
  text that is not UTF-8; and what cannot run in a transaction, such as `VACUUM` or
  `CREATE INDEX CONCURRENTLY`. ADR-010 has the details.
- A table with data of a tenant needs its own `organization_id`, or an enforced path
  to one, and a test that other organizations cannot reach it (ADR-002).

`test` also makes an upgrade fail halfway, to see that nothing of it stays, and runs
the examples in `database/test-fixtures/migration-contract/`: those in `accepted`
must work, and those in `rejected` must fail without leaving anything.

## Pinned versions

| Version | Pinned in | After a change, run |
|---|---|---|
| Node.js | `docker/toolchain/Dockerfile`, `scripts/dev`, `apps/control-plane/package.json` (`engines`) | `./scripts/dev build`, `versions` and `validate` |
| pnpm | `docker/toolchain/Dockerfile`, `scripts/dev`, `scripts/validate`, `package.json` (`packageManager`) | The same |
| PostgreSQL | `compose.infrastructure.yaml`, `compose.database.yaml`, `scripts/infra`, `scripts/database` | `./scripts/infra validate` and `start`, `./scripts/database validate` |
| Playwright | `compose.development.yaml`, `scripts/control-plane`, `apps/control-plane/package.json` (`@playwright/test`) | `./scripts/control-plane lock` and `install`, `./scripts/dev browser-test` |
| gitleaks | `compose.secret-scan.yaml`, `scripts/dev` | `./scripts/dev secret-scan` |
| Docker Compose, in CI | `.github/workflows/ci.yaml`, with its SHA-256 | CI |

Change every place of a version in the same pull request. `git grep` the old one to
find any other, for example in these pages. Then run its commands, and the checks
in the order that [CI](development-workflow.md#continuous-integration) runs them.

- **Images.** Choose an exact tag of the same variant, such as `bookworm`, never
  `latest`. Check it with `docker buildx imagetools inspect <tag>`: it must be the
  official image, and an index with `linux/amd64` and `linux/arm64`. Pin the digest
  of the index, not that of one platform.
- **pnpm.** The npm of the image installs it, not Corepack. Git and OpenSSL are
  Debian's packages, without a pin of their own.
- **PostgreSQL.** Keep the label `image-baseline` in `compose.infrastructure.yaml`
  and its value in `scripts/infra`: they say which version created the data, and
  `start` refuses any other. A new major version cannot open the existing data, so
  it needs its own migration decision.
