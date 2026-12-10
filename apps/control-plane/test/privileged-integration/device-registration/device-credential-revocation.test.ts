import { randomUUID } from "node:crypto";

import { type PoolClient } from "pg";

import { describe, expect, it } from "vitest";

import { createApp } from "../../../src/app.js";
import * as deviceRegistrationService from "../../../src/device-registration/service.js";

import { AssetRepository } from "../../../src/inventory/asset-repository.js";

import { SiteRepository } from "../../../src/inventory/site-repository.js";

import { createMembershipAuthorizationPolicy } from "../../../src/tenant-authorization/policy.js";

import {
  beginRollbackTestTransaction,
  type RollbackTestTransaction,
  type CredentialRevocationServiceFactory,
  createFixture,
  createSavepointTransactionRunner,
  expectFixtureAbsent,
  seedFixture,
  trackedBufferAlloc,
  unavailableCredentialRecoveryAuthorizationService,
  useRuntimePool,
} from "./support.js";

describe("trusted operator credential revocation runtime-role flow", () => {
  const getPool = useRuntimePool();

  it("revokes an active exact credential through the trusted route with one succeeded lifecycle audit", async () => {
    const testPool = getPool();

    const fixture = createFixture();
    const bindingId = randomUUID();
    const credentialId = randomUUID();
    const deviceId = randomUUID();
    const credentialVerifier = trackedBufferAlloc(32, 87);
    let app: ReturnType<typeof createApp> | undefined;
    let client: PoolClient | undefined;
    let transaction: RollbackTestTransaction | undefined;
    let revocationMutationAuditStatementCount = 0;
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
         VALUES ($1, $2, $3, 'v1', 'active', NULL)`,
        [credentialId, deviceId, credentialVerifier],
      );

      const factory = (
        deviceRegistrationService as typeof deviceRegistrationService & {
          readonly createCredentialRevocationService?: CredentialRevocationServiceFactory;
        }
      ).createCredentialRevocationService;
      expect(factory).toBeTypeOf("function");
      if (factory === undefined) {
        return;
      }

      transactionRunner = createSavepointTransactionRunner(client, {
        observe(sqlText: string): void {
          if (
            sqlText.includes("UPDATE remoteops.device_credentials AS credential") &&
            sqlText.includes("INSERT INTO remoteops.device_lifecycle_audit_events") &&
            sqlText.includes("'credential-revoked'")
          ) {
            revocationMutationAuditStatementCount += 1;
          }
        },
      });
      const credentialRevocationService = factory({
        transactionRunner,
        uuidFactory: () => {
          uuidCallCount += 1;
          return randomUUID();
        },
      });
      app = createApp({
        assetRepository: new AssetRepository(client),
        authorizationPolicy: createMembershipAuthorizationPolicy(client),
        credentialRecoveryAuthorizationService: unavailableCredentialRecoveryAuthorizationService,
        credentialRevocationService,
        registrationMaterialIssuanceService: { issue: () => Promise.resolve(undefined) },
        siteRepository: new SiteRepository(client),
        trustedPrincipalResolver: () => fixture.userId,
      });

      const response = await app.inject({
        method: "POST",
        payload: {},
        url: `/organizations/${fixture.organizationId}/devices/${deviceId}/credentials/${credentialId}/revoke`,
      });

      expect(response.statusCode).toBe(204);
      expect(response.body).toBe("");
      expect(uuidCallCount).toBe(2);
      expect(revocationMutationAuditStatementCount).toBe(1);
      expect(transactionRunner.activeSavepointCount()).toBe(0);
      await client.query("SET CONSTRAINTS ALL IMMEDIATE");

      const lifecycle = await client.query<{
        binding_active: boolean;
        binding_asset_id: string;
        binding_id: string;
        credential_id: string;
        credential_state: string;
        device_id: string;
        device_state: string;
        revoked_at_set: boolean;
        revoked_by_user_id: string | null;
        verifier_key_id: string;
        verifier_retained: boolean;
        verifier_retired_at: Date | null;
      }>(
        `SELECT
           device.id AS device_id,
           device.state AS device_state,
           binding.id AS binding_id,
           binding.asset_id AS binding_asset_id,
           binding.ended_at IS NULL AS binding_active,
           credential.id AS credential_id,
           credential.state AS credential_state,
           credential.revoked_at IS NOT NULL AS revoked_at_set,
           credential.revoked_by_user_id,
           credential.secret_verifier IS NOT NULL AND octet_length(credential.secret_verifier) = 32 AS verifier_retained,
           credential.verifier_key_id,
           credential.verifier_retired_at
         FROM remoteops.devices AS device
         JOIN remoteops.device_asset_bindings AS binding
           ON binding.organization_id = device.organization_id
          AND binding.device_id = device.id
          AND binding.ended_at IS NULL
         JOIN remoteops.device_credentials AS credential ON credential.device_id = device.id
         WHERE device.organization_id = $1
           AND device.id = $2
           AND credential.id = $3`,
        [fixture.organizationId, deviceId, credentialId],
      );
      expect(lifecycle.rows).toEqual([
        {
          binding_active: true,
          binding_asset_id: fixture.assetId,
          binding_id: bindingId,
          credential_id: credentialId,
          credential_state: "revoked",
          device_id: deviceId,
          device_state: "active",
          revoked_at_set: true,
          revoked_by_user_id: fixture.userId,
          verifier_key_id: "v1",
          verifier_retained: true,
          verifier_retired_at: null,
        },
      ]);

      const audits = await client.query<{
        actor_kind: string;
        actor_user_id: string | null;
        correlation_id: string;
        credential_id: string | null;
        device_id: string | null;
        event_type: string;
        organization_id: string;
        outcome: string;
        reason_code: string;
      }>(
        `SELECT
           organization_id,
           actor_kind,
           actor_user_id,
           event_type,
           outcome,
           reason_code,
           device_id,
           credential_id,
           correlation_id
         FROM remoteops.device_lifecycle_audit_events
         WHERE organization_id = $1
           AND device_id = $2
           AND credential_id = $3
         ORDER BY occurred_at`,
        [fixture.organizationId, deviceId, credentialId],
      );
      expect(audits.rows).toHaveLength(1);
      const audit = audits.rows[0];
      if (audit === undefined) {
        throw new Error("the successful revocation did not produce an audit event");
      }
      expect(audit.correlation_id).toMatch(
        /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
      );
      expect(audit).toEqual({
        actor_kind: "trusted-user",
        actor_user_id: fixture.userId,
        correlation_id: audit.correlation_id,
        credential_id: credentialId,
        device_id: deviceId,
        event_type: "credential-revoked",
        organization_id: fixture.organizationId,
        outcome: "succeeded",
        reason_code: "none",
      });
    } finally {
      credentialVerifier.fill(0);
      await app?.close();
      await transaction?.rollbackAndRelease();
      await expectFixtureAbsent(fixture, {
        bindingIds: [bindingId],
        credentialIds: [credentialId],
        deviceIds: [deviceId],
      });
    }
  });

  it("supplemental runtime coverage returns non-disclosing not-found without UUIDs, audits, or mutation for cross-tenant, nonexistent, and unavailable targets", async () => {
    const testPool = getPool();

    const fixture = createFixture();
    const foreignFixture = createFixture();
    const activeDeviceId = randomUUID();
    const foreignBindingId = randomUUID();
    const foreignCredentialId = randomUUID();
    const foreignDeviceId = randomUUID();
    const unavailableBindingId = randomUUID();
    const unavailableCredentialId = randomUUID();
    const unavailableDeviceId = randomUUID();
    const foreignCredentialVerifier = trackedBufferAlloc(32, 88);
    const unavailableCredentialVerifier = trackedBufferAlloc(32, 89);
    let app: ReturnType<typeof createApp> | undefined;
    let client: PoolClient | undefined;
    let transaction: RollbackTestTransaction | undefined;
    let transactionRunner: ReturnType<typeof createSavepointTransactionRunner> | undefined;
    let uuidCallCount = 0;

    try {
      transaction = await beginRollbackTestTransaction(testPool);
      client = transaction.client;
      await seedFixture(client, fixture);
      await seedFixture(client, foreignFixture);
      await client.query(
        "INSERT INTO remoteops.devices (id, organization_id, state) VALUES ($1, $2, 'active')",
        [activeDeviceId, fixture.organizationId],
      );
      await client.query(
        "INSERT INTO remoteops.devices (id, organization_id, state) VALUES ($1, $2, 'active')",
        [foreignDeviceId, foreignFixture.organizationId],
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
        [unavailableDeviceId, fixture.organizationId, fixture.userId],
      );
      await client.query(
        `INSERT INTO remoteops.device_asset_bindings (id, organization_id, device_id, asset_id)
         VALUES ($1, $2, $3, $4)`,
        [foreignBindingId, foreignFixture.organizationId, foreignDeviceId, foreignFixture.assetId],
      );
      await client.query(
        `INSERT INTO remoteops.device_asset_bindings (id, organization_id, device_id, asset_id)
         VALUES ($1, $2, $3, $4)`,
        [unavailableBindingId, fixture.organizationId, unavailableDeviceId, fixture.assetId],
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
        [unavailableCredentialId, unavailableDeviceId, unavailableCredentialVerifier],
      );

      const factory = (
        deviceRegistrationService as typeof deviceRegistrationService & {
          readonly createCredentialRevocationService?: CredentialRevocationServiceFactory;
        }
      ).createCredentialRevocationService;
      expect(factory).toBeTypeOf("function");
      if (factory === undefined) {
        return;
      }

      transactionRunner = createSavepointTransactionRunner(client);
      const credentialRevocationService = factory({
        transactionRunner,
        uuidFactory: () => {
          uuidCallCount += 1;
          return randomUUID();
        },
      });
      app = createApp({
        assetRepository: new AssetRepository(client),
        authorizationPolicy: createMembershipAuthorizationPolicy(client),
        credentialRecoveryAuthorizationService: unavailableCredentialRecoveryAuthorizationService,
        credentialRevocationService,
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
          deviceId: activeDeviceId,
          organizationId: fixture.organizationId,
        },
        {
          credentialId: unavailableCredentialId,
          deviceId: unavailableDeviceId,
          organizationId: fixture.organizationId,
        },
      ]) {
        const response = await app.inject({
          method: "POST",
          payload: {},
          url: `/organizations/${requestTarget.organizationId}/devices/${requestTarget.deviceId}/credentials/${requestTarget.credentialId}/revoke`,
        });

        expect(response.statusCode).toBe(404);
        expect(response.json()).toEqual({ error: "not found" });
      }

      expect(uuidCallCount).toBe(0);
      expect(transactionRunner.activeSavepointCount()).toBe(0);
      const persisted = await client.query<{
        foreign_audits: string;
        foreign_revoked_at_set: boolean;
        foreign_state: string;
        unavailable_audits: string;
        unavailable_revoked_at_set: boolean;
        unavailable_state: string;
      }>(
        `SELECT
           (SELECT credential.state FROM remoteops.device_credentials AS credential WHERE credential.id = $1) AS foreign_state,
           (SELECT credential.revoked_at IS NOT NULL FROM remoteops.device_credentials AS credential WHERE credential.id = $1) AS foreign_revoked_at_set,
           (SELECT count(*)::text FROM remoteops.device_lifecycle_audit_events AS audit WHERE audit.organization_id = $2 AND audit.device_id = $3 AND audit.credential_id = $1) AS foreign_audits,
           (SELECT credential.state FROM remoteops.device_credentials AS credential WHERE credential.id = $4) AS unavailable_state,
           (SELECT credential.revoked_at IS NOT NULL FROM remoteops.device_credentials AS credential WHERE credential.id = $4) AS unavailable_revoked_at_set,
           (SELECT count(*)::text FROM remoteops.device_lifecycle_audit_events AS audit WHERE audit.organization_id = $5 AND audit.device_id = $6 AND audit.credential_id = $4) AS unavailable_audits`,
        [
          foreignCredentialId,
          foreignFixture.organizationId,
          foreignDeviceId,
          unavailableCredentialId,
          fixture.organizationId,
          unavailableDeviceId,
        ],
      );
      expect(persisted.rows[0]).toEqual({
        foreign_audits: "0",
        foreign_revoked_at_set: false,
        foreign_state: "active",
        unavailable_audits: "0",
        unavailable_revoked_at_set: false,
        unavailable_state: "active",
      });
    } finally {
      foreignCredentialVerifier.fill(0);
      unavailableCredentialVerifier.fill(0);
      await app?.close();
      await transaction?.rollbackAndRelease();
      await expectFixtureAbsent(fixture, {
        bindingIds: [unavailableBindingId],
        credentialIds: [unavailableCredentialId],
        deviceIds: [activeDeviceId, unavailableDeviceId],
      });
      await expectFixtureAbsent(foreignFixture, {
        bindingIds: [foreignBindingId],
        credentialIds: [foreignCredentialId],
        deviceIds: [foreignDeviceId],
      });
    }
  });

  it("commits one denied lifecycle audit per stale exact revocation before returning a sanitized conflict", async () => {
    const testPool = getPool();

    const fixture = createFixture();
    const bindingId = randomUUID();
    const credentialId = randomUUID();
    const deviceId = randomUUID();
    const credentialVerifier = trackedBufferAlloc(32, 90);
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
    let app: ReturnType<typeof createApp> | undefined;
    let client: PoolClient | undefined;
    let transaction: RollbackTestTransaction | undefined;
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
         VALUES ($1, $2, $3, 'v1', 'active', NULL)`,
        [credentialId, deviceId, credentialVerifier],
      );
      await client.query(
        `UPDATE remoteops.device_credentials
         SET state = 'revoked',
             revoked_at = clock_timestamp(),
             revoked_by_user_id = $2
         WHERE id = $1`,
        [credentialId, fixture.userId],
      );
      const before = await client.query<{
        revoked_at: string;
        revoked_by_user_id: string | null;
        secret_verifier_hex: string | null;
        state: string;
        verifier_key_id: string | null;
        verifier_retired_at: string | null;
      }>(
        `SELECT
           credential.state,
           credential.revoked_at::text,
           credential.revoked_by_user_id,
           encode(credential.secret_verifier, 'hex') AS secret_verifier_hex,
           credential.verifier_key_id,
           credential.verifier_retired_at::text
         FROM remoteops.device_credentials AS credential
         WHERE credential.id = $1
           AND credential.device_id = $2`,
        [credentialId, deviceId],
      );
      expect(before.rows).toHaveLength(1);

      const factory = (
        deviceRegistrationService as typeof deviceRegistrationService & {
          readonly createCredentialRevocationService?: CredentialRevocationServiceFactory;
        }
      ).createCredentialRevocationService;
      expect(factory).toBeTypeOf("function");
      if (factory === undefined) {
        return;
      }

      transactionRunner = createSavepointTransactionRunner(client);
      const credentialRevocationService = factory({
        transactionRunner,
        uuidFactory: () => {
          uuidCallCount += 1;
          const generatedId = generatedIds.shift();
          if (generatedId === undefined) {
            throw new Error("the stale revocation UUID sequence was exhausted");
          }
          return generatedId;
        },
      });
      app = createApp({
        assetRepository: new AssetRepository(client),
        authorizationPolicy: createMembershipAuthorizationPolicy(client),
        credentialRecoveryAuthorizationService: unavailableCredentialRecoveryAuthorizationService,
        credentialRevocationService,
        registrationMaterialIssuanceService: { issue: () => Promise.resolve(undefined) },
        siteRepository: new SiteRepository(client),
        trustedPrincipalResolver: () => fixture.userId,
      });

      const firstResponse = await app.inject({
        method: "POST",
        payload: {},
        url: `/organizations/${fixture.organizationId}/devices/${deviceId}/credentials/${credentialId}/revoke`,
      });
      expect(firstResponse.statusCode).toBe(409);
      expect(firstResponse.json()).toEqual({ error: "conflict" });

      const secondResponse = await app.inject({
        method: "POST",
        payload: {},
        url: `/organizations/${fixture.organizationId}/devices/${deviceId}/credentials/${credentialId}/revoke`,
      });
      expect(secondResponse.statusCode).toBe(409);
      expect(secondResponse.json()).toEqual({ error: "conflict" });

      expect(uuidCallCount).toBe(4);
      expect(transactionRunner.activeSavepointCount()).toBe(0);
      const after = await client.query<{
        revoked_at: string;
        revoked_by_user_id: string | null;
        secret_verifier_hex: string | null;
        state: string;
        verifier_key_id: string | null;
        verifier_retired_at: string | null;
      }>(
        `SELECT
           credential.state,
           credential.revoked_at::text,
           credential.revoked_by_user_id,
           encode(credential.secret_verifier, 'hex') AS secret_verifier_hex,
           credential.verifier_key_id,
           credential.verifier_retired_at::text
         FROM remoteops.device_credentials AS credential
         WHERE credential.id = $1
           AND credential.device_id = $2`,
        [credentialId, deviceId],
      );
      expect(after.rows).toEqual(before.rows);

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
           id,
           organization_id,
           actor_kind,
           actor_user_id,
           event_type,
           outcome,
           reason_code,
           device_id,
           credential_id,
           correlation_id
         FROM remoteops.device_lifecycle_audit_events
         WHERE organization_id = $1
           AND device_id = $2
           AND credential_id = $3`,
        [fixture.organizationId, deviceId, credentialId],
      );
      expect(audits.rows).toHaveLength(2);
      expect(audits.rows).toEqual(
        expect.arrayContaining([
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
        ]),
      );
    } finally {
      credentialVerifier.fill(0);
      await app?.close();
      await transaction?.rollbackAndRelease();
      await expectFixtureAbsent(fixture, {
        bindingIds: [bindingId],
        credentialIds: [credentialId],
        deviceIds: [deviceId],
      });
    }
  });

  it("supplemental runtime coverage rolls an active revocation back when its final success audit primary key collides", async () => {
    const testPool = getPool();

    const fixture = createFixture();
    const bindingId = randomUUID();
    const credentialId = randomUUID();
    const deviceId = randomUUID();
    const credentialVerifier = trackedBufferAlloc(32, 91);
    const collisionAuditEventId = randomUUID();
    const correlationId = randomUUID();
    const collisionCorrelationId = randomUUID();
    const generatedIds = [collisionAuditEventId, correlationId];
    let client: PoolClient | undefined;
    let transaction: RollbackTestTransaction | undefined;
    let transactionRunner: ReturnType<typeof createSavepointTransactionRunner> | undefined;
    let revocationAuditInsertAttempts = 0;
    let revocationMutationAuditStatementCount = 0;
    let revocationUpdateAttempts = 0;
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
         VALUES ($1, $2, $3, 'v1', 'active', NULL)`,
        [credentialId, deviceId, credentialVerifier],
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
      const before = await client.query<{
        revoked_at: string | null;
        revoked_by_user_id: string | null;
        secret_verifier_hex: string | null;
        state: string;
        verifier_key_id: string | null;
        verifier_retired_at: string | null;
      }>(
        `SELECT
           credential.state,
           credential.revoked_at::text,
           credential.revoked_by_user_id,
           encode(credential.secret_verifier, 'hex') AS secret_verifier_hex,
           credential.verifier_key_id,
           credential.verifier_retired_at::text
         FROM remoteops.device_credentials AS credential
         WHERE credential.id = $1
           AND credential.device_id = $2`,
        [credentialId, deviceId],
      );
      expect(before.rows).toHaveLength(1);

      const factory = (
        deviceRegistrationService as typeof deviceRegistrationService & {
          readonly createCredentialRevocationService?: CredentialRevocationServiceFactory;
        }
      ).createCredentialRevocationService;
      expect(factory).toBeTypeOf("function");
      if (factory === undefined) {
        return;
      }

      transactionRunner = createSavepointTransactionRunner(client, {
        observe(sqlText: string): void {
          if (
            sqlText.includes("UPDATE remoteops.device_credentials AS credential") &&
            sqlText.includes("SET state = 'revoked'")
          ) {
            revocationUpdateAttempts += 1;
          }
          if (
            sqlText.includes("INSERT INTO remoteops.device_lifecycle_audit_events") &&
            sqlText.includes("'credential-revoked'")
          ) {
            revocationAuditInsertAttempts += 1;
          }
          if (
            sqlText.includes("UPDATE remoteops.device_credentials AS credential") &&
            sqlText.includes("INSERT INTO remoteops.device_lifecycle_audit_events") &&
            sqlText.includes("'credential-revoked'")
          ) {
            revocationMutationAuditStatementCount += 1;
          }
        },
      });
      const credentialRevocationService = factory({
        transactionRunner,
        uuidFactory: () => {
          uuidCallCount += 1;
          const generatedId = generatedIds.shift();
          if (generatedId === undefined) {
            throw new Error("the collision UUID sequence was exhausted");
          }
          return generatedId;
        },
      });

      const failure = await credentialRevocationService
        .revoke(
          { allowedRoles: ["administrator"], principalId: fixture.userId } as unknown as Parameters<
            typeof credentialRevocationService.revoke
          >[0],
          {
            credentialId,
            deviceId,
            organizationId: fixture.organizationId,
          },
        )
        .then(
          () => {
            throw new Error("the final audit collision unexpectedly resolved");
          },
          (error: unknown) => error,
        );
      expect(failure).toMatchObject({ code: "23505" });
      expect(uuidCallCount).toBe(2);
      expect(revocationUpdateAttempts).toBe(1);
      expect(revocationAuditInsertAttempts).toBe(1);
      expect(revocationMutationAuditStatementCount).toBe(1);
      expect(transactionRunner.activeSavepointCount()).toBe(0);

      const after = await client.query<{
        revoked_at: string | null;
        revoked_by_user_id: string | null;
        secret_verifier_hex: string | null;
        state: string;
        verifier_key_id: string | null;
        verifier_retired_at: string | null;
      }>(
        `SELECT
           credential.state,
           credential.revoked_at::text,
           credential.revoked_by_user_id,
           encode(credential.secret_verifier, 'hex') AS secret_verifier_hex,
           credential.verifier_key_id,
           credential.verifier_retired_at::text
         FROM remoteops.device_credentials AS credential
         WHERE credential.id = $1
           AND credential.device_id = $2`,
        [credentialId, deviceId],
      );
      expect(after.rows).toEqual(before.rows);
      const audits = await client.query<{
        actor_kind: string;
        correlation_id: string;
        credential_id: string | null;
        device_id: string | null;
        event_type: string;
        id: string;
        outcome: string;
        reason_code: string;
      }>(
        `SELECT
           id,
           actor_kind,
           event_type,
           outcome,
           reason_code,
           device_id,
           credential_id,
           correlation_id
         FROM remoteops.device_lifecycle_audit_events
         WHERE organization_id = $1
         ORDER BY id`,
        [fixture.organizationId],
      );
      expect(audits.rows).toEqual([
        {
          actor_kind: "system",
          correlation_id: collisionCorrelationId,
          credential_id: null,
          device_id: null,
          event_type: "credential-issued",
          id: collisionAuditEventId,
          outcome: "succeeded",
          reason_code: "none",
        },
      ]);
    } finally {
      credentialVerifier.fill(0);
      await transaction?.rollbackAndRelease();
      await expectFixtureAbsent(fixture, {
        bindingIds: [bindingId],
        credentialIds: [credentialId],
        deviceIds: [deviceId],
      });
    }
  });
});
