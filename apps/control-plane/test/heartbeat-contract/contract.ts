import { randomBytes, randomUUID } from "node:crypto";
import {
  closeSync,
  fsyncSync,
  lstatSync,
  openSync,
  readFileSync,
  readdirSync,
  writeFileSync,
} from "node:fs";
import * as net from "node:net";
import { fileURLToPath } from "node:url";
import * as tls from "node:tls";

import { Pool } from "pg";

import { createRuntimePool } from "../../src/database/runtime-pool.js";
import {
  createInitialDeviceEnrollmentService,
  createInitialRegistrationMaterialIssuanceService,
  createPgTransactionRunner,
} from "../../src/device-registration/service.js";
import {
  disposeHighEntropySecret,
  parseCanonicalUuid,
  parseEnrollmentAttemptId,
  parseHighEntropySecret,
  type HighEntropySecret,
} from "../../src/device-registration/validation.js";
import { loadDeviceRegistrationVerifier } from "../../src/device-registration/verifier.js";
import { RemoteJobRepository } from "../../src/remote-jobs/repository.js";
import { createMembershipAuthorizationPolicy } from "../../src/tenant-authorization/policy.js";
import { parseDeviceHeartbeatAuthorization } from "../../src/device-heartbeat/authorization.js";
import { runFixtureSetupWithTeardown } from "./fixture-setup-teardown.js";
import {
  DEVICE_SIMULATOR_CA_CERTIFICATE_PATH,
  DEVICE_SIMULATOR_CREDENTIAL_PATH,
  DEVICE_SIMULATOR_HOSTNAME,
  DEVICE_SIMULATOR_PORT,
} from "../../src/device-heartbeat/simulator.js";

const CONTRACT_FAILURE_MESSAGE = "heartbeat contract failed";
const CONTRACT_DEADLINE_MS = 10_000;
const CONTRACT_MAXIMUM_CREDENTIAL_BYTES = 208;
const CONTRACT_MAXIMUM_HEALTH_PAYLOAD_BYTES = 512;
const CONTRACT_MAXIMUM_RESPONSE_BYTES = 64 * 1024;
export const FIXTURE_CREDENTIAL_OUTPUT_DIRECTORY = "/output";
export const FIXTURE_CREDENTIAL_OUTPUT_PATH = `${FIXTURE_CREDENTIAL_OUTPUT_DIRECTORY}/device-credential`;
const FIXTURE_MIGRATOR_SECRET_PATH = "/run/secrets/database-migrator/password";
const SETUP_ACTION = "setup";
const ACCEPTED_HEALTH_ACTION = "accepted-health";
const REJECTED_HEALTH_ACTION = "rejected-health";
const DEVICE_JOB_ACTION = "device-job";
// The synthetic development runbook without approval (ADR-005), ensured from
// the same file the development seed applies.
const DEVELOPMENT_RUNBOOKS_PATH = "/workspace/database/development-runbooks.sql";
const DEVELOPMENT_DIRECT_RUNBOOK_ID = "5eed0000-0000-4000-8000-00000000c001";
const DEVELOPMENT_OPERATION_KEY = "development-simulated-operation";
const DEVELOPMENT_RESULT_CONTRACT = { key: "development-simulated-result", revision: 1 };
const fixtureContractDatabaseNamePattern =
  /^remoteops_heartbeat_contract(?:_[a-z][a-z0-9]{0,15})?_[0-9]+_[0-9]+_[0-9]+$/;

type FixtureState = Readonly<{
  readonly assetId: string;
  readonly credentialId: string;
  readonly deviceId: string;
  readonly organizationId: string;
  readonly userId: string;
}>;

type RawHttpResponse = Readonly<{
  readonly body: Buffer;
  readonly headers: ReadonlyMap<string, string>;
  readonly statusCode: number;
}>;

function contractFailure(): Error {
  return new Error(CONTRACT_FAILURE_MESSAGE);
}

export function requireProcessIdentity(): Readonly<{ readonly gid: number; readonly uid: number }> {
  const uid = process.getuid?.();
  const gid = process.getgid?.();

  if (
    typeof uid !== "number" ||
    typeof gid !== "number" ||
    !Number.isSafeInteger(uid) ||
    !Number.isSafeInteger(gid) ||
    uid < 0 ||
    gid < 0
  ) {
    throw contractFailure();
  }

  return { gid, uid };
}

export function validateEmptyCredentialOutputDirectory(): void {
  const identity = requireProcessIdentity();
  const metadata = lstatSync(FIXTURE_CREDENTIAL_OUTPUT_DIRECTORY);

  if (
    !metadata.isDirectory() ||
    metadata.isSymbolicLink() ||
    metadata.uid !== identity.uid ||
    metadata.gid !== identity.gid ||
    (metadata.mode & 0o7777) !== 0o700 ||
    readdirSync(FIXTURE_CREDENTIAL_OUTPUT_DIRECTORY).length !== 0
  ) {
    throw contractFailure();
  }
}

export function syncDirectory(directory: string): void {
  const descriptor = openSync(directory, "r");

  try {
    fsyncSync(descriptor);
  } finally {
    closeSync(descriptor);
  }
}

function writeCredentialRecord(credentialId: string, credentialSecret: Buffer): void {
  let credentialRecord: Buffer | undefined;
  let encodedSecret: Buffer | undefined;
  let prefix: Buffer | undefined;

  try {
    prefix = Buffer.from(`${credentialId}.`, "ascii");
    encodedSecret = Buffer.from(credentialSecret.toString("base64url"), "ascii");
    credentialRecord = Buffer.concat([prefix, encodedSecret]);
    writeFileSync(FIXTURE_CREDENTIAL_OUTPUT_PATH, credentialRecord, {
      flag: "wx",
      flush: true,
      mode: 0o600,
    });

    const metadata = lstatSync(FIXTURE_CREDENTIAL_OUTPUT_PATH);
    const identity = requireProcessIdentity();
    if (
      !metadata.isFile() ||
      metadata.isSymbolicLink() ||
      metadata.uid !== identity.uid ||
      metadata.gid !== identity.gid ||
      metadata.nlink !== 1 ||
      (metadata.mode & 0o7777) !== 0o600 ||
      metadata.size !== credentialRecord.byteLength
    ) {
      throw contractFailure();
    }
    syncDirectory(FIXTURE_CREDENTIAL_OUTPUT_DIRECTORY);
  } finally {
    credentialRecord?.fill(0);
    encodedSecret?.fill(0);
    prefix?.fill(0);
  }
}

export function futureRegistrationExpiry(): string {
  return new Date(Date.now() + 10 * 60 * 1_000).toISOString();
}

function requiredFixtureMigratorEnvironment(name: string): string {
  const value = process.env[name];
  if (value === undefined || value.length === 0) {
    throw contractFailure();
  }
  return value;
}

export function createFixtureMigratorPool(): Pool {
  const databaseName = requiredFixtureMigratorEnvironment("REMOTEOPS_MIGRATOR_DATABASE_NAME");
  const secretPath = requiredFixtureMigratorEnvironment("REMOTEOPS_MIGRATOR_DATABASE_SECRET_FILE");
  const runtimeDatabaseName = process.env.REMOTEOPS_RUNTIME_DATABASE_NAME;

  if (
    secretPath !== FIXTURE_MIGRATOR_SECRET_PATH ||
    runtimeDatabaseName === undefined ||
    runtimeDatabaseName !== databaseName ||
    !fixtureContractDatabaseNamePattern.test(databaseName) ||
    databaseName.length > 63 ||
    requiredFixtureMigratorEnvironment("REMOTEOPS_MIGRATOR_DATABASE_HOST") !== "postgres" ||
    requiredFixtureMigratorEnvironment("REMOTEOPS_MIGRATOR_DATABASE_PORT") !== "5432" ||
    requiredFixtureMigratorEnvironment("REMOTEOPS_MIGRATOR_DATABASE_USER") !== "remoteops_migrator"
  ) {
    throw contractFailure();
  }

  const password = readFileSync(secretPath, "utf8");
  if (password.length === 0) {
    throw contractFailure();
  }

  return new Pool({
    database: databaseName,
    host: "postgres",
    password,
    port: 5432,
    user: "remoteops_migrator",
  });
}

async function createFixtureState(): Promise<FixtureState> {
  const runtimePool = createRuntimePool();
  let migratorPool: Pool | undefined;
  let enrollmentAttemptBytes: Buffer | undefined;
  let registrationSecretBytes: Buffer | undefined;
  let registrationSecret: HighEntropySecret | undefined;
  let deviceCredentialSecretBytes: Buffer | undefined;
  let deviceCredentialSecret: HighEntropySecret | undefined;

  return runFixtureSetupWithTeardown(
    async () => {
      migratorPool = createFixtureMigratorPool();
      const migratorTransactionRunner = createPgTransactionRunner(migratorPool);
      const runtimeTransactionRunner = createPgTransactionRunner(runtimePool);
      const verifier = loadDeviceRegistrationVerifier();
      const organizationId = parseCanonicalUuid(randomUUID());
      const userId = parseCanonicalUuid(randomUUID());
      const assetId = parseCanonicalUuid(randomUUID());

      await migratorTransactionRunner.run(async (database) => {
        await database.query(
          `INSERT INTO remoteops.organizations (id, display_name)
         VALUES ($1, 'Heartbeat contract organization')`,
          [organizationId],
        );
        await database.query(
          `INSERT INTO remoteops.users (id, display_name)
         VALUES ($1, 'Heartbeat contract user')`,
          [userId],
        );
        await database.query(
          `INSERT INTO remoteops.organization_memberships (organization_id, user_id, role)
         VALUES ($1, $2, 'administrator')`,
          [organizationId, userId],
        );
        await database.query(
          `INSERT INTO remoteops.assets (id, organization_id, display_name, is_active)
         VALUES ($1, $2, 'Heartbeat contract asset', true)`,
          [assetId, organizationId],
        );
      });

      const authorizationPolicy = createMembershipAuthorizationPolicy(runtimePool);
      const scope = await authorizationPolicy.authorize(
        { kind: "operator", userId },
        "device-registration:issue",
      );
      if (scope === undefined) {
        throw contractFailure();
      }

      const issuanceService = createInitialRegistrationMaterialIssuanceService({
        transactionRunner: runtimeTransactionRunner,
        uuidFactory: randomUUID,
        verifier,
      });
      const material = await issuanceService.issue(scope, {
        assetId,
        expiresAt: futureRegistrationExpiry(),
        organizationId,
      });
      if (material === undefined) {
        throw contractFailure();
      }

      registrationSecretBytes = Buffer.from(material.materialSecret, "base64url");
      if (registrationSecretBytes.byteLength !== 32) {
        throw contractFailure();
      }
      registrationSecret = parseHighEntropySecret(registrationSecretBytes);
      deviceCredentialSecretBytes = randomBytes(32);
      deviceCredentialSecret = parseHighEntropySecret(deviceCredentialSecretBytes);
      enrollmentAttemptBytes = randomBytes(32);
      const enrollmentAttemptId = parseEnrollmentAttemptId(
        enrollmentAttemptBytes.toString("base64url"),
      );
      const enrollmentService = createInitialDeviceEnrollmentService({
        transactionRunner: runtimeTransactionRunner,
        uuidFactory: randomUUID,
        verifier,
      });
      const enrollment = await enrollmentService.complete({
        assetIdHint: assetId,
        deviceCredentialSecret,
        enrollmentAttemptId,
        materialSelector: parseCanonicalUuid(material.materialSelector),
        registrationSecret,
      });
      const credentialId = parseCanonicalUuid(enrollment.credentialId);
      const deviceId = parseCanonicalUuid(enrollment.deviceId);

      // ADR-005 device contract: one eligible remote job for this device,
      // which the device-job step polls, starts and reports over TLS.
      await migratorPool.query(readFileSync(DEVELOPMENT_RUNBOOKS_PATH, "utf8"));
      const jobScope = await authorizationPolicy.authorize(
        { kind: "operator", userId },
        "remote-job:create",
      );
      if (jobScope === undefined) {
        throw contractFailure();
      }
      const job = await new RemoteJobRepository(runtimePool, randomUUID).create(jobScope, {
        assetId,
        deviceId,
        expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
        organizationId,
        runbookId: DEVELOPMENT_DIRECT_RUNBOOK_ID,
        runbookVersion: 1,
      });
      if (job?.state !== "eligible") {
        throw contractFailure();
      }

      validateEmptyCredentialOutputDirectory();
      writeCredentialRecord(credentialId, deviceCredentialSecretBytes);

      return { assetId, credentialId, deviceId, organizationId, userId };
    },
    () => [
      {
        label: "enrollment attempt bytes",
        operation: () => enrollmentAttemptBytes?.fill(0),
      },
      {
        label: "registration secret bytes",
        operation: () => registrationSecretBytes?.fill(0),
      },
      {
        label: "device credential secret bytes",
        operation: () => deviceCredentialSecretBytes?.fill(0),
      },
      {
        label: "registration secret",
        operation: () =>
          registrationSecret === undefined
            ? undefined
            : disposeHighEntropySecret(registrationSecret),
      },
      {
        label: "device credential secret",
        operation: () =>
          deviceCredentialSecret === undefined
            ? undefined
            : disposeHighEntropySecret(deviceCredentialSecret),
      },
      {
        label: "migrator pool",
        operation: () => (migratorPool === undefined ? undefined : migratorPool.end()),
      },
      {
        label: "runtime pool",
        operation: () => runtimePool.end(),
      },
    ],
    CONTRACT_FAILURE_MESSAGE,
  );
}

function fixtureStateRecord(state: FixtureState): string {
  return `fixture device_id=${state.deviceId} organization_id=${state.organizationId} user_id=${state.userId} asset_id=${state.assetId} credential_id=${state.credentialId}`;
}

export function createHeartbeatContractRawRequest(
  path: string,
  headers: readonly string[],
  body = "",
): string {
  const contentLength = Buffer.byteLength(body, "ascii");
  const framing = contentLength === 0 ? "Content-Length: 0" : `Content-Length: ${contentLength}`;

  return [
    `POST ${path} HTTP/1.1`,
    `Host: ${DEVICE_SIMULATOR_HOSTNAME}`,
    ...headers,
    framing,
    "Connection: close",
    "",
    body,
  ].join("\r\n");
}

export function createHeartbeatContractDuplicateAuthorizationRequest(
  credentialRecord: string,
): string {
  const authorization = parseDeviceHeartbeatAuthorization([`Bearer ${credentialRecord}`]);
  if (authorization === undefined) {
    throw contractFailure();
  }

  try {
    return createHeartbeatContractRawRequest("/v1/device/heartbeat", [
      `Authorization: Bearer ${credentialRecord}`,
      "Authorization: Bearer ***",
    ]);
  } finally {
    disposeHighEntropySecret(authorization.secret);
  }
}

export function parseHeartbeatContractRawHttpResponse(raw: Buffer): RawHttpResponse {
  const separator = raw.indexOf("\r\n\r\n", "ascii");
  if (separator < 0) {
    throw contractFailure();
  }

  const head = raw.subarray(0, separator).toString("ascii");
  const lines = head.split("\r\n");
  const status = /^HTTP\/1\.[01] ([0-9]{3}) [^\r\n]+$/.exec(lines[0] ?? "");
  if (status === null) {
    throw contractFailure();
  }

  const headers = new Map<string, string>();
  for (const line of lines.slice(1)) {
    const separatorIndex = line.indexOf(":");
    if (separatorIndex < 1) {
      throw contractFailure();
    }
    const name = line.slice(0, separatorIndex).toLowerCase();
    const value = line.slice(separatorIndex + 1).trim();
    if (headers.has(name)) {
      throw contractFailure();
    }
    headers.set(name, value);
  }

  return {
    body: Buffer.from(raw.subarray(separator + 4)),
    headers,
    statusCode: Number.parseInt(status[1] ?? "", 10),
  };
}

export function tryParseHeartbeatContractCompleteRawHttpResponse(
  raw: Buffer,
): RawHttpResponse | undefined {
  let response: RawHttpResponse;

  try {
    response = parseHeartbeatContractRawHttpResponse(raw);
  } catch {
    return undefined;
  }

  if (response.statusCode !== 204) {
    response.body.fill(0);
    return undefined;
  }

  if (
    response.body.byteLength !== 0 ||
    response.headers.has("transfer-encoding") ||
    (response.headers.get("content-length") !== undefined &&
      response.headers.get("content-length") !== "0")
  ) {
    response.body.fill(0);
    throw contractFailure();
  }

  return response;
}

function withAbsoluteDeadline<Result>(
  operation: (resolve: (result: Result) => void, reject: () => void) => void,
  deadlineMs = CONTRACT_DEADLINE_MS,
  onDeadline: () => void = () => undefined,
): Promise<Result> {
  return new Promise<Result>((resolve, reject) => {
    let settled = false;
    const settle = (callback: () => void): void => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(deadline);
      callback();
    };
    const deadline = setTimeout(() => {
      try {
        onDeadline();
      } finally {
        settle(() => reject(contractFailure()));
      }
    }, deadlineMs);
    deadline.unref();
    operation(
      (result) => settle(() => resolve(result)),
      () => settle(() => reject(contractFailure())),
    );
  });
}

export async function connectHeartbeatContractTls(
  ca: Buffer | undefined,
  options: Readonly<{
    readonly deadlineMs?: number;
    readonly host?: string;
    readonly port?: number;
    readonly servername?: string;
  }> = {},
): Promise<tls.TLSSocket> {
  const deadlineMs = options.deadlineMs ?? CONTRACT_DEADLINE_MS;
  const host = options.host ?? DEVICE_SIMULATOR_HOSTNAME;
  const port = options.port ?? DEVICE_SIMULATOR_PORT;
  const servername = options.servername ?? DEVICE_SIMULATOR_HOSTNAME;
  let socket: tls.TLSSocket | undefined;

  return withAbsoluteDeadline<tls.TLSSocket>(
    (resolve, reject) => {
      const connection = tls.connect({
        ...(ca === undefined ? {} : { ca }),
        host,
        port,
        rejectUnauthorized: true,
        servername,
      });
      socket = connection;
      const fail = (): void => {
        connection.destroy();
        reject();
      };
      connection.setTimeout(deadlineMs, fail);
      connection.once("error", fail);
      connection.once("secureConnect", () => {
        if (!connection.authorized) {
          fail();
          return;
        }
        resolve(connection);
      });
    },
    deadlineMs,
    () => socket?.destroy(),
  );
}

async function sendRawTlsRequest(ca: Buffer, request: string): Promise<RawHttpResponse> {
  const socket = await connectHeartbeatContractTls(ca);

  try {
    return await withAbsoluteDeadline<RawHttpResponse>((resolve, reject) => {
      const chunks: Buffer[] = [];
      let completed = false;
      let receivedBytes = 0;
      const complete = (response: RawHttpResponse): void => {
        if (completed) {
          response.body.fill(0);
          return;
        }
        completed = true;
        socket.destroy();
        for (const chunk of chunks) {
          chunk.fill(0);
        }
        resolve(response);
      };
      const fail = (): void => {
        if (completed) {
          return;
        }
        completed = true;
        socket.destroy();
        reject();
      };
      socket.once("error", fail);
      socket.once("timeout", fail);
      socket.on("data", (chunk: Buffer) => {
        if (completed) {
          return;
        }
        receivedBytes += chunk.byteLength;
        if (receivedBytes > CONTRACT_MAXIMUM_RESPONSE_BYTES) {
          fail();
          return;
        }
        chunks.push(Buffer.from(chunk));
        const raw = Buffer.concat(chunks);
        try {
          const completeResponse = tryParseHeartbeatContractCompleteRawHttpResponse(raw);
          if (completeResponse !== undefined) {
            complete(completeResponse);
          }
        } catch {
          fail();
        } finally {
          raw.fill(0);
        }
      });
      socket.once("end", () => {
        if (completed) {
          return;
        }
        completed = true;
        const raw = Buffer.concat(chunks);
        try {
          resolve(parseHeartbeatContractRawHttpResponse(raw));
        } catch {
          reject();
        } finally {
          raw.fill(0);
          for (const chunk of chunks) {
            chunk.fill(0);
          }
        }
      });
      try {
        socket.write(request, "ascii");
      } catch {
        fail();
      }
    });
  } finally {
    socket.destroy();
  }
}

function assertGenericAuthenticationFailure(response: RawHttpResponse): void {
  try {
    if (
      response.statusCode !== 401 ||
      response.headers.get("www-authenticate") !== 'Bearer realm="remoteops"' ||
      !response.headers.get("content-type")?.startsWith("application/json") ||
      response.body.toString("utf8") !== '{"error":"unauthenticated"}'
    ) {
      throw contractFailure();
    }
  } finally {
    response.body.fill(0);
  }
}

function assertAcceptedHealth(response: RawHttpResponse): void {
  try {
    if (response.statusCode !== 204 || response.body.byteLength !== 0) {
      throw contractFailure();
    }
  } finally {
    response.body.fill(0);
  }
}

function assertGenericHealthFailure(response: RawHttpResponse, expectedStatusCode: number): void {
  try {
    const expectedBody =
      expectedStatusCode === 413 ? '{"error":"payload too large"}' : '{"error":"invalid request"}';
    if (
      response.statusCode !== expectedStatusCode ||
      !response.headers.get("content-type")?.startsWith("application/json") ||
      response.body.toString("utf8") !== expectedBody
    ) {
      throw contractFailure();
    }
  } finally {
    response.body.fill(0);
  }
}

export function isHeartbeatContractPeerIdentityFailure(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "ERR_TLS_CERT_ALTNAME_INVALID";
}

export function assertHeartbeatContractNoPlainHttpResponse(response: Buffer): void {
  if (/^HTTP\/1\.[01] [0-9]{3}(?: |$)/u.test(response.toString("ascii"))) {
    throw contractFailure();
  }
}

async function assertMismatchedServerNameFailsAtPeer(ca: Buffer): Promise<void> {
  let socket: tls.TLSSocket | undefined;

  await withAbsoluteDeadline<void>(
    (resolve, reject) => {
      const connection = tls.connect({
        ca,
        host: DEVICE_SIMULATOR_HOSTNAME,
        port: DEVICE_SIMULATOR_PORT,
        rejectUnauthorized: true,
        servername: "wrong-heartbeat.invalid",
      });
      socket = connection;
      const fail = (): void => {
        connection.destroy();
        reject();
      };
      connection.setTimeout(CONTRACT_DEADLINE_MS, fail);
      connection.once("error", (error) => {
        connection.destroy();
        if (isHeartbeatContractPeerIdentityFailure(error)) {
          resolve();
          return;
        }
        reject();
      });
      connection.once("secureConnect", fail);
    },
    CONTRACT_DEADLINE_MS,
    () => socket?.destroy(),
  );
}

async function assertPlainHttpRejectedAtTlsBoundary(): Promise<void> {
  let socket: net.Socket | undefined;
  const chunks: Buffer[] = [];

  try {
    await withAbsoluteDeadline<void>(
      (resolve, reject) => {
        const connection = net.connect({
          host: DEVICE_SIMULATOR_HOSTNAME,
          port: DEVICE_SIMULATOR_PORT,
        });
        socket = connection;
        let receivedBytes = 0;
        let completed = false;
        let connected = false;
        const fail = (): void => {
          if (completed) {
            return;
          }
          completed = true;
          connection.destroy();
          reject();
        };
        const complete = (): void => {
          if (completed) {
            return;
          }
          completed = true;
          connection.destroy();
          const response = Buffer.concat(chunks);
          try {
            assertHeartbeatContractNoPlainHttpResponse(response);
            resolve();
          } catch {
            reject();
          } finally {
            response.fill(0);
          }
        };
        connection.setTimeout(CONTRACT_DEADLINE_MS, fail);
        connection.once("error", () => (connected ? complete() : fail()));
        connection.once("end", complete);
        connection.once("close", () => (connected ? complete() : fail()));
        connection.on("data", (chunk: Buffer) => {
          if (completed) {
            return;
          }
          receivedBytes += chunk.byteLength;
          if (receivedBytes > CONTRACT_MAXIMUM_RESPONSE_BYTES) {
            fail();
            return;
          }
          chunks.push(Buffer.from(chunk));
        });
        connection.once("connect", () => {
          connected = true;
          try {
            connection.end(
              "POST /v1/device/heartbeat HTTP/1.1\r\nHost: control-plane\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
              "ascii",
            );
          } catch {
            fail();
          }
        });
      },
      CONTRACT_DEADLINE_MS,
      () => socket?.destroy(),
    );
  } finally {
    socket?.destroy();
    for (const chunk of chunks) {
      chunk.fill(0);
    }
  }
}

async function runWireContract(
  action: typeof ACCEPTED_HEALTH_ACTION | typeof REJECTED_HEALTH_ACTION,
): Promise<void> {
  let caCertificate: Buffer | undefined;
  let credentialFile: Buffer | undefined;

  try {
    caCertificate = readFileSync(DEVICE_SIMULATOR_CA_CERTIFICATE_PATH);
    if (
      !Buffer.isBuffer(caCertificate) ||
      caCertificate.byteLength < 1 ||
      caCertificate.byteLength > 1_024 * 1_024
    ) {
      throw contractFailure();
    }

    credentialFile = readFileSync(DEVICE_SIMULATOR_CREDENTIAL_PATH);
    if (
      !Buffer.isBuffer(credentialFile) ||
      credentialFile.byteLength < 1 ||
      credentialFile.byteLength > CONTRACT_MAXIMUM_CREDENTIAL_BYTES ||
      credentialFile.some((byte) => byte > 0x7f)
    ) {
      throw contractFailure();
    }
    const credentialRecord = credentialFile.toString("ascii");

    const healthHeaders = [
      `Authorization: Bearer ${credentialRecord}`,
      "Content-Type: application/json",
    ];
    if (action === ACCEPTED_HEALTH_ACTION) {
      const rawRequests = [
        createHeartbeatContractDuplicateAuthorizationRequest(credentialRecord),
        createHeartbeatContractRawRequest("/v1/device/heartbeat?credential=unsupported", []),
        createHeartbeatContractRawRequest("/v1/device/heartbeat", [], "credential=unsupported"),
        createHeartbeatContractRawRequest("/v1/device/heartbeat", []),
      ];
      for (const request of rawRequests) {
        const response = await sendRawTlsRequest(caCertificate, request);
        assertGenericAuthenticationFailure(response);
      }

      const healthPayload = JSON.stringify({ version: 1, service: { state: "healthy" } });
      const exactMaximumHealthPayload = healthPayload.padEnd(
        CONTRACT_MAXIMUM_HEALTH_PAYLOAD_BYTES,
        " ",
      );
      if (
        Buffer.byteLength(exactMaximumHealthPayload, "ascii") !==
        CONTRACT_MAXIMUM_HEALTH_PAYLOAD_BYTES
      ) {
        throw contractFailure();
      }
      assertAcceptedHealth(
        await sendRawTlsRequest(
          caCertificate,
          createHeartbeatContractRawRequest(
            "/v1/device/health",
            healthHeaders,
            exactMaximumHealthPayload,
          ),
        ),
      );
      return;
    }

    const malformedHealthPayload = '{"version":1,"service":';
    const unknownHealthPayload = JSON.stringify({
      version: 1,
      service: { state: "degraded", unexpected: "rejected" },
    });
    const oversizedHealthPayload = JSON.stringify({
      service: { state: "unhealthy" },
      padding: "x".repeat(CONTRACT_MAXIMUM_HEALTH_PAYLOAD_BYTES),
      version: 1,
    });
    if (
      Buffer.byteLength(oversizedHealthPayload, "ascii") <= CONTRACT_MAXIMUM_HEALTH_PAYLOAD_BYTES
    ) {
      throw contractFailure();
    }
    assertGenericHealthFailure(
      await sendRawTlsRequest(
        caCertificate,
        createHeartbeatContractRawRequest(
          "/v1/device/health",
          healthHeaders,
          malformedHealthPayload,
        ),
      ),
      400,
    );
    assertGenericHealthFailure(
      await sendRawTlsRequest(
        caCertificate,
        createHeartbeatContractRawRequest("/v1/device/health", healthHeaders, unknownHealthPayload),
      ),
      400,
    );
    assertGenericHealthFailure(
      await sendRawTlsRequest(
        caCertificate,
        createHeartbeatContractRawRequest(
          "/v1/device/health",
          healthHeaders,
          oversizedHealthPayload,
        ),
      ),
      413,
    );

    // ADR-003: the enrollment route is exposed on the real TLS listener and
    // denies unknown material, or a device credential used as material, with
    // the same generic 401. A denial for an unknown selector writes no state.
    const enrollmentPayload = JSON.stringify({
      deviceCredentialSecret: randomBytes(32).toString("base64url"),
      enrollmentAttemptId: randomBytes(16).toString("base64url"),
    });
    const enrollmentHeaders = ["Content-Type: application/json"];
    for (const authorization of [
      `Authorization: Bearer ${randomUUID()}.${randomBytes(32).toString("base64url")}`,
      `Authorization: Bearer ${credentialRecord}`,
    ]) {
      assertGenericAuthenticationFailure(
        await sendRawTlsRequest(
          caCertificate,
          createHeartbeatContractRawRequest(
            "/v1/device/enrollment",
            [authorization, ...enrollmentHeaders],
            enrollmentPayload,
          ),
        ),
      );
    }

    await assertMismatchedServerNameFailsAtPeer(caCertificate);
    await assertPlainHttpRejectedAtTlsBoundary();
  } finally {
    credentialFile?.fill(0);
    caCertificate?.fill(0);
  }
}

function jsonResponse(response: RawHttpResponse, statusCode: number): unknown {
  try {
    if (
      response.statusCode !== statusCode ||
      !response.headers.get("content-type")?.startsWith("application/json")
    ) {
      throw contractFailure();
    }
    return JSON.parse(response.body.toString("utf8"));
  } finally {
    response.body.fill(0);
  }
}

function sameJson(value: unknown, expected: unknown): boolean {
  return JSON.stringify(value) === JSON.stringify(expected);
}

/**
 * ADR-005 device contract over real TLS: the fixture device polls its one job,
 * starts it twice with the same attempt, reports the outcome twice, and then
 * has nothing left to do. An unauthenticated poll fails like a heartbeat.
 * ADR-005: the outcome carries its structured result, and a conflicting
 * result for the completed job is refused.
 */
async function runDeviceJobContract(): Promise<void> {
  let caCertificate: Buffer | undefined;
  let credentialFile: Buffer | undefined;

  try {
    caCertificate = readFileSync(DEVICE_SIMULATOR_CA_CERTIFICATE_PATH);
    if (caCertificate.byteLength < 1 || caCertificate.byteLength > 1_024 * 1_024) {
      throw contractFailure();
    }
    credentialFile = readFileSync(DEVICE_SIMULATOR_CREDENTIAL_PATH);
    if (
      credentialFile.byteLength < 1 ||
      credentialFile.byteLength > CONTRACT_MAXIMUM_CREDENTIAL_BYTES ||
      credentialFile.some((byte) => byte > 0x7f)
    ) {
      throw contractFailure();
    }
    const ca = caCertificate;
    const authorization = `Authorization: Bearer ${credentialFile.toString("ascii")}`;
    const post = (path: string, body?: unknown): Promise<RawHttpResponse> =>
      sendRawTlsRequest(
        ca,
        body === undefined
          ? createHeartbeatContractRawRequest(path, [authorization])
          : createHeartbeatContractRawRequest(
              path,
              [authorization, "Content-Type: application/json"],
              JSON.stringify(body),
            ),
      );

    assertGenericAuthenticationFailure(
      await sendRawTlsRequest(ca, createHeartbeatContractRawRequest("/v1/device/jobs/poll", [])),
    );

    const delivered = jsonResponse(await post("/v1/device/jobs/poll"), 200) as {
      readonly jobs?: readonly {
        readonly jobId?: unknown;
        readonly operationKey?: unknown;
        readonly resultContract?: unknown;
      }[];
    };
    const job = delivered.jobs?.[0];
    if (
      delivered.jobs?.length !== 1 ||
      typeof job?.jobId !== "string" ||
      job.operationKey !== DEVELOPMENT_OPERATION_KEY ||
      !sameJson(job.resultContract, DEVELOPMENT_RESULT_CONTRACT)
    ) {
      throw contractFailure();
    }
    const jobId = parseCanonicalUuid(job.jobId);
    const executionAttemptId = randomBytes(16).toString("base64url");

    for (let request = 0; request < 2; request += 1) {
      const decision = jsonResponse(
        await post(`/v1/device/jobs/${jobId}/start`, { executionAttemptId }),
        200,
      );
      if (!sameJson(decision, { decision: "start" })) {
        throw contractFailure();
      }
    }
    const result = {
      contract: DEVELOPMENT_RESULT_CONTRACT,
      data: { durationMilliseconds: 1, simulatedEffect: "recorded" },
    };
    for (let request = 0; request < 2; request += 1) {
      const outcome = jsonResponse(
        await post(`/v1/device/jobs/${jobId}/outcome`, {
          executionAttemptId,
          outcome: "succeeded",
          result,
        }),
        200,
      );
      if (!sameJson(outcome, { outcome: "succeeded" })) {
        throw contractFailure();
      }
    }
    const conflict = jsonResponse(
      await post(`/v1/device/jobs/${jobId}/outcome`, {
        executionAttemptId,
        outcome: "succeeded",
        result: { ...result, data: { ...result.data, durationMilliseconds: 2 } },
      }),
      409,
    );
    if (!sameJson(conflict, { error: "conflict" })) {
      throw contractFailure();
    }
    if (!sameJson(jsonResponse(await post("/v1/device/jobs/poll"), 200), { jobs: [] })) {
      throw contractFailure();
    }
  } finally {
    credentialFile?.fill(0);
    caCertificate?.fill(0);
  }
}

async function runMain(): Promise<void> {
  const action = process.argv[2];
  if (process.argv.length !== 3) {
    throw contractFailure();
  }

  if (action === SETUP_ACTION) {
    const state = await createFixtureState();
    process.stdout.write(`${fixtureStateRecord(state)}\n`);
    return;
  }
  if (action === ACCEPTED_HEALTH_ACTION || action === REJECTED_HEALTH_ACTION) {
    await runWireContract(action);
    process.stdout.write(`${action} wire contract passed\n`);
    return;
  }
  if (action === DEVICE_JOB_ACTION) {
    await runDeviceJobContract();
    process.stdout.write(`${action} wire contract passed\n`);
    return;
  }

  throw contractFailure();
}

if (process.argv[1] !== undefined && fileURLToPath(import.meta.url) === process.argv[1]) {
  void runMain().catch(() => {
    process.stderr.write(`${CONTRACT_FAILURE_MESSAGE}\n`);
    process.exitCode = 1;
  });
}
