import { randomUUID } from "node:crypto";

import type { Pool, PoolClient } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { createApp, type ControlPlaneDependencies } from "../../src/app.js";
import { createRuntimePool } from "../../src/database/runtime-pool.js";
import { DevicePresenceRepository } from "../../src/device-presence/repository.js";
import { ControlPlaneCondition } from "../../src/device-presence/policy.js";
import { IncidentRepository } from "../../src/incidents/repository.js";
import { UserDirectory } from "../../src/organization-membership/user-directory.js";
import { RemoteJobRepository } from "../../src/remote-jobs/repository.js";
import {
  createMembershipAuthorizationPolicy,
  type AuthorizationScope,
} from "../../src/tenant-authorization/policy.js";

import { provisionFixtureRoots, removeFixtureRoots } from "./fixture-roots.js";
import { asError, rollbackAndRelease, throwFailures } from "./support.js";

interface PresenceContext {
  readonly assetId: string;
  readonly bindingId: string;
  readonly credentialId: string;
  readonly deviceId: string;
  readonly organizationId: string;
}

interface PresenceFixture {
  readonly organizationAId: string;
  readonly organizationBId: string;
  readonly userAId: string;
  readonly userBId: string;
  readonly observedA: PresenceContext;
  readonly unknownA: PresenceContext;
  readonly observedB: PresenceContext;
}

function presenceContext(organizationId: string): PresenceContext {
  return {
    assetId: randomUUID(),
    bindingId: randomUUID(),
    credentialId: randomUUID(),
    deviceId: randomUUID(),
    organizationId,
  };
}

function createFixture(): PresenceFixture {
  const organizationAId = randomUUID();
  const organizationBId = randomUUID();

  return {
    observedA: presenceContext(organizationAId),
    observedB: presenceContext(organizationBId),
    organizationAId,
    organizationBId,
    unknownA: presenceContext(organizationAId),
    userAId: randomUUID(),
    userBId: randomUUID(),
  };
}

async function seedPresenceFixture(client: PoolClient, fixture: PresenceFixture): Promise<void> {
  await provisionFixtureRoots({
    memberships: [
      { organizationId: fixture.organizationAId, userId: fixture.userAId },
      { organizationId: fixture.organizationBId, userId: fixture.userBId },
    ],
    organizations: [
      { displayName: "Presence organization A", id: fixture.organizationAId },
      { displayName: "Presence organization B", id: fixture.organizationBId },
    ],
    users: [
      { displayName: "Presence user A", id: fixture.userAId },
      { displayName: "Presence user B", id: fixture.userBId },
    ],
  });

  const contexts = [fixture.observedA, fixture.unknownA, fixture.observedB];
  for (const [index, context] of contexts.entries()) {
    await client.query(
      `INSERT INTO remoteops.assets (id, organization_id, display_name)
       VALUES ($1, $2, $3)`,
      [context.assetId, context.organizationId, `Presence asset ${index}`],
    );
    await client.query(
      `INSERT INTO remoteops.devices (id, organization_id, state)
       VALUES ($1, $2, 'active')`,
      [context.deviceId, context.organizationId],
    );
    await client.query(
      `INSERT INTO remoteops.device_asset_bindings (id, organization_id, device_id, asset_id)
       VALUES ($1, $2, $3, $4)`,
      [context.bindingId, context.organizationId, context.deviceId, context.assetId],
    );
    await client.query(
      `INSERT INTO remoteops.device_credentials (
         id,
         device_id,
         secret_verifier,
         verifier_key_id,
         state
       )
       VALUES ($1, $2, $3, $4, 'active')`,
      [context.credentialId, context.deviceId, Buffer.alloc(32, index + 1), "v1"],
    );
  }
}

async function insertReceipt(client: PoolClient, context: PresenceContext): Promise<Date> {
  const result = await client.query<{ readonly received_at: Date }>(
    `INSERT INTO remoteops.device_heartbeat_receipts (
       id,
       organization_id,
       device_id,
       asset_id,
       device_asset_binding_id,
       credential_id
     )
     VALUES ($1, $2, $3, $4, $5, $6)
     RETURNING received_at`,
    [
      randomUUID(),
      context.organizationId,
      context.deviceId,
      context.assetId,
      context.bindingId,
      context.credentialId,
    ],
  );
  const receivedAt = result.rows[0]?.received_at;
  if (!(receivedAt instanceof Date) || Number.isNaN(receivedAt.getTime())) {
    throw new Error("the integration receipt did not return server receipt time");
  }

  return receivedAt;
}

// A health snapshot, as a device reports it (ADR-004), for the console's reads.
async function insertHealthSnapshot(
  client: PoolClient,
  context: PresenceContext,
  serviceState: "degraded" | "healthy" | "unhealthy",
): Promise<void> {
  await client.query(
    `INSERT INTO remoteops.device_health_snapshots (
       organization_id,
       device_id,
       asset_id,
       device_asset_binding_id,
       schema_version,
       service_state
     )
     VALUES ($1, $2, $3, $4, 1, $5)`,
    [context.organizationId, context.deviceId, context.assetId, context.bindingId, serviceState],
  );
}

async function scopeFor(
  client: PoolClient,
  userId: string,
  action: "device-health:read" | "device-presence:read",
): Promise<AuthorizationScope> {
  const scope = await createMembershipAuthorizationPolicy(client).authorize(
    { kind: "operator", userId },
    action,
  );
  if (scope === undefined) {
    throw new Error(`the fixture membership did not authorize ${action}`);
  }
  return scope;
}

function asPresenceCollection(value: unknown): Array<Record<string, unknown>> {
  if (!Array.isArray(value)) {
    throw new Error("expected a presence collection response");
  }

  return value.map((item) => {
    if (typeof item !== "object" || item === null) {
      throw new Error("expected every presence item to be an object");
    }

    return item as Record<string, unknown>;
  });
}

function byDeviceId(
  collection: readonly Record<string, unknown>[],
  deviceId: string,
): Record<string, unknown> {
  const item = collection.find((candidate) => candidate.deviceId === deviceId);
  if (item === undefined) {
    throw new Error(`expected presence for device ${deviceId}`);
  }

  return item;
}

async function expectFixtureAbsent(pool: Pool, fixture: PresenceFixture): Promise<void> {
  const teardownFailures: Error[] = [];
  const contexts = [fixture.observedA, fixture.unknownA, fixture.observedB];

  try {
    const [assets, devices, bindings, credentials, receipts] = await Promise.all([
      pool.query<{ count: string }>(
        "SELECT count(*)::text AS count FROM remoteops.assets WHERE id = ANY($1::uuid[])",
        [contexts.map((context) => context.assetId)],
      ),
      pool.query<{ count: string }>(
        "SELECT count(*)::text AS count FROM remoteops.devices WHERE id = ANY($1::uuid[])",
        [contexts.map((context) => context.deviceId)],
      ),
      pool.query<{ count: string }>(
        "SELECT count(*)::text AS count FROM remoteops.device_asset_bindings WHERE id = ANY($1::uuid[])",
        [contexts.map((context) => context.bindingId)],
      ),
      pool.query<{ count: string }>(
        `SELECT count(*)::text AS count
         FROM remoteops.device_credentials
         WHERE id = ANY($1::uuid[])`,
        [contexts.map((context) => context.credentialId)],
      ),
      pool.query<{ count: string }>(
        `SELECT count(*)::text AS count
         FROM remoteops.device_heartbeat_receipts
         WHERE organization_id = ANY($1::uuid[])`,
        [[fixture.organizationAId, fixture.organizationBId]],
      ),
    ]);
    for (const result of [assets, devices, bindings, credentials, receipts]) {
      expect(result.rows[0]?.count).toBe("0");
    }
  } catch (error) {
    teardownFailures.push(
      asError(error, "device presence generated-row absence verification failed"),
    );
  }

  try {
    await removeFixtureRoots({
      memberships: [
        { organizationId: fixture.organizationAId, userId: fixture.userAId },
        { organizationId: fixture.organizationBId, userId: fixture.userBId },
      ],
      organizations: [
        { displayName: "Presence organization A", id: fixture.organizationAId },
        { displayName: "Presence organization B", id: fixture.organizationBId },
      ],
      users: [
        { displayName: "Presence user A", id: fixture.userAId },
        { displayName: "Presence user B", id: fixture.userBId },
      ],
    });
  } catch (error) {
    teardownFailures.push(asError(error, "device presence fixture root cleanup failed"));
  }

  try {
    const [organizations, users, memberships] = await Promise.all([
      pool.query<{ count: string }>(
        "SELECT count(*)::text AS count FROM remoteops.organizations WHERE id = ANY($1::uuid[])",
        [[fixture.organizationAId, fixture.organizationBId]],
      ),
      pool.query<{ count: string }>(
        "SELECT count(*)::text AS count FROM remoteops.users WHERE id = ANY($1::uuid[])",
        [[fixture.userAId, fixture.userBId]],
      ),
      pool.query<{ count: string }>(
        `SELECT count(*)::text AS count
         FROM remoteops.organization_memberships
         WHERE organization_id = ANY($1::uuid[]) OR user_id = ANY($2::uuid[])`,
        [
          [fixture.organizationAId, fixture.organizationBId],
          [fixture.userAId, fixture.userBId],
        ],
      ),
    ]);
    for (const result of [organizations, users, memberships]) {
      expect(result.rows[0]?.count).toBe("0");
    }
  } catch (error) {
    teardownFailures.push(
      asError(error, "device presence fixture root absence verification failed"),
    );
  }

  throwFailures(undefined, teardownFailures, "device presence fixture cleanup");
}

function requiredDependencies(
  client: PoolClient,
  repository: DevicePresenceRepository,
  trustedPrincipalResolver: ControlPlaneDependencies["trustedPrincipalResolver"],
): ControlPlaneDependencies {
  return {
    assetRepository: {} as ControlPlaneDependencies["assetRepository"],
    authorizationPolicy: createMembershipAuthorizationPolicy(client),
    credentialRecoveryAuthorizationService: { authorize: () => Promise.resolve(undefined) },
    credentialRevocationService: { revoke: () => Promise.resolve(undefined) },
    devicePresenceRepository: repository,
    // A device's page also reads its asset's incidents and its jobs.
    incidentRepository: new IncidentRepository(client),
    registrationMaterialIssuanceService: { issue: () => Promise.resolve(undefined) },
    remoteJobRepository: new RemoteJobRepository(client, randomUUID),
    siteRepository: {} as ControlPlaneDependencies["siteRepository"],
    trustedPrincipalResolver,
    userDirectory: new UserDirectory(client),
  };
}

describe("device presence tenant isolation runtime boundary", () => {
  let pool: Pool | undefined;

  beforeAll(() => {
    pool = createRuntimePool();
  });

  afterAll(async () => {
    await pool?.end();
  });

  it("projects deterministic freshness while denying cross-tenant collection and direct-ID access", async () => {
    const testPool = pool;
    if (testPool === undefined) {
      throw new Error("the integration database pool was not initialized");
    }

    const fixture = createFixture();
    let client: PoolClient | undefined;
    let app: ReturnType<typeof createApp> | undefined;
    let transactionOpen = false;
    let primaryFailure: Error | undefined;
    const teardownFailures: Error[] = [];

    try {
      client = await testPool.connect();
      const transactionClient = client;
      await transactionClient.query("BEGIN");
      transactionOpen = true;
      await seedPresenceFixture(transactionClient, fixture);

      const firstObservedAReceipt = await insertReceipt(transactionClient, fixture.observedA);
      await transactionClient.query("SELECT pg_sleep(0.02)");
      const latestObservedAReceipt = await insertReceipt(transactionClient, fixture.observedA);
      const observedBReceipt = await insertReceipt(transactionClient, fixture.observedB);
      expect(latestObservedAReceipt.getTime()).toBeGreaterThan(firstObservedAReceipt.getTime());
      await insertHealthSnapshot(transactionClient, fixture.observedA, "degraded");
      await insertHealthSnapshot(transactionClient, fixture.observedB, "unhealthy");

      let evaluatedAt = new Date(latestObservedAReceipt.getTime() + 5 * 60 * 1_000);
      let trustedPrincipalId: string | undefined = fixture.userAId;
      // ADR-009: this instance started long before the receipts.
      const condition = new ControlPlaneCondition(
        new Date(firstObservedAReceipt.getTime() - 3_600_000),
      );
      const repository = new DevicePresenceRepository(
        transactionClient,
        () => evaluatedAt,
        condition,
      );
      app = createApp(
        requiredDependencies(transactionClient, repository, () => trustedPrincipalId),
      );

      const dashboardAResponse = await app.inject({
        method: "GET",
        url: "/dashboard/devices",
      });
      expect(dashboardAResponse.statusCode).toBe(200);
      expect(dashboardAResponse.headers["content-type"]).toBe("text/html; charset=utf-8");
      // ADR-008: the header names the signed-in user, read as the runtime role.
      expect(dashboardAResponse.body).toContain('<span class="user-name">Presence user A</span>');
      expect(dashboardAResponse.body).not.toContain("Presence user B");
      // ADR-008: devices by their assets' names, linked to their pages.
      expect(dashboardAResponse.body).toContain(
        `<a href="/dashboard/devices/${fixture.observedA.deviceId}">Presence asset 0</a>`,
      );
      expect(dashboardAResponse.body).toContain(
        `<a href="/dashboard/devices/${fixture.unknownA.deviceId}">Presence asset 1</a>`,
      );
      expect(dashboardAResponse.body).toContain('<span class="badge tone-warn">Degraded</span>');
      expect(dashboardAResponse.body).not.toContain("Presence asset 2");
      expect(dashboardAResponse.body).not.toContain("Presence organization B");
      expect(dashboardAResponse.body).not.toContain(fixture.organizationBId);
      expect(dashboardAResponse.body).not.toContain(fixture.observedB.assetId);
      expect(dashboardAResponse.body).not.toContain(fixture.observedB.deviceId);
      expect(dashboardAResponse.body).not.toContain("Unhealthy");

      // The console's reads, as the runtime role: A's devices with names and
      // health, and A's organization only in the filter.
      const [presenceScopeA, healthScopeA] = await Promise.all([
        scopeFor(transactionClient, fixture.userAId, "device-presence:read"),
        scopeFor(transactionClient, fixture.userAId, "device-health:read"),
      ]);
      const namedA = await repository.listWithNames(presenceScopeA, healthScopeA);
      expect(
        namedA.map(({ health, names, presence }) => [
          presence.deviceId,
          presence.status,
          names.asset,
          names.organization,
          health?.serviceState ?? null,
        ]),
      ).toEqual([
        [fixture.unknownA.deviceId, "unknown", "Presence asset 1", "Presence organization A", null],
        [
          fixture.observedA.deviceId,
          "online",
          "Presence asset 0",
          "Presence organization A",
          "degraded",
        ],
      ]);
      expect(
        namedA.find(({ presence }) => presence.deviceId === fixture.observedA.deviceId)?.bindingId,
      ).toBe(fixture.observedA.bindingId);
      await expect(
        repository.findWithNames(presenceScopeA, healthScopeA, fixture.observedB.deviceId),
      ).resolves.toBeUndefined();
      await expect(repository.listViewerOrganizations(presenceScopeA)).resolves.toEqual([
        { id: fixture.organizationAId, name: "Presence organization A" },
      ]);

      // A's device page names it and its health; B's device and B's filter
      // answer 404 without B's names.
      const devicePageA = await app.inject({
        method: "GET",
        url: `/dashboard/devices/${fixture.observedA.deviceId}`,
      });
      expect(devicePageA.statusCode).toBe(200);
      expect(devicePageA.body).toContain("<h1>Presence asset 0</h1>");
      expect(devicePageA.body).toContain(
        '<span class="badge tone-ok">Online</span><span class="badge tone-warn">Degraded</span>',
      );
      expect(devicePageA.body).toContain(`<dd>${fixture.observedA.bindingId}</dd>`);
      expect(devicePageA.body).toContain("No unresolved incidents on this device.");
      expect(devicePageA.body).toContain("No remote jobs on this device yet.");
      for (const url of [
        `/dashboard/devices/${fixture.observedB.deviceId}`,
        `/dashboard/devices?organization=${fixture.organizationBId}`,
      ]) {
        const hidden = await app.inject({ method: "GET", url });
        expect(hidden.statusCode, url).toBe(404);
        expect(hidden.body).not.toContain("Presence asset 2");
        expect(hidden.body).not.toContain("Presence organization B");
        expect(hidden.body).not.toContain("Unhealthy");
      }

      const collectionAResponse = await app.inject({
        method: "GET",
        url: "/device-presences",
      });
      expect(collectionAResponse.statusCode).toBe(200);
      const collectionA = asPresenceCollection(collectionAResponse.json());
      expect(collectionA).toHaveLength(2);
      expect(collectionA.map((item) => item.deviceId).sort()).toEqual(
        [fixture.observedA.deviceId, fixture.unknownA.deviceId].sort(),
      );
      expect(byDeviceId(collectionA, fixture.observedA.deviceId)).toMatchObject({
        assetId: fixture.observedA.assetId,
        deviceId: fixture.observedA.deviceId,
        evaluatedAt: evaluatedAt.toISOString(),
        lastHeartbeatReceivedAt: latestObservedAReceipt.toISOString(),
        organizationId: fixture.organizationAId,
        status: "online",
        statusReason: null,
      });
      expect(byDeviceId(collectionA, fixture.unknownA.deviceId)).toMatchObject({
        assetId: fixture.unknownA.assetId,
        deviceId: fixture.unknownA.deviceId,
        evaluatedAt: evaluatedAt.toISOString(),
        lastHeartbeatReceivedAt: null,
        organizationId: fixture.organizationAId,
        status: "unknown",
        statusReason: null,
      });

      const hiddenDirectB = await app.inject({
        method: "GET",
        url: `/device-presences/${fixture.observedB.deviceId}`,
      });
      expect(hiddenDirectB.statusCode).toBe(404);
      expect(hiddenDirectB.json()).toEqual({ error: "not found" });

      evaluatedAt = new Date(latestObservedAReceipt.getTime() + 5 * 60 * 1_000 + 1);
      const staleDirectA = await app.inject({
        method: "GET",
        url: `/device-presences/${fixture.observedA.deviceId}`,
      });
      expect(staleDirectA.statusCode).toBe(200);
      expect(staleDirectA.json()).toMatchObject({
        lastHeartbeatReceivedAt: latestObservedAReceipt.toISOString(),
        status: "offline",
        statusReason: null,
      });

      // Refused traffic within the freshness window turns that stale device
      // `unknown`, with the reason, until the window has passed.
      condition.recordRefusedTraffic(evaluatedAt);
      const degradedDirectA = await app.inject({
        method: "GET",
        url: `/device-presences/${fixture.observedA.deviceId}`,
      });
      expect(degradedDirectA.json()).toMatchObject({
        status: "unknown",
        statusReason: "control-plane-refused-traffic",
      });
      const degradedDashboardA = await app.inject({
        method: "GET",
        url: `/dashboard/devices/${fixture.observedA.deviceId}`,
      });
      expect(degradedDashboardA.body).toContain('<span class="badge tone-neutral">Unknown</span>');
      expect(degradedDashboardA.body).toContain(
        "the control plane refused device traffic in that time",
      );
      expect(degradedDashboardA.body).not.toContain(fixture.observedB.deviceId);

      evaluatedAt = new Date(evaluatedAt.getTime() + 5 * 60 * 1_000 + 1);
      const recoveredDirectA = await app.inject({
        method: "GET",
        url: `/device-presences/${fixture.observedA.deviceId}`,
      });
      expect(recoveredDirectA.json()).toMatchObject({ status: "offline", statusReason: null });

      trustedPrincipalId = fixture.userBId;
      evaluatedAt = new Date(observedBReceipt.getTime());
      const dashboardBResponse = await app.inject({
        method: "GET",
        url: "/dashboard/devices",
      });
      expect(dashboardBResponse.statusCode).toBe(200);
      expect(dashboardBResponse.body).toContain('<span class="user-name">Presence user B</span>');
      expect(dashboardBResponse.body).not.toContain("Presence user A");
      expect(dashboardBResponse.body).toContain(
        `<a href="/dashboard/devices/${fixture.observedB.deviceId}">Presence asset 2</a>`,
      );
      expect(dashboardBResponse.body).toContain('<span class="badge tone-bad">Unhealthy</span>');
      expect(dashboardBResponse.body).not.toContain("Presence asset 0");
      expect(dashboardBResponse.body).not.toContain("Presence asset 1");
      expect(dashboardBResponse.body).not.toContain("Degraded");
      expect(dashboardBResponse.body).not.toContain(fixture.organizationAId);
      expect(dashboardBResponse.body).not.toContain(fixture.observedA.assetId);
      expect(dashboardBResponse.body).not.toContain(fixture.observedA.deviceId);
      expect(dashboardBResponse.body).not.toContain(fixture.unknownA.assetId);
      expect(dashboardBResponse.body).not.toContain(fixture.unknownA.deviceId);

      const collectionBResponse = await app.inject({
        method: "GET",
        url: "/device-presences",
      });
      expect(collectionBResponse.statusCode).toBe(200);
      const collectionB = asPresenceCollection(collectionBResponse.json());
      expect(collectionB).toHaveLength(1);
      expect(collectionB[0]).toMatchObject({
        deviceId: fixture.observedB.deviceId,
        organizationId: fixture.organizationBId,
        status: "online",
        statusReason: null,
      });

      const hiddenDirectA = await app.inject({
        method: "GET",
        url: `/device-presences/${fixture.observedA.deviceId}`,
      });
      expect(hiddenDirectA.statusCode).toBe(404);
      expect(hiddenDirectA.json()).toEqual({ error: "not found" });
      const hiddenPageA = await app.inject({
        method: "GET",
        url: `/dashboard/devices/${fixture.observedA.deviceId}`,
      });
      expect(hiddenPageA.statusCode).toBe(404);
      expect(hiddenPageA.body).not.toContain("Presence asset 0");
      await transactionClient.query("ROLLBACK");
      transactionOpen = false;
    } catch (error) {
      primaryFailure = asError(error, "device presence tenant-isolation behavior failed");
    } finally {
      if (app !== undefined) {
        try {
          await app.close();
        } catch (error) {
          teardownFailures.push(asError(error, "device presence application shutdown failed"));
        }
      }
      await rollbackAndRelease(client, transactionOpen, teardownFailures);
      try {
        await expectFixtureAbsent(testPool, fixture);
      } catch (error) {
        teardownFailures.push(asError(error, "device presence fixture cleanup failed"));
      }
    }

    throwFailures(primaryFailure, teardownFailures, "device presence tenant-isolation behavior");
  });
});
