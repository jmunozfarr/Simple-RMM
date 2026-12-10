import { randomUUID } from "node:crypto";

import type { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { createRuntimePool } from "../../src/database/runtime-pool.js";
import { createPgTransactionRunner } from "../../src/device-registration/transaction-runner.js";
import { IncidentRepository } from "../../src/incidents/repository.js";
import { createIncidentService } from "../../src/incidents/service.js";
import {
  createMembershipAuthorizationPolicy,
  type AuthorizationScope,
} from "../../src/tenant-authorization/policy.js";

import { provisionFixtureRoots, removeFixtureRoots } from "./fixture-roots.js";
import { removeLifecycleAuditEvents } from "./lifecycle-audit-cleanup.js";
import { createMigratorPool } from "./support.js";

// ADR-006 (migration 0021): the device and incident lifecycle audit tables
// refuse UPDATE, DELETE and TRUNCATE for every role, as the remote job tables do
// (ADR-005). The runtime holds none of those privileges and is refused before
// any guard runs; the owning migrator, without disabling a guard, is refused by
// it. Owner attempts run in transactions that roll back, so a broken guard could
// not destroy local data.

const guardMessage = "audit events cannot be changed or deleted";
const deviceAuditTable = "remoteops.device_lifecycle_audit_events";
const incidentAuditTable = "remoteops.incident_lifecycle_audit_events";

const organizationAId = randomUUID();
const organizationBId = randomUUID();
const administratorA = randomUUID();
const administratorB = randomUUID();
const userWithoutMembership = randomUUID();
const assetAId = randomUUID();
const deviceAuditEventId = randomUUID();

const roots = {
  memberships: [
    { organizationId: organizationAId, role: "administrator" as const, userId: administratorA },
    { organizationId: organizationBId, role: "administrator" as const, userId: administratorB },
  ],
  organizations: [
    { displayName: "Audit guard organization A", id: organizationAId },
    { displayName: "Audit guard organization B", id: organizationBId },
  ],
  users: [
    { displayName: "Audit guard administrator A", id: administratorA },
    { displayName: "Audit guard administrator B", id: administratorB },
    { displayName: "Audit guard user without membership", id: userWithoutMembership },
  ],
};

describe.sequential("device and incident audit guards at the database boundary", () => {
  const migratorPool = createMigratorPool();
  let runtimePool: Pool;
  let incidentId: string;
  let incidentAuditEventId: string;

  function authorize(userId: string, action: string): Promise<AuthorizationScope | undefined> {
    return createMembershipAuthorizationPolicy(runtimePool).authorize(
      { kind: "operator", userId },
      action,
    );
  }

  async function requireScope(userId: string, action: string): Promise<AuthorizationScope> {
    const scope = await authorize(userId, action);
    if (scope === undefined) {
      throw new Error(`expected ${action} to be authorized`);
    }
    return scope;
  }

  /** The owner's attempt is refused by the guard; the transaction always rolls back. */
  async function expectOwnerRefused(statement: string, parameters: readonly unknown[]) {
    const client = await migratorPool.connect();
    try {
      await client.query("BEGIN");
      await expect(client.query(statement, [...parameters])).rejects.toMatchObject({
        code: "P0001",
        message: guardMessage,
      });
    } finally {
      await client.query("ROLLBACK");
      client.release();
    }
  }

  async function expectRefusedForEveryRole(table: string, eventId: string) {
    for (const statement of [
      `UPDATE ${table} SET correlation_id = gen_random_uuid() WHERE id = $1`,
      `DELETE FROM ${table} WHERE id = $1`,
    ]) {
      await expect(runtimePool.query(statement, [eventId])).rejects.toMatchObject({
        code: "42501",
      });
      await expectOwnerRefused(statement, [eventId]);
    }
    await expect(runtimePool.query(`TRUNCATE ${table}`)).rejects.toMatchObject({
      code: "42501",
    });
    await expectOwnerRefused(`TRUNCATE ${table}`, []);
  }

  async function auditRows(table: string, eventId: string) {
    const result = await migratorPool.query<Record<string, unknown>>(
      `SELECT * FROM ${table} WHERE id = $1`,
      [eventId],
    );
    return result.rows;
  }

  beforeAll(async () => {
    await provisionFixtureRoots(roots);
    await migratorPool.query(
      `INSERT INTO remoteops.assets (id, organization_id, display_name, is_active)
       VALUES ($1, $2, 'Audit guard target', true)`,
      [assetAId, organizationAId],
    );
    runtimePool = createRuntimePool();

    // The runtime still records audit events: a device lifecycle denial, and an
    // incident transition through the incident service.
    await runtimePool.query(
      `INSERT INTO remoteops.device_lifecycle_audit_events (
         id, organization_id, actor_kind, actor_user_id, event_type, outcome, reason_code,
         correlation_id
       ) VALUES ($1, $2, 'trusted-user', $3, 'privileged-lifecycle-transition-denied', 'denied',
                 'policy-denied', $4)`,
      [deviceAuditEventId, organizationAId, administratorA, randomUUID()],
    );
    const incidents = createIncidentService({
      transactionRunner: createPgTransactionRunner(runtimePool),
      uuidFactory: randomUUID,
    });
    const created = await incidents.create(await requireScope(administratorA, "incident:create"), {
      assetId: assetAId,
      organizationId: organizationAId,
      summary: "Audit guard incident",
    });
    if (created === undefined) {
      throw new Error("expected the incident to be created");
    }
    incidentId = created.id;
    const acknowledged = await incidents.transition(
      await requireScope(administratorA, "incident:transition"),
      { expectedState: "open", incidentId, state: "acknowledged" },
    );
    if (acknowledged === undefined) {
      throw new Error("expected the incident to be acknowledged");
    }
    const detail = await new IncidentRepository(runtimePool).findById(
      await requireScope(administratorA, "incident:read"),
      incidentId,
    );
    const transition = detail?.history[0];
    if (detail?.history.length !== 1 || transition === undefined) {
      throw new Error("expected exactly one incident audit event");
    }
    incidentAuditEventId = transition.id;
  });

  afterAll(async () => {
    await runtimePool?.end();
    const organizationIds = [organizationAId, organizationBId];
    await removeLifecycleAuditEvents(migratorPool, "device", organizationIds);
    await removeLifecycleAuditEvents(migratorPool, "incident", organizationIds);
    for (const statement of [
      "DELETE FROM remoteops.incidents WHERE organization_id = ANY($1::uuid[])",
      "DELETE FROM remoteops.assets WHERE organization_id = ANY($1::uuid[])",
    ]) {
      await migratorPool.query(statement, [organizationIds]);
    }
    await migratorPool.end();
    await removeFixtureRoots(roots);
  });

  it("gives every audit table enabled guards against UPDATE, DELETE and TRUNCATE", async () => {
    const triggers = await runtimePool.query<{ definition: string; enabled: string }>(
      `SELECT pg_get_triggerdef(trigger.oid) AS definition, trigger.tgenabled AS enabled
       FROM pg_trigger AS trigger
       JOIN pg_class AS relation ON relation.oid = trigger.tgrelid
       WHERE relation.relnamespace = 'remoteops'::regnamespace
         AND relation.relname = ANY($1::text[])
         AND NOT trigger.tgisinternal
         -- Triggers that fire on DELETE (8), UPDATE (16) or TRUNCATE (32).
         AND (trigger.tgtype::integer & 56) <> 0
       ORDER BY relation.relname, trigger.tgname`,
      [
        [
          "device_lifecycle_audit_events",
          "incident_lifecycle_audit_events",
          "remote_job_lifecycle_audit_events",
          "remote_job_results",
        ],
      ],
    );
    // "O" is an enabled trigger; a disabled one would read "D".
    const guards = (table: string, rejection: string) => [
      {
        definition: `CREATE TRIGGER ${table}_immutable BEFORE DELETE OR UPDATE ON remoteops.${table} FOR EACH ROW EXECUTE FUNCTION remoteops.${rejection}()`,
        enabled: "O",
      },
      {
        definition: `CREATE TRIGGER ${table}_truncate_protected BEFORE TRUNCATE ON remoteops.${table} FOR EACH STATEMENT EXECUTE FUNCTION remoteops.${rejection}()`,
        enabled: "O",
      },
    ];

    expect(triggers.rows).toEqual([
      ...guards("device_lifecycle_audit_events", "reject_audit_event_change"),
      ...guards("incident_lifecycle_audit_events", "reject_audit_event_change"),
      ...guards("remote_job_lifecycle_audit_events", "reject_remote_job_history_change"),
      ...guards("remote_job_results", "reject_remote_job_history_change"),
    ]);
  });

  it("refuses UPDATE, DELETE and TRUNCATE of device lifecycle audit events for every role", async () => {
    const before = await auditRows(deviceAuditTable, deviceAuditEventId);
    expect(before).toHaveLength(1);

    await expectRefusedForEveryRole(deviceAuditTable, deviceAuditEventId);

    expect(await auditRows(deviceAuditTable, deviceAuditEventId)).toEqual(before);
  });

  it("refuses UPDATE, DELETE and TRUNCATE of incident lifecycle audit events for every role", async () => {
    const before = await auditRows(incidentAuditTable, incidentAuditEventId);
    expect(before).toHaveLength(1);

    await expectRefusedForEveryRole(incidentAuditTable, incidentAuditEventId);

    expect(await auditRows(incidentAuditTable, incidentAuditEventId)).toEqual(before);
  });

  it("keeps incident audit history readable only within its organization", async () => {
    const incidentsRead = new IncidentRepository(runtimePool);

    const own = await incidentsRead.findById(
      await requireScope(administratorA, "incident:read"),
      incidentId,
    );
    expect(own?.history).toEqual([
      expect.objectContaining({
        actorUserId: administratorA,
        fromState: "open",
        id: incidentAuditEventId,
        toState: "acknowledged",
      }),
    ]);
    // Another organization's administrator gets nothing, not even the incident.
    await expect(
      incidentsRead.findById(await requireScope(administratorB, "incident:read"), incidentId),
    ).resolves.toBeUndefined();
    // A user without any membership is not authorized at all.
    await expect(authorize(userWithoutMembership, "incident:read")).resolves.toBeUndefined();
  });
});
