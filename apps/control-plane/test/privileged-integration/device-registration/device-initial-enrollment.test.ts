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
  createAuditInsertAttemptObserver,
  createFixture,
  createSavepointTransactionRunner,
  expectFixtureAbsent,
  expectGenericEnrollmentDenial,
  expectUnconsumedRecordWithoutLifecycleRows,
  parseTrackedHighEntropySecret,
  seedFixture,
  seedInitialRegistrationRecord,
  trackedBufferAlloc,
  trackedBufferFrom,
  type RollbackTestTransaction,
  useRuntimePool,
} from "./support.js";

describe("initial device enrollment runtime-role flow", () => {
  const getPool = useRuntimePool();

  it("creates one scoped device enrollment through real runtime-role SQL and rolls its fixture back", async () => {
    const testPool = getPool();

    const fixture = createFixture();
    const registrationSecretBytes = trackedBufferFrom(
      "registration-secret-for-integration-test-0001",
    );
    const credentialSecretBytes = trackedBufferFrom(
      "credential-secret-for-integration-test-000001",
    );
    const registrationSecret = parseTrackedHighEntropySecret(registrationSecretBytes);
    const credentialSecret = parseTrackedHighEntropySecret(credentialSecretBytes);
    const enrollmentAttemptId = parseEnrollmentAttemptId("abcdefghijklmnopqrstuv");
    const verifier = createDeviceRegistrationVerifier(trackedBufferAlloc(32, 61));
    let client: PoolClient | undefined;
    let transaction: RollbackTestTransaction | undefined;
    let persistedCredentialVerifiers: Buffer[] = [];
    let persistedMaterialVerifiers: Buffer[] = [];

    try {
      transaction = await beginRollbackTestTransaction(testPool);
      client = transaction.client;
      await seedFixture(client, fixture);
      await seedInitialRegistrationRecord(client, fixture, verifier, registrationSecret);
      const service = createInitialDeviceEnrollmentService({
        transactionRunner: createSavepointTransactionRunner(client),
        uuidFactory: randomUUID,
        verifier,
      });

      const result = await service.complete({
        assetIdHint: parseCanonicalUuid(fixture.assetId),
        deviceCredentialSecret: credentialSecret,
        enrollmentAttemptId,
        materialSelector: parseCanonicalUuid(fixture.selector),
        registrationSecret,
      });

      expect(Object.keys(result).sort()).toEqual(["credentialId", "deviceId"]);
      const returnedResultContainsSyntheticSecretMarker = [
        registrationSecretBytes,
        credentialSecretBytes,
      ].some((marker) => JSON.stringify(result).includes(marker.toString("utf8")));
      expect(returnedResultContainsSyntheticSecretMarker).toBe(false);
      expect(result.deviceId).toMatch(/^[0-9a-f-]{36}$/);
      expect(result.credentialId).toMatch(/^[0-9a-f-]{36}$/);
      await client.query("SET CONSTRAINTS ALL IMMEDIATE");
      const counts = await client.query<{
        attempts: string;
        audits: string;
        bindings: string;
        credentials: string;
        devices: string;
      }>(
        `SELECT
           (SELECT count(*)::text FROM remoteops.devices WHERE organization_id = $1) AS devices,
           (SELECT count(*)::text FROM remoteops.device_asset_bindings WHERE organization_id = $1) AS bindings,
           (SELECT count(*)::text FROM remoteops.device_credentials AS credential JOIN remoteops.devices AS device ON device.id = credential.device_id WHERE device.organization_id = $1) AS credentials,
           (SELECT count(*)::text FROM remoteops.completed_registration_attempts WHERE organization_id = $1) AS attempts,
           (SELECT count(*)::text FROM remoteops.device_lifecycle_audit_events WHERE organization_id = $1) AS audits`,
        [fixture.organizationId],
      );
      expect(counts.rows[0]).toEqual({
        attempts: "1",
        audits: "2",
        bindings: "1",
        credentials: "1",
        devices: "1",
      });
      const persisted = await client.query<{
        attempt_credential_id: string;
        attempt_device_id: string;
        attempt_enrollment_attempt_id: string;
        attempt_id: string;
        attempt_record_id: string;
        binding_asset_id: string;
        binding_is_active: boolean;
        credential_id: string;
        credential_predecessor_id: string | null;
        credential_secret_verifier: Buffer;
        credential_state: string;
        credential_verifier_key_id: string;
        credential_verifier_length: number;
        device_organization_id: string;
        device_state: string;
        expires_after_seconds: string;
        record_is_consumed: boolean;
        record_material_verifier: Buffer;
      }>(
        `SELECT
           device.organization_id AS device_organization_id,
           device.state AS device_state,
           binding.asset_id AS binding_asset_id,
           binding.ended_at IS NULL AS binding_is_active,
           credential.id AS credential_id,
           credential.state AS credential_state,
           credential.predecessor_credential_id AS credential_predecessor_id,
           credential.verifier_key_id AS credential_verifier_key_id,
           credential.secret_verifier AS credential_secret_verifier,
           octet_length(credential.secret_verifier) AS credential_verifier_length,
           record.consumed_at IS NOT NULL AS record_is_consumed,
           record.material_verifier AS record_material_verifier,
           attempt.id AS attempt_id,
           attempt.registration_record_id AS attempt_record_id,
           attempt.enrollment_attempt_id AS attempt_enrollment_attempt_id,
           attempt.resulting_device_id AS attempt_device_id,
           attempt.resulting_credential_id AS attempt_credential_id,
           extract(epoch FROM (attempt.recovery_expires_at - attempt.completed_at))::text AS expires_after_seconds
         FROM remoteops.devices AS device
         JOIN remoteops.device_asset_bindings AS binding ON binding.device_id = device.id AND binding.ended_at IS NULL
         JOIN remoteops.device_credentials AS credential ON credential.device_id = device.id
         JOIN remoteops.completed_registration_attempts AS attempt ON attempt.resulting_device_id = device.id AND attempt.resulting_credential_id = credential.id
         JOIN remoteops.device_registration_records AS record ON record.id = attempt.registration_record_id
         WHERE device.id = $1
           AND binding.asset_id = $2`,
        [result.deviceId, fixture.assetId],
      );
      persistedCredentialVerifiers = persisted.rows.map((row) => row.credential_secret_verifier);
      persistedMaterialVerifiers = persisted.rows.map((row) => row.record_material_verifier);
      expect(persisted.rows).toHaveLength(1);
      const persistedRow = persisted.rows[0];
      if (persistedRow === undefined) {
        throw new Error("the successful enrollment persistence query did not return a row");
      }
      expect({
        attempt_credential_id: persistedRow.attempt_credential_id,
        attempt_device_id: persistedRow.attempt_device_id,
        attempt_enrollment_attempt_id: persistedRow.attempt_enrollment_attempt_id,
        attempt_record_id: persistedRow.attempt_record_id,
        binding_asset_id: persistedRow.binding_asset_id,
        binding_is_active: persistedRow.binding_is_active,
        credential_id: persistedRow.credential_id,
        credential_predecessor_id: persistedRow.credential_predecessor_id,
        credential_state: persistedRow.credential_state,
        credential_verifier_key_id: persistedRow.credential_verifier_key_id,
        credential_verifier_length: persistedRow.credential_verifier_length,
        device_organization_id: persistedRow.device_organization_id,
        device_state: persistedRow.device_state,
        expires_after_seconds: persistedRow.expires_after_seconds,
        record_is_consumed: persistedRow.record_is_consumed,
      }).toEqual({
        attempt_credential_id: result.credentialId,
        attempt_device_id: result.deviceId,
        attempt_enrollment_attempt_id: enrollmentAttemptId,
        attempt_record_id: fixture.recordId,
        binding_asset_id: fixture.assetId,
        binding_is_active: true,
        credential_id: result.credentialId,
        credential_predecessor_id: null,
        credential_state: "active",
        credential_verifier_key_id: "v1",
        credential_verifier_length: 32,
        device_organization_id: fixture.organizationId,
        device_state: "active",
        expires_after_seconds: "604800.000000",
        record_is_consumed: true,
      });
      expect(persistedRow.attempt_id).toMatch(/^[0-9a-f-]{36}$/);
      const persistedVerifierMatchesRawSecret =
        persistedRow.credential_secret_verifier.equals(credentialSecretBytes) ||
        persistedRow.record_material_verifier.equals(registrationSecretBytes);
      expect(persistedVerifierMatchesRawSecret).toBe(false);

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
           event_type,
           outcome,
           reason_code,
           organization_id,
           registration_record_id,
           device_id,
           credential_id,
           completed_registration_attempt_id,
           correlation_id
         FROM remoteops.device_lifecycle_audit_events
         WHERE registration_record_id = $1
         ORDER BY event_type`,
        [fixture.recordId],
      );
      expect(audits.rows).toHaveLength(2);
      const credentialIssuedAudit = audits.rows[0];
      const enrollmentCompletedAudit = audits.rows[1];
      if (credentialIssuedAudit === undefined || enrollmentCompletedAudit === undefined) {
        throw new Error("the successful enrollment audits did not return both finite events");
      }
      expect(credentialIssuedAudit).toEqual({
        actor_kind: "system",
        completed_registration_attempt_id: null,
        correlation_id: enrollmentCompletedAudit.correlation_id,
        credential_id: result.credentialId,
        device_id: result.deviceId,
        event_type: "credential-issued",
        organization_id: fixture.organizationId,
        outcome: "succeeded",
        reason_code: "none",
        registration_record_id: fixture.recordId,
      });
      expect(enrollmentCompletedAudit).toEqual({
        actor_kind: "device",
        completed_registration_attempt_id: persistedRow.attempt_id,
        correlation_id: enrollmentCompletedAudit.correlation_id,
        credential_id: result.credentialId,
        device_id: result.deviceId,
        event_type: "initial-enrollment-completed",
        organization_id: fixture.organizationId,
        outcome: "succeeded",
        reason_code: "none",
        registration_record_id: fixture.recordId,
      });
      expect(enrollmentCompletedAudit.completed_registration_attempt_id).toBeTruthy();
      expect(enrollmentCompletedAudit.correlation_id).toMatch(/^[0-9a-f-]{36}$/);
      const auditValuesContainSyntheticSecretMarker = audits.rows.some((audit) =>
        [registrationSecretBytes, credentialSecretBytes].some((marker) =>
          JSON.stringify(audit).includes(marker.toString("utf8")),
        ),
      );
      expect(auditValuesContainSyntheticSecretMarker).toBe(false);

      const persistedTextSurfaces = await client.query<{
        attempt_json: string;
        audits_json: string;
        binding_json: string;
        credential_json: string;
        device_json: string;
        record_json: string;
      }>(
        `SELECT
           (SELECT to_jsonb(device)::text FROM remoteops.devices AS device WHERE device.id = $1) AS device_json,
           (SELECT to_jsonb(binding)::text FROM remoteops.device_asset_bindings AS binding WHERE binding.device_id = $1 AND binding.ended_at IS NULL) AS binding_json,
           (SELECT to_jsonb(credential)::text FROM remoteops.device_credentials AS credential WHERE credential.id = $2) AS credential_json,
           (SELECT to_jsonb(record)::text FROM remoteops.device_registration_records AS record WHERE record.id = $3) AS record_json,
           (SELECT to_jsonb(attempt)::text FROM remoteops.completed_registration_attempts AS attempt WHERE attempt.registration_record_id = $3) AS attempt_json,
           (SELECT jsonb_agg(to_jsonb(event) ORDER BY event.event_type)::text FROM remoteops.device_lifecycle_audit_events AS event WHERE event.registration_record_id = $3) AS audits_json`,
        [result.deviceId, result.credentialId, fixture.recordId],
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
      for (const persistedCredentialVerifier of persistedCredentialVerifiers) {
        persistedCredentialVerifier.fill(0);
      }
      for (const persistedMaterialVerifier of persistedMaterialVerifiers) {
        persistedMaterialVerifier.fill(0);
      }
      await transaction?.rollbackAndRelease();
      await expectFixtureAbsent(fixture);
    }
  });

  it("denies an unknown selector through the dummy verifier path without creating lifecycle rows", async () => {
    const testPool = getPool();

    const fixture = createFixture();
    const registrationSecretBytes = trackedBufferFrom(
      "registration-secret-for-unknown-selector-0001",
    );
    const credentialSecretBytes = trackedBufferFrom(
      "credential-secret-for-unknown-selector-0000001",
    );
    const registrationSecret = parseTrackedHighEntropySecret(registrationSecretBytes);
    const credentialSecret = parseTrackedHighEntropySecret(credentialSecretBytes);
    const concreteVerifier = createDeviceRegistrationVerifier(trackedBufferAlloc(32, 62));
    let dummyVerificationCount = 0;
    const verifier = {
      ...concreteVerifier,
      verifyUnknownRegistrationMaterialSelector(
        selector: unknown,
        secret: typeof registrationSecret,
      ): false {
        dummyVerificationCount += 1;
        return concreteVerifier.verifyUnknownRegistrationMaterialSelector(selector, secret);
      },
    };
    let client: PoolClient | undefined;
    let transaction: RollbackTestTransaction | undefined;

    try {
      transaction = await beginRollbackTestTransaction(testPool);
      client = transaction.client;
      await seedFixture(client, fixture);
      const service = createInitialDeviceEnrollmentService({
        transactionRunner: createSavepointTransactionRunner(client),
        uuidFactory: randomUUID,
        verifier,
      });

      await expectGenericEnrollmentDenial(
        service.complete({
          deviceCredentialSecret: credentialSecret,
          enrollmentAttemptId: parseEnrollmentAttemptId("bcdefghijklmnopqrstuvw"),
          materialSelector: parseCanonicalUuid(randomUUID()),
          registrationSecret,
        }),
        [registrationSecretBytes, credentialSecretBytes],
      );

      expect(dummyVerificationCount).toBe(1);
      const lifecycleCounts = await client.query<{
        attempts: string;
        audits: string;
        devices: string;
      }>(
        `SELECT
           (SELECT count(*)::text FROM remoteops.devices WHERE organization_id = $1) AS devices,
           (SELECT count(*)::text FROM remoteops.completed_registration_attempts WHERE organization_id = $1) AS attempts,
           (SELECT count(*)::text FROM remoteops.device_lifecycle_audit_events WHERE organization_id = $1) AS audits`,
        [fixture.organizationId],
      );
      expect(lifecycleCounts.rows[0]).toEqual({ attempts: "0", audits: "0", devices: "0" });
    } finally {
      await transaction?.rollbackAndRelease();
      await expectFixtureAbsent(fixture);
    }
  });

  it("denies a wrong registration secret without consuming its record", async () => {
    const testPool = getPool();

    const fixture = createFixture();
    const registrationSecretBytes = trackedBufferFrom("registration-secret-for-wrong-secret-00001");
    const wrongRegistrationSecretBytes = trackedBufferFrom(
      "registration-secret-for-wrong-secret-00002",
    );
    const credentialSecretBytes = trackedBufferFrom("credential-secret-for-wrong-secret-000001");
    const registrationSecret = parseTrackedHighEntropySecret(registrationSecretBytes);
    const wrongRegistrationSecret = parseTrackedHighEntropySecret(wrongRegistrationSecretBytes);
    const credentialSecret = parseTrackedHighEntropySecret(credentialSecretBytes);
    const verifier = createDeviceRegistrationVerifier(trackedBufferAlloc(32, 63));
    let client: PoolClient | undefined;
    let transaction: RollbackTestTransaction | undefined;

    try {
      transaction = await beginRollbackTestTransaction(testPool);
      client = transaction.client;
      await seedFixture(client, fixture);
      await seedInitialRegistrationRecord(client, fixture, verifier, registrationSecret);
      const service = createInitialDeviceEnrollmentService({
        transactionRunner: createSavepointTransactionRunner(client),
        uuidFactory: randomUUID,
        verifier,
      });

      await expectGenericEnrollmentDenial(
        service.complete({
          deviceCredentialSecret: credentialSecret,
          enrollmentAttemptId: parseEnrollmentAttemptId("cdefghijklmnopqrstuvwx"),
          materialSelector: parseCanonicalUuid(fixture.selector),
          registrationSecret: wrongRegistrationSecret,
        }),
        [registrationSecretBytes, wrongRegistrationSecretBytes, credentialSecretBytes],
      );

      await expectUnconsumedRecordWithoutLifecycleRows(client, fixture);
    } finally {
      await transaction?.rollbackAndRelease();
      await expectFixtureAbsent(fixture);
    }
  });

  it("denies an unknown verifier key through equivalent dummy work without consuming its record", async () => {
    const testPool = getPool();

    const fixture = createFixture();
    const registrationSecretBytes = trackedBufferFrom("registration-secret-for-unknown-key-000001");
    const credentialSecretBytes = trackedBufferFrom("credential-secret-for-unknown-key-00000001");
    const registrationSecret = parseTrackedHighEntropySecret(registrationSecretBytes);
    const credentialSecret = parseTrackedHighEntropySecret(credentialSecretBytes);
    const concreteVerifier = createDeviceRegistrationVerifier(trackedBufferAlloc(32, 64));
    let dummyVerificationCount = 0;
    const verifier = {
      ...concreteVerifier,
      verifyUnknownRegistrationMaterialSelector(
        selector: unknown,
        secret: typeof registrationSecret,
      ): false {
        dummyVerificationCount += 1;
        return concreteVerifier.verifyUnknownRegistrationMaterialSelector(selector, secret);
      },
    };
    let client: PoolClient | undefined;
    let transaction: RollbackTestTransaction | undefined;

    try {
      transaction = await beginRollbackTestTransaction(testPool);
      client = transaction.client;
      await seedFixture(client, fixture);
      await seedInitialRegistrationRecord(client, fixture, concreteVerifier, registrationSecret, {
        verifierKeyId: "unknown-key-id",
      });
      const service = createInitialDeviceEnrollmentService({
        transactionRunner: createSavepointTransactionRunner(client),
        uuidFactory: randomUUID,
        verifier,
      });

      await expectGenericEnrollmentDenial(
        service.complete({
          deviceCredentialSecret: credentialSecret,
          enrollmentAttemptId: parseEnrollmentAttemptId("defghijklmnopqrstuvwxy"),
          materialSelector: parseCanonicalUuid(fixture.selector),
          registrationSecret,
        }),
        [registrationSecretBytes, credentialSecretBytes],
      );

      expect(dummyVerificationCount).toBe(1);
      await expectUnconsumedRecordWithoutLifecycleRows(client, fixture);
    } finally {
      await transaction?.rollbackAndRelease();
      await expectFixtureAbsent(fixture);
    }
  });

  it("denies a cross-tenant asset hint before allocating identifiers or creating lifecycle rows", async () => {
    const testPool = getPool();

    const fixture = createFixture();
    const otherTenantFixture = createFixture();
    const registrationSecretBytes = trackedBufferFrom(
      "registration-secret-marker-cross-tenant-00001",
    );
    const credentialSecretBytes = trackedBufferFrom("credential-secret-marker-cross-tenant-00001");
    const registrationSecret = parseTrackedHighEntropySecret(registrationSecretBytes);
    const credentialSecret = parseTrackedHighEntropySecret(credentialSecretBytes);
    const verifier = createDeviceRegistrationVerifier(trackedBufferAlloc(32, 66));
    let uuidCallCount = 0;
    let client: PoolClient | undefined;
    let transaction: RollbackTestTransaction | undefined;

    try {
      transaction = await beginRollbackTestTransaction(testPool);
      client = transaction.client;
      await seedFixture(client, fixture);
      await seedFixture(client, otherTenantFixture);
      await seedInitialRegistrationRecord(client, fixture, verifier, registrationSecret);
      const service = createInitialDeviceEnrollmentService({
        transactionRunner: createSavepointTransactionRunner(client),
        uuidFactory: () => {
          uuidCallCount += 1;
          return randomUUID();
        },
        verifier,
      });

      await expectGenericEnrollmentDenial(
        service.complete({
          assetIdHint: parseCanonicalUuid(otherTenantFixture.assetId),
          deviceCredentialSecret: credentialSecret,
          enrollmentAttemptId: parseEnrollmentAttemptId("fghijklmnopqrstuvwxyz0"),
          materialSelector: parseCanonicalUuid(fixture.selector),
          registrationSecret,
        }),
        [registrationSecretBytes, credentialSecretBytes],
      );

      expect(uuidCallCount).toBe(0);
      await expectUnconsumedRecordWithoutLifecycleRows(client, fixture);
      const secondTenantLifecycleRows = await client.query<{
        attempts: string;
        audits: string;
        bindings: string;
        credentials: string;
        devices: string;
      }>(
        `SELECT
           (SELECT count(*)::text FROM remoteops.devices WHERE organization_id = $1) AS devices,
           (SELECT count(*)::text FROM remoteops.device_asset_bindings WHERE organization_id = $1) AS bindings,
           (SELECT count(*)::text FROM remoteops.device_credentials AS credential JOIN remoteops.devices AS device ON device.id = credential.device_id WHERE device.organization_id = $1) AS credentials,
           (SELECT count(*)::text FROM remoteops.completed_registration_attempts WHERE organization_id = $1) AS attempts,
           (SELECT count(*)::text FROM remoteops.device_lifecycle_audit_events WHERE organization_id = $1) AS audits`,
        [otherTenantFixture.organizationId],
      );
      expect(secondTenantLifecycleRows.rows[0]).toEqual({
        attempts: "0",
        audits: "0",
        bindings: "0",
        credentials: "0",
        devices: "0",
      });
    } finally {
      await transaction?.rollbackAndRelease();
      await expectFixtureAbsent(fixture);
      await expectFixtureAbsent(otherTenantFixture);
    }
  });

  it("supplemental acceptance coverage denies a same-tenant active wrong asset hint before allocating identifiers or creating lifecycle rows", async () => {
    const testPool = getPool();

    const fixture = createFixture();
    const wrongActiveAssetId = randomUUID();
    const registrationSecretBytes = trackedBufferFrom(
      "registration-secret-marker-same-tenant-asset-01",
    );
    const credentialSecretBytes = trackedBufferFrom(
      "credential-secret-marker-same-tenant-asset-01",
    );
    const registrationSecret = parseTrackedHighEntropySecret(registrationSecretBytes);
    const credentialSecret = parseTrackedHighEntropySecret(credentialSecretBytes);
    const verifier = createDeviceRegistrationVerifier(trackedBufferAlloc(32, 70));
    let uuidCallCount = 0;
    let client: PoolClient | undefined;
    let transaction: RollbackTestTransaction | undefined;

    try {
      transaction = await beginRollbackTestTransaction(testPool);
      client = transaction.client;
      await seedFixture(client, fixture);
      await client.query(
        `INSERT INTO remoteops.assets (id, organization_id, display_name, is_active)
         VALUES ($1, $2, 'Device enrollment same-tenant wrong asset', true)`,
        [wrongActiveAssetId, fixture.organizationId],
      );
      await seedInitialRegistrationRecord(client, fixture, verifier, registrationSecret);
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
          assetIdHint: parseCanonicalUuid(wrongActiveAssetId),
          deviceCredentialSecret: credentialSecret,
          enrollmentAttemptId: parseEnrollmentAttemptId("same-tenant-wrong-asset"),
          materialSelector: parseCanonicalUuid(fixture.selector),
          registrationSecret,
        }),
        [registrationSecretBytes, credentialSecretBytes],
      );

      expect(uuidCallCount).toBe(0);
      expect(transactionRunner.activeSavepointCount()).toBe(0);
      await expectUnconsumedRecordWithoutLifecycleRows(client, fixture);
    } finally {
      await transaction?.rollbackAndRelease();
      await expectFixtureAbsent(fixture, { additionalAssetIds: [wrongActiveAssetId] });
    }
  });

  it("denies an inactive authoritative asset before allocating identifiers or reserving an attempt", async () => {
    const testPool = getPool();

    const fixture = createFixture();
    const registrationSecretBytes = trackedBufferFrom(
      "registration-secret-marker-inactive-asset-00001",
    );
    const credentialSecretBytes = trackedBufferFrom(
      "credential-secret-marker-inactive-asset-00001",
    );
    const registrationSecret = parseTrackedHighEntropySecret(registrationSecretBytes);
    const credentialSecret = parseTrackedHighEntropySecret(credentialSecretBytes);
    const verifier = createDeviceRegistrationVerifier(trackedBufferAlloc(32, 67));
    let uuidCallCount = 0;
    let client: PoolClient | undefined;
    let transaction: RollbackTestTransaction | undefined;

    try {
      transaction = await beginRollbackTestTransaction(testPool);
      client = transaction.client;
      await seedFixture(client, fixture, { isActive: false });
      await seedInitialRegistrationRecord(client, fixture, verifier, registrationSecret);
      const service = createInitialDeviceEnrollmentService({
        transactionRunner: createSavepointTransactionRunner(client),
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
          enrollmentAttemptId: parseEnrollmentAttemptId("ghijklmnopqrstuvwxyz01"),
          materialSelector: parseCanonicalUuid(fixture.selector),
          registrationSecret,
        }),
        [registrationSecretBytes, credentialSecretBytes],
      );

      expect(uuidCallCount).toBe(0);
      await expectUnconsumedRecordWithoutLifecycleRows(client, fixture);
    } finally {
      await transaction?.rollbackAndRelease();
      await expectFixtureAbsent(fixture);
    }
  });

  it("denies an expired record after the database clock passes its short positive expiry", async () => {
    const testPool = getPool();

    const fixture = createFixture();
    const registrationSecretBytes = trackedBufferFrom(
      "registration-secret-marker-expired-record-00001",
    );
    const credentialSecretBytes = trackedBufferFrom(
      "credential-secret-marker-expired-record-00001",
    );
    const registrationSecret = parseTrackedHighEntropySecret(registrationSecretBytes);
    const credentialSecret = parseTrackedHighEntropySecret(credentialSecretBytes);
    const verifier = createDeviceRegistrationVerifier(trackedBufferAlloc(32, 68));
    let uuidCallCount = 0;
    let client: PoolClient | undefined;
    let transaction: RollbackTestTransaction | undefined;

    try {
      transaction = await beginRollbackTestTransaction(testPool);
      client = transaction.client;
      await seedFixture(client, fixture);
      await seedInitialRegistrationRecord(client, fixture, verifier, registrationSecret, {
        expiresAfter: "100 milliseconds",
      });
      await client.query("SELECT pg_sleep(0.35)");
      const expiration = await client.query<{ is_expired: boolean }>(
        `SELECT expires_at < clock_timestamp() AS is_expired
         FROM remoteops.device_registration_records
         WHERE id = $1`,
        [fixture.recordId],
      );
      expect(expiration.rows[0]?.is_expired).toBe(true);
      const service = createInitialDeviceEnrollmentService({
        transactionRunner: createSavepointTransactionRunner(client),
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
          enrollmentAttemptId: parseEnrollmentAttemptId("hijklmnopqrstuvwxyz012"),
          materialSelector: parseCanonicalUuid(fixture.selector),
          registrationSecret,
        }),
        [registrationSecretBytes, credentialSecretBytes],
      );

      expect(uuidCallCount).toBe(0);
      await expectUnconsumedRecordWithoutLifecycleRows(client, fixture);
    } finally {
      await transaction?.rollbackAndRelease();
      await expectFixtureAbsent(fixture);
    }
  });

  it("denies a different valid retry after consumption without allocating identifiers or creating lifecycle state", async () => {
    const testPool = getPool();

    const fixture = createFixture();
    const registrationSecretBytes = trackedBufferFrom(
      "registration-secret-marker-consumed-record-0001",
    );
    const firstCredentialSecretBytes = trackedBufferFrom(
      "credential-secret-marker-consumed-first-0001",
    );
    const secondCredentialSecretBytes = trackedBufferFrom(
      "credential-secret-marker-consumed-second-001",
    );
    const firstEnrollmentAttemptId = parseEnrollmentAttemptId("ijklmnopqrstuvwxyz0123");
    const secondEnrollmentAttemptId = parseEnrollmentAttemptId("jklmnopqrstuvwxyz01234");
    const verifier = createDeviceRegistrationVerifier(trackedBufferAlloc(32, 69));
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

      const firstResult = await service.complete({
        assetIdHint: parseCanonicalUuid(fixture.assetId),
        deviceCredentialSecret: parseTrackedHighEntropySecret(firstCredentialSecretBytes),
        enrollmentAttemptId: firstEnrollmentAttemptId,
        materialSelector: parseCanonicalUuid(fixture.selector),
        registrationSecret: parseTrackedHighEntropySecret(registrationSecretBytes),
      });
      const uuidCallCountAfterFirstEnrollment = uuidCallCount;
      expect(transactionRunner.activeSavepointCount()).toBe(0);

      await expectGenericEnrollmentDenial(
        service.complete({
          assetIdHint: parseCanonicalUuid(fixture.assetId),
          deviceCredentialSecret: parseTrackedHighEntropySecret(secondCredentialSecretBytes),
          enrollmentAttemptId: secondEnrollmentAttemptId,
          materialSelector: parseCanonicalUuid(fixture.selector),
          registrationSecret: parseTrackedHighEntropySecret(registrationSecretBytes),
        }),
        [registrationSecretBytes, firstCredentialSecretBytes, secondCredentialSecretBytes],
      );

      const retryGeneratedIdentifiers = uuidCallCount !== uuidCallCountAfterFirstEnrollment;
      expect(retryGeneratedIdentifiers).toBe(false);
      expect(transactionRunner.activeSavepointCount()).toBe(0);
      const persisted = await client.query<{
        attempts: string;
        audits: string;
        binding_asset_id: string;
        bindings: string;
        completed_attempt_id: string;
        completed_credential_id: string;
        completed_device_id: string;
        credentials: string;
        devices: string;
        event_types: string[];
        record_is_consumed: boolean;
      }>(
        `SELECT
           (SELECT consumed_at IS NOT NULL FROM remoteops.device_registration_records WHERE id = $1) AS record_is_consumed,
           (SELECT count(*)::text FROM remoteops.devices WHERE organization_id = $2) AS devices,
           (SELECT count(*)::text FROM remoteops.device_asset_bindings WHERE organization_id = $2 AND ended_at IS NULL) AS bindings,
           (SELECT count(*)::text FROM remoteops.device_credentials AS credential JOIN remoteops.devices AS device ON device.id = credential.device_id WHERE device.organization_id = $2) AS credentials,
           (SELECT count(*)::text FROM remoteops.completed_registration_attempts WHERE registration_record_id = $1) AS attempts,
           (SELECT count(*)::text FROM remoteops.device_lifecycle_audit_events WHERE registration_record_id = $1) AS audits,
           (SELECT asset_id FROM remoteops.device_asset_bindings WHERE device_id = $3 AND ended_at IS NULL) AS binding_asset_id,
           (SELECT enrollment_attempt_id FROM remoteops.completed_registration_attempts WHERE registration_record_id = $1) AS completed_attempt_id,
           (SELECT resulting_device_id FROM remoteops.completed_registration_attempts WHERE registration_record_id = $1) AS completed_device_id,
           (SELECT resulting_credential_id FROM remoteops.completed_registration_attempts WHERE registration_record_id = $1) AS completed_credential_id,
           ARRAY(SELECT event_type FROM remoteops.device_lifecycle_audit_events WHERE registration_record_id = $1 ORDER BY event_type) AS event_types`,
        [fixture.recordId, fixture.organizationId, firstResult.deviceId],
      );
      expect(persisted.rows[0]).toEqual({
        attempts: "1",
        audits: "2",
        binding_asset_id: fixture.assetId,
        bindings: "1",
        completed_attempt_id: firstEnrollmentAttemptId,
        completed_credential_id: firstResult.credentialId,
        completed_device_id: firstResult.deviceId,
        credentials: "1",
        devices: "1",
        event_types: ["credential-issued", "initial-enrollment-completed"],
        record_is_consumed: true,
      });
    } finally {
      registrationSecretBytes.fill(0);
      firstCredentialSecretBytes.fill(0);
      secondCredentialSecretBytes.fill(0);
      await transaction?.rollbackAndRelease();
      await expectFixtureAbsent(fixture);
    }
  });

  it("rolls all business writes back when the credential-issued second audit insert collides", async () => {
    const testPool = getPool();

    const fixture = createFixture();
    const registrationSecret = parseTrackedHighEntropySecret(
      trackedBufferFrom("registration-secret-for-audit-rollback-00001"),
    );
    const credentialSecret = parseTrackedHighEntropySecret(
      trackedBufferFrom("credential-secret-for-audit-rollback-0000001"),
    );
    const verifier = createDeviceRegistrationVerifier(trackedBufferAlloc(32, 65));
    const generatedIds = Array.from({ length: 7 }, () => randomUUID());
    const collidingAuditId = generatedIds[6];
    const auditInsertAttempts = createAuditInsertAttemptObserver();
    let client: PoolClient | undefined;
    let transaction: RollbackTestTransaction | undefined;

    try {
      transaction = await beginRollbackTestTransaction(testPool);
      client = transaction.client;
      await seedFixture(client, fixture);
      await seedInitialRegistrationRecord(client, fixture, verifier, registrationSecret);
      await client.query(
        `INSERT INTO remoteops.device_lifecycle_audit_events (
           id, organization_id, actor_kind, event_type, outcome, reason_code, registration_record_id, correlation_id
         ) VALUES ($1, $2, 'system', 'registration-material-issued', 'succeeded', 'none', $3, $4)`,
        [collidingAuditId, fixture.organizationId, fixture.recordId, randomUUID()],
      );
      const transactionRunner = createSavepointTransactionRunner(client, auditInsertAttempts);
      const service = createInitialDeviceEnrollmentService({
        transactionRunner,
        uuidFactory: () => {
          const id = generatedIds.shift();
          if (id === undefined) {
            throw new Error("test UUID sequence exhausted");
          }
          return id;
        },
        verifier,
      });

      await expect(
        service.complete({
          deviceCredentialSecret: credentialSecret,
          enrollmentAttemptId: parseEnrollmentAttemptId("efghijklmnopqrstuvwxyz"),
          materialSelector: parseCanonicalUuid(fixture.selector),
          registrationSecret,
        }),
      ).rejects.toMatchObject({ code: "23505" });

      expect(auditInsertAttempts.initialEnrollmentCompletedInsertAttemptCount()).toBe(1);
      expect(auditInsertAttempts.credentialIssuedInsertAttemptCount()).toBe(1);
      expect(transactionRunner.activeSavepointCount()).toBe(0);

      const partialRows = await client.query<{
        attempts: string;
        audits: string;
        bindings: string;
        credential_issued_audits: string;
        credentials: string;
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
           ARRAY(SELECT event_type FROM remoteops.device_lifecycle_audit_events WHERE registration_record_id = $1 ORDER BY event_type) AS event_types`,
        [fixture.recordId, fixture.organizationId],
      );
      expect(partialRows.rows[0]).toEqual({
        attempts: "0",
        audits: "1",
        bindings: "0",
        credential_issued_audits: "0",
        credentials: "0",
        devices: "0",
        event_types: ["registration-material-issued"],
        initial_enrollment_completed_audits: "0",
        record_is_unconsumed: true,
      });
    } finally {
      await transaction?.rollbackAndRelease();
      await expectFixtureAbsent(fixture);
    }
  });
});
