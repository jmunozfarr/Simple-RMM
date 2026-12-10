import { randomBytes, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import type { Pool, PoolClient } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import type { DeviceCredentialInput } from "../../src/device-authentication/credential-context.js";
import { createRuntimePool } from "../../src/database/runtime-pool.js";
import {
  createPgTransactionRunner,
  type TransactionRunner,
} from "../../src/device-registration/transaction-runner.js";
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

const directRunbookId = "5eed0000-0000-4000-8000-00000000c001";
const approvalRunbookId = "5eed0000-0000-4000-8000-00000000c002";
// ADR-005: the synthetic runbooks' result contract and its two valid results.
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

const deviceA = device(organizationAId);
const otherDeviceA = device(organizationAId);
const reboundDeviceA = device(organizationAId);
const deviceB = device(organizationBId);
const devices = [deviceA, otherDeviceA, reboundDeviceA, deviceB];

const roots = {
  memberships: [
    { organizationId: organizationAId, role: "administrator" as const, userId: adminA1 },
    { organizationId: organizationAId, role: "administrator" as const, userId: adminA2 },
    { organizationId: organizationAId, role: "operator" as const, userId: operatorA },
    { organizationId: organizationBId, role: "administrator" as const, userId: adminB },
  ],
  organizations: [
    { displayName: "Device job organization A", id: organizationAId },
    { displayName: "Device job organization B", id: organizationBId },
  ],
  users: [
    { displayName: "Device job administrator A1", id: adminA1 },
    { displayName: "Device job administrator A2", id: adminA2 },
    { displayName: "Device job operator A", id: operatorA },
    { displayName: "Device job administrator B", id: adminB },
  ],
};

describe.sequential("device job delivery, execution start and outcomes", () => {
  const migratorPool = createMigratorPool();
  const pepper = randomBytes(32);
  const verifier = createDeviceRegistrationVerifier(pepper);
  let runtimePool: Pool;
  let jobs: RemoteJobRepository;
  let service: DeviceJobService;

  function credential(fixture: Device, secret: Buffer = fixture.secret): DeviceCredentialInput {
    return {
      credentialId: parseCanonicalUuid(fixture.credentialId),
      secret: parseHighEntropySecret(Buffer.from(secret)),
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
    options: { createdBy?: string; runbookId?: string } = {},
  ): Promise<RemoteJob> {
    const job = await jobs.create(await scope(options.createdBy ?? adminA1, "remote-job:create"), {
      assetId: fixture.assetId,
      deviceId: fixture.deviceId,
      expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
      organizationId: fixture.organizationId,
      runbookId: options.runbookId ?? directRunbookId,
      runbookVersion: 1,
    });
    if (job === undefined) {
      throw new Error("expected the remote job to be created");
    }
    return job;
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
      actor_device_id: string | null;
      actor_role: string;
      event_type: string;
      from_state: string | null;
      outcome: string;
      reason: string | null;
      to_state: string;
    }>(
      `SELECT event_type, from_state, to_state, actor_role, actor_device_id, reason, outcome
       FROM remoteops.remote_job_lifecycle_audit_events
       WHERE remote_job_id = $1
       ORDER BY occurred_at, id`,
      [jobId],
    );
    return result.rows;
  }

  async function storedResults(jobId: string) {
    const result = await migratorPool.query<{
      device_id: string;
      execution_attempt_id: string;
      outcome: string;
      payload: unknown;
      result_contract_key: string;
      result_contract_revision: number;
    }>(
      `SELECT outcome, device_id, execution_attempt_id, result_contract_key,
              result_contract_revision, payload
       FROM remoteops.remote_job_results
       WHERE remote_job_id = $1`,
      [jobId],
    );
    return result.rows;
  }

  const attempt = (): string => randomBytes(16).toString("base64url");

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
           VALUES ($1, $2, 'Device job target', true)`,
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

  it("delivers only this device's deliverable jobs and claims each once", async () => {
    const direct = await createJob(deviceA);
    const sensitive = await createJob(deviceA, { runbookId: approvalRunbookId });
    const otherDevice = await createJob(otherDeviceA);
    const otherOrganization = await jobs.create(await scope(adminB, "remote-job:create"), {
      assetId: deviceB.assetId,
      deviceId: deviceB.deviceId,
      expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
      organizationId: organizationBId,
      runbookId: directRunbookId,
      runbookVersion: 1,
    });
    if (otherOrganization === undefined) {
      throw new Error("expected the other organization's job to be created");
    }
    const expiredId = randomUUID();
    await migratorPool.query(
      `INSERT INTO remoteops.remote_jobs (
         id, organization_id, asset_id, device_id, device_asset_binding_id, runbook_id, runbook_version,
         approval_required, state, created_by_user_id, created_with_role, created_at, expires_at, correlation_id
       ) VALUES ($1, $2, $3, $4, $5, $6, 1, false, 'eligible', $7, 'administrator',
                 clock_timestamp() - interval '2 hours', clock_timestamp() - interval '1 hour', $8)`,
      [
        expiredId,
        organizationAId,
        deviceA.assetId,
        deviceA.deviceId,
        deviceA.bindingId,
        directRunbookId,
        adminA1,
        randomUUID(),
      ],
    );

    const first = await service.poll(credential(deviceA));
    expect(first?.map((job) => job.jobId)).toEqual([direct.id]);
    expect(first?.[0]).toEqual(
      expect.objectContaining({
        operationKey: "development-simulated-operation",
        operationRevision: 1,
        resultContract,
        runbookId: directRunbookId,
      }),
    );
    expect(await state(direct.id)).toBe("claimed");
    for (const id of [sensitive.id, otherDevice.id, otherOrganization.id, expiredId]) {
      expect(await state(id), id).not.toBe("claimed");
    }

    const reviewed = await jobs.review(
      await scope(adminA2, "remote-job:review"),
      sensitive.id,
      "approve",
      undefined,
    );
    expect(reviewed.outcome).toBe("changed");
    const second = await service.poll(credential(deviceA));
    expect(second?.map((job) => job.jobId)).toEqual([direct.id, sensitive.id]);
    expect((await events(direct.id)).filter((event) => event.event_type === "claimed")).toEqual([
      expect.objectContaining({
        actor_device_id: deviceA.deviceId,
        actor_role: "device",
        from_state: "eligible",
        to_state: "claimed",
      }),
    ]);
    expect(
      (await jobs.findById(await scope(operatorA, "remote-job:read"), direct.id))?.claimedAt,
    ).toBeInstanceOf(Date);

    await expect(service.poll(credential(deviceA, randomBytes(32)))).resolves.toBeUndefined();
  });

  it("allows one execution start per attempt and refuses every ineligible start", async () => {
    const job = await createJob(deviceA);
    await service.poll(credential(deviceA));
    const first = attempt();

    await expect(service.start(credential(deviceA), job.id, first)).resolves.toEqual({
      decision: "start",
    });
    await expect(service.start(credential(deviceA), job.id, first)).resolves.toEqual({
      decision: "start",
    });
    await expect(service.start(credential(deviceA), job.id, attempt())).resolves.toEqual({
      decision: "reject",
      reason: "started-by-another-attempt",
    });
    expect((await events(job.id)).map((event) => [event.event_type, event.reason])).toEqual([
      ["created", null],
      ["claimed", null],
      ["execution-started", null],
      ["execution-start-refused", "started-by-another-attempt"],
    ]);

    const revoked = await createJob(deviceA);
    await jobs.revoke(await scope(adminA1, "remote-job:revoke"), revoked.id, undefined);
    await expect(service.start(credential(deviceA), revoked.id, attempt())).resolves.toEqual({
      decision: "reject",
      reason: "revoked",
    });

    const pending = await createJob(deviceA, { runbookId: approvalRunbookId });
    await expect(service.start(credential(deviceA), pending.id, attempt())).resolves.toEqual({
      decision: "reject",
      reason: "not-deliverable",
    });
    expect(await state(pending.id)).toBe("pending_approval");

    const unpolled = await createJob(deviceA);
    await expect(service.start(credential(deviceA), unpolled.id, attempt())).resolves.toEqual({
      decision: "start",
    });

    const othersJob = await createJob(otherDeviceA);
    await expect(service.start(credential(deviceA), othersJob.id, attempt())).resolves.toEqual({
      decision: "reject",
      reason: "not-deliverable",
    });
    expect(await state(othersJob.id)).toBe("eligible");
    expect(await events(othersJob.id)).toHaveLength(1);
  });

  it("records closed outcomes once and protects terminal states", async () => {
    const job = await createJob(deviceA);
    const executionAttemptId = attempt();
    await service.start(credential(deviceA), job.id, executionAttemptId);

    await expect(
      service.reportOutcome(credential(deviceA), job.id, {
        executionAttemptId: attempt(),
        outcome: "succeeded",
        result: succeededResult,
      }),
    ).resolves.toBe("conflict");
    await expect(
      service.reportOutcome(credential(deviceA), job.id, {
        executionAttemptId,
        outcome: "succeeded",
        result: succeededResult,
      }),
    ).resolves.toBe("recorded");
    await expect(
      service.reportOutcome(credential(deviceA), job.id, {
        executionAttemptId,
        outcome: "succeeded",
        result: succeededResult,
      }),
    ).resolves.toBe("unchanged");
    await expect(
      service.reportOutcome(credential(deviceA), job.id, {
        executionAttemptId,
        outcome: "failed",
        result: failedResult,
      }),
    ).resolves.toBe("conflict");
    await expect(service.start(credential(deviceA), job.id, executionAttemptId)).resolves.toEqual({
      decision: "reject",
      reason: "completed",
    });
    expect(await state(job.id)).toBe("succeeded");

    const declined = await createJob(deviceA);
    await service.poll(credential(deviceA));
    await expect(
      service.reportOutcome(credential(deviceA), declined.id, { outcome: "declined" }),
    ).resolves.toBe("recorded");
    expect((await events(declined.id)).at(-1)).toEqual(
      expect.objectContaining({
        event_type: "declined",
        reason: "unsupported-operation",
        to_state: "declined",
      }),
    );
    await expect(service.start(credential(deviceA), declined.id, attempt())).resolves.toEqual({
      decision: "reject",
      reason: "not-deliverable",
    });

    await expect(
      service.reportOutcome(credential(otherDeviceA), job.id, {
        executionAttemptId,
        outcome: "failed",
        result: failedResult,
      }),
    ).resolves.toBe("not-found");
  });

  it("stores the structured result once with its outcome, device and attempt", async () => {
    const job = await createJob(deviceA);
    const executionAttemptId = attempt();
    await service.start(credential(deviceA), job.id, executionAttemptId);
    const report = { executionAttemptId, outcome: "succeeded", result: succeededResult } as const;

    await expect(service.reportOutcome(credential(deviceA), job.id, report)).resolves.toBe(
      "recorded",
    );
    // An identical duplicate changes nothing and writes nothing.
    await expect(service.reportOutcome(credential(deviceA), job.id, report)).resolves.toBe(
      "unchanged",
    );
    expect(await storedResults(job.id)).toEqual([
      {
        device_id: deviceA.deviceId,
        execution_attempt_id: executionAttemptId,
        outcome: "succeeded",
        payload: succeededResult.data,
        result_contract_key: resultContract.key,
        result_contract_revision: resultContract.revision,
      },
    ]);
    expect(
      (await events(job.id)).map((event) => [event.event_type, event.actor_role, event.outcome]),
    ).toEqual([
      ["created", "administrator", "succeeded"],
      ["execution-started", "device", "succeeded"],
      ["succeeded", "device", "succeeded"],
    ]);

    // The same outcome with different data is a conflict, and the first result stays.
    await expect(
      service.reportOutcome(credential(deviceA), job.id, {
        ...report,
        result: { ...succeededResult, data: { ...succeededResult.data, durationMilliseconds: 6 } },
      }),
    ).resolves.toBe("conflict");
    expect((await storedResults(job.id)).map((stored) => stored.payload)).toEqual([
      succeededResult.data,
    ]);
    expect((await events(job.id)).at(-1)).toEqual(
      expect.objectContaining({
        actor_device_id: deviceA.deviceId,
        event_type: "outcome-report-refused",
        from_state: "succeeded",
        outcome: "refused",
        reason: "conflict",
        to_state: "succeeded",
      }),
    );
  });

  it("never lets a late or conflicting report replace an established outcome", async () => {
    const ambiguous = await createJob(deviceA);
    const ambiguousAttempt = attempt();
    await service.start(credential(deviceA), ambiguous.id, ambiguousAttempt);
    await expect(
      service.reportOutcome(credential(deviceA), ambiguous.id, {
        executionAttemptId: ambiguousAttempt,
        outcome: "ambiguous",
      }),
    ).resolves.toBe("recorded");
    await expect(
      service.reportOutcome(credential(deviceA), ambiguous.id, {
        executionAttemptId: ambiguousAttempt,
        outcome: "ambiguous",
      }),
    ).resolves.toBe("unchanged");
    for (const late of [
      { outcome: "succeeded", result: succeededResult },
      { outcome: "failed", result: failedResult },
    ] as const) {
      await expect(
        service.reportOutcome(credential(deviceA), ambiguous.id, {
          executionAttemptId: ambiguousAttempt,
          ...late,
        }),
      ).resolves.toBe("conflict");
    }
    expect(await state(ambiguous.id)).toBe("ambiguous");
    expect(await storedResults(ambiguous.id)).toEqual([]);

    const declined = await createJob(deviceA);
    await service.poll(credential(deviceA));
    await service.reportOutcome(credential(deviceA), declined.id, { outcome: "declined" });
    await expect(
      service.reportOutcome(credential(deviceA), declined.id, {
        executionAttemptId: attempt(),
        outcome: "succeeded",
        result: succeededResult,
      }),
    ).resolves.toBe("conflict");
    expect(await state(declined.id)).toBe("declined");
    expect(await storedResults(declined.id)).toEqual([]);

    // A job completed without a result, as before migration 0020, gains none later.
    const resultless = await createJob(deviceA);
    const resultlessAttempt = attempt();
    await service.start(credential(deviceA), resultless.id, resultlessAttempt);
    await migratorPool.query(
      `UPDATE remoteops.remote_jobs
       SET state = 'succeeded', completed_at = clock_timestamp(), updated_at = clock_timestamp()
       WHERE id = $1`,
      [resultless.id],
    );
    await expect(
      service.reportOutcome(credential(deviceA), resultless.id, {
        executionAttemptId: resultlessAttempt,
        outcome: "succeeded",
        result: succeededResult,
      }),
    ).resolves.toBe("conflict");
    expect(await storedResults(resultless.id)).toEqual([]);

    expect(
      (await events(ambiguous.id))
        .filter((event) => event.event_type === "outcome-report-refused")
        .map((event) => [event.from_state, event.outcome, event.reason]),
    ).toEqual([
      ["ambiguous", "refused", "conflict"],
      ["ambiguous", "refused", "conflict"],
    ]);
  });

  it("records nothing for a result that does not fit the job's contract", async () => {
    const job = await createJob(deviceA);
    const executionAttemptId = attempt();
    await service.start(credential(deviceA), job.id, executionAttemptId);
    const eventsBefore = await events(job.id);

    for (const result of [
      { ...succeededResult, contract: { ...resultContract, revision: 2 } },
      { ...succeededResult, contract: { ...resultContract, key: "other-result" } },
      failedResult,
      { ...succeededResult, data: { ...succeededResult.data, note: "free text" } },
      { ...succeededResult, data: [] },
    ]) {
      await expect(
        service.reportOutcome(credential(deviceA), job.id, {
          executionAttemptId,
          outcome: "succeeded",
          result,
        }),
      ).resolves.toBe("invalid-result");
    }
    expect(await state(job.id)).toBe("execution_started");
    expect(await events(job.id)).toEqual(eventsBefore);
    expect(await storedResults(job.id)).toEqual([]);

    // The device can still close the job honestly.
    await expect(
      service.reportOutcome(credential(deviceA), job.id, {
        executionAttemptId,
        outcome: "ambiguous",
      }),
    ).resolves.toBe("recorded");
  });

  it("gives concurrent outcome reports one stored outcome and result", async () => {
    for (let round = 0; round < 3; round += 1) {
      const job = await createJob(deviceA);
      const executionAttemptId = attempt();
      await service.start(credential(deviceA), job.id, executionAttemptId);
      const answers = await Promise.all([
        service.reportOutcome(credential(deviceA), job.id, {
          executionAttemptId,
          outcome: "succeeded",
          result: succeededResult,
        }),
        service.reportOutcome(credential(deviceA), job.id, {
          executionAttemptId,
          outcome: "failed",
          result: failedResult,
        }),
      ]);
      expect([...answers].sort()).toEqual(["conflict", "recorded"]);
      const winner = answers[0] === "recorded" ? "succeeded" : "failed";
      expect(await state(job.id)).toBe(winner);
      expect((await storedResults(job.id)).map((stored) => stored.outcome)).toEqual([winner]);
    }

    const duplicated = await createJob(deviceA);
    const executionAttemptId = attempt();
    await service.start(credential(deviceA), duplicated.id, executionAttemptId);
    const report = { executionAttemptId, outcome: "succeeded", result: succeededResult } as const;
    const answers = await Promise.all([
      service.reportOutcome(credential(deviceA), duplicated.id, report),
      service.reportOutcome(credential(deviceA), duplicated.id, report),
    ]);
    expect([...answers].sort()).toEqual(["recorded", "unchanged"]);
    expect(await storedResults(duplicated.id)).toHaveLength(1);
  });

  it("lets only the job's organization read its result and audit timeline", async () => {
    const job = await createJob(deviceA, { createdBy: operatorA, runbookId: approvalRunbookId });
    await jobs.review(await scope(adminA2, "remote-job:review"), job.id, "approve", "Checked");
    await service.poll(credential(deviceA));
    const executionAttemptId = attempt();
    await service.start(credential(deviceA), job.id, executionAttemptId);
    await service.reportOutcome(credential(deviceA), job.id, {
      executionAttemptId,
      outcome: "failed",
      result: failedResult,
    });
    await service.reportOutcome(credential(deviceA), job.id, {
      executionAttemptId,
      outcome: "succeeded",
      result: succeededResult,
    });
    await jobs.revoke(await scope(adminA1, "remote-job:revoke"), job.id, "Too late");

    const device = { deviceId: deviceA.deviceId, type: "device" };
    for (const reader of [operatorA, adminA1]) {
      const readScope = await scope(reader, "remote-job:read");
      const read = await jobs.findById(readScope, job.id);
      expect(read?.result).toEqual({
        contract: resultContract,
        data: failedResult.data,
        outcome: "failed",
        recordedAt: expect.any(Date) as unknown,
      });
      // Approval context lives on the job: who reviewed it, when and why.
      expect(read).toEqual(
        expect.objectContaining({ reviewReason: "Checked", reviewedByUserId: adminA2 }),
      );

      const timeline = await jobs.listAuditEvents(readScope, job.id);
      expect(
        timeline?.map((event) => [event.eventType, event.outcome, event.actor, event.reason]),
      ).toEqual([
        ["created", "succeeded", { role: "operator", type: "user", userId: operatorA }, null],
        [
          "approved",
          "succeeded",
          { role: "administrator", type: "user", userId: adminA2 },
          "Checked",
        ],
        ["claimed", "succeeded", device, null],
        ["execution-started", "succeeded", device, null],
        ["failed", "succeeded", device, null],
        ["outcome-report-refused", "refused", device, "conflict"],
        [
          "revocation-requested-late",
          "refused",
          { role: "administrator", type: "user", userId: adminA1 },
          "Too late",
        ],
      ]);
      expect(new Set(timeline?.map((event) => event.correlationId))).toEqual(
        new Set([job.correlationId]),
      );
      for (const event of timeline ?? []) {
        expect(event.authorizationContext).toBe(
          event.actor.type === "device"
            ? "authenticated-device-credential"
            : "current-organization-membership",
        );
      }
      expect(
        (await jobs.list(readScope)).find((listed) => listed.id === job.id)?.result?.outcome,
      ).toBe("failed");
    }

    const readerB = await scope(adminB, "remote-job:read");
    await expect(jobs.findById(readerB, job.id)).resolves.toBeUndefined();
    await expect(jobs.listAuditEvents(readerB, job.id)).resolves.toBeUndefined();
    expect((await jobs.list(readerB)).map((listed) => listed.id)).not.toContain(job.id);
  });

  it("refuses results from another organization's device", async () => {
    const job = await createJob(deviceA);
    const executionAttemptId = attempt();
    await service.start(credential(deviceA), job.id, executionAttemptId);
    const eventsBefore = await events(job.id);

    await expect(
      service.reportOutcome(credential(deviceB), job.id, {
        executionAttemptId,
        outcome: "succeeded",
        result: succeededResult,
      }),
    ).resolves.toBe("not-found");
    expect(await state(job.id)).toBe("execution_started");
    expect(await events(job.id)).toEqual(eventsBefore);
    expect(await storedResults(job.id)).toEqual([]);
  });

  it("records a late revocation without rewriting the execution", async () => {
    const job = await createJob(deviceA, { createdBy: operatorA });
    await service.start(credential(deviceA), job.id, attempt());

    await expect(
      jobs.revoke(await scope(adminA2, "remote-job:revoke"), job.id, "Too late"),
    ).resolves.toEqual({ outcome: "late" });
    await expect(
      jobs.revoke(await scope(operatorA, "remote-job:revoke"), job.id, undefined),
    ).resolves.toEqual({ outcome: "late" });
    expect(await state(job.id)).toBe("execution_started");
    expect(
      (await events(job.id)).filter((event) => event.event_type === "revocation-requested-late"),
    ).toEqual([
      expect.objectContaining({
        from_state: "execution_started",
        reason: "Too late",
        to_state: "execution_started",
      }),
      expect.objectContaining({ actor_role: "operator", from_state: "execution_started" }),
    ]);
  });

  it("gives revocation and execution start one authoritative outcome", async () => {
    const revoker = await scope(adminA1, "remote-job:revoke");
    for (let round = 0; round < 3; round += 1) {
      const job = await createJob(deviceA);
      await service.poll(credential(deviceA));
      const [decision, revocation] = await Promise.all([
        service.start(credential(deviceA), job.id, attempt()),
        jobs.revoke(revoker, job.id, undefined),
      ]);
      if (decision?.decision === "start") {
        expect(revocation.outcome).toBe("late");
        expect(await state(job.id)).toBe("execution_started");
      } else {
        expect(decision).toEqual({ decision: "reject", reason: "revoked" });
        expect(revocation.outcome).toBe("changed");
        expect(await state(job.id)).toBe("revoked");
      }
    }

    const contested = await createJob(deviceA);
    const decisions = await Promise.all([
      service.start(credential(deviceA), contested.id, attempt()),
      service.start(credential(deviceA), contested.id, attempt()),
    ]);
    expect(
      decisions
        .map((decision) => (decision?.decision === "reject" ? decision.reason : "start"))
        .sort(),
    ).toEqual(["start", "started-by-another-attempt"]);
  });

  it("gives claim and revocation one authoritative outcome", async () => {
    const revoker = await scope(adminA2, "remote-job:revoke");
    for (let round = 0; round < 3; round += 1) {
      const job = await createJob(deviceA);
      const [delivered, revocation] = await Promise.all([
        service.poll(credential(deviceA)),
        jobs.revoke(revoker, job.id, undefined),
      ]);

      expect(revocation.outcome).toBe("changed");
      expect(await state(job.id)).toBe("revoked");
      const history = (await events(job.id)).map((event) => [event.event_type, event.from_state]);
      if (delivered?.some((deliveredJob) => deliveredJob.jobId === job.id)) {
        expect(history).toEqual([
          ["created", null],
          ["claimed", "eligible"],
          ["revoked", "claimed"],
        ]);
      } else {
        expect(history).toEqual([
          ["created", null],
          ["revoked", "eligible"],
        ]);
      }
    }
  });

  it("refuses work bound to a binding the device no longer has", async () => {
    const job = await createJob(reboundDeviceA);
    const newAssetId = randomUUID();
    await migratorPool.query(
      "UPDATE remoteops.device_asset_bindings SET ended_at = clock_timestamp() WHERE id = $1",
      [reboundDeviceA.bindingId],
    );
    await migratorPool.query(
      `INSERT INTO remoteops.assets (id, organization_id, display_name, is_active) VALUES ($1, $2, 'New asset', true)`,
      [newAssetId, organizationAId],
    );
    await migratorPool.query(
      `INSERT INTO remoteops.device_asset_bindings (id, organization_id, device_id, asset_id) VALUES ($1, $2, $3, $4)`,
      [randomUUID(), organizationAId, reboundDeviceA.deviceId, newAssetId],
    );

    await expect(service.poll(credential(reboundDeviceA))).resolves.toEqual([]);
    await expect(service.start(credential(reboundDeviceA), job.id, attempt())).resolves.toEqual({
      decision: "reject",
      reason: "not-deliverable",
    });
    expect(await state(job.id)).toBe("eligible");
  });

  it("refuses work whose runbook version was withdrawn", async () => {
    const client: PoolClient = await migratorPool.connect();
    try {
      await client.query("BEGIN");
      const withdrawnRunbookId = randomUUID();
      await client.query(
        "INSERT INTO remoteops.runbook_definitions (id, runbook_key) VALUES ($1, 'test-withdrawn-device-job')",
        [withdrawnRunbookId],
      );
      await client.query(
        `INSERT INTO remoteops.runbook_versions (
           runbook_id, version, schema_version, operation_key, operation_revision,
           input_contract_key, input_contract_revision, result_contract_key, result_contract_revision,
           title, summary, approval_required
         ) VALUES ($1, 1, 1, 'development-simulated-operation', 1, 'development-no-input', 1,
                   'development-simulated-result', 1, 'Withdrawn device job runbook', 'Withdrawn before delivery', false)`,
        [withdrawnRunbookId],
      );
      await client.query(
        "INSERT INTO remoteops.runbook_version_eligibility (runbook_id, version, state) VALUES ($1, 1, 'active')",
        [withdrawnRunbookId],
      );
      await client.query("SET CONSTRAINTS ALL IMMEDIATE");
      const jobId = randomUUID();
      await client.query(
        `INSERT INTO remoteops.remote_jobs (
           id, organization_id, asset_id, device_id, device_asset_binding_id, runbook_id, runbook_version,
           approval_required, state, created_by_user_id, created_with_role, expires_at, correlation_id
         ) VALUES ($1, $2, $3, $4, $5, $6, 1, false, 'eligible', $7, 'administrator',
                   CURRENT_TIMESTAMP + interval '1 hour', $8)`,
        [
          jobId,
          organizationAId,
          deviceA.assetId,
          deviceA.deviceId,
          deviceA.bindingId,
          withdrawnRunbookId,
          adminA1,
          randomUUID(),
        ],
      );
      await client.query(
        `UPDATE remoteops.runbook_version_eligibility
         SET state = 'withdrawn', withdrawal_reason = 'Withdrawn for the test'
         WHERE runbook_id = $1 AND version = 1`,
        [withdrawnRunbookId],
      );

      // Runs the service inside this rolled-back migrator transaction, so the
      // withdrawn catalogue rows never persist.
      const runInTransaction: TransactionRunner = { run: (operation) => operation(client) };
      const inTransaction = createDeviceJobService({
        transactionRunner: runInTransaction,
        verifier,
      });
      const delivered = await inTransaction.poll(credential(deviceA));
      expect(delivered?.map((job) => job.jobId)).not.toContain(jobId);
      await expect(inTransaction.start(credential(deviceA), jobId, attempt())).resolves.toEqual({
        decision: "reject",
        reason: "not-deliverable",
      });
    } finally {
      await client.query("ROLLBACK");
      client.release();
    }
  });
});
