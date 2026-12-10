import { randomBytes, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import type { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { createRuntimePool } from "../../src/database/runtime-pool.js";
import type { SqlQueryable } from "../../src/database/sql-queryable.js";
import { RemoteJobRepository, type RemoteJob } from "../../src/remote-jobs/repository.js";
import { createMembershipAuthorizationPolicy } from "../../src/tenant-authorization/policy.js";

import { provisionFixtureRoots, removeFixtureRoots } from "./fixture-roots.js";
import { removeRemoteJobRows } from "./remote-job-cleanup.js";
import { createMigratorPool } from "./support.js";

// ADR-005: the result table's insert rules, the persisted audit outcome, and
// the guards against UPDATE, DELETE and TRUNCATE, checked with the runtime and
// the owning migrator role. Owner attempts run in transactions that roll back,
// so a broken guard could not destroy local data.

const directRunbookId = "5eed0000-0000-4000-8000-00000000c001";
const developmentResultContract = "development-simulated-result";
const repositoryRoot = resolve(import.meta.dirname, "../../../..");
const guardMessage = "remote job audit history and results cannot be changed or deleted";
const resultMessage =
  "a remote job result must match its completed job, device, attempt and result contract";

interface Target {
  readonly assetId: string;
  readonly bindingId: string;
  readonly deviceId: string;
  readonly organizationId: string;
}

interface ResultRow {
  readonly attempt: string;
  readonly contractKey: string;
  readonly contractRevision: number;
  readonly deviceId: string;
  readonly organizationId: string;
  readonly outcome: string;
  readonly payload: unknown;
  readonly remoteJobId: string;
}

const organizationAId = randomUUID();
const organizationBId = randomUUID();
const administratorA = randomUUID();
const administratorB = randomUUID();

function target(organizationId: string): Target {
  return {
    assetId: randomUUID(),
    bindingId: randomUUID(),
    deviceId: randomUUID(),
    organizationId,
  };
}

const deviceA = target(organizationAId);
const otherDeviceA = target(organizationAId);
const deviceB = target(organizationBId);

const roots = {
  memberships: [
    { organizationId: organizationAId, role: "administrator" as const, userId: administratorA },
    { organizationId: organizationBId, role: "administrator" as const, userId: administratorB },
  ],
  organizations: [
    { displayName: "Job history organization A", id: organizationAId },
    { displayName: "Job history organization B", id: organizationBId },
  ],
  users: [
    { displayName: "Job history administrator A", id: administratorA },
    { displayName: "Job history administrator B", id: administratorB },
  ],
};

const newAttempt = (): string => randomBytes(16).toString("base64url");

describe.sequential("remote job results and audit history at the database boundary", () => {
  const migratorPool = createMigratorPool();
  let runtimePool: Pool;
  let jobs: RemoteJobRepository;

  async function createJob(fixture: Target = deviceA): Promise<RemoteJob> {
    const creator = fixture.organizationId === organizationAId ? administratorA : administratorB;
    const scope = await createMembershipAuthorizationPolicy(runtimePool).authorize(
      { kind: "operator", userId: creator },
      "remote-job:create",
    );
    if (scope === undefined) {
      throw new Error("expected the creator to be authorized");
    }
    const job = await jobs.create(scope, {
      assetId: fixture.assetId,
      deviceId: fixture.deviceId,
      expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
      organizationId: fixture.organizationId,
      runbookId: directRunbookId,
      runbookVersion: 1,
    });
    if (job === undefined) {
      throw new Error("expected the remote job to be created");
    }
    return job;
  }

  /** Moves a job as the owner would, through the lifecycle trigger's transitions. */
  async function startJob(jobId: string, attempt: string): Promise<void> {
    await migratorPool.query(
      `UPDATE remoteops.remote_jobs
       SET state = 'execution_started', execution_attempt_id = $2,
           execution_started_at = clock_timestamp(), updated_at = clock_timestamp()
       WHERE id = $1`,
      [jobId, attempt],
    );
  }

  async function completeJob(jobId: string, outcome: string): Promise<void> {
    await migratorPool.query(
      `UPDATE remoteops.remote_jobs
       SET state = $2, completed_at = clock_timestamp(), updated_at = clock_timestamp()
       WHERE id = $1`,
      [jobId, outcome],
    );
  }

  function resultFor(job: RemoteJob, attempt: string, outcome = "succeeded"): ResultRow {
    return {
      attempt,
      contractKey: developmentResultContract,
      contractRevision: 1,
      deviceId: job.deviceId,
      organizationId: job.organizationId,
      outcome,
      payload: { durationMilliseconds: 5, simulatedEffect: "recorded" },
      remoteJobId: job.id,
    };
  }

  function insertResult(database: SqlQueryable, row: ResultRow) {
    return database.query(
      `INSERT INTO remoteops.remote_job_results (
         remote_job_id, organization_id, device_id, execution_attempt_id, outcome,
         result_contract_key, result_contract_revision, payload
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb)`,
      [
        row.remoteJobId,
        row.organizationId,
        row.deviceId,
        row.attempt,
        row.outcome,
        row.contractKey,
        row.contractRevision,
        JSON.stringify(row.payload),
      ],
    );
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

  async function auditOutcomes(jobId: string) {
    const result = await runtimePool.query<{ event_type: string; outcome: string }>(
      `SELECT event_type, outcome
       FROM remoteops.remote_job_lifecycle_audit_events
       WHERE organization_id = $1 AND remote_job_id = $2
       ORDER BY occurred_at, id`,
      [organizationAId, jobId],
    );
    return result.rows;
  }

  beforeAll(async () => {
    await provisionFixtureRoots(roots);
    await migratorPool.query(
      readFileSync(resolve(repositoryRoot, "database/development-runbooks.sql"), "utf8"),
    );
    const client = await migratorPool.connect();
    try {
      for (const fixture of [deviceA, otherDeviceA, deviceB]) {
        await client.query(
          `INSERT INTO remoteops.assets (id, organization_id, display_name, is_active)
           VALUES ($1, $2, 'Job history target', true)`,
          [fixture.assetId, fixture.organizationId],
        );
        await client.query(
          "INSERT INTO remoteops.devices (id, organization_id, state) VALUES ($1, $2, 'active')",
          [fixture.deviceId, fixture.organizationId],
        );
        await client.query(
          `INSERT INTO remoteops.device_asset_bindings (id, organization_id, device_id, asset_id, activated_at)
           VALUES ($1, $2, $3, $4, clock_timestamp() - interval '1 day')`,
          [fixture.bindingId, fixture.organizationId, fixture.deviceId, fixture.assetId],
        );
      }
    } finally {
      client.release();
    }
    runtimePool = createRuntimePool();
    jobs = new RemoteJobRepository(runtimePool, randomUUID);
  });

  afterAll(async () => {
    await runtimePool?.end();
    const organizationIds = [organizationAId, organizationBId];
    await removeRemoteJobRows(migratorPool, organizationIds);
    for (const statement of [
      "DELETE FROM remoteops.device_asset_bindings WHERE organization_id = ANY($1::uuid[])",
      "DELETE FROM remoteops.devices WHERE organization_id = ANY($1::uuid[])",
      "DELETE FROM remoteops.assets WHERE organization_id = ANY($1::uuid[])",
    ]) {
      await migratorPool.query(statement, [organizationIds]);
    }
    await migratorPool.end();
    await removeFixtureRoots(roots);
  });

  it("persists an audit outcome that matches the event type", async () => {
    const job = await createJob();
    expect(await auditOutcomes(job.id)).toEqual([{ event_type: "created", outcome: "succeeded" }]);

    const recordEvent = (eventType: string, outcome: string | null) =>
      runtimePool.query(
        `INSERT INTO remoteops.remote_job_lifecycle_audit_events (
           id, organization_id, remote_job_id, actor_device_id, actor_role, event_type,
           from_state, to_state, reason, authorization_context, correlation_id, outcome
         ) VALUES (gen_random_uuid(), $1, $2, $3, 'device', $4, 'eligible', 'eligible', 'conflict',
                   'authenticated-device-credential', $5, $6)`,
        [organizationAId, job.id, deviceA.deviceId, eventType, job.correlationId, outcome],
      );

    await expect(recordEvent("outcome-report-refused", "succeeded")).rejects.toMatchObject({
      code: "23514",
      constraint: "remote_job_lifecycle_audit_events_outcome_check",
    });
    await expect(recordEvent("execution-start-refused", "succeeded")).rejects.toMatchObject({
      code: "23514",
      constraint: "remote_job_lifecycle_audit_events_outcome_check",
    });
    await expect(recordEvent("outcome-report-refused", null)).rejects.toMatchObject({
      code: "23502",
    });
    await recordEvent("outcome-report-refused", "refused");
    expect(await auditOutcomes(job.id)).toEqual([
      { event_type: "created", outcome: "succeeded" },
      { event_type: "outcome-report-refused", outcome: "refused" },
    ]);
  });

  it("refuses UPDATE, DELETE and TRUNCATE of audit events for every role", async () => {
    const job = await createJob();
    for (const statement of [
      "UPDATE remoteops.remote_job_lifecycle_audit_events SET reason = 'rewritten' WHERE remote_job_id = $1",
      "DELETE FROM remoteops.remote_job_lifecycle_audit_events WHERE remote_job_id = $1",
    ]) {
      await expect(runtimePool.query(statement, [job.id])).rejects.toMatchObject({
        code: "42501",
      });
      await expectOwnerRefused(statement, [job.id]);
    }
    await expect(
      runtimePool.query("TRUNCATE remoteops.remote_job_lifecycle_audit_events"),
    ).rejects.toMatchObject({ code: "42501" });
    await expectOwnerRefused("TRUNCATE remoteops.remote_job_lifecycle_audit_events", []);

    expect(await auditOutcomes(job.id)).toEqual([{ event_type: "created", outcome: "succeeded" }]);
  });

  it("accepts a result only for its completed job, device, attempt and result contract", async () => {
    const attempt = newAttempt();
    const job = await createJob();
    const result = resultFor(job, attempt);

    // Not completed yet.
    await expect(insertResult(runtimePool, result)).rejects.toMatchObject({
      code: "P0001",
      message: resultMessage,
    });

    await startJob(job.id, attempt);
    await completeJob(job.id, "succeeded");
    const otherJob = await createJob(deviceB);
    for (const mismatch of [
      { outcome: "failed" },
      { deviceId: otherDeviceA.deviceId },
      { deviceId: deviceB.deviceId },
      { attempt: newAttempt() },
      { organizationId: organizationBId },
      { remoteJobId: otherJob.id },
    ]) {
      await expect(insertResult(runtimePool, { ...result, ...mismatch })).rejects.toMatchObject({
        code: "P0001",
        message: resultMessage,
      });
    }
    for (const payload of [[], "recorded", { padding: "x".repeat(1_100) }]) {
      await expect(insertResult(runtimePool, { ...result, payload })).rejects.toMatchObject({
        code: "23514",
        constraint: "remote_job_results_payload_check",
      });
    }
    // The runtime cannot choose the recording time.
    await expect(
      runtimePool.query(
        `INSERT INTO remoteops.remote_job_results (
           remote_job_id, organization_id, device_id, execution_attempt_id, outcome,
           result_contract_key, result_contract_revision, payload, recorded_at
         ) VALUES ($1, $2, $3, $4, 'succeeded', $5, 1, '{}'::jsonb, clock_timestamp())`,
        [job.id, organizationAId, deviceA.deviceId, attempt, developmentResultContract],
      ),
    ).rejects.toMatchObject({ code: "42501" });

    await insertResult(runtimePool, result);
    await expect(insertResult(runtimePool, result)).rejects.toMatchObject({ code: "23505" });
    const stored = await runtimePool.query<{ payload: unknown; recorded: boolean }>(
      `SELECT payload, recorded_at <= clock_timestamp() AS recorded
       FROM remoteops.remote_job_results
       WHERE organization_id = $1 AND remote_job_id = $2`,
      [organizationAId, job.id],
    );
    expect(stored.rows).toEqual([{ payload: result.payload, recorded: true }]);
  });

  it("gives ambiguous and declined jobs no result", async () => {
    const attempt = newAttempt();
    const ambiguous = await createJob();
    await startJob(ambiguous.id, attempt);
    await completeJob(ambiguous.id, "ambiguous");
    await expect(
      insertResult(runtimePool, resultFor(ambiguous, attempt, "ambiguous")),
    ).rejects.toMatchObject({ code: "23514", constraint: "remote_job_results_outcome_check" });
    await expect(insertResult(runtimePool, resultFor(ambiguous, attempt))).rejects.toMatchObject({
      code: "P0001",
    });

    const declined = await createJob();
    await migratorPool.query(
      `UPDATE remoteops.remote_jobs
       SET state = 'claimed', claimed_at = clock_timestamp(), updated_at = clock_timestamp()
       WHERE id = $1`,
      [declined.id],
    );
    await completeJob(declined.id, "declined");
    await expect(
      insertResult(runtimePool, resultFor(declined, newAttempt())),
    ).rejects.toMatchObject({ code: "P0001" });
  });

  it("requires the result contract of the job's runbook version", async () => {
    const attempt = newAttempt();
    const job = await createJob();
    await startJob(job.id, attempt);
    await completeJob(job.id, "succeeded");

    // A second registry entry exists only inside this rolled-back transaction.
    const client = await migratorPool.connect();
    try {
      await client.query("BEGIN");
      await client.query(
        "INSERT INTO remoteops.runbook_result_contract_registry (contract_key, revision) VALUES ('test-other-result', 1)",
      );
      await expect(
        insertResult(client, { ...resultFor(job, attempt), contractKey: "test-other-result" }),
      ).rejects.toMatchObject({
        code: "P0001",
        message: resultMessage,
      });
    } finally {
      await client.query("ROLLBACK");
      client.release();
    }
  });

  it("refuses UPDATE, DELETE and TRUNCATE of results for every role", async () => {
    const attempt = newAttempt();
    const job = await createJob();
    await startJob(job.id, attempt);
    await completeJob(job.id, "failed");
    await insertResult(runtimePool, {
      ...resultFor(job, attempt, "failed"),
      payload: { durationMilliseconds: 7, simulatedEffect: "not-recorded" },
    });

    for (const statement of [
      "UPDATE remoteops.remote_job_results SET payload = '{}'::jsonb WHERE remote_job_id = $1",
      "DELETE FROM remoteops.remote_job_results WHERE remote_job_id = $1",
    ]) {
      await expect(runtimePool.query(statement, [job.id])).rejects.toMatchObject({
        code: "42501",
      });
      await expectOwnerRefused(statement, [job.id]);
    }
    await expect(runtimePool.query("TRUNCATE remoteops.remote_job_results")).rejects.toMatchObject({
      code: "42501",
    });
    await expectOwnerRefused("TRUNCATE remoteops.remote_job_results", []);

    const stored = await runtimePool.query<{ outcome: string }>(
      "SELECT outcome FROM remoteops.remote_job_results WHERE organization_id = $1 AND remote_job_id = $2",
      [organizationAId, job.id],
    );
    expect(stored.rows).toEqual([{ outcome: "failed" }]);
  });
});
