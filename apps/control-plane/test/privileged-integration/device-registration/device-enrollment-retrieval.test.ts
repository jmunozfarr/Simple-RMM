import { randomUUID } from "node:crypto";

import { type PoolClient } from "pg";

import { describe, expect, it } from "vitest";

import { createInitialDeviceEnrollmentService } from "../../../src/device-registration/service.js";

import {
  disposeHighEntropySecret,
  parseCanonicalUuid,
  parseEnrollmentAttemptId,
} from "../../../src/device-registration/validation.js";

import { createDeviceRegistrationVerifier } from "../../../src/device-registration/verifier.js";

import {
  beginRollbackTestTransaction,
  type ConsumedInitialEnrollmentResult,
  createFixture,
  createRedirectingDeviceBindingLockTransactionRunner,
  createSavepointTransactionRunner,
  expectConsumedInitialRecoveryRemainsUnchanged,
  expectFixtureAbsent,
  expectGenericEnrollmentDenial,
  parseTrackedHighEntropySecret,
  seedConsumedInitialEnrollmentResult,
  seedFixture,
  seedInitialRegistrationRecord,
  trackedBufferAlloc,
  trackedBufferFrom,
  type RollbackTestTransaction,
  useRuntimePool,
} from "./support.js";

describe("completed device enrollment retrieval runtime-role flow", () => {
  const getPool = useRuntimePool();

  it("recovers one identical lost enrollment response with the existing identifiers and one confirmation audit", async () => {
    const testPool = getPool();

    const fixture = createFixture();
    const registrationSecretBytes = trackedBufferFrom(
      "registration-secret-marker-lost-response-00001",
    );
    const credentialSecretBytes = trackedBufferFrom("credential-secret-marker-lost-response-00001");
    const enrollmentAttemptId = parseEnrollmentAttemptId("lost-response-enrollment-1");
    const verifier = createDeviceRegistrationVerifier(trackedBufferAlloc(32, 79));
    let uuidCallCount = 0;
    let client: PoolClient | undefined;
    let transaction: RollbackTestTransaction | undefined;

    try {
      transaction = await beginRollbackTestTransaction(testPool);
      client = transaction.client;
      await seedFixture(client, fixture);
      const registrationSecretForSeed = parseTrackedHighEntropySecret(registrationSecretBytes);
      try {
        await seedInitialRegistrationRecord(client, fixture, verifier, registrationSecretForSeed);
      } finally {
        disposeHighEntropySecret(registrationSecretForSeed);
      }
      const transactionRunner = createSavepointTransactionRunner(client);
      const service = createInitialDeviceEnrollmentService({
        transactionRunner,
        uuidFactory: () => {
          uuidCallCount += 1;
          return randomUUID();
        },
        verifier,
      });
      const createEnrollment = () => ({
        assetIdHint: parseCanonicalUuid(fixture.assetId),
        deviceCredentialSecret: parseTrackedHighEntropySecret(credentialSecretBytes),
        enrollmentAttemptId,
        materialSelector: parseCanonicalUuid(fixture.selector),
        registrationSecret: parseTrackedHighEntropySecret(registrationSecretBytes),
      });

      const initialResult = await service.complete(createEnrollment());
      const uuidCallCountAfterInitialEnrollment = uuidCallCount;
      expect(transactionRunner.activeSavepointCount()).toBe(0);

      const recoveredResult = await service.complete(createEnrollment());

      expect(Object.keys(recoveredResult).sort()).toEqual(["credentialId", "deviceId"]);
      expect(recoveredResult).toEqual({
        credentialId: initialResult.credentialId,
        deviceId: initialResult.deviceId,
      });
      expect(uuidCallCount - uuidCallCountAfterInitialEnrollment).toBe(2);
      expect(transactionRunner.activeSavepointCount()).toBe(0);

      const recoveredAgainResult = await service.complete(createEnrollment());

      expect(Object.keys(recoveredAgainResult).sort()).toEqual(["credentialId", "deviceId"]);
      expect(recoveredAgainResult).toEqual({
        credentialId: initialResult.credentialId,
        deviceId: initialResult.deviceId,
      });
      expect(uuidCallCount - uuidCallCountAfterInitialEnrollment).toBe(2);
      expect(transactionRunner.activeSavepointCount()).toBe(0);
      await client.query("SET CONSTRAINTS ALL IMMEDIATE");

      const lifecycle = await client.query<{
        active_bindings: string;
        active_credentials: string;
        attempts: string;
        audits: string;
        binding_asset_id: string;
        binding_is_active: boolean;
        completed_attempt_id: string;
        credential_state: string;
        credentials: string;
        device_state: string;
        devices: string;
        enrollment_attempt_id: string;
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
           device.state AS device_state,
           binding.asset_id AS binding_asset_id,
           binding.ended_at IS NULL AS binding_is_active,
           credential.state AS credential_state,
           (SELECT count(*)::text FROM remoteops.devices WHERE organization_id = $2) AS devices,
           (SELECT count(*)::text FROM remoteops.device_asset_bindings WHERE organization_id = $2) AS active_bindings,
           (SELECT count(*)::text FROM remoteops.device_credentials AS result_credential JOIN remoteops.devices AS result_device ON result_device.id = result_credential.device_id WHERE result_device.organization_id = $2) AS credentials,
           (SELECT count(*)::text FROM remoteops.device_credentials AS result_credential JOIN remoteops.devices AS result_device ON result_device.id = result_credential.device_id WHERE result_device.organization_id = $2 AND result_credential.state = 'active') AS active_credentials,
           (SELECT count(*)::text FROM remoteops.completed_registration_attempts WHERE registration_record_id = $1) AS attempts,
           (SELECT count(*)::text FROM remoteops.device_lifecycle_audit_events WHERE registration_record_id = $1) AS audits
         FROM remoteops.device_registration_records AS record
         JOIN remoteops.completed_registration_attempts AS attempt
           ON attempt.organization_id = record.organization_id
          AND attempt.registration_record_id = record.id
         JOIN remoteops.devices AS device
           ON device.id = attempt.resulting_device_id
          AND device.organization_id = record.organization_id
         JOIN remoteops.device_asset_bindings AS binding
           ON binding.organization_id = record.organization_id
          AND binding.device_id = device.id
          AND binding.ended_at IS NULL
         JOIN remoteops.device_credentials AS credential
           ON credential.id = attempt.resulting_credential_id
          AND credential.device_id = device.id
         WHERE record.id = $1`,
        [fixture.recordId, fixture.organizationId],
      );
      expect(lifecycle.rows).toHaveLength(1);
      const lifecycleRow = lifecycle.rows[0];
      if (lifecycleRow === undefined) {
        throw new Error("the recovered enrollment lifecycle row was missing");
      }
      expect(lifecycleRow).toEqual({
        active_bindings: "1",
        active_credentials: "1",
        attempts: "1",
        audits: "3",
        binding_asset_id: fixture.assetId,
        binding_is_active: true,
        completed_attempt_id: lifecycleRow.completed_attempt_id,
        credential_state: "active",
        credentials: "1",
        device_state: "active",
        devices: "1",
        enrollment_attempt_id: enrollmentAttemptId,
        record_is_consumed: true,
        resulting_credential_id: initialResult.credentialId,
        resulting_device_id: initialResult.deviceId,
      });
      expect(lifecycleRow.completed_attempt_id).toMatch(/^[0-9a-f-]{36}$/);

      const audits = await client.query<{
        actor_kind: string;
        completed_registration_attempt_id: string | null;
        correlation_id: string;
        credential_id: string;
        device_id: string;
        event_type: string;
        organization_id: string;
        outcome: string;
        reason_code: string;
        registration_record_id: string;
      }>(
        `SELECT
           actor_kind,
           completed_registration_attempt_id,
           correlation_id,
           credential_id,
           device_id,
           event_type,
           organization_id,
           outcome,
           reason_code,
           registration_record_id
         FROM remoteops.device_lifecycle_audit_events
         WHERE registration_record_id = $1
         ORDER BY event_type`,
        [fixture.recordId],
      );
      expect(audits.rows).toHaveLength(3);
      expect(audits.rows.map((audit) => audit.event_type)).toEqual([
        "credential-issued",
        "idempotent-recovery-confirmed",
        "initial-enrollment-completed",
      ]);
      const credentialIssuedAudit = audits.rows[0];
      const recoveryConfirmedAudit = audits.rows[1];
      const initialEnrollmentCompletedAudit = audits.rows[2];
      if (
        credentialIssuedAudit === undefined ||
        recoveryConfirmedAudit === undefined ||
        initialEnrollmentCompletedAudit === undefined
      ) {
        throw new Error("the recovered enrollment audits were incomplete");
      }
      expect(credentialIssuedAudit).toEqual({
        actor_kind: "system",
        completed_registration_attempt_id: null,
        correlation_id: initialEnrollmentCompletedAudit.correlation_id,
        credential_id: initialResult.credentialId,
        device_id: initialResult.deviceId,
        event_type: "credential-issued",
        organization_id: fixture.organizationId,
        outcome: "succeeded",
        reason_code: "none",
        registration_record_id: fixture.recordId,
      });
      expect(initialEnrollmentCompletedAudit).toEqual({
        actor_kind: "device",
        completed_registration_attempt_id: lifecycleRow.completed_attempt_id,
        correlation_id: initialEnrollmentCompletedAudit.correlation_id,
        credential_id: initialResult.credentialId,
        device_id: initialResult.deviceId,
        event_type: "initial-enrollment-completed",
        organization_id: fixture.organizationId,
        outcome: "succeeded",
        reason_code: "none",
        registration_record_id: fixture.recordId,
      });
      expect(recoveryConfirmedAudit).toEqual({
        actor_kind: "device",
        completed_registration_attempt_id: lifecycleRow.completed_attempt_id,
        correlation_id: recoveryConfirmedAudit.correlation_id,
        credential_id: initialResult.credentialId,
        device_id: initialResult.deviceId,
        event_type: "idempotent-recovery-confirmed",
        organization_id: fixture.organizationId,
        outcome: "succeeded",
        reason_code: "none",
        registration_record_id: fixture.recordId,
      });
      expect(recoveryConfirmedAudit.correlation_id).toMatch(/^[0-9a-f-]{36}$/);

      const persistedTextSurfaces = await client.query<{
        attempt_json: string;
        audits_json: string;
        credential_json: string;
        record_json: string;
      }>(
        `SELECT
           (SELECT to_jsonb(record)::text FROM remoteops.device_registration_records AS record WHERE record.id = $1) AS record_json,
           (SELECT to_jsonb(credential)::text FROM remoteops.device_credentials AS credential WHERE credential.id = $2) AS credential_json,
           (SELECT to_jsonb(attempt)::text FROM remoteops.completed_registration_attempts AS attempt WHERE attempt.registration_record_id = $1) AS attempt_json,
           (SELECT jsonb_agg(to_jsonb(event) ORDER BY event.event_type)::text FROM remoteops.device_lifecycle_audit_events AS event WHERE event.registration_record_id = $1) AS audits_json`,
        [fixture.recordId, initialResult.credentialId],
      );
      const persistedTextSurfaceContainsSyntheticSecretMarker = Object.values(
        persistedTextSurfaces.rows[0] ?? {},
      ).some((surface) =>
        [registrationSecretBytes, credentialSecretBytes].some((marker) =>
          surface.includes(marker.toString("utf8")),
        ),
      );
      expect(persistedTextSurfaceContainsSyntheticSecretMarker).toBe(false);
    } finally {
      await transaction?.rollbackAndRelease();
      await expectFixtureAbsent(fixture);
    }
  });

  it("denies recovery after its completed-attempt deadline without changing its consumed initial state", async () => {
    const testPool = getPool();

    const fixture = createFixture();
    const registrationSecretBytes = trackedBufferFrom(
      "registration-secret-marker-expired-recovery-01",
    );
    const credentialSecretBytes = trackedBufferFrom("credential-secret-marker-expired-recovery-01");
    const registrationSecret = parseTrackedHighEntropySecret(registrationSecretBytes);
    const credentialSecret = parseTrackedHighEntropySecret(credentialSecretBytes);
    const enrollmentAttemptId = parseEnrollmentAttemptId("expired-completed-recovery-1");
    const verifier = createDeviceRegistrationVerifier(trackedBufferAlloc(32, 80));
    let uuidCallCount = 0;
    let client: PoolClient | undefined;
    let transaction: RollbackTestTransaction | undefined;
    let initialResult: ConsumedInitialEnrollmentResult | undefined;

    try {
      transaction = await beginRollbackTestTransaction(testPool);
      client = transaction.client;
      await seedFixture(client, fixture);
      initialResult = await seedConsumedInitialEnrollmentResult(
        client,
        fixture,
        verifier,
        registrationSecret,
        credentialSecret,
        enrollmentAttemptId,
        {
          completedAtOffset: "-8 days",
          expiresAtOffset: "1 day",
          recoveryExpiresAtOffset: "-1 day",
        },
      );
      await client.query("SET CONSTRAINTS ALL IMMEDIATE");
      const expiryFixture = await client.query<{
        audits: string;
        completed_more_than_seven_days_ago: boolean;
        record_is_consumed: boolean;
        record_is_unexpired: boolean;
        recovery_expires_after_completion: boolean;
        recovery_is_expired: boolean;
      }>(
        `SELECT
           record.consumed_at IS NOT NULL AS record_is_consumed,
           record.expires_at > clock_timestamp() AS record_is_unexpired,
           attempt.completed_at < clock_timestamp() - INTERVAL '7 days' AS completed_more_than_seven_days_ago,
           attempt.recovery_expires_at > attempt.completed_at AS recovery_expires_after_completion,
           attempt.recovery_expires_at < clock_timestamp() AS recovery_is_expired,
           (SELECT count(*)::text FROM remoteops.device_lifecycle_audit_events WHERE registration_record_id = record.id) AS audits
         FROM remoteops.device_registration_records AS record
         JOIN remoteops.completed_registration_attempts AS attempt
           ON attempt.organization_id = record.organization_id
          AND attempt.registration_record_id = record.id
         WHERE record.id = $1`,
        [fixture.recordId],
      );
      expect(expiryFixture.rows[0]).toEqual({
        audits: "2",
        completed_more_than_seven_days_ago: true,
        record_is_consumed: true,
        record_is_unexpired: true,
        recovery_expires_after_completion: true,
        recovery_is_expired: true,
      });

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
          assetIdHint: parseCanonicalUuid(fixture.assetId),
          deviceCredentialSecret: credentialSecret,
          enrollmentAttemptId,
          materialSelector: parseCanonicalUuid(fixture.selector),
          registrationSecret,
        }),
        [registrationSecretBytes, credentialSecretBytes],
      );

      expect(uuidCallCount).toBe(0);
      expect(transactionRunner.activeSavepointCount()).toBe(0);
      const lifecycle = await client.query<{
        active_bindings: string;
        active_credentials: string;
        attempts: string;
        audits: string;
        binding_id: string;
        credential_id: string;
        device_id: string;
        devices: string;
        event_types: string[];
        record_is_consumed: boolean;
        recovery_expires_after_completion: boolean;
        recovery_is_expired: boolean;
      }>(
        `SELECT
           record.consumed_at IS NOT NULL AS record_is_consumed,
           attempt.recovery_expires_at > attempt.completed_at AS recovery_expires_after_completion,
           attempt.recovery_expires_at < clock_timestamp() AS recovery_is_expired,
           attempt.resulting_device_id AS device_id,
           attempt.resulting_credential_id AS credential_id,
           binding.id AS binding_id,
           (SELECT count(*)::text FROM remoteops.devices WHERE organization_id = $2) AS devices,
           (SELECT count(*)::text FROM remoteops.device_asset_bindings WHERE organization_id = $2 AND ended_at IS NULL) AS active_bindings,
           (SELECT count(*)::text FROM remoteops.device_credentials AS credential JOIN remoteops.devices AS device ON device.id = credential.device_id WHERE device.organization_id = $2 AND credential.state = 'active') AS active_credentials,
           (SELECT count(*)::text FROM remoteops.completed_registration_attempts WHERE registration_record_id = $1) AS attempts,
           (SELECT count(*)::text FROM remoteops.device_lifecycle_audit_events WHERE registration_record_id = $1) AS audits,
           ARRAY(SELECT event_type FROM remoteops.device_lifecycle_audit_events WHERE registration_record_id = $1 ORDER BY event_type) AS event_types
         FROM remoteops.device_registration_records AS record
         JOIN remoteops.completed_registration_attempts AS attempt
           ON attempt.organization_id = record.organization_id
          AND attempt.registration_record_id = record.id
         JOIN remoteops.device_asset_bindings AS binding
           ON binding.organization_id = record.organization_id
          AND binding.device_id = attempt.resulting_device_id
          AND binding.asset_id = record.intended_asset_id
          AND binding.ended_at IS NULL
         WHERE record.id = $1`,
        [fixture.recordId, fixture.organizationId],
      );
      expect(lifecycle.rows[0]).toEqual({
        active_bindings: "1",
        active_credentials: "1",
        attempts: "1",
        audits: "2",
        binding_id: initialResult.bindingId,
        credential_id: initialResult.credentialId,
        device_id: initialResult.deviceId,
        devices: "1",
        event_types: ["credential-issued", "initial-enrollment-completed"],
        record_is_consumed: true,
        recovery_expires_after_completion: true,
        recovery_is_expired: true,
      });
    } finally {
      registrationSecretBytes.fill(0);
      credentialSecretBytes.fill(0);
      await transaction?.rollbackAndRelease();
      if (initialResult === undefined) {
        await expectFixtureAbsent(fixture);
      } else {
        await expectFixtureAbsent(fixture, {
          bindingIds: [initialResult.bindingId],
          credentialIds: [initialResult.credentialId],
          deviceIds: [initialResult.deviceId],
        });
      }
    }
  });

  it("retires an expired revoked completed credential verifier before returning the generic enrollment denial", async () => {
    const testPool = getPool();

    const fixture = createFixture();
    const registrationSecretBytes = trackedBufferFrom(
      "registration-secret-marker-expired-revoked-retirement-01",
    );
    const credentialSecretBytes = trackedBufferFrom(
      "credential-secret-marker-expired-revoked-retirement-01",
    );
    const registrationSecret = parseTrackedHighEntropySecret(registrationSecretBytes);
    const credentialSecret = parseTrackedHighEntropySecret(credentialSecretBytes);
    const enrollmentAttemptId = parseEnrollmentAttemptId("expired-revoked-retirement-01");
    const verifier = createDeviceRegistrationVerifier(trackedBufferAlloc(32, 96));
    let uuidCallCount = 0;
    let client: PoolClient | undefined;
    let transaction: RollbackTestTransaction | undefined;
    let initialResult: ConsumedInitialEnrollmentResult | undefined;

    try {
      transaction = await beginRollbackTestTransaction(testPool);
      client = transaction.client;
      await seedFixture(client, fixture);
      initialResult = await seedConsumedInitialEnrollmentResult(
        client,
        fixture,
        verifier,
        registrationSecret,
        credentialSecret,
        enrollmentAttemptId,
        {
          completedAtOffset: "-8 days",
          expiresAtOffset: "1 day",
          recoveryExpiresAtOffset: "-1 day",
        },
      );
      await client.query("SET CONSTRAINTS ALL IMMEDIATE");
      await client.query(
        `UPDATE remoteops.device_credentials
         SET state = 'revoked',
             revoked_at = clock_timestamp(),
             revoked_by_user_id = $2
         WHERE id = $1`,
        [initialResult.credentialId, fixture.userId],
      );
      const beforeRetirement = await client.query<{
        audit_ids: string[];
        audit_types: string[];
        audits_json: string;
        binding_id: string;
        completed_at: Date;
        credential_device_id: string;
        credential_id: string;
        credential_predecessor_id: string | null;
        credential_revoked_at: Date;
        credential_revoked_by_user_id: string;
        credential_state: string;
        device_id: string;
        device_state: string;
        record_consumed_at: Date;
        recovery_expires_at: Date;
        recovery_is_expired: boolean;
        secret_verifier_is_retained: boolean;
        verifier_key_id: string | null;
        verifier_retired_at: Date | null;
      }>(
        `SELECT
           record.consumed_at AS record_consumed_at,
           attempt.completed_at,
           attempt.recovery_expires_at,
           attempt.recovery_expires_at < clock_timestamp() AS recovery_is_expired,
           device.id AS device_id,
           device.state AS device_state,
           binding.id AS binding_id,
           credential.id AS credential_id,
           credential.device_id AS credential_device_id,
           credential.predecessor_credential_id AS credential_predecessor_id,
           credential.state AS credential_state,
           credential.revoked_at AS credential_revoked_at,
           credential.revoked_by_user_id AS credential_revoked_by_user_id,
           credential.secret_verifier IS NOT NULL AS secret_verifier_is_retained,
           credential.verifier_key_id,
           credential.verifier_retired_at,
           ARRAY(SELECT audit.id::text FROM remoteops.device_lifecycle_audit_events AS audit WHERE audit.registration_record_id = record.id ORDER BY audit.id) AS audit_ids,
           ARRAY(SELECT audit.event_type FROM remoteops.device_lifecycle_audit_events AS audit WHERE audit.registration_record_id = record.id ORDER BY audit.event_type) AS audit_types,
           (SELECT jsonb_agg(to_jsonb(audit) ORDER BY audit.id)::text FROM remoteops.device_lifecycle_audit_events AS audit WHERE audit.registration_record_id = record.id) AS audits_json
         FROM remoteops.device_registration_records AS record
         JOIN remoteops.completed_registration_attempts AS attempt
           ON attempt.organization_id = record.organization_id
          AND attempt.registration_record_id = record.id
         JOIN remoteops.devices AS device
           ON device.id = attempt.resulting_device_id
          AND device.organization_id = record.organization_id
         JOIN remoteops.device_asset_bindings AS binding
           ON binding.organization_id = record.organization_id
          AND binding.device_id = device.id
          AND binding.asset_id = record.intended_asset_id
          AND binding.ended_at IS NULL
         JOIN remoteops.device_credentials AS credential
           ON credential.id = attempt.resulting_credential_id
          AND credential.device_id = device.id
         WHERE record.id = $1`,
        [fixture.recordId],
      );
      const before = beforeRetirement.rows[0];
      if (before === undefined) {
        throw new Error("the expired revoked recovery fixture was not readable before retirement");
      }
      expect(before).toMatchObject({
        audit_ids: [
          initialResult.credentialIssuedAuditEventId,
          initialResult.completionAuditEventId,
        ].sort(),
        audit_types: ["credential-issued", "initial-enrollment-completed"],
        binding_id: initialResult.bindingId,
        credential_device_id: initialResult.deviceId,
        credential_id: initialResult.credentialId,
        credential_predecessor_id: null,
        credential_revoked_by_user_id: fixture.userId,
        credential_state: "revoked",
        device_id: initialResult.deviceId,
        device_state: "active",
        recovery_is_expired: true,
        secret_verifier_is_retained: true,
        verifier_key_id: verifier.keyId,
        verifier_retired_at: null,
      });
      expect(before.record_consumed_at).toBeInstanceOf(Date);
      expect(before.completed_at).toBeInstanceOf(Date);
      expect(before.recovery_expires_at).toBeInstanceOf(Date);
      expect(before.credential_revoked_at).toBeInstanceOf(Date);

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
          assetIdHint: parseCanonicalUuid(fixture.assetId),
          deviceCredentialSecret: credentialSecret,
          enrollmentAttemptId,
          materialSelector: parseCanonicalUuid(fixture.selector),
          registrationSecret,
        }),
        [registrationSecretBytes, credentialSecretBytes],
      );

      expect(uuidCallCount).toBe(0);
      expect(transactionRunner.activeSavepointCount()).toBe(0);
      const afterRetirement = await client.query<{
        audit_ids: string[];
        audit_types: string[];
        audits_json: string;
        binding_id: string;
        completed_at: Date;
        credential_device_id: string;
        credential_id: string;
        credential_predecessor_id: string | null;
        credential_revoked_at: Date;
        credential_revoked_by_user_id: string;
        credential_state: string;
        device_id: string;
        device_state: string;
        record_consumed_at: Date;
        recovery_expires_at: Date;
        recovery_is_expired: boolean;
        secret_verifier_is_retired: boolean;
        verifier_key_id: string | null;
        verifier_retired_at: Date | null;
      }>(
        `SELECT
           record.consumed_at AS record_consumed_at,
           attempt.completed_at,
           attempt.recovery_expires_at,
           attempt.recovery_expires_at < clock_timestamp() AS recovery_is_expired,
           device.id AS device_id,
           device.state AS device_state,
           binding.id AS binding_id,
           credential.id AS credential_id,
           credential.device_id AS credential_device_id,
           credential.predecessor_credential_id AS credential_predecessor_id,
           credential.state AS credential_state,
           credential.revoked_at AS credential_revoked_at,
           credential.revoked_by_user_id AS credential_revoked_by_user_id,
           credential.secret_verifier IS NULL AS secret_verifier_is_retired,
           credential.verifier_key_id,
           credential.verifier_retired_at,
           ARRAY(SELECT audit.id::text FROM remoteops.device_lifecycle_audit_events AS audit WHERE audit.registration_record_id = record.id ORDER BY audit.id) AS audit_ids,
           ARRAY(SELECT audit.event_type FROM remoteops.device_lifecycle_audit_events AS audit WHERE audit.registration_record_id = record.id ORDER BY audit.event_type) AS audit_types,
           (SELECT jsonb_agg(to_jsonb(audit) ORDER BY audit.id)::text FROM remoteops.device_lifecycle_audit_events AS audit WHERE audit.registration_record_id = record.id) AS audits_json
         FROM remoteops.device_registration_records AS record
         JOIN remoteops.completed_registration_attempts AS attempt
           ON attempt.organization_id = record.organization_id
          AND attempt.registration_record_id = record.id
         JOIN remoteops.devices AS device
           ON device.id = attempt.resulting_device_id
          AND device.organization_id = record.organization_id
         JOIN remoteops.device_asset_bindings AS binding
           ON binding.organization_id = record.organization_id
          AND binding.device_id = device.id
          AND binding.asset_id = record.intended_asset_id
          AND binding.ended_at IS NULL
         JOIN remoteops.device_credentials AS credential
           ON credential.id = attempt.resulting_credential_id
          AND credential.device_id = device.id
         WHERE record.id = $1`,
        [fixture.recordId],
      );
      const after = afterRetirement.rows[0];
      if (after === undefined) {
        throw new Error(
          "the expired revoked recovery fixture disappeared during verifier retirement",
        );
      }
      expect(after).toMatchObject({
        audit_ids: before.audit_ids,
        audit_types: before.audit_types,
        audits_json: before.audits_json,
        binding_id: before.binding_id,
        completed_at: before.completed_at,
        credential_device_id: before.credential_device_id,
        credential_id: before.credential_id,
        credential_predecessor_id: before.credential_predecessor_id,
        credential_revoked_at: before.credential_revoked_at,
        credential_revoked_by_user_id: before.credential_revoked_by_user_id,
        credential_state: "revoked",
        device_id: before.device_id,
        device_state: before.device_state,
        record_consumed_at: before.record_consumed_at,
        recovery_expires_at: before.recovery_expires_at,
        recovery_is_expired: true,
        secret_verifier_is_retired: true,
        verifier_key_id: null,
      });
      expect(after.verifier_retired_at).toBeInstanceOf(Date);
    } finally {
      registrationSecretBytes.fill(0);
      credentialSecretBytes.fill(0);
      await transaction?.rollbackAndRelease();
      if (initialResult === undefined) {
        await expectFixtureAbsent(fixture);
      } else {
        await expectFixtureAbsent(fixture, {
          bindingIds: [initialResult.bindingId],
          credentialIds: [initialResult.credentialId],
          deviceIds: [initialResult.deviceId],
        });
      }
    }
  });

  it("supplemental coverage keeps an expired revoked completed credential verifier when device proof is wrong", async () => {
    const testPool = getPool();

    const fixture = createFixture();
    const registrationSecretBytes = trackedBufferFrom(
      "registration-secret-marker-expired-revoked-wrong-proof-01",
    );
    const credentialSecretBytes = trackedBufferFrom(
      "credential-secret-marker-expired-revoked-wrong-proof-01",
    );
    const wrongCredentialSecretBytes = trackedBufferFrom(
      "credential-secret-marker-expired-revoked-wrong-proof-02",
    );
    const registrationSecret = parseTrackedHighEntropySecret(registrationSecretBytes);
    const credentialSecret = parseTrackedHighEntropySecret(credentialSecretBytes);
    const wrongCredentialSecret = parseTrackedHighEntropySecret(wrongCredentialSecretBytes);
    const enrollmentAttemptId = parseEnrollmentAttemptId("expired-revoked-wrong-proof-01");
    const verifier = createDeviceRegistrationVerifier(trackedBufferAlloc(32, 97));
    let uuidCallCount = 0;
    let retainedVerifier: Buffer | undefined;
    let client: PoolClient | undefined;
    let transaction: RollbackTestTransaction | undefined;
    let initialResult: ConsumedInitialEnrollmentResult | undefined;

    try {
      transaction = await beginRollbackTestTransaction(testPool);
      client = transaction.client;
      await seedFixture(client, fixture);
      initialResult = await seedConsumedInitialEnrollmentResult(
        client,
        fixture,
        verifier,
        registrationSecret,
        credentialSecret,
        enrollmentAttemptId,
        {
          completedAtOffset: "-8 days",
          expiresAtOffset: "1 day",
          recoveryExpiresAtOffset: "-1 day",
        },
      );
      await client.query("SET CONSTRAINTS ALL IMMEDIATE");
      await client.query(
        `UPDATE remoteops.device_credentials
         SET state = 'revoked',
             revoked_at = clock_timestamp(),
             revoked_by_user_id = $2
         WHERE id = $1`,
        [initialResult.credentialId, fixture.userId],
      );
      const beforeDenial = await client.query<{
        recovery_is_expired: boolean;
        secret_verifier: Buffer;
        state: string;
        verifier_key_id: string | null;
        verifier_retired_at: Date | null;
      }>(
        `SELECT
           credential.state,
           credential.secret_verifier,
           credential.verifier_key_id,
           credential.verifier_retired_at,
           attempt.recovery_expires_at < clock_timestamp() AS recovery_is_expired
         FROM remoteops.device_credentials AS credential
         JOIN remoteops.completed_registration_attempts AS attempt
           ON attempt.resulting_credential_id = credential.id
         WHERE credential.id = $1
           AND credential.device_id = $2`,
        [initialResult.credentialId, initialResult.deviceId],
      );
      const before = beforeDenial.rows[0];
      if (before === undefined) {
        throw new Error("the expired revoked wrong-proof fixture was not readable");
      }
      retainedVerifier = before.secret_verifier;
      expect(before).toMatchObject({
        recovery_is_expired: true,
        state: "revoked",
        verifier_key_id: verifier.keyId,
        verifier_retired_at: null,
      });
      expect(retainedVerifier).toBeInstanceOf(Buffer);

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
          assetIdHint: parseCanonicalUuid(fixture.assetId),
          deviceCredentialSecret: wrongCredentialSecret,
          enrollmentAttemptId,
          materialSelector: parseCanonicalUuid(fixture.selector),
          registrationSecret,
        }),
        [registrationSecretBytes, credentialSecretBytes, wrongCredentialSecretBytes],
      );

      expect(uuidCallCount).toBe(0);
      expect(transactionRunner.activeSavepointCount()).toBe(0);
      const afterDenial = await client.query<{
        active_bindings: string;
        attempts: string;
        audits: string;
        credential_device_id: string;
        credential_id: string;
        device_id: string;
        recovery_confirmation_audits: string;
        secret_verifier_is_unchanged: boolean;
        state: string;
        verifier_key_id: string | null;
        verifier_retired_at: Date | null;
      }>(
        `SELECT
           credential.id AS credential_id,
           credential.device_id AS credential_device_id,
           attempt.resulting_device_id AS device_id,
           credential.state,
           credential.secret_verifier IS NOT NULL AND credential.secret_verifier = $4::bytea AS secret_verifier_is_unchanged,
           credential.verifier_key_id,
           credential.verifier_retired_at,
           (SELECT count(*)::text FROM remoteops.device_asset_bindings WHERE device_id = $2 AND ended_at IS NULL) AS active_bindings,
           (SELECT count(*)::text FROM remoteops.completed_registration_attempts WHERE registration_record_id = $1) AS attempts,
           (SELECT count(*)::text FROM remoteops.device_lifecycle_audit_events WHERE registration_record_id = $1) AS audits,
           (SELECT count(*)::text FROM remoteops.device_lifecycle_audit_events WHERE registration_record_id = $1 AND event_type = 'idempotent-recovery-confirmed') AS recovery_confirmation_audits
         FROM remoteops.device_credentials AS credential
         JOIN remoteops.completed_registration_attempts AS attempt
           ON attempt.resulting_credential_id = credential.id
         WHERE credential.id = $3::uuid
           AND credential.device_id = $2`,
        [fixture.recordId, initialResult.deviceId, initialResult.credentialId, retainedVerifier],
      );
      expect(afterDenial.rows[0]).toEqual({
        active_bindings: "1",
        attempts: "1",
        audits: "2",
        credential_device_id: initialResult.deviceId,
        credential_id: initialResult.credentialId,
        device_id: initialResult.deviceId,
        recovery_confirmation_audits: "0",
        secret_verifier_is_unchanged: true,
        state: "revoked",
        verifier_key_id: verifier.keyId,
        verifier_retired_at: null,
      });
    } finally {
      retainedVerifier?.fill(0);
      registrationSecretBytes.fill(0);
      credentialSecretBytes.fill(0);
      wrongCredentialSecretBytes.fill(0);
      await transaction?.rollbackAndRelease();
      if (initialResult === undefined) {
        await expectFixtureAbsent(fixture);
      } else {
        await expectFixtureAbsent(fixture, {
          bindingIds: [initialResult.bindingId],
          credentialIds: [initialResult.credentialId],
          deviceIds: [initialResult.deviceId],
        });
      }
    }
  });

  it("rolls an idempotent recovery confirmation audit collision back without translating the database error", async () => {
    const testPool = getPool();

    const fixture = createFixture();
    const collisionAuditId = randomUUID();
    const recoveryConfirmationCorrelationId = randomUUID();
    const unrelatedAuditCorrelationId = randomUUID();
    const registrationSecretBytes = trackedBufferFrom(
      "registration-secret-marker-recovery-confirmation-collision-01",
    );
    const credentialSecretBytes = trackedBufferFrom(
      "credential-secret-marker-recovery-confirmation-collision-01",
    );
    const registrationSecret = parseTrackedHighEntropySecret(registrationSecretBytes);
    const credentialSecret = parseTrackedHighEntropySecret(credentialSecretBytes);
    const enrollmentAttemptId = parseEnrollmentAttemptId("recovery-confirmation-collision-01");
    const verifier = createDeviceRegistrationVerifier(trackedBufferAlloc(32, 98));
    let originalCredentialVerifier: Buffer | undefined;
    let uuidCallCount = 0;
    let client: PoolClient | undefined;
    let transaction: RollbackTestTransaction | undefined;
    let initialResult: ConsumedInitialEnrollmentResult | undefined;

    try {
      transaction = await beginRollbackTestTransaction(testPool);
      client = transaction.client;
      await seedFixture(client, fixture);
      initialResult = await seedConsumedInitialEnrollmentResult(
        client,
        fixture,
        verifier,
        registrationSecret,
        credentialSecret,
        enrollmentAttemptId,
        {
          completedAtOffset: "-1 minute",
          expiresAtOffset: "1 day",
          recoveryExpiresAtOffset: "1 day",
        },
      );
      await client.query("SET CONSTRAINTS ALL IMMEDIATE");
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
         VALUES ($1, $2, 'system', 'registration-material-issued', 'succeeded', 'none', $3)`,
        [collisionAuditId, fixture.organizationId, unrelatedAuditCorrelationId],
      );
      const beforeRecovery = await client.query<{
        binding_id: string;
        completed_at: Date;
        credential_id: string;
        credential_state: string;
        credential_verifier: Buffer;
        credential_verifier_key_id: string | null;
        credential_verifier_retired_at: Date | null;
        collision_actor_kind: string;
        collision_correlation_id: string;
        collision_credential_id: string | null;
        collision_device_id: string | null;
        collision_event_type: string;
        collision_id: string;
        collision_json: string;
        collision_registration_record_id: string | null;
        collision_resulting_attempt_id: string | null;
        device_id: string;
        device_state: string;
        record_consumed_at: Date;
        recovery_confirmation_audits: string;
        recovery_expires_at: Date;
        recovery_is_unexpired: boolean;
        semantic_audit_ids: string[];
        semantic_audit_types: string[];
        semantic_audits_json: string;
      }>(
        `SELECT
           record.consumed_at AS record_consumed_at,
           attempt.completed_at,
           attempt.recovery_expires_at,
           attempt.recovery_expires_at > clock_timestamp() AS recovery_is_unexpired,
           device.id AS device_id,
           device.state AS device_state,
           binding.id AS binding_id,
           credential.id AS credential_id,
           credential.state AS credential_state,
           credential.secret_verifier AS credential_verifier,
           credential.verifier_key_id AS credential_verifier_key_id,
           credential.verifier_retired_at AS credential_verifier_retired_at,
           collision.id AS collision_id,
           to_jsonb(collision)::text AS collision_json,
           collision.actor_kind AS collision_actor_kind,
           collision.event_type AS collision_event_type,
           collision.correlation_id AS collision_correlation_id,
           collision.registration_record_id AS collision_registration_record_id,
           collision.device_id AS collision_device_id,
           collision.credential_id AS collision_credential_id,
           collision.completed_registration_attempt_id AS collision_resulting_attempt_id,
           (SELECT count(*)::text FROM remoteops.device_lifecycle_audit_events WHERE registration_record_id = record.id AND event_type = 'idempotent-recovery-confirmed') AS recovery_confirmation_audits,
           ARRAY(SELECT audit.id::text FROM remoteops.device_lifecycle_audit_events AS audit WHERE audit.registration_record_id = record.id ORDER BY audit.id) AS semantic_audit_ids,
           ARRAY(SELECT audit.event_type FROM remoteops.device_lifecycle_audit_events AS audit WHERE audit.registration_record_id = record.id ORDER BY audit.event_type) AS semantic_audit_types,
           (SELECT jsonb_agg(to_jsonb(audit) ORDER BY audit.id)::text FROM remoteops.device_lifecycle_audit_events AS audit WHERE audit.registration_record_id = record.id) AS semantic_audits_json
         FROM remoteops.device_registration_records AS record
         JOIN remoteops.completed_registration_attempts AS attempt
           ON attempt.organization_id = record.organization_id
          AND attempt.registration_record_id = record.id
         JOIN remoteops.devices AS device
           ON device.id = attempt.resulting_device_id
          AND device.organization_id = record.organization_id
         JOIN remoteops.device_asset_bindings AS binding
           ON binding.organization_id = record.organization_id
          AND binding.device_id = device.id
          AND binding.asset_id = record.intended_asset_id
          AND binding.ended_at IS NULL
         JOIN remoteops.device_credentials AS credential
           ON credential.id = attempt.resulting_credential_id
          AND credential.device_id = device.id
         JOIN remoteops.device_lifecycle_audit_events AS collision
           ON collision.id = $2
         WHERE record.id = $1`,
        [fixture.recordId, collisionAuditId],
      );
      const before = beforeRecovery.rows[0];
      if (before === undefined) {
        throw new Error("the recovery confirmation collision fixture was not readable");
      }
      originalCredentialVerifier = before.credential_verifier;
      expect(before).toMatchObject({
        binding_id: initialResult.bindingId,
        credential_id: initialResult.credentialId,
        credential_state: "active",
        credential_verifier_key_id: verifier.keyId,
        credential_verifier_retired_at: null,
        collision_actor_kind: "system",
        collision_correlation_id: unrelatedAuditCorrelationId,
        collision_credential_id: null,
        collision_device_id: null,
        collision_event_type: "registration-material-issued",
        collision_id: collisionAuditId,
        collision_registration_record_id: null,
        collision_resulting_attempt_id: null,
        device_id: initialResult.deviceId,
        device_state: "active",
        recovery_confirmation_audits: "0",
        recovery_is_unexpired: true,
        semantic_audit_ids: [
          initialResult.credentialIssuedAuditEventId,
          initialResult.completionAuditEventId,
        ].sort(),
        semantic_audit_types: ["credential-issued", "initial-enrollment-completed"],
      });
      expect(originalCredentialVerifier).toBeInstanceOf(Buffer);

      const generatedIds = [collisionAuditId, recoveryConfirmationCorrelationId];
      const transactionRunner = createSavepointTransactionRunner(client);
      const service = createInitialDeviceEnrollmentService({
        transactionRunner,
        uuidFactory: () => {
          uuidCallCount += 1;
          const generatedId = generatedIds.shift();
          if (generatedId === undefined) {
            throw new Error("the recovery confirmation UUID sequence was exhausted");
          }
          return generatedId;
        },
        verifier,
      });

      await expect(
        service.complete({
          assetIdHint: parseCanonicalUuid(fixture.assetId),
          deviceCredentialSecret: credentialSecret,
          enrollmentAttemptId,
          materialSelector: parseCanonicalUuid(fixture.selector),
          registrationSecret,
        }),
      ).rejects.toMatchObject({ code: "23505" });

      expect(uuidCallCount).toBe(2);
      expect(transactionRunner.activeSavepointCount()).toBe(0);
      const afterRecovery = await client.query<{
        binding_id: string;
        completed_at: Date;
        credential_id: string;
        credential_state: string;
        credential_verifier_is_unchanged: boolean;
        credential_verifier_key_id: string | null;
        credential_verifier_retired_at: Date | null;
        collision_actor_kind: string;
        collision_correlation_id: string;
        collision_credential_id: string | null;
        collision_device_id: string | null;
        collision_event_type: string;
        collision_id: string;
        collision_json: string;
        collision_registration_record_id: string | null;
        collision_resulting_attempt_id: string | null;
        device_id: string;
        device_state: string;
        record_consumed_at: Date;
        recovery_confirmation_audits: string;
        recovery_expires_at: Date;
        recovery_is_unexpired: boolean;
        semantic_audit_ids: string[];
        semantic_audit_types: string[];
        semantic_audits_json: string;
      }>(
        `SELECT
           record.consumed_at AS record_consumed_at,
           attempt.completed_at,
           attempt.recovery_expires_at,
           attempt.recovery_expires_at > clock_timestamp() AS recovery_is_unexpired,
           device.id AS device_id,
           device.state AS device_state,
           binding.id AS binding_id,
           credential.id AS credential_id,
           credential.state AS credential_state,
           credential.secret_verifier IS NOT NULL AND credential.secret_verifier = $3::bytea AS credential_verifier_is_unchanged,
           credential.verifier_key_id AS credential_verifier_key_id,
           credential.verifier_retired_at AS credential_verifier_retired_at,
           collision.id AS collision_id,
           to_jsonb(collision)::text AS collision_json,
           collision.actor_kind AS collision_actor_kind,
           collision.event_type AS collision_event_type,
           collision.correlation_id AS collision_correlation_id,
           collision.registration_record_id AS collision_registration_record_id,
           collision.device_id AS collision_device_id,
           collision.credential_id AS collision_credential_id,
           collision.completed_registration_attempt_id AS collision_resulting_attempt_id,
           (SELECT count(*)::text FROM remoteops.device_lifecycle_audit_events WHERE registration_record_id = record.id AND event_type = 'idempotent-recovery-confirmed') AS recovery_confirmation_audits,
           ARRAY(SELECT audit.id::text FROM remoteops.device_lifecycle_audit_events AS audit WHERE audit.registration_record_id = record.id ORDER BY audit.id) AS semantic_audit_ids,
           ARRAY(SELECT audit.event_type FROM remoteops.device_lifecycle_audit_events AS audit WHERE audit.registration_record_id = record.id ORDER BY audit.event_type) AS semantic_audit_types,
           (SELECT jsonb_agg(to_jsonb(audit) ORDER BY audit.id)::text FROM remoteops.device_lifecycle_audit_events AS audit WHERE audit.registration_record_id = record.id) AS semantic_audits_json
         FROM remoteops.device_registration_records AS record
         JOIN remoteops.completed_registration_attempts AS attempt
           ON attempt.organization_id = record.organization_id
          AND attempt.registration_record_id = record.id
         JOIN remoteops.devices AS device
           ON device.id = attempt.resulting_device_id
          AND device.organization_id = record.organization_id
         JOIN remoteops.device_asset_bindings AS binding
           ON binding.organization_id = record.organization_id
          AND binding.device_id = device.id
          AND binding.asset_id = record.intended_asset_id
          AND binding.ended_at IS NULL
         JOIN remoteops.device_credentials AS credential
           ON credential.id = attempt.resulting_credential_id
          AND credential.device_id = device.id
         JOIN remoteops.device_lifecycle_audit_events AS collision
           ON collision.id = $2
         WHERE record.id = $1`,
        [fixture.recordId, collisionAuditId, originalCredentialVerifier],
      );
      expect(afterRecovery.rows[0]).toEqual({
        binding_id: before.binding_id,
        completed_at: before.completed_at,
        credential_id: before.credential_id,
        credential_state: before.credential_state,
        credential_verifier_is_unchanged: true,
        credential_verifier_key_id: before.credential_verifier_key_id,
        credential_verifier_retired_at: before.credential_verifier_retired_at,
        collision_actor_kind: before.collision_actor_kind,
        collision_correlation_id: before.collision_correlation_id,
        collision_credential_id: before.collision_credential_id,
        collision_device_id: before.collision_device_id,
        collision_event_type: before.collision_event_type,
        collision_id: before.collision_id,
        collision_json: before.collision_json,
        collision_registration_record_id: before.collision_registration_record_id,
        collision_resulting_attempt_id: before.collision_resulting_attempt_id,
        device_id: before.device_id,
        device_state: before.device_state,
        record_consumed_at: before.record_consumed_at,
        recovery_confirmation_audits: "0",
        recovery_expires_at: before.recovery_expires_at,
        recovery_is_unexpired: true,
        semantic_audit_ids: before.semantic_audit_ids,
        semantic_audit_types: before.semantic_audit_types,
        semantic_audits_json: before.semantic_audits_json,
      });
    } finally {
      originalCredentialVerifier?.fill(0);
      registrationSecretBytes.fill(0);
      credentialSecretBytes.fill(0);
      await transaction?.rollbackAndRelease();
      if (initialResult === undefined) {
        await expectFixtureAbsent(fixture);
      } else {
        await expectFixtureAbsent(fixture, {
          bindingIds: [initialResult.bindingId],
          credentialIds: [initialResult.credentialId],
          deviceIds: [initialResult.deviceId],
        });
      }
    }
  });

  it("denies consumed recovery with a different valid enrollment attempt ID before confirmation state", async () => {
    const testPool = getPool();

    const fixture = createFixture();
    const registrationSecretBytes = trackedBufferFrom(
      "registration-secret-marker-recovery-attempt-mismatch-01",
    );
    const credentialSecretBytes = trackedBufferFrom(
      "credential-secret-marker-recovery-attempt-mismatch-01",
    );
    const registrationSecret = parseTrackedHighEntropySecret(registrationSecretBytes);
    const credentialSecret = parseTrackedHighEntropySecret(credentialSecretBytes);
    const enrollmentAttemptId = parseEnrollmentAttemptId("exact-recovery-attempt-id-01");
    const differentEnrollmentAttemptId = parseEnrollmentAttemptId(
      "different-recovery-attempt-id-01",
    );
    const verifier = createDeviceRegistrationVerifier(trackedBufferAlloc(32, 82));
    let uuidCallCount = 0;
    let client: PoolClient | undefined;
    let transaction: RollbackTestTransaction | undefined;
    let initialResult: ConsumedInitialEnrollmentResult | undefined;

    try {
      transaction = await beginRollbackTestTransaction(testPool);
      client = transaction.client;
      await seedFixture(client, fixture);
      initialResult = await seedConsumedInitialEnrollmentResult(
        client,
        fixture,
        verifier,
        registrationSecret,
        credentialSecret,
        enrollmentAttemptId,
        {
          completedAtOffset: "-1 minute",
          expiresAtOffset: "1 day",
          recoveryExpiresAtOffset: "1 day",
        },
      );
      await client.query("SET CONSTRAINTS ALL IMMEDIATE");
      const transactionRunner = createSavepointTransactionRunner(client);
      const service = createInitialDeviceEnrollmentService({
        transactionRunner,
        uuidFactory: () => {
          uuidCallCount += 1;
          return randomUUID();
        },
        verifier,
      });

      let recoveryError: unknown;
      let forbiddenRecoveryResult: unknown;
      try {
        forbiddenRecoveryResult = await service.complete({
          assetIdHint: parseCanonicalUuid(fixture.assetId),
          deviceCredentialSecret: credentialSecret,
          enrollmentAttemptId: differentEnrollmentAttemptId,
          materialSelector: parseCanonicalUuid(fixture.selector),
          registrationSecret,
        });
      } catch (error) {
        recoveryError = error;
      }
      if (recoveryError === undefined) {
        const confirmation = await client.query<{ recovery_confirmation_audits: string }>(
          `SELECT count(*)::text AS recovery_confirmation_audits
           FROM remoteops.device_lifecycle_audit_events
           WHERE registration_record_id = $1
             AND event_type = 'idempotent-recovery-confirmed'`,
          [fixture.recordId],
        );
        expect(confirmation.rows[0]).toEqual({ recovery_confirmation_audits: "1" });
        expect(forbiddenRecoveryResult).toEqual({
          credentialId: initialResult.credentialId,
          deviceId: initialResult.deviceId,
        });
        throw new Error(
          "a different valid enrollment attempt ID unexpectedly recovered and inserted one confirmation audit",
        );
      }
      if (!(recoveryError instanceof Error)) {
        throw new Error("the consumed recovery mismatch did not reject with an Error");
      }
      await expectGenericEnrollmentDenial(Promise.reject(recoveryError), [
        registrationSecretBytes,
        credentialSecretBytes,
      ]);

      expect(uuidCallCount).toBe(0);
      expect(transactionRunner.activeSavepointCount()).toBe(0);
      await expectConsumedInitialRecoveryRemainsUnchanged(
        client,
        fixture,
        initialResult,
        enrollmentAttemptId,
      );
    } finally {
      registrationSecretBytes.fill(0);
      credentialSecretBytes.fill(0);
      await transaction?.rollbackAndRelease();
      if (initialResult === undefined) {
        await expectFixtureAbsent(fixture);
      } else {
        await expectFixtureAbsent(fixture, {
          bindingIds: [initialResult.bindingId],
          credentialIds: [initialResult.credentialId],
          deviceIds: [initialResult.deviceId],
        });
      }
    }
  });

  it("denies consumed recovery with a different valid device credential secret before confirmation state", async () => {
    const testPool = getPool();

    const fixture = createFixture();
    const registrationSecretBytes = trackedBufferFrom(
      "registration-secret-marker-recovery-credential-mismatch-01",
    );
    const credentialSecretBytes = trackedBufferFrom(
      "credential-secret-marker-recovery-credential-exact-01",
    );
    const differentCredentialSecretBytes = trackedBufferFrom(
      "credential-secret-marker-recovery-credential-different-01",
    );
    const registrationSecret = parseTrackedHighEntropySecret(registrationSecretBytes);
    const credentialSecret = parseTrackedHighEntropySecret(credentialSecretBytes);
    const differentCredentialSecret = parseTrackedHighEntropySecret(differentCredentialSecretBytes);
    const enrollmentAttemptId = parseEnrollmentAttemptId("exact-recovery-credential-id-01");
    const verifier = createDeviceRegistrationVerifier(trackedBufferAlloc(32, 83));
    let uuidCallCount = 0;
    let client: PoolClient | undefined;
    let transaction: RollbackTestTransaction | undefined;
    let initialResult: ConsumedInitialEnrollmentResult | undefined;

    try {
      transaction = await beginRollbackTestTransaction(testPool);
      client = transaction.client;
      await seedFixture(client, fixture);
      initialResult = await seedConsumedInitialEnrollmentResult(
        client,
        fixture,
        verifier,
        registrationSecret,
        credentialSecret,
        enrollmentAttemptId,
        {
          completedAtOffset: "-1 minute",
          expiresAtOffset: "1 day",
          recoveryExpiresAtOffset: "1 day",
        },
      );
      await client.query("SET CONSTRAINTS ALL IMMEDIATE");
      const transactionRunner = createSavepointTransactionRunner(client);
      const service = createInitialDeviceEnrollmentService({
        transactionRunner,
        uuidFactory: () => {
          uuidCallCount += 1;
          return randomUUID();
        },
        verifier,
      });

      let recoveryError: unknown;
      let forbiddenRecoveryResult: unknown;
      try {
        forbiddenRecoveryResult = await service.complete({
          assetIdHint: parseCanonicalUuid(fixture.assetId),
          deviceCredentialSecret: differentCredentialSecret,
          enrollmentAttemptId,
          materialSelector: parseCanonicalUuid(fixture.selector),
          registrationSecret,
        });
      } catch (error) {
        recoveryError = error;
      }
      if (recoveryError === undefined) {
        const confirmation = await client.query<{ recovery_confirmation_audits: string }>(
          `SELECT count(*)::text AS recovery_confirmation_audits
           FROM remoteops.device_lifecycle_audit_events
           WHERE registration_record_id = $1
             AND event_type = 'idempotent-recovery-confirmed'`,
          [fixture.recordId],
        );
        expect(confirmation.rows[0]).toEqual({ recovery_confirmation_audits: "1" });
        expect(forbiddenRecoveryResult).toEqual({
          credentialId: initialResult.credentialId,
          deviceId: initialResult.deviceId,
        });
        throw new Error(
          "a different valid device credential secret unexpectedly recovered and inserted one confirmation audit",
        );
      }
      if (!(recoveryError instanceof Error)) {
        throw new Error("the consumed recovery mismatch did not reject with an Error");
      }
      await expectGenericEnrollmentDenial(Promise.reject(recoveryError), [
        registrationSecretBytes,
        credentialSecretBytes,
        differentCredentialSecretBytes,
      ]);

      expect(uuidCallCount).toBe(0);
      expect(transactionRunner.activeSavepointCount()).toBe(0);
      await expectConsumedInitialRecoveryRemainsUnchanged(
        client,
        fixture,
        initialResult,
        enrollmentAttemptId,
      );
    } finally {
      registrationSecretBytes.fill(0);
      credentialSecretBytes.fill(0);
      differentCredentialSecretBytes.fill(0);
      await transaction?.rollbackAndRelease();
      if (initialResult === undefined) {
        await expectFixtureAbsent(fixture);
      } else {
        await expectFixtureAbsent(fixture, {
          bindingIds: [initialResult.bindingId],
          credentialIds: [initialResult.credentialId],
          deviceIds: [initialResult.deviceId],
        });
      }
    }
  });

  it("supplemental characterization denies a wrong registration secret for an otherwise exact consumed recovery", async () => {
    const testPool = getPool();

    const fixture = createFixture();
    const registrationSecretBytes = trackedBufferFrom(
      "registration-secret-marker-recovery-wrong-registration-01",
    );
    const wrongRegistrationSecretBytes = trackedBufferFrom(
      "registration-secret-marker-recovery-wrong-registration-02",
    );
    const credentialSecretBytes = trackedBufferFrom(
      "credential-secret-marker-recovery-wrong-registration-01",
    );
    const registrationSecret = parseTrackedHighEntropySecret(registrationSecretBytes);
    const wrongRegistrationSecret = parseTrackedHighEntropySecret(wrongRegistrationSecretBytes);
    const credentialSecret = parseTrackedHighEntropySecret(credentialSecretBytes);
    const enrollmentAttemptId = parseEnrollmentAttemptId("exact-recovery-wrong-registration-01");
    const verifier = createDeviceRegistrationVerifier(trackedBufferAlloc(32, 84));
    let uuidCallCount = 0;
    let client: PoolClient | undefined;
    let transaction: RollbackTestTransaction | undefined;
    let initialResult: ConsumedInitialEnrollmentResult | undefined;

    try {
      transaction = await beginRollbackTestTransaction(testPool);
      client = transaction.client;
      await seedFixture(client, fixture);
      initialResult = await seedConsumedInitialEnrollmentResult(
        client,
        fixture,
        verifier,
        registrationSecret,
        credentialSecret,
        enrollmentAttemptId,
        {
          completedAtOffset: "-1 minute",
          expiresAtOffset: "1 day",
          recoveryExpiresAtOffset: "1 day",
        },
      );
      await client.query("SET CONSTRAINTS ALL IMMEDIATE");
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
          assetIdHint: parseCanonicalUuid(fixture.assetId),
          deviceCredentialSecret: credentialSecret,
          enrollmentAttemptId,
          materialSelector: parseCanonicalUuid(fixture.selector),
          registrationSecret: wrongRegistrationSecret,
        }),
        [registrationSecretBytes, wrongRegistrationSecretBytes, credentialSecretBytes],
      );

      expect(uuidCallCount).toBe(0);
      expect(transactionRunner.activeSavepointCount()).toBe(0);
      await expectConsumedInitialRecoveryRemainsUnchanged(
        client,
        fixture,
        initialResult,
        enrollmentAttemptId,
      );
    } finally {
      registrationSecretBytes.fill(0);
      wrongRegistrationSecretBytes.fill(0);
      credentialSecretBytes.fill(0);
      await transaction?.rollbackAndRelease();
      if (initialResult === undefined) {
        await expectFixtureAbsent(fixture);
      } else {
        await expectFixtureAbsent(fixture, {
          bindingIds: [initialResult.bindingId],
          credentialIds: [initialResult.credentialId],
          deviceIds: [initialResult.deviceId],
        });
      }
    }
  });

  it("supplemental characterization denies different active same-organization and cross-tenant asset hints for exact consumed recovery", async () => {
    const testPool = getPool();

    const fixture = createFixture();
    const crossTenantFixture = createFixture();
    const sameOrganizationAssetId = randomUUID();
    const registrationSecretBytes = trackedBufferFrom(
      "registration-secret-marker-recovery-asset-hints-01",
    );
    const credentialSecretBytes = trackedBufferFrom(
      "credential-secret-marker-recovery-asset-hints-01",
    );
    const enrollmentAttemptId = parseEnrollmentAttemptId("exact-recovery-asset-hints-01");
    const verifier = createDeviceRegistrationVerifier(trackedBufferAlloc(32, 85));
    let uuidCallCount = 0;
    let client: PoolClient | undefined;
    let transaction: RollbackTestTransaction | undefined;
    let initialResult: ConsumedInitialEnrollmentResult | undefined;

    try {
      transaction = await beginRollbackTestTransaction(testPool);
      client = transaction.client;
      await seedFixture(client, fixture);
      await seedFixture(client, crossTenantFixture);
      await client.query(
        `INSERT INTO remoteops.assets (id, organization_id, display_name, is_active)
         VALUES ($1, $2, 'Device recovery same-organization alternate asset', true)`,
        [sameOrganizationAssetId, fixture.organizationId],
      );
      const registrationSecretForSeed = parseTrackedHighEntropySecret(registrationSecretBytes);
      const credentialSecretForSeed = parseTrackedHighEntropySecret(credentialSecretBytes);
      try {
        initialResult = await seedConsumedInitialEnrollmentResult(
          client,
          fixture,
          verifier,
          registrationSecretForSeed,
          credentialSecretForSeed,
          enrollmentAttemptId,
          {
            completedAtOffset: "-1 minute",
            expiresAtOffset: "1 day",
            recoveryExpiresAtOffset: "1 day",
          },
        );
      } finally {
        disposeHighEntropySecret(registrationSecretForSeed);
        disposeHighEntropySecret(credentialSecretForSeed);
      }
      await client.query("SET CONSTRAINTS ALL IMMEDIATE");
      const transactionRunner = createSavepointTransactionRunner(client);
      const service = createInitialDeviceEnrollmentService({
        transactionRunner,
        uuidFactory: () => {
          uuidCallCount += 1;
          return randomUUID();
        },
        verifier,
      });

      for (const assetHint of [sameOrganizationAssetId, crossTenantFixture.assetId]) {
        await expectGenericEnrollmentDenial(
          service.complete({
            assetIdHint: parseCanonicalUuid(assetHint),
            deviceCredentialSecret: parseTrackedHighEntropySecret(credentialSecretBytes),
            enrollmentAttemptId,
            materialSelector: parseCanonicalUuid(fixture.selector),
            registrationSecret: parseTrackedHighEntropySecret(registrationSecretBytes),
          }),
          [registrationSecretBytes, credentialSecretBytes],
        );
        expect(uuidCallCount).toBe(0);
        expect(transactionRunner.activeSavepointCount()).toBe(0);
        await expectConsumedInitialRecoveryRemainsUnchanged(
          client,
          fixture,
          initialResult,
          enrollmentAttemptId,
        );
      }
    } finally {
      registrationSecretBytes.fill(0);
      credentialSecretBytes.fill(0);
      await transaction?.rollbackAndRelease();
      if (initialResult === undefined) {
        await expectFixtureAbsent(fixture, { additionalAssetIds: [sameOrganizationAssetId] });
      } else {
        await expectFixtureAbsent(fixture, {
          additionalAssetIds: [sameOrganizationAssetId],
          bindingIds: [initialResult.bindingId],
          credentialIds: [initialResult.credentialId],
          deviceIds: [initialResult.deviceId],
        });
      }
      await expectFixtureAbsent(crossTenantFixture);
    }
  });

  it.each([
    {
      deviceState: "invalid",
      expectedBindingIsActive: true,
      name: "an invalid Device",
    },
    {
      deviceState: "active",
      expectedBindingIsActive: false,
      name: "an ended binding",
    },
  ])(
    "supplemental characterization denies exact consumed recovery for $name",
    async (caseInput) => {
      const testPool = getPool();

      const fixture = createFixture();
      const unavailableDeviceId = randomUUID();
      const unavailableBindingId = randomUUID();
      const registrationSecretBytes = trackedBufferFrom(
        "registration-secret-marker-recovery-lock-unavailable-01",
      );
      const credentialSecretBytes = trackedBufferFrom(
        "credential-secret-marker-recovery-lock-unavailable-01",
      );
      const registrationSecret = parseTrackedHighEntropySecret(registrationSecretBytes);
      const credentialSecret = parseTrackedHighEntropySecret(credentialSecretBytes);
      const enrollmentAttemptId = parseEnrollmentAttemptId("exact-recovery-lock-unavailable-01");
      const verifier = createDeviceRegistrationVerifier(trackedBufferAlloc(32, 86));
      let uuidCallCount = 0;
      let client: PoolClient | undefined;
      let transaction: RollbackTestTransaction | undefined;
      let initialResult: ConsumedInitialEnrollmentResult | undefined;

      try {
        transaction = await beginRollbackTestTransaction(testPool);
        client = transaction.client;
        await seedFixture(client, fixture);
        initialResult = await seedConsumedInitialEnrollmentResult(
          client,
          fixture,
          verifier,
          registrationSecret,
          credentialSecret,
          enrollmentAttemptId,
          {
            completedAtOffset: "-1 minute",
            expiresAtOffset: "1 day",
            recoveryExpiresAtOffset: "1 day",
          },
        );
        await client.query("SET CONSTRAINTS ALL IMMEDIATE");
        if (caseInput.deviceState === "invalid") {
          await client.query(
            `INSERT INTO remoteops.devices (
             id,
             organization_id,
             state,
             invalidated_at,
             invalidated_by_user_id
           )
           VALUES ($1, $2, 'invalid', clock_timestamp(), $3)`,
            [unavailableDeviceId, fixture.organizationId, fixture.userId],
          );
          await client.query(
            `INSERT INTO remoteops.device_asset_bindings (id, organization_id, device_id, asset_id)
           VALUES ($1, $2, $3, $4)`,
            [unavailableBindingId, fixture.organizationId, unavailableDeviceId, fixture.assetId],
          );
        } else {
          await client.query(
            "INSERT INTO remoteops.devices (id, organization_id, state) VALUES ($1, $2, 'active')",
            [unavailableDeviceId, fixture.organizationId],
          );
          await client.query(
            `INSERT INTO remoteops.device_asset_bindings (
             id,
             organization_id,
             device_id,
             asset_id,
             activated_at,
             ended_at
           )
           VALUES ($1, $2, $3, $4, clock_timestamp() - INTERVAL '1 minute', clock_timestamp())`,
            [unavailableBindingId, fixture.organizationId, unavailableDeviceId, fixture.assetId],
          );
        }
        const transactionRunner = createRedirectingDeviceBindingLockTransactionRunner(
          client,
          unavailableDeviceId,
        );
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
            assetIdHint: parseCanonicalUuid(fixture.assetId),
            deviceCredentialSecret: credentialSecret,
            enrollmentAttemptId,
            materialSelector: parseCanonicalUuid(fixture.selector),
            registrationSecret,
          }),
          [registrationSecretBytes, credentialSecretBytes],
        );

        expect(uuidCallCount).toBe(0);
        expect(transactionRunner.activeSavepointCount()).toBe(0);
        await expectConsumedInitialRecoveryRemainsUnchanged(
          client,
          fixture,
          initialResult,
          enrollmentAttemptId,
          { activeBindings: "2", devices: "2" },
        );
        const unavailableLifecycle = await client.query<{
          binding_is_active: boolean;
          device_state: string;
        }>(
          `SELECT
           device.state AS device_state,
           binding.ended_at IS NULL AS binding_is_active
         FROM remoteops.devices AS device
         JOIN remoteops.device_asset_bindings AS binding ON binding.device_id = device.id
         WHERE device.id = $1
           AND binding.id = $2`,
          [unavailableDeviceId, unavailableBindingId],
        );
        expect(unavailableLifecycle.rows[0]).toEqual({
          binding_is_active: caseInput.expectedBindingIsActive,
          device_state: caseInput.deviceState,
        });
      } finally {
        registrationSecretBytes.fill(0);
        credentialSecretBytes.fill(0);
        await transaction?.rollbackAndRelease();
        if (initialResult === undefined) {
          await expectFixtureAbsent(fixture, {
            bindingIds: [unavailableBindingId],
            deviceIds: [unavailableDeviceId],
          });
        } else {
          await expectFixtureAbsent(fixture, {
            bindingIds: [initialResult.bindingId, unavailableBindingId],
            credentialIds: [initialResult.credentialId],
            deviceIds: [initialResult.deviceId, unavailableDeviceId],
          });
        }
      }
    },
  );

  it.each([
    { name: "a revoked completed credential", replacement: false },
    { name: "a replaced completed credential with its active successor", replacement: true },
  ])(
    "supplemental characterization denies exact consumed recovery for $name",
    async (caseInput) => {
      const testPool = getPool();

      const fixture = createFixture();
      const successorCredentialId = randomUUID();
      const registrationSecretBytes = trackedBufferFrom(
        "registration-secret-marker-recovery-credential-lifecycle-01",
      );
      const credentialSecretBytes = trackedBufferFrom(
        "credential-secret-marker-recovery-credential-lifecycle-01",
      );
      const successorCredentialSecretBytes = trackedBufferFrom(
        "credential-secret-marker-recovery-current-successor-01",
      );
      const registrationSecret = parseTrackedHighEntropySecret(registrationSecretBytes);
      const credentialSecret = parseTrackedHighEntropySecret(credentialSecretBytes);
      const successorCredentialSecret = parseTrackedHighEntropySecret(
        successorCredentialSecretBytes,
      );
      const enrollmentAttemptId = parseEnrollmentAttemptId(
        "exact-recovery-credential-lifecycle-01",
      );
      const verifier = createDeviceRegistrationVerifier(trackedBufferAlloc(32, 87));
      let successorCredentialVerifier: Buffer | undefined;
      let uuidCallCount = 0;
      let client: PoolClient | undefined;
      let transaction: RollbackTestTransaction | undefined;
      let initialResult: ConsumedInitialEnrollmentResult | undefined;

      try {
        transaction = await beginRollbackTestTransaction(testPool);
        client = transaction.client;
        await seedFixture(client, fixture);
        initialResult = await seedConsumedInitialEnrollmentResult(
          client,
          fixture,
          verifier,
          registrationSecret,
          credentialSecret,
          enrollmentAttemptId,
          {
            completedAtOffset: "-1 minute",
            expiresAtOffset: "1 day",
            recoveryExpiresAtOffset: "1 day",
          },
        );
        await client.query("SET CONSTRAINTS ALL IMMEDIATE");
        await client.query(
          `UPDATE remoteops.device_credentials
         SET state = 'revoked',
             revoked_at = clock_timestamp(),
             revoked_by_user_id = $2
         WHERE id = $1`,
          [initialResult.credentialId, fixture.userId],
        );
        if (caseInput.replacement) {
          successorCredentialVerifier = verifier.createDeviceCredentialVerifier(
            successorCredentialId,
            successorCredentialSecret,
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
           VALUES ($1, $2, $3, $4, 'active', $5)`,
            [
              successorCredentialId,
              initialResult.deviceId,
              successorCredentialVerifier,
              verifier.keyId,
              initialResult.credentialId,
            ],
          );
        }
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
            assetIdHint: parseCanonicalUuid(fixture.assetId),
            deviceCredentialSecret: credentialSecret,
            enrollmentAttemptId,
            materialSelector: parseCanonicalUuid(fixture.selector),
            registrationSecret,
          }),
          [registrationSecretBytes, credentialSecretBytes, successorCredentialSecretBytes],
        );

        expect(uuidCallCount).toBe(0);
        expect(transactionRunner.activeSavepointCount()).toBe(0);
        await expectConsumedInitialRecoveryRemainsUnchanged(
          client,
          fixture,
          initialResult,
          enrollmentAttemptId,
          {
            activeCredentials: caseInput.replacement ? "1" : "0",
            credentialState: "revoked",
            credentials: caseInput.replacement ? "2" : "1",
          },
        );
        const credentialStates = await client.query<{
          id: string;
          is_revocation_attributed: boolean;
          predecessor_credential_id: string | null;
          state: string;
        }>(
          `SELECT
           id,
           state,
           predecessor_credential_id,
           revoked_at IS NOT NULL AND revoked_by_user_id = $2 AS is_revocation_attributed
         FROM remoteops.device_credentials
         WHERE device_id = $1
         ORDER BY predecessor_credential_id NULLS FIRST`,
          [initialResult.deviceId, fixture.userId],
        );
        expect(credentialStates.rows).toEqual(
          caseInput.replacement
            ? [
                {
                  id: initialResult.credentialId,
                  is_revocation_attributed: true,
                  predecessor_credential_id: null,
                  state: "revoked",
                },
                {
                  id: successorCredentialId,
                  is_revocation_attributed: false,
                  predecessor_credential_id: initialResult.credentialId,
                  state: "active",
                },
              ]
            : [
                {
                  id: initialResult.credentialId,
                  is_revocation_attributed: true,
                  predecessor_credential_id: null,
                  state: "revoked",
                },
              ],
        );
      } finally {
        registrationSecretBytes.fill(0);
        credentialSecretBytes.fill(0);
        successorCredentialSecretBytes.fill(0);
        successorCredentialVerifier?.fill(0);
        await transaction?.rollbackAndRelease();
        if (initialResult === undefined) {
          await expectFixtureAbsent(fixture, {
            credentialIds: caseInput.replacement ? [successorCredentialId] : [],
          });
        } else {
          await expectFixtureAbsent(fixture, {
            bindingIds: [initialResult.bindingId],
            credentialIds: caseInput.replacement
              ? [initialResult.credentialId, successorCredentialId]
              : [initialResult.credentialId],
            deviceIds: [initialResult.deviceId],
          });
        }
      }
    },
  );

  it("supplemental characterization permits identical recovery after consumed record expiry while its deadline remains future", async () => {
    const testPool = getPool();

    const fixture = createFixture();
    const registrationSecretBytes = trackedBufferFrom(
      "registration-secret-marker-record-expiry-recovery-01",
    );
    const credentialSecretBytes = trackedBufferFrom(
      "credential-secret-marker-record-expiry-recovery-01",
    );
    const enrollmentAttemptId = parseEnrollmentAttemptId("record-expiry-recovery-try");
    const verifier = createDeviceRegistrationVerifier(trackedBufferAlloc(32, 81));
    let uuidCallCount = 0;
    let client: PoolClient | undefined;
    let transaction: RollbackTestTransaction | undefined;

    try {
      transaction = await beginRollbackTestTransaction(testPool);
      client = transaction.client;
      await seedFixture(client, fixture);
      const registrationSecretForSeed = parseTrackedHighEntropySecret(registrationSecretBytes);
      try {
        await seedInitialRegistrationRecord(client, fixture, verifier, registrationSecretForSeed, {
          expiresAfter: "2 seconds",
        });
      } finally {
        disposeHighEntropySecret(registrationSecretForSeed);
      }
      const transactionRunner = createSavepointTransactionRunner(client);
      const service = createInitialDeviceEnrollmentService({
        transactionRunner,
        uuidFactory: () => {
          uuidCallCount += 1;
          return randomUUID();
        },
        verifier,
      });
      const createEnrollment = () => ({
        assetIdHint: parseCanonicalUuid(fixture.assetId),
        deviceCredentialSecret: parseTrackedHighEntropySecret(credentialSecretBytes),
        enrollmentAttemptId,
        materialSelector: parseCanonicalUuid(fixture.selector),
        registrationSecret: parseTrackedHighEntropySecret(registrationSecretBytes),
      });

      const initialResult = await service.complete(createEnrollment());
      const uuidCallCountAfterInitialEnrollment = uuidCallCount;
      const beforeRecordExpiry = await client.query<{
        record_is_consumed: boolean;
        record_is_unexpired: boolean;
        recovery_is_unexpired: boolean;
      }>(
        `SELECT
           record.consumed_at IS NOT NULL AS record_is_consumed,
           record.expires_at > clock_timestamp() AS record_is_unexpired,
           attempt.recovery_expires_at > clock_timestamp() AS recovery_is_unexpired
         FROM remoteops.device_registration_records AS record
         JOIN remoteops.completed_registration_attempts AS attempt
           ON attempt.organization_id = record.organization_id
          AND attempt.registration_record_id = record.id
         WHERE record.id = $1`,
        [fixture.recordId],
      );
      expect(beforeRecordExpiry.rows[0]).toEqual({
        record_is_consumed: true,
        record_is_unexpired: true,
        recovery_is_unexpired: true,
      });
      expect(transactionRunner.activeSavepointCount()).toBe(0);

      await client.query("SELECT pg_sleep(2.2)");
      const afterRecordExpiry = await client.query<{
        record_is_expired: boolean;
        recovery_is_unexpired: boolean;
      }>(
        `SELECT
           record.expires_at < clock_timestamp() AS record_is_expired,
           attempt.recovery_expires_at > clock_timestamp() AS recovery_is_unexpired
         FROM remoteops.device_registration_records AS record
         JOIN remoteops.completed_registration_attempts AS attempt
           ON attempt.organization_id = record.organization_id
          AND attempt.registration_record_id = record.id
         WHERE record.id = $1`,
        [fixture.recordId],
      );
      expect(afterRecordExpiry.rows[0]).toEqual({
        record_is_expired: true,
        recovery_is_unexpired: true,
      });

      const recoveredResult = await service.complete(createEnrollment());

      expect(recoveredResult).toEqual({
        credentialId: initialResult.credentialId,
        deviceId: initialResult.deviceId,
      });
      expect(uuidCallCount - uuidCallCountAfterInitialEnrollment).toBe(2);
      expect(transactionRunner.activeSavepointCount()).toBe(0);
      expect(
        [registrationSecretBytes, credentialSecretBytes].some((marker) =>
          JSON.stringify({ initialResult, recoveredResult }).includes(marker.toString("utf8")),
        ),
      ).toBe(false);
      await client.query("SET CONSTRAINTS ALL IMMEDIATE");

      const lifecycle = await client.query<{
        active_bindings: string;
        active_credentials: string;
        attempts: string;
        audits: string;
        credentials: string;
        devices: string;
        event_types: string[];
        idempotent_recovery_confirmations: string;
        record_is_consumed: boolean;
        record_is_expired: boolean;
        resulting_credential_id: string;
        resulting_device_id: string;
        recovery_is_unexpired: boolean;
      }>(
        `SELECT
           record.consumed_at IS NOT NULL AS record_is_consumed,
           record.expires_at < clock_timestamp() AS record_is_expired,
           attempt.recovery_expires_at > clock_timestamp() AS recovery_is_unexpired,
           attempt.resulting_device_id,
           attempt.resulting_credential_id,
           (SELECT count(*)::text FROM remoteops.devices WHERE organization_id = $2) AS devices,
           (SELECT count(*)::text FROM remoteops.device_asset_bindings WHERE organization_id = $2 AND ended_at IS NULL) AS active_bindings,
           (SELECT count(*)::text FROM remoteops.device_credentials AS credential JOIN remoteops.devices AS device ON device.id = credential.device_id WHERE device.organization_id = $2) AS credentials,
           (SELECT count(*)::text FROM remoteops.device_credentials AS credential JOIN remoteops.devices AS device ON device.id = credential.device_id WHERE device.organization_id = $2 AND credential.state = 'active') AS active_credentials,
           (SELECT count(*)::text FROM remoteops.completed_registration_attempts WHERE registration_record_id = $1) AS attempts,
           (SELECT count(*)::text FROM remoteops.device_lifecycle_audit_events WHERE registration_record_id = $1) AS audits,
           (SELECT count(*)::text FROM remoteops.device_lifecycle_audit_events WHERE registration_record_id = $1 AND event_type = 'idempotent-recovery-confirmed') AS idempotent_recovery_confirmations,
           ARRAY(SELECT event_type FROM remoteops.device_lifecycle_audit_events WHERE registration_record_id = $1 ORDER BY event_type) AS event_types
         FROM remoteops.device_registration_records AS record
         JOIN remoteops.completed_registration_attempts AS attempt
           ON attempt.organization_id = record.organization_id
          AND attempt.registration_record_id = record.id
         WHERE record.id = $1`,
        [fixture.recordId, fixture.organizationId],
      );
      expect(lifecycle.rows[0]).toEqual({
        active_bindings: "1",
        active_credentials: "1",
        attempts: "1",
        audits: "3",
        credentials: "1",
        devices: "1",
        event_types: [
          "credential-issued",
          "idempotent-recovery-confirmed",
          "initial-enrollment-completed",
        ],
        idempotent_recovery_confirmations: "1",
        record_is_consumed: true,
        record_is_expired: true,
        recovery_is_unexpired: true,
        resulting_credential_id: initialResult.credentialId,
        resulting_device_id: initialResult.deviceId,
      });
    } finally {
      registrationSecretBytes.fill(0);
      credentialSecretBytes.fill(0);
      await transaction?.rollbackAndRelease();
      await expectFixtureAbsent(fixture);
    }
  });
});
