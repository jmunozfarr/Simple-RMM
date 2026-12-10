# Development workflow

## Host and container boundary

The host provides Docker Engine and Compose, Git, `gh`, and an editor.

Clone the repository anywhere. The Compose projects and the secret volumes have fixed names, so two checkouts on one machine share them.

Project runtimes, package managers, databases, migration tools, linters, formatters, test runners, application services, and device simulators must run inside project containers.

Do not install project tooling globally on the host.

Normal operations must be exposed through reviewed repository scripts that keep build, start, stop, validation, cleanup, and destructive reset separate.

## Required container constraints

Project containers must not:

* mount the Docker socket;
* use privileged mode;
* use host networking without an explicitly approved requirement;
* mount the host root filesystem;
* mount the complete home directory, `.ssh`, or `.config`;
* write to the working tree as root;
* depend on undeclared host services.

Mount only the project directory and explicitly declared named volumes.

Published ports must bind to loopback by default unless external access is explicitly required.

Containers writing to the working tree must use the host UID and GID.

Persistent databases, caches, and runtime state must use named volumes or ignored project-local directories, never Git-tracked data.

`./scripts/control-plane` and `./scripts/infra` check their Compose files right before they start their services, and in `config`; `./scripts/database` checks its own in `config` and `validate`. The rules, and the secrets, networks and ports of each service, are in `tools/check-compose.mjs`. It refuses every setting that it does not know, and its errors name the file, the service and the setting. To give a service something new, change both its Compose file and that table. The toolchain has its own check, in `./scripts/dev validate`.

## Container toolchain

The toolchain is one Node.js and pnpm image that also includes Git and OpenSSL.

The toolchain is a one-shot development boundary. It does not start an application, database, queue, gateway, or published port.

### First-time bootstrap

The host requires only Docker Engine and Docker Compose for project tooling.

From the repository root:

```bash
./scripts/dev config
./scripts/dev build
./scripts/dev versions
./scripts/dev validate
```

`config` generates the ignored repository-root `.env` containing the invoking user's positive numeric `LOCAL_UID` and `LOCAL_GID`.

It replaces the file atomically and validates the resolved Compose configuration.

Do not edit the generated `.env` to impersonate another user.

Every dispatcher command verifies that the configured identity matches the invoking user.

The first build may:

* pull the pinned official Node.js image;
* install the minimal Debian Git and OpenSSL packages;
* install the pinned pnpm version inside the image.

The first build therefore requires outbound registry and package-network access when the required layers are not already local.

`versions` and `validate` use the built image, install no repository dependencies, and start no application service.

### Daily toolchain commands

```bash
./scripts/dev versions
./scripts/dev shell
./scripts/dev validate
./scripts/dev clean
```

`versions` fails when the toolchain differs from the pinned baseline.

`shell` opens an interactive non-root shell inside the toolchain container.

`validate` verifies:

* resolved Compose configuration;
* container identity;
* mounts and filesystem restrictions;
* Linux capability restrictions;
* cache ownership;
* cleanup boundaries;
* disposable destructive-reset behavior.

`clean` removes only stopped, labeled toolchain containers.

It preserves:

* named cache volumes;
* the normal isolated Compose network;
* source files and lockfiles;
* unrelated Docker resources.

`clean` is idempotent and does not create missing volumes or networks.

To change the version of Node.js, pnpm or any other pinned tool, see [Pinned versions](local-infrastructure.md#pinned-versions).

### Secret scan

`./scripts/dev secret-scan` runs gitleaks 8.30.1, from its official image pinned by digest, over every commit of every branch, including text in base64, hex or percent encoding. Its container only reads the repository and has no network. It prints how many commits it scanned and, for each finding, only its fingerprint, `commit:file:rule:line`: never the value, the author or the email address. It fails if any finding is missing from `.gitleaksignore`.

For each finding:

1. look at the line it names, without copying the value anywhere;
2. if it is a real credential, replace it where it is issued: rewriting the history does not make it secret again;
3. if it is not a secret, for example a synthetic test value, add its fingerprint to `.gitleaksignore`, after a comment line that says why, in the pull request that brings it.

A `gitleaks:allow` comment in the code silences nothing. The rules know the formats of well-known providers, private keys and generic assignments such as `password = "..."`. The project's own credentials have no rule: they live only in Docker volumes and in memory.

## Local development environment

ADR-011 adds a usable local control plane:

```bash
./scripts/dev up     # then open https://localhost:34443/dev/login
./scripts/dev demo   # up, then simulated devices on the seeded assets
./scripts/dev logs   # prints the server's log
./scripts/dev down   # stops it and PostgreSQL; data is kept
```

`up` runs the existing non-destructive steps in order. Each provisioning step only creates what is missing and otherwise validates it:

1. `./scripts/dev config`, and `./scripts/dev build` when the toolchain image is missing;
2. the device verifier pepper (in the Docker volume `remoteops-secret-device-verifier-pepper`, ADR-011) and the heartbeat TLS bundle;
3. `./scripts/control-plane install` (frozen lockfile);
4. `./scripts/infra start`;
5. `./scripts/database provision`, `migrate` and `seed`;
6. the production and development builds, then the development control plane (`compose.development.yaml`).

Run `up` again after changing code: it rebuilds and recreates the server, which signs everyone out.

### Demo

`./scripts/dev demo` is the one command for a first look at the console. It runs `./scripts/dev up`, then starts the demo devices in the background (`demo-devices` in `compose.development.yaml`, from `apps/control-plane/dev/demo-devices.ts`), and returns once they are online, within about a minute. It prints what was done and who can sign in.

Everything goes through the server's own routes, as people and devices use them (ADR-011):

1. Ana Admin, Bea Borealis, Morgan Mixed and Oscar Operator sign in at the development sign-in.
2. For each seeded asset, an administrator of its organization issues registration material that expires in 10 minutes, and a simulated device enrolls with it: Ana Admin for *Boiler room controller* and *Cold storage unit* in Acme Field Services, and Bea Borealis for *Pump station 3* in Borealis Maintenance.
3. Only when none of these assets had a device yet, that is on a fresh database:
   * Oscar Operator requests *Restart service (development)* on Boiler room controller. It waits for the approval of Ana Admin or Morgan Mixed, for up to 24 hours.
   * Oscar Operator requests *Collect diagnostics (development)* on Cold storage unit. It needs no approval, so the device runs it at its first check.
   * Oscar Operator records an open incident on Cold storage unit, and Morgan Mixed records one on Pump station 3, which Bea Borealis acknowledges.
4. The four users sign out.
5. Each device then runs as `./scripts/dev simulate-device` does: it waits a random 0 to 60 seconds, then sends a heartbeat and checks for jobs about every minute, and runs the jobs it may run. After its first accepted heartbeat it also reports its health: Degraded for Cold storage unit, Healthy for the other two.

A job that you approve in the console therefore runs within about a minute. The devices keep reporting until `./scripts/dev down`, which stops them with the server and keeps every record. While they run, `./scripts/dev demo` only restarts the server, and `./scripts/dev up` leaves them running.

Their credentials exist only in the container's memory and are never printed or written; the log names devices and credentials by identifier. A run after `down` therefore enrolls three new devices, and the earlier ones show as Offline. The container has the simulator's restrictions: it joins only the internal device network, holds only the development CA certificate, and has no database access. If a step fails, the command prints the last lines of the demo's log, removes its container and exits with an error.

### Development sign-in

`/dev/login` lists the seeded users (`database/development-seed.sql`) and starts a session as one of them:

| User | Memberships |
|---|---|
| Ana Admin | administrator in Acme Field Services |
| Oscar Operator | operator in Acme Field Services |
| Morgan Mixed | administrator in Acme Field Services, operator in Borealis Maintenance |
| Bea Borealis | administrator in Borealis Maintenance |

Only these synthetic users can sign in. Every request then goes through the production policy and repositories, so memberships, roles and tenant isolation apply unchanged. Sessions are a random value in an `HttpOnly`, `Secure`, `SameSite=Strict` cookie, held in the server's memory for at most eight hours. Unsafe requests (`POST`, `PATCH`) need the exact `Origin: https://localhost:34443`, so use `localhost`, not `127.0.0.1`, in the browser. The pages with forms send `Referrer-Policy: same-origin`, so the browser's form posts carry that origin (ADR-008).

Sign out from `/dev/login` or with any dashboard's "Sign out" button: in the development server, `POST /auth/logout` ends the development session and returns to `/dev/login` (ADR-008).

Signed in, the browser shows the console, `/dashboard`, `/dashboard/devices`, `/dashboard/incidents`, `/dashboard/remote-jobs` and `/dashboard/runbooks`, and the JSON APIs such as `/sites`, `/assets` and `/runbooks`. Write APIs need the origin header. For example, with a cookie jar from a form sign-in:

```bash
CA="$(mktemp)"; ./scripts/control-plane ca-certificate >"$CA"
curl --cacert "$CA" -c jar -H 'Origin: https://localhost:34443' \
  -d 'userId=5eed0000-0000-4000-8000-000000000101' https://localhost:34443/dev/login
curl --cacert "$CA" -b jar -H 'Origin: https://localhost:34443' -H 'Content-Type: application/json' \
  -d '{"displayName":"New site"}' \
  https://localhost:34443/organizations/5eed0000-0000-4000-8000-0000000000a1/sites
```

The console pages share one layout and one stylesheet (ADR-008). The stylesheet is `apps/control-plane/src/console/console.css`, served from memory at `/static/console.<hash>.css`, where `<hash>` changes with its content, so an edit takes effect on the next `./scripts/dev up`. The pages carry no script and load nothing from another origin; their CSP is `default-src 'none'; style-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'`. Under `/dashboard`, a request without a session answers `401` with a page that links to `/dev/login`, and refusals and errors answer console pages. The JSON routes keep their JSON answers.

The footer links to `/dashboard/preferences`, where you choose the theme (System, Light or Dark) and the time zone in which the console shows times (UTC until you choose). The choices live in this browser only, in the `__Host-remoteops-preferences` cookie for a year; signing out keeps them, and they grant nothing (ADR-008).

The overview, `/dashboard`, is the console's home page, where signing in lands (ADR-008). It shows what needs attention in your organizations: the fleet's presence and health, as bars with their counts in text; the jobs waiting for your approval if you are an administrator in any of them, and otherwise your own requests still waiting for one; the jobs waiting for a resolution, `ambiguous` or started and expired; the devices that are not online, offline first; and the unresolved incidents, open first. Each part shows its newest few (5 jobs, 10 devices, 10 incidents) with how many there are and a link to the full list. A job's Review or Resolve link leads to the form on its page, where you decide after seeing its details; a job that only another organization's administrators can resolve says so instead. The overview itself changes nothing. A member of several organizations sees each record's organization.

The device list, `/dashboard/devices`, shows each device by the name of the asset it is bound to, with the asset's site, its presence (Online, Offline or Unknown), its health (Healthy, Degraded, Unhealthy, or No report) and its last heartbeat; the devices that are not online come first. A member of several organizations can narrow it to one with the organization links (`?organization=<id>`); another organization answers `404`. The device page, `/dashboard/devices/{deviceId}`, shows the presence and health with what they mean, the last heartbeat and health snapshot, the unresolved incidents recorded on the device's asset with or without the device (the 10 most recently changed, and how many there are), the device's 5 newest remote jobs, and the identifiers at the end. Its Request maintenance and Record incident buttons open the forms at `/dashboard/devices/{deviceId}/request-maintenance` and `/dashboard/devices/{deviceId}/record-incident`. The page of a job or an incident links to its device's page while the device is active and bound to an asset. Another organization's device answers `404`, and so do its forms.

Both forms follow ADR-008, and any member of the device's organization may use them:

* **Request maintenance:** choose one of the runbook catalogue's available versions and an expiry of 1, 4, 8 or 24 hours (4 unless you choose another), which counts from when you post the form. The job is created on the device and its asset, and waits for approval if the runbook needs it. The job's page then confirms it ("You requested this job."). A form without a runbook comes back with the problem at the top. So does one whose version was withdrawn after the page loaded, with the catalogue as it is now. If no version is available, the page says so in place of the form.
* **Record incident:** describe what is happening, in up to 1,024 characters. The incident is recorded open, on the device's asset and with the device, and its page confirms it ("You recorded this incident."). A blank summary brings the form back with the problem at the top.

Each form carries a request identifier, new each time the page loads, that becomes the new record's id. Posting it again, after a double click or a lost response, creates nothing more and leads to the same record. A used form with another runbook or summary answers `409`, with a link to a new form. A device that has moved to another asset since the form loaded also answers `409`, and nothing is created.

The incident list, `/dashboard/incidents`, shows each incident by its summary, with its state, its asset and site, who recorded it and its last change, newest change first. A member of several organizations can narrow it to one with the organization links (`?organization=<id>`); another organization answers `404`. The incident page, `/dashboard/incidents/{id}`, shows the state with its meaning, the summary, the details, the history with each person's name, and the identifiers at the end. Its one form offers the transitions that the incident's state allows (ADR-008): acknowledge or resolve an open incident, resolve an acknowledged one. Any member of the incident's organization may use it. The form carries the state that the page showed, so if the incident changed after the page loaded, nothing changes and the answer says why. For two minutes after your own action, the page confirms it, for example "You acknowledged this incident.".

The runbook catalogue, `/dashboard/runbooks`, lists every version of every runbook, the same for every organization: its title and summary, its version, whether its jobs need approval, and whether it is available or was withdrawn, when and why. A job's page links to the version that the job keeps, which may since have been withdrawn. The page offers no action: runbooks are published and withdrawn only by reviewed database changes (ADR-005), and `GET /runbooks` still lists the available versions only.

Development sign-in does not exercise OIDC; `./scripts/control-plane oidc-contract` remains the check for that path.

### Failed requests

An operator request that fails answers `500` with a reference, new each time, on the console's error page or in the JSON answer (`{"error":"internal server error","reference":"d085146f06d8"}`). Look it up in the server's log:

```bash
./scripts/dev logs | grep d085146f06d8
```

The line, an `operator-request-failed` event, says what failed and where:

* the request's method and route pattern, for example `/organizations/:organizationId/sites`;
* the error's class and code, and the table, column and constraint if PostgreSQL names them;
* in `raisedBy`, the database function that raised the error, if one did, with the line, counted from the start of the function's body;
* in `stack`, the positions in the code that led to the error.

The line never holds the error's message or detail, the SQL or its values, the URL, the headers, the cookies, the body, or the identifier of a user, an organization or a record, because they can carry secrets or customer data. PostgreSQL's own log does keep its messages and details; `./scripts/infra logs` prints its last 200 lines. Refusals (`4xx`) are not logged.

With OIDC, each request first reads its session from PostgreSQL. If that read fails, the request answers `401`, as it does without a session, and the log keeps an `operator-session-read-failed` event with the same fields and no reference. Development sessions are in memory, so this does not happen here.

A device request that fails answers `500` without a reference. The log keeps an event with the same fields, except the method and the route: `device-enrollment-internal-failure`, `device-heartbeat-internal-failure`, `device-health-internal-failure` or `device-job-internal-failure`. The three job routes share the last one, and `stack` tells them apart.

When PostgreSQL closes the server's connections, for example because it stops, the log keeps `database-connection-lost` events, with the error's class and code and the positions in the code. The server goes on. While PostgreSQL is stopped, operator requests fail with `500` and device requests are refused with `503`; they work again once it is back, without restarting the server. Each refusal logs a `device-ingress-unavailable` event, with the same fields if the database is the cause, and without them if the server was too busy to admit the request.

The log lasts as long as the server's container: it is still there if the server exits by itself, and `up` and `down` discard it.

### Simulated device

`./scripts/dev simulate-device` runs a device that enrolls and sends heartbeats like a managed device would (ADR-003, ADR-011):

1. It reads one line from standard input: the JSON object that an administrator receives from the registration-material route (`{"materialSecret":"…","materialSelector":"…"}`). Recovery material from the recovery route works the same way.
2. It generates its own credential secret and enrolls with `POST /v1/device/enrollment` over HTTPS, verifying the control plane's certificate with the development CA.
3. It follows the device retry contract of ADR-009 (`apps/control-plane/dev/device-retry.ts`):
   - it waits a random 0 to 60 seconds, printing the wait, then sends a heartbeat about every 60 seconds (±10), so the dashboards show the device online;
   - after each heartbeat it also polls for remote jobs and runs the deliverable ones (see Remote jobs below);
   - after a network error, a timeout, `429` or `5xx` it retries sooner or later with exponential backoff and full jitter, from 2 seconds up to 5 minutes, or after `Retry-After` if that is longer; it prints the wait before each attempt;
   - enrollment retries the same way, up to six attempts, with the same attempt identifier and secret.

   A control plane that started, or refused device traffic with `503` (it was too busy, or could not reach PostgreSQL), within the last five minutes reports devices without a fresh heartbeat as `unknown` with a `statusReason`, rather than `offline`. Right after `./scripts/dev up` a device therefore shows `unknown` until its first heartbeat.

   It stops on Ctrl+C, or when the control plane rejects a heartbeat because the credential was revoked or replaced by recovery. After Ctrl+C the shell reports exit status 130, and the final `device simulator stopped` line may not appear, because Compose returns without waiting for it. `./scripts/dev down` also stops a running simulator.

The credential exists only in the simulator's memory, so no credential file is written and every run needs fresh material. Material is single-use and expires at the time the administrator chose.

Pipe the material straight from the issuance call so it never reaches the terminal or a file. For example, as Ana Admin, for the *Boiler room controller* asset:

```bash
CA="$(mktemp)"; ./scripts/control-plane ca-certificate >"$CA"
curl --cacert "$CA" -c jar -H 'Origin: https://localhost:34443' \
  -d 'userId=5eed0000-0000-4000-8000-000000000101' https://localhost:34443/dev/login
curl -s --cacert "$CA" -b jar -H 'Origin: https://localhost:34443' -H 'Content-Type: application/json' \
  -d "{\"expiresAt\":\"$(date -u -d '+1 hour' +%Y-%m-%dT%H:%M:%S.000Z)\"}" \
  https://localhost:34443/organizations/5eed0000-0000-4000-8000-0000000000a1/assets/5eed0000-0000-4000-8000-00000000a301/device-registration-material \
  | ./scripts/dev simulate-device
```

The simulator prints the device and credential identifiers, never the secrets. With them an administrator can revoke the credential (`POST /organizations/{organizationId}/devices/{deviceId}/credentials/{credentialId}/revoke` with `{}`) or authorize recovery (`…/credentials/{credentialId}/recovery-material` with `{"expiresAt": …}`) and feed the new material to another run.

The simulator container joins only an internal network shared with the control plane. It has no database access, no published ports and no outbound access, and its only secret is the development CA certificate.

### Remote jobs

Remote jobs follow ADR-005. Operators create, approve, revoke and resolve them. Devices poll, start and report them through the device routes under `/v1/device/jobs/`, authenticated like heartbeats. `./scripts/database seed` adds two synthetic runbooks to the local catalogue (`database/development-runbooks.sql`). They have no adapter and never run:

| Runbook | Identifier | Approval |
|---|---|---|
| `development-collect-diagnostics` v1 | `5eed0000-0000-4000-8000-00000000c001` | not required: the job is created `eligible` |
| `development-restart-service` v1 | `5eed0000-0000-4000-8000-00000000c002` | required: the job is created `pending_approval` |

A job targets a device that is actively bound to the asset, for example one enrolled with `./scripts/dev simulate-device`. In the browser, the device's page requests one with its Request maintenance form. With the JSON route and a cookie jar from a sign-in (see above):

```bash
curl --cacert "$CA" -b jar -H 'Origin: https://localhost:34443' -H 'Content-Type: application/json' \
  -d "{\"assetId\":\"<asset>\",\"deviceId\":\"<device>\",\"runbookId\":\"5eed0000-0000-4000-8000-00000000c002\",\"runbookVersion\":1,\"expiresAt\":\"$(date -u -d '+1 hour' +%Y-%m-%dT%H:%M:%S.000Z)\"}" \
  https://localhost:34443/organizations/<organization>/remote-jobs
```

- **Creation:** operators and administrators create jobs that expire within 24 hours. A target outside the organization, a device bound to another asset, or an inactive runbook version answers 404 and writes nothing.
- **Review:** `POST /remote-jobs/{id}/approve` and `/reject` are for administrators other than the job's creator (four-eyes). Send `{}` or `{"reason": …}`, since an empty body with a JSON content type is invalid. Signed in as Ana Admin, approve with Morgan Mixed, who is the other Acme administrator.
- **Revocation:** `POST /remote-jobs/{id}/revoke`, with the same body, is open to administrators, and to operators for their own jobs. Repeating it changes nothing.
- **Reads:** `GET /remote-jobs` and `GET /remote-jobs/{id}` include an `expired` flag and the job's `result`, which is `null` until the job succeeds or fails. An expired job can no longer be approved. `GET /remote-jobs/{id}/audit-events` returns the job's audit timeline, oldest first, with the user or device actor, outcome, reason and correlation id. Another organization's job answers 404.
- **Dashboard:** `/dashboard/remote-jobs` lists the same jobs in the browser, newest first, by name ("Restart service (development) on Cold storage unit") with their state and who requested them. A member of several organizations can narrow it to one with the links above the list (`?organization=<id>`); another organization answers 404. `/dashboard/remote-jobs/{id}` shows one job: its state and what it means, its progress, its details, its result and resolution, its history with names, and its identifiers collapsed at the end. Another organization's job answers 404. The job page also carries forms for the actions that the job's state and your role allow (ADR-008): one review form, whose Approve and Reject buttons share an optional reason, for another administrator while the job waits for approval; revoke for an administrator or the job's creator until execution starts; and resolve for an administrator once the job is `ambiguous` or started and expired. A form posts to the JSON route's method with the same authorization, then returns to the job page, which confirms your action for two minutes ("You approved this job."); a refused action shows why.
- **Delivery:** `POST /v1/device/jobs/poll` returns up to 10 deliverable jobs, each with its operation and result contract, and claims them on first delivery. `POST /v1/device/jobs/{id}/start` is the only permission to run a job: it rechecks revocation, expiry, the exact binding and the catalogue version, and is idempotent per device-generated attempt. `POST /v1/device/jobs/{id}/outcome` records `succeeded`, `failed`, `ambiguous` or `declined` once.
- **Results:** `succeeded` and `failed` carry `result: {contract: {key, revision}, data}`, validated against the job's result contract (ADR-005). For the synthetic runbooks, `data` is `{"simulatedEffect": "recorded" | "not-recorded", "durationMilliseconds": …}`. An invalid result answers 400 and records nothing. The same report again answers 200; a different outcome or result answers 409, keeps the first and is audited as `outcome-report-refused`.
- **Late revocation:** once execution has started, revocation answers 409 and is recorded as a late request; the state is kept.
- **Resolution:** `POST /remote-jobs/{id}/resolve` with `{"resolution": "effect-applied" | "effect-not-applied" | "unverified", "reason": …}`, both required, is for administrators of the job's organization (ADR-005). It closes an `ambiguous` job, or an `execution_started` job once it has expired, as `resolved`; an unexpired started job answers 409 `job has not expired`, since its device may still report. The job keeps its execution records, stores no result and is never delivered again; reads show `resolution`, `resolutionReason`, `resolvedAt` and `resolvedByUserId`. The same resolution and reason again answer 200; a different one answers 409. A later device report is refused and audited.
- **Execution by the simulator:** `./scripts/dev simulate-device` runs only the `development-simulated-operation` of the synthetic runbooks. Its simulated adapter does nothing but print a line and report a `recorded` result, and any other operation is `declined`. It keeps an execution journal and runs a job only after the control plane grants the start. A job interrupted after the start is reported `ambiguous` and never run again. The journal lives in memory with the credential, so a job started by a previous run stays `execution_started`, by design (ADR-005), until an administrator resolves it after it expires.
- **Audit:** every change writes a lifecycle audit event in the same transaction, with an `outcome` of `succeeded`, or `refused` for requests that changed nothing. Audit events and results cannot be updated or deleted (ADR-005).

### TLS and the browser

The server uses the development heartbeat TLS bundle, whose certificate covers `localhost`, `127.0.0.1` and `control-plane`. Browsers warn because its CA is local. Either accept the warning for `localhost`, or import the CA certificate as a trusted authority in the browser: `./scripts/control-plane ca-certificate > remoteops-ca.pem` prints the public certificate from its Docker volume (ADR-011). For example, in Firefox under Settings → Privacy & Security → Certificates → View Certificates → Authorities → Import. The CA's private key is discarded when the bundle is generated, so the CA cannot sign anything else. Remove the imported CA when you no longer need it.

The bundle lives in two Docker volumes: `remoteops-secret-heartbeat-tls-server` (certificate and private key, for the control plane) and `remoteops-heartbeat-tls-ca` (the public CA, for simulators). The server certificate is valid for a year; `provision-heartbeat-certificates` prints its expiry date. After that, the development server refuses to start with `the development TLS certificate has expired; run ./scripts/control-plane rotate-heartbeat-certificates`. Provisioning never replaces an existing bundle. `./scripts/control-plane rotate-heartbeat-certificates` replaces it with a new CA, server certificate and key; then run `./scripts/dev up` again and re-import the new CA if the browser trusted the old one.

### Isolation

* The server runs the development entrypoint from the ignored `dist-dev/` build. The production build contains no development sign-in code; `pnpm build` checks that on every build.
* It starts only with `REMOTEOPS_DEVELOPMENT_ENVIRONMENT=local`, and refuses operator OIDC configuration.
* Its container has the same restrictions as the other control-plane containers: non-root, read-only, no capabilities, read-only repository mount and `pids_limit: 128`.
* It publishes port 34443 only on `127.0.0.1`. Docker publishes ports only through a non-internal network, so the container also joins a `loopback` network with IP masquerading disabled: outbound TCP fails, while DNS resolution through Docker's embedded resolver still works.

### Browser tests

`./scripts/dev browser-test` runs the console's keyboard and accessibility journeys (ADR-008) against the running development environment, so run `./scripts/dev up` first. It runs Chromium, Firefox and WebKit one after another, with one worker, in about seven minutes; `./scripts/dev browser-test chromium` (or `firefox`, `webkit`) runs one browser. The tests are in `apps/control-plane/test/browser/`.

* **What they check:** signing in and reaching the overview, the skip link, the primary navigation through its five sections, choosing the theme and the time zone, requesting maintenance from a device's page, without a runbook first, and seeing the notice, approving and rejecting a remote job and seeing the notice, resolving a job whose outcome is unknown from its device's page, recording an incident from its device's page, with a blank summary first, and seeing the notice, acknowledging and resolving an incident and seeing the notice, the refusal of an incident form that another change overtook, narrowing the device, job and incident lists to one organization, and that Bea Borealis gets the not-found page for an Acme Field Services device, its forms, job and incident, with the keyboard only. Every element that takes the focus on the way must show a focus indicator. On each console page, in the light and dark themes and at desktop (1280 px) and phone (390 px) widths, axe-core checks the WCAG 2.2 A and AA rules that it covers. Each page must also fit a window of 1280 px without sideways scrolling at 200 % and 400 % zoom.
* **Image:** the official `mcr.microsoft.com/playwright:v1.65.1-noble` image, pinned by digest, which holds the three browsers. The first run pulls it (about 1 GB, 3.7 GB on disk). Its version matches the `@playwright/test` development dependency; update both together.
* **Network:** the container joins only an internal `browser` network that it shares with the control plane. Its test setup forwards `localhost:34443` inside the container to the control plane, so the browsers use the origin that a person uses and the exact-origin check is the real one. The browsers skip the verification of the development certificate (`ignoreHTTPSErrors`); the traffic stays encrypted on that network.
* **Container:** your UID and GID, a read-only root file system and repository mount, temporary directories in memory, no capabilities, `no-new-privileges`, no published port, volume or secret. Chromium runs without its own sandbox, Playwright's default; the container is the boundary. Its `pids_limit` is 256, not 128: Chromium peaked at 120 processes and threads, Firefox at 168 and WebKit at 165, so 128 crashed Firefox and WebKit.
* **Their records:** the device, remote job and incident journeys create what they need through the control plane's JSON routes: an asset named `Browser test asset <hex>` in Acme Field Services, a device enrolled on it with fresh registration material, and the jobs and incidents that Oscar Operator requests and records, with incident summaries that start with `Browser test:`. From the device's page, as Morgan Mixed, the remote job journeys also request one job, and the incident journeys record one incident, with such a summary. The device journey also acts as that device, with the credential that it enrolled with, held only in the test's memory: it sends a heartbeat and a degraded health snapshot, then polls, starts and reports one job with an unknown outcome. Each run adds them to the development database, so they appear in the console's lists; nothing else is changed. Because Acme Field Services' lists grow with every run, no journey tabs across one: the journeys open records by their address, use the links and filters above the lists, or, for the preferences, sign in as Bea Borealis, whose organization they leave alone.
* **Results:** a failing test leaves a screenshot and a page snapshot under the ignored `apps/control-plane/browser-test-results/`, the only writable mount. The next run empties it.
* They are not part of CI yet (ADR-008).

### README screenshots

`./scripts/dev screenshots` retakes the README's screenshots of the console, `docs/images/*.png`, in the browser test container: Chromium at 1280 by 800 pixels, at twice the pixel density. It signs in as Morgan Mixed and Ana Admin and only reads pages. Playwright writes the images under the ignored `apps/control-plane/browser-test-results/screenshots/`, the container's only writable mount, and the command copies them into `docs/images/`.

The screenshots show what `./scripts/dev demo` creates on a fresh database. They fail when other records would appear beside it, such as the browser tests' records or an earlier demo's devices. To retake them:

1. `./scripts/dev down`, then `./scripts/infra reset --confirm-destructive-reset`, which deletes every record in the local database;
2. `./scripts/dev demo`;
3. `./scripts/dev screenshots`, before any browser test run. Look at the images before committing them.

## Device load harness

`./scripts/control-plane device-load` measures device ingress (ADR-009). It
reuses the heartbeat contract's disposable database, fixture pepper, private
fixture directory and containers, and removes them afterwards:

1. The fixture-setup container enrols 1,000 synthetic devices. It writes their
   credentials, one per line, where the contract writes its single credential.
2. The control plane starts from the production build, as one process limited
   to 1 CPU and 512 MiB.
3. The device-simulator container drives every device for five minutes:
   - each device sends a heartbeat and a job poll every 60 seconds, give or
     take 10;
   - each request uses a new TLS connection, as the simulator does.

   Then every device sends one heartbeat at the same moment.
4. The command prints throughput, latency percentiles and result counts for
   each scenario and route, as the devices saw them, and the acceptance
   verdict:
   - in the steady phase every response is a `2xx`, and each route's p95 is at
     most 50 ms;
   - in the burst every response is `204` or `503`.
5. It stops the control plane, which logs its last `device-ingress-summary`
   event as it closes, and checks the control-plane logs for disclosure.
6. It prints the server's figures from those events: for each one-minute
   window, the database pool and the device admission, and for each route,
   the result counts and the server time.
7. It checks the stored receipts against the heartbeats that the devices and
   the server counted as accepted. Last, it fails if the verdict failed, so a
   failed run still prints every figure.

Run it alone, after `./scripts/dev down`: other containers, such as the
development server and the demo devices, share the host's CPU and change the
result. It takes about six minutes. The report holds counts and timings only, and the
command refuses to print anything else.

Outside the harness, the control plane also logs one `device-ingress-summary`
event a minute, and one more when it closes, for example in
`./scripts/dev up`. It holds route patterns and numbers only, never an
identifier, an address or tenant data.

## Continuous integration

GitHub Actions runs `.github/workflows/ci.yaml` (ADR-011) on every pull
request to `main`, every push to `main`, and on demand. One job on a
GitHub-hosted `ubuntu-24.04` runner first installs Docker Compose v5.8.0,
pinned by SHA-256, because the scripts' check of the Compose files needs a
Compose that renders them as the development PC's does; the Docker Engine is the
runner's. It creates `~/.local/share`, which the heartbeat contract needs and a
fresh runner account may lack, and then runs the repository scripts in this
order:

1. setup: `./scripts/dev config`, `build` and `versions`;
   `./scripts/control-plane provision-device-verifier-pepper` and `install`;
   `./scripts/infra start`; `./scripts/database provision` and `migrate`;
   `./scripts/control-plane provision-heartbeat-certificates`;
2. checks: `./scripts/dev secret-scan` over the whole history, which the
   checkout fetches for it, then `format-check`, `lint`, `static`, `typecheck`,
   `unit`, `integration`, `build`, `oidc-contract` and `heartbeat-contract`;
3. broader validation: `./scripts/dev validate`, `./scripts/infra validate` and
   `./scripts/database validate`. The last one uses the PostgreSQL of the setup,
   so it also shows that the other two left it alone;
4. demo: `./scripts/dev demo`, as a first-time visitor starts the environment.
   Its database is fresh, so it also adds the sample jobs and incidents;
5. on pull requests, `git diff --check` over the pull request's changes.

The provisioning commands generate every secret the run needs in the runner's
Docker volumes, and the secrets disappear with the runner. The workflow uses
no GitHub secret, its token can only read the repository, and its one action,
`actions/checkout`, is pinned by commit. `./scripts/control-plane device-load` is
not part of it: run it alone on the development PC when a change needs it. A
green run does not replace the local validation that the pull request
description reports.

## Identity, filesystem, and caches

Source-writing containers run with the invoking user's numeric UID and GID, never as root.

The repository root is the only host bind mount and is mounted at `/workspace`.

A temporary home and configuration directory is created on tmpfs for the non-root container process.

The toolchain uses one project-owned named volume, the pnpm store.

A new volume inherits the numeric ownership prepared in the image.

Normal commands verify cache ownership and stop with a diagnostic when a cache belongs to another identity. They must not recursively change repository or cache ownership.

After the invoking UID or GID changes, use:

```bash
./scripts/dev config
./scripts/dev reset --confirm-destructive-reset
./scripts/dev build
./scripts/dev versions
./scripts/dev validate
```

The old image and caches remain associated with the previous identity. Reset must therefore occur before the definitive rebuild.

If an interrupted or manually constructed Docker command leaves root-owned working-tree files, stop using that command path and inspect the affected files.

Do not use world-writable permissions as a workaround.

Do not delete or rewrite unexpected root-owned files automatically: find out first what created them.

## Clean versus reset

```bash
./scripts/dev clean
./scripts/dev reset --confirm-destructive-reset
```

`clean` is non-destructive with respect to named caches.

`reset` accepts only the exact confirmation flag. It prints and removes only label-verified RemoteOps toolchain resources:

* the toolchain image;
* the pnpm cache volume;
* toolchain containers;
* the toolchain network.

Before deleting a container, cleanup requires both Compose identity and RemoteOps ownership labels.

Compose labels may discover candidates, but they are not sufficient deletion authority.

An ownership mismatch must cause a safe refusal before partial cleanup.

The reset implementation must not use:

* broad Docker prune commands;
* `down --volumes`;
* broad name matching;
* unrelated Docker resources.

Validation exercises reset only through a disposable Compose project, never against normal developer caches, images, or networks.

## Docker-daemon trust boundary

The project containers use:

* a non-root numeric user;
* a read-only root filesystem;
* dropped Linux capabilities;
* `no-new-privileges`;
* a constrained process limit;
* narrow tmpfs paths;
* explicit named volumes;
* no Docker socket, devices, host network, or published ports.

These controls constrain project containers.

They do not reduce the authority of a host user with access to the Docker daemon. Docker-daemon access is powerful host authority and must remain limited to trusted users and agents.

## Local generated files

`./scripts/dev config` generates only the ignored repository-root `.env`, containing `LOCAL_UID` and `LOCAL_GID`.

Docker cache volumes are Docker-managed data, not repository files.

The control-plane builds write the ignored `dist/`, `dist-contract/` (heartbeat contract) and `dist-dev/` (development server) directories under `apps/control-plane`. The browser tests write the ignored `browser-test-results/` there.

`package.json` records the expected pnpm package-manager version for compatibility.

Do not invoke host `pnpm toolchain:*` commands. Host pnpm is outside the supported boundary, and the toolchain container cannot control the host Docker daemon.

The `./scripts/dev` dispatcher is the supported human interface for toolchain operations.
