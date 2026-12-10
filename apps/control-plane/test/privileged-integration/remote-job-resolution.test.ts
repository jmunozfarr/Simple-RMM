import { randomBytes, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import type { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import type { DeviceCredentialInput } from "../../src/device-authentication/credential-context.js";
import { createRuntimePool } from "../../src/database/runtime-pool.js";
import { createPgTransactionRunner } from "../../src/device-registration/transaction-runner.js";
import {
  parseCanonicalUuid,
  parseHighEntropySecret,
} from "../../src/device-registration/validation.js";
import { createDeviceRegistrationVerifier } from "../../src/device-registration/verifier.js";
import {
  createDeviceJobService,
  type DeviceJobService,
} from "../../src/remote-jobs/device-service.js";
import { RemoteJobRepository, type RemoteJob } from "../../src/remote-jobs/repository.js";
import {
  createMembershipAuthorizationPolicy,
  type MembershipAuthorizationAction,
} from "../../src/tenant-authorization/policy.js";

import { provisionFixtureRoots, removeFixtureRoots } from "./fixture-roots.js";
import { removeRemoteJobRows } from "./remote-job-cleanup.js";
import { createMigratorPool, device, type Device } from "./support.js";

// ADR-005: administrators resolve remote jobs that a device left `ambiguous`,
// or left `execution_started` past their expiry. A resolution is terminal,
// keeps the device's records, and the job is never delivered or started again.

const directRunbookId = "5eed0000-0000-4000-8000-00000000c001";
const approvalRunbookId = "5eed0000-0000-4000-8000-00000000c002";
const resultContract = { key: "development-simulated-result", revision: 1 };
const succeededResult = {
  contract: resultContract,
  data: { durationMilliseconds: 5, simulatedEffect: "recorded" },
};
const failedResult = {
  contract: resultContract,
  data: { durationMilliseconds: 9, simulatedEffect: "not-recorded" },
};
const repositoryRoot = resolve(import.meta.dirname, "../../../..");

const organizationAId = randomUUID();
const organizationBId = randomUUID();
const adminA1 = randomUUID();
const adminA2 = randomUUID();
const operatorA = randomUUID();
const adminB = randomUUID();
// Administers organization B and is only an operator in organization A.
const mixedUser = randomUUID();

const deviceA = device(organizationAId);
const statesDeviceA = device(organizationAId);
const deviceB = device(organizationBId);
const devices = [deviceA, statesDeviceA, deviceB];

const roots = {
  memberships: [
    { organizationId: organizationAId, role: "administrator" as const, userId: adminA1 },
    { organizationId: organizationAId, role: "administrator" as const, userId: adminA2 },
    { organizationId: organizationAId, role: "operator" as const, userId: operatorA },
    { organizationId: organizationAId, role: "operator" as const, userId: mixedUser },
    { organizationId: organizationBId, role: "administrator" as const, userId: adminB },
    { organizationId: organizationBId, role: "administrator" as const, userId: mixedUser },
  ],
  organizations: [
    { displayName: "Job resolution organization A", id: organizationAId },
    { displayName: "Job resolution organization B", id: organizationBId },
  ],
  users: [
    { displayName: "Job resolution administrator A1", id: adminA1 },
    { displayName: "Job resolution administrator A2", id: adminA2 },
    { displayName: "Job resolution operator A", id: operatorA },
    { displayName: "Job resolution administrator B", id: adminB },
    { displayName: "Job resolution mixed member", id: mixedUser },
  ],
};

describe.sequential("remote job resolution", () => {
  const migratorPool = createMigratorPool();
  const pepper = randomBytes(32);
  const verifier = createDeviceRegistrationVerifier(pepper);
  let runtimePool: Pool;
  let jobs: RemoteJobRepository;
  let service: DeviceJobService;

  function credential(fixture: Device): DeviceCredentialInput {
    return {
      credentialId: parseCanonicalUuid(fixture.credentialId),
      secret: parseHighEntropySecret(Buffer.from(fixture.secret)),
    };
  }

  async function scope(userId: string, action: MembershipAuthorizationAction) {
    const authorized = await createMembershipAuthorizationPolicy(runtimePool).authorize(
      { kind: "operator", userId },
      action,
    );
    if (authorized === undefined) {
      throw new Error(`expected ${userId} to be authorized for ${action}`);
    }
    return authorized;
  }

  async function createJob(
    fixture: Device,
    options: { createdBy?: string; expiresInMilliseconds?: number; runbookId?: string } = {},
  ): Promise<RemoteJob> {
    const creator =
      options.createdBy ?? (fixture.organizationId === organizationAId ? adminA1 : adminB);
    const job = await jobs.create(await scope(creator, "remote-job:create"), {
      assetId: fixture.assetId,
      deviceId: fixture.deviceId,
      expiresAt: new Date(Date.now() + (options.expiresInMilliseconds ?? 3_600_000)).toISOString(),
      organizationId: fixture.organizationId,
      runbookId: options.runbookId ?? directRunbookId,
      runbookVersion: 1,
    });
    if (job === undefined) {
      throw new Error("expected the remote job to be created");
    }
    return job;
  }

  const attempt = (): string => randomBytes(16).toString("base64url");

  /** A job its device started and then reported `ambiguous`, as after a lost journal entry. */
  async function ambiguousJob(fixture: Device): Promise<RemoteJob> {
    const job = await createJob(fixture);
    const executionAttemptId = attempt();
    await expect(service.start(credential(fixture), job.id, executionAttemptId)).resolves.toEqual({
      decision: "start",
    });
    await expect(
      service.reportOutcome(credential(fixture), job.id, {
        executionAttemptId,
        outcome: "ambiguous",
      }),
    ).resolves.toBe("recorded");
    return job;
  }

  /** Waits on the database clock, which decides expiry, until every job has expired. */
  async function waitUntilExpired(jobIds: readonly string[]): Promise<void> {
    await migratorPool.query(
      `SELECT pg_sleep(GREATEST(0, EXTRACT(EPOCH FROM (max(expires_at) - clock_timestamp()))) + 0.05)
       FROM remoteops.remote_jobs
       WHERE id = ANY($1::uuid[])`,
      [[...jobIds]],
    );
  }

  async function state(jobId: string): Promise<string | undefined> {
    const result = await migratorPool.query<{ state: string }>(
      "SELECT state FROM remoteops.remote_jobs WHERE id = $1",
      [jobId],
    );
    return result.rows[0]?.state;
  }

  async function events(jobId: string) {
    const result = await migratorPool.query<{
      actor_role: string;
      actor_user_id: string | null;
      event_type: string;
      from_state: string | null;
      outcome: string;
      reason: string | null;
      to_state: string;
    }>(
      `SELECT event_type, from_state, to_state, actor_role, actor_user_id, reason, outcome
       FROM remoteops.remote_job_lifecycle_audit_events
       WHERE remote_job_id = $1
       ORDER BY occurred_at, id`,
      [jobId],
    );
    return result.rows;
  }

  async function storedResults(jobId: string) {
    const result = await migratorPool.query<{ outcome: string }>(
      "SELECT outcome FROM remoteops.remote_job_results WHERE remote_job_id = $1",
      [jobId],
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
      for (const fixture of devices) {
        await client.query(
          `INSERT INTO remoteops.assets (id, organization_id, display_name, is_active)
           VALUES ($1, $2, 'Job resolution target', true)`,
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
        const secret = parseHighEntropySecret(Buffer.from(fixture.secret));
        const verifierBytes = verifier.createDeviceCredentialVerifier(fixture.credentialId, secret);
        try {
          await client.query(
            `INSERT INTO remoteops.device_credentials (id, device_id, secret_verifier, verifier_key_id, state)
             VALUES ($1, $2, $3, $4, 'active')`,
            [fixture.credentialId, fixture.deviceId, verifierBytes, verifier.keyId],
          );
        } finally {
          verifierBytes.fill(0);
        }
      }
    } finally {
      client.release();
    }
    runtimePool = createRuntimePool();
    jobs = new RemoteJobRepository(runtimePool, randomUUID);
    service = createDeviceJobService({
      transactionRunner: createPgTransactionRunner(runtimePool),
      verifier,
    });
  });

  afterAll(async () => {
    await runtimePool?.end();
    const organizationIds = [organizationAId, organizationBId];
    await removeRemoteJobRows(migratorPool, organizationIds);
    for (const statement of [
      `DELETE FROM remoteops.device_credentials
       WHERE device_id IN (SELECT id FROM remoteops.devices WHERE organization_id = ANY($1::uuid[]))`,
      "DELETE FROM remoteops.device_asset_bindings WHERE organization_id = ANY($1::uuid[])",
      "DELETE FROM remoteops.devices WHERE organization_id = ANY($1::uuid[])",
      "DELETE FROM remoteops.assets WHERE organization_id = ANY($1::uuid[])",
    ]) {
      await migratorPool.query(statement, [organizationIds]);
    }
    await migratorPool.end();
    await removeFixtureRoots(roots);
    pepper.fill(0);
  });

  it("resolves an ambiguous job once and keeps its execution records", async () => {
    const job = await ambiguousJob(deviceA);
    const before = await jobs.findById(await scope(adminA1, "remote-job:read"), job.id);
    expect(before).toEqual(
      expect.objectContaining({ resolution: null, resolvedByUserId: null, state: "ambiguous" }),
    );

    // Only administrators may resolve.
    await expect(
      createMembershipAuthorizationPolicy(runtimePool).authorize(
        { kind: "operator", userId: operatorA },
        "remote-job:resolve",
      ),
    ).resolves.toBeUndefined();

    const reason = "Checked on site: the service was not restarted";
    const resolver = await scope(adminA1, "remote-job:resolve");
    await expect(jobs.resolve(resolver, job.id, "effect-not-applied", reason)).resolves.toEqual({
      job: expect.objectContaining({
        claimedAt: before?.claimedAt,
        completedAt: before?.completedAt,
        executionStartedAt: before?.executionStartedAt,
        resolution: "effect-not-applied",
        resolutionReason: reason,
        resolvedAt: expect.any(Date) as unknown,
        resolvedByUserId: adminA1,
        result: null,
        state: "resolved",
      }) as RemoteJob,
      outcome: "changed",
    });

    // The same declaration again changes nothing, whoever repeats it.
    for (const administrator of [adminA1, adminA2]) {
      await expect(
        jobs.resolve(
          await scope(administrator, "remote-job:resolve"),
          job.id,
          "effect-not-applied",
          reason,
        ),
      ).resolves.toEqual({
        job: expect.objectContaining({ resolvedByUserId: adminA1, state: "resolved" }) as RemoteJob,
        outcome: "unchanged",
      });
    }
    // A different declaration conflicts and the first one stays.
    await expect(jobs.resolve(resolver, job.id, "effect-applied", reason)).resolves.toEqual({
      outcome: "conflict",
    });
    await expect(
      jobs.resolve(resolver, job.id, "effect-not-applied", "Another reason"),
    ).resolves.toEqual({ outcome: "conflict" });

    expect(
      (await events(job.id)).map((event) => [
        event.event_type,
        event.from_state,
        event.to_state,
        event.actor_role,
        event.outcome,
      ]),
    ).toEqual([
      ["created", null, "eligible", "administrator", "succeeded"],
      ["execution-started", "eligible", "execution_started", "device", "succeeded"],
      ["ambiguous", "execution_started", "ambiguous", "device", "succeeded"],
      ["resolved", "ambiguous", "resolved", "administrator", "succeeded"],
    ]);
    const read = await scope(operatorA, "remote-job:read");
    expect((await jobs.listAuditEvents(read, job.id))?.at(-1)).toEqual(
      expect.objectContaining({
        actor: { role: "administrator", type: "user", userId: adminA1 },
        authorizationContext: "current-organization-membership",
        correlationId: job.correlationId,
        eventType: "resolved",
        reason,
      }),
    );
    expect(await jobs.findById(read, job.id)).toEqual(
      expect.objectContaining({ resolution: "effect-not-applied", resolutionReason: reason }),
    );
    expect(await storedResults(job.id)).toEqual([]);
  });

  it("resolves a started job only after it expires, then never delivers or starts it again", async () => {
    const job = await createJob(deviceA, { expiresInMilliseconds: 3_000 });
    expect(
      (await service.poll(credential(deviceA)))?.map((delivered) => delivered.jobId),
    ).toContain(job.id);
    const executionAttemptId = attempt();
    await expect(service.start(credential(deviceA), job.id, executionAttemptId)).resolves.toEqual({
      decision: "start",
    });
    const resolver = await scope(adminA2, "remote-job:resolve");

    // The device may still report until the job expires.
    await expect(jobs.resolve(resolver, job.id, "unverified", "Device replaced")).resolves.toEqual({
      outcome: "not-expired",
    });
    expect(await state(job.id)).toBe("execution_started");

    await waitUntilExpired([job.id]);
    const reason = "Device replaced before it reported";
    await expect(jobs.resolve(resolver, job.id, "unverified", reason)).resolves.toEqual({
      job: expect.objectContaining({
        claimedAt: expect.any(Date) as unknown,
        completedAt: null,
        expired: true,
        resolution: "unverified",
        resolvedByUserId: adminA2,
        state: "resolved",
      }) as RemoteJob,
      outcome: "changed",
    });

    // Never delivered or started again, by the same attempt or a new one.
    expect(
      (await service.poll(credential(deviceA)))?.map((delivered) => delivered.jobId),
    ).not.toContain(job.id);
    for (const startAttempt of [executionAttemptId, attempt()]) {
      await expect(service.start(credential(deviceA), job.id, startAttempt)).resolves.toEqual({
        decision: "reject",
        reason: "completed",
      });
    }

    // A report that arrives afterwards is refused and audited, and stores no result.
    await expect(
      service.reportOutcome(credential(deviceA), job.id, {
        executionAttemptId,
        outcome: "succeeded",
        result: succeededResult,
      }),
    ).resolves.toBe("conflict");
    await expect(
      service.reportOutcome(credential(deviceA), job.id, {
        executionAttemptId,
        outcome: "ambiguous",
      }),
    ).resolves.toBe("conflict");
    expect(await state(job.id)).toBe("resolved");
    expect(await storedResults(job.id)).toEqual([]);

    // So is a revocation request: it is too late.
    await expect(
      jobs.revoke(await scope(adminA1, "remote-job:revoke"), job.id, "Too late"),
    ).resolves.toEqual({ outcome: "late" });

    expect(
      (await events(job.id)).map((event) => [
        event.event_type,
        event.from_state,
        event.to_state,
        event.outcome,
        event.reason,
      ]),
    ).toEqual([
      ["created", null, "eligible", "succeeded", null],
      ["claimed", "eligible", "claimed", "succeeded", null],
      ["execution-started", "claimed", "execution_started", "succeeded", null],
      ["resolved", "execution_started", "resolved", "succeeded", reason],
      ["execution-start-refused", "resolved", "resolved", "refused", "completed"],
      ["execution-start-refused", "resolved", "resolved", "refused", "completed"],
      ["outcome-report-refused", "resolved", "resolved", "refused", "conflict"],
      ["outcome-report-refused", "resolved", "resolved", "refused", "conflict"],
      ["revocation-requested-late", "resolved", "resolved", "refused", "Too late"],
    ]);
  }, 20_000);

  it("refuses to resolve a job in any other state", async () => {
    const fixture = statesDeviceA;
    const pending = await createJob(fixture, {
      createdBy: operatorA,
      runbookId: approvalRunbookId,
    });
    const rejected = await createJob(fixture, {
      createdBy: operatorA,
      runbookId: approvalRunbookId,
    });
    await jobs.review(await scope(adminA2, "remote-job:review"), rejected.id, "reject", undefined);
    const revoked = await createJob(fixture);
    await jobs.revoke(await scope(adminA1, "remote-job:revoke"), revoked.id, undefined);
    const claimed = await createJob(fixture);
    const declined = await createJob(fixture);
    await service.poll(credential(fixture));
    await service.reportOutcome(credential(fixture), declined.id, { outcome: "declined" });
    const eligible = await createJob(fixture);
    const completed: (readonly [RemoteJob, string])[] = [];
    for (const report of [
      { outcome: "succeeded", result: succeededResult },
      { outcome: "failed", result: failedResult },
    ] as const) {
      const job = await createJob(fixture);
      const executionAttemptId = attempt();
      await service.start(credential(fixture), job.id, executionAttemptId);
      await expect(
        service.reportOutcome(credential(fixture), job.id, { executionAttemptId, ...report }),
      ).resolves.toBe("recorded");
      completed.push([job, report.outcome] as const);
    }

    const resolver = await scope(adminA1, "remote-job:resolve");
    for (const [job, expected] of [
      [pending, "pending_approval"],
      [rejected, "rejected"],
      [revoked, "revoked"],
      [claimed, "claimed"],
      [declined, "declined"],
      [eligible, "eligible"],
      ...completed,
    ] as const) {
      expect(await state(job.id)).toBe(expected);
      await expect(
        jobs.resolve(resolver, job.id, "effect-applied", "Checked on site"),
        expected,
      ).resolves.toEqual({ outcome: "conflict" });
      expect(await state(job.id)).toBe(expected);
      expect((await events(job.id)).map((event) => event.event_type)).not.toContain("resolved");
    }
    await expect(
      jobs.resolve(resolver, randomUUID(), "effect-applied", "Checked on site"),
    ).resolves.toEqual({ outcome: "not-found" });
  });

  it("checks the administrator role in the job's own organization", async () => {
    const jobA = await ambiguousJob(deviceA);
    const jobB = await ambiguousJob(deviceB);
    const mixed = await scope(mixedUser, "remote-job:resolve");

    for (const [resolver, jobId] of [
      [mixed, jobA.id],
      [await scope(adminB, "remote-job:resolve"), jobA.id],
      [await scope(adminA1, "remote-job:resolve"), jobB.id],
    ] as const) {
      await expect(
        jobs.resolve(resolver, jobId, "effect-applied", "Checked on site"),
      ).resolves.toEqual({ outcome: "not-found" });
    }
    expect(await state(jobA.id)).toBe("ambiguous");
    expect(await state(jobB.id)).toBe("ambiguous");
    expect((await events(jobA.id)).map((event) => event.event_type)).not.toContain("resolved");

    // The same person resolves in the organization they administer.
    const resolved = await jobs.resolve(mixed, jobB.id, "effect-applied", "Checked on site");
    expect(resolved).toEqual({
      job: expect.objectContaining({ resolvedByUserId: mixedUser, state: "resolved" }) as RemoteJob,
      outcome: "changed",
    });
    expect((await events(jobB.id)).at(-1)).toEqual(
      expect.objectContaining({
        actor_role: "administrator",
        actor_user_id: mixedUser,
        event_type: "resolved",
      }),
    );
    const readerA = await scope(adminA1, "remote-job:read");
    await expect(jobs.findById(readerA, jobB.id)).resolves.toBeUndefined();
    await expect(jobs.listAuditEvents(readerA, jobB.id)).resolves.toBeUndefined();
  });

  it("gives a resolution and a late device report one authoritative outcome", async () => {
    const resolver = await scope(adminA1, "remote-job:resolve");
    const raced: { readonly executionAttemptId: string; readonly job: RemoteJob }[] = [];
    for (let round = 0; round < 3; round += 1) {
      const job = await createJob(deviceA, { expiresInMilliseconds: 3_000 });
      const executionAttemptId = attempt();
      await expect(service.start(credential(deviceA), job.id, executionAttemptId)).resolves.toEqual(
        { decision: "start" },
      );
      raced.push({ executionAttemptId, job });
    }
    await waitUntilExpired(raced.map(({ job }) => job.id));

    for (const { executionAttemptId, job } of raced) {
      const [report, resolution] = await Promise.all([
        service.reportOutcome(credential(deviceA), job.id, {
          executionAttemptId,
          outcome: "succeeded",
          result: succeededResult,
        }),
        jobs.resolve(resolver, job.id, "effect-not-applied", "No sign of the effect on site"),
      ]);
      const history = (await events(job.id)).map((event) => event.event_type);
      if (report === "recorded") {
        expect(resolution).toEqual({ outcome: "conflict" });
        expect(await state(job.id)).toBe("succeeded");
        expect(await storedResults(job.id)).toEqual([{ outcome: "succeeded" }]);
        expect(history).not.toContain("resolved");
      } else {
        expect(report).toBe("conflict");
        expect(resolution.outcome).toBe("changed");
        expect(await state(job.id)).toBe("resolved");
        expect(await storedResults(job.id)).toEqual([]);
        expect(history.slice(-2)).toEqual(["resolved", "outcome-report-refused"]);
      }
    }

    // Two administrators with different declarations: exactly one is recorded.
    const contested = await ambiguousJob(deviceA);
    const decisions = await Promise.all([
      jobs.resolve(resolver, contested.id, "effect-applied", "Service restarted"),
      jobs.resolve(
        await scope(adminA2, "remote-job:resolve"),
        contested.id,
        "effect-not-applied",
        "Service not restarted",
      ),
    ]);
    expect(decisions.map((decision) => decision.outcome).sort()).toEqual(["changed", "conflict"]);
    expect(
      (await events(contested.id)).filter((event) => event.event_type === "resolved"),
    ).toHaveLength(1);
  }, 20_000);

  it("enforces resolution rules at the database boundary for every role", async () => {
    const started = await createJob(deviceA);
    await service.start(credential(deviceA), started.id, attempt());
    const ambiguous = await ambiguousJob(deviceA);
    const eligible = await createJob(statesDeviceA);

    // The owner's resolution, with some column values replaced by SQL expressions.
    const resolveAsOwner = (jobId: string, overrides: Readonly<Record<string, string>> = {}) => {
      const columns: Record<string, string> = {
        resolution: "'unverified'",
        resolution_reason: "'Owner test'",
        resolved_at: "clock_timestamp()",
        resolved_by_user_id: `'${adminA1}'::uuid`,
        state: "'resolved'",
        updated_at: "clock_timestamp()",
        ...overrides,
      };
      const assignments = Object.entries(columns)
        .map(([column, value]) => `${column} = ${value}`)
        .join(", ");
      return migratorPool.query(`UPDATE remoteops.remote_jobs SET ${assignments} WHERE id = $1`, [
        jobId,
      ]);
    };

    // Not even the owner resolves a started job before it expires, or
    // rewrites the claim or completion while resolving.
    await expect(resolveAsOwner(started.id)).rejects.toThrow("only after it expires");
    await expect(resolveAsOwner(started.id, { completed_at: "clock_timestamp()" })).rejects.toThrow(
      "keeps its delivery and execution records",
    );
    await expect(resolveAsOwner(ambiguous.id, { claimed_at: "clock_timestamp()" })).rejects.toThrow(
      "keeps its delivery and execution records",
    );
    await expect(resolveAsOwner(eligible.id)).rejects.toThrow("transition is not permitted");

    // A resolution is complete and well formed, and exists only on a resolved job.
    for (const overrides of [
      { resolution: "NULL" },
      { resolution: "'effect-maybe'" },
      { resolution_reason: "NULL" },
      { resolution_reason: "' Owner test '" },
      { resolved_by_user_id: "NULL" },
      { resolved_at: "NULL" },
    ]) {
      await expect(
        resolveAsOwner(ambiguous.id, overrides),
        JSON.stringify(overrides),
      ).rejects.toMatchObject({ code: "23514" });
    }
    await expect(
      migratorPool.query(
        `UPDATE remoteops.remote_jobs
         SET state = 'claimed', claimed_at = clock_timestamp(), resolution = 'unverified',
             updated_at = clock_timestamp()
         WHERE id = $1`,
        [eligible.id],
      ),
    ).rejects.toMatchObject({ code: "23514" });
    expect(await state(ambiguous.id)).toBe("ambiguous");
    expect(await state(eligible.id)).toBe("eligible");

    // A resolved job never changes again, through the runtime or as the owner.
    const resolved = await jobs.resolve(
      await scope(adminA1, "remote-job:resolve"),
      ambiguous.id,
      "effect-applied",
      "Checked on site",
    );
    expect(resolved.outcome).toBe("changed");
    for (const [pool, statement] of [
      [
        runtimePool,
        `UPDATE remoteops.remote_jobs
         SET resolution_reason = 'Edited', updated_at = clock_timestamp() WHERE id = $1`,
      ],
      [
        migratorPool,
        `UPDATE remoteops.remote_jobs
         SET resolution = 'effect-not-applied', updated_at = clock_timestamp() WHERE id = $1`,
      ],
      [
        migratorPool,
        `UPDATE remoteops.remote_jobs
         SET state = 'ambiguous', resolution = NULL, resolution_reason = NULL,
             resolved_by_user_id = NULL, resolved_at = NULL, updated_at = clock_timestamp()
         WHERE id = $1`,
      ],
    ] as const) {
      await expect(pool.query(statement, [ambiguous.id])).rejects.toThrow(
        "transition is not permitted",
      );
    }

    // The audit history accepts a `resolved` event only from a resolvable state.
    const recordResolvedEvent = (fromState: string) =>
      runtimePool.query(
        `INSERT INTO remoteops.remote_job_lifecycle_audit_events (
           id, organization_id, remote_job_id, actor_user_id, actor_role, event_type,
           from_state, to_state, reason, authorization_context, correlation_id, outcome
         ) VALUES ($1, $2, $3, $4, 'administrator', 'resolved', $5, 'resolved', 'Checked',
                   'current-organization-membership', $6, 'succeeded')`,
        [randomUUID(), organizationAId, eligible.id, adminA1, fromState, eligible.correlationId],
      );
    for (const fromState of ["eligible", "succeeded", "resolved"]) {
      await expect(recordResolvedEvent(fromState), fromState).rejects.toMatchObject({
        code: "23514",
      });
    }
  });
});
