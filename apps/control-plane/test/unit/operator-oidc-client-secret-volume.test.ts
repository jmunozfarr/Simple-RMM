import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { shellFunction } from "./support.js";

// ADR-011: the operator OIDC client secret is imported from standard input
// into its Docker volume. The dispatcher's functions run here with the real
// secret-volume helper; Docker is replaced by a bash function that records its
// arguments and keeps the "volume" in a temporary file, so no container or
// volume is touched.

const repositoryRoot = resolve(import.meta.dirname, "../../../..");
const dispatcher = readFileSync(resolve(repositoryRoot, "scripts/control-plane"), "utf8");
const helperPath = resolve(repositoryRoot, "scripts/lib/secret-volume.sh");
const volume = "remoteops-secret-operator-oidc-client";
const secret = "synthetic-client-secret-value-123456789012345";
const invalid =
  "error: the operator OIDC client secret must be 32 to 512 printable ASCII characters\n";
const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) {
    rmSync(root, { force: true, recursive: true });
  }
});

const functions = shellFunction(dispatcher, "validate_operator_oidc_client_secret", "cmd_lock() {");

/** A docker stand-in. The publication container keeps its standard input as the file. */
const dockerStub = `
docker() {
  printf '%s\\n' "$*" >>"$TEST_LOG"
  case "$1 $2" in
    "volume ls") cat -- "$TEST_STATE" ;;
    "volume inspect") printf '%s\\n' "$TEST_LABELS" ;;
    "volume create") printf '%s\\n' "\${@: -1}" >>"$TEST_STATE" ;;
    "run --rm")
      case "\${@: -1}" in
        *SECRET_SOURCE*) cat >"$TEST_FILE"; printf '%s\\n' imported ;;
        *"cmp -s"*) cmp -s -- "$TEST_FILE" - ;;
        *"stat -c"*) printf '%s\\n' "$TEST_METADATA" ;;
        *) return 64 ;;
      esac
      ;;
    *) return 64 ;;
  esac
}
`;

type Options = { labels?: string; metadata?: string; volumes?: string };

function run(command: string, input: Buffer | string = "", options: Options = {}) {
  const root = mkdtempSync(join(tmpdir(), "remoteops-oidc-client-volume-"));
  roots.push(root);
  const log = join(root, "docker.log");
  const state = join(root, "volumes");
  const file = join(root, "client-secret");
  writeFileSync(log, "");
  writeFileSync(state, options.volumes === undefined ? "" : `${options.volumes}\n`);
  const result = spawnSync(
    "bash",
    [
      "-c",
      `set -Eeuo pipefail
die() { printf 'error: %s\\n' "$*" >&2; exit 1; }
readonly ACCOUNT_UID=1000 ACCOUNT_GID=1000
readonly OPERATOR_OIDC_CLIENT_VOLUME=${volume}
readonly OPERATOR_OIDC_CLIENT_VOLUME_RESOURCE=operator-oidc-client
readonly OPERATOR_OIDC_CLIENT_VOLUME_FILE=client-secret
source "$HELPER"
${dockerStub}
eval "$FUNCTIONS"
${command}`,
    ],
    {
      encoding: "utf8",
      env: {
        ...process.env,
        BASH_ENV: "/dev/null",
        ENV: "/dev/null",
        FUNCTIONS: functions,
        HELPER: helperPath,
        SECRET_VOLUME_IMAGE: "remoteops-toolchain:local",
        TEST_FILE: file,
        TEST_LABELS: options.labels ?? "secrets|operator-oidc-client",
        TEST_LOG: log,
        TEST_METADATA: options.metadata ?? "absent",
        TEST_STATE: state,
      },
      input,
    },
  );
  const calls = readFileSync(log, "utf8").trim().split("\n").filter(Boolean);
  const stored = existsSync(file) ? readFileSync(file, "utf8") : undefined;
  return { calls, status: result.status, stderr: result.stderr, stdout: result.stdout, stored };
}

const importCommand = "cmd_import_operator_oidc_client_secret";

describe("operator OIDC client-secret import", () => {
  it("imports the secret from standard input into a new labelled volume without echoing it", () => {
    const result = run(importCommand, `${secret}\n`);

    expect(result).toMatchObject({
      status: 0,
      stderr: "",
      stdout: "Imported the operator OIDC client secret into its Docker volume.\n",
    });
    expect(result.stored).toBe(secret);
    expect(result.calls).toContain(
      `volume create --label io.remoteops.owner=secrets --label io.remoteops.resource=operator-oidc-client ${volume}`,
    );
    const publish = result.calls.find((call) => call.includes("SECRET_SOURCE=import"));
    expect(publish).toBeDefined();
    for (const fragment of [
      "run --rm --pull never --network none --read-only",
      "--cap-drop ALL --cap-add CHOWN --user 0:0",
      `--mount type=volume,src=${volume},dst=/secret --env SECRET_DIR=/secret --interactive`,
      "--env SECRET_FILE=client-secret --env SECRET_SOURCE=import",
      "--env SECRET_UID=1000 --env SECRET_GID=1000 --env SECRET_MODE=400",
      "--env SECRET_MIN_BYTES=32 --env SECRET_MAX_BYTES=512",
    ]) {
      expect(publish, fragment).toContain(fragment);
    }
    const compare = result.calls.find((call) => call.includes("cmp -s"));
    expect(compare).toContain("--cap-drop ALL --user 1000:1000");
    expect(compare).toContain(`--mount type=volume,src=${volume},dst=/secret,readonly`);
    for (const output of [result.stdout, result.stderr, ...result.calls]) {
      expect(output).not.toContain(secret);
    }
  });

  it("accepts 32 and 512 characters, without or with one trailing newline", () => {
    for (const input of ["a".repeat(32), `${"~".repeat(512)}\n`]) {
      const result = run(importCommand, input);
      expect(result.status, input.length.toString()).toBe(0);
      expect(result.stored).toBe(input.replace(/\n$/, ""));
    }
  });

  it.each([
    ["empty input", ""],
    ["31 characters", "a".repeat(31)],
    ["513 characters", "a".repeat(513)],
    ["a long input", "a".repeat(4_096)],
    ["a space", `${"a".repeat(20)} ${"b".repeat(20)}`],
    ["an inner newline", `${"a".repeat(20)}\n${"b".repeat(20)}`],
    ["two trailing newlines", `${"a".repeat(40)}\n\n`],
    ["a carriage return", `${"a".repeat(40)}\r\n`],
    ["a tab", `${"a".repeat(40)}\t`],
    ["a NUL byte", Buffer.from(`${"a".repeat(40)}\0${"b".repeat(4)}`, "latin1")],
    ["a non-ASCII byte", Buffer.from(`${"a".repeat(40)}é`, "latin1")],
  ])("refuses %s before creating or writing anything", (_name, input) => {
    const result = run(importCommand, input);

    expect(result.status).not.toBe(0);
    expect(result.stdout).toBe("");
    expect(result.stderr).toBe(invalid);
    expect(result.stored).toBeUndefined();
    expect(result.calls.some((call) => call.startsWith("volume create"))).toBe(false);
    expect(result.calls.some((call) => call.includes("SECRET_SOURCE"))).toBe(false);
  });

  it("never replaces an imported secret and refuses a foreign volume", () => {
    const present = run(importCommand, `${secret}\n`, {
      metadata: "1000|1000|400|1|45|regular file",
      volumes: volume,
    });
    expect(present.status).not.toBe(0);
    expect(present.stderr).toBe(
      "error: an operator OIDC client secret is already imported; it is never replaced\n",
    );
    expect(present.calls.some((call) => call.includes("SECRET_SOURCE"))).toBe(false);

    const foreign = run(importCommand, `${secret}\n`, { labels: "someone|else", volumes: volume });
    expect(foreign.status).not.toBe(0);
    expect(foreign.stderr).toBe(
      "error: the operator OIDC client-secret volume is unusable; inspect it before retrying\n",
    );
    expect(foreign.calls.some((call) => call.includes("SECRET_SOURCE"))).toBe(false);
  });

  it("reads a terminal without echo", () => {
    expect(functions).toContain("if [[ -t 0 ]]; then");
    expect(functions).toContain("IFS= read -r -s secret || :");
  });
});

describe("operator OIDC client-secret validation", () => {
  const validate = "validate_operator_oidc_client_secret && echo valid";

  it("requires the owner, mode 0400 and 32 to 512 bytes, from metadata only", () => {
    expect(
      run(validate, "", { metadata: "1000|1000|400|1|45|regular file", volumes: volume }).stdout,
    ).toBe("valid\n");
    expect(run(validate).stderr).toBe(
      "error: the operator OIDC client secret is unavailable; run ./scripts/control-plane import-operator-oidc-client-secret\n",
    );
    for (const metadata of [
      "absent",
      "1000|1000|444|1|45|regular file",
      "1001|1000|400|1|45|regular file",
      "1000|1000|400|2|45|regular file",
      "1000|1000|400|1|31|regular file",
      "1000|1000|400|1|513|regular file",
    ]) {
      const result = run(validate, "", { metadata, volumes: volume });
      expect(result.stderr, metadata).toBe(
        "error: the operator OIDC client secret is unavailable or unsafe\n",
      );
      expect(result.calls.some((call) => call.includes("cmp -s"))).toBe(false);
    }
  });
});

describe("operator OIDC dispatcher wiring", () => {
  it("checks the overlay and the client secret before reporting a valid static configuration", () => {
    const config = shellFunction(
      dispatcher,
      "cmd_operator_authentication_config",
      "cmd_heartbeat_contract() {",
    );

    expect(config).toContain(
      'check_compose "$OPERATOR_AUTHENTICATION_COMPOSE_FILE" operator_authentication_compose_static\n  validate_operator_oidc_client_secret\n',
    );
    expect(dispatcher).not.toContain("operator_authentication_compose_static up");
    expect(dispatcher).not.toContain("operator_authentication_compose_static run");
  });

  it("offers the import command and leaves no host-file source", () => {
    expect(dispatcher).toContain(`readonly OPERATOR_OIDC_CLIENT_VOLUME="${volume}"`);
    expect(dispatcher).toContain(
      'readonly OPERATOR_OIDC_CLIENT_VOLUME_RESOURCE="operator-oidc-client"',
    );
    expect(dispatcher).toContain('readonly OPERATOR_OIDC_CLIENT_VOLUME_FILE="client-secret"');
    expect(dispatcher).toContain(
      "  import-operator-oidc-client-secret) cmd_import_operator_oidc_client_secret ;;",
    );
    expect(dispatcher).toContain("|import-operator-oidc-client-secret|");
    expect(dispatcher).not.toContain("SOURCE_FILE");
    expect(dispatcher).not.toContain("operator-oidc-client-secret.sh");
    expect(existsSync(resolve(repositoryRoot, "scripts/lib/operator-oidc-client-secret.sh"))).toBe(
      false,
    );
  });
});
