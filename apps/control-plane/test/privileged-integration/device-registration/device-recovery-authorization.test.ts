import { randomUUID } from "node:crypto";

import { type PoolClient } from "pg";

import { describe, expect, it } from "vitest";

import { createApp } from "../../../src/app.js";

import { AssetRepository } from "../../../src/inventory/asset-repository.js";

import { SiteRepository } from "../../../src/inventory/site-repository.js";

import { createCredentialRecoveryAuthorizationService } from "../../../src/device-registration/service.js";

import { createDeviceRegistrationVerifier } from "../../../src/device-registration/verifier.js";

import { createMembershipAuthorizationPolicy } from "../../../src/tenant-authorization/policy.js";

import {
  beginRollbackTestTransaction,
  type RollbackTestTransaction,
  createFixture,
  createSavepointTransactionRunner,
  expectFixtureAbsent,
  parseTrackedHighEntropySecret,
  seedFixture,
  seedInitialRegistrationRecord,
  trackedBufferAlloc,
  trackedBufferFrom,
  unavailableCredentialRevocationService,
  useRuntimePool,
} from "./support.js";

describe("trusted operator credential recovery authorization runtime-role flow", () => {
  const getPool = useRuntimePool();

  it("authorizes recovery material through the trusted route and persists one immutable record with one succeeded audit", async () => {
    const testPool = getPool();

    const fixture = createFixture();
    const bindingId = randomUUID();
    const credentialId = randomUUID();
    const deviceId = randomUUID();
    const predecessorVerifier = trackedBufferAlloc(32, 97);
    const verifier = createDeviceRegistrationVerifier(trackedBufferAlloc(32, 98));
    const expiresAt = new Date(Date.now() + 60 * 60 * 1000).toISOString();
    let app: ReturnType<typeof createApp> | undefined;
    let client: PoolClient | undefined;
    let transaction: RollbackTestTransaction | undefined;
    let persistedMaterialVerifier: Buffer | undefined;
    let persistedRecordMaterialVerifier: Buffer | undefined;
    let returnedMaterialSecretBytes: Buffer | undefined;
    let transactionRunner: ReturnType<typeof createSavepointTransactionRunner> | undefined;
    let recoveryMutationStatementCount = 0;
    let uuidCallCount = 0;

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
        [credentialId, deviceId, predecessorVerifier, verifier.keyId],
      );
      const predecessorBefore = await client.query<{
        activated_at: string;
        issued_at: string;
        predecessor_credential_id: string | null;
        revoked_at: string | null;
        revoked_by_user_id: string | null;
        state: string;
        verifier_key_id: string | null;
        verifier_retired_at: string | null;
      }>(
        `SELECT
           credential.activated_at::text,
           credential.issued_at::text,
           credential.predecessor_credential_id,
           credential.revoked_at::text,
           credential.revoked_by_user_id,
           credential.state,
           credential.verifier_key_id,
           credential.verifier_retired_at::text
         FROM remoteops.device_credentials AS credential
         WHERE credential.id = $1
           AND credential.device_id = $2`,
        [credentialId, deviceId],
      );
      const deviceBindingBefore = await client.query<{
        asset_id: string;
        binding_id: string;
        binding_is_active: boolean;
        device_id: string;
        device_state: string;
      }>(
        `SELECT
           device.id AS device_id,
           device.state AS device_state,
           binding.id AS binding_id,
           binding.asset_id,
           binding.ended_at IS NULL AS binding_is_active
         FROM remoteops.devices AS device
         JOIN remoteops.device_asset_bindings AS binding
           ON binding.organization_id = device.organization_id
          AND binding.device_id = device.id
         WHERE device.organization_id = $1
           AND device.id = $2`,
        [fixture.organizationId, deviceId],
      );

      transactionRunner = createSavepointTransactionRunner(client, {
        observe(sqlText: string): void {
          if (
            sqlText.includes("INSERT INTO remoteops.device_registration_records") &&
            sqlText.includes("INSERT INTO remoteops.device_lifecycle_audit_events") &&
            sqlText.includes("'credential-recovery-authorized'")
          ) {
            recoveryMutationStatementCount += 1;
          }
        },
      });
      const credentialRecoveryAuthorizationService = createCredentialRecoveryAuthorizationService({
        transactionRunner,
        uuidFactory: () => {
          uuidCallCount += 1;
          return randomUUID();
        },
        verifier,
      });
      app = createApp({
        assetRepository: new AssetRepository(client),
        authorizationPolicy: createMembershipAuthorizationPolicy(client),
        credentialRecoveryAuthorizationService,
        credentialRevocationService: unavailableCredentialRevocationService,
        registrationMaterialIssuanceService: { issue: () => Promise.resolve(undefined) },
        siteRepository: new SiteRepository(client),
        trustedPrincipalResolver: () => fixture.userId,
      });

      const response = await app.inject({
        method: "POST",
        payload: { expiresAt },
        url: `/organizations/${fixture.organizationId}/devices/${deviceId}/credentials/${credentialId}/recovery-material`,
      });

      expect(response.statusCode).toBe(201);
      const responseBody: unknown = response.json();
      if (
        typeof responseBody !== "object" ||
        responseBody === null ||
        !("materialSecret" in responseBody) ||
        !("materialSelector" in responseBody) ||
        typeof responseBody.materialSecret !== "string" ||
        typeof responseBody.materialSelector !== "string"
      ) {
        throw new Error("the successful recovery authorization response body was malformed");
      }
      const { materialSecret, materialSelector } = responseBody;
      expect(Object.keys(responseBody).sort()).toEqual(["materialSecret", "materialSelector"]);
      expect(materialSelector).toMatch(
        /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
      );
      returnedMaterialSecretBytes = trackedBufferFrom(materialSecret, "base64url");
      expect(returnedMaterialSecretBytes.length).toBe(32);
      const returnedMaterialSecret = parseTrackedHighEntropySecret(returnedMaterialSecretBytes);

      expect(uuidCallCount).toBe(4);
      expect(recoveryMutationStatementCount).toBe(1);
      expect(transactionRunner.activeSavepointCount()).toBe(0);
      await client.query("SET CONSTRAINTS ALL IMMEDIATE");

      const records = await client.query<{
        consumed_at: string | null;
        expires_in_future: boolean;
        id: string;
        intended_asset_id: string;
        issuing_user_id: string;
        material_selector: string;
        material_verifier: Buffer;
        operation: string;
        organization_id: string;
        predecessor_credential_id: string | null;
        target_device_id: string | null;
        verifier_key_id: string;
      }>(
        `SELECT
           record.id,
           record.organization_id,
           record.intended_asset_id,
           record.operation,
           record.target_device_id,
           record.predecessor_credential_id,
           record.material_selector,
           record.material_verifier,
           record.verifier_key_id,
           record.issuing_user_id,
           record.consumed_at::text,
           record.expires_at > clock_timestamp() AS expires_in_future
         FROM remoteops.device_registration_records AS record
         WHERE record.organization_id = $1
           AND record.material_selector = $2`,
        [fixture.organizationId, materialSelector],
      );
      expect(records.rows).toHaveLength(1);
      const record = records.rows[0];
      if (record === undefined) {
        throw new Error("the successful recovery authorization did not return a record");
      }
      persistedRecordMaterialVerifier = record.material_verifier;
      persistedMaterialVerifier = trackedBufferFrom(persistedRecordMaterialVerifier);
      expect(
        verifier.verifyRegistrationMaterialVerifier(
          materialSelector,
          returnedMaterialSecret,
          persistedMaterialVerifier,
        ),
      ).toBe(true);
      expect(record.material_verifier.length).toBe(32);
      expect(JSON.stringify(record).includes(materialSecret)).toBe(false);
      expect({
        consumed_at: record.consumed_at,
        expires_in_future: record.expires_in_future,
        intended_asset_id: record.intended_asset_id,
        issuing_user_id: record.issuing_user_id,
        material_selector: record.material_selector,
        operation: record.operation,
        organization_id: record.organization_id,
        predecessor_credential_id: record.predecessor_credential_id,
        target_device_id: record.target_device_id,
        verifier_key_id: record.verifier_key_id,
      }).toEqual({
        consumed_at: null,
        expires_in_future: true,
        intended_asset_id: fixture.assetId,
        issuing_user_id: fixture.userId,
        material_selector: materialSelector,
        operation: "credential-recovery",
        organization_id: fixture.organizationId,
        predecessor_credential_id: credentialId,
        target_device_id: deviceId,
        verifier_key_id: verifier.keyId,
      });

      const audits = await client.query<{
        actor_kind: string;
        actor_user_id: string | null;
        audit_json: string;
        correlation_id: string;
        credential_id: string | null;
        device_id: string | null;
        event_type: string;
        organization_id: string;
        outcome: string;
        reason_code: string;
        registration_record_id: string | null;
      }>(
        `SELECT
           audit.organization_id,
           audit.actor_kind,
           audit.actor_user_id,
           audit.event_type,
           audit.outcome,
           audit.reason_code,
           audit.registration_record_id,
           audit.device_id,
           audit.credential_id,
           audit.correlation_id,
           row_to_json(audit)::text AS audit_json
         FROM remoteops.device_lifecycle_audit_events AS audit
         WHERE audit.organization_id = $1
           AND audit.registration_record_id = $2
           AND audit.event_type = 'credential-recovery-authorized'`,
        [fixture.organizationId, record.id],
      );
      expect(audits.rows).toHaveLength(1);
      const audit = audits.rows[0];
      if (audit === undefined) {
        throw new Error("the successful recovery authorization did not produce an audit event");
      }
      expect(audit.audit_json.includes(materialSecret)).toBe(false);
      expect(audit.correlation_id).toMatch(
        /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
      );
      expect({
        actor_kind: audit.actor_kind,
        actor_user_id: audit.actor_user_id,
        credential_id: audit.credential_id,
        device_id: audit.device_id,
        event_type: audit.event_type,
        organization_id: audit.organization_id,
        outcome: audit.outcome,
        reason_code: audit.reason_code,
        registration_record_id: audit.registration_record_id,
      }).toEqual({
        actor_kind: "trusted-user",
        actor_user_id: fixture.userId,
        credential_id: credentialId,
        device_id: deviceId,
        event_type: "credential-recovery-authorized",
        organization_id: fixture.organizationId,
        outcome: "succeeded",
        reason_code: "none",
        registration_record_id: record.id,
      });

      const predecessorAfter = await client.query<{
        activated_at: string;
        issued_at: string;
        predecessor_credential_id: string | null;
        revoked_at: string | null;
        revoked_by_user_id: string | null;
        state: string;
        verifier_is_original: boolean;
        verifier_key_id: string | null;
        verifier_retired_at: string | null;
      }>(
        `SELECT
           credential.activated_at::text,
           credential.issued_at::text,
           credential.predecessor_credential_id,
           credential.revoked_at::text,
           credential.revoked_by_user_id,
           credential.state,
           credential.secret_verifier = $3 AS verifier_is_original,
           credential.verifier_key_id,
           credential.verifier_retired_at::text
         FROM remoteops.device_credentials AS credential
         WHERE credential.id = $1
           AND credential.device_id = $2`,
        [credentialId, deviceId, predecessorVerifier],
      );
      const predecessorMetadataUnchanged =
        predecessorAfter.rows.length === 1 &&
        predecessorBefore.rows.length === 1 &&
        predecessorAfter.rows[0]?.activated_at === predecessorBefore.rows[0]?.activated_at &&
        predecessorAfter.rows[0]?.issued_at === predecessorBefore.rows[0]?.issued_at &&
        predecessorAfter.rows[0]?.predecessor_credential_id ===
          predecessorBefore.rows[0]?.predecessor_credential_id &&
        predecessorAfter.rows[0]?.revoked_at === predecessorBefore.rows[0]?.revoked_at &&
        predecessorAfter.rows[0]?.revoked_by_user_id ===
          predecessorBefore.rows[0]?.revoked_by_user_id &&
        predecessorAfter.rows[0]?.state === predecessorBefore.rows[0]?.state &&
        predecessorAfter.rows[0]?.verifier_key_id === predecessorBefore.rows[0]?.verifier_key_id &&
        predecessorAfter.rows[0]?.verifier_retired_at ===
          predecessorBefore.rows[0]?.verifier_retired_at &&
        predecessorAfter.rows[0]?.verifier_is_original === true;
      expect(predecessorMetadataUnchanged).toBe(true);
      const activeCredentialCount = await client.query<{
        active_credentials: string;
        credentials: string;
      }>(
        `SELECT
           count(*) FILTER (WHERE credential.state = 'active')::text AS active_credentials,
           count(*)::text AS credentials
         FROM remoteops.device_credentials AS credential
         WHERE credential.device_id = $1`,
        [deviceId],
      );
      expect(activeCredentialCount.rows[0]).toEqual({ active_credentials: "1", credentials: "1" });

      const deviceBindingAfter = await client.query<{
        asset_id: string;
        binding_id: string;
        binding_is_active: boolean;
        device_id: string;
        device_state: string;
      }>(
        `SELECT
           device.id AS device_id,
           device.state AS device_state,
           binding.id AS binding_id,
           binding.asset_id,
           binding.ended_at IS NULL AS binding_is_active
         FROM remoteops.devices AS device
         JOIN remoteops.device_asset_bindings AS binding
           ON binding.organization_id = device.organization_id
          AND binding.device_id = device.id
         WHERE device.organization_id = $1
           AND device.id = $2`,
        [fixture.organizationId, deviceId],
      );
      const deviceAndBindingUnchanged =
        JSON.stringify(deviceBindingAfter.rows) === JSON.stringify(deviceBindingBefore.rows);
      expect(deviceAndBindingUnchanged).toBe(true);
    } finally {
      persistedMaterialVerifier?.fill(0);
      persistedRecordMaterialVerifier?.fill(0);
      predecessorVerifier.fill(0);
      returnedMaterialSecretBytes?.fill(0);
      await app?.close();
      await transaction?.rollbackAndRelease();
      await expectFixtureAbsent(fixture, {
        bindingIds: [bindingId],
        credentialIds: [credentialId],
        deviceIds: [deviceId],
      });
    }
  });

  it("supplemental runtime coverage keeps recovery authorization non-disclosing for representative unavailable targets", async () => {
    const testPool = getPool();

    const fixture = createFixture();
    const foreignFixture = createFixture();
    const endedBindingId = randomUUID();
    const endedCredentialId = randomUUID();
    const endedDeviceId = randomUUID();
    const exactBindingId = randomUUID();
    const exactCredentialId = randomUUID();
    const exactDeviceId = randomUUID();
    const foreignBindingId = randomUUID();
    const foreignCredentialId = randomUUID();
    const foreignDeviceId = randomUUID();
    const inactiveAssetBindingId = randomUUID();
    const inactiveAssetCredentialId = randomUUID();
    const inactiveAssetDeviceId = randomUUID();
    const inactiveAssetId = randomUUID();
    const inactiveDeviceBindingId = randomUUID();
    const inactiveDeviceCredentialId = randomUUID();
    const inactiveDeviceId = randomUUID();
    const otherBindingId = randomUUID();
    const otherCredentialId = randomUUID();
    const otherDeviceId = randomUUID();
    const endedCredentialVerifier = trackedBufferAlloc(32, 101);
    const exactCredentialVerifier = trackedBufferAlloc(32, 102);
    const foreignCredentialVerifier = trackedBufferAlloc(32, 103);
    const inactiveAssetCredentialVerifier = trackedBufferAlloc(32, 104);
    const inactiveDeviceCredentialVerifier = trackedBufferAlloc(32, 105);
    const otherCredentialVerifier = trackedBufferAlloc(32, 106);
    const expiresAt = new Date(Date.now() + 60 * 60 * 1_000).toISOString();
    const verifier = createDeviceRegistrationVerifier(trackedBufferAlloc(32, 107));
    let app: ReturnType<typeof createApp> | undefined;
    let client: PoolClient | undefined;
    let transaction: RollbackTestTransaction | undefined;
    let materialSecretFactoryCalls = 0;
    let transactionRunner: ReturnType<typeof createSavepointTransactionRunner> | undefined;
    let uuidCallCount = 0;

    try {
      transaction = await beginRollbackTestTransaction(testPool);
      client = transaction.client;
      await seedFixture(client, fixture);
      await seedFixture(client, foreignFixture);
      await client.query(
        `INSERT INTO remoteops.assets (id, organization_id, display_name, is_active)
         VALUES ($1, $2, 'Device recovery authorization inactive asset', false)`,
        [inactiveAssetId, fixture.organizationId],
      );
      await client.query(
        "INSERT INTO remoteops.devices (id, organization_id, state) VALUES ($1, $2, 'active')",
        [exactDeviceId, fixture.organizationId],
      );
      await client.query(
        "INSERT INTO remoteops.devices (id, organization_id, state) VALUES ($1, $2, 'active')",
        [otherDeviceId, fixture.organizationId],
      );
      await client.query(
        `INSERT INTO remoteops.devices (
           id,
           organization_id,
           state,
           invalidated_at,
           invalidated_by_user_id
         )
         VALUES ($1, $2, 'invalid', clock_timestamp(), $3)`,
        [inactiveDeviceId, fixture.organizationId, fixture.userId],
      );
      await client.query(
        "INSERT INTO remoteops.devices (id, organization_id, state) VALUES ($1, $2, 'active')",
        [endedDeviceId, fixture.organizationId],
      );
      await client.query(
        "INSERT INTO remoteops.devices (id, organization_id, state) VALUES ($1, $2, 'active')",
        [inactiveAssetDeviceId, fixture.organizationId],
      );
      await client.query(
        "INSERT INTO remoteops.devices (id, organization_id, state) VALUES ($1, $2, 'active')",
        [foreignDeviceId, foreignFixture.organizationId],
      );
      await client.query(
        `INSERT INTO remoteops.device_asset_bindings (id, organization_id, device_id, asset_id)
         VALUES ($1, $2, $3, $4)`,
        [exactBindingId, fixture.organizationId, exactDeviceId, fixture.assetId],
      );
      await client.query(
        `INSERT INTO remoteops.device_asset_bindings (id, organization_id, device_id, asset_id)
         VALUES ($1, $2, $3, $4)`,
        [otherBindingId, fixture.organizationId, otherDeviceId, fixture.assetId],
      );
      await client.query(
        `INSERT INTO remoteops.device_asset_bindings (id, organization_id, device_id, asset_id)
         VALUES ($1, $2, $3, $4)`,
        [inactiveDeviceBindingId, fixture.organizationId, inactiveDeviceId, fixture.assetId],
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
         VALUES ($1, $2, $3, $4, clock_timestamp() - INTERVAL '1 second', clock_timestamp())`,
        [endedBindingId, fixture.organizationId, endedDeviceId, fixture.assetId],
      );
      await client.query(
        `INSERT INTO remoteops.device_asset_bindings (id, organization_id, device_id, asset_id)
         VALUES ($1, $2, $3, $4)`,
        [inactiveAssetBindingId, fixture.organizationId, inactiveAssetDeviceId, inactiveAssetId],
      );
      await client.query(
        `INSERT INTO remoteops.device_asset_bindings (id, organization_id, device_id, asset_id)
         VALUES ($1, $2, $3, $4)`,
        [foreignBindingId, foreignFixture.organizationId, foreignDeviceId, foreignFixture.assetId],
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
         VALUES ($1, $2, $3, 'v1', 'active', NULL)`,
        [exactCredentialId, exactDeviceId, exactCredentialVerifier],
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
         VALUES ($1, $2, $3, 'v1', 'active', NULL)`,
        [otherCredentialId, otherDeviceId, otherCredentialVerifier],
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
         VALUES ($1, $2, $3, 'v1', 'active', NULL)`,
        [inactiveDeviceCredentialId, inactiveDeviceId, inactiveDeviceCredentialVerifier],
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
         VALUES ($1, $2, $3, 'v1', 'active', NULL)`,
        [endedCredentialId, endedDeviceId, endedCredentialVerifier],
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
         VALUES ($1, $2, $3, 'v1', 'active', NULL)`,
        [inactiveAssetCredentialId, inactiveAssetDeviceId, inactiveAssetCredentialVerifier],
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
         VALUES ($1, $2, $3, 'v1', 'active', NULL)`,
        [foreignCredentialId, foreignDeviceId, foreignCredentialVerifier],
      );

      transactionRunner = createSavepointTransactionRunner(client);
      const credentialRecoveryAuthorizationService = createCredentialRecoveryAuthorizationService({
        materialSecretFactory: () => {
          materialSecretFactoryCalls += 1;
          throw new Error("unavailable recovery targets must not allocate material secrets");
        },
        transactionRunner,
        uuidFactory: () => {
          uuidCallCount += 1;
          return randomUUID();
        },
        verifier,
      });
      app = createApp({
        assetRepository: new AssetRepository(client),
        authorizationPolicy: createMembershipAuthorizationPolicy(client),
        credentialRecoveryAuthorizationService,
        credentialRevocationService: unavailableCredentialRevocationService,
        registrationMaterialIssuanceService: { issue: () => Promise.resolve(undefined) },
        siteRepository: new SiteRepository(client),
        trustedPrincipalResolver: () => fixture.userId,
      });

      for (const requestTarget of [
        {
          credentialId: foreignCredentialId,
          deviceId: foreignDeviceId,
          organizationId: foreignFixture.organizationId,
        },
        {
          credentialId: randomUUID(),
          deviceId: exactDeviceId,
          organizationId: fixture.organizationId,
        },
        {
          credentialId: inactiveDeviceCredentialId,
          deviceId: inactiveDeviceId,
          organizationId: fixture.organizationId,
        },
        {
          credentialId: endedCredentialId,
          deviceId: endedDeviceId,
          organizationId: fixture.organizationId,
        },
        {
          credentialId: inactiveAssetCredentialId,
          deviceId: inactiveAssetDeviceId,
          organizationId: fixture.organizationId,
        },
        {
          credentialId: otherCredentialId,
          deviceId: exactDeviceId,
          organizationId: fixture.organizationId,
        },
      ]) {
        const response = await app.inject({
          method: "POST",
          payload: { expiresAt },
          url: `/organizations/${requestTarget.organizationId}/devices/${requestTarget.deviceId}/credentials/${requestTarget.credentialId}/recovery-material`,
        });

        expect(response.statusCode).toBe(404);
        expect(response.json()).toEqual({ error: "not found" });
      }

      expect(materialSecretFactoryCalls).toBe(0);
      expect(uuidCallCount).toBe(0);
      expect(transactionRunner.activeSavepointCount()).toBe(0);
      const persisted = await client.query<{
        active_bindings: string;
        active_devices: string;
        fixture_audits: string;
        fixture_records: string;
        foreign_audits: string;
        foreign_records: string;
        revoked_credentials: string;
        total_credentials: string;
      }>(
        `SELECT
           (SELECT count(*)::text FROM remoteops.device_registration_records WHERE organization_id = $1) AS fixture_records,
           (SELECT count(*)::text FROM remoteops.device_lifecycle_audit_events WHERE organization_id = $1) AS fixture_audits,
           (SELECT count(*)::text FROM remoteops.device_registration_records WHERE organization_id = $2) AS foreign_records,
           (SELECT count(*)::text FROM remoteops.device_lifecycle_audit_events WHERE organization_id = $2) AS foreign_audits,
           (SELECT count(*)::text FROM remoteops.devices WHERE organization_id = $1 AND state = 'active') AS active_devices,
           (SELECT count(*)::text FROM remoteops.device_asset_bindings WHERE organization_id = $1 AND ended_at IS NULL) AS active_bindings,
           (SELECT count(*)::text FROM remoteops.device_credentials AS credential JOIN remoteops.devices AS device ON device.id = credential.device_id WHERE device.organization_id = $1) AS total_credentials,
           (SELECT count(*)::text FROM remoteops.device_credentials AS credential JOIN remoteops.devices AS device ON device.id = credential.device_id WHERE device.organization_id = $1 AND credential.state = 'revoked') AS revoked_credentials`,
        [fixture.organizationId, foreignFixture.organizationId],
      );
      expect(persisted.rows).toEqual([
        {
          active_bindings: "4",
          active_devices: "4",
          fixture_audits: "0",
          fixture_records: "0",
          foreign_audits: "0",
          foreign_records: "0",
          revoked_credentials: "0",
          total_credentials: "5",
        },
      ]);
    } finally {
      endedCredentialVerifier.fill(0);
      exactCredentialVerifier.fill(0);
      foreignCredentialVerifier.fill(0);
      inactiveAssetCredentialVerifier.fill(0);
      inactiveDeviceCredentialVerifier.fill(0);
      otherCredentialVerifier.fill(0);
      await app?.close();
      await transaction?.rollbackAndRelease();
      await expectFixtureAbsent(fixture, {
        additionalAssetIds: [inactiveAssetId],
        bindingIds: [
          endedBindingId,
          exactBindingId,
          inactiveAssetBindingId,
          inactiveDeviceBindingId,
          otherBindingId,
        ],
        credentialIds: [
          endedCredentialId,
          exactCredentialId,
          inactiveAssetCredentialId,
          inactiveDeviceCredentialId,
          otherCredentialId,
        ],
        deviceIds: [
          endedDeviceId,
          exactDeviceId,
          inactiveAssetDeviceId,
          inactiveDeviceId,
          otherDeviceId,
        ],
      });
      await expectFixtureAbsent(foreignFixture, {
        bindingIds: [foreignBindingId],
        credentialIds: [foreignCredentialId],
        deviceIds: [foreignDeviceId],
      });
    }
  });

  it("commits one denied recovery audit per stale exact predecessor before returning a sanitized conflict", async () => {
    const testPool = getPool();

    const fixture = createFixture();
    const bindingId = randomUUID();
    const credentialId = randomUUID();
    const deviceId = randomUUID();
    const firstAuditEventId = randomUUID();
    const firstCorrelationId = randomUUID();
    const secondAuditEventId = randomUUID();
    const secondCorrelationId = randomUUID();
    const generatedIds = [
      firstAuditEventId,
      firstCorrelationId,
      secondAuditEventId,
      secondCorrelationId,
    ];
    const predecessorVerifier = trackedBufferAlloc(32, 108);
    const verifier = createDeviceRegistrationVerifier(trackedBufferAlloc(32, 109));
    const expiresAt = new Date(Date.now() + 60 * 60 * 1_000).toISOString();
    let app: ReturnType<typeof createApp> | undefined;
    let client: PoolClient | undefined;
    let transaction: RollbackTestTransaction | undefined;
    let materialSecretFactoryCalls = 0;
    let transactionRunner: ReturnType<typeof createSavepointTransactionRunner> | undefined;
    let uuidCallCount = 0;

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
        [credentialId, deviceId, predecessorVerifier, verifier.keyId],
      );
      await client.query(
        `UPDATE remoteops.device_credentials
         SET state = 'revoked',
             revoked_at = clock_timestamp(),
             revoked_by_user_id = $2
         WHERE id = $1`,
        [credentialId, fixture.userId],
      );
      const predecessorBefore = await client.query<{
        revoked_at: string;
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
           credential.secret_verifier = $3 AS verifier_is_original,
           credential.verifier_key_id,
           credential.verifier_retired_at::text
         FROM remoteops.device_credentials AS credential
         WHERE credential.id = $1
           AND credential.device_id = $2`,
        [credentialId, deviceId, predecessorVerifier],
      );
      const deviceBindingBefore = await client.query<{
        asset_id: string;
        binding_id: string;
        binding_is_active: boolean;
        device_id: string;
        device_state: string;
      }>(
        `SELECT
           device.id AS device_id,
           device.state AS device_state,
           binding.id AS binding_id,
           binding.asset_id,
           binding.ended_at IS NULL AS binding_is_active
         FROM remoteops.devices AS device
         JOIN remoteops.device_asset_bindings AS binding
           ON binding.organization_id = device.organization_id
          AND binding.device_id = device.id
         WHERE device.organization_id = $1
           AND device.id = $2`,
        [fixture.organizationId, deviceId],
      );

      transactionRunner = createSavepointTransactionRunner(client);
      const credentialRecoveryAuthorizationService = createCredentialRecoveryAuthorizationService({
        materialSecretFactory: () => {
          materialSecretFactoryCalls += 1;
          throw new Error("a stale predecessor must not allocate recovery material");
        },
        transactionRunner,
        uuidFactory: () => {
          uuidCallCount += 1;
          const generatedId = generatedIds.shift();
          if (generatedId === undefined) {
            throw new Error("the stale recovery authorization UUID sequence was exhausted");
          }
          return generatedId;
        },
        verifier,
      });
      app = createApp({
        assetRepository: new AssetRepository(client),
        authorizationPolicy: createMembershipAuthorizationPolicy(client),
        credentialRecoveryAuthorizationService,
        credentialRevocationService: unavailableCredentialRevocationService,
        registrationMaterialIssuanceService: { issue: () => Promise.resolve(undefined) },
        siteRepository: new SiteRepository(client),
        trustedPrincipalResolver: () => fixture.userId,
      });

      const firstResponse = await app.inject({
        method: "POST",
        payload: { expiresAt },
        url: `/organizations/${fixture.organizationId}/devices/${deviceId}/credentials/${credentialId}/recovery-material`,
      });
      const secondResponse = await app.inject({
        method: "POST",
        payload: { expiresAt },
        url: `/organizations/${fixture.organizationId}/devices/${deviceId}/credentials/${credentialId}/recovery-material`,
      });
      await client.query("SET CONSTRAINTS ALL IMMEDIATE");

      const persisted = await client.query<{
        denied_audits: string;
        recovery_records: string;
      }>(
        `SELECT
           (SELECT count(*)::text
            FROM remoteops.device_lifecycle_audit_events AS audit
            WHERE audit.organization_id = $1
              AND audit.device_id = $2
              AND audit.credential_id = $3
              AND audit.event_type = 'privileged-lifecycle-transition-denied') AS denied_audits,
           (SELECT count(*)::text
            FROM remoteops.device_registration_records AS record
            WHERE record.organization_id = $1
              AND record.target_device_id = $2
              AND record.predecessor_credential_id = $3
              AND record.operation = 'credential-recovery') AS recovery_records`,
        [fixture.organizationId, deviceId, credentialId],
      );
      const predecessorAfter = await client.query<{
        revoked_at: string;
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
           credential.secret_verifier = $3 AS verifier_is_original,
           credential.verifier_key_id,
           credential.verifier_retired_at::text
         FROM remoteops.device_credentials AS credential
         WHERE credential.id = $1
           AND credential.device_id = $2`,
        [credentialId, deviceId, predecessorVerifier],
      );
      const deviceBindingAfter = await client.query<{
        asset_id: string;
        binding_id: string;
        binding_is_active: boolean;
        device_id: string;
        device_state: string;
      }>(
        `SELECT
           device.id AS device_id,
           device.state AS device_state,
           binding.id AS binding_id,
           binding.asset_id,
           binding.ended_at IS NULL AS binding_is_active
         FROM remoteops.devices AS device
         JOIN remoteops.device_asset_bindings AS binding
           ON binding.organization_id = device.organization_id
          AND binding.device_id = device.id
         WHERE device.organization_id = $1
           AND device.id = $2`,
        [fixture.organizationId, deviceId],
      );

      expect({
        firstResponse: { body: firstResponse.body, statusCode: firstResponse.statusCode },
        materialSecretFactoryCalls,
        persisted: persisted.rows,
        secondResponse: { body: secondResponse.body, statusCode: secondResponse.statusCode },
        transactionSavepoints: transactionRunner.activeSavepointCount(),
        uuidCallCount,
      }).toEqual({
        firstResponse: { body: JSON.stringify({ error: "conflict" }), statusCode: 409 },
        materialSecretFactoryCalls: 0,
        persisted: [{ denied_audits: "2", recovery_records: "0" }],
        secondResponse: { body: JSON.stringify({ error: "conflict" }), statusCode: 409 },
        transactionSavepoints: 0,
        uuidCallCount: 4,
      });
      expect(predecessorAfter.rows).toEqual(predecessorBefore.rows);
      expect(deviceBindingAfter.rows).toEqual(deviceBindingBefore.rows);

      const audits = await client.query<{
        actor_kind: string;
        actor_user_id: string | null;
        correlation_id: string;
        credential_id: string | null;
        device_id: string | null;
        event_type: string;
        id: string;
        organization_id: string;
        outcome: string;
        reason_code: string;
      }>(
        `SELECT
           audit.id,
           audit.organization_id,
           audit.actor_kind,
           audit.actor_user_id,
           audit.event_type,
           audit.outcome,
           audit.reason_code,
           audit.device_id,
           audit.credential_id,
           audit.correlation_id
         FROM remoteops.device_lifecycle_audit_events AS audit
         WHERE audit.id = ANY($1::uuid[])
         ORDER BY CASE audit.id
           WHEN $2::uuid THEN 1
           WHEN $3::uuid THEN 2
         END`,
        [[firstAuditEventId, secondAuditEventId], firstAuditEventId, secondAuditEventId],
      );
      expect(audits.rows).toEqual([
        {
          actor_kind: "trusted-user",
          actor_user_id: fixture.userId,
          correlation_id: firstCorrelationId,
          credential_id: credentialId,
          device_id: deviceId,
          event_type: "privileged-lifecycle-transition-denied",
          id: firstAuditEventId,
          organization_id: fixture.organizationId,
          outcome: "denied",
          reason_code: "precondition-failed",
        },
        {
          actor_kind: "trusted-user",
          actor_user_id: fixture.userId,
          correlation_id: secondCorrelationId,
          credential_id: credentialId,
          device_id: deviceId,
          event_type: "privileged-lifecycle-transition-denied",
          id: secondAuditEventId,
          organization_id: fixture.organizationId,
          outcome: "denied",
          reason_code: "precondition-failed",
        },
      ]);
    } finally {
      predecessorVerifier.fill(0);
      await app?.close();
      await transaction?.rollbackAndRelease();
      await expectFixtureAbsent(fixture, {
        bindingIds: [bindingId],
        credentialIds: [credentialId],
        deviceIds: [deviceId],
      });
    }
  });

  it("characterizes a past recovery expiration as a rolled-back sanitized conflict", async () => {
    const testPool = getPool();

    const fixture = createFixture();
    const bindingId = randomUUID();
    const credentialId = randomUUID();
    const deviceId = randomUUID();
    const materialSecretBytes = trackedBufferAlloc(32, 110);
    const materialSecret = parseTrackedHighEntropySecret(materialSecretBytes);
    const predecessorVerifier = trackedBufferAlloc(32, 111);
    const verifier = createDeviceRegistrationVerifier(trackedBufferAlloc(32, 112));
    const pastExpiresAt = new Date(Date.now() - 60 * 1_000).toISOString();
    let app: ReturnType<typeof createApp> | undefined;
    let client: PoolClient | undefined;
    let transaction: RollbackTestTransaction | undefined;
    let materialSecretFactoryCalls = 0;
    let transactionRunner: ReturnType<typeof createSavepointTransactionRunner> | undefined;
    let uuidCallCount = 0;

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
        [credentialId, deviceId, predecessorVerifier, verifier.keyId],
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
           credential.secret_verifier = $3 AS verifier_is_original,
           credential.verifier_key_id,
           credential.verifier_retired_at::text
         FROM remoteops.device_credentials AS credential
         WHERE credential.id = $1
           AND credential.device_id = $2`,
        [credentialId, deviceId, predecessorVerifier],
      );
      const deviceBindingBefore = await client.query<{
        asset_id: string;
        binding_id: string;
        binding_is_active: boolean;
        device_id: string;
        device_state: string;
      }>(
        `SELECT
           device.id AS device_id,
           device.state AS device_state,
           binding.id AS binding_id,
           binding.asset_id,
           binding.ended_at IS NULL AS binding_is_active
         FROM remoteops.devices AS device
         JOIN remoteops.device_asset_bindings AS binding
           ON binding.organization_id = device.organization_id
          AND binding.device_id = device.id
         WHERE device.organization_id = $1
           AND device.id = $2`,
        [fixture.organizationId, deviceId],
      );

      transactionRunner = createSavepointTransactionRunner(client);
      const credentialRecoveryAuthorizationService = createCredentialRecoveryAuthorizationService({
        materialSecretFactory: () => {
          materialSecretFactoryCalls += 1;
          return materialSecret;
        },
        transactionRunner,
        uuidFactory: () => {
          uuidCallCount += 1;
          return randomUUID();
        },
        verifier,
      });
      app = createApp({
        assetRepository: new AssetRepository(client),
        authorizationPolicy: createMembershipAuthorizationPolicy(client),
        credentialRecoveryAuthorizationService,
        credentialRevocationService: unavailableCredentialRevocationService,
        registrationMaterialIssuanceService: { issue: () => Promise.resolve(undefined) },
        siteRepository: new SiteRepository(client),
        trustedPrincipalResolver: () => fixture.userId,
      });

      const response = await app.inject({
        method: "POST",
        payload: { expiresAt: pastExpiresAt },
        url: `/organizations/${fixture.organizationId}/devices/${deviceId}/credentials/${credentialId}/recovery-material`,
      });
      const materialSecretBase64 = materialSecretBytes.toString("base64url");
      expect(response.statusCode).toBe(409);
      expect(response.json()).toEqual({ error: "conflict" });
      expect(response.body.includes(materialSecretBase64)).toBe(false);
      expect(materialSecretFactoryCalls).toBe(1);
      expect(uuidCallCount).toBe(4);
      expect(transactionRunner.activeSavepointCount()).toBe(0);
      await client.query("SET CONSTRAINTS ALL IMMEDIATE");

      const persisted = await client.query<{ audits: string; records: string }>(
        `SELECT
           (SELECT count(*)::text FROM remoteops.device_registration_records WHERE organization_id = $1) AS records,
           (SELECT count(*)::text FROM remoteops.device_lifecycle_audit_events WHERE organization_id = $1) AS audits`,
        [fixture.organizationId],
      );
      expect(persisted.rows).toEqual([{ audits: "0", records: "0" }]);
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
           credential.secret_verifier = $3 AS verifier_is_original,
           credential.verifier_key_id,
           credential.verifier_retired_at::text
         FROM remoteops.device_credentials AS credential
         WHERE credential.id = $1
           AND credential.device_id = $2`,
        [credentialId, deviceId, predecessorVerifier],
      );
      expect(predecessorAfter.rows).toEqual(predecessorBefore.rows);
      const deviceBindingAfter = await client.query<{
        asset_id: string;
        binding_id: string;
        binding_is_active: boolean;
        device_id: string;
        device_state: string;
      }>(
        `SELECT
           device.id AS device_id,
           device.state AS device_state,
           binding.id AS binding_id,
           binding.asset_id,
           binding.ended_at IS NULL AS binding_is_active
         FROM remoteops.devices AS device
         JOIN remoteops.device_asset_bindings AS binding
           ON binding.organization_id = device.organization_id
          AND binding.device_id = device.id
         WHERE device.organization_id = $1
           AND device.id = $2`,
        [fixture.organizationId, deviceId],
      );
      expect(deviceBindingAfter.rows).toEqual(deviceBindingBefore.rows);
    } finally {
      materialSecretBytes.fill(0);
      predecessorVerifier.fill(0);
      await app?.close();
      await transaction?.rollbackAndRelease();
      await expectFixtureAbsent(fixture, {
        bindingIds: [bindingId],
        credentialIds: [credentialId],
        deviceIds: [deviceId],
      });
    }
  });

  it("rolls recovery authorization back when its final authorized audit collides", async () => {
    const testPool = getPool();

    const fixture = createFixture();
    const foreignFixture = createFixture();
    const bindingId = randomUUID();
    const credentialId = randomUUID();
    const deviceId = randomUUID();
    const generatedRecordId = randomUUID();
    const generatedMaterialSelector = randomUUID();
    const collidingAuditEventId = randomUUID();
    const generatedCorrelationId = randomUUID();
    const generatedIds = [
      generatedRecordId,
      generatedMaterialSelector,
      collidingAuditEventId,
      generatedCorrelationId,
    ];
    const existingRegistrationSecretBytes = trackedBufferFrom(
      "registration-secret-marker-recovery-audit-collision-existing-01",
    );
    const issuedMaterialSecretBytes = trackedBufferFrom(
      "registration-secret-marker-recovery-audit-collision-issued-0001",
    );
    const existingRegistrationSecret = parseTrackedHighEntropySecret(
      existingRegistrationSecretBytes,
    );
    const issuedMaterialSecret = parseTrackedHighEntropySecret(issuedMaterialSecretBytes);
    const predecessorVerifier = trackedBufferAlloc(32, 113);
    const verifier = createDeviceRegistrationVerifier(trackedBufferAlloc(32, 114));
    const expiresAt = new Date(Date.now() + 60 * 60 * 1_000).toISOString();
    let app: ReturnType<typeof createApp> | undefined;
    let client: PoolClient | undefined;
    let transaction: RollbackTestTransaction | undefined;
    let materialSecretFactoryCalls = 0;
    let originalErrorCode: string | undefined;
    let recoveryRecordAndAuditStatementCount = 0;
    let recoveryStatementOnConflictCount = 0;
    let transactionRunner: ReturnType<typeof createSavepointTransactionRunner> | undefined;

    try {
      transaction = await beginRollbackTestTransaction(testPool);
      client = transaction.client;
      await seedFixture(client, fixture);
      await seedFixture(client, foreignFixture);
      await seedInitialRegistrationRecord(
        client,
        foreignFixture,
        verifier,
        existingRegistrationSecret,
      );
      await client.query(
        `INSERT INTO remoteops.device_lifecycle_audit_events (
           id,
           organization_id,
           actor_kind,
           event_type,
           outcome,
           reason_code,
           registration_record_id,
           correlation_id
         )
         VALUES ($1, $2, 'system', 'registration-material-issued', 'succeeded', 'none', $3, $4)`,
        [
          collidingAuditEventId,
          foreignFixture.organizationId,
          foreignFixture.recordId,
          randomUUID(),
        ],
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
        [credentialId, deviceId, predecessorVerifier, verifier.keyId],
      );
      const collisionBefore = await client.query<{
        actor_kind: string;
        correlation_id: string;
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
           audit.event_type,
           audit.outcome,
           audit.reason_code,
           audit.registration_record_id,
           audit.correlation_id
         FROM remoteops.device_lifecycle_audit_events AS audit
         WHERE audit.id = $1`,
        [collidingAuditEventId],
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
           credential.secret_verifier = $3 AS verifier_is_original,
           credential.verifier_key_id,
           credential.verifier_retired_at::text
         FROM remoteops.device_credentials AS credential
         WHERE credential.id = $1
           AND credential.device_id = $2`,
        [credentialId, deviceId, predecessorVerifier],
      );
      const deviceBindingBefore = await client.query<{
        asset_id: string;
        binding_id: string;
        binding_is_active: boolean;
        device_id: string;
        device_state: string;
      }>(
        `SELECT
           device.id AS device_id,
           device.state AS device_state,
           binding.id AS binding_id,
           binding.asset_id,
           binding.ended_at IS NULL AS binding_is_active
         FROM remoteops.devices AS device
         JOIN remoteops.device_asset_bindings AS binding
           ON binding.organization_id = device.organization_id
          AND binding.device_id = device.id
         WHERE device.organization_id = $1
           AND device.id = $2`,
        [fixture.organizationId, deviceId],
      );

      transactionRunner = createSavepointTransactionRunner(client, {
        observe(sqlText: string): void {
          if (
            sqlText.includes("WITH target_device AS") &&
            sqlText.includes("INSERT INTO remoteops.device_registration_records") &&
            sqlText.includes("INSERT INTO remoteops.device_lifecycle_audit_events") &&
            sqlText.includes("'credential-recovery-authorized'")
          ) {
            recoveryRecordAndAuditStatementCount += 1;
            if (sqlText.includes("ON CONFLICT")) {
              recoveryStatementOnConflictCount += 1;
            }
          }
        },
      });
      const credentialRecoveryAuthorizationService = createCredentialRecoveryAuthorizationService({
        materialSecretFactory: () => {
          materialSecretFactoryCalls += 1;
          return issuedMaterialSecret;
        },
        transactionRunner,
        uuidFactory: () => {
          const generatedId = generatedIds.shift();
          if (generatedId === undefined) {
            throw new Error("the recovery final-audit collision UUID sequence was exhausted");
          }
          return generatedId;
        },
        verifier,
      });
      app = createApp({
        assetRepository: new AssetRepository(client),
        authorizationPolicy: createMembershipAuthorizationPolicy(client),
        credentialRecoveryAuthorizationService,
        credentialRevocationService: unavailableCredentialRevocationService,
        registrationMaterialIssuanceService: { issue: () => Promise.resolve(undefined) },
        siteRepository: new SiteRepository(client),
        trustedPrincipalResolver: () => fixture.userId,
      });
      app.addHook("onError", (_request, _reply, error, done) => {
        originalErrorCode = (error as Error & { code?: string }).code;
        done();
      });

      const response = await app.inject({
        method: "POST",
        payload: { expiresAt },
        url: `/organizations/${fixture.organizationId}/devices/${deviceId}/credentials/${credentialId}/recovery-material`,
      });
      const issuedMaterialSecretMarker = issuedMaterialSecretBytes.toString("base64url");
      expect(response.statusCode).toBe(500);
      expect(response.json()).toEqual({
        error: "internal server error",
        reference: expect.stringMatching(/^[0-9a-f]{12}$/) as unknown,
      });
      expect(response.body.includes(issuedMaterialSecretMarker)).toBe(false);
      expect(originalErrorCode).toBe("23505");
      expect(materialSecretFactoryCalls).toBe(1);
      expect(generatedIds).toHaveLength(0);
      expect(recoveryRecordAndAuditStatementCount).toBe(1);
      expect(recoveryStatementOnConflictCount).toBe(0);
      expect(transactionRunner.activeSavepointCount()).toBe(0);
      await client.query("SET CONSTRAINTS ALL IMMEDIATE");

      const lifecycleState = await client.query<{
        colliding_audits: string;
        generated_record_id_rows: string;
        generated_selector_rows: string;
        target_authorized_audits: string;
        target_recovery_records: string;
      }>(
        `SELECT
           (SELECT count(*)::text
            FROM remoteops.device_registration_records AS record
            WHERE record.id = $1) AS generated_record_id_rows,
           (SELECT count(*)::text
            FROM remoteops.device_registration_records AS record
            WHERE record.material_selector = $2) AS generated_selector_rows,
           (SELECT count(*)::text
            FROM remoteops.device_registration_records AS record
            WHERE record.organization_id = $3
              AND record.target_device_id = $4
              AND record.predecessor_credential_id = $5
              AND record.operation = 'credential-recovery') AS target_recovery_records,
           (SELECT count(*)::text
            FROM remoteops.device_lifecycle_audit_events AS audit
            WHERE audit.organization_id = $3
              AND audit.device_id = $4
              AND audit.credential_id = $5
              AND audit.event_type = 'credential-recovery-authorized') AS target_authorized_audits,
           (SELECT count(*)::text
            FROM remoteops.device_lifecycle_audit_events AS audit
            WHERE audit.id = $6) AS colliding_audits`,
        [
          generatedRecordId,
          generatedMaterialSelector,
          fixture.organizationId,
          deviceId,
          credentialId,
          collidingAuditEventId,
        ],
      );
      expect(lifecycleState.rows).toEqual([
        {
          colliding_audits: "1",
          generated_record_id_rows: "0",
          generated_selector_rows: "0",
          target_authorized_audits: "0",
          target_recovery_records: "0",
        },
      ]);
      const collisionAfter = await client.query<{
        actor_kind: string;
        correlation_id: string;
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
           audit.event_type,
           audit.outcome,
           audit.reason_code,
           audit.registration_record_id,
           audit.correlation_id
         FROM remoteops.device_lifecycle_audit_events AS audit
         WHERE audit.id = $1`,
        [collidingAuditEventId],
      );
      expect(collisionAfter.rows).toEqual(collisionBefore.rows);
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
           credential.secret_verifier = $3 AS verifier_is_original,
           credential.verifier_key_id,
           credential.verifier_retired_at::text
         FROM remoteops.device_credentials AS credential
         WHERE credential.id = $1
           AND credential.device_id = $2`,
        [credentialId, deviceId, predecessorVerifier],
      );
      expect(predecessorAfter.rows).toEqual(predecessorBefore.rows);
      const deviceBindingAfter = await client.query<{
        asset_id: string;
        binding_id: string;
        binding_is_active: boolean;
        device_id: string;
        device_state: string;
      }>(
        `SELECT
           device.id AS device_id,
           device.state AS device_state,
           binding.id AS binding_id,
           binding.asset_id,
           binding.ended_at IS NULL AS binding_is_active
         FROM remoteops.devices AS device
         JOIN remoteops.device_asset_bindings AS binding
           ON binding.organization_id = device.organization_id
          AND binding.device_id = device.id
         WHERE device.organization_id = $1
           AND device.id = $2`,
        [fixture.organizationId, deviceId],
      );
      expect(deviceBindingAfter.rows).toEqual(deviceBindingBefore.rows);
      const targetAuditJson = await client.query<{ audit_json: string }>(
        `SELECT COALESCE(jsonb_agg(to_jsonb(audit))::text, '[]') AS audit_json
         FROM remoteops.device_lifecycle_audit_events AS audit
         WHERE audit.organization_id = $1
           AND audit.device_id = $2
           AND audit.credential_id = $3
           AND audit.event_type = 'credential-recovery-authorized'`,
        [fixture.organizationId, deviceId, credentialId],
      );
      expect(targetAuditJson.rows[0]?.audit_json.includes(issuedMaterialSecretMarker)).toBe(false);
    } finally {
      existingRegistrationSecretBytes.fill(0);
      issuedMaterialSecretBytes.fill(0);
      predecessorVerifier.fill(0);
      await app?.close();
      await transaction?.rollbackAndRelease();
      await expectFixtureAbsent(fixture, {
        bindingIds: [bindingId],
        credentialIds: [credentialId],
        deviceIds: [deviceId],
      });
      await expectFixtureAbsent(foreignFixture);
    }
  });
});
