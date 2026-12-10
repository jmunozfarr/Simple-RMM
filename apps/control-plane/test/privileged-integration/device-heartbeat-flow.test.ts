import { randomBytes, randomUUID } from "node:crypto";

import type { Pool, PoolClient, QueryResultRow } from "pg";
import { describe, expect, it } from "vitest";

import createDeviceHeartbeatService from "../../src/device-heartbeat/service.js";
import { DevicePresenceRepository } from "../../src/device-presence/repository.js";
import { createPgTransactionRunner } from "../../src/device-registration/service.js";
import {
  copyHighEntropySecretForVerification,
  disposeHighEntropySecret,
  parseCanonicalUuid,
  parseHighEntropySecret,
  type HighEntropySecret,
} from "../../src/device-registration/validation.js";
import { createDeviceRegistrationVerifier } from "../../src/device-registration/verifier.js";
import { createMembershipAuthorizationPolicy } from "../../src/tenant-authorization/policy.js";

import { removeLifecycleAuditEvents } from "./lifecycle-audit-cleanup.js";
import {
  createMigratorPool,
  createSingleConnectionRuntimePool,
  databaseConstraint,
  databaseErrorCode,
  rollbackAndRelease,
} from "./support.js";

interface SyntheticSecret {
  readonly freshValue: () => HighEntropySecret;
  readonly marker: string;
}

interface HeartbeatContext {
  readonly assetId: string;
  readonly assetIsActive: boolean;
  readonly bindingId: string;
  readonly bindingIsCurrent: boolean;
  readonly credentialId: string;
  readonly deviceId: string;
  readonly deviceIsActive: boolean;
  readonly organizationId: string;
  readonly secret: SyntheticSecret;
  readonly verifierKeyId: string;
}

interface Fixture {
  readonly actorUserId: string;
  readonly endedBinding: HeartbeatContext;
  readonly inactiveAsset: HeartbeatContext;
  readonly invalidDevice: HeartbeatContext;
  readonly keyMismatch: HeartbeatContext;
  readonly primary: HeartbeatContext;
  readonly primaryOrganizationId: string;
  readonly receiptId: string;
  readonly revokedCredential: HeartbeatContext;
  readonly secondary: HeartbeatContext;
  readonly secondaryOrganizationId: string;
}

interface ReceiptRow extends QueryResultRow {
  readonly asset_id: string;
  readonly credential_id: string;
  readonly device_asset_binding_id: string;
  readonly device_id: string;
  readonly id: string;
  readonly organization_id: string;
  readonly received_at: Date;
}

interface ServerClockRow extends QueryResultRow {
  readonly now: Date;
}

function createSyntheticSecret(sensitiveBuffers: Buffer[]): SyntheticSecret {
  const bytes = randomBytes(32);
  sensitiveBuffers.push(bytes);

  return {
    freshValue: () => parseHighEntropySecret(bytes),
    marker: bytes.toString("base64url"),
  };
}

function createContext(
  organizationId: string,
  secret: SyntheticSecret,
  verifierKeyId: string,
  options: Partial<
    Pick<
      HeartbeatContext,
      "assetIsActive" | "bindingIsCurrent" | "deviceIsActive" | "verifierKeyId"
    >
  > = {},
): HeartbeatContext {
  return {
    assetId: randomUUID(),
    assetIsActive: options.assetIsActive ?? true,
    bindingId: randomUUID(),
    bindingIsCurrent: options.bindingIsCurrent ?? true,
    credentialId: randomUUID(),
    deviceId: randomUUID(),
    deviceIsActive: options.deviceIsActive ?? true,
    organizationId,
    secret,
    verifierKeyId: options.verifierKeyId ?? verifierKeyId,
  };
}

function createFixture(sensitiveBuffers: Buffer[], verifierKeyId: string): Fixture {
  const primaryOrganizationId = randomUUID();
  const secondaryOrganizationId = randomUUID();

  return {
    actorUserId: randomUUID(),
    endedBinding: createContext(
      primaryOrganizationId,
      createSyntheticSecret(sensitiveBuffers),
      verifierKeyId,
      { bindingIsCurrent: false },
    ),
    inactiveAsset: createContext(
      primaryOrganizationId,
      createSyntheticSecret(sensitiveBuffers),
      verifierKeyId,
      { assetIsActive: false },
    ),
    invalidDevice: createContext(
      primaryOrganizationId,
      createSyntheticSecret(sensitiveBuffers),
      verifierKeyId,
      { deviceIsActive: false },
    ),
    keyMismatch: createContext(
      primaryOrganizationId,
      createSyntheticSecret(sensitiveBuffers),
      verifierKeyId,
      { verifierKeyId: "synthetic-unknown-verifier-key" },
    ),
    primary: createContext(
      primaryOrganizationId,
      createSyntheticSecret(sensitiveBuffers),
      verifierKeyId,
    ),
    primaryOrganizationId,
    receiptId: randomUUID(),
    revokedCredential: createContext(
      primaryOrganizationId,
      createSyntheticSecret(sensitiveBuffers),
      verifierKeyId,
    ),
    secondary: createContext(
      secondaryOrganizationId,
      createSyntheticSecret(sensitiveBuffers),
      verifierKeyId,
    ),
    secondaryOrganizationId,
  };
}

function fixtureContexts(fixture: Fixture): readonly HeartbeatContext[] {
  return [
    fixture.primary,
    fixture.secondary,
    fixture.invalidDevice,
    fixture.inactiveAsset,
    fixture.endedBinding,
    fixture.revokedCredential,
    fixture.keyMismatch,
  ];
}

function fixtureOrganizationIds(fixture: Fixture): readonly string[] {
  return [fixture.primaryOrganizationId, fixture.secondaryOrganizationId];
}

function fixtureCredentialIds(fixture: Fixture): readonly string[] {
  return fixtureContexts(fixture).map((context) => context.credentialId);
}

function freshSecret(
  source: SyntheticSecret,
  outstandingSecrets: HighEntropySecret[],
): HighEntropySecret {
  const secret = source.freshValue();
  outstandingSecrets.push(secret);
  return secret;
}

function expectSecretDisposed(secret: HighEntropySecret): void {
  let copied: Uint8Array | undefined;
  let disposed = false;

  try {
    copied = copyHighEntropySecretForVerification(secret);
  } catch {
    disposed = true;
  } finally {
    copied?.fill(0);
  }

  expect(disposed).toBe(true);
}

async function recordWithFreshSecret(
  service: ReturnType<typeof createDeviceHeartbeatService>,
  credentialId: string,
  secretSource: SyntheticSecret,
  outstandingSecrets: HighEntropySecret[],
): Promise<boolean> {
  const secret = freshSecret(secretSource, outstandingSecrets);

  try {
    return await service.record({
      credentialId: parseCanonicalUuid(credentialId),
      secret,
    });
  } finally {
    expectSecretDisposed(secret);
    disposeHighEntropySecret(secret);
  }
}

async function seedCredential(
  client: PoolClient,
  context: HeartbeatContext,
  verifier: ReturnType<typeof createDeviceRegistrationVerifier>,
  outstandingSecrets: HighEntropySecret[],
): Promise<void> {
  const secret = freshSecret(context.secret, outstandingSecrets);
  let verifierBytes: Buffer | undefined;

  try {
    verifierBytes = verifier.createDeviceCredentialVerifier(context.credentialId, secret);
    await client.query(
      `INSERT INTO remoteops.device_credentials (
         id,
         device_id,
         secret_verifier,
         verifier_key_id,
         state
       )
       VALUES ($1, $2, $3, $4, 'active')`,
      [context.credentialId, context.deviceId, verifierBytes, context.verifierKeyId],
    );
  } finally {
    verifierBytes?.fill(0);
    disposeHighEntropySecret(secret);
  }
}

async function seedFixture(
  client: PoolClient,
  fixture: Fixture,
  verifier: ReturnType<typeof createDeviceRegistrationVerifier>,
  outstandingSecrets: HighEntropySecret[],
): Promise<void> {
  const contexts = fixtureContexts(fixture);

  await client.query(
    `INSERT INTO remoteops.organizations (id, display_name)
     VALUES ($1, $2), ($3, $4)`,
    [
      fixture.primaryOrganizationId,
      "Heartbeat flow primary organization",
      fixture.secondaryOrganizationId,
      "Heartbeat flow secondary organization",
    ],
  );
  await client.query("INSERT INTO remoteops.users (id, display_name) VALUES ($1, $2)", [
    fixture.actorUserId,
    "Heartbeat flow synthetic lifecycle actor",
  ]);
  await client.query(
    `INSERT INTO remoteops.organization_memberships (organization_id, user_id, role)
     VALUES ($1, $2, 'administrator'), ($3, $2, 'administrator')`,
    [fixture.primaryOrganizationId, fixture.actorUserId, fixture.secondaryOrganizationId],
  );

  for (const context of contexts) {
    await client.query(
      `INSERT INTO remoteops.assets (id, organization_id, display_name, is_active)
       VALUES ($1, $2, $3, $4)`,
      [
        context.assetId,
        context.organizationId,
        "Heartbeat flow synthetic asset",
        context.assetIsActive,
      ],
    );
    await client.query(
      `INSERT INTO remoteops.devices (
         id,
         organization_id,
         state,
         invalidated_at,
         invalidated_by_user_id
       )
       VALUES (
         $1,
         $2,
         $3,
         CASE WHEN $3 = 'invalid' THEN clock_timestamp() ELSE NULL END,
         CASE WHEN $3 = 'invalid' THEN $4::uuid ELSE NULL END
       )`,
      [
        context.deviceId,
        context.organizationId,
        context.deviceIsActive ? "active" : "invalid",
        fixture.actorUserId,
      ],
    );

    if (context.bindingIsCurrent) {
      await client.query(
        `INSERT INTO remoteops.device_asset_bindings (id, organization_id, device_id, asset_id)
         VALUES ($1, $2, $3, $4)`,
        [context.bindingId, context.organizationId, context.deviceId, context.assetId],
      );
    } else {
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
        [context.bindingId, context.organizationId, context.deviceId, context.assetId],
      );
    }
  }

  for (const context of contexts) {
    await seedCredential(client, context, verifier, outstandingSecrets);
  }

  await client.query(
    `UPDATE remoteops.device_credentials
     SET state = 'revoked', revoked_at = clock_timestamp(), revoked_by_user_id = $2
     WHERE id = $1`,
    [fixture.revokedCredential.credentialId, fixture.actorUserId],
  );
}

async function cleanupFixture(client: PoolClient, fixture: Fixture): Promise<void> {
  const organizationIds = fixtureOrganizationIds(fixture);
  const credentialIds = fixtureCredentialIds(fixture);
  const contexts = fixtureContexts(fixture);

  await client.query("BEGIN");
  try {
    await client.query(
      "DELETE FROM remoteops.device_heartbeat_receipts WHERE organization_id = ANY($1::uuid[])",
      [organizationIds],
    );
    await client.query(
      "DELETE FROM remoteops.completed_registration_attempts WHERE organization_id = ANY($1::uuid[])",
      [organizationIds],
    );
    await client.query(
      "DELETE FROM remoteops.device_registration_records WHERE organization_id = ANY($1::uuid[])",
      [organizationIds],
    );
    await client.query("DELETE FROM remoteops.device_credentials WHERE id = ANY($1::uuid[])", [
      credentialIds,
    ]);
    await client.query("DELETE FROM remoteops.device_asset_bindings WHERE id = ANY($1::uuid[])", [
      contexts.map((context) => context.bindingId),
    ]);
    await client.query("DELETE FROM remoteops.devices WHERE id = ANY($1::uuid[])", [
      contexts.map((context) => context.deviceId),
    ]);
    await client.query("DELETE FROM remoteops.assets WHERE id = ANY($1::uuid[])", [
      contexts.map((context) => context.assetId),
    ]);
    await client.query(
      `DELETE FROM remoteops.organization_memberships
       WHERE organization_id = ANY($1::uuid[])
         AND user_id = $2`,
      [organizationIds, fixture.actorUserId],
    );
    await client.query("DELETE FROM remoteops.users WHERE id = $1", [fixture.actorUserId]);
    await client.query("DELETE FROM remoteops.organizations WHERE id = ANY($1::uuid[])", [
      organizationIds,
    ]);
    await client.query("COMMIT");
  } catch (error) {
    try {
      await client.query("ROLLBACK");
    } catch (rollbackError) {
      throw new AggregateError(
        [safeFailure(error), safeFailure(rollbackError)],
        "exact heartbeat fixture cleanup and rollback failed",
        { cause: rollbackError },
      );
    }
    throw error;
  }
}

async function expectFixtureAbsent(migratorPool: Pool, fixture: Fixture): Promise<void> {
  const organizationIds = fixtureOrganizationIds(fixture);
  const credentialIds = fixtureCredentialIds(fixture);
  const contexts = fixtureContexts(fixture);

  const results = await Promise.all([
    migratorPool.query<{ count: string }>(
      "SELECT count(*)::text AS count FROM remoteops.organizations WHERE id = ANY($1::uuid[])",
      [organizationIds],
    ),
    migratorPool.query<{ count: string }>(
      "SELECT count(*)::text AS count FROM remoteops.users WHERE id = $1",
      [fixture.actorUserId],
    ),
    migratorPool.query<{ count: string }>(
      `SELECT count(*)::text AS count
       FROM remoteops.organization_memberships
       WHERE organization_id = ANY($1::uuid[])
         AND user_id = $2`,
      [organizationIds, fixture.actorUserId],
    ),
    migratorPool.query<{ count: string }>(
      "SELECT count(*)::text AS count FROM remoteops.assets WHERE id = ANY($1::uuid[])",
      [contexts.map((context) => context.assetId)],
    ),
    migratorPool.query<{ count: string }>(
      "SELECT count(*)::text AS count FROM remoteops.devices WHERE id = ANY($1::uuid[])",
      [contexts.map((context) => context.deviceId)],
    ),
    migratorPool.query<{ count: string }>(
      "SELECT count(*)::text AS count FROM remoteops.device_asset_bindings WHERE id = ANY($1::uuid[])",
      [contexts.map((context) => context.bindingId)],
    ),
    migratorPool.query<{ count: string }>(
      "SELECT count(*)::text AS count FROM remoteops.device_credentials WHERE id = ANY($1::uuid[])",
      [credentialIds],
    ),
    migratorPool.query<{ count: string }>(
      "SELECT count(*)::text AS count FROM remoteops.device_registration_records WHERE organization_id = ANY($1::uuid[])",
      [organizationIds],
    ),
    migratorPool.query<{ count: string }>(
      "SELECT count(*)::text AS count FROM remoteops.completed_registration_attempts WHERE organization_id = ANY($1::uuid[])",
      [organizationIds],
    ),
    migratorPool.query<{ count: string }>(
      "SELECT count(*)::text AS count FROM remoteops.device_lifecycle_audit_events WHERE organization_id = ANY($1::uuid[])",
      [organizationIds],
    ),
    migratorPool.query<{ count: string }>(
      "SELECT count(*)::text AS count FROM remoteops.device_heartbeat_receipts WHERE organization_id = ANY($1::uuid[])",
      [organizationIds],
    ),
    migratorPool.query<{ count: string }>(
      "SELECT count(*)::text AS count FROM remoteops.device_heartbeat_receipts WHERE id = $1",
      [fixture.receiptId],
    ),
  ]);

  for (const result of results) {
    expect(result.rows[0]?.count).toBe("0");
  }
}

async function receiptAndAuditCounts(
  migrator: Pool | PoolClient,
  fixture: Fixture,
): Promise<{ readonly audits: string; readonly receipts: string }> {
  const result = await migrator.query<{ audits: string; receipts: string }>(
    `SELECT
       (SELECT count(*)::text
          FROM remoteops.device_heartbeat_receipts
         WHERE organization_id = ANY($1::uuid[])) AS receipts,
       (SELECT count(*)::text
          FROM remoteops.device_lifecycle_audit_events
         WHERE organization_id = ANY($1::uuid[])
            OR credential_id = ANY($2::uuid[])) AS audits`,
    [fixtureOrganizationIds(fixture), fixtureCredentialIds(fixture)],
  );

  const row = result.rows[0];
  if (row === undefined) {
    throw new Error("the migrator receipt and audit count query returned no row");
  }
  return row;
}

function errorSurfaceContainsSecret(
  error: unknown,
  secretSources: readonly SyntheticSecret[],
): boolean {
  const surface =
    error instanceof Error
      ? JSON.stringify(error, Object.getOwnPropertyNames(error))
      : (JSON.stringify(error) ?? "");

  return secretSources.some((source) => surface.includes(source.marker));
}

function safeFailure(error: unknown): Error {
  if (error instanceof Error) {
    return error;
  }

  return new Error("privileged device heartbeat flow behavior failed");
}

describe("privileged device heartbeat setup teardown", () => {
  it("releases a rollback-broken setup client and preserves rollback and release failures", async () => {
    const rollbackFailure = new Error("setup rollback failure");
    const releaseFailure = new Error("setup release failure");
    const calls: unknown[][] = [];
    const teardownFailures: Error[] = [];
    const client = {
      release(error?: Error | boolean): void {
        calls.push(["release", error]);
        throw releaseFailure;
      },
      async query(sqlText: string): Promise<unknown> {
        calls.push(["query", sqlText]);
        if (sqlText === "ROLLBACK") {
          throw rollbackFailure;
        }
        return { rows: [] };
      },
    } as unknown as PoolClient;

    await rollbackAndRelease(client, true, teardownFailures);

    expect(calls).toEqual([
      ["query", "ROLLBACK"],
      ["release", true],
    ]);
    expect(teardownFailures).toEqual([rollbackFailure, releaseFailure]);
  });
});

describe("privileged device heartbeat runtime receipt flow", () => {
  it("persists one server-timed receipt, denies every invalid context generically, and rolls back a duplicate receipt", async () => {
    const sensitiveBuffers: Buffer[] = [];
    const outstandingSecrets: HighEntropySecret[] = [];
    const syntheticVerifierPepper = randomBytes(32);
    sensitiveBuffers.push(syntheticVerifierPepper);
    const verifier = createDeviceRegistrationVerifier(syntheticVerifierPepper);
    const fixture = createFixture(sensitiveBuffers, verifier.keyId);
    const wrongSecret = createSyntheticSecret(sensitiveBuffers);
    let runtimePoolForTeardown: Pool | undefined;
    let migratorPoolForTeardown: Pool | undefined;
    let setupClient: PoolClient | undefined;
    let setupTransactionOpen = false;
    let cleanupClient: PoolClient | undefined;
    let primaryFailure: Error | undefined;
    const teardownFailures: Error[] = [];

    try {
      const runtimePool = createSingleConnectionRuntimePool();
      runtimePoolForTeardown = runtimePool;
      const migratorPool = createMigratorPool({ max: 1 });
      migratorPoolForTeardown = migratorPool;
      const service = createDeviceHeartbeatService({
        transactionRunner: createPgTransactionRunner(runtimePool),
        uuidFactory: () => fixture.receiptId,
        verifier,
      });
      let presenceEvaluationTime = new Date(0);
      const presenceRepository = new DevicePresenceRepository(
        runtimePool,
        () => presenceEvaluationTime,
      );
      const setupQueryClient = await migratorPool.connect();
      setupClient = setupQueryClient;
      await setupQueryClient.query("BEGIN");
      setupTransactionOpen = true;
      await seedFixture(setupQueryClient, fixture, verifier, outstandingSecrets);
      await setupQueryClient.query("COMMIT");
      setupTransactionOpen = false;

      const presenceScope = await createMembershipAuthorizationPolicy(runtimePool).authorize(
        { kind: "operator", userId: fixture.actorUserId },
        "device-presence:read",
      );
      if (presenceScope === undefined) {
        throw new Error("the heartbeat fixture actor did not receive presence scope");
      }
      expect(
        await presenceRepository.findByDeviceId(presenceScope, fixture.primary.deviceId),
      ).toMatchObject({
        lastHeartbeatReceivedAt: null,
        status: "unknown",
        statusReason: null,
      });
      await expect(
        presenceRepository.findByDeviceId(presenceScope, fixture.invalidDevice.deviceId),
      ).resolves.toBeUndefined();
      await expect(
        presenceRepository.findByDeviceId(presenceScope, fixture.endedBinding.deviceId),
      ).resolves.toBeUndefined();

      const beforeResult = await setupQueryClient.query<ServerClockRow>(
        "SELECT clock_timestamp() AS now",
      );
      const before = beforeResult.rows[0]?.now;
      if (!(before instanceof Date)) {
        throw new Error("the migrator did not return the pre-heartbeat server clock");
      }

      expect(
        await recordWithFreshSecret(
          service,
          fixture.primary.credentialId,
          fixture.primary.secret,
          outstandingSecrets,
        ),
      ).toBe(true);

      const afterResult = await setupQueryClient.query<ServerClockRow>(
        "SELECT clock_timestamp() AS now",
      );
      const after = afterResult.rows[0]?.now;
      if (!(after instanceof Date)) {
        throw new Error("the migrator did not return the post-heartbeat server clock");
      }

      const receiptResult = await setupQueryClient.query<ReceiptRow>(
        `SELECT
           id,
           organization_id,
           device_id,
           asset_id,
           device_asset_binding_id,
           credential_id,
           received_at
         FROM remoteops.device_heartbeat_receipts
         WHERE id = $1`,
        [fixture.receiptId],
      );
      expect(receiptResult.rows).toHaveLength(1);
      const receipt = receiptResult.rows[0];
      if (receipt === undefined) {
        throw new Error("the committed heartbeat receipt was absent");
      }
      expect({
        asset_id: receipt.asset_id,
        credential_id: receipt.credential_id,
        device_asset_binding_id: receipt.device_asset_binding_id,
        device_id: receipt.device_id,
        id: receipt.id,
        organization_id: receipt.organization_id,
      }).toEqual({
        asset_id: fixture.primary.assetId,
        credential_id: fixture.primary.credentialId,
        device_asset_binding_id: fixture.primary.bindingId,
        device_id: fixture.primary.deviceId,
        id: fixture.receiptId,
        organization_id: fixture.primaryOrganizationId,
      });
      expect(receipt.received_at).toBeInstanceOf(Date);
      expect(receipt.received_at.getTime()).toBeGreaterThanOrEqual(before.getTime());
      expect(receipt.received_at.getTime()).toBeLessThanOrEqual(after.getTime());
      presenceEvaluationTime = new Date(receipt.received_at.getTime());
      expect(
        await presenceRepository.findByDeviceId(presenceScope, fixture.primary.deviceId),
      ).toMatchObject({
        lastHeartbeatReceivedAt: receipt.received_at,
        status: "online",
        statusReason: null,
      });
      expect(await receiptAndAuditCounts(setupQueryClient, fixture)).toEqual({
        audits: "0",
        receipts: "1",
      });

      const denials: ReadonlyArray<{
        readonly credentialId: string;
        readonly secret: SyntheticSecret;
      }> = [
        { credentialId: randomUUID(), secret: wrongSecret },
        { credentialId: fixture.primary.credentialId, secret: wrongSecret },
        { credentialId: fixture.secondary.credentialId, secret: fixture.primary.secret },
        { credentialId: fixture.invalidDevice.credentialId, secret: fixture.invalidDevice.secret },
        { credentialId: fixture.inactiveAsset.credentialId, secret: fixture.inactiveAsset.secret },
        { credentialId: fixture.endedBinding.credentialId, secret: fixture.endedBinding.secret },
        {
          credentialId: fixture.revokedCredential.credentialId,
          secret: fixture.revokedCredential.secret,
        },
        { credentialId: fixture.keyMismatch.credentialId, secret: fixture.keyMismatch.secret },
      ];
      for (const denial of denials) {
        expect(
          await recordWithFreshSecret(
            service,
            denial.credentialId,
            denial.secret,
            outstandingSecrets,
          ),
        ).toBe(false);
      }
      expect(await receiptAndAuditCounts(setupQueryClient, fixture)).toEqual({
        audits: "0",
        receipts: "1",
      });

      let duplicateError: unknown;
      try {
        await recordWithFreshSecret(
          service,
          fixture.primary.credentialId,
          fixture.primary.secret,
          outstandingSecrets,
        );
      } catch (error) {
        duplicateError = error;
      }
      expect(databaseErrorCode(duplicateError)).toBe("23505");
      expect(databaseConstraint(duplicateError)).toBe("device_heartbeat_receipts_pkey");
      expect(
        errorSurfaceContainsSecret(duplicateError, [
          ...fixtureContexts(fixture).map((context) => context.secret),
          wrongSecret,
        ]),
      ).toBe(false);

      expect(
        await recordWithFreshSecret(service, randomUUID(), wrongSecret, outstandingSecrets),
      ).toBe(false);
      expect(await receiptAndAuditCounts(setupQueryClient, fixture)).toEqual({
        audits: "0",
        receipts: "1",
      });
    } catch (error) {
      primaryFailure = safeFailure(error);
    } finally {
      for (const secret of outstandingSecrets) {
        try {
          disposeHighEntropySecret(secret);
        } catch (error) {
          teardownFailures.push(safeFailure(error));
        }
      }
      for (const buffer of sensitiveBuffers) {
        try {
          buffer.fill(0);
        } catch (error) {
          teardownFailures.push(safeFailure(error));
        }
      }

      await rollbackAndRelease(setupClient, setupTransactionOpen, teardownFailures);

      let cleanupConnectionBroken = false;
      if (migratorPoolForTeardown !== undefined) {
        try {
          await removeLifecycleAuditEvents(
            migratorPoolForTeardown,
            "device",
            fixtureOrganizationIds(fixture),
          );
          cleanupClient = await migratorPoolForTeardown.connect();
          await cleanupFixture(cleanupClient, fixture);
        } catch (error) {
          cleanupConnectionBroken = true;
          teardownFailures.push(safeFailure(error));
        } finally {
          if (cleanupClient !== undefined) {
            try {
              if (cleanupConnectionBroken) {
                (cleanupClient as unknown as { release(error?: Error | boolean): void }).release(
                  true,
                );
              } else {
                cleanupClient.release();
              }
            } catch (error) {
              teardownFailures.push(safeFailure(error));
            }
          }
        }
        try {
          await expectFixtureAbsent(migratorPoolForTeardown, fixture);
        } catch (error) {
          teardownFailures.push(safeFailure(error));
        }
      } else {
        teardownFailures.push(
          new Error("migrator pool was unavailable for exact heartbeat fixture cleanup"),
        );
      }

      for (const [pool, failure] of [
        [runtimePoolForTeardown, "runtime heartbeat pool shutdown failed"],
        [migratorPoolForTeardown, "migrator heartbeat pool shutdown failed"],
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
        "privileged device heartbeat behavior and cleanup failed",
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
      throw new AggregateError(teardownFailures, "privileged device heartbeat cleanup failed");
    }
  }, 60_000);
});
