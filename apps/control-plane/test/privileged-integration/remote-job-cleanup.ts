import type { Pool } from "pg";

// ADR-005: remote job audit events and results refuse UPDATE, DELETE and
// TRUNCATE for every role. A privileged test removes its own synthetic rows as
// the table owner, disabling only those two guards inside one transaction.
// Other sessions never see them disabled, and any failure rolls everything back.
// Results are locked before audit events, in the order the runtime writes them.
export async function removeRemoteJobRows(
  migratorPool: Pool,
  organizationIds: readonly string[],
): Promise<void> {
  const client = await migratorPool.connect();
  try {
    await client.query("BEGIN");
    await client.query(
      "ALTER TABLE remoteops.remote_job_results DISABLE TRIGGER remote_job_results_immutable",
    );
    await client.query(
      `ALTER TABLE remoteops.remote_job_lifecycle_audit_events
       DISABLE TRIGGER remote_job_lifecycle_audit_events_immutable`,
    );
    for (const statement of [
      "DELETE FROM remoteops.remote_job_results WHERE organization_id = ANY($1::uuid[])",
      "DELETE FROM remoteops.remote_job_lifecycle_audit_events WHERE organization_id = ANY($1::uuid[])",
      "DELETE FROM remoteops.remote_jobs WHERE organization_id = ANY($1::uuid[])",
    ]) {
      await client.query(statement, [[...organizationIds]]);
    }
    await client.query(
      `ALTER TABLE remoteops.remote_job_lifecycle_audit_events
       ENABLE TRIGGER remote_job_lifecycle_audit_events_immutable`,
    );
    await client.query(
      "ALTER TABLE remoteops.remote_job_results ENABLE TRIGGER remote_job_results_immutable",
    );
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}
