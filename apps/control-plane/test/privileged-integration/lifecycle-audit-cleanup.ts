import type { Pool } from "pg";

// ADR-006: device and incident lifecycle audit events refuse UPDATE, DELETE and
// TRUNCATE for every role (migration 0021), as remote job history does
// (ADR-005, removeRemoteJobRows). This is the one path that removes a
// privileged test's own synthetic audit rows. As the table owner, inside one
// transaction, it disables only that table's row guard, deletes the rows of the
// given organizations and enables the guard again. Other sessions never see it
// disabled, and any failure rolls everything back. Each call locks one guarded
// table only, so test files running in parallel cannot deadlock on lock order.
const guardedAuditTables = {
  device: {
    table: "remoteops.device_lifecycle_audit_events",
    trigger: "device_lifecycle_audit_events_immutable",
  },
  incident: {
    table: "remoteops.incident_lifecycle_audit_events",
    trigger: "incident_lifecycle_audit_events_immutable",
  },
} as const;

export async function removeLifecycleAuditEvents(
  migratorPool: Pool,
  audit: keyof typeof guardedAuditTables,
  organizationIds: readonly string[],
): Promise<void> {
  const { table, trigger } = guardedAuditTables[audit];
  const client = await migratorPool.connect();
  try {
    await client.query("BEGIN");
    await client.query(`ALTER TABLE ${table} DISABLE TRIGGER ${trigger}`);
    await client.query(`DELETE FROM ${table} WHERE organization_id = ANY($1::uuid[])`, [
      [...organizationIds],
    ]);
    await client.query(`ALTER TABLE ${table} ENABLE TRIGGER ${trigger}`);
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}
