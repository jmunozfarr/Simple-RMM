import { inspect } from "node:util";

import type { QueryResult, QueryResultRow } from "pg";
import { describe, expect, it } from "vitest";

import type { SqlQueryable } from "../../src/database/sql-queryable.js";
import createDeviceHeartbeatService from "../../src/device-heartbeat/service.js";
import type { TransactionRunner } from "../../src/device-registration/service.js";
import {
  copyHighEntropySecretForVerification,
  disposeHighEntropySecret,
  parseCanonicalUuid,
  parseHighEntropySecret,
  type CanonicalUuid,
  type HighEntropySecret,
} from "../../src/device-registration/validation.js";
import { createDeviceRegistrationVerifier } from "../../src/device-registration/verifier.js";

import { type QueryResponse, response } from "./support.js";

const credentialId = parseCanonicalUuid("aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa");
const receiptId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";

interface HeartbeatContext {
  readonly assetId: string;
  readonly bindingId: string;
  readonly deviceId: string;
  readonly organizationId: string;
}

const heartbeatContext: HeartbeatContext = {
  assetId: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
  bindingId: "dddddddd-dddd-4ddd-8ddd-dddddddddddd",
  deviceId: "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee",
  organizationId: "ffffffff-ffff-4fff-8fff-ffffffffffff",
};

type DeviceHeartbeatVerifier = Pick<
  ReturnType<typeof createDeviceRegistrationVerifier>,
  "keyId" | "verifyDeviceCredentialVerifier" | "verifyUnknownDeviceCredentialId"
>;

interface DeviceHeartbeatService {
  record(input: {
    readonly credentialId: CanonicalUuid;
    readonly secret: HighEntropySecret;
  }): Promise<boolean>;
}

type DeviceHeartbeatServiceFactory = (dependencies: {
  readonly transactionRunner: TransactionRunner;
  readonly uuidFactory: () => string;
  readonly verifier: DeviceHeartbeatVerifier;
}) => DeviceHeartbeatService;

interface RecordedQuery {
  readonly text: string;
  readonly values: readonly unknown[];
}

class RecordingHeartbeatDatabase implements SqlQueryable {
  readonly queries: RecordedQuery[] = [];

  constructor(private readonly responses: readonly (Error | QueryResponse)[]) {}

  query<Row extends QueryResultRow>(
    text: string,
    values: unknown[] = [],
  ): Promise<QueryResult<Row>> {
    const response = this.responses[this.queries.length];
    this.queries.push({ text, values: [...values] });

    if (response === undefined) {
      return Promise.reject(new Error("heartbeat service made an unexpected database query"));
    }
    if (response instanceof Error) {
      return Promise.reject(response);
    }

    return Promise.resolve({
      command: text.trimStart().startsWith("INSERT") ? "INSERT" : "SELECT",
      fields: [],
      oid: 0,
      rowCount: response.rowCount,
      rows: response.rows as Row[],
    });
  }
}

interface RecordingTransactionRunner {
  readonly calls: { run: number };
  readonly transactionRunner: TransactionRunner;
}

function createRecordingTransactionRunner(database: SqlQueryable): RecordingTransactionRunner {
  const calls = { run: 0 };

  return {
    calls,
    transactionRunner: {
      run: async <Result>(
        operation: (client: SqlQueryable) => Promise<Result>,
      ): Promise<Result> => {
        calls.run += 1;
        return operation(database);
      },
    },
  };
}

interface VerificationCall {
  readonly credentialId: unknown;
  readonly expectedVerifier: unknown;
  readonly secret: HighEntropySecret;
}

interface UnknownCredentialCall {
  readonly credentialId: unknown;
  readonly secret: HighEntropySecret;
}

interface RecordingVerifier {
  readonly actual: ReturnType<typeof createDeviceRegistrationVerifier>;
  readonly credentialVerificationCalls: VerificationCall[];
  readonly unknownCredentialCalls: UnknownCredentialCall[];
  readonly verifier: DeviceHeartbeatVerifier;
}

function createRecordingVerifier(
  options: { readonly verificationFailure?: Error } = {},
): RecordingVerifier {
  const actual = createDeviceRegistrationVerifier(Buffer.alloc(32, 41));
  const credentialVerificationCalls: VerificationCall[] = [];
  const unknownCredentialCalls: UnknownCredentialCall[] = [];
  const verifier: DeviceHeartbeatVerifier = {
    keyId: actual.keyId,
    verifyDeviceCredentialVerifier(
      publicCredentialId: unknown,
      secret: HighEntropySecret,
      expectedVerifier: unknown,
    ): boolean {
      credentialVerificationCalls.push({
        credentialId: publicCredentialId,
        expectedVerifier,
        secret,
      });
      if (options.verificationFailure !== undefined) {
        throw options.verificationFailure;
      }
      return actual.verifyDeviceCredentialVerifier(publicCredentialId, secret, expectedVerifier);
    },
    verifyUnknownDeviceCredentialId(publicCredentialId: unknown, secret: HighEntropySecret): false {
      unknownCredentialCalls.push({ credentialId: publicCredentialId, secret });
      return actual.verifyUnknownDeviceCredentialId(publicCredentialId, secret);
    },
  };

  return { actual, credentialVerificationCalls, unknownCredentialCalls, verifier };
}

function candidateRow(): QueryResultRow {
  return {
    asset_id: heartbeatContext.assetId,
    binding_id: heartbeatContext.bindingId,
    device_id: heartbeatContext.deviceId,
    organization_id: heartbeatContext.organizationId,
  };
}

function lockedRow(locked: boolean): QueryResultRow {
  return { locked };
}

function credentialRow(verifierKeyId: string, secretVerifier: Buffer): QueryResultRow {
  return { secret_verifier: secretVerifier, verifier_key_id: verifierKeyId };
}

function createHeartbeatSecret(label: string): {
  readonly marker: string;
  readonly secret: HighEntropySecret;
} {
  const bytes = Buffer.alloc(32);
  bytes.write(label, "ascii");
  const marker = bytes.toString("base64url");
  const secret = parseHighEntropySecret(bytes);
  bytes.fill(0);
  return { marker, secret };
}

function normalizedSql(text: string): string {
  return text.replace(/\s+/gu, " ").trim();
}

function selectProjection(text: string): string {
  const selectIndex = text.search(/\bSELECT\b/iu);
  const fromIndex = text.search(/\bFROM\b/iu);
  if (selectIndex < 0 || fromIndex < 0 || fromIndex <= selectIndex) {
    throw new Error("heartbeat query did not have a SELECT projection");
  }
  return normalizedSql(text.slice(selectIndex + "SELECT".length, fromIndex));
}

function expectSecretAbsentFromRepresentations(marker: string, values: readonly unknown[]): void {
  for (const value of values) {
    const json = JSON.stringify(value) ?? "";
    expect(json).not.toContain(marker);
    expect(inspect(value)).not.toContain(marker);
  }
}

function expectSecretDisposed(secret: HighEntropySecret, marker: string): void {
  let copyingFailure: unknown;
  try {
    copyHighEntropySecretForVerification(secret);
  } catch (error) {
    copyingFailure = error;
  }

  expect(copyingFailure).toBeInstanceOf(Error);
  if (!(copyingFailure instanceof Error)) {
    throw new Error("disposed heartbeat secret did not reject verification copying");
  }
  expect(copyingFailure.message).toBe("invalid registration input");
  expect(copyingFailure.message).not.toContain(marker);
  expect(inspect(copyingFailure)).not.toContain(marker);
}

function expectNoSensitiveQueryValues(
  queries: readonly RecordedQuery[],
  secret: HighEntropySecret,
  marker: string,
): void {
  for (const query of queries) {
    expect(query.values).not.toContain(secret);
    expect(query.values.some((value) => value instanceof Uint8Array)).toBe(false);
    expectSecretAbsentFromRepresentations(marker, [query.text, query.values]);
  }
}

function expectWipedVerifierBuffer(buffer: Buffer): void {
  expect(buffer.every((byte) => byte === 0)).toBe(true);
}

function expectLocalVerifierWiped(
  call: VerificationCall | undefined,
  databaseVerifier: Buffer,
): void {
  expect(call).toBeDefined();
  const localVerifier = call?.expectedVerifier;
  expect(localVerifier).toBeInstanceOf(Uint8Array);
  if (!(localVerifier instanceof Uint8Array)) {
    throw new Error("heartbeat service did not verify with local verifier bytes");
  }
  expect(localVerifier).not.toBe(databaseVerifier);
  expect(localVerifier.byteLength).toBe(32);
  expectWipedVerifierBuffer(Buffer.from(localVerifier));
}

function expectCandidateQuery(query: RecordedQuery | undefined): void {
  expect(query).toBeDefined();
  if (query === undefined) {
    throw new Error("heartbeat candidate query was not recorded");
  }

  expect(selectProjection(query.text)).toBe(
    "device.organization_id AS organization_id, device.id AS device_id, binding.asset_id AS asset_id, binding.id AS binding_id",
  );
  expect(query.text).toContain("FROM remoteops.device_credentials AS credential");
  expect(query.text).toContain("JOIN remoteops.devices AS device");
  expect(query.text).toContain("JOIN remoteops.device_asset_bindings AS binding");
  expect(query.text).toContain("JOIN remoteops.assets AS asset");
  expect(query.text).toContain("credential.id = $1");
  expect(query.text).toContain("device.state = 'active'");
  expect(query.text).toContain("binding.ended_at IS NULL");
  expect(query.text).toContain("asset.is_active = true");
  expect(query.text).not.toContain("secret_verifier");
  expect(query.values).toEqual([credentialId]);
}

function expectLockQuery(query: RecordedQuery | undefined): void {
  expect(query).toBeDefined();
  if (query === undefined) {
    throw new Error("heartbeat context lock query was not recorded");
  }

  expect(normalizedSql(query.text)).toBe(
    "SELECT remoteops.lock_active_heartbeat_context($1, $2, $3, $4, $5) AS locked",
  );
  expect(query.values).toEqual([
    heartbeatContext.organizationId,
    heartbeatContext.deviceId,
    heartbeatContext.assetId,
    heartbeatContext.bindingId,
    credentialId,
  ]);
}

function expectPostLockCredentialQuery(query: RecordedQuery | undefined): void {
  expect(query).toBeDefined();
  if (query === undefined) {
    throw new Error("post-lock heartbeat credential query was not recorded");
  }

  expect(selectProjection(query.text)).toBe(
    "credential.verifier_key_id AS verifier_key_id, credential.secret_verifier AS secret_verifier",
  );
  expect(query.text).toContain("FROM remoteops.device_credentials AS credential");
  expect(query.text).toContain("credential.id = $1");
  expect(query.text).toContain("credential.device_id = $2");
  expect(query.text).toContain("credential.state = 'active'");
  expect(query.text).toContain("credential.verifier_retired_at IS NULL");
  expect(query.values).toEqual([credentialId, heartbeatContext.deviceId]);
}

function expectReceiptInsert(query: RecordedQuery | undefined): void {
  expect(query).toBeDefined();
  if (query === undefined) {
    throw new Error("heartbeat receipt INSERT was not recorded");
  }

  expect(normalizedSql(query.text)).toBe(
    "INSERT INTO remoteops.device_heartbeat_receipts (id, organization_id, device_id, asset_id, device_asset_binding_id, credential_id) VALUES ($1, $2, $3, $4, $5, $6)",
  );
  expect(query.text).not.toMatch(/\b(?:audit|last_seen|received_at|returning|select|status)\b/iu);
  expect(query.values).toEqual([
    receiptId,
    heartbeatContext.organizationId,
    heartbeatContext.deviceId,
    heartbeatContext.assetId,
    heartbeatContext.bindingId,
    credentialId,
  ]);
}

function createService(dependencies: {
  readonly transactionRunner: TransactionRunner;
  readonly uuidFactory: () => string;
  readonly verifier: DeviceHeartbeatVerifier;
}): DeviceHeartbeatService {
  const factory: DeviceHeartbeatServiceFactory = createDeviceHeartbeatService;
  return factory(dependencies);
}

describe("device heartbeat transactional authority and receipt persistence", () => {
  it("authenticates one locked context before appending a receipt", async () => {
    const input = createHeartbeatSecret("synthetic-heartbeat-success");
    const recordingVerifier = createRecordingVerifier();
    const storedVerifier = recordingVerifier.actual.createDeviceCredentialVerifier(
      credentialId,
      input.secret,
    );
    const databaseVerifier = Buffer.from(storedVerifier);
    const database = new RecordingHeartbeatDatabase([
      response([candidateRow()]),
      response([lockedRow(true)]),
      response([credentialRow(recordingVerifier.verifier.keyId, databaseVerifier)]),
      response([], 1),
    ]);
    const recordingTransaction = createRecordingTransactionRunner(database);
    let uuidCalls = 0;
    const service = createService({
      transactionRunner: recordingTransaction.transactionRunner,
      uuidFactory: () => {
        uuidCalls += 1;
        expect(database.queries).toHaveLength(3);
        expect(recordingVerifier.credentialVerificationCalls).toHaveLength(1);
        return receiptId;
      },
      verifier: recordingVerifier.verifier,
    });

    try {
      const result = await service.record({ credentialId, secret: input.secret });

      expect(result).toBe(true);
      expect(recordingTransaction.calls.run).toBe(1);
      expect(uuidCalls).toBe(1);
      expect(database.queries).toHaveLength(4);
      expectCandidateQuery(database.queries[0]);
      expectLockQuery(database.queries[1]);
      expectPostLockCredentialQuery(database.queries[2]);
      expectReceiptInsert(database.queries[3]);
      expect(recordingVerifier.unknownCredentialCalls).toHaveLength(0);
      expect(recordingVerifier.credentialVerificationCalls).toHaveLength(1);
      expect(recordingVerifier.credentialVerificationCalls[0]).toMatchObject({
        credentialId,
        secret: input.secret,
      });
      expectLocalVerifierWiped(recordingVerifier.credentialVerificationCalls[0], databaseVerifier);
      expectWipedVerifierBuffer(databaseVerifier);
      expectNoSensitiveQueryValues(database.queries, input.secret, input.marker);
      expectSecretAbsentFromRepresentations(input.marker, [
        result,
        database.queries,
        recordingVerifier.credentialVerificationCalls,
      ]);
      expectSecretDisposed(input.secret, input.marker);
    } finally {
      disposeHighEntropySecret(input.secret);
      databaseVerifier.fill(0);
      storedVerifier.fill(0);
    }
  });

  it.each([
    {
      expectedQueryCount: 1,
      name: "has no candidate credential",
      responses: [response([])],
    },
    {
      expectedQueryCount: 2,
      name: "fails active-context locking",
      responses: [response([candidateRow()]), response([lockedRow(false)])],
    },
    {
      expectedQueryCount: 3,
      name: "has no post-lock active credential verifier",
      responses: [response([candidateRow()]), response([lockedRow(true)]), response([])],
    },
  ] as const)(
    "performs one generic dummy verification and no write when it $name",
    async (testCase) => {
      const input = createHeartbeatSecret(`synthetic-heartbeat-${testCase.name}`);
      const recordingVerifier = createRecordingVerifier();
      const database = new RecordingHeartbeatDatabase(testCase.responses);
      const recordingTransaction = createRecordingTransactionRunner(database);
      let uuidCalls = 0;
      const service = createService({
        transactionRunner: recordingTransaction.transactionRunner,
        uuidFactory: () => {
          uuidCalls += 1;
          return receiptId;
        },
        verifier: recordingVerifier.verifier,
      });

      try {
        const result = await service.record({ credentialId, secret: input.secret });

        expect(result).toBe(false);
        expect(recordingTransaction.calls.run).toBe(1);
        expect(database.queries).toHaveLength(testCase.expectedQueryCount);
        expect(
          database.queries.some((query) => query.text.includes("device_heartbeat_receipts")),
        ).toBe(false);
        expect(uuidCalls).toBe(0);
        expect(recordingVerifier.credentialVerificationCalls).toHaveLength(0);
        expect(recordingVerifier.unknownCredentialCalls).toEqual([
          { credentialId, secret: input.secret },
        ]);
        if (testCase.expectedQueryCount >= 1) {
          expectCandidateQuery(database.queries[0]);
        }
        if (testCase.expectedQueryCount >= 2) {
          expectLockQuery(database.queries[1]);
        }
        expectNoSensitiveQueryValues(database.queries, input.secret, input.marker);
        expectSecretAbsentFromRepresentations(input.marker, [
          result,
          database.queries,
          recordingVerifier.unknownCredentialCalls,
        ]);
        expectSecretDisposed(input.secret, input.marker);
      } finally {
        disposeHighEntropySecret(input.secret);
      }
    },
  );

  it.each([
    { name: "receives a wrong secret", verifierKeyId: "v1" },
    { name: "receives an unknown verifier key", verifierKeyId: "unknown-key" },
    { name: "encounters a verifier failure", verifierKeyId: "v1" },
  ] as const)(
    "denies credentials without a receipt and disposes every verifier buffer when it $name",
    async (testCase) => {
      const input = createHeartbeatSecret(`synthetic-heartbeat-${testCase.name}`);
      const verificationFailure =
        testCase.name === "encounters a verifier failure"
          ? new Error("device verifier failure")
          : undefined;
      const recordingVerifier =
        verificationFailure === undefined
          ? createRecordingVerifier()
          : createRecordingVerifier({ verificationFailure });
      let storedVerifier: Buffer;
      let storedSecret: HighEntropySecret | undefined;

      if (testCase.name === "receives a wrong secret") {
        const stored = createHeartbeatSecret("synthetic-heartbeat-stored-secret");
        storedSecret = stored.secret;
        storedVerifier = recordingVerifier.actual.createDeviceCredentialVerifier(
          credentialId,
          stored.secret,
        );
      } else {
        storedVerifier = recordingVerifier.actual.createDeviceCredentialVerifier(
          credentialId,
          input.secret,
        );
      }

      const databaseVerifier = Buffer.from(storedVerifier);
      const database = new RecordingHeartbeatDatabase([
        response([candidateRow()]),
        response([lockedRow(true)]),
        response([credentialRow(testCase.verifierKeyId, databaseVerifier)]),
      ]);
      const recordingTransaction = createRecordingTransactionRunner(database);
      let uuidCalls = 0;
      const service = createService({
        transactionRunner: recordingTransaction.transactionRunner,
        uuidFactory: () => {
          uuidCalls += 1;
          return receiptId;
        },
        verifier: recordingVerifier.verifier,
      });

      try {
        if (verificationFailure === undefined) {
          const outcome = service.record({ credentialId, secret: input.secret });
          await expect(outcome).resolves.toBe(false);
        } else {
          await expect(service.record({ credentialId, secret: input.secret })).rejects.toBe(
            verificationFailure,
          );
        }

        expect(recordingTransaction.calls.run).toBe(1);
        expect(database.queries).toHaveLength(3);
        expectCandidateQuery(database.queries[0]);
        expectLockQuery(database.queries[1]);
        expectPostLockCredentialQuery(database.queries[2]);
        expect(uuidCalls).toBe(0);
        expect(recordingVerifier.unknownCredentialCalls).toHaveLength(0);
        expect(recordingVerifier.credentialVerificationCalls).toHaveLength(1);
        expect(recordingVerifier.credentialVerificationCalls[0]).toMatchObject({
          credentialId,
          secret: input.secret,
        });
        expectLocalVerifierWiped(
          recordingVerifier.credentialVerificationCalls[0],
          databaseVerifier,
        );
        expectWipedVerifierBuffer(databaseVerifier);
        expectNoSensitiveQueryValues(database.queries, input.secret, input.marker);
        expectSecretAbsentFromRepresentations(input.marker, [
          database.queries,
          recordingVerifier.credentialVerificationCalls,
          verificationFailure,
        ]);
        expectSecretDisposed(input.secret, input.marker);
      } finally {
        disposeHighEntropySecret(input.secret);
        disposeHighEntropySecret(storedSecret as HighEntropySecret);
        databaseVerifier.fill(0);
        storedVerifier.fill(0);
      }
    },
  );

  it.each([
    { expectedQueryCount: 1, name: "candidate lookup", stage: "candidate" },
    { expectedQueryCount: 2, name: "context lock", stage: "lock" },
    { expectedQueryCount: 3, name: "post-lock credential lookup", stage: "credential" },
    { expectedQueryCount: 4, name: "receipt insert", stage: "insert" },
  ] as const)(
    "propagates an identity-preserved $name database failure while disposing the input",
    async (testCase) => {
      const input = createHeartbeatSecret(`synthetic-heartbeat-${testCase.stage}-database-failure`);
      const databaseFailure = new Error(`heartbeat ${testCase.stage} database failure`);
      const recordingVerifier = createRecordingVerifier();
      let storedVerifier: Buffer | undefined;
      let databaseVerifier: Buffer | undefined;
      let responses: readonly (Error | QueryResponse)[];

      if (testCase.stage === "candidate") {
        responses = [databaseFailure];
      } else if (testCase.stage === "lock") {
        responses = [response([candidateRow()]), databaseFailure];
      } else if (testCase.stage === "credential") {
        responses = [response([candidateRow()]), response([lockedRow(true)]), databaseFailure];
      } else {
        storedVerifier = recordingVerifier.actual.createDeviceCredentialVerifier(
          credentialId,
          input.secret,
        );
        databaseVerifier = Buffer.from(storedVerifier);
        responses = [
          response([candidateRow()]),
          response([lockedRow(true)]),
          response([credentialRow(recordingVerifier.verifier.keyId, databaseVerifier)]),
          databaseFailure,
        ];
      }

      const database = new RecordingHeartbeatDatabase(responses);
      const recordingTransaction = createRecordingTransactionRunner(database);
      let uuidCalls = 0;
      const service = createService({
        transactionRunner: recordingTransaction.transactionRunner,
        uuidFactory: () => {
          uuidCalls += 1;
          return receiptId;
        },
        verifier: recordingVerifier.verifier,
      });

      try {
        await expect(service.record({ credentialId, secret: input.secret })).rejects.toBe(
          databaseFailure,
        );

        expect(recordingTransaction.calls.run).toBe(1);
        expect(database.queries).toHaveLength(testCase.expectedQueryCount);
        expect(uuidCalls).toBe(testCase.stage === "insert" ? 1 : 0);
        expect(recordingVerifier.unknownCredentialCalls).toHaveLength(0);
        expect(recordingVerifier.credentialVerificationCalls).toHaveLength(
          testCase.stage === "insert" ? 1 : 0,
        );
        if (databaseVerifier !== undefined) {
          expectLocalVerifierWiped(
            recordingVerifier.credentialVerificationCalls[0],
            databaseVerifier,
          );
          expectWipedVerifierBuffer(databaseVerifier);
        }
        expectNoSensitiveQueryValues(database.queries, input.secret, input.marker);
        expectSecretAbsentFromRepresentations(input.marker, [databaseFailure, database.queries]);
        expectSecretDisposed(input.secret, input.marker);
      } finally {
        disposeHighEntropySecret(input.secret);
        databaseVerifier?.fill(0);
        storedVerifier?.fill(0);
      }
    },
  );

  it.each([0, 2])(
    "throws an internal error rather than succeeding when receipt INSERT affects %i rows",
    async (rowCount) => {
      const input = createHeartbeatSecret(`synthetic-heartbeat-row-count-${rowCount}`);
      const recordingVerifier = createRecordingVerifier();
      const storedVerifier = recordingVerifier.actual.createDeviceCredentialVerifier(
        credentialId,
        input.secret,
      );
      const databaseVerifier = Buffer.from(storedVerifier);
      const database = new RecordingHeartbeatDatabase([
        response([candidateRow()]),
        response([lockedRow(true)]),
        response([credentialRow(recordingVerifier.verifier.keyId, databaseVerifier)]),
        response([], rowCount),
      ]);
      const recordingTransaction = createRecordingTransactionRunner(database);
      let uuidCalls = 0;
      const service = createService({
        transactionRunner: recordingTransaction.transactionRunner,
        uuidFactory: () => {
          uuidCalls += 1;
          return receiptId;
        },
        verifier: recordingVerifier.verifier,
      });

      try {
        const attempt = service.record({ credentialId, secret: input.secret });
        await expect(attempt).rejects.toBeInstanceOf(Error);

        expect(recordingTransaction.calls.run).toBe(1);
        expect(database.queries).toHaveLength(4);
        expect(uuidCalls).toBe(1);
        expect(recordingVerifier.unknownCredentialCalls).toHaveLength(0);
        expect(recordingVerifier.credentialVerificationCalls).toHaveLength(1);
        expectLocalVerifierWiped(
          recordingVerifier.credentialVerificationCalls[0],
          databaseVerifier,
        );
        expectWipedVerifierBuffer(databaseVerifier);
        expectReceiptInsert(database.queries[3]);
        expectNoSensitiveQueryValues(database.queries, input.secret, input.marker);
        expectSecretDisposed(input.secret, input.marker);
      } finally {
        disposeHighEntropySecret(input.secret);
        databaseVerifier.fill(0);
        storedVerifier.fill(0);
      }
    },
  );
});
