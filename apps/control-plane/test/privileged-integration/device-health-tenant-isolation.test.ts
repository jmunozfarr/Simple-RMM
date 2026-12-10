import { randomUUID } from "node:crypto";

import type { Pool, PoolClient } from "pg";
import { describe, expect, it } from "vitest";

import { createApp, type ControlPlaneDependencies } from "../../src/app.js";
import { createRuntimePool } from "../../src/database/runtime-pool.js";
import { DeviceHealthRepository } from "../../src/device-health/repository.js";
import { createMembershipAuthorizationPolicy } from "../../src/tenant-authorization/policy.js";

import { provisionFixtureRoots, removeFixtureRoots } from "./fixture-roots.js";
import { asError, throwFailures } from "./support.js";

interface HealthContext {
  readonly assetId: string;
  readonly bindingId: string;
  readonly deviceId: string;
  readonly organizationId: string;
}

interface Fixture {
  readonly organizationAId: string;
  readonly organizationBId: string;
  readonly staleA: HealthContext;
  readonly userAId: string;
  readonly userBId: string;
  readonly visibleA: HealthContext;
  readonly visibleB: HealthContext;
}

function createContext(organizationId: string): HealthContext {
  return {
    assetId: randomUUID(),
    bindingId: randomUUID(),
    deviceId: randomUUID(),
    organizationId,
  };
}

function createFixture(): Fixture {
  const organizationAId = randomUUID();
  const organizationBId = randomUUID();

  return {
    organizationAId,
    organizationBId,
    staleA: createContext(organizationAId),
    userAId: randomUUID(),
    userBId: randomUUID(),
    visibleA: createContext(organizationAId),
    visibleB: createContext(organizationBId),
  };
}

function snapshotFromCollection(value: unknown): Record<string, unknown> {
  if (!Array.isArray(value) || value.length !== 1) {
    throw new Error("the health collection did not contain exactly one snapshot");
  }
  const snapshot = value[0] as unknown;
  if (typeof snapshot !== "object" || snapshot === null || Array.isArray(snapshot)) {
    throw new Error("the health collection contained an invalid snapshot");
  }
  return snapshot as Record<string, unknown>;
}

async function seedContexts(client: PoolClient, fixture: Fixture): Promise<void> {
  await provisionFixtureRoots({
    memberships: [
      { organizationId: fixture.organizationAId, userId: fixture.userAId },
      { organizationId: fixture.organizationBId, userId: fixture.userBId },
    ],
    organizations: [
      { displayName: "Device health organization A", id: fixture.organizationAId },
      { displayName: "Device health organization B", id: fixture.organizationBId },
    ],
    users: [
      { displayName: "Device health user A", id: fixture.userAId },
      { displayName: "Device health user B", id: fixture.userBId },
    ],
  });

  for (const [index, context] of [fixture.visibleA, fixture.staleA, fixture.visibleB].entries()) {
    await client.query(
      `INSERT INTO remoteops.assets (id, organization_id, display_name, is_active)
       VALUES ($1, $2, $3, true)`,
      [context.assetId, context.organizationId, `Device health asset ${index}`],
    );
    await client.query(
      `INSERT INTO remoteops.devices (id, organization_id, state)
       VALUES ($1, $2, 'active')`,
      [context.deviceId, context.organizationId],
    );
    await client.query(
      `INSERT INTO remoteops.device_asset_bindings (
         id,
         organization_id,
         device_id,
         asset_id,
         ended_at
       )
       VALUES ($1, $2, $3, $4, CASE WHEN $5 THEN clock_timestamp() ELSE NULL END)`,
      [
        context.bindingId,
        context.organizationId,
        context.deviceId,
        context.assetId,
        context === fixture.staleA,
      ],
    );
    await client.query(
      `INSERT INTO remoteops.device_health_snapshots (
         organization_id,
         device_id,
         asset_id,
         device_asset_binding_id,
         schema_version,
         service_state
       )
       VALUES ($1, $2, $3, $4, 1, 'healthy')`,
      [context.organizationId, context.deviceId, context.assetId, context.bindingId],
    );
  }
}

function dependencies(
  client: PoolClient,
  repository: DeviceHealthRepository,
  resolvePrincipal: ControlPlaneDependencies["trustedPrincipalResolver"],
): ControlPlaneDependencies {
  return {
    assetRepository: {} as ControlPlaneDependencies["assetRepository"],
    authorizationPolicy: createMembershipAuthorizationPolicy(client),
    credentialRecoveryAuthorizationService: { authorize: () => Promise.resolve(undefined) },
    credentialRevocationService: { revoke: () => Promise.resolve(undefined) },
    deviceHealthRepository: repository,
    registrationMaterialIssuanceService: { issue: () => Promise.resolve(undefined) },
    siteRepository: {} as ControlPlaneDependencies["siteRepository"],
    trustedPrincipalResolver: resolvePrincipal,
  };
}

async function removeRoots(fixture: Fixture): Promise<void> {
  await removeFixtureRoots({
    memberships: [
      { organizationId: fixture.organizationAId, userId: fixture.userAId },
      { organizationId: fixture.organizationBId, userId: fixture.userBId },
    ],
    organizations: [
      { displayName: "Device health organization A", id: fixture.organizationAId },
      { displayName: "Device health organization B", id: fixture.organizationBId },
    ],
    users: [
      { displayName: "Device health user A", id: fixture.userAId },
      { displayName: "Device health user B", id: fixture.userBId },
    ],
  });
}

describe("device health tenant isolation runtime boundary", () => {
  it("returns only a member's current snapshots and hides another tenant's direct ID", async () => {
    const fixture = createFixture();
    let runtimePool: Pool | undefined;
    let client: PoolClient | undefined;
    let app: ReturnType<typeof createApp> | undefined;
    let transactionOpen = false;
    let destroyClient = false;
    let primaryFailure: Error | undefined;
    const teardownFailures: Error[] = [];

    try {
      runtimePool = createRuntimePool();
      client = await runtimePool.connect();
      await client.query("BEGIN");
      transactionOpen = true;
      await seedContexts(client, fixture);

      let principalId: string | undefined = fixture.userAId;
      app = createApp(dependencies(client, new DeviceHealthRepository(client), () => principalId));

      const [collectionA, hiddenB] = await Promise.all([
        app.inject({ method: "GET", url: "/device-health" }),
        app.inject({ method: "GET", url: `/device-health/${fixture.visibleB.deviceId}` }),
      ]);
      expect(collectionA.statusCode).toBe(200);
      expect(collectionA.headers["cache-control"]).toBe("no-store");
      expect(snapshotFromCollection(collectionA.json())).toMatchObject({
        assetId: fixture.visibleA.assetId,
        deviceId: fixture.visibleA.deviceId,
        organizationId: fixture.organizationAId,
        service: { state: "healthy" },
        version: 1,
      });
      expect(hiddenB.statusCode).toBe(404);
      expect(hiddenB.json()).toEqual({ error: "not found" });

      principalId = fixture.userBId;
      const [collectionB, hiddenA] = await Promise.all([
        app.inject({ method: "GET", url: "/device-health" }),
        app.inject({ method: "GET", url: `/device-health/${fixture.visibleA.deviceId}` }),
      ]);
      expect(collectionB.statusCode).toBe(200);
      expect(collectionB.headers["cache-control"]).toBe("no-store");
      expect(snapshotFromCollection(collectionB.json())).toMatchObject({
        assetId: fixture.visibleB.assetId,
        deviceId: fixture.visibleB.deviceId,
        organizationId: fixture.organizationBId,
        service: { state: "healthy" },
        version: 1,
      });
      expect(hiddenA.statusCode).toBe(404);
      expect(hiddenA.json()).toEqual({ error: "not found" });
    } catch (error) {
      primaryFailure = asError(error, "device health tenant-isolation test failed");
    } finally {
      if (app !== undefined) {
        try {
          await app.close();
        } catch (error) {
          teardownFailures.push(asError(error, "device health app close failed"));
        }
      }
      if (client !== undefined) {
        if (transactionOpen) {
          try {
            await client.query("ROLLBACK");
          } catch (error) {
            destroyClient = true;
            teardownFailures.push(asError(error, "device health transaction rollback failed"));
          }
        }
        try {
          (client as unknown as { release(error?: Error | boolean): void }).release(destroyClient);
        } catch (error) {
          teardownFailures.push(asError(error, "device health client release failed"));
        }
      }
      try {
        await removeRoots(fixture);
      } catch (error) {
        teardownFailures.push(asError(error, "device health fixture-root cleanup failed"));
      }
      if (runtimePool !== undefined) {
        try {
          await runtimePool.end();
        } catch (error) {
          teardownFailures.push(asError(error, "device health runtime pool shutdown failed"));
        }
      }
    }

    throwFailures(primaryFailure, teardownFailures, "device health tenant-isolation test");
  });
});
