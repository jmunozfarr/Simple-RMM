import { randomUUID } from "node:crypto";

import { type PoolClient } from "pg";

import { describe, expect, it } from "vitest";

import { type SqlQueryable } from "../../../src/database/sql-queryable.js";

import {
  createCredentialRecoveryAuthorizationService,
  createInitialDeviceEnrollmentService,
  type TransactionRunner,
} from "../../../src/device-registration/service.js";

import {
  disposeHighEntropySecret,
  parseCanonicalUuid,
  parseEnrollmentAttemptId,
} from "../../../src/device-registration/validation.js";

import { createDeviceRegistrationVerifier } from "../../../src/device-registration/verifier.js";

import { type AuthorizationScope } from "../../../src/tenant-authorization/policy.js";

import * as deviceRegistrationService from "../../../src/device-registration/service.js";

import {
  beginRollbackTestTransaction,
  createFixture,
  createSavepointTransactionRunner,
  expectFixtureAbsent,
  expectGenericEnrollmentDenial,
  parseTrackedHighEntropySecret,
  seedFixture,
  trackedBufferAlloc,
  trackedBufferFrom,
  type RollbackTestTransaction,
  useRuntimePool,
} from "./support.js";

describe("device credential recovery completion runtime-role flow", () => {
  const getPool = useRuntimePool();

  it("supplemental acceptance coverage denies credential-recovery material with a wrong optional asset hint before allocating state", async () => {
    const testPool = getPool();

    const fixture = createFixture();
    const targetDeviceId = randomUUID();
    const targetBindingId = randomUUID();
    const predecessorCredentialId = randomUUID();
    const registrationSecretBytes = trackedBufferFrom(
      "registration-secret-marker-recovery-gate-00001",
    );
    const predecessorCredentialSecretBytes = trackedBufferFrom(
      "predecessor-credential-secret-marker-recovery-01",
    );
    const newCredentialSecretBytes = trackedBufferFrom(
      "new-credential-secret-marker-recovery-gate-01",
    );
    const registrationSecret = parseTrackedHighEntropySecret(registrationSecretBytes);
    const predecessorCredentialSecret = parseTrackedHighEntropySecret(
      predecessorCredentialSecretBytes,
    );
    const newCredentialSecret = parseTrackedHighEntropySecret(newCredentialSecretBytes);
    const verifier = createDeviceRegistrationVerifier(trackedBufferAlloc(32, 71));
    const predecessorCredentialVerifier = verifier.createDeviceCredentialVerifier(
      predecessorCredentialId,
      predecessorCredentialSecret,
    );
    const materialVerifier = verifier.createRegistrationMaterialVerifier(
      fixture.selector,
      registrationSecret,
    );
    let uuidCallCount = 0;
    let client: PoolClient | undefined;
    let transaction: RollbackTestTransaction | undefined;

    try {
      transaction = await beginRollbackTestTransaction(testPool);
      client = transaction.client;
      await seedFixture(client, fixture);
      await client.query(
        "INSERT INTO remoteops.devices (id, organization_id, state) VALUES ($1, $2, 'active')",
        [targetDeviceId, fixture.organizationId],
      );
      await client.query(
        `INSERT INTO remoteops.device_asset_bindings (id, organization_id, device_id, asset_id)
         VALUES ($1, $2, $3, $4)`,
        [targetBindingId, fixture.organizationId, targetDeviceId, fixture.assetId],
      );
      await client.query(
        `INSERT INTO remoteops.device_credentials (
           id,
           device_id,
           secret_verifier,
           verifier_key_id,
           state,
           predecessor_credential_id
         )
         VALUES ($1, $2, $3, $4, 'active', NULL)`,
        [predecessorCredentialId, targetDeviceId, predecessorCredentialVerifier, verifier.keyId],
      );
      await client.query(
        `INSERT INTO remoteops.device_registration_records (
           id,
           organization_id,
           intended_asset_id,
           operation,
           target_device_id,
           predecessor_credential_id,
           material_selector,
           material_verifier,
           verifier_key_id,
           issuing_user_id,
           expires_at
         )
         VALUES ($1, $2, $3, 'credential-recovery', $4, $5, $6, $7, $8, $9, clock_timestamp() + INTERVAL '1 hour')`,
        [
          fixture.recordId,
          fixture.organizationId,
          fixture.assetId,
          targetDeviceId,
          predecessorCredentialId,
          fixture.selector,
          materialVerifier,
          verifier.keyId,
          fixture.userId,
        ],
      );
      const transactionRunner = createSavepointTransactionRunner(client);
      const service = createInitialDeviceEnrollmentService({
        transactionRunner,
        uuidFactory: () => {
          uuidCallCount += 1;
          return randomUUID();
        },
        verifier,
      });

      await expectGenericEnrollmentDenial(
        service.complete({
          assetIdHint: parseCanonicalUuid(randomUUID()),
          deviceCredentialSecret: newCredentialSecret,
          enrollmentAttemptId: parseEnrollmentAttemptId("credential-recovery-attempt"),
          materialSelector: parseCanonicalUuid(fixture.selector),
          registrationSecret,
        }),
        [registrationSecretBytes, predecessorCredentialSecretBytes, newCredentialSecretBytes],
      );

      expect(uuidCallCount).toBe(0);
      expect(transactionRunner.activeSavepointCount()).toBe(0);
      const persisted = await client.query<{
        attempts: string;
        audits: string;
        binding_asset_ids: string[];
        binding_ids: string[];
        bindings: string;
        credential_ids: string[];
        credential_issued_audits: string;
        credential_verifier_key_ids: string[];
        credential_verifier_lengths: number[];
        credentials: string;
        device_ids: string[];
        devices: string;
        event_types: string[];
        initial_enrollment_completed_audits: string;
        record_is_unconsumed: boolean;
      }>(
        `SELECT
           (SELECT consumed_at IS NULL FROM remoteops.device_registration_records WHERE id = $1) AS record_is_unconsumed,
           (SELECT count(*)::text FROM remoteops.devices WHERE organization_id = $2) AS devices,
           (SELECT count(*)::text FROM remoteops.device_asset_bindings WHERE organization_id = $2) AS bindings,
           (SELECT count(*)::text FROM remoteops.device_credentials AS credential JOIN remoteops.devices AS device ON device.id = credential.device_id WHERE device.organization_id = $2) AS credentials,
           (SELECT count(*)::text FROM remoteops.completed_registration_attempts WHERE registration_record_id = $1) AS attempts,
           (SELECT count(*)::text FROM remoteops.device_lifecycle_audit_events WHERE registration_record_id = $1) AS audits,
           (SELECT count(*)::text FROM remoteops.device_lifecycle_audit_events WHERE registration_record_id = $1 AND event_type = 'initial-enrollment-completed') AS initial_enrollment_completed_audits,
           (SELECT count(*)::text FROM remoteops.device_lifecycle_audit_events WHERE registration_record_id = $1 AND event_type = 'credential-issued') AS credential_issued_audits,
           ARRAY(SELECT id::text FROM remoteops.devices WHERE organization_id = $2 ORDER BY id) AS device_ids,
           ARRAY(SELECT id::text FROM remoteops.device_asset_bindings WHERE organization_id = $2 ORDER BY id) AS binding_ids,
           ARRAY(SELECT asset_id::text FROM remoteops.device_asset_bindings WHERE organization_id = $2 ORDER BY id) AS binding_asset_ids,
           ARRAY(SELECT credential.id::text FROM remoteops.device_credentials AS credential JOIN remoteops.devices AS device ON device.id = credential.device_id WHERE device.organization_id = $2 ORDER BY credential.id) AS credential_ids,
           ARRAY(SELECT credential.verifier_key_id FROM remoteops.device_credentials AS credential JOIN remoteops.devices AS device ON device.id = credential.device_id WHERE device.organization_id = $2 ORDER BY credential.id) AS credential_verifier_key_ids,
           ARRAY(SELECT octet_length(credential.secret_verifier) FROM remoteops.device_credentials AS credential JOIN remoteops.devices AS device ON device.id = credential.device_id WHERE device.organization_id = $2 ORDER BY credential.id) AS credential_verifier_lengths,
           ARRAY(SELECT event_type FROM remoteops.device_lifecycle_audit_events WHERE registration_record_id = $1 ORDER BY event_type) AS event_types`,
        [fixture.recordId, fixture.organizationId],
      );
      expect(persisted.rows[0]).toEqual({
        attempts: "0",
        audits: "0",
        binding_asset_ids: [fixture.assetId],
        binding_ids: [targetBindingId],
        bindings: "1",
        credential_ids: [predecessorCredentialId],
        credential_issued_audits: "0",
        credential_verifier_key_ids: ["v1"],
        credential_verifier_lengths: [32],
        credentials: "1",
        device_ids: [targetDeviceId],
        devices: "1",
        event_types: [],
        initial_enrollment_completed_audits: "0",
        record_is_unconsumed: true,
      });
    } finally {
      predecessorCredentialVerifier.fill(0);
      materialVerifier.fill(0);
      await transaction?.rollbackAndRelease();
      await expectFixtureAbsent(fixture, {
        bindingIds: [targetBindingId],
        credentialIds: [predecessorCredentialId],
        deviceIds: [targetDeviceId],
      });
    }
  });

  it("completes first-use recovery by atomically replacing the exact predecessor without changing its device or binding", async () => {
    const testPool = getPool();

    const fixture = createFixture();
    const authorizationAuditEventId = randomUUID();
    const authorizationCorrelationId = randomUUID();
    const bindingId = randomUUID();
    const completedAttemptId = randomUUID();
    const completionCorrelationId = randomUUID();
    const predecessorCredentialId = randomUUID();
    const predecessorCredentialSecretBytes = trackedBufferFrom(
      "credential-secret-marker-recovery-predecessor-00001",
    );

    const recoveryRecordId = randomUUID();
    const recoveryMaterialSelector = randomUUID();
    const replacementAuditEventId = randomUUID();
    const revocationAuditEventId = randomUUID();
    const successorCredentialId = randomUUID();
    const successorCredentialSecretBytes = trackedBufferFrom(
      "credential-secret-marker-recovery-successor-000001",
    );
    const differentSuccessorCredentialSecretBytes = trackedBufferFrom(
      "credential-secret-marker-recovery-successor-different-0001",
    );
    const wrongRecoveryMaterialSecretBytes = trackedBufferFrom(
      "recovery-material-secret-marker-recovery-wrong-0000001",
    );
    const deviceId = randomUUID();
    const enrollmentAttemptId = parseEnrollmentAttemptId("recovery-completion-attempt-0001");
    const differentEnrollmentAttemptId = parseEnrollmentAttemptId(
      "recovery-completion-attempt-different-0001",
    );
    const sameOrganizationWrongAssetId = randomUUID();
    const recoveryConfirmationAuditEventId = randomUUID();
    const recoveryConfirmationCorrelationId = randomUUID();
    const pepper = trackedBufferAlloc(32, 115);
    const verifier = createDeviceRegistrationVerifier(pepper);
    const predecessorVerifier = (() => {
      const predecessorCredentialSecretForSeed = parseTrackedHighEntropySecret(
        predecessorCredentialSecretBytes,
      );
      try {
        return verifier.createDeviceCredentialVerifier(
          predecessorCredentialId,
          predecessorCredentialSecretForSeed,
        );
      } finally {
        disposeHighEntropySecret(predecessorCredentialSecretForSeed);
      }
    })();
    const expiresAt = new Date(Date.now() + 60 * 60 * 1_000).toISOString();
    const generatedIds = [
      recoveryRecordId,
      recoveryMaterialSelector,
      authorizationAuditEventId,
      authorizationCorrelationId,
      successorCredentialId,
      completedAttemptId,
      completionCorrelationId,
      revocationAuditEventId,
      replacementAuditEventId,
      recoveryConfirmationAuditEventId,
      recoveryConfirmationCorrelationId,
    ];
    let client: PoolClient | undefined;
    let transaction: RollbackTestTransaction | undefined;
    let transactionRunner: ReturnType<typeof createSavepointTransactionRunner> | undefined;
    let returnedRecoveryMaterialSecretBytes: Buffer | undefined;
    let successorVerifier: Buffer | undefined;

    try {
      transaction = await beginRollbackTestTransaction(testPool);
      client = transaction.client;
      await seedFixture(client, fixture);
      await client.query(
        `INSERT INTO remoteops.assets (id, organization_id, display_name, is_active)
         VALUES ($1, $2, 'Device recovery completion same-organization wrong asset', true)`,
        [sameOrganizationWrongAssetId, fixture.organizationId],
      );
      await client.query(
        "INSERT INTO remoteops.devices (id, organization_id, state) VALUES ($1, $2, 'active')",
        [deviceId, fixture.organizationId],
      );
      await client.query(
        `INSERT INTO remoteops.device_asset_bindings (id, organization_id, device_id, asset_id)
         VALUES ($1, $2, $3, $4)`,
        [bindingId, fixture.organizationId, deviceId, fixture.assetId],
      );
      await client.query(
        `INSERT INTO remoteops.device_credentials (
           id,
           device_id,
           secret_verifier,
           verifier_key_id,
           state,
           predecessor_credential_id
         )
         VALUES ($1, $2, $3, $4, 'active', NULL)`,
        [predecessorCredentialId, deviceId, predecessorVerifier, verifier.keyId],
      );
      const deviceAndBindingBefore = await client.query<{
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
           AND device.id = $2`,
        [fixture.organizationId, deviceId],
      );
      expect(deviceAndBindingBefore.rows).toHaveLength(1);

      transactionRunner = createSavepointTransactionRunner(client);
      const recoveryAuthorizationService = createCredentialRecoveryAuthorizationService({
        transactionRunner,
        uuidFactory: () => {
          const generatedId = generatedIds.shift();
          if (generatedId === undefined) {
            throw new Error("the recovery completion UUID sequence was exhausted");
          }
          return generatedId;
        },
        verifier,
      });
      const issuedRecoveryMaterial = await recoveryAuthorizationService.authorize(
        {
          allowedRoles: ["administrator"],
          principalId: fixture.userId,
        } as unknown as AuthorizationScope,
        {
          credentialId: predecessorCredentialId,
          deviceId,
          expiresAt,
          organizationId: fixture.organizationId,
        },
      );
      if (issuedRecoveryMaterial === undefined) {
        throw new Error("the exact active predecessor was not authorized for recovery");
      }
      expect(Object.keys(issuedRecoveryMaterial).sort()).toEqual([
        "materialSecret",
        "materialSelector",
      ]);
      expect(issuedRecoveryMaterial.materialSelector).toBe(recoveryMaterialSelector);
      returnedRecoveryMaterialSecretBytes = trackedBufferFrom(
        issuedRecoveryMaterial.materialSecret,
        "base64url",
      );
      expect(returnedRecoveryMaterialSecretBytes).toHaveLength(32);
      const freshReturnedRecoveryMaterialSecret = () => {
        if (returnedRecoveryMaterialSecretBytes === undefined) {
          throw new Error("the recovery authorization did not return material bytes");
        }
        return parseTrackedHighEntropySecret(returnedRecoveryMaterialSecretBytes);
      };

      const issuedRecord = await client.query<{
        id: string;
        material_verifier: Buffer;
        operation: string;
        predecessor_credential_id: string | null;
        target_device_id: string | null;
      }>(
        `SELECT
           record.id,
           record.operation,
           record.target_device_id,
           record.predecessor_credential_id,
           record.material_verifier
         FROM remoteops.device_registration_records AS record
         WHERE record.material_selector = $1`,
        [recoveryMaterialSelector],
      );
      const record = issuedRecord.rows[0];
      if (record === undefined) {
        throw new Error("the recovery authorization did not persist its record");
      }
      const issuedMaterialVerifier = trackedBufferFrom(record.material_verifier);
      const returnedRecoveryMaterialSecretForVerification = freshReturnedRecoveryMaterialSecret();
      try {
        expect(
          verifier.verifyRegistrationMaterialVerifier(
            issuedRecoveryMaterial.materialSelector,
            returnedRecoveryMaterialSecretForVerification,
            issuedMaterialVerifier,
          ),
        ).toBe(true);
      } finally {
        disposeHighEntropySecret(returnedRecoveryMaterialSecretForVerification);
        issuedMaterialVerifier.fill(0);
        record.material_verifier.fill(0);
      }
      expect({
        id: record.id,
        operation: record.operation,
        predecessor_credential_id: record.predecessor_credential_id,
        target_device_id: record.target_device_id,
      }).toEqual({
        id: recoveryRecordId,
        operation: "credential-recovery",
        predecessor_credential_id: predecessorCredentialId,
        target_device_id: deviceId,
      });

      const completionService = createInitialDeviceEnrollmentService({
        transactionRunner,
        uuidFactory: () => {
          const generatedId = generatedIds.shift();
          if (generatedId === undefined) {
            throw new Error("the replacement completion UUID sequence was exhausted");
          }
          return generatedId;
        },
        verifier,
      });
      const result = await completionService.complete({
        assetIdHint: parseCanonicalUuid(fixture.assetId),
        deviceCredentialSecret: parseTrackedHighEntropySecret(successorCredentialSecretBytes),
        enrollmentAttemptId,
        materialSelector: parseCanonicalUuid(issuedRecoveryMaterial.materialSelector),
        registrationSecret: freshReturnedRecoveryMaterialSecret(),
      });

      expect(Object.keys(result).sort()).toEqual(["credentialId", "deviceId"]);
      expect(result).toEqual({ credentialId: successorCredentialId, deviceId });
      expect(result.credentialId).not.toBe(predecessorCredentialId);
      const resultContainsSyntheticSecretMarker = [
        predecessorCredentialSecretBytes,
        successorCredentialSecretBytes,
      ].some((marker) => JSON.stringify(result).includes(marker.toString("utf8")));
      expect(resultContainsSyntheticSecretMarker).toBe(false);
      expect(generatedIds).toHaveLength(2);
      expect(transactionRunner.activeSavepointCount()).toBe(0);
      await client.query("SET CONSTRAINTS ALL IMMEDIATE");

      const completionState = await client.query<{
        active_bindings: string;
        active_credentials: string;
        completed_attempt_id: string;
        credentials: string;
        devices: string;
        enrollment_attempt_id: string;
        recovery_window_seconds: string;
        record_is_consumed: boolean;
        resulting_credential_id: string;
        resulting_device_id: string;
      }>(
        `SELECT
           record.consumed_at IS NOT NULL AS record_is_consumed,
           attempt.id AS completed_attempt_id,
           attempt.enrollment_attempt_id,
           attempt.resulting_device_id,
           attempt.resulting_credential_id,
           extract(epoch FROM (attempt.recovery_expires_at - attempt.completed_at))::text AS recovery_window_seconds,
           (SELECT count(*)::text FROM remoteops.devices WHERE organization_id = $2) AS devices,
           (SELECT count(*)::text FROM remoteops.device_asset_bindings WHERE device_id = $3 AND ended_at IS NULL) AS active_bindings,
           (SELECT count(*)::text FROM remoteops.device_credentials WHERE device_id = $3) AS credentials,
           (SELECT count(*)::text FROM remoteops.device_credentials WHERE device_id = $3 AND state = 'active') AS active_credentials
         FROM remoteops.device_registration_records AS record
         JOIN remoteops.completed_registration_attempts AS attempt
           ON attempt.organization_id = record.organization_id
          AND attempt.registration_record_id = record.id
         WHERE record.id = $1`,
        [recoveryRecordId, fixture.organizationId, deviceId],
      );
      expect(completionState.rows).toEqual([
        {
          active_bindings: "1",
          active_credentials: "1",
          completed_attempt_id: completedAttemptId,
          credentials: "2",
          devices: "1",
          enrollment_attempt_id: enrollmentAttemptId,
          recovery_window_seconds: "604800.000000",
          record_is_consumed: true,
          resulting_credential_id: successorCredentialId,
          resulting_device_id: deviceId,
        },
      ]);

      const predecessor = await client.query<{
        predecessor_credential_id: string | null;
        revoked_at: Date | null;
        revoked_by_user_id: string | null;
        secret_verifier_is_original: boolean;
        state: string;
        verifier_key_id: string | null;
        verifier_retired_at: Date | null;
      }>(
        `SELECT
           credential.state,
           credential.revoked_at,
           credential.revoked_by_user_id,
           credential.predecessor_credential_id,
           credential.secret_verifier = $3::bytea AS secret_verifier_is_original,
           credential.verifier_key_id,
           credential.verifier_retired_at
         FROM remoteops.device_credentials AS credential
         WHERE credential.id = $1
           AND credential.device_id = $2`,
        [predecessorCredentialId, deviceId, predecessorVerifier],
      );
      expect(predecessor.rows[0]).toMatchObject({
        predecessor_credential_id: null,
        revoked_by_user_id: fixture.userId,
        secret_verifier_is_original: true,
        state: "revoked",
        verifier_key_id: verifier.keyId,
        verifier_retired_at: null,
      });
      expect(predecessor.rows[0]?.revoked_at).toBeInstanceOf(Date);

      const successor = await client.query<{
        device_id: string;
        predecessor_credential_id: string | null;
        revoked_at: Date | null;
        revoked_by_user_id: string | null;
        secret_verifier: Buffer;
        state: string;
        verifier_key_id: string | null;
        verifier_retired_at: Date | null;
      }>(
        `SELECT
           credential.device_id,
           credential.state,
           credential.predecessor_credential_id,
           credential.secret_verifier,
           credential.verifier_key_id,
           credential.revoked_at,
           credential.revoked_by_user_id,
           credential.verifier_retired_at
         FROM remoteops.device_credentials AS credential
         WHERE credential.id = $1`,
        [successorCredentialId],
      );
      const successorRow = successor.rows[0];
      if (successorRow === undefined) {
        throw new Error("the recovery completion did not create its successor credential");
      }
      successorVerifier = trackedBufferFrom(successorRow.secret_verifier);
      const successorCredentialSecretForVerification = parseTrackedHighEntropySecret(
        successorCredentialSecretBytes,
      );
      try {
        expect(
          verifier.verifyDeviceCredentialVerifier(
            successorCredentialId,
            successorCredentialSecretForVerification,
            successorVerifier,
          ),
        ).toBe(true);
        expect(successorVerifier.equals(successorCredentialSecretBytes)).toBe(false);
      } finally {
        disposeHighEntropySecret(successorCredentialSecretForVerification);
        successorRow.secret_verifier.fill(0);
      }
      expect({
        device_id: successorRow.device_id,
        predecessor_credential_id: successorRow.predecessor_credential_id,
        revoked_at: successorRow.revoked_at,
        revoked_by_user_id: successorRow.revoked_by_user_id,
        state: successorRow.state,
        verifier_key_id: successorRow.verifier_key_id,
        verifier_retired_at: successorRow.verifier_retired_at,
      }).toEqual({
        device_id: deviceId,
        predecessor_credential_id: predecessorCredentialId,
        revoked_at: null,
        revoked_by_user_id: null,
        state: "active",
        verifier_key_id: verifier.keyId,
        verifier_retired_at: null,
      });

      const recoveredResult = await completionService.complete({
        assetIdHint: parseCanonicalUuid(fixture.assetId),
        deviceCredentialSecret: parseTrackedHighEntropySecret(successorCredentialSecretBytes),
        enrollmentAttemptId,
        materialSelector: parseCanonicalUuid(issuedRecoveryMaterial.materialSelector),
        registrationSecret: freshReturnedRecoveryMaterialSecret(),
      });
      expect(recoveredResult).toEqual({ credentialId: successorCredentialId, deviceId });
      expect(generatedIds).toHaveLength(0);

      const recoveredAgainResult = await completionService.complete({
        assetIdHint: parseCanonicalUuid(fixture.assetId),
        deviceCredentialSecret: parseTrackedHighEntropySecret(successorCredentialSecretBytes),
        enrollmentAttemptId,
        materialSelector: parseCanonicalUuid(issuedRecoveryMaterial.materialSelector),
        registrationSecret: freshReturnedRecoveryMaterialSecret(),
      });
      expect(recoveredAgainResult).toEqual({ credentialId: successorCredentialId, deviceId });
      expect(generatedIds).toHaveLength(0);

      for (const mismatch of [
        {
          assetIdHint: parseCanonicalUuid(fixture.assetId),
          deviceCredentialSecretBytes: successorCredentialSecretBytes,
          enrollmentAttemptId: differentEnrollmentAttemptId,
          registrationSecretBytes: returnedRecoveryMaterialSecretBytes,
        },
        {
          assetIdHint: parseCanonicalUuid(fixture.assetId),
          deviceCredentialSecretBytes: differentSuccessorCredentialSecretBytes,
          enrollmentAttemptId,
          registrationSecretBytes: returnedRecoveryMaterialSecretBytes,
        },
        {
          assetIdHint: parseCanonicalUuid(fixture.assetId),
          deviceCredentialSecretBytes: predecessorCredentialSecretBytes,
          enrollmentAttemptId,
          registrationSecretBytes: returnedRecoveryMaterialSecretBytes,
        },
        {
          assetIdHint: parseCanonicalUuid(sameOrganizationWrongAssetId),
          deviceCredentialSecretBytes: successorCredentialSecretBytes,
          enrollmentAttemptId,
          registrationSecretBytes: returnedRecoveryMaterialSecretBytes,
        },
        {
          assetIdHint: parseCanonicalUuid(fixture.assetId),
          deviceCredentialSecretBytes: successorCredentialSecretBytes,
          enrollmentAttemptId,
          registrationSecretBytes: wrongRecoveryMaterialSecretBytes,
        },
      ]) {
        if (mismatch.registrationSecretBytes === undefined) {
          throw new Error("the recovery authorization did not return material bytes");
        }
        await expectGenericEnrollmentDenial(
          completionService.complete({
            assetIdHint: mismatch.assetIdHint,
            deviceCredentialSecret: parseTrackedHighEntropySecret(
              mismatch.deviceCredentialSecretBytes,
            ),
            enrollmentAttemptId: mismatch.enrollmentAttemptId,
            materialSelector: parseCanonicalUuid(issuedRecoveryMaterial.materialSelector),
            registrationSecret: parseTrackedHighEntropySecret(mismatch.registrationSecretBytes),
          }),
          [
            predecessorCredentialSecretBytes,
            successorCredentialSecretBytes,
            differentSuccessorCredentialSecretBytes,
            wrongRecoveryMaterialSecretBytes,
            ...(returnedRecoveryMaterialSecretBytes === undefined
              ? []
              : [returnedRecoveryMaterialSecretBytes]),
          ],
        );
        expect(generatedIds).toHaveLength(0);
        expect(transactionRunner.activeSavepointCount()).toBe(0);
      }

      const deviceAndBindingAfter = await client.query<{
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
           AND device.id = $2`,
        [fixture.organizationId, deviceId],
      );
      expect(deviceAndBindingAfter.rows).toEqual(deviceAndBindingBefore.rows);

      const finalLifecycle = await client.query<{
        active_bindings: string;
        active_credentials: string;
        attempts: string;
        credentials: string;
        devices: string;
        predecessor_state: string;
        record_is_consumed: boolean;
        successor_state: string;
      }>(
        `SELECT
           record.consumed_at IS NOT NULL AS record_is_consumed,
           predecessor.state AS predecessor_state,
           successor.state AS successor_state,
           (SELECT count(*)::text FROM remoteops.devices WHERE organization_id = $2) AS devices,
           (SELECT count(*)::text FROM remoteops.device_asset_bindings WHERE device_id = $3 AND ended_at IS NULL) AS active_bindings,
           (SELECT count(*)::text FROM remoteops.device_credentials WHERE device_id = $3) AS credentials,
           (SELECT count(*)::text FROM remoteops.device_credentials WHERE device_id = $3 AND state = 'active') AS active_credentials,
           (SELECT count(*)::text FROM remoteops.completed_registration_attempts WHERE registration_record_id = record.id) AS attempts
         FROM remoteops.device_registration_records AS record
         JOIN remoteops.completed_registration_attempts AS attempt
           ON attempt.organization_id = record.organization_id
          AND attempt.registration_record_id = record.id
         JOIN remoteops.device_credentials AS predecessor
           ON predecessor.id = $4
          AND predecessor.device_id = attempt.resulting_device_id
         JOIN remoteops.device_credentials AS successor
           ON successor.id = attempt.resulting_credential_id
          AND successor.device_id = attempt.resulting_device_id
         WHERE record.id = $1`,
        [recoveryRecordId, fixture.organizationId, deviceId, predecessorCredentialId],
      );
      expect(finalLifecycle.rows).toEqual([
        {
          active_bindings: "1",
          active_credentials: "1",
          attempts: "1",
          credentials: "2",
          devices: "1",
          predecessor_state: "revoked",
          record_is_consumed: true,
          successor_state: "active",
        },
      ]);

      const audits = await client.query<{
        actor_kind: string;
        actor_user_id: string | null;
        audit_json: string;
        completed_registration_attempt_id: string | null;
        correlation_id: string;
        credential_id: string | null;
        device_id: string | null;
        event_type: string;
        id: string;
        organization_id: string;
        outcome: string;
        reason_code: string;
        registration_record_id: string | null;
      }>(
        `SELECT
           audit.id,
           audit.organization_id,
           audit.actor_kind,
           audit.actor_user_id,
           audit.event_type,
           audit.outcome,
           audit.reason_code,
           audit.registration_record_id,
           audit.device_id,
           audit.credential_id,
           audit.completed_registration_attempt_id,
           audit.correlation_id,
           row_to_json(audit)::text AS audit_json
         FROM remoteops.device_lifecycle_audit_events AS audit
         WHERE audit.registration_record_id = $1
         ORDER BY CASE audit.event_type
           WHEN 'credential-recovery-authorized' THEN 1
           WHEN 'credential-revoked' THEN 2
           WHEN 'credential-replaced' THEN 3
           WHEN 'idempotent-recovery-confirmed' THEN 4
         END`,
        [recoveryRecordId],
      );
      expect(audits.rows.map((audit) => audit.event_type)).toEqual([
        "credential-recovery-authorized",
        "credential-revoked",
        "credential-replaced",
        "idempotent-recovery-confirmed",
      ]);
      expect(audits.rows).toEqual([
        {
          actor_kind: "trusted-user",
          actor_user_id: fixture.userId,
          audit_json: audits.rows[0]?.audit_json,
          completed_registration_attempt_id: null,
          correlation_id: authorizationCorrelationId,
          credential_id: predecessorCredentialId,
          device_id: deviceId,
          event_type: "credential-recovery-authorized",
          id: authorizationAuditEventId,
          organization_id: fixture.organizationId,
          outcome: "succeeded",
          reason_code: "none",
          registration_record_id: recoveryRecordId,
        },
        {
          actor_kind: "trusted-user",
          actor_user_id: fixture.userId,
          audit_json: audits.rows[1]?.audit_json,
          completed_registration_attempt_id: null,
          correlation_id: completionCorrelationId,
          credential_id: predecessorCredentialId,
          device_id: deviceId,
          event_type: "credential-revoked",
          id: revocationAuditEventId,
          organization_id: fixture.organizationId,
          outcome: "succeeded",
          reason_code: "none",
          registration_record_id: recoveryRecordId,
        },
        {
          actor_kind: "device",
          actor_user_id: null,
          audit_json: audits.rows[2]?.audit_json,
          completed_registration_attempt_id: null,
          correlation_id: completionCorrelationId,
          credential_id: successorCredentialId,
          device_id: deviceId,
          event_type: "credential-replaced",
          id: replacementAuditEventId,
          organization_id: fixture.organizationId,
          outcome: "succeeded",
          reason_code: "none",
          registration_record_id: recoveryRecordId,
        },
        {
          actor_kind: "device",
          actor_user_id: null,
          audit_json: audits.rows[3]?.audit_json,
          completed_registration_attempt_id: completedAttemptId,
          correlation_id: recoveryConfirmationCorrelationId,
          credential_id: successorCredentialId,
          device_id: deviceId,
          event_type: "idempotent-recovery-confirmed",
          id: recoveryConfirmationAuditEventId,
          organization_id: fixture.organizationId,
          outcome: "succeeded",
          reason_code: "none",
          registration_record_id: recoveryRecordId,
        },
      ]);

      const persistedTextSurfaces = await client.query<{
        attempt_json: string;
        audits_json: string;
        predecessor_json: string;
        record_json: string;
        successor_json: string;
      }>(
        `SELECT
           (SELECT row_to_json(record)::text FROM remoteops.device_registration_records AS record WHERE record.id = $1) AS record_json,
           (SELECT row_to_json(attempt)::text FROM remoteops.completed_registration_attempts AS attempt WHERE attempt.registration_record_id = $1) AS attempt_json,
           (SELECT row_to_json(credential)::text FROM remoteops.device_credentials AS credential WHERE credential.id = $2) AS predecessor_json,
           (SELECT row_to_json(credential)::text FROM remoteops.device_credentials AS credential WHERE credential.id = $3) AS successor_json,
           (SELECT jsonb_agg(to_jsonb(audit) ORDER BY audit.id)::text FROM remoteops.device_lifecycle_audit_events AS audit WHERE audit.registration_record_id = $1) AS audits_json`,
        [recoveryRecordId, predecessorCredentialId, successorCredentialId],
      );
      const persistedSecretMarkers = [
        predecessorCredentialSecretBytes,
        successorCredentialSecretBytes,
        differentSuccessorCredentialSecretBytes,
        wrongRecoveryMaterialSecretBytes,
        ...(returnedRecoveryMaterialSecretBytes === undefined
          ? []
          : [returnedRecoveryMaterialSecretBytes]),
      ];
      const persistedTextSurfaceContainsSecretMarker = Object.values(
        persistedTextSurfaces.rows[0] ?? {},
      ).some((surface) =>
        persistedSecretMarkers.some((marker) => surface.includes(marker.toString("utf8"))),
      );
      expect(persistedTextSurfaceContainsSecretMarker).toBe(false);
    } finally {
      successorVerifier?.fill(0);
      predecessorVerifier.fill(0);
      predecessorCredentialSecretBytes.fill(0);
      returnedRecoveryMaterialSecretBytes?.fill(0);
      successorCredentialSecretBytes.fill(0);
      differentSuccessorCredentialSecretBytes.fill(0);
      wrongRecoveryMaterialSecretBytes.fill(0);
      pepper.fill(0);
      await transaction?.rollbackAndRelease();
      await expectFixtureAbsent(fixture, {
        additionalAssetIds: [sameOrganizationWrongAssetId],
        bindingIds: [bindingId],
        credentialIds: [predecessorCredentialId, successorCredentialId],
        deviceIds: [deviceId],
        registrationRecordIds: [recoveryRecordId],
      });
    }
  });

  it("supplemental runtime coverage denies a recovery completion after trusted revocation without reactivating its predecessor", async () => {
    const testPool = getPool();

    const fixture = createFixture();
    const authorizationAuditEventId = randomUUID();
    const authorizationCorrelationId = randomUUID();
    const bindingId = randomUUID();
    const deviceId = randomUUID();
    const predecessorCredentialId = randomUUID();
    const recoveryRecordId = randomUUID();
    const recoveryMaterialSelector = randomUUID();
    const revocationAuditEventId = randomUUID();
    const revocationCorrelationId = randomUUID();
    const predecessorVerifier = trackedBufferAlloc(32, 116);
    const recoveryMaterialSecretBytes = trackedBufferFrom(
      "recovery-material-secret-marker-stale-predecessor-00001",
    );
    const recoveryMaterialSecret = parseTrackedHighEntropySecret(recoveryMaterialSecretBytes);
    const successorCredentialSecretBytes = trackedBufferFrom(
      "credential-secret-marker-stale-predecessor-successor-001",
    );
    const successorCredentialSecret = parseTrackedHighEntropySecret(successorCredentialSecretBytes);
    const enrollmentAttemptId = parseEnrollmentAttemptId("stale-predecessor-completion-001");
    const pepper = trackedBufferAlloc(32, 117);
    const verifier = createDeviceRegistrationVerifier(pepper);
    const expiresAt = new Date(Date.now() + 60 * 60 * 1_000).toISOString();
    const recoveryAuthorizationIds = [
      recoveryRecordId,
      recoveryMaterialSelector,
      authorizationAuditEventId,
      authorizationCorrelationId,
    ];
    const revocationIds = [revocationAuditEventId, revocationCorrelationId];
    let client: PoolClient | undefined;
    let transaction: RollbackTestTransaction | undefined;
    let returnedRecoveryMaterialSecretBytes: Buffer | undefined;
    let completionUuidCalls = 0;
    let transactionRunner: ReturnType<typeof createSavepointTransactionRunner> | undefined;

    try {
      transaction = await beginRollbackTestTransaction(testPool);
      client = transaction.client;
      await seedFixture(client, fixture);
      await client.query(
        "INSERT INTO remoteops.devices (id, organization_id, state) VALUES ($1, $2, 'active')",
        [deviceId, fixture.organizationId],
      );
      await client.query(
        `INSERT INTO remoteops.device_asset_bindings (id, organization_id, device_id, asset_id)
         VALUES ($1, $2, $3, $4)`,
        [bindingId, fixture.organizationId, deviceId, fixture.assetId],
      );
      await client.query(
        `INSERT INTO remoteops.device_credentials (
           id,
           device_id,
           secret_verifier,
           verifier_key_id,
           state,
           predecessor_credential_id
         )
         VALUES ($1, $2, $3, $4, 'active', NULL)`,
        [predecessorCredentialId, deviceId, predecessorVerifier, verifier.keyId],
      );

      transactionRunner = createSavepointTransactionRunner(client);
      const recoveryAuthorizationService = createCredentialRecoveryAuthorizationService({
        materialSecretFactory: () => recoveryMaterialSecret,
        transactionRunner,
        uuidFactory: () => {
          const generatedId = recoveryAuthorizationIds.shift();
          if (generatedId === undefined) {
            throw new Error(
              "the stale-predecessor recovery authorization UUID sequence was exhausted",
            );
          }
          return generatedId;
        },
        verifier,
      });
      const issuedRecoveryMaterial = await recoveryAuthorizationService.authorize(
        {
          allowedRoles: ["administrator"],
          principalId: fixture.userId,
        } as unknown as AuthorizationScope,
        {
          credentialId: predecessorCredentialId,
          deviceId,
          expiresAt,
          organizationId: fixture.organizationId,
        },
      );
      if (issuedRecoveryMaterial === undefined) {
        throw new Error("the active predecessor was not authorized for recovery");
      }
      expect(issuedRecoveryMaterial.materialSelector).toBe(recoveryMaterialSelector);
      expect(recoveryAuthorizationIds).toHaveLength(0);
      returnedRecoveryMaterialSecretBytes = trackedBufferFrom(
        issuedRecoveryMaterial.materialSecret,
        "base64url",
      );
      const returnedRecoveryMaterialSecret = parseTrackedHighEntropySecret(
        returnedRecoveryMaterialSecretBytes,
      );

      const credentialRevocationService =
        deviceRegistrationService.createCredentialRevocationService({
          transactionRunner,
          uuidFactory: () => {
            const generatedId = revocationIds.shift();
            if (generatedId === undefined) {
              throw new Error("the stale-predecessor revocation UUID sequence was exhausted");
            }
            return generatedId;
          },
        });
      await expect(
        credentialRevocationService.revoke(
          {
            allowedRoles: ["administrator"],
            principalId: fixture.userId,
          } as unknown as AuthorizationScope,
          {
            credentialId: predecessorCredentialId,
            deviceId,
            organizationId: fixture.organizationId,
          },
        ),
      ).resolves.toBe("revoked");
      expect(revocationIds).toHaveLength(0);
      expect(transactionRunner.activeSavepointCount()).toBe(0);

      const completionService = createInitialDeviceEnrollmentService({
        transactionRunner,
        uuidFactory: () => {
          completionUuidCalls += 1;
          throw new Error("a stale predecessor completion must not allocate UUIDs");
        },
        verifier,
      });
      await expectGenericEnrollmentDenial(
        completionService.complete({
          assetIdHint: parseCanonicalUuid(fixture.assetId),
          deviceCredentialSecret: successorCredentialSecret,
          enrollmentAttemptId,
          materialSelector: parseCanonicalUuid(issuedRecoveryMaterial.materialSelector),
          registrationSecret: returnedRecoveryMaterialSecret,
        }),
        [
          recoveryMaterialSecretBytes,
          successorCredentialSecretBytes,
          ...(returnedRecoveryMaterialSecretBytes === undefined
            ? []
            : [returnedRecoveryMaterialSecretBytes]),
        ],
      );
      expect(completionUuidCalls).toBe(0);
      expect(transactionRunner.activeSavepointCount()).toBe(0);
      await client.query("SET CONSTRAINTS ALL IMMEDIATE");

      const lifecycle = await client.query<{
        active_bindings: string;
        active_credentials: string;
        attempts: string;
        binding_asset_id: string;
        binding_id: string;
        credentials: string;
        device_id: string;
        device_state: string;
        devices: string;
        organization_audits: string;
        predecessor_revoked: boolean;
        predecessor_state: string;
        predecessor_verifier_unchanged: boolean;
        record_audits: string;
        record_is_unconsumed: boolean;
      }>(
        `SELECT
           record.consumed_at IS NULL AS record_is_unconsumed,
           device.id AS device_id,
           device.state AS device_state,
           binding.id AS binding_id,
           binding.asset_id AS binding_asset_id,
           predecessor.state AS predecessor_state,
           predecessor.revoked_at IS NOT NULL AS predecessor_revoked,
           predecessor.secret_verifier = $4::bytea AS predecessor_verifier_unchanged,
           (SELECT count(*)::text FROM remoteops.devices WHERE organization_id = $2) AS devices,
           (SELECT count(*)::text FROM remoteops.device_asset_bindings WHERE device_id = $3 AND ended_at IS NULL) AS active_bindings,
           (SELECT count(*)::text FROM remoteops.device_credentials WHERE device_id = $3) AS credentials,
           (SELECT count(*)::text FROM remoteops.device_credentials WHERE device_id = $3 AND state = 'active') AS active_credentials,
           (SELECT count(*)::text FROM remoteops.completed_registration_attempts WHERE registration_record_id = record.id) AS attempts,
           (SELECT count(*)::text FROM remoteops.device_lifecycle_audit_events WHERE organization_id = $2) AS organization_audits,
           (SELECT count(*)::text FROM remoteops.device_lifecycle_audit_events WHERE registration_record_id = record.id) AS record_audits
         FROM remoteops.device_registration_records AS record
         JOIN remoteops.devices AS device ON device.id = record.target_device_id
         JOIN remoteops.device_asset_bindings AS binding
           ON binding.organization_id = device.organization_id
          AND binding.device_id = device.id
          AND binding.ended_at IS NULL
         JOIN remoteops.device_credentials AS predecessor
           ON predecessor.id = record.predecessor_credential_id
          AND predecessor.device_id = device.id
         WHERE record.id = $1`,
        [recoveryRecordId, fixture.organizationId, deviceId, predecessorVerifier],
      );
      expect(lifecycle.rows).toEqual([
        {
          active_bindings: "1",
          active_credentials: "0",
          attempts: "0",
          binding_asset_id: fixture.assetId,
          binding_id: bindingId,
          credentials: "1",
          device_id: deviceId,
          device_state: "active",
          devices: "1",
          organization_audits: "2",
          predecessor_revoked: true,
          predecessor_state: "revoked",
          predecessor_verifier_unchanged: true,
          record_audits: "1",
          record_is_unconsumed: true,
        },
      ]);

      const audits = await client.query<{
        actor_kind: string;
        actor_user_id: string | null;
        completed_registration_attempt_id: string | null;
        correlation_id: string;
        credential_id: string | null;
        device_id: string | null;
        event_type: string;
        id: string;
        outcome: string;
        reason_code: string;
        registration_record_id: string | null;
      }>(
        `SELECT
           audit.id,
           audit.actor_kind,
           audit.actor_user_id,
           audit.event_type,
           audit.outcome,
           audit.reason_code,
           audit.registration_record_id,
           audit.device_id,
           audit.credential_id,
           audit.completed_registration_attempt_id,
           audit.correlation_id
         FROM remoteops.device_lifecycle_audit_events AS audit
         WHERE audit.organization_id = $1
         ORDER BY CASE audit.event_type
           WHEN 'credential-recovery-authorized' THEN 1
           WHEN 'credential-revoked' THEN 2
         END`,
        [fixture.organizationId],
      );
      expect(audits.rows).toEqual([
        {
          actor_kind: "trusted-user",
          actor_user_id: fixture.userId,
          completed_registration_attempt_id: null,
          correlation_id: authorizationCorrelationId,
          credential_id: predecessorCredentialId,
          device_id: deviceId,
          event_type: "credential-recovery-authorized",
          id: authorizationAuditEventId,
          outcome: "succeeded",
          reason_code: "none",
          registration_record_id: recoveryRecordId,
        },
        {
          actor_kind: "trusted-user",
          actor_user_id: fixture.userId,
          completed_registration_attempt_id: null,
          correlation_id: revocationCorrelationId,
          credential_id: predecessorCredentialId,
          device_id: deviceId,
          event_type: "credential-revoked",
          id: revocationAuditEventId,
          outcome: "succeeded",
          reason_code: "none",
          registration_record_id: null,
        },
      ]);
    } finally {
      predecessorVerifier.fill(0);
      recoveryMaterialSecretBytes.fill(0);
      returnedRecoveryMaterialSecretBytes?.fill(0);
      successorCredentialSecretBytes.fill(0);
      pepper.fill(0);
      await transaction?.rollbackAndRelease();
      await expectFixtureAbsent(fixture, {
        bindingIds: [bindingId],
        credentialIds: [predecessorCredentialId],
        deviceIds: [deviceId],
        registrationRecordIds: [recoveryRecordId],
      });
    }
  });

  it("supplemental runtime coverage rolls a recovery replacement back when its final audit ID collides", async () => {
    const testPool = getPool();

    const fixture = createFixture();
    const bindingId = randomUUID();
    const collisionAuditEventId = randomUUID();
    const collisionCorrelationId = randomUUID();
    const completedAttemptId = randomUUID();
    const completionCorrelationId = randomUUID();
    const deviceId = randomUUID();
    const predecessorCredentialId = randomUUID();
    const recoveryMaterialSelector = randomUUID();
    const recoveryRecordId = randomUUID();
    const revocationAuditEventId = randomUUID();
    const successorCredentialId = randomUUID();
    const generatedCompletionIds = [
      successorCredentialId,
      completedAttemptId,
      completionCorrelationId,
      revocationAuditEventId,
      collisionAuditEventId,
    ];
    const predecessorVerifier = trackedBufferAlloc(32, 118);
    const recoveryMaterialSecretBytes = trackedBufferFrom(
      "recovery-material-secret-marker-replacement-collision-0001",
    );
    const recoveryMaterialSecret = parseTrackedHighEntropySecret(recoveryMaterialSecretBytes);
    const successorCredentialSecretBytes = trackedBufferFrom(
      "credential-secret-marker-replacement-collision-00001",
    );
    const successorCredentialSecret = parseTrackedHighEntropySecret(successorCredentialSecretBytes);
    const enrollmentAttemptId = parseEnrollmentAttemptId("replacement-collision-attempt-0001");
    const pepper = trackedBufferAlloc(32, 119);
    const verifier = createDeviceRegistrationVerifier(pepper);
    const materialVerifier = verifier.createRegistrationMaterialVerifier(
      recoveryMaterialSelector,
      recoveryMaterialSecret,
    );
    let client: PoolClient | undefined;
    let transaction: RollbackTestTransaction | undefined;
    let completionTransactionAttempts = 0;
    let replacementAuditInsertAttempts = 0;
    let replacementAuditOnConflictAttempts = 0;
    let revocationAuditInsertAttempts = 0;

    try {
      transaction = await beginRollbackTestTransaction(testPool);
      client = transaction.client;
      await seedFixture(client, fixture);
      await client.query(
        "INSERT INTO remoteops.devices (id, organization_id, state) VALUES ($1, $2, 'active')",
        [deviceId, fixture.organizationId],
      );
      await client.query(
        `INSERT INTO remoteops.device_asset_bindings (id, organization_id, device_id, asset_id)
         VALUES ($1, $2, $3, $4)`,
        [bindingId, fixture.organizationId, deviceId, fixture.assetId],
      );
      await client.query(
        `INSERT INTO remoteops.device_credentials (
           id,
           device_id,
           secret_verifier,
           verifier_key_id,
           state,
           predecessor_credential_id
         )
         VALUES ($1, $2, $3, $4, 'active', NULL)`,
        [predecessorCredentialId, deviceId, predecessorVerifier, verifier.keyId],
      );
      await client.query(
        `INSERT INTO remoteops.device_registration_records (
           id,
           organization_id,
           intended_asset_id,
           operation,
           target_device_id,
           predecessor_credential_id,
           material_selector,
           material_verifier,
           verifier_key_id,
           issuing_user_id,
           expires_at
         )
         VALUES ($1, $2, $3, 'credential-recovery', $4, $5, $6, $7, $8, $9, clock_timestamp() + INTERVAL '1 hour')`,
        [
          recoveryRecordId,
          fixture.organizationId,
          fixture.assetId,
          deviceId,
          predecessorCredentialId,
          recoveryMaterialSelector,
          materialVerifier,
          verifier.keyId,
          fixture.userId,
        ],
      );
      await client.query(
        `INSERT INTO remoteops.device_lifecycle_audit_events (
           id,
           organization_id,
           actor_kind,
           event_type,
           outcome,
           reason_code,
           correlation_id
         )
         VALUES ($1, $2, 'system', 'credential-issued', 'succeeded', 'none', $3)`,
        [collisionAuditEventId, fixture.organizationId, collisionCorrelationId],
      );
      const predecessorBefore = await client.query<{
        revoked_at: string | null;
        revoked_by_user_id: string | null;
        state: string;
        verifier_is_original: boolean;
        verifier_key_id: string | null;
        verifier_retired_at: string | null;
      }>(
        `SELECT
           credential.state,
           credential.revoked_at::text,
           credential.revoked_by_user_id,
           credential.secret_verifier = $3::bytea AS verifier_is_original,
           credential.verifier_key_id,
           credential.verifier_retired_at::text
         FROM remoteops.device_credentials AS credential
         WHERE credential.id = $1
           AND credential.device_id = $2`,
        [predecessorCredentialId, deviceId, predecessorVerifier],
      );
      const deviceBindingBefore = await client.query<{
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
           AND device.id = $2`,
        [fixture.organizationId, deviceId],
      );
      const collisionBefore = await client.query<{ audit_json: string }>(
        `SELECT row_to_json(audit)::text AS audit_json
         FROM remoteops.device_lifecycle_audit_events AS audit
         WHERE audit.id = $1`,
        [collisionAuditEventId],
      );
      expect(predecessorBefore.rows).toHaveLength(1);
      expect(deviceBindingBefore.rows).toHaveLength(1);
      expect(collisionBefore.rows).toHaveLength(1);

      const savepointTransactionRunner = createSavepointTransactionRunner(client, {
        observe(sqlText: string): void {
          if (
            sqlText.includes("INSERT INTO remoteops.device_lifecycle_audit_events") &&
            sqlText.includes("'credential-revoked'")
          ) {
            revocationAuditInsertAttempts += 1;
          }
          if (
            sqlText.includes("INSERT INTO remoteops.device_lifecycle_audit_events") &&
            sqlText.includes("'credential-replaced'")
          ) {
            replacementAuditInsertAttempts += 1;
            if (sqlText.includes("ON CONFLICT")) {
              replacementAuditOnConflictAttempts += 1;
            }
          }
        },
      });
      const completionTransactionRunner: TransactionRunner & {
        activeSavepointCount(): number;
      } = {
        activeSavepointCount(): number {
          return savepointTransactionRunner.activeSavepointCount();
        },
        run<Result>(
          operation: (transactionClient: SqlQueryable) => Promise<Result>,
        ): Promise<Result> {
          completionTransactionAttempts += 1;
          return savepointTransactionRunner.run(operation);
        },
      };
      const completionService = createInitialDeviceEnrollmentService({
        transactionRunner: completionTransactionRunner,
        uuidFactory: () => {
          const generatedId = generatedCompletionIds.shift();
          if (generatedId === undefined) {
            throw new Error("the replacement audit collision UUID sequence was exhausted");
          }
          return generatedId;
        },
        verifier,
      });
      const failure = await completionService
        .complete({
          assetIdHint: parseCanonicalUuid(fixture.assetId),
          deviceCredentialSecret: successorCredentialSecret,
          enrollmentAttemptId,
          materialSelector: parseCanonicalUuid(recoveryMaterialSelector),
          registrationSecret: recoveryMaterialSecret,
        })
        .then(
          () => {
            throw new Error("the final replacement audit collision unexpectedly resolved");
          },
          (error: unknown) => error,
        );
      expect(failure).toMatchObject({ code: "23505" });
      expect(failure).not.toBeInstanceOf(
        deviceRegistrationService.InitialDeviceEnrollmentDeniedError,
      );
      const errorSurface =
        failure instanceof Error
          ? JSON.stringify(failure, Object.getOwnPropertyNames(failure))
          : JSON.stringify(failure);
      expect(
        [recoveryMaterialSecretBytes, successorCredentialSecretBytes].some((marker) =>
          errorSurface.includes(marker.toString("utf8")),
        ),
      ).toBe(false);
      expect(completionTransactionAttempts).toBe(1);
      expect(generatedCompletionIds).toHaveLength(0);
      expect(revocationAuditInsertAttempts).toBe(1);
      expect(replacementAuditInsertAttempts).toBe(1);
      expect(replacementAuditOnConflictAttempts).toBe(0);
      expect(completionTransactionRunner.activeSavepointCount()).toBe(0);
      await client.query("SET CONSTRAINTS ALL IMMEDIATE");

      const predecessorAfter = await client.query<{
        revoked_at: string | null;
        revoked_by_user_id: string | null;
        state: string;
        verifier_is_original: boolean;
        verifier_key_id: string | null;
        verifier_retired_at: string | null;
      }>(
        `SELECT
           credential.state,
           credential.revoked_at::text,
           credential.revoked_by_user_id,
           credential.secret_verifier = $3::bytea AS verifier_is_original,
           credential.verifier_key_id,
           credential.verifier_retired_at::text
         FROM remoteops.device_credentials AS credential
         WHERE credential.id = $1
           AND credential.device_id = $2`,
        [predecessorCredentialId, deviceId, predecessorVerifier],
      );
      const deviceBindingAfter = await client.query<{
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
           AND device.id = $2`,
        [fixture.organizationId, deviceId],
      );
      const collisionAfter = await client.query<{ audit_json: string }>(
        `SELECT row_to_json(audit)::text AS audit_json
         FROM remoteops.device_lifecycle_audit_events AS audit
         WHERE audit.id = $1`,
        [collisionAuditEventId],
      );
      expect(predecessorAfter.rows).toEqual(predecessorBefore.rows);
      expect(deviceBindingAfter.rows).toEqual(deviceBindingBefore.rows);
      expect(collisionAfter.rows).toEqual(collisionBefore.rows);

      const rollbackState = await client.query<{
        attempts: string;
        collision_audits: string;
        record_is_unconsumed: boolean;
        replacement_audits: string;
        revocation_audits: string;
        successor_credentials: string;
      }>(
        `SELECT
           record.consumed_at IS NULL AS record_is_unconsumed,
           (SELECT count(*)::text FROM remoteops.completed_registration_attempts WHERE registration_record_id = record.id) AS attempts,
           (SELECT count(*)::text FROM remoteops.device_credentials WHERE id = $2) AS successor_credentials,
           (SELECT count(*)::text FROM remoteops.device_lifecycle_audit_events WHERE id = $3) AS collision_audits,
           (SELECT count(*)::text FROM remoteops.device_lifecycle_audit_events WHERE registration_record_id = record.id AND event_type = 'credential-revoked') AS revocation_audits,
           (SELECT count(*)::text FROM remoteops.device_lifecycle_audit_events WHERE registration_record_id = record.id AND event_type = 'credential-replaced') AS replacement_audits
         FROM remoteops.device_registration_records AS record
         WHERE record.id = $1`,
        [recoveryRecordId, successorCredentialId, collisionAuditEventId],
      );
      expect(rollbackState.rows).toEqual([
        {
          attempts: "0",
          collision_audits: "1",
          record_is_unconsumed: true,
          replacement_audits: "0",
          revocation_audits: "0",
          successor_credentials: "0",
        },
      ]);

      const persistedTextSurfaces = await client.query<{
        attempts_json: string;
        audits_json: string;
        predecessor_json: string;
        record_json: string;
      }>(
        `SELECT
           (SELECT row_to_json(record)::text FROM remoteops.device_registration_records AS record WHERE record.id = $1) AS record_json,
           (SELECT row_to_json(credential)::text FROM remoteops.device_credentials AS credential WHERE credential.id = $2) AS predecessor_json,
           COALESCE((SELECT jsonb_agg(to_jsonb(attempt))::text FROM remoteops.completed_registration_attempts AS attempt WHERE attempt.registration_record_id = $1), '') AS attempts_json,
           COALESCE((SELECT jsonb_agg(to_jsonb(audit))::text FROM remoteops.device_lifecycle_audit_events AS audit WHERE audit.organization_id = $3), '') AS audits_json`,
        [recoveryRecordId, predecessorCredentialId, fixture.organizationId],
      );
      expect(
        Object.values(persistedTextSurfaces.rows[0] ?? {}).some((surface) =>
          [recoveryMaterialSecretBytes, successorCredentialSecretBytes].some((marker) =>
            surface.includes(marker.toString("utf8")),
          ),
        ),
      ).toBe(false);
    } finally {
      materialVerifier.fill(0);
      predecessorVerifier.fill(0);
      recoveryMaterialSecretBytes.fill(0);
      successorCredentialSecretBytes.fill(0);
      pepper.fill(0);
      await transaction?.rollbackAndRelease();
      await expectFixtureAbsent(fixture, {
        bindingIds: [bindingId],
        credentialIds: [predecessorCredentialId, successorCredentialId],
        deviceIds: [deviceId],
        registrationRecordIds: [recoveryRecordId],
      });
    }
  });
});
