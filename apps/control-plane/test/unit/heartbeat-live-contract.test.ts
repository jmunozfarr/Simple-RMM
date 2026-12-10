import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer, type Socket } from "node:net";
import { dirname, join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import {
  assertHeartbeatContractNoPlainHttpResponse,
  connectHeartbeatContractTls,
  createHeartbeatContractDuplicateAuthorizationRequest,
  createHeartbeatContractRawRequest,
  isHeartbeatContractPeerIdentityFailure,
  parseHeartbeatContractRawHttpResponse,
  tryParseHeartbeatContractCompleteRawHttpResponse,
} from "../heartbeat-contract/contract.js";

const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../../../..");
const contractSourcePath = resolve(
  repositoryRoot,
  "apps/control-plane/test/heartbeat-contract/contract.ts",
);
const dispatcherPath = resolve(repositoryRoot, "scripts/control-plane");

describe("live heartbeat contract boundary", () => {
  it("recognizes a complete contentless 204 response without waiting for socket closure", () => {
    const response = tryParseHeartbeatContractCompleteRawHttpResponse(
      Buffer.from("HTTP/1.1 204 No Content\r\nContent-Length: 0\r\n\r\n", "ascii"),
    );

    expect(response).toBeDefined();
    expect(response?.statusCode).toBe(204);
    expect(response?.body.byteLength).toBe(0);
  });

  it("keeps the raw TLS request write side open for asynchronous health responses", () => {
    const contractSource = readFileSync(contractSourcePath, "utf8");
    const start = contractSource.indexOf("async function sendRawTlsRequest(");
    const end = contractSource.indexOf("\nfunction assertGenericAuthenticationFailure", start);
    const sender = contractSource.slice(start, end);

    expect(sender).toContain('socket.write(request, "ascii")');
    expect(sender).not.toContain('socket.end(request, "ascii")');
  });

  it("requires exact peer-identity failure and rejects every plaintext HTTP status", () => {
    const peerIdentityFailure = Object.assign(new Error("synthetic peer mismatch"), {
      code: "ERR_TLS_CERT_ALTNAME_INVALID",
    });
    const unrelatedFailure = Object.assign(new Error("synthetic connection failure"), {
      code: "ECONNREFUSED",
    });

    expect(isHeartbeatContractPeerIdentityFailure(peerIdentityFailure)).toBe(true);
    expect(isHeartbeatContractPeerIdentityFailure(unrelatedFailure)).toBe(false);
    expect(isHeartbeatContractPeerIdentityFailure("ERR_TLS_CERT_ALTNAME_INVALID")).toBe(false);
    for (const statusLine of [
      "HTTP/1.1 200 OK",
      "HTTP/1.1 401 Unauthorized",
      "HTTP/1.0 503 Service Unavailable",
    ]) {
      expect(() =>
        assertHeartbeatContractNoPlainHttpResponse(Buffer.from(`${statusLine}\r\n\r\n`, "ascii")),
      ).toThrow("heartbeat contract failed");
    }
    expect(() =>
      assertHeartbeatContractNoPlainHttpResponse(Buffer.from([0x15, 0x03, 0x03, 0x00, 0x02])),
    ).not.toThrow();
  });

  it("recovers a transient first OID lookup after creating the disposable database", () => {
    const dispatcher = readFileSync(dispatcherPath, "utf8");
    const start = dispatcher.indexOf("heartbeat_contract_create_database() {");
    const end = dispatcher.indexOf("\nheartbeat_contract_private_directory_is_safe() {", start);
    expect(start).toBeGreaterThanOrEqual(0);
    expect(end).toBeGreaterThan(start);
    const databaseFunctions = dispatcher.slice(start, end);
    const state = mkdtempSync(join(tmpdir(), "remoteops-heartbeat-oid-unit-"));

    try {
      const result = spawnSync(
        "bash",
        [
          "-ce",
          `
set -Eeuo pipefail
HEARTBEAT_CONTRACT_DATABASE=''
HEARTBEAT_CONTRACT_DATABASE_CREATED=false
HEARTBEAT_CONTRACT_DATABASE_OID=''
heartbeat_contract_admin_scalar() {
  local query="\${2:-}" attempts=0
  if [[ "$query" == *'count(*)'* ]]; then
    printf '0\\n'
    return
  fi
  [[ "$query" == *'SELECT oid'* ]] || return 1
  if [[ ! -e "$TEST_OID_FAULTED" ]]; then
    : > "$TEST_OID_FAULTED"
    return 1
  fi
  if [[ -e "$TEST_DATABASE_EXISTS" ]]; then
    printf '4242\\n'
  fi
}
heartbeat_contract_database_client() {
  shift
  if [[ " $* " == *' createdb '* ]]; then
    : > "$TEST_DATABASE_EXISTS"
    return
  fi
  if [[ " $* " == *' dropdb '* ]]; then
    rm -f -- "$TEST_DATABASE_EXISTS"
    return
  fi
  return 1
}
${databaseFunctions}
heartbeat_contract_create_database
[[ "$HEARTBEAT_CONTRACT_DATABASE_CREATED" == true ]]
[[ "$HEARTBEAT_CONTRACT_DATABASE_OID" == 4242 ]]
heartbeat_contract_cleanup_database
[[ "$HEARTBEAT_CONTRACT_DATABASE_CREATED" == false ]]
[[ ! -e "$TEST_DATABASE_EXISTS" ]]
`,
        ],
        {
          encoding: "utf8",
          env: {
            ...process.env,
            BASH_ENV: "/dev/null",
            ENV: "/dev/null",
            PS1: "",
            TEST_DATABASE_EXISTS: join(state, "database-exists"),
            TEST_OID_FAULTED: join(state, "oid-faulted"),
          },
        },
      );

      expect([result.status, result.signal, result.stdout, result.stderr]).toEqual([
        0,
        null,
        "",
        "",
      ]);
      expect(existsSync(join(state, "oid-faulted"))).toBe(true);
      expect(existsSync(join(state, "database-exists"))).toBe(false);
    } finally {
      rmSync(state, { force: true, recursive: true });
    }
  });

  // CI runs the contract, but every step passes there. Here the checks, steps
  // and cleanups are simulated and fail one at a time: the contract must then
  // fail, name the step and still run every cleanup.
  it("stops at a failed check or step, runs every cleanup and fails", () => {
    const dispatcher = readFileSync(dispatcherPath, "utf8");
    const shellFunctions = (first: string, next: string) =>
      dispatcher.slice(dispatcher.indexOf(`\n${first}() {`), dispatcher.indexOf(`\n${next}() {`));
    const sequence = shellFunctions(
      "heartbeat_contract_step",
      "heartbeat_contract_failure_cleanup_regression",
    );
    const checks = [
      "validate_privileged_secrets",
      "secret_volume_state",
      "secret_volume_file_is_expected",
      "validate_heartbeat_certificates",
      "require_repository_files",
      "check_compose",
    ];
    const steps = Array.from(
      sequence.matchAll(/^ {2}heartbeat_contract_step (.+?)(?: \|\| return)?$/gmu),
      (match) => String(match[1]),
    );
    const cleanups = [
      "heartbeat_contract_compose credential down --remove-orphans --volumes",
      "heartbeat_contract_cleanup_database",
      "heartbeat_contract_cleanup_fixture",
      "rm -f -- temporary-file",
    ];
    const script = `
set -Eeo pipefail
exec 3>&1
simulate() { echo "$*" >&3; [[ "$*" != "$TARGET" ]] || eval "$ACTION"; }
die() { exit 1; }
mktemp() { echo temporary-file; }
${shellFunctions("heartbeat_contract_validate_bootstrap_secret", "heartbeat_contract_database_client")}
${sequence}
${shellFunctions("cmd_heartbeat_contract", "cmd_oidc_contract")}
${checks.map((name) => `${name}() { simulate ${name}; }`).join("\n")}
${[...steps, ...cleanups]
  .map((call) => call.replace(/ .*/u, ""))
  .map((name) => `${name}() { simulate ${name} "$@"; }`)
  .join("\n")}
HEARTBEAT_CONTRACT_COMPOSE_STARTED=true
HEARTBEAT_CONTRACT_FIXTURE_CREDENTIAL_FILE=credential
heartbeat_contract_create_temporary_file output
cmd_heartbeat_contract
`;
    const run = (target: string, action = "return 7") => {
      const { status, stdout, stderr } = spawnSync("bash", ["-c", script], {
        encoding: "utf8",
        env: { ...process.env, ACTION: action, BASH_ENV: "/dev/null", TARGET: target },
      });
      return { calls: stdout.trimEnd().split("\n"), status, stderr };
    };
    const calls = [...checks, ...steps, ...cleanups];

    expect(run("nothing")).toEqual({
      calls: [...calls, "heartbeat contract passed"],
      status: 0,
      stderr: "",
    });
    for (const [index, check] of checks.entries()) {
      const result = run(check);
      expect(result.calls).toEqual(checks.slice(0, index + 1));
      expect(result.status).not.toBe(0);
    }
    for (const [index, step] of steps.entries()) {
      expect(run(step)).toEqual({
        calls: [...checks, ...steps.slice(0, index + 1), ...cleanups],
        status: 7,
        stderr: `error: heartbeat contract step failed: ${step} (status=7)\n`,
      });
    }
    for (const [action, status] of [
      ["exit 7", 7],
      ["kill -HUP $$", 129],
      ["kill -INT $$", 130],
      ["kill -TERM $$", 143],
    ] as const) {
      expect(run(String(steps.at(-1)), action)).toEqual({ calls, status, stderr: "" });
    }
    for (const cleanup of cleanups) {
      expect(run(cleanup)).toEqual({
        calls,
        status: 1,
        stderr: "error: heartbeat contract completed but cleanup failed (status=1)\n",
      });
    }
  });

  it("destroys a stalled TLS connection when its absolute deadline expires", async () => {
    const peers = new Set<Socket>();
    let acceptPeer: ((peer: Socket) => void) | undefined;
    const acceptedPeer = new Promise<Socket>((resolve) => {
      acceptPeer = resolve;
    });
    const server = createServer((peer) => {
      peers.add(peer);
      peer.resume();
      peer.once("close", () => peers.delete(peer));
      acceptPeer?.(peer);
    });

    await new Promise<void>((resolveListen, rejectListen) => {
      server.once("error", rejectListen);
      server.listen(0, "127.0.0.1", resolveListen);
    });
    const address = server.address();
    if (address === null || typeof address === "string") {
      throw new Error("expected an ephemeral TCP listener address");
    }

    try {
      const connection = connectHeartbeatContractTls(undefined, {
        deadlineMs: 50,
        host: "127.0.0.1",
        port: address.port,
        servername: "control-plane",
      });
      const peer = await acceptedPeer;

      await expect(connection).rejects.toThrow("heartbeat contract failed");
      await expect(
        new Promise<void>((resolveClose, rejectClose) => {
          if (peer.destroyed) {
            resolveClose();
            return;
          }
          const timeout = setTimeout(
            () => rejectClose(new Error("stalled TLS peer remained open")),
            500,
          );
          peer.once("close", () => {
            clearTimeout(timeout);
            resolveClose();
          });
        }),
      ).resolves.toBeUndefined();
    } finally {
      for (const peer of peers) {
        peer.destroy();
      }
      await new Promise<void>((resolveClose, rejectClose) => {
        server.close((error) => (error === undefined ? resolveClose() : rejectClose(error)));
      });
    }
  });

  it("handwrites exact CRLF-delimited HTTP framing rather than literal escape text", () => {
    const request = createHeartbeatContractRawRequest(
      "/v1/device/heartbeat",
      ["Authorization: Bearer first", "Authorization: Bearer second"],
      "body",
    );

    expect(request).toBe(
      "POST /v1/device/heartbeat HTTP/1.1\r\n" +
        "Host: control-plane\r\n" +
        "Authorization: Bearer first\r\n" +
        "Authorization: Bearer second\r\n" +
        "Content-Length: 4\r\n" +
        "Connection: close\r\n" +
        "\r\n" +
        "body",
    );
    expect(request).not.toContain("\\r\\n");

    const response = parseHeartbeatContractRawHttpResponse(
      Buffer.from(
        "HTTP/1.1 401 Unauthorized\r\n" +
          'WWW-Authenticate: Bearer realm="remoteops"\r\n' +
          "Content-Type: application/json; charset=utf-8\r\n" +
          "Content-Length: 27\r\n" +
          "\r\n" +
          '{"error":"unauthenticated"}',
        "utf8",
      ),
    );
    expect(response.statusCode).toBe(401);
    expect(response.headers.get("www-authenticate")).toBe('Bearer realm="remoteops"');
    expect(response.body.toString("utf8")).toBe('{"error":"unauthenticated"}');
    expect(() =>
      parseHeartbeatContractRawHttpResponse(Buffer.from("HTTP/1.1 401\\r\\n\\r\\n", "utf8")),
    ).toThrow("heartbeat contract failed");
  });

  it("places a valid credential first in the duplicate-authorization wire probe", () => {
    const credentialRecord =
      "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
    const request = createHeartbeatContractDuplicateAuthorizationRequest(credentialRecord);
    const lines = request.split("\r\n");

    expect(lines[2]).toBe(`Authorization: Bearer ${credentialRecord}`);
    expect(lines[3]).toBe("Authorization: Bearer ***");
    expect(lines.filter((line) => line.startsWith("Authorization: "))).toHaveLength(2);
    expect(lines).toContain("Content-Length: 0");

    const source = readFileSync(contractSourcePath, "utf8");
    expect(source).toContain("readFileSync(DEVICE_SIMULATOR_CREDENTIAL_PATH)");
    expect(source).toContain(
      "createHeartbeatContractDuplicateAuthorizationRequest(credentialRecord)",
    );
  });
});
