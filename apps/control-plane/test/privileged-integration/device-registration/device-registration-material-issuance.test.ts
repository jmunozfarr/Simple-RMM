import { randomUUID } from "node:crypto";

import { type PoolClient } from "pg";

import { describe, expect, it } from "vitest";

import { createApp } from "../../../src/app.js";

import { AssetRepository } from "../../../src/inventory/asset-repository.js";

import { SiteRepository } from "../../../src/inventory/site-repository.js";

import { createInitialRegistrationMaterialIssuanceService } from "../../../src/device-registration/service.js";

import { createDeviceRegistrationVerifier } from "../../../src/device-registration/verifier.js";

import { createMembershipAuthorizationPolicy } from "../../../src/tenant-authorization/policy.js";

import {
  beginRollbackTestTransaction,
  type RollbackTestTransaction,
  createFixture,
  createSavepointTransactionRunner,
  expectFixtureAbsent,
  parseTrackedHighEntropySecret,
  runDeviceRegistrationTest,
  seedFixture,
  seedInitialRegistrationRecord,
  trackedBufferAlloc,
  trackedBufferFrom,
  unavailableCredentialRecoveryAuthorizationService,
  unavailableCredentialRevocationService,
  useRuntimePool,
} from "./support.js";

describe("device registration material issuance runtime-role flow", () => {
  const getPool = useRuntimePool();

  it("issues one active-asset-bound registration material with lifecycle audit evidence and denies a cross-tenant target", async () => {
    const testPool = getPool();

    const authorizedFixture = createFixture();
    const crossTenantFixture = createFixture();
    const expiresAt = new Date(Date.now() + 60 * 60 * 1_000).toISOString();
    const verifier = createDeviceRegistrationVerifier(trackedBufferAlloc(32, 73));
    let app: ReturnType<typeof createApp> | undefined;
    let client: PoolClient | undefined;
    let transaction: RollbackTestTransaction | undefined;
    let materialSecretBytes: Buffer | undefined;
    let persistedMaterialVerifiers: Buffer[] = [];

    await runDeviceRegistrationTest(
      async () => {
        transaction = await beginRollbackTestTransaction(testPool);
        client = transaction.client;
        await seedFixture(client, authorizedFixture);
        await seedFixture(client, crossTenantFixture);

        const transactionRunner = createSavepointTransactionRunner(client);
        const issuanceService = createInitialRegistrationMaterialIssuanceService({
          transactionRunner,
          uuidFactory: randomUUID,
          verifier,
        });
        app = createApp({
          assetRepository: new AssetRepository(client),
          authorizationPolicy: createMembershipAuthorizationPolicy(client),
          credentialRecoveryAuthorizationService: unavailableCredentialRecoveryAuthorizationService,
          credentialRevocationService: unavailableCredentialRevocationService,
          registrationMaterialIssuanceService: issuanceService,
          siteRepository: new SiteRepository(client),
          trustedPrincipalResolver: () => authorizedFixture.userId,
        });

        const issuedResponse = await app.inject({
          method: "POST",
          payload: { expiresAt },
          url: `/organizations/${authorizedFixture.organizationId}/assets/${authorizedFixture.assetId}/device-registration-material`,
        });

        expect(issuedResponse.statusCode).toBe(201);
        const issuedPayload: unknown = issuedResponse.json();
        if (
          typeof issuedPayload !== "object" ||
          issuedPayload === null ||
          !("materialSelector" in issuedPayload) ||
          typeof issuedPayload.materialSelector !== "string" ||
          !("materialSecret" in issuedPayload) ||
          typeof issuedPayload.materialSecret !== "string"
        ) {
          throw new Error("the registration material response was malformed");
        }
        expect(Object.keys(issuedPayload).sort()).toEqual(["materialSecret", "materialSelector"]);
        const { materialSelector, materialSecret: encodedSecret } = issuedPayload;
        expect(materialSelector).toMatch(/^[0-9a-f-]{36}$/);
        expect(encodedSecret).toMatch(/^[A-Za-z0-9_-]{43}$/);
        const returnedMaterialSecretBytes = trackedBufferFrom(encodedSecret, "base64url");
        materialSecretBytes = returnedMaterialSecretBytes;
        expect(returnedMaterialSecretBytes).toHaveLength(32);
        const materialSecret = parseTrackedHighEntropySecret(returnedMaterialSecretBytes);

        const persisted = await client.query<{
          actor_kind: string;
          actor_user_id: string | null;
          audit_event_type: string;
          audit_outcome: string;
          audit_reason_code: string;
          intended_asset_id: string;
          issuing_user_id: string;
          material_verifier: Buffer;
          operation: string;
          organization_id: string;
          record_is_unconsumed: boolean;
        }>(
          `SELECT
           record.organization_id,
           record.intended_asset_id,
           record.operation,
           record.issuing_user_id,
           record.material_verifier,
           record.consumed_at IS NULL AS record_is_unconsumed,
           audit.actor_kind,
           audit.actor_user_id,
           audit.event_type AS audit_event_type,
           audit.outcome AS audit_outcome,
           audit.reason_code AS audit_reason_code
         FROM remoteops.device_registration_records AS record
         JOIN remoteops.device_lifecycle_audit_events AS audit
           ON audit.organization_id = record.organization_id
          AND audit.registration_record_id = record.id
         WHERE record.material_selector = $1`,
          [materialSelector],
        );
        persistedMaterialVerifiers = persisted.rows.map((row) => row.material_verifier);
        expect(persisted.rows).toHaveLength(1);
        const persistedRow = persisted.rows[0];
        if (persistedRow === undefined) {
          throw new Error("the issued registration record was missing");
        }
        expect({
          actor_kind: persistedRow.actor_kind,
          actor_user_id: persistedRow.actor_user_id,
          audit_event_type: persistedRow.audit_event_type,
          audit_outcome: persistedRow.audit_outcome,
          audit_reason_code: persistedRow.audit_reason_code,
          intended_asset_id: persistedRow.intended_asset_id,
          issuing_user_id: persistedRow.issuing_user_id,
          operation: persistedRow.operation,
          organization_id: persistedRow.organization_id,
          record_is_unconsumed: persistedRow.record_is_unconsumed,
        }).toEqual({
          actor_kind: "trusted-user",
          actor_user_id: authorizedFixture.userId,
          audit_event_type: "registration-material-issued",
          audit_outcome: "succeeded",
          audit_reason_code: "none",
          intended_asset_id: authorizedFixture.assetId,
          issuing_user_id: authorizedFixture.userId,
          operation: "initial-device-enrollment",
          organization_id: authorizedFixture.organizationId,
          record_is_unconsumed: true,
        });
        expect(persistedRow.material_verifier.equals(trackedBufferAlloc(32))).toBe(false);
        expect(
          verifier.verifyRegistrationMaterialVerifier(
            materialSelector,
            materialSecret,
            persistedRow.material_verifier,
          ),
        ).toBe(true);
        expect(persistedRow.material_verifier.equals(returnedMaterialSecretBytes)).toBe(false);
        const secretTextSurfaces = await client.query<{
          audit_json: string;
          record_json: string;
        }>(
          `SELECT
           (SELECT to_jsonb(record)::text FROM remoteops.device_registration_records AS record WHERE record.material_selector = $1) AS record_json,
           (SELECT jsonb_agg(to_jsonb(audit))::text FROM remoteops.device_lifecycle_audit_events AS audit WHERE audit.registration_record_id = (SELECT id FROM remoteops.device_registration_records WHERE material_selector = $1)) AS audit_json`,
          [materialSelector],
        );
        expect(secretTextSurfaces.rows[0]?.record_json).not.toContain(encodedSecret);
        expect(secretTextSurfaces.rows[0]?.audit_json).not.toContain(encodedSecret);

        const crossTenantResponse = await app.inject({
          method: "POST",
          payload: { expiresAt },
          url: `/organizations/${crossTenantFixture.organizationId}/assets/${crossTenantFixture.assetId}/device-registration-material`,
        });
        expect(crossTenantResponse.statusCode).toBe(404);
        expect(crossTenantResponse.json()).toEqual({ error: "not found" });
        const crossTenantLifecycleRows = await client.query<{
          audits: string;
          records: string;
        }>(
          `SELECT
           (SELECT count(*)::text FROM remoteops.device_registration_records WHERE organization_id = $1) AS records,
           (SELECT count(*)::text FROM remoteops.device_lifecycle_audit_events WHERE organization_id = $1) AS audits`,
          [crossTenantFixture.organizationId],
        );
        expect(crossTenantLifecycleRows.rows[0]).toEqual({ audits: "0", records: "0" });
        expect(transactionRunner.activeSavepointCount()).toBe(0);
      },
      () => ({
        app,
        fixtureCleanup: [
          {
            label: "authorized registration-material fixture cleanup",
            operation: () => expectFixtureAbsent(authorizedFixture),
          },
          {
            label: "cross-tenant registration-material fixture cleanup",
            operation: () => expectFixtureAbsent(crossTenantFixture),
          },
        ],
        sensitiveValueCleanup: [
          {
            label: "returned registration-material secret disposal",
            operation: () => materialSecretBytes?.fill(0),
          },
          {
            label: "persisted registration-material verifier disposal",
            operation: () => {
              for (const persistedMaterialVerifier of persistedMaterialVerifiers) {
                persistedMaterialVerifier.fill(0);
              }
            },
          },
        ],
        transaction,
      }),
      "registration-material issuance privileged integration test",
    );
  });

  it("reports a past registration-material expiration as an authorized lifecycle conflict without creating state", async () => {
    const testPool = getPool();

    const fixture = createFixture();
    const expiresAt = new Date(Date.now() - 60 * 60 * 1_000).toISOString();
    const verifier = createDeviceRegistrationVerifier(trackedBufferAlloc(32, 74));
    let app: ReturnType<typeof createApp> | undefined;
    let client: PoolClient | undefined;
    let transaction: RollbackTestTransaction | undefined;

    await runDeviceRegistrationTest(
      async () => {
        transaction = await beginRollbackTestTransaction(testPool);
        client = transaction.client;
        await seedFixture(client, fixture);
        const transactionRunner = createSavepointTransactionRunner(client);
        const issuanceService = createInitialRegistrationMaterialIssuanceService({
          transactionRunner,
          uuidFactory: randomUUID,
          verifier,
        });
        app = createApp({
          assetRepository: new AssetRepository(client),
          authorizationPolicy: createMembershipAuthorizationPolicy(client),
          credentialRecoveryAuthorizationService: unavailableCredentialRecoveryAuthorizationService,
          credentialRevocationService: unavailableCredentialRevocationService,
          registrationMaterialIssuanceService: issuanceService,
          siteRepository: new SiteRepository(client),
          trustedPrincipalResolver: () => fixture.userId,
        });

        const response = await app.inject({
          method: "POST",
          payload: { expiresAt },
          url: `/organizations/${fixture.organizationId}/assets/${fixture.assetId}/device-registration-material`,
        });

        expect(response.statusCode).toBe(409);
        expect(response.json()).toEqual({ error: "conflict" });
        const lifecycleState = await client.query<{ audits: string; records: string }>(
          `SELECT
             (SELECT count(*)::text FROM remoteops.device_registration_records WHERE organization_id = $1) AS records,
             (SELECT count(*)::text FROM remoteops.device_lifecycle_audit_events WHERE organization_id = $1) AS audits`,
          [fixture.organizationId],
        );
        expect(lifecycleState.rows[0]).toEqual({ audits: "0", records: "0" });
        expect(transactionRunner.activeSavepointCount()).toBe(0);
      },
      () => ({
        app,
        fixtureCleanup: [
          {
            label: "registration-material fixture cleanup",
            operation: () => expectFixtureAbsent(fixture),
          },
        ],
        transaction,
      }),
      "registration-material privileged integration test",
    );
  });

  it("supplemental real-runtime injected status-oracle coverage keeps stale-expiry denials non-disclosing for unavailable targets", async () => {
    const testPool = getPool();

    const authorizedFixture = createFixture();
    const crossTenantFixture = createFixture();
    const inactiveAssetId = randomUUID();
    const nonexistentAssetId = randomUUID();
    const staleExpiresAt = "2020-01-01T00:00:00.000Z";
    const verifier = createDeviceRegistrationVerifier(trackedBufferAlloc(32, 78));
    let app: ReturnType<typeof createApp> | undefined;
    let client: PoolClient | undefined;
    let transaction: RollbackTestTransaction | undefined;

    await runDeviceRegistrationTest(
      async () => {
        transaction = await beginRollbackTestTransaction(testPool);
        client = transaction.client;
        await seedFixture(client, authorizedFixture);
        await seedFixture(client, crossTenantFixture);
        await client.query(
          `INSERT INTO remoteops.assets (id, organization_id, display_name, is_active)
           VALUES ($1, $2, 'Device registration stale-expiry inactive asset', false)`,
          [inactiveAssetId, authorizedFixture.organizationId],
        );

        const transactionRunner = createSavepointTransactionRunner(client);
        const issuanceService = createInitialRegistrationMaterialIssuanceService({
          transactionRunner,
          uuidFactory: randomUUID,
          verifier,
        });
        app = createApp({
          assetRepository: new AssetRepository(client),
          authorizationPolicy: createMembershipAuthorizationPolicy(client),
          credentialRecoveryAuthorizationService: unavailableCredentialRecoveryAuthorizationService,
          credentialRevocationService: unavailableCredentialRevocationService,
          registrationMaterialIssuanceService: issuanceService,
          siteRepository: new SiteRepository(client),
          trustedPrincipalResolver: () => authorizedFixture.userId,
        });

        const crossTenantResponse = await app.inject({
          method: "POST",
          payload: { expiresAt: staleExpiresAt },
          url: `/organizations/${authorizedFixture.organizationId}/assets/${crossTenantFixture.assetId}/device-registration-material`,
        });
        const inactiveResponse = await app.inject({
          method: "POST",
          payload: { expiresAt: staleExpiresAt },
          url: `/organizations/${authorizedFixture.organizationId}/assets/${inactiveAssetId}/device-registration-material`,
        });
        const nonexistentResponse = await app.inject({
          method: "POST",
          payload: { expiresAt: staleExpiresAt },
          url: `/organizations/${authorizedFixture.organizationId}/assets/${nonexistentAssetId}/device-registration-material`,
        });

        for (const response of [crossTenantResponse, inactiveResponse, nonexistentResponse]) {
          expect(response.statusCode).toBe(404);
          expect(response.json()).toEqual({ error: "not found" });
        }

        const lifecycleState = await client.query<{
          audits: string;
          organization_id: string;
          records: string;
        }>(
          `SELECT
             requested_organization.organization_id::text AS organization_id,
             (SELECT count(*)::text FROM remoteops.device_registration_records WHERE organization_id = requested_organization.organization_id) AS records,
             (SELECT count(*)::text FROM remoteops.device_lifecycle_audit_events WHERE organization_id = requested_organization.organization_id) AS audits
           FROM unnest($1::uuid[]) AS requested_organization(organization_id)
           ORDER BY requested_organization.organization_id`,
          [[authorizedFixture.organizationId, crossTenantFixture.organizationId]],
        );
        expect(lifecycleState.rows).toEqual(
          [authorizedFixture.organizationId, crossTenantFixture.organizationId]
            .sort()
            .map((organization_id) => ({ audits: "0", organization_id, records: "0" })),
        );
        expect(transactionRunner.activeSavepointCount()).toBe(0);
      },
      () => ({
        app,
        fixtureCleanup: [
          {
            label: "authorized stale-expiry registration-material fixture cleanup",
            operation: () =>
              expectFixtureAbsent(authorizedFixture, {
                additionalAssetIds: [inactiveAssetId, nonexistentAssetId],
              }),
          },
          {
            label: "cross-tenant stale-expiry registration-material fixture cleanup",
            operation: () => expectFixtureAbsent(crossTenantFixture),
          },
        ],
        transaction,
      }),
      "registration-material privileged integration test",
    );
  });

  it("does not issue registration material for an inactive same-organization asset", async () => {
    const testPool = getPool();

    const fixture = createFixture();
    const expiresAt = new Date(Date.now() + 60 * 60 * 1_000).toISOString();
    const verifier = createDeviceRegistrationVerifier(trackedBufferAlloc(32, 75));
    let app: ReturnType<typeof createApp> | undefined;
    let client: PoolClient | undefined;
    let transaction: RollbackTestTransaction | undefined;

    await runDeviceRegistrationTest(
      async () => {
        transaction = await beginRollbackTestTransaction(testPool);
        client = transaction.client;
        await seedFixture(client, fixture, { isActive: false });
        const transactionRunner = createSavepointTransactionRunner(client);
        const issuanceService = createInitialRegistrationMaterialIssuanceService({
          transactionRunner,
          uuidFactory: randomUUID,
          verifier,
        });
        app = createApp({
          assetRepository: new AssetRepository(client),
          authorizationPolicy: createMembershipAuthorizationPolicy(client),
          credentialRecoveryAuthorizationService: unavailableCredentialRecoveryAuthorizationService,
          credentialRevocationService: unavailableCredentialRevocationService,
          registrationMaterialIssuanceService: issuanceService,
          siteRepository: new SiteRepository(client),
          trustedPrincipalResolver: () => fixture.userId,
        });

        const response = await app.inject({
          method: "POST",
          payload: { expiresAt },
          url: `/organizations/${fixture.organizationId}/assets/${fixture.assetId}/device-registration-material`,
        });

        expect(response.statusCode).toBe(404);
        expect(response.json()).toEqual({ error: "not found" });
        const lifecycleState = await client.query<{ audits: string; records: string }>(
          `SELECT
             (SELECT count(*)::text FROM remoteops.device_registration_records WHERE organization_id = $1) AS records,
             (SELECT count(*)::text FROM remoteops.device_lifecycle_audit_events WHERE organization_id = $1) AS audits`,
          [fixture.organizationId],
        );
        expect(lifecycleState.rows[0]).toEqual({ audits: "0", records: "0" });
        expect(transactionRunner.activeSavepointCount()).toBe(0);
      },
      () => ({
        app,
        fixtureCleanup: [
          {
            label: "inactive registration-material fixture cleanup",
            operation: () => expectFixtureAbsent(fixture),
          },
        ],
        transaction,
      }),
      "registration-material privileged integration test",
    );
  });

  it("supplemental acceptance coverage denies a nonexistent real-runtime registration-material target without lifecycle rows", async () => {
    const testPool = getPool();

    const fixture = createFixture();
    const nonexistentAssetId = randomUUID();
    const expiresAt = new Date(Date.now() + 60 * 60 * 1_000).toISOString();
    const verifier = createDeviceRegistrationVerifier(trackedBufferAlloc(32, 76));
    let app: ReturnType<typeof createApp> | undefined;
    let client: PoolClient | undefined;
    let transaction: RollbackTestTransaction | undefined;

    await runDeviceRegistrationTest(
      async () => {
        transaction = await beginRollbackTestTransaction(testPool);
        client = transaction.client;
        await seedFixture(client, fixture);
        const transactionRunner = createSavepointTransactionRunner(client);
        const issuanceService = createInitialRegistrationMaterialIssuanceService({
          transactionRunner,
          uuidFactory: randomUUID,
          verifier,
        });
        app = createApp({
          assetRepository: new AssetRepository(client),
          authorizationPolicy: createMembershipAuthorizationPolicy(client),
          credentialRecoveryAuthorizationService: unavailableCredentialRecoveryAuthorizationService,
          credentialRevocationService: unavailableCredentialRevocationService,
          registrationMaterialIssuanceService: issuanceService,
          siteRepository: new SiteRepository(client),
          trustedPrincipalResolver: () => fixture.userId,
        });

        const response = await app.inject({
          method: "POST",
          payload: { expiresAt },
          url: `/organizations/${fixture.organizationId}/assets/${nonexistentAssetId}/device-registration-material`,
        });

        expect(response.statusCode).toBe(404);
        expect(response.json()).toEqual({ error: "not found" });
        const lifecycleState = await client.query<{ audits: string; records: string }>(
          `SELECT
             (SELECT count(*)::text FROM remoteops.device_registration_records WHERE organization_id = $1) AS records,
             (SELECT count(*)::text FROM remoteops.device_lifecycle_audit_events WHERE organization_id = $1) AS audits`,
          [fixture.organizationId],
        );
        expect(lifecycleState.rows[0]).toEqual({ audits: "0", records: "0" });
        expect(transactionRunner.activeSavepointCount()).toBe(0);
      },
      () => ({
        app,
        fixtureCleanup: [
          {
            label: "nonexistent-target registration-material fixture cleanup",
            operation: () => expectFixtureAbsent(fixture),
          },
        ],
        transaction,
      }),
      "registration-material privileged integration test",
    );
  });

  it("supplemental acceptance coverage rolls registration-material creation back when its final audit insert collides", async () => {
    const testPool = getPool();

    const fixture = createFixture();
    const existingRegistrationSecretBytes = trackedBufferFrom(
      "registration-secret-marker-existing-audit-record-0001",
    );
    const issuedMaterialSecretBytes = trackedBufferFrom(
      "registration-secret-marker-final-audit-rollback-00001",
    );
    const existingRegistrationSecret = parseTrackedHighEntropySecret(
      existingRegistrationSecretBytes,
    );
    const issuedMaterialSecret = parseTrackedHighEntropySecret(issuedMaterialSecretBytes);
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
    const verifier = createDeviceRegistrationVerifier(trackedBufferAlloc(32, 77));
    let app: ReturnType<typeof createApp> | undefined;
    let client: PoolClient | undefined;
    let transaction: RollbackTestTransaction | undefined;

    await runDeviceRegistrationTest(
      async () => {
        transaction = await beginRollbackTestTransaction(testPool);
        client = transaction.client;
        await seedFixture(client, fixture);
        await seedInitialRegistrationRecord(client, fixture, verifier, existingRegistrationSecret);
        await client.query(
          `INSERT INTO remoteops.device_lifecycle_audit_events (
             id, organization_id, actor_kind, event_type, outcome, reason_code, registration_record_id, correlation_id
           ) VALUES ($1, $2, 'system', 'registration-material-issued', 'succeeded', 'none', $3, $4)`,
          [collidingAuditEventId, fixture.organizationId, fixture.recordId, randomUUID()],
        );
        const transactionRunner = createSavepointTransactionRunner(client);
        const issuanceService = createInitialRegistrationMaterialIssuanceService({
          materialSecretFactory: () => issuedMaterialSecret,
          transactionRunner,
          uuidFactory: () => {
            const generatedId = generatedIds.shift();
            if (generatedId === undefined) {
              throw new Error("test UUID sequence exhausted");
            }
            return generatedId;
          },
          verifier,
        });
        app = createApp({
          assetRepository: new AssetRepository(client),
          authorizationPolicy: createMembershipAuthorizationPolicy(client),
          credentialRecoveryAuthorizationService: unavailableCredentialRecoveryAuthorizationService,
          credentialRevocationService: unavailableCredentialRevocationService,
          registrationMaterialIssuanceService: issuanceService,
          siteRepository: new SiteRepository(client),
          trustedPrincipalResolver: () => fixture.userId,
        });

        const response = await app.inject({
          method: "POST",
          payload: { expiresAt: new Date(Date.now() + 60 * 60 * 1_000).toISOString() },
          url: `/organizations/${fixture.organizationId}/assets/${fixture.assetId}/device-registration-material`,
        });

        expect(response.statusCode).toBe(500);
        expect(response.json()).toEqual({
          error: "internal server error",
          reference: expect.stringMatching(/^[0-9a-f]{12}$/) as unknown,
        });
        expect(generatedIds).toHaveLength(0);
        expect(transactionRunner.activeSavepointCount()).toBe(0);
        const lifecycleState = await client.query<{
          audits: string;
          generated_record_id_rows: string;
          generated_selector_rows: string;
          records: string;
        }>(
          `SELECT
             (SELECT count(*)::text FROM remoteops.device_registration_records WHERE organization_id = $1) AS records,
             (SELECT count(*)::text FROM remoteops.device_lifecycle_audit_events WHERE organization_id = $1) AS audits,
             (SELECT count(*)::text FROM remoteops.device_registration_records WHERE id = $2) AS generated_record_id_rows,
             (SELECT count(*)::text FROM remoteops.device_registration_records WHERE material_selector = $3) AS generated_selector_rows`,
          [fixture.organizationId, generatedRecordId, generatedMaterialSelector],
        );
        expect(lifecycleState.rows[0]).toEqual({
          audits: "1",
          generated_record_id_rows: "0",
          generated_selector_rows: "0",
          records: "1",
        });
      },
      () => ({
        app,
        fixtureCleanup: [
          {
            label: "audit-collision registration-material fixture cleanup",
            operation: () => expectFixtureAbsent(fixture),
          },
        ],
        sensitiveValueCleanup: [
          {
            label: "existing registration-material secret disposal",
            operation: () => {
              existingRegistrationSecretBytes.fill(0);
            },
          },
          {
            label: "issued registration-material secret disposal",
            operation: () => {
              issuedMaterialSecretBytes.fill(0);
            },
          },
        ],
        transaction,
      }),
      "registration-material privileged integration test",
    );
  });
});
