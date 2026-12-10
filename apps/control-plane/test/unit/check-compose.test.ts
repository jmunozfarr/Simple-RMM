import { spawnSync } from "node:child_process";
import { resolve } from "node:path";

import { describe, expect, it } from "vitest";

// The `config` commands of `./scripts/control-plane`, `./scripts/database` and
// `./scripts/infra` check the real files, which only Docker Compose can render.
// These tests cover what the check says about a setting that breaks a rule.

const tool = resolve(import.meta.dirname, "../../../../tools/check-compose.mjs");
const file = "compose.control-plane.yaml";

const repository = {
  bind: { create_host_path: false },
  read_only: true,
  source: "/repository",
  target: "/workspace",
  type: "bind",
};
const password = {
  read_only: true,
  source: "runtime_password",
  target: "/run/secrets/database-runtime",
  type: "volume",
  volume: { nocopy: true },
};
const service = {
  cap_drop: ["ALL"],
  command: null,
  environment: {
    REMOTEOPS_RUNTIME_DATABASE_NAME: "remoteops",
    REMOTEOPS_RUNTIME_DATABASE_SECRET_FILE: "/run/secrets/database-runtime/password",
  },
  image: "toolchain:local",
  init: true,
  networks: { database: null },
  pids_limit: 128,
  pull_policy: "never",
  read_only: true,
  security_opt: ["no-new-privileges:true"],
  tmpfs: ["/tmp:mode=1777,noexec,nosuid,nodev,size=64m"],
  user: "1000:1000",
  volumes: [repository, password],
};
const model = {
  name: "remoteops-control-plane",
  networks: { database: { external: true, name: "database" } },
  services: { "integration-test": service },
  volumes: { runtime_password: { external: true, name: "remoteops-secret-database-runtime" } },
};

function check(models: object): string {
  const result = spawnSync(
    process.execPath,
    [tool, "/repository", "1000:1000", "toolchain:local", "browsers@sha256:0"],
    { encoding: "utf8", input: JSON.stringify(models) },
  );
  expect(result.stdout).toBe("");
  expect(result.status).toBe(result.stderr === "" ? 0 : 1);
  return result.stderr;
}

describe("Compose check", () => {
  it("accepts a file that follows the rules", () => {
    expect(check({ [file]: model })).toBe("");
  });

  it.each<[change: object, ...failures: string[]]>([
    [{ read_only: undefined }, "read_only must be true"],
    [{ cap_drop: ["NET_RAW"] }, 'cap_drop must be ["ALL"]'],
    [{ security_opt: undefined }, 'security_opt must be ["no-new-privileges:true"]'],
    [{ user: "0:0" }, 'user must be "1000:1000"'],
    [{ image: "toolchain:other" }, "image must be toolchain:local or browsers@sha256:0"],
    [{ pids_limit: -1 }, "pids_limit must be between 1 and 128"],
    [{ restart: "always" }, 'restart must be "no"'],
    [
      { tmpfs: ["/tmp:mode=1777"] },
      "tmpfs /tmp:mode=1777 must have mode=1777,noexec,nosuid,nodev,size=<n>m",
    ],
    [{ privileged: true }, "privileged is not allowed"],
    [{ use_api_socket: true }, "use_api_socket is not allowed"],
    [{ environment: { PGPASSWORD: "x" } }, "PGPASSWORD must be a file under /run/secrets"],
    [
      { environment: { REMOTEOPS_RUNTIME_DATABASE_SECRET_FILE: "/workspace/password" } },
      "REMOTEOPS_RUNTIME_DATABASE_SECRET_FILE must be a file under /run/secrets",
    ],
    [
      { environment: { REMOTEOPS_RUNTIME_DATABASE_NAME: "other" } },
      "REMOTEOPS_RUNTIME_DATABASE_NAME must be remoteops",
    ],
    [
      {
        environment: { REMOTEOPS_MIGRATOR_DATABASE_USER: "x", REMOTEOPS_OPERATOR_OIDC_ISSUER: "x" },
      },
      "REMOTEOPS_MIGRATOR_DATABASE_USER is not allowed",
      "REMOTEOPS_OPERATOR_OIDC_ISSUER is not allowed",
    ],
    [
      { healthcheck: { test: ["CMD", "node", "-e", "connect({ rejectUnauthorized: false })"] } },
      "rejectUnauthorized is not allowed",
    ],
    [
      { volumes: [repository, { ...password, read_only: false }] },
      "mount remoteops-secret-database-runtime:/run/secrets/database-runtime:rw is not allowed",
      "mount remoteops-secret-database-runtime:/run/secrets/database-runtime:ro is missing",
    ],
    [
      { volumes: [{ ...repository, bind: {} }, password] },
      "the bind options of /workspace must be create_host_path: false",
    ],
    [
      { volumes: [repository, password, { ...repository, source: "/run/docker.sock" }] },
      "mount /run/docker.sock:/workspace:ro is not allowed",
    ],
    [
      { secrets: [{ source: "device_verifier_pepper", target: "pepper" }] },
      "mount /etc/pepper:pepper:ro is not allowed",
    ],
    [
      { ports: [{ protocol: "tcp", published: "443", target: 8443 }] },
      "port 0.0.0.0:443:8443/tcp is not allowed",
    ],
    [{ networks: { database: null, other: null } }, "network bridge is not allowed"],
  ])("names the setting of %j", (change, ...failures) => {
    const changed = {
      ...model,
      networks: { ...model.networks, other: { external: true, name: "bridge" } },
      secrets: { device_verifier_pepper: { file: "/etc/pepper" } },
      services: { "integration-test": { ...service, ...change } },
    };
    expect(check({ [file]: changed })).toBe(
      failures.map((failure) => `error: ${file}, integration-test: ${failure}\n`).join(""),
    );
  });

  it("exempts PostgreSQL only from what its image cannot have", () => {
    const postgres = {
      ...service,
      cap_drop: undefined,
      environment: { POSTGRES_PASSWORD_FILE: "/run/secrets/postgres-bootstrap/password" },
      pull_policy: "missing",
      tmpfs: ["/run:mode=0755,noexec,nosuid,nodev,size=64m"],
      user: undefined,
      volumes: [
        { ...password, source: "postgres_bootstrap", target: "/run/secrets/postgres-bootstrap" },
        { source: "postgres_data", target: "/var/lib/postgresql", type: "volume" },
      ],
    };
    const checkPostgres = (change: object, dataOptions: object): string =>
      check({
        "compose.infrastructure.yaml": {
          name: "remoteops-infrastructure",
          networks: { database: { internal: true, name: "database" } },
          services: { postgres: { ...postgres, ...change } },
          volumes: {
            postgres_bootstrap: { external: true, name: "remoteops-secret-postgres-bootstrap" },
            postgres_data: {
              labels: {},
              name: "remoteops-infrastructure_postgres_data",
              ...dataOptions,
            },
          },
        },
      });

    expect(checkPostgres({}, {})).toBe("");
    expect(
      checkPostgres(
        { read_only: false, volumes: [...postgres.volumes, repository] },
        { driver_opts: { device: "/home", o: "bind", type: "none" } },
      ).split("\n"),
    ).toEqual([
      "error: compose.infrastructure.yaml, postgres: read_only must be true",
      "error: compose.infrastructure.yaml, postgres: mount .:/workspace:ro is not allowed",
      "error: compose.infrastructure.yaml: volume postgres_data must have only labels",
      "",
    ]);
  });

  it("names the service, volume or network that breaks a rule, and every file", () => {
    expect(
      check({
        [file]: {
          ...model,
          networks: { ...model.networks, loopback: {}, open: {} },
          services: { other: service },
          volumes: { runtime_password: { name: "remoteops-secret-database-runtime" } },
        },
        "compose.unknown.yaml": model,
      }).split("\n"),
    ).toEqual([
      `error: ${file}: service other is not allowed`,
      `error: ${file}: service integration-test is missing`,
      `error: ${file}: volume runtime_password must be external`,
      `error: ${file}: network loopback must have com.docker.network.bridge.enable_ip_masquerade: "false"`,
      `error: ${file}: network open must be internal`,
      "error: compose.unknown.yaml: service integration-test is not allowed",
      "",
    ]);
  });
});
