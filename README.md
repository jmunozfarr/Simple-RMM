# RemoteOps

RemoteOps is a multi-tenant platform for technical service companies to
monitor and maintain the devices they look after at their customers' sites.
Devices only connect out, so customer networks stay closed to inbound
traffic. Maintenance runs only as approved, versioned runbooks, never as a
remote shell.

It is a portfolio project: a working control plane with an operator console,
tested end to end with simulated devices. It has not been deployed to
production.

![The console's overview: three devices online, one of them degraded, and a remote job waiting for approval](docs/images/overview.png)

## Try it

You need Docker Engine with Compose, and Git. Everything else runs in
containers. It is tested on Linux, on x86-64.

```bash
git clone https://github.com/jmunozfarr/Simple-RMM.git
cd Simple-RMM
./scripts/dev demo
```

The first run builds the toolchain image and downloads the dependencies,
about 1.3 GB, so it takes a few minutes. The command then:

1. starts PostgreSQL and the control plane with synthetic data: two
   organizations, their users, sites and assets, and two runbooks;
2. enrolls a simulated device on each of the three assets, through the same
   routes that real devices and people use;
3. requests two remote jobs and records two incidents;
4. returns once the devices are online. They keep reporting about every
   minute.

Open <https://localhost:34443/dev/login>. The browser warns about the
certificate, because its authority exists only on your machine: accept it for
localhost, or import the CA that `./scripts/control-plane ca-certificate`
prints. Then sign in as one of the seeded users:

| User | Role |
|---|---|
| Ana Admin | administrator in Acme Field Services |
| Oscar Operator | operator in Acme Field Services |
| Morgan Mixed | administrator in Acme Field Services, operator in Borealis Maintenance |
| Bea Borealis | administrator in Borealis Maintenance |

A short tour:

1. As **Oscar Operator**, open *Remote jobs*. The restart requested on
   Boiler room controller waits for an administrator other than its
   requester.
2. Sign out, sign in as **Ana Admin**, and approve it. The device runs it at
   its next poll, within about a minute, and the job's history records each
   step.
3. As **Morgan Mixed**, you see both organizations, with a filter for each
   one.
4. As **Bea Borealis**, you see only Borealis Maintenance. A link to one of
   Acme's pages answers as for a page that does not exist.

`./scripts/dev down` stops everything and keeps the data. A later
`./scripts/dev demo` enrolls new devices, and the earlier ones show as
offline.

## What it does

- **Organizations and roles.** Users belong to organizations through
  memberships, each with one role: administrator or operator. One person can
  belong to several organizations.
- **Inventory.** Sites, assets, and the devices bound to them.
- **Device identity.** An administrator issues one-time registration
  material, and the device enrolls with it and receives one revocable
  credential. Recovering a device needs new material from an administrator.
- **Presence and health.** Online, offline or unknown, computed from the
  server's receipts of authenticated heartbeats, and the latest health report:
  healthy, degraded or unhealthy.
- **Incidents.** Recorded on an asset, then acknowledged and resolved, with a
  history.
- **Remote maintenance.** Jobs on versioned runbooks from a closed catalogue,
  approved by a second administrator when the runbook requires it, delivered
  when the device polls, and started at most once.
- **Audit.** Device, incident and job events, readable only within their
  organization, which the application can neither change nor delete.
- **Operator console.** Pages rendered on the server, without JavaScript,
  usable with the keyboard alone, in light and dark themes. Operators sign in
  through OpenID Connect with multi-factor authentication.

![A remote job waiting for approval: its state, its timeline, its details, and the review form with Approve and Reject](docs/images/remote-job.png)

<p>
  <img src="docs/images/devices.png" width="49%" alt="The device list: three devices online in two organizations, one of them degraded">
  <img src="docs/images/incidents.png" width="49%" alt="The incident list: one acknowledged incident and one open incident, in two organizations">
</p>

## Architecture

```mermaid
flowchart LR
    operator["Operator's browser"] -- "HTTPS: console, OpenID Connect sign-in" --> server
    subgraph site["Customer site"]
        device["Device"]
    end
    device -- "outbound HTTPS only: enroll, heartbeat,<br/>health, poll, start, report" --> server
    server["Control plane<br/>TypeScript, Fastify, zod"] -- "SQL as a least-privilege role" --> database[("PostgreSQL")]
    server -. "OpenID Connect" .-> issuer["Identity provider"]
```

The control plane is one service, a modular monolith: each module owns its
routes, services and SQL. It has five production dependencies: Fastify, its
cookie plugin, openid-client, pg and zod. SQL is written by hand, with every
value passed as a parameter.

| Path | Contents |
|---|---|
| `apps/control-plane/src/` | the service, one directory per module |
| `apps/control-plane/dev/` | development only: the sign-in, the device simulator and the demo |
| `apps/control-plane/test/` | unit, integration, contract, browser and load tests |
| `database/` | forward-only migrations, role provisioning and the development seed |
| `docs/` | product, architecture, decisions, security and operations |
| `scripts/` | the entry points: `dev`, `infra`, `database` and `control-plane` |
| `tools/`, `docker/` | repository checks, certificate generation and the toolchain image |

## Security decisions

- **Tenant isolation in the statement that acts.** Every tenant row carries
  its organization, and composite foreign keys keep each child in its parent's
  organization. Each read or write checks the caller's membership in the same
  SQL statement, so the check and the action cannot disagree. Another
  organization's resource answers 404, like one that does not exist
  ([ADR-002](docs/adr/002-tenant-isolation.md)).
- **Devices connect out, over verified TLS.** There is no inbound connection,
  broker or persistent session. The server keeps only an HMAC-SHA-256
  verifier of each device secret, keyed with a pepper held outside the
  database ([ADR-003](docs/adr/003-device-identity-and-transport.md)).
- **No remote shell.** A job names an immutable runbook version from a closed
  catalogue that only reviewed migrations change, and it takes no free-form
  input ([ADR-005](docs/adr/005-remote-jobs.md)).
- **Approval by a second person, and at most one start.** The database
  enforces both: a constraint keeps the creator from approving, a trigger
  allows only the documented transitions, and one conditional update decides
  the start. A device that retries gets the same answer
  ([ADR-005](docs/adr/005-remote-jobs.md)).
- **Operator sessions.** OpenID Connect with PKCE and a required MFA level.
  Tokens are discarded, and the database keeps only a digest of each session,
  whose cookie is `__Host-`, `Secure` and `HttpOnly`. Every state-changing
  request must carry the exact `Origin`
  ([ADR-007](docs/adr/007-operator-authentication.md)).
- **A console without JavaScript**, under a strict Content Security Policy,
  with HTML escaping enforced by types
  ([ADR-008](docs/adr/008-operator-console.md)).
- **Least-privilege database roles.** The application's role owns nothing,
  cannot change the schema, and cannot delete tenant or audit rows.
  Migrations are checksummed and forward-only
  ([ADR-010](docs/adr/010-database-migrations-and-roles.md)).
- **Device ingress that refuses fast**, with bounded waits and limits per
  device and per source address
  ([ADR-009](docs/adr/009-device-ingress-resilience.md)).
- **No secret in the repository or the logs.** Each secret lives in its own
  Docker volume, and every commit is scanned with gitleaks
  ([ADR-011](docs/adr/011-development-environment-secrets-and-ci.md)).

The [threat model](docs/security/initial-threat-model.md) lists the trust
boundaries, the threats and the accepted risks.

## How it is tested

| Tests | What they cover |
|---|---|
| Unit, about 600 | validation, policies, the job and device state machines, the console's pages and escaping |
| Integration, about 160 | against PostgreSQL: authorization, isolation between organizations resource by resource, concurrent changes, the database's own guards |
| Contract | the device routes over real TLS, including refused plain HTTP and wrong host names; the OpenID Connect sign-in against a local issuer |
| Browser | keyboard-only journeys and automated WCAG 2.2 AA checks in Chromium, Firefox and WebKit |
| Load | 1,000 simulated devices against one instance limited to 1 CPU and 512 MiB: a p95 of 6 ms at a steady rate, and a burst of 1,000 simultaneous heartbeats, all accepted |

GitHub Actions runs the secret scan, the checks, both contract tests, the
broader validation and the demo on every pull request.

## Decisions

Eleven [architecture decision records](docs/adr/README.md) state each decision
with its alternatives, consequences and security. To start with:

1. [Tenant isolation](docs/adr/002-tenant-isolation.md): the organization as
   the boundary, checked in every statement.
2. [Remote jobs](docs/adr/005-remote-jobs.md): allowlisted maintenance that
   starts at most once, even with duplicate delivery and lost answers.
3. [Device identity and transport](docs/adr/003-device-identity-and-transport.md):
   outbound HTTPS, one revocable credential per device.
4. [Device ingress resilience](docs/adr/009-device-ingress-resilience.md): a
   measured workload envelope, and fast refusal beyond it.

Also in `docs/`: the [product vision](docs/product/vision.md), the
[domain model](docs/architecture/domain-model.md), the
[personas and permissions](docs/product/personas-and-permissions.md) and the
[console design](docs/product/console-design.md).

## Development

Only Docker Engine with Compose and Git run on the host. Node.js, pnpm,
PostgreSQL, the linters, the test runners and the browsers run in containers
started by the scripts in `scripts/`.

```bash
./scripts/dev up                      # the development server with the seed data
./scripts/control-plane format-check  # then lint, static, typecheck, unit, integration and build
./scripts/dev browser-test            # the browser tests, against the running server
./scripts/dev down                    # stop everything, keeping the data
```

The [development workflow](docs/operations/development-workflow.md) and the
[local infrastructure](docs/operations/local-infrastructure.md) guides cover
setup, every command and the containers' restrictions.

## Limits

- The devices are simulated. A real agent, with real runbooks, needs its own
  decisions: the production runbook catalogue is empty.
- One instance, designed and load-tested for 1,000 devices.
- Memberships are created in the database. The console does not administer
  them yet.
- Audit rows are protected from change but are not tamper-evident, and they
  are kept indefinitely. Heartbeat receipts have no retention period yet.
- The development sign-in exists only in the development build. Anywhere else,
  operators sign in through an OpenID Connect provider.

## License

RemoteOps is free software under the
[GNU Affero General Public License, version 3 only](LICENSE)
(`AGPL-3.0-only`). You may run, study, change and share it. Whoever shares
it, or lets others use a changed version over a network, must offer them its
source code under the same license.
