# ADR-011: Containers for every tool, secrets in Docker volumes, and CI on GitHub Actions

- Status: Accepted
- Date: 2026-12-10

## Context

The project must build, test and run the same way on any machine with Docker,
without installing runtimes, databases or test tools on the host. Access to
the Docker daemon is equivalent to root on the host, so containers must not
widen it further.

Local development needs real secrets: database passwords, the device verifier
pepper, a TLS bundle and, optionally, an OpenID Connect client secret. They
must never enter the repository or a log, where a credential committed by
mistake would stay in the history. Local sign-in must not require an
identity provider, and that shortcut must never reach a production build.
Checks that run only on the developer's machine are easy to skip or forget.

## Decision

### Containers only

- The host provides Docker Engine with Compose, Git and an editor. Node.js,
  pnpm, PostgreSQL, the linters, the test runners, the browsers and the
  secret scanner run in containers, started by repository scripts:
  `./scripts/dev`, `infra`, `database` and `control-plane`.
- Every service runs without privileges: no privileged mode, host network,
  arbitrary host mount or Docker socket. Capabilities are dropped,
  `no-new-privileges` is set, root file systems are read-only where possible,
  and process counts are limited. Containers that write to the repository run
  as the host's user. Published ports bind to loopback.
- `tools/check-compose.mjs` checks every Compose file as Docker Compose
  renders it, and fails if a service holds, reaches or publishes more than its
  entry allows.
- Stopping and cleaning keep data and secrets. Each destructive reset is its
  own command, with an explicit confirmation flag, and checks the labels of
  what it deletes.

### Secrets in Docker volumes

- Each secret lives in its own Docker named volume: the PostgreSQL bootstrap
  password, the migrator and runtime passwords, the device verifier pepper,
  the TLS server certificate and key, and the OIDC client secret. The public
  CA certificate has its own volume.
- A secret is generated inside a container with no network, written under a
  temporary name and then renamed, and never replaced silently. The OIDC
  client secret is the exception: it is imported once from standard input,
  and never echoed.
- Each container mounts only the volumes it needs, read-only. The control
  plane never sees the migrator or bootstrap passwords, and a device
  simulator gets only the public CA.
- No value is ever printed. The only output is the public CA certificate, on
  request, for the browser.
- The development TLS bundle has a P-256 CA valid for 366 days and a server
  certificate valid for 365. The CA's private key is discarded after signing,
  so rotation replaces the whole bundle, and the browser imports the new CA
  once a year.

### Development environment

- `./scripts/dev up` provisions what is missing, migrates and seeds the local
  database, builds and starts a development server, and prints its sign-in
  address on `https://localhost`.
- The development server is a separate entry point, outside `src/`, built into
  its own output. It reuses the production wiring and replaces only the
  sign-in: `/dev/login` lists the seeded users and starts a session as one of
  them. Authorization is the production code, so a seeded operator meets the
  same checks as a real one.
- It refuses to start without an explicit development marker, and it is
  published on loopback only. Every production build checks that its output
  contains none of the development sign-in code.
- The seed data is synthetic: two organizations, users with both roles,
  including one who is an administrator in one organization and an operator in
  the other, sites, assets and two synthetic runbooks.
- `./scripts/dev simulate-device` enrolls a simulated device over HTTPS with
  registration material read from standard input, and keeps its credential in
  memory.
- `./scripts/dev demo` is the one command for a first look. It runs `up`, then
  starts in the background one simulated device on each seeded asset. The
  devices are created only through the server's routes, as people and devices
  use them: seeded users sign in, issue registration material and sign out,
  and each device enrolls with its material. The first time, when those assets
  have no device yet, seeded users also request two remote jobs and record two
  incidents, so the console has something to show. The devices then follow
  the device retry contract (ADR-009) until `./scripts/dev down`. Their
  credentials live only in memory, so a later run enrolls new devices, and the
  earlier ones show as offline.

### Continuous integration

- GitHub Actions runs one job on every pull request, every push to `main` and
  on demand, on a clean `ubuntu-24.04` runner, within 30 minutes. Each step is
  a repository script: the setup from nothing, the checks in order, both
  contract tests, the broader validation and, last, `./scripts/dev demo`, which
  starts the environment as a first-time visitor would.
- The workflow token can only read the repository. The workflow uses no
  secret, no cache and no trigger that runs with write access. Its only
  action, `actions/checkout`, is pinned by commit and keeps no credential.
- Docker Compose is installed at a pinned version, verified against a pinned
  SHA-256, because the Compose checks depend on how Compose renders files.
- The first check is a secret scan. `./scripts/dev secret-scan` runs
  gitleaks, pinned by digest, over every commit of every branch, including
  encoded text, and fails on any finding that `.gitleaksignore` does not
  list by its fingerprint. A `gitleaks:allow` comment in the code silences
  nothing.
- The secrets that a run creates are disposable and die with the runner.
- The device load test (ADR-009) stays on the development PC, because a shared
  runner would distort its timings. The browser tests (ADR-008) also run
  locally for now.

## Alternatives considered

- **Tools installed on the host.** Versions drift between machines, and every
  tool is one more thing to install and trust. Rejected.
- **Secrets as files in the home directory.** They needed about 800 lines of
  hardening against symlinks and races, Linux-only tools, and bind mounts of
  host files. Replaced by volumes.
- **Secrets in environment variables.** They show up in process listings and
  in the environment of every child process. Rejected.
- **A secret manager or the system keyring.** A new dependency on the host.
  Rejected.
- **Keeping the development CA's private key**, to renew the server
  certificate under the same CA. The CA has no name constraints, so whoever
  read the key could sign a certificate for any site, which a browser that
  imported the CA would trust. Rejected.
- **A development sign-in in the production build, behind a flag.** One
  misconfiguration away from an authentication bypass. Rejected.
- **A local OpenID Connect provider for development.** It would exercise the
  real sign-in, but needs a provider container, a trusted HTTPS origin and a
  client secret. The OIDC contract test covers that path instead.
- **A self-hosted CI runner on the development PC.** It would run pull request
  code with Docker access next to the real local secrets. Rejected.
- **Caching images or dependencies in CI.** Faster, but a cache is shared
  across branches and can be poisoned. Deferred until run times justify it.
- **TruffleHog for the secret scan.** It has more detectors, but by default it
  checks each credential it finds against its provider, which sends the
  credential out, and its license is AGPL-3.0. Rejected.
- **Betterleaks**, gitleaks' successor by the same authors. Its version 2,
  which changes the command line and the configuration, was still a release
  candidate. Deferred.
- **The runner's own Docker Compose.** An older version rendered files
  differently, and a check failed. Replaced by the pinned version.

## Consequences

- A new machine needs Docker and the first-time setup commands of
  `docs/operations/development-workflow.md`, and nothing from the home
  directory.
- Deleting Docker's volumes loses the secrets together with the data.
- The pinned Compose in CI is updated by hand, towards the version on the
  development PC, under the dependency policy.
- A full CI run takes about seven minutes.
- gitleaks now receives only security fixes. Its rules know the formats of
  well-known providers, private keys and generic assignments, not the
  project's own credentials, which exist only in volumes and in memory.

## Security

- Docker access remains the trust boundary. No container adds privileges,
  host networking, host mounts or the Docker socket.
- Secrets never reach the repository, command arguments, environment values
  or logs, and each container sees only its own.
- The CI runner holds no personal credential or production data, and its
  token can only read.
- The secret scan's container only reads the repository and has no network,
  so nothing it finds leaves the machine. It prints only fingerprints
  (commit, file, rule and line), never a value, an author or an email
  address.
- The demo devices' container, like the simulator's, reaches only the server
  and holds only the public CA. The registration material and device
  credentials that it creates never leave its memory, and it prints
  identifiers, never a secret or an answer's body.
- A browser that imports the development CA trusts only what it signed before
  its key was discarded: one server certificate, for `localhost`,
  `127.0.0.1` and `control-plane`.
- Not claimed: encryption at rest beyond Docker's storage, or protection from
  root or Docker users.

## Operations and reversal

- Setup, checks, validation, cleanup and reset are separate commands.
- The TLS bundle is rotated with `./scripts/control-plane
  rotate-heartbeat-certificates`, followed by a restart and a new CA in the
  browser.
- Deleting `.github/workflows/ci.yaml` removes CI. It keeps no state.
- A finding of the secret scan that is not a secret is silenced by adding its
  fingerprint to `.gitleaksignore`, with the reason, in a reviewed pull
  request. A real one is replaced, because removing it from the history
  does not make it secret again.
