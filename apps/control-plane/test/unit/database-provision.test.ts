import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import { describe, expect, it } from "vitest";

import { shellFunction } from "./support.js";

// ADR-011: `./scripts/database provision` decides from the role and
// role-password states. Its function runs here with every database and Docker
// step replaced by a bash function that records the call.

const repositoryRoot = resolve(import.meta.dirname, "../../../..");
const dispatcher = readFileSync(resolve(repositoryRoot, "scripts/database"), "utf8");

const provision = shellFunction(dispatcher, "cmd_provision", "emit_ledger_assertion() {");

const stubs = `
info() { printf '%s\\n' "$*"; }
die() { printf 'error: %s\\n' "$*" >&2; exit 1; }
record() { printf '%s\\n' "$*" >&2; }
require_repository_files() { :; }
require_bootstrap_secret() { :; }
ensure_role_password_volumes() { record ensure-volumes; }
database_role_state() { printf '%s\\n' "$TEST_ROLES"; }
role_secret_state() { printf '%s\\n' "$TEST_SECRETS"; }
generate_role_password() { record "generate $2"; }
compose_client() { record "sql \${*: -1}"; }
migrator_psql() { record login-migrator; }
runtime_psql() { record login-runtime; }
`;

function run(roles: string, secrets: string) {
  const result = spawnSync(
    "bash",
    [
      "-c",
      `set -Eeuo pipefail
readonly DATABASE_NAME=remoteops BOOTSTRAP_PASSWORD_TARGET=/run/secrets/postgres-bootstrap/password
readonly MIGRATOR_VOLUME=remoteops-secret-database-migrator RUNTIME_VOLUME=remoteops-secret-database-runtime
${stubs}
eval "$FUNCTION"
cmd_provision`,
    ],
    {
      encoding: "utf8",
      env: {
        ...process.env,
        BASH_ENV: "/dev/null",
        ENV: "/dev/null",
        FUNCTION: provision,
        TEST_ROLES: roles,
        TEST_SECRETS: secrets,
      },
    },
  );
  const calls = result.stderr.split("\n").filter((line) => line && !line.startsWith("error: "));
  const errors = result.stderr.split("\n").filter((line) => line.startsWith("error: "));
  return { calls, errors, status: result.status, stdout: result.stdout };
}

const provisioned = "Database roles and least-privilege foundation are provisioned.\n";
const logins = ["login-migrator", "login-runtime"];

describe("database provisioning decisions", () => {
  it("generates both passwords for a fresh database, then creates the roles with them", () => {
    expect(run("false|false|false", "absent")).toEqual({
      calls: [
        "ensure-volumes",
        "generate migrator",
        "generate runtime",
        "sql /workspace/database/provision.sql",
        ...logins,
      ],
      errors: [],
      status: 0,
      stdout: provisioned,
    });
  });

  it("reuses both surviving passwords for new roles, as after ./scripts/infra reset", () => {
    expect(run("false|false|false", "complete")).toEqual({
      calls: ["ensure-volumes", "sql /workspace/database/provision.sql", ...logins],
      errors: [],
      status: 0,
      stdout: `Reusing the role passwords from their Docker volumes for the new roles.\n${provisioned}`,
    });
  });

  it("refuses a single surviving password without its roles, before any SQL", () => {
    expect(run("false|false|false", "mixed")).toMatchObject({
      calls: ["ensure-volumes"],
      errors: [
        "error: provisioning refuses a single role password without its roles; recovery requires human direction",
      ],
      stdout: "",
    });
  });

  it("reconciles existing roles only when both passwords are in their volumes", () => {
    expect(run("true|true|true", "complete")).toEqual({
      calls: ["ensure-volumes", "sql /workspace/database/reconcile-provision.sql", ...logins],
      errors: [],
      status: 0,
      stdout: provisioned,
    });
    for (const secrets of ["absent", "mixed"]) {
      expect(run("true|true|true", secrets), secrets).toMatchObject({
        calls: ["ensure-volumes"],
        errors: ["error: the role passwords are incomplete; recovery requires human direction"],
      });
    }
  });

  it("refuses a mixed role or schema state without generating or running SQL", () => {
    for (const roles of ["true|false|false", "false|true|false", "true|true|false"]) {
      expect(run(roles, "complete"), roles).toMatchObject({
        calls: ["ensure-volumes"],
        errors: [
          "error: provisioning refuses a mixed role, schema, or credential state; recovery requires human direction",
        ],
      });
    }
  });

  it("never replaces a password: generation happens only for a fresh database without passwords", () => {
    for (const [roles, secrets] of [
      ["false|false|false", "complete"],
      ["true|true|true", "complete"],
    ] as const) {
      expect(run(roles, secrets).calls.some((call) => call.startsWith("generate"))).toBe(false);
    }
  });
});
