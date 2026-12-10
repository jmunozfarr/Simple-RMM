import { randomUUID } from "node:crypto";

import type { Pool, PoolClient } from "pg";
import { describe, expect, it } from "vitest";

import { createApp, type ControlPlaneDependencies } from "../../src/app.js";
import {
  createRuntimePool,
  loadRuntimeDatabaseConfiguration,
} from "../../src/database/runtime-pool.js";
import { DevicePresenceRepository } from "../../src/device-presence/repository.js";
import { createPgTransactionRunner } from "../../src/device-registration/transaction-runner.js";
import { IncidentRepository } from "../../src/incidents/repository.js";
import {
  createIncidentService,
  IncidentTransitionConflictError,
  type IncidentService,
  type IncidentSummary,
} from "../../src/incidents/service.js";
import { RemoteJobRepository } from "../../src/remote-jobs/repository.js";
import {
  createMembershipAuthorizationPolicy,
  type AuthorizationScope,
} from "../../src/tenant-authorization/policy.js";

import { provisionFixtureRoots, removeFixtureRoots } from "./fixture-roots.js";
import { removeLifecycleAuditEvents } from "./lifecycle-audit-cleanup.js";
import { createMigratorPool } from "./support.js";

interface Target {
  readonly assetId: string;
  readonly bindingId: string;
  readonly deviceId: string;
  readonly organizationId: string;
}

interface Fixture {
  readonly organizationAId: string;
  readonly organizationBId: string;
  readonly siteAId: string;
  readonly targetA: Target;
  readonly targetB: Target;
  readonly unboundAssetAId: string;
  readonly userAId: string;
  readonly userBId: string;
}

function createTarget(organizationId: string): Target {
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
    siteAId: randomUUID(),
    targetA: createTarget(organizationAId),
    targetB: createTarget(organizationBId),
    unboundAssetAId: randomUUID(),
    userAId: randomUUID(),
    userBId: randomUUID(),
  };
}

async function seedTargets(client: PoolClient, fixture: Fixture): Promise<void> {
  // Target A is at a site; target B has none.
  await client.query(
    "INSERT INTO remoteops.sites (id, organization_id, display_name) VALUES ($1, $2, 'Incident site A')",
    [fixture.siteAId, fixture.organizationAId],
  );
  for (const [target, siteId] of [
    [fixture.targetA, fixture.siteAId],
    [fixture.targetB, null],
  ] as const) {
    await client.query(
      `INSERT INTO remoteops.assets (id, organization_id, display_name, is_active, site_id)
       VALUES ($1, $2, $3, true, $4)`,
      [target.assetId, target.organizationId, `Incident target ${target.organizationId}`, siteId],
    );
    await client.query(
      `INSERT INTO remoteops.devices (id, organization_id, state)
       VALUES ($1, $2, 'active')`,
      [target.deviceId, target.organizationId],
    );
    await client.query(
      `INSERT INTO remoteops.device_asset_bindings (
         id, organization_id, device_id, asset_id, ended_at
       ) VALUES ($1, $2, $3, $4, NULL)`,
      [target.bindingId, target.organizationId, target.deviceId, target.assetId],
    );
  }
  await client.query(
    `INSERT INTO remoteops.assets (id, organization_id, display_name, is_active)
     VALUES ($1, $2, $3, true)`,
    [fixture.unboundAssetAId, fixture.organizationAId, "Unbound incident target asset"],
  );
}

async function cleanupTargets(client: PoolClient, fixture: Fixture): Promise<void> {
  const organizationIds = [fixture.organizationAId, fixture.organizationBId];
  await client.query("DELETE FROM remoteops.incidents WHERE organization_id = ANY($1::uuid[])", [
    organizationIds,
  ]);
  await client.query(
    "DELETE FROM remoteops.device_asset_bindings WHERE organization_id = ANY($1::uuid[])",
    [organizationIds],
  );
  await client.query("DELETE FROM remoteops.devices WHERE organization_id = ANY($1::uuid[])", [
    organizationIds,
  ]);
  await client.query("DELETE FROM remoteops.assets WHERE organization_id = ANY($1::uuid[])", [
    organizationIds,
  ]);
  await client.query("DELETE FROM remoteops.sites WHERE organization_id = ANY($1::uuid[])", [
    organizationIds,
  ]);
}

async function withMigrator(
  operation: (client: PoolClient, pool: Pool) => Promise<void>,
): Promise<void> {
  const pool = createMigratorPool();
  let client: PoolClient | undefined;
  try {
    client = await pool.connect();
    await operation(client, pool);
  } finally {
    client?.release();
    await pool.end();
  }
}

async function provisionFixture(fixture: Fixture): Promise<void> {
  await provisionFixtureRoots({
    memberships: [
      { organizationId: fixture.organizationAId, userId: fixture.userAId },
      { organizationId: fixture.organizationBId, userId: fixture.userBId },
    ],
    organizations: [
      { displayName: "Incident organization A", id: fixture.organizationAId },
      { displayName: "Incident organization B", id: fixture.organizationBId },
    ],
    users: [
      { displayName: "Incident user A", id: fixture.userAId },
      { displayName: "Incident user B", id: fixture.userBId },
    ],
  });
  await withMigrator((client) => seedTargets(client, fixture));
}

async function removeFixture(fixture: Fixture): Promise<void> {
  await withMigrator(async (client, pool) => {
    await removeLifecycleAuditEvents(pool, "incident", [
      fixture.organizationAId,
      fixture.organizationBId,
    ]);
    await cleanupTargets(client, fixture);
  });
  await removeFixtureRoots({
    memberships: [
      { organizationId: fixture.organizationAId, userId: fixture.userAId },
      { organizationId: fixture.organizationBId, userId: fixture.userBId },
    ],
    organizations: [
      { displayName: "Incident organization A", id: fixture.organizationAId },
      { displayName: "Incident organization B", id: fixture.organizationBId },
    ],
    users: [
      { displayName: "Incident user A", id: fixture.userAId },
      { displayName: "Incident user B", id: fixture.userBId },
    ],
  });
}

async function scopeFor(pool: Pool, userId: string): Promise<AuthorizationScope> {
  const scope = await createMembershipAuthorizationPolicy(pool).authorize(
    { kind: "operator", userId },
    "incident:read",
  );
  if (scope === undefined) {
    throw new Error("fixture membership did not create an incident authorization scope");
  }
  return scope;
}

function requireIncident(value: IncidentSummary | undefined, message: string): IncidentSummary {
  if (value === undefined) {
    throw new Error(message);
  }
  return value;
}

async function incidentCounts(
  pool: Pool,
  organizationId: string,
): Promise<{ readonly auditCount: string; readonly incidentCount: string }> {
  const result = await pool.query<{
    readonly audit_count: string;
    readonly incident_count: string;
  }>(
    `SELECT
       (SELECT COUNT(*)::text
        FROM remoteops.incidents AS incident
        WHERE incident.organization_id = $1) AS incident_count,
       (SELECT COUNT(*)::text
        FROM remoteops.incident_lifecycle_audit_events AS audit
        WHERE audit.organization_id = $1) AS audit_count`,
    [organizationId],
  );
  const row = result.rows[0];
  if (result.rows.length !== 1 || row === undefined) {
    throw new Error("incident count query did not return one row");
  }

  return { auditCount: row.audit_count, incidentCount: row.incident_count };
}

function fixtureCounts(
  pool: Pool,
  fixture: Fixture,
): Promise<
  [
    { readonly auditCount: string; readonly incidentCount: string },
    { readonly auditCount: string; readonly incidentCount: string },
  ]
> {
  return Promise.all([
    incidentCounts(pool, fixture.organizationAId),
    incidentCounts(pool, fixture.organizationBId),
  ]);
}

function incidentApplicationDependencies(
  database: Pool,
  incidentRepository: IncidentRepository,
  incidentService: IncidentService,
  trustedPrincipalResolver: ControlPlaneDependencies["trustedPrincipalResolver"],
): ControlPlaneDependencies {
  return {
    assetRepository: {} as ControlPlaneDependencies["assetRepository"],
    authorizationPolicy: createMembershipAuthorizationPolicy(database),
    credentialRecoveryAuthorizationService: { authorize: () => Promise.resolve(undefined) },
    credentialRevocationService: { revoke: () => Promise.resolve(undefined) },
    incidentRepository,
    incidentService,
    registrationMaterialIssuanceService: { issue: () => Promise.resolve(undefined) },
    siteRepository: {} as ControlPlaneDependencies["siteRepository"],
    trustedPrincipalResolver,
  };
}

async function incidentPersistence(
  pool: Pool,
  incidentId: string,
): Promise<{
  readonly auditCount: string;
  readonly state: string;
  readonly summary: string;
  readonly updatedAt: Date;
}> {
  const result = await pool.query<{
    readonly audit_count: string;
    readonly state: string;
    readonly summary: string;
    readonly updated_at: Date;
  }>(
    `SELECT incident.state,
            incident.summary,
            incident.updated_at,
            COUNT(audit.id)::text AS audit_count
     FROM remoteops.incidents AS incident
     LEFT JOIN remoteops.incident_lifecycle_audit_events AS audit
       ON audit.organization_id = incident.organization_id
      AND audit.incident_id = incident.id
     WHERE incident.id = $1
     GROUP BY incident.state, incident.summary, incident.updated_at`,
    [incidentId],
  );
  const row = result.rows[0];
  if (result.rows.length !== 1 || row === undefined) {
    throw new Error("incident persistence query did not return one row");
  }

  return {
    auditCount: row.audit_count,
    state: row.state,
    summary: row.summary,
    updatedAt: row.updated_at,
  };
}

async function auditEvents(
  pool: Pool,
  organizationId: string,
): Promise<
  Array<{
    readonly actor_user_id: string;
    readonly authorization_context: string;
    readonly correlation_id: string;
    readonly event_type: string;
    readonly from_state: string;
    readonly id: string;
    readonly incident_id: string;
    readonly occurred_at: Date;
    readonly organization_id: string;
    readonly outcome: string;
    readonly to_state: string;
  }>
> {
  const result = await pool.query<{
    readonly actor_user_id: string;
    readonly authorization_context: string;
    readonly correlation_id: string;
    readonly event_type: string;
    readonly from_state: string;
    readonly id: string;
    readonly incident_id: string;
    readonly occurred_at: Date;
    readonly organization_id: string;
    readonly outcome: string;
    readonly to_state: string;
  }>(
    `SELECT id,
            organization_id,
            incident_id,
            occurred_at,
            actor_user_id,
            event_type,
            from_state,
            to_state,
            outcome,
            authorization_context,
            correlation_id
     FROM remoteops.incident_lifecycle_audit_events
     WHERE organization_id = $1
     ORDER BY occurred_at, id`,
    [organizationId],
  );

  return result.rows;
}

describe("incident lifecycle privileged integration", () => {
  it("persists tenant-isolated scoped records, atomic audited transitions, and stale-state conflicts", async () => {
    const fixture = createFixture();
    let runtimePool: Pool | undefined;

    try {
      await provisionFixture(fixture);
      runtimePool = createRuntimePool();
      const transactionRunner = createPgTransactionRunner(runtimePool);
      const service = createIncidentService({ transactionRunner, uuidFactory: randomUUID });
      const repository = new IncidentRepository(runtimePool);
      const scopeA = await scopeFor(runtimePool, fixture.userAId);
      const scopeB = await scopeFor(runtimePool, fixture.userBId);

      const incidentA = requireIncident(
        await service.create(scopeA, {
          assetId: fixture.targetA.assetId,
          deviceId: fixture.targetA.deviceId,
          organizationId: fixture.organizationAId,
          summary: "Replace disk in tenant A",
        }),
        "authorized incident A creation returned no incident",
      );
      const incidentB = requireIncident(
        await service.create(scopeB, {
          assetId: fixture.targetB.assetId,
          organizationId: fixture.organizationBId,
          summary: "Replace disk in tenant B",
        }),
        "authorized incident B creation returned no incident",
      );

      await expect(
        service.create(scopeA, {
          assetId: fixture.targetB.assetId,
          organizationId: fixture.organizationBId,
          summary: "Cross-tenant incident must stay hidden",
        }),
      ).resolves.toBeUndefined();
      expect(incidentA).toMatchObject({
        assetId: fixture.targetA.assetId,
        deviceAssetBindingId: fixture.targetA.bindingId,
        deviceId: fixture.targetA.deviceId,
        organizationId: fixture.organizationAId,
        state: "open",
      });
      expect(incidentB).toMatchObject({
        deviceAssetBindingId: undefined,
        deviceId: undefined,
        organizationId: fixture.organizationBId,
        state: "open",
      });
      await withMigrator(async (client) => {
        await client.query("UPDATE remoteops.assets SET is_active = false WHERE id = $1", [
          fixture.targetA.assetId,
        ]);
      });
      const inactiveAssetIncident = requireIncident(
        await service.create(scopeA, {
          assetId: fixture.targetA.assetId,
          organizationId: fixture.organizationAId,
          summary: "Preserve incident history for a deactivated tenant asset",
        }),
        "same-organization inactive asset creation returned no incident",
      );
      expect(inactiveAssetIncident).toMatchObject({
        assetId: fixture.targetA.assetId,
        organizationId: fixture.organizationAId,
        state: "open",
      });
      await withMigrator(async (client) => {
        await client.query("UPDATE remoteops.assets SET is_active = true WHERE id = $1", [
          fixture.targetA.assetId,
        ]);
      });
      await expect(repository.list(scopeA)).resolves.toEqual([
        expect.objectContaining({ id: inactiveAssetIncident.id }),
        expect.objectContaining({ id: incidentA.id }),
      ]);
      await expect(repository.findById(scopeA, incidentB.id)).resolves.toBeUndefined();

      const acknowledged = requireIncident(
        await service.transition(scopeA, {
          expectedState: "open",
          incidentId: incidentA.id,
          state: "acknowledged",
        }),
        "acknowledgement returned no incident",
      );
      const resolved = requireIncident(
        await service.transition(scopeA, {
          expectedState: "acknowledged",
          incidentId: incidentA.id,
          state: "resolved",
        }),
        "resolution returned no incident",
      );
      expect(acknowledged.state).toBe("acknowledged");
      expect(resolved.state).toBe("resolved");
      const resolvedDetail = await repository.findById(scopeA, incidentA.id);
      expect(resolvedDetail).toMatchObject({ state: "resolved" });
      expect(resolvedDetail?.history).toEqual([
        expect.objectContaining({
          authorizationContext: "current-organization-membership",
          fromState: "acknowledged",
          outcome: "succeeded",
          toState: "resolved",
        }),
        expect.objectContaining({
          authorizationContext: "current-organization-membership",
          fromState: "open",
          outcome: "succeeded",
          toState: "acknowledged",
        }),
      ]);

      await expect(
        service.transition(scopeA, {
          expectedState: "open",
          incidentId: incidentA.id,
          state: "resolved",
        }),
      ).rejects.toBeInstanceOf(IncidentTransitionConflictError);
      await expect(
        service.transition(scopeA, {
          expectedState: "resolved",
          incidentId: incidentA.id,
          state: "acknowledged",
        }),
      ).rejects.toBeInstanceOf(IncidentTransitionConflictError);
      const detailAfterConflicts = await repository.findById(scopeA, incidentA.id);
      expect(detailAfterConflicts?.history).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ fromState: "acknowledged", toState: "resolved" }),
          expect.objectContaining({ fromState: "open", toState: "acknowledged" }),
        ]),
      );

      const raceIncident = requireIncident(
        await service.create(scopeA, {
          assetId: fixture.targetA.assetId,
          organizationId: fixture.organizationAId,
          summary: "Concurrent acknowledgment",
        }),
        "race incident creation returned no incident",
      );
      const raceResults = await Promise.allSettled([
        service.transition(scopeA, {
          expectedState: "open",
          incidentId: raceIncident.id,
          state: "acknowledged",
        }),
        service.transition(scopeA, {
          expectedState: "open",
          incidentId: raceIncident.id,
          state: "acknowledged",
        }),
      ]);
      expect(raceResults.filter((result) => result.status === "fulfilled")).toHaveLength(1);
      expect(
        raceResults.find(
          (result) =>
            result.status === "rejected" &&
            result.reason instanceof IncidentTransitionConflictError,
        ),
      ).toBeDefined();
      await expect(repository.findById(scopeA, raceIncident.id)).resolves.toMatchObject({
        history: [expect.objectContaining({ fromState: "open", toState: "acknowledged" })],
        state: "acknowledged",
      });

      const collisionAuditId = randomUUID();
      const collisionService = createIncidentService({
        transactionRunner,
        uuidFactory: (() => {
          const ids = [randomUUID(), collisionAuditId];
          return () => ids.shift() ?? randomUUID();
        })(),
      });
      await collisionService.transition(scopeB, {
        expectedState: "open",
        incidentId: incidentB.id,
        state: "acknowledged",
      });
      const rollbackIncident = requireIncident(
        await service.create(scopeA, {
          assetId: fixture.targetA.assetId,
          organizationId: fixture.organizationAId,
          summary: "Audit rollback proof",
        }),
        "audit rollback incident creation returned no incident",
      );
      const failingAuditService = createIncidentService({
        transactionRunner,
        uuidFactory: (() => {
          const ids = [randomUUID(), collisionAuditId];
          return () => ids.shift() ?? randomUUID();
        })(),
      });
      await expect(
        failingAuditService.transition(scopeA, {
          expectedState: "open",
          incidentId: rollbackIncident.id,
          state: "acknowledged",
        }),
      ).rejects.toMatchObject({ code: "23505" });
      await expect(repository.findById(scopeA, rollbackIncident.id)).resolves.toMatchObject({
        history: [],
        state: "open",
      });

      const revokedMembershipIncident = requireIncident(
        await service.create(scopeA, {
          assetId: fixture.targetA.assetId,
          organizationId: fixture.organizationAId,
          summary: "Membership revocation must deny a stale transition scope",
        }),
        "incident before membership revocation returned no incident",
      );
      await withMigrator(async (client) => {
        const revocation = await client.query(
          "DELETE FROM remoteops.organization_memberships WHERE organization_id = $1 AND user_id = $2",
          [fixture.organizationAId, fixture.userAId],
        );
        expect(revocation.rowCount).toBe(1);
      });
      await expect(
        service.transition(scopeA, {
          expectedState: "open",
          incidentId: revokedMembershipIncident.id,
          state: "acknowledged",
        }),
      ).resolves.toBeUndefined();
      const afterMembershipRevocation = await runtimePool.query<{
        readonly audit_count: string;
        readonly state: string;
      }>(
        `SELECT incident.state, COUNT(audit.id)::text AS audit_count
         FROM remoteops.incidents AS incident
         LEFT JOIN remoteops.incident_lifecycle_audit_events AS audit ON audit.incident_id = incident.id
         WHERE incident.id = $1
         GROUP BY incident.state`,
        [revokedMembershipIncident.id],
      );
      expect(afterMembershipRevocation.rows).toEqual([{ audit_count: "0", state: "open" }]);

      await expect(
        runtimePool.query("UPDATE remoteops.incidents SET summary = 'mutated' WHERE id = $1", [
          incidentA.id,
        ]),
      ).rejects.toMatchObject({
        code: "42501",
      });
      expect(loadRuntimeDatabaseConfiguration(process.env).user).toBe("remoteops_runtime");
    } finally {
      try {
        if (runtimePool !== undefined) {
          await runtimePool.end();
        }
      } finally {
        await removeFixture(fixture);
      }
    }
  });

  it("conceals cross-tenant collections and transitions, and rejects incoherent targets without writes", async () => {
    const fixture = createFixture();
    let runtimePool: Pool | undefined;

    try {
      await provisionFixture(fixture);
      runtimePool = createRuntimePool();
      const transactionRunner = createPgTransactionRunner(runtimePool);
      const service = createIncidentService({ transactionRunner, uuidFactory: randomUUID });
      const repository = new IncidentRepository(runtimePool);
      const scopeA = await scopeFor(runtimePool, fixture.userAId);
      const scopeB = await scopeFor(runtimePool, fixture.userBId);
      const incidentA = requireIncident(
        await service.create(scopeA, {
          assetId: fixture.targetA.assetId,
          deviceId: fixture.targetA.deviceId,
          organizationId: fixture.organizationAId,
          summary: "Preserve incident target evidence after association changes",
        }),
        "authorized incident creation returned no incident",
      );
      const incidentB = requireIncident(
        await service.create(scopeB, {
          assetId: fixture.targetB.assetId,
          deviceId: fixture.targetB.deviceId,
          organizationId: fixture.organizationBId,
          summary: "Tenant B incident must not appear in tenant A collections",
        }),
        "authorized tenant B incident creation returned no incident",
      );
      const noWriteCounts = [
        { auditCount: "0", incidentCount: "1" },
        { auditCount: "0", incidentCount: "1" },
      ];

      await expect(
        Promise.all([
          repository.findById(scopeB, incidentA.id),
          repository.findById(scopeB, randomUUID()),
        ]),
      ).resolves.toEqual([undefined, undefined]);
      await expect(
        Promise.all([repository.list(scopeA), repository.list(scopeB)]),
      ).resolves.toEqual([
        [expect.objectContaining({ id: incidentA.id, organizationId: fixture.organizationAId })],
        [expect.objectContaining({ id: incidentB.id, organizationId: fixture.organizationBId })],
      ]);
      await expect(
        Promise.all([
          service.transition(scopeB, {
            expectedState: "open",
            incidentId: incidentA.id,
            state: "acknowledged",
          }),
          service.transition(scopeB, {
            expectedState: "open",
            incidentId: randomUUID(),
            state: "acknowledged",
          }),
        ]),
      ).resolves.toEqual([undefined, undefined]);
      await expect(
        runtimePool.query<{ readonly audit_count: string; readonly state: string }>(
          `SELECT incident.state, COUNT(audit.id)::text AS audit_count
           FROM remoteops.incidents AS incident
           LEFT JOIN remoteops.incident_lifecycle_audit_events AS audit ON audit.incident_id = incident.id
           WHERE incident.id = $1
           GROUP BY incident.state`,
          [incidentA.id],
        ),
      ).resolves.toMatchObject({ rows: [{ audit_count: "0", state: "open" }] });
      await expect(fixtureCounts(runtimePool, fixture)).resolves.toEqual(noWriteCounts);

      await expect(
        service.create(scopeA, {
          assetId: fixture.targetB.assetId,
          deviceId: fixture.targetB.deviceId,
          organizationId: fixture.organizationBId,
          summary: "An operator without tenant B membership must not create there",
        }),
      ).resolves.toBeUndefined();
      await expect(fixtureCounts(runtimePool, fixture)).resolves.toEqual(noWriteCounts);

      for (const input of [
        {
          assetId: randomUUID(),
          summary: "Missing Asset target must remain hidden",
        },
        {
          assetId: fixture.targetA.assetId,
          deviceId: randomUUID(),
          summary: "Missing Device target must remain hidden",
        },
        {
          assetId: fixture.targetA.assetId,
          deviceId: fixture.targetB.deviceId,
          summary: "Cross-organization Device target must remain hidden",
        },
        {
          assetId: fixture.targetB.assetId,
          summary: "Cross-organization Asset target must remain hidden",
        },
        {
          assetId: fixture.unboundAssetAId,
          deviceId: fixture.targetA.deviceId,
          summary: "Device bound to a different Asset must remain hidden",
        },
      ]) {
        await expect(
          service.create(scopeA, { ...input, organizationId: fixture.organizationAId }),
        ).resolves.toBeUndefined();
        await expect(fixtureCounts(runtimePool, fixture)).resolves.toEqual(noWriteCounts);
      }

      await withMigrator(async (client) => {
        const ended = await client.query(
          `UPDATE remoteops.device_asset_bindings
           SET ended_at = clock_timestamp()
           WHERE id = $1`,
          [fixture.targetA.bindingId],
        );
        expect(ended.rowCount).toBe(1);
      });
      await expect(
        service.create(scopeA, {
          assetId: fixture.targetA.assetId,
          deviceId: fixture.targetA.deviceId,
          organizationId: fixture.organizationAId,
          summary: "Ended Device binding must remain hidden",
        }),
      ).resolves.toBeUndefined();
      await expect(fixtureCounts(runtimePool, fixture)).resolves.toEqual(noWriteCounts);

      await expect(
        service.transition(scopeA, {
          expectedState: "open",
          incidentId: incidentA.id,
          state: "acknowledged",
        }),
      ).resolves.toMatchObject({
        deviceAssetBindingId: fixture.targetA.bindingId,
        id: incidentA.id,
        state: "acknowledged",
      });
      await expect(repository.findById(scopeA, incidentA.id)).resolves.toMatchObject({
        history: [expect.objectContaining({ fromState: "open", toState: "acknowledged" })],
        state: "acknowledged",
      });
    } finally {
      try {
        if (runtimePool !== undefined) {
          await runtimePool.end();
        }
      } finally {
        await removeFixture(fixture);
      }
    }
  });

  it("enforces non-leaking direct-ID read and update responses with no denied or invalid transition writes", async () => {
    const fixture = createFixture();
    let runtimePool: Pool | undefined;
    let app: ReturnType<typeof createApp> | undefined;

    try {
      await provisionFixture(fixture);
      runtimePool = createRuntimePool();
      const transactionRunner = createPgTransactionRunner(runtimePool);
      const service = createIncidentService({ transactionRunner, uuidFactory: randomUUID });
      const repository = new IncidentRepository(runtimePool);
      const scopeA = await scopeFor(runtimePool, fixture.userAId);
      const scopeB = await scopeFor(runtimePool, fixture.userBId);
      const visibleIncident = requireIncident(
        await service.create(scopeA, {
          assetId: fixture.targetA.assetId,
          organizationId: fixture.organizationAId,
          summary: "Same-organization direct route access",
        }),
        "same-organization direct route incident creation returned no incident",
      );
      const invalidTransitionIncident = requireIncident(
        await service.create(scopeA, {
          assetId: fixture.targetA.assetId,
          organizationId: fixture.organizationAId,
          summary: "Invalid transition must not create audit evidence",
        }),
        "invalid-transition incident creation returned no incident",
      );
      const hiddenIncident = requireIncident(
        await service.create(scopeB, {
          assetId: fixture.targetB.assetId,
          organizationId: fixture.organizationBId,
          summary: "Cross-tenant direct route access remains concealed",
        }),
        "cross-tenant incident creation returned no incident",
      );
      let trustedPrincipalId: string | undefined = fixture.userAId;
      app = createApp(
        incidentApplicationDependencies(runtimePool, repository, service, () => trustedPrincipalId),
      );

      const authorizedRead = await app.inject({
        method: "GET",
        url: `/incidents/${visibleIncident.id}`,
      });
      expect(authorizedRead.statusCode).toBe(200);
      expect(authorizedRead.headers["cache-control"]).toBe("no-store");
      expect(authorizedRead.json()).toMatchObject({
        history: [],
        id: visibleIncident.id,
        organizationId: fixture.organizationAId,
        state: "open",
      });

      const authorizedTransition = await app.inject({
        method: "POST",
        payload: { expectedState: "open", state: "acknowledged" },
        url: `/incidents/${visibleIncident.id}/transitions`,
      });
      expect(authorizedTransition.statusCode).toBe(200);
      expect(authorizedTransition.headers["cache-control"]).toBe("no-store");
      expect(authorizedTransition.json()).toMatchObject({
        id: visibleIncident.id,
        state: "acknowledged",
      });

      const [authorizedAfterSuccess, hiddenBefore, invalidBefore] = await Promise.all([
        incidentPersistence(runtimePool, visibleIncident.id),
        incidentPersistence(runtimePool, hiddenIncident.id),
        incidentPersistence(runtimePool, invalidTransitionIncident.id),
      ]);
      expect(authorizedAfterSuccess).toMatchObject({ auditCount: "1", state: "acknowledged" });
      expect(hiddenBefore).toMatchObject({ auditCount: "0", state: "open" });
      expect(invalidBefore).toMatchObject({ auditCount: "0", state: "open" });

      const missingIncidentId = randomUUID();
      const crossTenantRead = await app.inject({
        method: "GET",
        url: `/incidents/${hiddenIncident.id}`,
      });
      const missingRead = await app.inject({
        method: "GET",
        url: `/incidents/${missingIncidentId}`,
      });
      expect(crossTenantRead.statusCode).toBe(404);
      expect(crossTenantRead.headers["cache-control"]).toBe("no-store");
      expect(crossTenantRead.headers["content-type"]).toBe(missingRead.headers["content-type"]);
      expect(crossTenantRead.json()).toEqual({ error: "not found" });
      expect(missingRead.statusCode).toBe(crossTenantRead.statusCode);
      expect(missingRead.headers["cache-control"]).toBe(crossTenantRead.headers["cache-control"]);
      expect(missingRead.headers["content-type"]).toBe(crossTenantRead.headers["content-type"]);
      expect(missingRead.json()).toEqual(crossTenantRead.json());

      const crossTenantTransition = await app.inject({
        method: "POST",
        payload: { expectedState: "open", state: "acknowledged" },
        url: `/incidents/${hiddenIncident.id}/transitions`,
      });
      const missingTransition = await app.inject({
        method: "POST",
        payload: { expectedState: "open", state: "acknowledged" },
        url: `/incidents/${missingIncidentId}/transitions`,
      });
      expect(crossTenantTransition.statusCode).toBe(404);
      expect(crossTenantTransition.headers["cache-control"]).toBe("no-store");
      expect(crossTenantTransition.headers["content-type"]).toBe(
        missingTransition.headers["content-type"],
      );
      expect(crossTenantTransition.json()).toEqual({ error: "not found" });
      expect(missingTransition.statusCode).toBe(crossTenantTransition.statusCode);
      expect(missingTransition.headers["cache-control"]).toBe(
        crossTenantTransition.headers["cache-control"],
      );
      expect(missingTransition.headers["content-type"]).toBe(
        crossTenantTransition.headers["content-type"],
      );
      expect(missingTransition.json()).toEqual(crossTenantTransition.json());

      const invalidTransition = await app.inject({
        method: "POST",
        payload: { expectedState: "open", state: "open" },
        url: `/incidents/${invalidTransitionIncident.id}/transitions`,
      });
      expect(invalidTransition.statusCode).toBe(409);
      expect(invalidTransition.headers["cache-control"]).toBe("no-store");
      expect(invalidTransition.json()).toEqual({ error: "conflict" });

      trustedPrincipalId = randomUUID();
      const [nonMemberRead, nonMemberMissingRead, nonMemberTransition, nonMemberMissingTransition] =
        await Promise.all([
          app.inject({ method: "GET", url: `/incidents/${visibleIncident.id}` }),
          app.inject({ method: "GET", url: `/incidents/${missingIncidentId}` }),
          app.inject({
            method: "POST",
            payload: { expectedState: "acknowledged", state: "resolved" },
            url: `/incidents/${visibleIncident.id}/transitions`,
          }),
          app.inject({
            method: "POST",
            payload: { expectedState: "open", state: "acknowledged" },
            url: `/incidents/${missingIncidentId}/transitions`,
          }),
        ]);
      for (const response of [
        nonMemberRead,
        nonMemberMissingRead,
        nonMemberTransition,
        nonMemberMissingTransition,
      ]) {
        expect(response.statusCode).toBe(403);
        expect(response.headers["cache-control"]).toBe("no-store");
        expect(response.json()).toEqual({ error: "forbidden" });
      }

      trustedPrincipalId = undefined;
      const unauthenticatedRead = await app.inject({
        method: "GET",
        url: `/incidents/${visibleIncident.id}`,
      });
      expect(unauthenticatedRead.statusCode).toBe(401);
      expect(unauthenticatedRead.json()).toEqual({ error: "unauthenticated" });

      await expect(incidentPersistence(runtimePool, visibleIncident.id)).resolves.toEqual(
        authorizedAfterSuccess,
      );
      await expect(incidentPersistence(runtimePool, hiddenIncident.id)).resolves.toEqual(
        hiddenBefore,
      );
      await expect(incidentPersistence(runtimePool, invalidTransitionIncident.id)).resolves.toEqual(
        invalidBefore,
      );
    } finally {
      try {
        await app?.close();
      } finally {
        try {
          await runtimePool?.end();
        } finally {
          await removeFixture(fixture);
        }
      }
    }
  });

  it("reads the console's names only through the caller's incidents and memberships", async () => {
    const fixture = createFixture();
    let runtimePool: Pool | undefined;
    let app: ReturnType<typeof createApp> | undefined;

    try {
      await provisionFixture(fixture);
      runtimePool = createRuntimePool();
      const transactionRunner = createPgTransactionRunner(runtimePool);
      const service = createIncidentService({ transactionRunner, uuidFactory: randomUUID });
      const repository = new IncidentRepository(runtimePool);
      const scopeA = await scopeFor(runtimePool, fixture.userAId);
      const scopeB = await scopeFor(runtimePool, fixture.userBId);
      const incidentA = requireIncident(
        await service.create(scopeA, {
          assetId: fixture.targetA.assetId,
          deviceId: fixture.targetA.deviceId,
          organizationId: fixture.organizationAId,
          summary: "Named incident A",
        }),
        "incident A creation returned no incident",
      );
      await service.transition(scopeA, {
        expectedState: "open",
        incidentId: incidentA.id,
        state: "acknowledged",
      });
      const incidentB = requireIncident(
        await service.create(scopeB, {
          assetId: fixture.targetB.assetId,
          organizationId: fixture.organizationBId,
          summary: "Named incident B",
        }),
        "incident B creation returned no incident",
      );

      // Each member reads its own organization's incident with its names, and
      // none of the other's.
      const listA = await repository.listWithNames(scopeA);
      expect(listA.map(({ incident }) => incident.id)).toEqual([incidentA.id]);
      expect(listA[0]?.names).toEqual({
        asset: `Incident target ${fixture.organizationAId}`,
        createdBy: "Incident user A",
        devicePage: true,
        organization: "Incident organization A",
        site: "Incident site A",
      });
      const listB = await repository.listWithNames(scopeB);
      expect(listB.map(({ incident }) => incident.id)).toEqual([incidentB.id]);
      expect(listB[0]?.names).toEqual({
        asset: `Incident target ${fixture.organizationBId}`,
        createdBy: "Incident user B",
        devicePage: false,
        organization: "Incident organization B",
        site: null,
      });
      // The console's list holds the same incidents, in the same order, as the JSON list.
      expect(listA.map(({ incident }) => incident)).toEqual(await repository.list(scopeA));

      const detailA = await repository.findWithNames(scopeA, incidentA.id);
      // The same incident as the JSON read (toEqual ignores the removed history).
      const directA = await repository.findById(scopeA, incidentA.id);
      expect(directA).toBeDefined();
      expect(detailA?.incident).toEqual({ ...directA, history: undefined });
      expect(
        detailA?.history.map(({ actorName, event }) => [actorName, event.fromState, event.toState]),
      ).toEqual([["Incident user A", "open", "acknowledged"]]);
      await expect(repository.findWithNames(scopeB, incidentA.id)).resolves.toBeUndefined();
      await expect(repository.findWithNames(scopeA, incidentB.id)).resolves.toBeUndefined();

      await expect(repository.listViewerOrganizations(scopeA)).resolves.toEqual([
        { id: fixture.organizationAId, name: "Incident organization A" },
      ]);
      await expect(repository.listViewerOrganizations(scopeB)).resolves.toEqual([
        { id: fixture.organizationBId, name: "Incident organization B" },
      ]);

      // The pages: B's member gets 404 for A's incident and for A's filter,
      // without A's names.
      let trustedPrincipalId: string | undefined = fixture.userBId;
      const dashboardApp = createApp(
        incidentApplicationDependencies(runtimePool, repository, service, () => trustedPrincipalId),
      );
      app = dashboardApp;
      for (const url of [
        `/dashboard/incidents/${incidentA.id}`,
        `/dashboard/incidents?organization=${fixture.organizationAId}`,
      ]) {
        const hidden = await dashboardApp.inject({ method: "GET", url });
        expect(hidden.statusCode, url).toBe(404);
        expect(hidden.body).not.toContain("Named incident A");
        expect(hidden.body).not.toContain("Incident organization A");
        expect(hidden.body).not.toContain(`Incident target ${fixture.organizationAId}`);
      }
      const listPageB = await dashboardApp.inject({ method: "GET", url: "/dashboard/incidents" });
      expect(listPageB.statusCode).toBe(200);
      expect(listPageB.body).toContain("Named incident B");
      expect(listPageB.body).not.toContain("Named incident A");

      trustedPrincipalId = fixture.userAId;
      const pageA = await dashboardApp.inject({
        method: "GET",
        url: `/dashboard/incidents/${incidentA.id}`,
      });
      expect(pageA.statusCode).toBe(200);
      expect(pageA.body).toContain(
        `<h1>Incident on Incident target ${fixture.organizationAId}</h1>`,
      );
      expect(pageA.body).toContain("<span>Incident site A</span>");
      expect(pageA.body).toContain("<strong>Acknowledged</strong> by Incident user A");
      expect(pageA.body).toContain("You acknowledged this incident.");
      expect(pageA.body).not.toContain("Named incident B");
    } finally {
      try {
        await app?.close();
      } finally {
        try {
          await runtimePool?.end();
        } finally {
          await removeFixture(fixture);
        }
      }
    }
  });

  it("lists a device's unresolved incidents, on its asset, only within the caller's organizations", async () => {
    const fixture = createFixture();
    let runtimePool: Pool | undefined;
    let app: ReturnType<typeof createApp> | undefined;

    try {
      await provisionFixture(fixture);
      runtimePool = createRuntimePool();
      const transactionRunner = createPgTransactionRunner(runtimePool);
      const service = createIncidentService({ transactionRunner, uuidFactory: randomUUID });
      const repository = new IncidentRepository(runtimePool);
      const scopeA = await scopeFor(runtimePool, fixture.userAId);
      const scopeB = await scopeFor(runtimePool, fixture.userBId);
      const onAssetA = {
        assetId: fixture.targetA.assetId,
        organizationId: fixture.organizationAId,
      };
      // On device A's asset: one with the device, one without, one resolved.
      const withDevice = requireIncident(
        await service.create(scopeA, {
          ...onAssetA,
          deviceId: fixture.targetA.deviceId,
          summary: "Device incident with the device",
        }),
        "the incident with the device was not recorded",
      );
      const withoutDevice = requireIncident(
        await service.create(scopeA, { ...onAssetA, summary: "Device incident on the asset" }),
        "the incident on the asset was not recorded",
      );
      const resolved = requireIncident(
        await service.create(scopeA, {
          ...onAssetA,
          deviceId: fixture.targetA.deviceId,
          summary: "Device incident resolved",
        }),
        "the incident to resolve was not recorded",
      );
      await service.transition(scopeA, {
        expectedState: "open",
        incidentId: resolved.id,
        state: "resolved",
      });
      // On another asset, and in another organization.
      requireIncident(
        await service.create(scopeA, {
          assetId: fixture.unboundAssetAId,
          organizationId: fixture.organizationAId,
          summary: "Device incident elsewhere",
        }),
        "the incident elsewhere was not recorded",
      );
      const incidentB = requireIncident(
        await service.create(scopeB, {
          assetId: fixture.targetB.assetId,
          deviceId: fixture.targetB.deviceId,
          organizationId: fixture.organizationBId,
          summary: "Device incident B",
        }),
        "incident B was not recorded",
      );

      // The unresolved ones on the device's asset, with or without the
      // device, newest change first, and how many there are in all.
      const onDeviceA = await repository.listUnresolvedForDevice(
        scopeA,
        fixture.targetA.deviceId,
        10,
      );
      expect(onDeviceA.incidents.map(({ incident }) => incident.id)).toEqual([
        withoutDevice.id,
        withDevice.id,
      ]);
      expect(onDeviceA.unresolved).toBe(2);
      expect(onDeviceA.incidents[1]?.names).toEqual({
        asset: `Incident target ${fixture.organizationAId}`,
        createdBy: "Incident user A",
        devicePage: true,
        organization: "Incident organization A",
        site: "Incident site A",
      });
      expect(onDeviceA.incidents[0]?.names.devicePage).toBe(false);
      const newest = await repository.listUnresolvedForDevice(scopeA, fixture.targetA.deviceId, 1);
      expect(newest.incidents.map(({ incident }) => incident.id)).toEqual([withoutDevice.id]);
      expect(newest.unresolved).toBe(2);
      // Neither organization reads the other's.
      const none = { incidents: [], unresolved: 0 };
      await expect(
        repository.listUnresolvedForDevice(scopeB, fixture.targetA.deviceId, 10),
      ).resolves.toEqual(none);
      await expect(
        repository.listUnresolvedForDevice(scopeA, fixture.targetB.deviceId, 10),
      ).resolves.toEqual(none);
      const onDeviceB = await repository.listUnresolvedForDevice(
        scopeB,
        fixture.targetB.deviceId,
        10,
      );
      expect(onDeviceB.incidents.map(({ incident }) => incident.id)).toEqual([incidentB.id]);

      // The device's page lists them, and the incident's page links to it;
      // another organization's member gets 404 without its names.
      let trustedPrincipalId: string | undefined = fixture.userAId;
      const dashboardApp = createApp({
        ...incidentApplicationDependencies(
          runtimePool,
          repository,
          service,
          () => trustedPrincipalId,
        ),
        devicePresenceRepository: new DevicePresenceRepository(runtimePool),
        remoteJobRepository: new RemoteJobRepository(runtimePool, randomUUID),
      });
      app = dashboardApp;
      const devicePath = `/dashboard/devices/${fixture.targetA.deviceId}`;
      const pageA = await dashboardApp.inject({ method: "GET", url: devicePath });
      expect(pageA.statusCode).toBe(200);
      expect(pageA.body).toContain('<span class="count">2 unresolved</span>');
      expect(pageA.body).toContain("Device incident with the device");
      expect(pageA.body).toContain("Device incident on the asset");
      expect(pageA.body).not.toContain("Device incident resolved");
      expect(pageA.body).not.toContain("Device incident elsewhere");
      expect(pageA.body).not.toContain("Device incident B");
      const incidentPage = await dashboardApp.inject({
        method: "GET",
        url: `/dashboard/incidents/${withDevice.id}`,
      });
      expect(incidentPage.body).toContain(
        `<dt>Device</dt><dd><a href="${devicePath}">Incident target ${fixture.organizationAId}</a></dd>`,
      );
      trustedPrincipalId = fixture.userBId;
      const hidden = await dashboardApp.inject({ method: "GET", url: devicePath });
      expect(hidden.statusCode).toBe(404);
      expect(hidden.body).not.toContain("Device incident");
      expect(hidden.body).not.toContain(`Incident target ${fixture.organizationAId}`);

      // Once its binding ends, the device has no page and no incidents of its
      // asset, and its incidents no longer link to it.
      await withMigrator(async (client) => {
        const ended = await client.query(
          `UPDATE remoteops.device_asset_bindings
           SET ended_at = clock_timestamp()
           WHERE id = $1`,
          [fixture.targetA.bindingId],
        );
        expect(ended.rowCount).toBe(1);
      });
      trustedPrincipalId = fixture.userAId;
      expect((await dashboardApp.inject({ method: "GET", url: devicePath })).statusCode).toBe(404);
      expect((await repository.findWithNames(scopeA, withDevice.id))?.names.devicePage).toBe(false);
      await expect(
        repository.listUnresolvedForDevice(scopeA, fixture.targetA.deviceId, 10),
      ).resolves.toEqual(none);
    } finally {
      try {
        await app?.close();
      } finally {
        try {
          await runtimePool?.end();
        } finally {
          await removeFixture(fixture);
        }
      }
    }
  });

  it("takes dashboard transition forms only within the caller's organizations", async () => {
    const fixture = createFixture();
    let runtimePool: Pool | undefined;
    let app: ReturnType<typeof createApp> | undefined;

    try {
      await provisionFixture(fixture);
      runtimePool = createRuntimePool();
      const transactionRunner = createPgTransactionRunner(runtimePool);
      const service = createIncidentService({ transactionRunner, uuidFactory: randomUUID });
      const repository = new IncidentRepository(runtimePool);
      const scopeA = await scopeFor(runtimePool, fixture.userAId);
      const incidentA = requireIncident(
        await service.create(scopeA, {
          assetId: fixture.targetA.assetId,
          organizationId: fixture.organizationAId,
          summary: "Dashboard transition forms",
        }),
        "dashboard form incident creation returned no incident",
      );
      let trustedPrincipalId: string | undefined = fixture.userBId;
      const dashboardApp = createApp(
        incidentApplicationDependencies(runtimePool, repository, service, () => trustedPrincipalId),
      );
      app = dashboardApp;
      const pagePath = `/dashboard/incidents/${incidentA.id}`;
      const postForm = (payload: string) =>
        dashboardApp.inject({
          headers: { "content-type": "application/x-www-form-urlencoded" },
          method: "POST",
          payload,
          url: `${pagePath}/transitions`,
        });

      // Another organization's member: the page and every transition answer 404
      // without the incident's details, and nothing is written.
      const untouched = await incidentPersistence(runtimePool, incidentA.id);
      expect((await dashboardApp.inject({ method: "GET", url: pagePath })).statusCode).toBe(404);
      for (const payload of [
        "expectedState=open&state=acknowledged",
        "expectedState=open&state=resolved",
      ]) {
        const hidden = await postForm(payload);
        expect(hidden.statusCode, payload).toBe(404);
        expect(hidden.headers["content-type"]).toBe("text/html; charset=utf-8");
        expect(hidden.body).toContain("This incident was not found.");
        expect(hidden.body).not.toContain(incidentA.id);
        expect(hidden.body).not.toContain("Dashboard transition forms");
      }
      await expect(incidentPersistence(runtimePool, incidentA.id)).resolves.toEqual(untouched);

      // Its own organization's member sees the open incident's forms and takes them.
      trustedPrincipalId = fixture.userAId;
      const openPage = await dashboardApp.inject({ method: "GET", url: pagePath });
      expect(openPage.statusCode).toBe(200);
      expect(openPage.body).toContain('<input type="hidden" name="expectedState" value="open">');
      expect(openPage.body).toContain('name="state" value="acknowledged">Acknowledge</button>');
      expect(openPage.body).toContain('name="state" value="resolved">Resolve</button>');

      const acknowledged = await postForm("expectedState=open&state=acknowledged");
      expect(acknowledged.statusCode).toBe(303);
      expect(acknowledged.headers.location).toBe(pagePath);
      const afterAcknowledgement = await incidentPersistence(runtimePool, incidentA.id);
      expect(afterAcknowledgement).toMatchObject({ auditCount: "1", state: "acknowledged" });

      // The same form again comes from a page that is out of date: 409, no write.
      const repeated = await postForm("expectedState=open&state=acknowledged");
      expect(repeated.statusCode).toBe(409);
      expect(repeated.body).toContain(
        `<a class="btn btn-primary" href="${pagePath}">Back to the incident</a>`,
      );
      await expect(incidentPersistence(runtimePool, incidentA.id)).resolves.toEqual(
        afterAcknowledgement,
      );

      const resolved = await postForm("expectedState=acknowledged&state=resolved");
      expect(resolved.statusCode).toBe(303);
      const resolvedPage = await dashboardApp.inject({ method: "GET", url: pagePath });
      expect(resolvedPage.statusCode).toBe(200);
      expect(resolvedPage.body).toContain('<span class="badge tone-ok">Resolved</span>');
      expect(resolvedPage.body).toContain("You resolved this incident.");
      expect(resolvedPage.body).not.toContain(`action="${pagePath}/transitions"`);

      const eventsA = await auditEvents(runtimePool, fixture.organizationAId);
      expect(
        eventsA.map((event) => [
          event.incident_id,
          event.actor_user_id,
          event.from_state,
          event.to_state,
          event.outcome,
          event.authorization_context,
        ]),
      ).toEqual([
        [
          incidentA.id,
          fixture.userAId,
          "open",
          "acknowledged",
          "succeeded",
          "current-organization-membership",
        ],
        [
          incidentA.id,
          fixture.userAId,
          "acknowledged",
          "resolved",
          "succeeded",
          "current-organization-membership",
        ],
      ]);
      expect(await auditEvents(runtimePool, fixture.organizationBId)).toEqual([]);
    } finally {
      try {
        await app?.close();
      } finally {
        try {
          await runtimePool?.end();
        } finally {
          await removeFixture(fixture);
        }
      }
    }
  });

  it("records an incident once from its device's form, only within the caller's organizations", async () => {
    const fixture = createFixture();
    let runtimePool: Pool | undefined;
    let app: ReturnType<typeof createApp> | undefined;

    try {
      await provisionFixture(fixture);
      runtimePool = createRuntimePool();
      const pool = runtimePool;
      const transactionRunner = createPgTransactionRunner(pool);
      const service = createIncidentService({ transactionRunner, uuidFactory: randomUUID });
      const repository = new IncidentRepository(pool);
      const scopeA = await scopeFor(pool, fixture.userAId);
      const scopeB = await scopeFor(pool, fixture.userBId);
      const incidentB = requireIncident(
        await service.create(scopeB, {
          assetId: fixture.targetB.assetId,
          deviceId: fixture.targetB.deviceId,
          organizationId: fixture.organizationBId,
          summary: "Recorded in organization B",
        }),
        "incident B was not recorded",
      );
      const incidentBPersistence = await incidentPersistence(pool, incidentB.id);
      let trustedPrincipalId: string | undefined = fixture.userBId;
      const dashboardApp = createApp({
        ...incidentApplicationDependencies(pool, repository, service, () => trustedPrincipalId),
        devicePresenceRepository: new DevicePresenceRepository(pool),
        remoteJobRepository: new RemoteJobRepository(pool, randomUUID),
      });
      app = dashboardApp;
      const devicePath = `/dashboard/devices/${fixture.targetA.deviceId}`;
      const formPath = `${devicePath}/record-incident`;
      const assetNameA = `Incident target ${fixture.organizationAId}`;
      const post = (fields: Readonly<Record<string, string>>, url = formPath) =>
        dashboardApp.inject({
          headers: { "content-type": "application/x-www-form-urlencoded" },
          method: "POST",
          payload: new URLSearchParams(fields).toString(),
          url,
        });
      const newForm = async (): Promise<string> => {
        const page = await dashboardApp.inject({ method: "GET", url: formPath });
        expect(page.statusCode).toBe(200);
        expect(page.body).toContain(
          `<input type="hidden" name="assetId" value="${fixture.targetA.assetId}">`,
        );
        const requestId = /name="requestId" value="([0-9a-f-]{36})"/.exec(page.body)?.[1];
        if (requestId === undefined) {
          throw new Error("the form carried no request identifier");
        }
        return requestId;
      };
      const counts = (incidentsA: string, incidentsB = "1") =>
        expect(fixtureCounts(pool, fixture)).resolves.toEqual([
          { auditCount: "0", incidentCount: incidentsA },
          { auditCount: "0", incidentCount: incidentsB },
        ]);

      // Another organization's member reaches neither device A's form nor its
      // post, and a form for their own device that names asset A records
      // nothing: the statement takes the asset only in the device's organization.
      const hiddenForm = await dashboardApp.inject({ method: "GET", url: formPath });
      expect(hiddenForm.statusCode).toBe(404);
      expect(hiddenForm.body).not.toContain(assetNameA);
      const hiddenPost = await post({
        assetId: fixture.targetA.assetId,
        requestId: randomUUID(),
        summary: "Recorded across organizations",
      });
      expect(hiddenPost.statusCode).toBe(404);
      expect(hiddenPost.body).toContain("This device was not found.");
      expect(hiddenPost.body).not.toContain(assetNameA);
      const crossAsset = await post(
        {
          assetId: fixture.targetA.assetId,
          requestId: randomUUID(),
          summary: "Recorded on another organization's asset",
        },
        `/dashboard/devices/${fixture.targetB.deviceId}/record-incident`,
      );
      expect(crossAsset.statusCode).toBe(409);
      expect(crossAsset.body).not.toContain(assetNameA);
      await counts("0");

      // Its own organization's member: the device's page leads to the form,
      // whose post records the incident with the form's request identifier.
      trustedPrincipalId = fixture.userAId;
      const devicePage = await dashboardApp.inject({ method: "GET", url: devicePath });
      expect(devicePage.body).toContain(
        `<a class="btn btn-secondary" href="${formPath}">Record incident</a>`,
      );
      const requestId = await newForm();
      const fields = {
        assetId: fixture.targetA.assetId,
        requestId,
        summary: "Recorded from the device's form",
      };
      const recorded = await post(fields);
      expect(recorded.statusCode).toBe(303);
      expect(recorded.headers.location).toBe(`/dashboard/incidents/${requestId}`);
      await expect(repository.findById(scopeA, requestId)).resolves.toMatchObject({
        assetId: fixture.targetA.assetId,
        createdByUserId: fixture.userAId,
        deviceAssetBindingId: fixture.targetA.bindingId,
        deviceId: fixture.targetA.deviceId,
        history: [],
        id: requestId,
        organizationId: fixture.organizationAId,
        state: "open",
        summary: "Recorded from the device's form",
      });
      const incidentPage = await dashboardApp.inject({
        method: "GET",
        url: `/dashboard/incidents/${requestId}`,
      });
      expect(incidentPage.body).toContain("You recorded this incident.");
      await counts("1");

      // The same post again, as after a lost response, leads to the same
      // incident and writes nothing.
      const repeated = await post(fields);
      expect(repeated.statusCode).toBe(303);
      expect(repeated.headers.location).toBe(`/dashboard/incidents/${requestId}`);
      await counts("1");

      // A double click: two posts of one form at once record one incident.
      const doubleId = await newForm();
      const double = { ...fields, requestId: doubleId, summary: "Posted twice at once" };
      const clicks = await Promise.all([post(double), post(double)]);
      for (const click of clicks) {
        expect(click.statusCode).toBe(303);
        expect(click.headers.location).toBe(`/dashboard/incidents/${doubleId}`);
      }
      await counts("2");

      // The used form with another summary, or with another organization's
      // incident's id: 409, no write, and nothing about that incident.
      for (const used of [
        { ...fields, summary: "Changed after recording" },
        { ...fields, requestId: incidentB.id },
      ]) {
        const refused = await post(used);
        expect(refused.statusCode).toBe(409);
        expect(refused.body).toContain("This form was already used");
        expect(refused.body).not.toContain(incidentB.id);
        expect(refused.body).not.toContain("Recorded in organization B");
      }
      await counts("2");
      await expect(incidentPersistence(pool, incidentB.id)).resolves.toEqual(incidentBPersistence);

      // Once device A is bound to another asset, a form from before the move
      // records nothing on either asset, and a repeat of the first post still
      // finds its incident.
      await withMigrator(async (client) => {
        const ended = await client.query(
          `UPDATE remoteops.device_asset_bindings
           SET ended_at = clock_timestamp()
           WHERE id = $1`,
          [fixture.targetA.bindingId],
        );
        expect(ended.rowCount).toBe(1);
        await client.query(
          `INSERT INTO remoteops.device_asset_bindings (
             id, organization_id, device_id, asset_id, ended_at
           ) VALUES ($1, $2, $3, $4, NULL)`,
          [
            randomUUID(),
            fixture.organizationAId,
            fixture.targetA.deviceId,
            fixture.unboundAssetAId,
          ],
        );
      });
      const stale = await post({
        ...fields,
        requestId: randomUUID(),
        summary: "Posted after the move",
      });
      expect(stale.statusCode).toBe(409);
      expect(stale.body).toContain("This device has moved to another asset");
      const resent = await post(fields);
      expect(resent.statusCode).toBe(303);
      expect(resent.headers.location).toBe(`/dashboard/incidents/${requestId}`);
      await counts("2");
      // Recording writes no lifecycle audit event: an incident's recording is
      // the incident itself (ADR-006).
      expect(await auditEvents(pool, fixture.organizationAId)).toEqual([]);
    } finally {
      try {
        await app?.close();
      } finally {
        try {
          await runtimePool?.end();
        } finally {
          await removeFixture(fixture);
        }
      }
    }
  });

  // The identifier is unique twice, alone and with its organization. An insert
  // that skips only the first conflict fails on the second in some rounds. On a
  // busy machine, all of them can take longer than the default limit.
  it("records one incident when its form is posted several times at once", async () => {
    const fixture = createFixture();
    let runtimePool: Pool | undefined;

    try {
      await provisionFixture(fixture);
      runtimePool = createRuntimePool();
      const service = createIncidentService({
        transactionRunner: createPgTransactionRunner(runtimePool),
        uuidFactory: randomUUID,
      });
      const scope = await scopeFor(runtimePool, fixture.userAId);
      const input = {
        assetId: fixture.targetA.assetId,
        deviceId: fixture.targetA.deviceId,
        organizationId: fixture.organizationAId,
        summary: "Posted several times at once",
      };
      const rounds = 300;

      for (let round = 0; round < rounds; round += 1) {
        const requestId = randomUUID();
        const posts = await Promise.all(
          Array.from({ length: 4 }, () => service.createOnce(scope, input, requestId)),
        );
        expect(posts.map(({ outcome }) => outcome).sort()).toEqual([
          "created",
          "repeated",
          "repeated",
          "repeated",
        ]);
      }

      await expect(incidentCounts(runtimePool, fixture.organizationAId)).resolves.toEqual({
        auditCount: "0",
        incidentCount: String(rounds),
      });
    } finally {
      try {
        await runtimePool?.end();
      } finally {
        await removeFixture(fixture);
      }
    }
  }, 20_000);

  it("records exact durable audit evidence for every permitted transition and none for a rejected transition", async () => {
    const fixture = createFixture();
    let runtimePool: Pool | undefined;

    try {
      await provisionFixture(fixture);
      runtimePool = createRuntimePool();
      const transactionRunner = createPgTransactionRunner(runtimePool);
      const service = createIncidentService({ transactionRunner, uuidFactory: randomUUID });
      const repository = new IncidentRepository(runtimePool);
      const scopeA = await scopeFor(runtimePool, fixture.userAId);
      const acknowledgedThenResolved = requireIncident(
        await service.create(scopeA, {
          assetId: fixture.targetA.assetId,
          organizationId: fixture.organizationAId,
          summary: "Record acknowledgment and resolution evidence",
        }),
        "acknowledge-and-resolve incident creation returned no incident",
      );
      const directlyResolved = requireIncident(
        await service.create(scopeA, {
          assetId: fixture.targetA.assetId,
          deviceId: fixture.targetA.deviceId,
          organizationId: fixture.organizationAId,
          summary: "Record direct resolution evidence",
        }),
        "direct-resolution incident creation returned no incident",
      );

      await expect(auditEvents(runtimePool, fixture.organizationAId)).resolves.toEqual([]);
      await expect(
        service.transition(scopeA, {
          expectedState: "open",
          incidentId: acknowledgedThenResolved.id,
          state: "acknowledged",
        }),
      ).resolves.toMatchObject({ id: acknowledgedThenResolved.id, state: "acknowledged" });
      const auditsBeforeStaleTransition = await auditEvents(runtimePool, fixture.organizationAId);
      expect(auditsBeforeStaleTransition).toHaveLength(1);
      await expect(
        service.transition(scopeA, {
          expectedState: "open",
          incidentId: acknowledgedThenResolved.id,
          state: "resolved",
        }),
      ).rejects.toBeInstanceOf(IncidentTransitionConflictError);
      await expect(repository.findById(scopeA, acknowledgedThenResolved.id)).resolves.toMatchObject(
        {
          history: [expect.objectContaining({ fromState: "open", toState: "acknowledged" })],
          state: "acknowledged",
        },
      );
      await expect(auditEvents(runtimePool, fixture.organizationAId)).resolves.toEqual(
        auditsBeforeStaleTransition,
      );
      await expect(
        service.transition(scopeA, {
          expectedState: "open",
          incidentId: directlyResolved.id,
          state: "resolved",
        }),
      ).resolves.toMatchObject({ id: directlyResolved.id, state: "resolved" });
      await expect(
        service.transition(scopeA, {
          expectedState: "acknowledged",
          incidentId: acknowledgedThenResolved.id,
          state: "resolved",
        }),
      ).resolves.toMatchObject({ id: acknowledgedThenResolved.id, state: "resolved" });

      const audits = await auditEvents(runtimePool, fixture.organizationAId);
      expect(audits).toHaveLength(3);
      const auditsByTransition = new Map(
        audits.map((audit) => [
          `${audit.incident_id}:${audit.from_state}:${audit.to_state}`,
          audit,
        ]),
      );
      const expectedTransitions = [
        {
          fromState: "open",
          incidentId: acknowledgedThenResolved.id,
          toState: "acknowledged",
        },
        {
          fromState: "acknowledged",
          incidentId: acknowledgedThenResolved.id,
          toState: "resolved",
        },
        { fromState: "open", incidentId: directlyResolved.id, toState: "resolved" },
      ];
      expect([...auditsByTransition.keys()].sort()).toEqual(
        expectedTransitions
          .map(({ fromState, incidentId, toState }) => `${incidentId}:${fromState}:${toState}`)
          .sort(),
      );
      for (const { fromState, incidentId, toState } of expectedTransitions) {
        const audit = auditsByTransition.get(`${incidentId}:${fromState}:${toState}`);
        if (audit === undefined) {
          throw new Error("expected incident transition audit evidence is missing");
        }
        expect(audit).toMatchObject({
          actor_user_id: fixture.userAId,
          authorization_context: "current-organization-membership",
          event_type: "incident-state-transition",
          from_state: fromState,
          incident_id: incidentId,
          organization_id: fixture.organizationAId,
          outcome: "succeeded",
          to_state: toState,
        });
        expect(audit.occurred_at).toBeInstanceOf(Date);
        expect(audit.occurred_at.getTime()).not.toBeNaN();
        expect(audit.correlation_id).toMatch(
          /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
        );
      }
      expect(new Set(audits.map((audit) => audit.correlation_id)).size).toBe(3);

      await expect(
        service.transition(scopeA, {
          expectedState: "resolved",
          incidentId: directlyResolved.id,
          state: "acknowledged",
        }),
      ).rejects.toBeInstanceOf(IncidentTransitionConflictError);
      await expect(repository.findById(scopeA, directlyResolved.id)).resolves.toMatchObject({
        history: [expect.objectContaining({ fromState: "open", toState: "resolved" })],
        state: "resolved",
      });
      await expect(auditEvents(runtimePool, fixture.organizationAId)).resolves.toEqual(audits);
    } finally {
      try {
        if (runtimePool !== undefined) {
          await runtimePool.end();
        }
      } finally {
        await removeFixture(fixture);
      }
    }
  });
});
