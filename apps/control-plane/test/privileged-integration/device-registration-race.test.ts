import { randomBytes, randomUUID } from "node:crypto";

import type { Pool, PoolClient } from "pg";
import { describe, expect, it } from "vitest";

import {
  createCredentialRecoveryAuthorizationService,
  createInitialDeviceEnrollmentService,
  createInitialRegistrationMaterialIssuanceService,
  createPgTransactionRunner,
  InitialDeviceEnrollmentDeniedError,
  type InitialDeviceEnrollmentResult,
} from "../../src/device-registration/service.js";
import {
  disposeHighEntropySecret,
  parseCanonicalUuid,
  parseEnrollmentAttemptId,
  parseHighEntropySecret,
  type EnrollmentAttemptId,
  type HighEntropySecret,
} from "../../src/device-registration/validation.js";
import { createDeviceRegistrationVerifier } from "../../src/device-registration/verifier.js";
import { createMembershipAuthorizationPolicy } from "../../src/tenant-authorization/policy.js";

import { removeLifecycleAuditEvents } from "./lifecycle-audit-cleanup.js";
import {
  createMigratorPool,
  createSingleConnectionRuntimePool,
  rollbackIfOpen,
} from "./support.js";

interface Fixture {
  readonly assetId: string;
  readonly organizationId: string;
  readonly siteId: string;
  readonly userId: string;
}

interface LocalSecret {
  readonly freshValue: () => HighEntropySecret;
  readonly markers: readonly string[];
}

interface CompletionInput {
  readonly attemptId: EnrollmentAttemptId;
  readonly credentialSecret: LocalSecret;
}

interface RecoveryMaterial {
  readonly secret: LocalSecret;
  readonly selector: string;
}

function createFixture(): Fixture {
  return {
    assetId: randomUUID(),
    organizationId: randomUUID(),
    siteId: randomUUID(),
    userId: randomUUID(),
  };
}

function createEnrollmentAttemptId(): EnrollmentAttemptId {
  const bytes = randomBytes(16);

  try {
    return parseEnrollmentAttemptId(bytes.toString("base64url"));
  } finally {
    bytes.fill(0);
  }
}

function createLocalSecret(sensitiveBuffers: Buffer[]): LocalSecret {
  const bytes = randomBytes(32);
  sensitiveBuffers.push(bytes);

  return {
    freshValue: () => parseHighEntropySecret(bytes),
    markers: [bytes.toString("base64url"), bytes.toString("hex")],
  };
}

function decodeIssuedSecret(encodedSecret: string, sensitiveBuffers: Buffer[]): LocalSecret {
  const bytes = Buffer.from(encodedSecret, "base64url");
  sensitiveBuffers.push(bytes);
  expect(bytes).toHaveLength(32);

  return {
    freshValue: () => parseHighEntropySecret(bytes),
    markers: [bytes.toString("base64url"), bytes.toString("hex")],
  };
}

function trackedUuidFactory(generatedIds: string[]): () => string {
  return () => {
    const id = randomUUID();
    generatedIds.push(id);
    return id;
  };
}

function safePrimaryFailure(error: unknown): Error {
  if (error instanceof Error) {
    return error;
  }

  return new Error("privileged device-registration race behavior failed");
}

async function cleanupGeneratedRows(client: PoolClient, fixture: Fixture): Promise<void> {
  await client.query("BEGIN");

  try {
    await client.query(
      "DELETE FROM remoteops.completed_registration_attempts WHERE organization_id = $1",
      [fixture.organizationId],
    );
    await client.query(
      "DELETE FROM remoteops.device_registration_records WHERE organization_id = $1",
      [fixture.organizationId],
    );
    await client.query(
      `DELETE FROM remoteops.device_credentials AS credential
       USING remoteops.devices AS device
       WHERE credential.device_id = device.id
         AND device.organization_id = $1`,
      [fixture.organizationId],
    );
    await client.query("DELETE FROM remoteops.device_asset_bindings WHERE organization_id = $1", [
      fixture.organizationId,
    ]);
    await client.query("DELETE FROM remoteops.devices WHERE organization_id = $1", [
      fixture.organizationId,
    ]);
    await client.query("DELETE FROM remoteops.assets WHERE organization_id = $1", [
      fixture.organizationId,
    ]);
    await client.query("DELETE FROM remoteops.sites WHERE organization_id = $1", [
      fixture.organizationId,
    ]);
    await client.query(
      "DELETE FROM remoteops.organization_memberships WHERE organization_id = $1 AND user_id = $2",
      [fixture.organizationId, fixture.userId],
    );
    await client.query("DELETE FROM remoteops.users WHERE id = $1", [fixture.userId]);
    await client.query("DELETE FROM remoteops.organizations WHERE id = $1", [
      fixture.organizationId,
    ]);
    await client.query("COMMIT");
  } catch (error) {
    try {
      await client.query("ROLLBACK");
    } catch (rollbackError) {
      throw new AggregateError(
        [safePrimaryFailure(error), safePrimaryFailure(rollbackError)],
        "exact generated-row cleanup and rollback failed",
        { cause: rollbackError },
      );
    }
    throw error;
  }
}

async function expectFixtureAbsent(fixture: Fixture): Promise<void> {
  const verificationPool = createSingleConnectionRuntimePool();

  try {
    const [
      organizations,
      users,
      memberships,
      sites,
      assets,
      records,
      devices,
      bindings,
      credentials,
      attempts,
      audits,
    ] = await Promise.all([
      verificationPool.query<{ count: string }>(
        "SELECT count(*)::text AS count FROM remoteops.organizations WHERE id = $1",
        [fixture.organizationId],
      ),
      verificationPool.query<{ count: string }>(
        "SELECT count(*)::text AS count FROM remoteops.users WHERE id = $1",
        [fixture.userId],
      ),
      verificationPool.query<{ count: string }>(
        `SELECT count(*)::text AS count
         FROM remoteops.organization_memberships
         WHERE organization_id = $1
           AND user_id = $2`,
        [fixture.organizationId, fixture.userId],
      ),
      verificationPool.query<{ count: string }>(
        "SELECT count(*)::text AS count FROM remoteops.sites WHERE organization_id = $1 OR id = $2",
        [fixture.organizationId, fixture.siteId],
      ),
      verificationPool.query<{ count: string }>(
        "SELECT count(*)::text AS count FROM remoteops.assets WHERE organization_id = $1 OR id = $2",
        [fixture.organizationId, fixture.assetId],
      ),
      verificationPool.query<{ count: string }>(
        "SELECT count(*)::text AS count FROM remoteops.device_registration_records WHERE organization_id = $1",
        [fixture.organizationId],
      ),
      verificationPool.query<{ count: string }>(
        "SELECT count(*)::text AS count FROM remoteops.devices WHERE organization_id = $1",
        [fixture.organizationId],
      ),
      verificationPool.query<{ count: string }>(
        "SELECT count(*)::text AS count FROM remoteops.device_asset_bindings WHERE organization_id = $1",
        [fixture.organizationId],
      ),
      verificationPool.query<{ count: string }>(
        `SELECT count(*)::text AS count
         FROM remoteops.device_credentials AS credential
         JOIN remoteops.devices AS device ON device.id = credential.device_id
         WHERE device.organization_id = $1`,
        [fixture.organizationId],
      ),
      verificationPool.query<{ count: string }>(
        "SELECT count(*)::text AS count FROM remoteops.completed_registration_attempts WHERE organization_id = $1",
        [fixture.organizationId],
      ),
      verificationPool.query<{ count: string }>(
        "SELECT count(*)::text AS count FROM remoteops.device_lifecycle_audit_events WHERE organization_id = $1",
        [fixture.organizationId],
      ),
    ]);

    for (const result of [
      organizations,
      users,
      memberships,
      sites,
      assets,
      records,
      devices,
      bindings,
      credentials,
      attempts,
      audits,
    ]) {
      expect(result.rows[0]?.count).toBe("0");
    }
  } finally {
    await verificationPool.end();
  }
}

function expectGenericEnrollmentDenial(error: unknown, secretMarkers: readonly string[]): void {
  expect(error).toBeInstanceOf(InitialDeviceEnrollmentDeniedError);
  expect(error).toMatchObject({
    message: "initial enrollment denied",
    name: "InitialDeviceEnrollmentDeniedError",
  });

  const errorSurface =
    error instanceof Error
      ? JSON.stringify(error, Object.getOwnPropertyNames(error))
      : JSON.stringify(error);
  expect(secretMarkers.some((marker) => errorSurface.includes(marker))).toBe(false);
}

function expectIdentifierOnlyResult(result: InitialDeviceEnrollmentResult): void {
  expect(Object.keys(result).sort()).toEqual(["credentialId", "deviceId"]);
  expect(result.deviceId).toMatch(/^[0-9a-f-]{36}$/);
  expect(result.credentialId).toMatch(/^[0-9a-f-]{36}$/);
}

async function expectSecretsAbsentFromPersistence(
  pool: Pool,
  organizationId: string,
  secretMarkers: readonly string[],
): Promise<void> {
  const persisted = await pool.query<{
    attempts_json: string;
    audits_json: string;
    bindings_json: string;
    credentials_json: string;
    devices_json: string;
    records_json: string;
  }>(
    `SELECT
       COALESCE((SELECT jsonb_agg(to_jsonb(record))::text FROM remoteops.device_registration_records AS record WHERE record.organization_id = $1), '') AS records_json,
       COALESCE((SELECT jsonb_agg(to_jsonb(device))::text FROM remoteops.devices AS device WHERE device.organization_id = $1), '') AS devices_json,
       COALESCE((SELECT jsonb_agg(to_jsonb(binding))::text FROM remoteops.device_asset_bindings AS binding WHERE binding.organization_id = $1), '') AS bindings_json,
       COALESCE((SELECT jsonb_agg(to_jsonb(credential))::text FROM remoteops.device_credentials AS credential JOIN remoteops.devices AS device ON device.id = credential.device_id WHERE device.organization_id = $1), '') AS credentials_json,
       COALESCE((SELECT jsonb_agg(to_jsonb(attempt))::text FROM remoteops.completed_registration_attempts AS attempt WHERE attempt.organization_id = $1), '') AS attempts_json,
       COALESCE((SELECT jsonb_agg(to_jsonb(audit))::text FROM remoteops.device_lifecycle_audit_events AS audit WHERE audit.organization_id = $1), '') AS audits_json`,
    [organizationId],
  );

  expect(persisted.rows).toHaveLength(1);
  expect(
    Object.values(persisted.rows[0] ?? {}).some((surface) =>
      secretMarkers.some((marker) => surface.includes(marker)),
    ),
  ).toBe(false);
}

describe("privileged device-registration committed two-runtime races", () => {
  it("permits one initial enrollment, converges identical retries, and atomically replaces one predecessor", async () => {
    const fixture = createFixture();
    let runtimePoolAForTeardown: Pool | undefined;
    let runtimePoolBForTeardown: Pool | undefined;
    let migratorPoolForTeardown: Pool | undefined;
    const sensitiveBuffers: Buffer[] = [];
    const syntheticVerifierPepper = Buffer.alloc(32, 91);
    sensitiveBuffers.push(syntheticVerifierPepper);
    const verifier = createDeviceRegistrationVerifier(syntheticVerifierPepper);
    let setupClient: PoolClient | undefined;
    let setupTransactionOpen = false;
    let migratorClient: PoolClient | undefined;
    let primaryFailure: Error | undefined;
    const teardownFailures: Error[] = [];

    try {
      const runtimePoolA = createSingleConnectionRuntimePool();
      runtimePoolAForTeardown = runtimePoolA;
      const runtimePoolB = createSingleConnectionRuntimePool();
      runtimePoolBForTeardown = runtimePoolB;
      const migratorPool = createMigratorPool();
      migratorPoolForTeardown = migratorPool;
      setupClient = await migratorPool.connect();
      await setupClient.query("BEGIN");
      setupTransactionOpen = true;
      await setupClient.query(
        "INSERT INTO remoteops.organizations (id, display_name) VALUES ($1, $2)",
        [fixture.organizationId, "Privileged device registration race organization"],
      );
      await setupClient.query("INSERT INTO remoteops.users (id, display_name) VALUES ($1, $2)", [
        fixture.userId,
        "Privileged device registration race user",
      ]);
      await setupClient.query(
        "INSERT INTO remoteops.organization_memberships (organization_id, user_id, role) VALUES ($1, $2, 'administrator')",
        [fixture.organizationId, fixture.userId],
      );
      await setupClient.query(
        "INSERT INTO remoteops.sites (id, organization_id, display_name) VALUES ($1, $2, $3)",
        [fixture.siteId, fixture.organizationId, "Privileged device registration race site"],
      );
      await setupClient.query(
        `INSERT INTO remoteops.assets (id, organization_id, site_id, display_name, is_active)
           VALUES ($1, $2, $3, $4, true)`,
        [
          fixture.assetId,
          fixture.organizationId,
          fixture.siteId,
          "Privileged device registration race asset",
        ],
      );
      await setupClient.query("COMMIT");
      setupTransactionOpen = false;
      setupClient.release();
      setupClient = undefined;

      const [backendA, backendB] = await Promise.all([
        runtimePoolA.query<{ backend_pid: number }>("SELECT pg_backend_pid() AS backend_pid"),
        runtimePoolB.query<{ backend_pid: number }>("SELECT pg_backend_pid() AS backend_pid"),
      ]);
      expect(backendA.rows[0]?.backend_pid).toBeTypeOf("number");
      expect(backendB.rows[0]?.backend_pid).toBeTypeOf("number");
      expect(backendA.rows[0]?.backend_pid).not.toBe(backendB.rows[0]?.backend_pid);

      const issueScope = await createMembershipAuthorizationPolicy(runtimePoolA).authorize(
        { kind: "operator", userId: fixture.userId },
        "device-registration:issue",
      );
      if (issueScope === undefined) {
        throw new Error(
          "the runtime membership policy did not authorize initial material issuance",
        );
      }

      const issuanceService = createInitialRegistrationMaterialIssuanceService({
        transactionRunner: createPgTransactionRunner(runtimePoolA),
        uuidFactory: randomUUID,
        verifier,
      });
      const issuedInitialMaterial = await issuanceService.issue(issueScope, {
        assetId: fixture.assetId,
        expiresAt: new Date(Date.now() + 60 * 60 * 1_000).toISOString(),
        organizationId: fixture.organizationId,
      });
      if (issuedInitialMaterial === undefined) {
        throw new Error("the runtime issuance service did not issue initial material");
      }
      const initialMaterial: RecoveryMaterial = {
        secret: decodeIssuedSecret(issuedInitialMaterial.materialSecret, sensitiveBuffers),
        selector: issuedInitialMaterial.materialSelector,
      };

      const initialInputs: readonly CompletionInput[] = [
        {
          attemptId: createEnrollmentAttemptId(),
          credentialSecret: createLocalSecret(sensitiveBuffers),
        },
        {
          attemptId: createEnrollmentAttemptId(),
          credentialSecret: createLocalSecret(sensitiveBuffers),
        },
      ];
      const initialGeneratedIdsA: string[] = [];
      const initialGeneratedIdsB: string[] = [];
      const initialCompletionServiceA = createInitialDeviceEnrollmentService({
        transactionRunner: createPgTransactionRunner(runtimePoolA),
        uuidFactory: trackedUuidFactory(initialGeneratedIdsA),
        verifier,
      });
      const initialCompletionServiceB = createInitialDeviceEnrollmentService({
        transactionRunner: createPgTransactionRunner(runtimePoolB),
        uuidFactory: trackedUuidFactory(initialGeneratedIdsB),
        verifier,
      });
      const initialRequests = initialInputs.map((input) => ({
        assetIdHint: parseCanonicalUuid(fixture.assetId),
        deviceCredentialSecret: input.credentialSecret.freshValue(),
        enrollmentAttemptId: input.attemptId,
        materialSelector: parseCanonicalUuid(initialMaterial.selector),
        registrationSecret: initialMaterial.secret.freshValue(),
      }));

      const initialSettled = await Promise.allSettled([
        initialCompletionServiceA.complete(initialRequests[0]!),
        initialCompletionServiceB.complete(initialRequests[1]!),
      ]);
      const initialFulfilled = initialSettled
        .map((result, index) => ({ index, result }))
        .filter(
          (
            result,
          ): result is {
            readonly index: number;
            readonly result: PromiseFulfilledResult<InitialDeviceEnrollmentResult>;
          } => result.result.status === "fulfilled",
        );
      const initialRejected = initialSettled
        .map((result, index) => ({ index, result }))
        .filter(
          (
            result,
          ): result is {
            readonly index: number;
            readonly result: PromiseRejectedResult;
          } => result.result.status === "rejected",
        );
      expect(initialFulfilled).toHaveLength(1);
      expect(initialRejected).toHaveLength(1);
      const initialWinner = initialFulfilled[0];
      const initialLoser = initialRejected[0];
      if (initialWinner === undefined || initialLoser === undefined) {
        throw new Error("the initial race did not settle exactly once per participant");
      }
      expectIdentifierOnlyResult(initialWinner.result.value);
      expectGenericEnrollmentDenial(
        initialLoser.result.reason,
        initialInputs.flatMap((input) => input.credentialSecret.markers),
      );
      const winningInitialInput = initialInputs[initialWinner.index];
      if (winningInitialInput === undefined) {
        throw new Error("the initial race winner did not retain its local input");
      }
      const losingInitialIds =
        initialWinner.index === 0 ? initialGeneratedIdsB : initialGeneratedIdsA;
      expect(losingInitialIds).toHaveLength(0);

      const initialState = await runtimePoolA.query<{
        active_bindings: string;
        active_credentials: string;
        attempts: string;
        completed_credential_id: string;
        completed_device_id: string;
        completed_enrollment_attempt_id: string;
        consumed_records: string;
        credential_issued_audits: string;
        credentials: string;
        devices: string;
        initial_completion_audits: string;
        semantic_initial_audits: string;
      }>(
        `SELECT
             attempt.resulting_device_id AS completed_device_id,
             attempt.resulting_credential_id AS completed_credential_id,
             attempt.enrollment_attempt_id AS completed_enrollment_attempt_id,
             (SELECT count(*)::text FROM remoteops.devices WHERE organization_id = $1) AS devices,
             (SELECT count(*)::text FROM remoteops.device_asset_bindings WHERE organization_id = $1 AND ended_at IS NULL) AS active_bindings,
             (SELECT count(*)::text FROM remoteops.device_credentials AS credential JOIN remoteops.devices AS device ON device.id = credential.device_id WHERE device.organization_id = $1) AS credentials,
             (SELECT count(*)::text FROM remoteops.device_credentials AS credential JOIN remoteops.devices AS device ON device.id = credential.device_id WHERE device.organization_id = $1 AND credential.state = 'active') AS active_credentials,
             (SELECT count(*)::text FROM remoteops.device_registration_records WHERE organization_id = $1 AND consumed_at IS NOT NULL) AS consumed_records,
             (SELECT count(*)::text FROM remoteops.completed_registration_attempts WHERE organization_id = $1) AS attempts,
             (SELECT count(*)::text FROM remoteops.device_lifecycle_audit_events WHERE organization_id = $1 AND event_type = 'initial-enrollment-completed') AS initial_completion_audits,
             (SELECT count(*)::text FROM remoteops.device_lifecycle_audit_events WHERE organization_id = $1 AND event_type = 'credential-issued') AS credential_issued_audits,
             (SELECT count(*)::text FROM remoteops.device_lifecycle_audit_events WHERE organization_id = $1 AND event_type IN ('initial-enrollment-completed', 'credential-issued')) AS semantic_initial_audits
           FROM remoteops.completed_registration_attempts AS attempt
           WHERE attempt.organization_id = $1`,
        [fixture.organizationId],
      );
      expect(initialState.rows).toEqual([
        {
          active_bindings: "1",
          active_credentials: "1",
          attempts: "1",
          completed_credential_id: initialWinner.result.value.credentialId,
          completed_device_id: initialWinner.result.value.deviceId,
          completed_enrollment_attempt_id: winningInitialInput.attemptId,
          consumed_records: "1",
          credential_issued_audits: "1",
          credentials: "1",
          devices: "1",
          initial_completion_audits: "1",
          semantic_initial_audits: "2",
        },
      ]);

      const retryResults = await Promise.all([
        initialCompletionServiceA.complete({
          assetIdHint: parseCanonicalUuid(fixture.assetId),
          deviceCredentialSecret: winningInitialInput.credentialSecret.freshValue(),
          enrollmentAttemptId: winningInitialInput.attemptId,
          materialSelector: parseCanonicalUuid(initialMaterial.selector),
          registrationSecret: initialMaterial.secret.freshValue(),
        }),
        initialCompletionServiceB.complete({
          assetIdHint: parseCanonicalUuid(fixture.assetId),
          deviceCredentialSecret: winningInitialInput.credentialSecret.freshValue(),
          enrollmentAttemptId: winningInitialInput.attemptId,
          materialSelector: parseCanonicalUuid(initialMaterial.selector),
          registrationSecret: initialMaterial.secret.freshValue(),
        }),
      ]);
      for (const retryResult of retryResults) {
        expectIdentifierOnlyResult(retryResult);
        expect(retryResult).toEqual(initialWinner.result.value);
      }

      const retryState = await runtimePoolA.query<{
        active_bindings: string;
        active_credentials: string;
        attempts: string;
        credential_issued_audits: string;
        credentials: string;
        devices: string;
        initial_completion_audits: string;
        recovery_confirmations: string;
        semantic_initial_record_audits: string;
      }>(
        `SELECT
             (SELECT count(*)::text FROM remoteops.devices WHERE organization_id = $1) AS devices,
             (SELECT count(*)::text FROM remoteops.device_asset_bindings WHERE organization_id = $1 AND ended_at IS NULL) AS active_bindings,
             (SELECT count(*)::text FROM remoteops.device_credentials AS credential JOIN remoteops.devices AS device ON device.id = credential.device_id WHERE device.organization_id = $1) AS credentials,
             (SELECT count(*)::text FROM remoteops.device_credentials AS credential JOIN remoteops.devices AS device ON device.id = credential.device_id WHERE device.organization_id = $1 AND credential.state = 'active') AS active_credentials,
             (SELECT count(*)::text FROM remoteops.completed_registration_attempts WHERE organization_id = $1) AS attempts,
             (SELECT count(*)::text FROM remoteops.device_lifecycle_audit_events WHERE organization_id = $1 AND event_type = 'initial-enrollment-completed') AS initial_completion_audits,
             (SELECT count(*)::text FROM remoteops.device_lifecycle_audit_events WHERE organization_id = $1 AND event_type = 'credential-issued') AS credential_issued_audits,
             (SELECT count(*)::text FROM remoteops.device_lifecycle_audit_events WHERE organization_id = $1 AND event_type = 'idempotent-recovery-confirmed') AS recovery_confirmations,
             (SELECT count(*)::text FROM remoteops.device_lifecycle_audit_events WHERE registration_record_id = (SELECT id FROM remoteops.device_registration_records WHERE material_selector = $2) AND event_type IN ('initial-enrollment-completed', 'credential-issued', 'idempotent-recovery-confirmed')) AS semantic_initial_record_audits`,
        [fixture.organizationId, initialMaterial.selector],
      );
      expect(retryState.rows).toEqual([
        {
          active_bindings: "1",
          active_credentials: "1",
          attempts: "1",
          credential_issued_audits: "1",
          credentials: "1",
          devices: "1",
          initial_completion_audits: "1",
          recovery_confirmations: "1",
          semantic_initial_record_audits: "3",
        },
      ]);

      const deviceAndBindingBeforeRecovery = await runtimePoolA.query<{
        binding_json: string;
        device_json: string;
      }>(
        `SELECT
             row_to_json(device)::text AS device_json,
             row_to_json(binding)::text AS binding_json
           FROM remoteops.devices AS device
           JOIN remoteops.device_asset_bindings AS binding
             ON binding.organization_id = device.organization_id
            AND binding.device_id = device.id
           WHERE device.organization_id = $1
             AND device.id = $2
             AND binding.ended_at IS NULL`,
        [fixture.organizationId, initialWinner.result.value.deviceId],
      );
      expect(deviceAndBindingBeforeRecovery.rows).toHaveLength(1);

      const recoveryScope = await createMembershipAuthorizationPolicy(runtimePoolA).authorize(
        { kind: "operator", userId: fixture.userId },
        "device-credential:authorize-recovery",
      );
      if (recoveryScope === undefined) {
        throw new Error("the runtime membership policy did not authorize credential recovery");
      }
      const recoveryAuthorizationService = createCredentialRecoveryAuthorizationService({
        transactionRunner: createPgTransactionRunner(runtimePoolA),
        uuidFactory: randomUUID,
        verifier,
      });
      const recoveryAuthorizationInput = {
        credentialId: initialWinner.result.value.credentialId,
        deviceId: initialWinner.result.value.deviceId,
        expiresAt: new Date(Date.now() + 60 * 60 * 1_000).toISOString(),
        organizationId: fixture.organizationId,
      };
      const authorizedRecoveryA = await recoveryAuthorizationService.authorize(
        recoveryScope,
        recoveryAuthorizationInput,
      );
      const authorizedRecoveryB = await recoveryAuthorizationService.authorize(
        recoveryScope,
        recoveryAuthorizationInput,
      );
      if (authorizedRecoveryA === undefined || authorizedRecoveryB === undefined) {
        throw new Error("the runtime recovery authorization service did not issue both materials");
      }
      expect(authorizedRecoveryA.materialSelector).not.toBe(authorizedRecoveryB.materialSelector);
      const recoveryMaterials: readonly RecoveryMaterial[] = [
        {
          secret: decodeIssuedSecret(authorizedRecoveryA.materialSecret, sensitiveBuffers),
          selector: authorizedRecoveryA.materialSelector,
        },
        {
          secret: decodeIssuedSecret(authorizedRecoveryB.materialSecret, sensitiveBuffers),
          selector: authorizedRecoveryB.materialSelector,
        },
      ];
      const replacementInputs: readonly CompletionInput[] = [
        {
          attemptId: createEnrollmentAttemptId(),
          credentialSecret: createLocalSecret(sensitiveBuffers),
        },
        {
          attemptId: createEnrollmentAttemptId(),
          credentialSecret: createLocalSecret(sensitiveBuffers),
        },
      ];
      const replacementGeneratedIdsA: string[] = [];
      const replacementGeneratedIdsB: string[] = [];
      const replacementCompletionServiceA = createInitialDeviceEnrollmentService({
        transactionRunner: createPgTransactionRunner(runtimePoolA),
        uuidFactory: trackedUuidFactory(replacementGeneratedIdsA),
        verifier,
      });
      const replacementCompletionServiceB = createInitialDeviceEnrollmentService({
        transactionRunner: createPgTransactionRunner(runtimePoolB),
        uuidFactory: trackedUuidFactory(replacementGeneratedIdsB),
        verifier,
      });
      const replacementSettled = await Promise.allSettled([
        replacementCompletionServiceA.complete({
          assetIdHint: parseCanonicalUuid(fixture.assetId),
          deviceCredentialSecret: replacementInputs[0]!.credentialSecret.freshValue(),
          enrollmentAttemptId: replacementInputs[0]!.attemptId,
          materialSelector: parseCanonicalUuid(recoveryMaterials[0]!.selector),
          registrationSecret: recoveryMaterials[0]!.secret.freshValue(),
        }),
        replacementCompletionServiceB.complete({
          assetIdHint: parseCanonicalUuid(fixture.assetId),
          deviceCredentialSecret: replacementInputs[1]!.credentialSecret.freshValue(),
          enrollmentAttemptId: replacementInputs[1]!.attemptId,
          materialSelector: parseCanonicalUuid(recoveryMaterials[1]!.selector),
          registrationSecret: recoveryMaterials[1]!.secret.freshValue(),
        }),
      ]);
      const replacementFulfilled = replacementSettled
        .map((result, index) => ({ index, result }))
        .filter(
          (
            result,
          ): result is {
            readonly index: number;
            readonly result: PromiseFulfilledResult<InitialDeviceEnrollmentResult>;
          } => result.result.status === "fulfilled",
        );
      const replacementRejected = replacementSettled
        .map((result, index) => ({ index, result }))
        .filter(
          (
            result,
          ): result is {
            readonly index: number;
            readonly result: PromiseRejectedResult;
          } => result.result.status === "rejected",
        );
      expect(replacementFulfilled).toHaveLength(1);
      expect(replacementRejected).toHaveLength(1);
      const replacementWinner = replacementFulfilled[0];
      const replacementLoser = replacementRejected[0];
      if (replacementWinner === undefined || replacementLoser === undefined) {
        throw new Error("the replacement race did not settle exactly once per participant");
      }
      expectIdentifierOnlyResult(replacementWinner.result.value);
      expect(replacementWinner.result.value.deviceId).toBe(initialWinner.result.value.deviceId);
      expect(replacementWinner.result.value.credentialId).not.toBe(
        initialWinner.result.value.credentialId,
      );
      expectGenericEnrollmentDenial(
        replacementLoser.result.reason,
        replacementInputs.flatMap((input) => input.credentialSecret.markers),
      );
      const winningReplacementInput = replacementInputs[replacementWinner.index];
      const winningRecoveryMaterial = recoveryMaterials[replacementWinner.index];
      if (winningReplacementInput === undefined || winningRecoveryMaterial === undefined) {
        throw new Error(
          "the replacement winner did not retain its recovery material and local secret",
        );
      }
      const losingReplacementIds =
        replacementWinner.index === 0 ? replacementGeneratedIdsB : replacementGeneratedIdsA;
      expect(losingReplacementIds).toHaveLength(0);

      const deviceAndBindingAfterRecovery = await runtimePoolA.query<{
        binding_json: string;
        device_json: string;
      }>(
        `SELECT
             row_to_json(device)::text AS device_json,
             row_to_json(binding)::text AS binding_json
           FROM remoteops.devices AS device
           JOIN remoteops.device_asset_bindings AS binding
             ON binding.organization_id = device.organization_id
            AND binding.device_id = device.id
           WHERE device.organization_id = $1
             AND device.id = $2
             AND binding.ended_at IS NULL`,
        [fixture.organizationId, initialWinner.result.value.deviceId],
      );
      expect(deviceAndBindingAfterRecovery.rows).toEqual(deviceAndBindingBeforeRecovery.rows);

      const finalState = await runtimePoolA.query<{
        active_bindings: string;
        active_credentials: string;
        credentials: string;
        devices: string;
        recovery_attempts: string;
        recovery_consumed_records: string;
        recovery_records: string;
        total_attempts: string;
      }>(
        `SELECT
             (SELECT count(*)::text FROM remoteops.devices WHERE organization_id = $1) AS devices,
             (SELECT count(*)::text FROM remoteops.device_asset_bindings WHERE organization_id = $1 AND ended_at IS NULL) AS active_bindings,
             (SELECT count(*)::text FROM remoteops.device_credentials AS credential JOIN remoteops.devices AS device ON device.id = credential.device_id WHERE device.organization_id = $1) AS credentials,
             (SELECT count(*)::text FROM remoteops.device_credentials AS credential JOIN remoteops.devices AS device ON device.id = credential.device_id WHERE device.organization_id = $1 AND credential.state = 'active') AS active_credentials,
             (SELECT count(*)::text FROM remoteops.device_registration_records WHERE organization_id = $1 AND operation = 'credential-recovery') AS recovery_records,
             (SELECT count(*)::text FROM remoteops.device_registration_records WHERE organization_id = $1 AND operation = 'credential-recovery' AND consumed_at IS NOT NULL) AS recovery_consumed_records,
             (SELECT count(*)::text FROM remoteops.completed_registration_attempts WHERE organization_id = $1) AS total_attempts,
             (SELECT count(*)::text FROM remoteops.completed_registration_attempts AS attempt JOIN remoteops.device_registration_records AS record ON record.id = attempt.registration_record_id WHERE attempt.organization_id = $1 AND record.operation = 'credential-recovery') AS recovery_attempts`,
        [fixture.organizationId],
      );
      expect(finalState.rows).toEqual([
        {
          active_bindings: "1",
          active_credentials: "1",
          credentials: "2",
          devices: "1",
          recovery_attempts: "1",
          recovery_consumed_records: "1",
          recovery_records: "2",
          total_attempts: "2",
        },
      ]);

      const recoveryRecordResults = await runtimePoolA.query<{
        consumed: boolean;
        enrollment_attempt_id: string | null;
        material_selector: string;
        resulting_credential_id: string | null;
        resulting_device_id: string | null;
      }>(
        `SELECT
             record.material_selector,
             record.consumed_at IS NOT NULL AS consumed,
             attempt.enrollment_attempt_id,
             attempt.resulting_device_id,
             attempt.resulting_credential_id
           FROM remoteops.device_registration_records AS record
           LEFT JOIN remoteops.completed_registration_attempts AS attempt
             ON attempt.organization_id = record.organization_id
            AND attempt.registration_record_id = record.id
           WHERE record.organization_id = $1
             AND record.material_selector = ANY($2::uuid[])
           ORDER BY record.material_selector`,
        [fixture.organizationId, recoveryMaterials.map((material) => material.selector)],
      );
      expect(recoveryRecordResults.rows).toHaveLength(2);
      const winningRecoveryRecord = recoveryRecordResults.rows.find(
        (record) => record.material_selector === winningRecoveryMaterial.selector,
      );
      const losingRecoveryRecord = recoveryRecordResults.rows.find(
        (record) => record.material_selector !== winningRecoveryMaterial.selector,
      );
      expect(winningRecoveryRecord).toEqual({
        consumed: true,
        enrollment_attempt_id: winningReplacementInput.attemptId,
        material_selector: winningRecoveryMaterial.selector,
        resulting_credential_id: replacementWinner.result.value.credentialId,
        resulting_device_id: initialWinner.result.value.deviceId,
      });
      expect(losingRecoveryRecord).toEqual({
        consumed: false,
        enrollment_attempt_id: null,
        material_selector: recoveryMaterials.find(
          (material) => material.selector !== winningRecoveryMaterial.selector,
        )?.selector,
        resulting_credential_id: null,
        resulting_device_id: null,
      });

      const predecessor = await runtimePoolA.query<{
        revoked_at: Date | null;
        revoked_by_user_id: string | null;
        secret_verifier: Buffer;
        state: string;
        verifier_key_id: string | null;
        verifier_retired_at: Date | null;
      }>(
        `SELECT
             credential.state,
             credential.revoked_at,
             credential.revoked_by_user_id,
             credential.secret_verifier,
             credential.verifier_key_id,
             credential.verifier_retired_at
           FROM remoteops.device_credentials AS credential
           WHERE credential.id = $1
             AND credential.device_id = $2`,
        [initialWinner.result.value.credentialId, initialWinner.result.value.deviceId],
      );
      const predecessorRow = predecessor.rows[0];
      if (predecessorRow === undefined) {
        throw new Error("the original credential was absent after replacement");
      }
      const winningInitialCredentialSecretForVerification =
        winningInitialInput.credentialSecret.freshValue();
      try {
        expect(predecessorRow.state).toBe("revoked");
        expect(predecessorRow.revoked_at).toBeInstanceOf(Date);
        expect(predecessorRow.revoked_by_user_id).toBe(fixture.userId);
        expect(predecessorRow.verifier_key_id).toBe(verifier.keyId);
        expect(predecessorRow.verifier_retired_at).toBeNull();
        const predecessorVerifierMatchesOriginal = verifier.verifyDeviceCredentialVerifier(
          initialWinner.result.value.credentialId,
          winningInitialCredentialSecretForVerification,
          predecessorRow.secret_verifier,
        );
        expect(predecessorVerifierMatchesOriginal).toBe(true);
        expect(predecessorRow.state === "active" && predecessorVerifierMatchesOriginal).toBe(false);
      } finally {
        disposeHighEntropySecret(winningInitialCredentialSecretForVerification);
        predecessorRow.secret_verifier.fill(0);
      }

      const successor = await runtimePoolA.query<{
        predecessor_credential_id: string | null;
        secret_verifier: Buffer;
        state: string;
        verifier_key_id: string | null;
      }>(
        `SELECT
             credential.state,
             credential.predecessor_credential_id,
             credential.secret_verifier,
             credential.verifier_key_id
           FROM remoteops.device_credentials AS credential
           WHERE credential.id = $1
             AND credential.device_id = $2`,
        [replacementWinner.result.value.credentialId, initialWinner.result.value.deviceId],
      );
      const successorRow = successor.rows[0];
      if (successorRow === undefined) {
        throw new Error("the winning replacement credential was absent");
      }
      const losingReplacementInput = replacementInputs[replacementLoser.index];
      if (losingReplacementInput === undefined) {
        throw new Error("the losing replacement input was unavailable");
      }
      const winningReplacementCredentialSecretForVerification =
        winningReplacementInput.credentialSecret.freshValue();
      const losingReplacementCredentialSecretForVerification =
        losingReplacementInput.credentialSecret.freshValue();
      try {
        expect({
          predecessor_credential_id: successorRow.predecessor_credential_id,
          state: successorRow.state,
          verifier_key_id: successorRow.verifier_key_id,
        }).toEqual({
          predecessor_credential_id: initialWinner.result.value.credentialId,
          state: "active",
          verifier_key_id: verifier.keyId,
        });
        expect(
          verifier.verifyDeviceCredentialVerifier(
            replacementWinner.result.value.credentialId,
            winningReplacementCredentialSecretForVerification,
            successorRow.secret_verifier,
          ),
        ).toBe(true);
        expect(
          verifier.verifyDeviceCredentialVerifier(
            replacementWinner.result.value.credentialId,
            losingReplacementCredentialSecretForVerification,
            successorRow.secret_verifier,
          ),
        ).toBe(false);
      } finally {
        disposeHighEntropySecret(winningReplacementCredentialSecretForVerification);
        disposeHighEntropySecret(losingReplacementCredentialSecretForVerification);
        successorRow.secret_verifier.fill(0);
      }

      const coreAuditTaxonomy = await runtimePoolA.query<{
        count: string;
        event_type: string;
      }>(
        `SELECT event_type, count(*)::text AS count
           FROM remoteops.device_lifecycle_audit_events
           WHERE organization_id = $1
             AND event_type <> 'registration-material-issued'
           GROUP BY event_type
           ORDER BY event_type`,
        [fixture.organizationId],
      );
      expect(coreAuditTaxonomy.rows).toEqual([
        { count: "1", event_type: "credential-issued" },
        { count: "2", event_type: "credential-recovery-authorized" },
        { count: "1", event_type: "credential-replaced" },
        { count: "1", event_type: "credential-revoked" },
        { count: "1", event_type: "idempotent-recovery-confirmed" },
        { count: "1", event_type: "initial-enrollment-completed" },
      ]);
      expect(coreAuditTaxonomy.rows.reduce((total, audit) => total + Number(audit.count), 0)).toBe(
        7,
      );

      const issuanceAndDenialAudits = await runtimePoolA.query<{
        denied_completion_audits: string;
        material_issuance_audits: string;
      }>(
        `SELECT
             (SELECT count(*)::text FROM remoteops.device_lifecycle_audit_events WHERE organization_id = $1 AND event_type = 'registration-material-issued') AS material_issuance_audits,
             (SELECT count(*)::text FROM remoteops.device_lifecycle_audit_events WHERE organization_id = $1 AND outcome = 'denied') AS denied_completion_audits`,
        [fixture.organizationId],
      );
      expect(issuanceAndDenialAudits.rows).toEqual([
        { denied_completion_audits: "0", material_issuance_audits: "1" },
      ]);

      const replacementAudits = await runtimePoolA.query<{
        correlation_id: string;
        event_type: string;
      }>(
        `SELECT event_type, correlation_id
           FROM remoteops.device_lifecycle_audit_events
           WHERE organization_id = $1
             AND registration_record_id = (
               SELECT id
               FROM remoteops.device_registration_records
               WHERE material_selector = $2
             )
             AND event_type IN ('credential-revoked', 'credential-replaced')
           ORDER BY event_type`,
        [fixture.organizationId, winningRecoveryMaterial.selector],
      );
      expect(replacementAudits.rows).toHaveLength(2);
      expect(replacementAudits.rows.map((audit) => audit.event_type)).toEqual([
        "credential-replaced",
        "credential-revoked",
      ]);
      expect(replacementAudits.rows[0]?.correlation_id).toBe(
        replacementAudits.rows[1]?.correlation_id,
      );

      await expectSecretsAbsentFromPersistence(runtimePoolA, fixture.organizationId, [
        ...initialMaterial.secret.markers,
        ...initialInputs.flatMap((input) => input.credentialSecret.markers),
        ...recoveryMaterials.flatMap((material) => material.secret.markers),
        ...replacementInputs.flatMap((input) => input.credentialSecret.markers),
      ]);
    } catch (error) {
      primaryFailure = safePrimaryFailure(error);
    } finally {
      for (const buffer of sensitiveBuffers) {
        try {
          buffer.fill(0);
        } catch (error) {
          teardownFailures.push(safePrimaryFailure(error));
        }
      }

      let setupConnectionBroken = false;
      try {
        await rollbackIfOpen(setupClient, setupTransactionOpen);
      } catch (error) {
        setupConnectionBroken = true;
        teardownFailures.push(safePrimaryFailure(error));
      }
      if (setupClient !== undefined) {
        try {
          if (setupConnectionBroken) {
            (setupClient as unknown as { release(error?: Error | boolean): void }).release(true);
          } else {
            setupClient.release();
          }
        } catch (error) {
          teardownFailures.push(safePrimaryFailure(error));
        }
      }

      let cleanupConnectionBroken = false;
      if (migratorPoolForTeardown !== undefined) {
        try {
          await removeLifecycleAuditEvents(migratorPoolForTeardown, "device", [
            fixture.organizationId,
          ]);
          migratorClient = await migratorPoolForTeardown.connect();
          await cleanupGeneratedRows(migratorClient, fixture);
        } catch (error) {
          cleanupConnectionBroken = true;
          teardownFailures.push(safePrimaryFailure(error));
        } finally {
          if (migratorClient !== undefined) {
            try {
              if (cleanupConnectionBroken) {
                (migratorClient as unknown as { release(error?: Error | boolean): void }).release(
                  true,
                );
              } else {
                migratorClient.release();
              }
            } catch (error) {
              teardownFailures.push(safePrimaryFailure(error));
            }
          }
        }
      } else {
        teardownFailures.push(
          new Error("migrator pool was unavailable for exact generated-row cleanup"),
        );
      }

      try {
        await expectFixtureAbsent(fixture);
      } catch (error) {
        teardownFailures.push(safePrimaryFailure(error));
      }
      for (const [pool, failure] of [
        [runtimePoolAForTeardown, "first runtime pool shutdown failed"],
        [runtimePoolBForTeardown, "second runtime pool shutdown failed"],
        [migratorPoolForTeardown, "migrator pool shutdown failed"],
      ] as const) {
        if (pool !== undefined) {
          try {
            await pool.end();
          } catch (error) {
            teardownFailures.push(new Error(failure, { cause: error }));
          }
        }
      }
    }

    if (primaryFailure !== undefined && teardownFailures.length > 0) {
      throw new AggregateError(
        [primaryFailure, ...teardownFailures],
        "privileged device-registration race behavior and cleanup failed",
      );
    }
    if (primaryFailure !== undefined) {
      throw primaryFailure;
    }
    const [onlyTeardownFailure] = teardownFailures;
    if (onlyTeardownFailure !== undefined && teardownFailures.length === 1) {
      throw onlyTeardownFailure;
    }
    if (teardownFailures.length > 1) {
      throw new AggregateError(
        teardownFailures,
        "privileged device-registration race cleanup failed",
      );
    }
  }, 60_000);
});
