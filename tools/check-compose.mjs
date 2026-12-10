#!/usr/bin/env node

// Checks Compose files as Docker Compose renders them, for the scripts
// (scripts/lib/check-compose.sh). Every service has the same hardening, and holds,
// reaches and publishes exactly what `files` says.
//
// Usage: check-compose.mjs REPOSITORY UID:GID IMAGE...
// Standard input: {"compose.x.yaml": <docker compose config --format json>, ...}

import { json } from "node:stream/consumers";
import { isDeepStrictEqual } from "node:util";

const [repository, user, ...images] = process.argv.slice(2);

const workspace = ".:/workspace:ro";
// ADR-011: one volume per secret, read-only, only in the services that use it.
const bootstrap = "remoteops-secret-postgres-bootstrap:/run/secrets/postgres-bootstrap:ro";
const migrator = "remoteops-secret-database-migrator:/run/secrets/database-migrator:ro";
const runtime = "remoteops-secret-database-runtime:/run/secrets/database-runtime:ro";
const pepper = "remoteops-secret-device-verifier-pepper:/run/secrets/device-verifier-pepper:ro";
const tlsServer = "remoteops-secret-heartbeat-tls-server:/run/secrets/heartbeat-tls-server:ro";
const tlsCa = "remoteops-heartbeat-tls-ca:/run/secrets/heartbeat-tls-ca:ro";
const oidcClient = "remoteops-secret-operator-oidc-client:/run/secrets/operator-oidc-client:ro";
// The heartbeat contract creates these for each run, so scripts/control-plane
// renders its files with placeholders for them. Its database is never the
// development one, `remoteops`.
const contractDatabase = "placeholder_database";
const contractPepper = "/placeholder/pepper:/run/secrets/device-verifier-pepper/pepper-v1:ro";
const contractCredential = "/placeholder/credential:device-credential:ro";
const contractOutput = "/placeholder/output:/output:rw";
const browserTestResults =
  "./apps/control-plane/browser-test-results:/workspace/apps/control-plane/browser-test-results:rw";
const postgresData = "remoteops-infrastructure_postgres_data:/var/lib/postgresql:rw";

// What each service has besides the common hardening.
const heartbeat = {
  "control-plane": {
    database: contractDatabase,
    mounts: [workspace, runtime, tlsServer, contractPepper],
    networks: ["database", "heartbeat"],
  },
  "device-simulator": { mounts: [workspace, tlsCa, contractCredential], networks: ["heartbeat"] },
};
const files = {
  "compose.control-plane.yaml": {
    "integration-test": { mounts: [workspace, runtime], networks: ["database"] },
  },
  "compose.control-plane-privileged.yaml": {
    "privileged-integration-test": {
      mounts: [workspace, migrator, runtime],
      networks: ["database"],
    },
  },
  "compose.database.yaml": {
    "admin-client": { mounts: [workspace, bootstrap], networks: ["database"] },
    migrator: { mounts: [workspace, migrator], networks: ["database"] },
    provisioner: { mounts: [workspace, bootstrap, migrator, runtime], networks: ["database"] },
    "runtime-smoke": { mounts: [workspace, runtime], networks: ["database"] },
  },
  "compose.development.yaml": {
    // ADR-008: the browsers hold no secret, and need more than 128 processes.
    "browser-test": {
      mounts: [workspace, browserTestResults],
      networks: ["browser"],
      processes: 256,
    },
    "control-plane": {
      mounts: [workspace, pepper, runtime, tlsServer],
      networks: ["browser", "database", "device", "loopback"],
      ports: ["127.0.0.1:34443:8443/tcp"],
    },
    // ADR-011: the demo devices, like the simulator, hold only the public CA.
    "demo-devices": { mounts: [workspace, tlsCa], networks: ["device"] },
    "device-simulator": { mounts: [workspace, tlsCa], networks: ["device"] },
  },
  "compose.heartbeat.yaml": heartbeat,
  "compose.heartbeat-contract-setup.yaml": {
    ...heartbeat,
    "fixture-setup": {
      database: contractDatabase,
      mounts: [workspace, migrator, runtime, contractPepper, contractOutput],
      networks: ["database"],
    },
  },
  "compose.infrastructure.yaml": {
    // ADR-010: the official image starts as root, to prepare its data, and nothing
    // else pulls it.
    postgres: {
      exempt: ["cap_drop", "pull_policy", "user"],
      mounts: [bootstrap, postgresData],
      networks: ["database"],
    },
  },
  "compose.operator-authentication.yaml": {
    ...heartbeat,
    "control-plane": {
      ...heartbeat["control-plane"],
      mounts: [...heartbeat["control-plane"].mounts, oidcClient],
    },
  },
  // ADR-011: gitleaks reads the repository and reaches nothing.
  "compose.secret-scan.yaml": {
    gitleaks: { mounts: [workspace], networks: ["scan"] },
  },
};

const hardening = {
  cap_drop: ["ALL"],
  init: true,
  pull_policy: "never",
  read_only: true,
  security_opt: ["no-new-privileges:true"],
  user,
};
// Any other setting is refused. Many open the container to the host: privileged,
// cap_add, devices, network_mode, pid, extra_hosts, volumes_from, or
// use_api_socket, which hands over the Docker socket.
const settings = `
  cap_drop command cpus depends_on entrypoint environment healthcheck image init labels
  mem_limit networks pids_limit ports pull_policy read_only restart secrets security_opt
  shm_size stop_grace_period tmpfs user volumes working_dir
`.match(/\w+/g);

const failures = [];

function check(place, isMet, requirement) {
  if (!isMet) {
    failures.push(`${place}: ${requirement}`);
  }
}

function compare(place, kind, actual, expected) {
  for (const item of new Set([...actual, ...expected])) {
    check(place, expected.includes(item), `${kind} ${item} is not allowed`);
    check(place, actual.includes(item), `${kind} ${item} is missing`);
  }
}

// SOURCE:TARGET:ro|rw. The source is the Docker name of a volume, or a path; a
// path in the repository starts at its root.
function describeMount(model, { read_only: readOnly, source = "", target, type }) {
  let origin = source;
  if (type === "volume") {
    origin = model.volumes?.[source]?.name ?? source;
  } else if (source === repository || source.startsWith(`${repository}/`)) {
    origin = `.${source.slice(repository.length)}`;
  }
  return `${origin}:${target}:${readOnly ? "ro" : "rw"}`;
}

function checkService(place, model, service, allowed) {
  const { database = "remoteops", exempt = [], mounts, networks } = allowed;
  const { ports = [], processes = 128 } = allowed;

  for (const setting of Object.keys(service)) {
    check(place, settings.includes(setting), `${setting} is not allowed`);
  }
  for (const [setting, value] of Object.entries(hardening)) {
    const isMet = exempt.includes(setting) || isDeepStrictEqual(service[setting], value);
    check(place, isMet, `${setting} must be ${JSON.stringify(value)}`);
  }
  check(place, images.includes(service.image), `image must be ${images.join(" or ")}`);
  check(
    place,
    service.pids_limit >= 1 && service.pids_limit <= processes,
    `pids_limit must be between 1 and ${processes}`,
  );
  check(place, [undefined, "no"].includes(service.restart), 'restart must be "no"');
  for (const entry of service.tmpfs ?? []) {
    // Or mode=0755, where only root writes.
    const isMet = /^[^:]+:mode=(0755|1777),noexec,nosuid,nodev,size=[1-9]\d*m$/.test(entry);
    check(place, isMet, `tmpfs ${entry} must have mode=1777,noexec,nosuid,nodev,size=<n>m`);
  }

  for (const [name, value] of Object.entries(service.environment ?? {})) {
    const isSecret = /PASSWORD|SECRET|PEPPER|TOKEN|KEY/.test(name);
    const isSecretFile = name.endsWith("_FILE") && value?.startsWith("/run/secrets/");
    check(place, !isSecret || isSecretFile, `${name} must be a file under /run/secrets`);
    const isAllowed =
      (mounts.includes(migrator) || !name.startsWith("REMOTEOPS_MIGRATOR_")) &&
      (mounts.includes(oidcClient) || !name.startsWith("REMOTEOPS_OPERATOR_"));
    check(place, isAllowed, `${name} is not allowed`);
    const isOtherDatabase = name.endsWith("_DATABASE_NAME") && value !== database;
    check(place, !isOtherDatabase, `${name} must be ${database}`);
  }
  // In the environment, the command or the health check.
  for (const word of ["NODE_TLS_REJECT_UNAUTHORIZED", "rejectUnauthorized"]) {
    check(place, !JSON.stringify(service).includes(word), `${word} is not allowed`);
  }

  const volumes = service.volumes ?? [];
  for (const { bind, target } of volumes.filter(({ type }) => type === "bind")) {
    const isMet = isDeepStrictEqual(bind, { create_host_path: false });
    check(place, isMet, `the bind options of ${target} must be create_host_path: false`);
  }
  const secretFiles = (service.secrets ?? []).map(
    ({ source, target }) => `${model.secrets?.[source]?.file}:${target}:ro`,
  );
  const actualMounts = volumes.map((volume) => describeMount(model, volume));
  compare(place, "mount", [...actualMounts, ...secretFiles], mounts);
  // A network of the project by its key, and any other by its Docker name.
  const actualNetworks = Object.keys(service.networks ?? {}).map((key) => {
    const name = model.networks?.[key]?.name;
    return name === `${model.name}_${key}` ? key : name;
  });
  compare(place, "network", actualNetworks, networks);
  const actualPorts = (service.ports ?? []).map(
    (port) => `${port.host_ip ?? "0.0.0.0"}:${port.published}:${port.target}/${port.protocol}`,
  );
  compare(place, "port", actualPorts, ports);
}

function checkFile(file, model) {
  const services = files[file] ?? {};
  compare(file, "service", Object.keys(model.services), Object.keys(services));
  for (const [name, allowed] of Object.entries(services)) {
    if (model.services[name] !== undefined) {
      checkService(`${file}, ${name}`, model, model.services[name], allowed);
    }
  }
  for (const [key, volume] of Object.entries(model.volumes ?? {})) {
    if (key === "postgres_data") {
      // The only volume that Compose creates. With a driver or its options, the
      // data could be in any folder of the host.
      const isMet = Object.keys(volume).every((setting) => ["labels", "name"].includes(setting));
      check(file, isMet, `volume ${key} must have only labels`);
    } else {
      // `docker compose down --volumes` never removes an external volume.
      check(file, volume.external, `volume ${key} must be external`);
    }
  }
  for (const [key, network] of Object.entries(model.networks ?? {})) {
    if (key === "loopback") {
      // Docker publishes no port through an internal network. Without
      // masquerading, this one has no way out either.
      const option = "com.docker.network.bridge.enable_ip_masquerade";
      const isMet = network.driver_opts?.[option] === "false";
      check(file, isMet, `network ${key} must have ${option}: "false"`);
    } else {
      check(file, network.external || network.internal, `network ${key} must be internal`);
    }
  }
}

for (const [file, model] of Object.entries(await json(process.stdin))) {
  checkFile(file, model);
}
for (const failure of failures) {
  console.error(`error: ${failure}`);
}
process.exitCode = failures.length > 0 ? 1 : 0;
