import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import type { Pool, PoolClient } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { createApp, type ControlPlaneDependencies } from "../../src/app.js";
import { createRuntimePool } from "../../src/database/runtime-pool.js";
import { DevicePresenceRepository } from "../../src/device-presence/repository.js";
import { IncidentRepository } from "../../src/incidents/repository.js";
import {
  RemoteJobRepository,
  type CreateRemoteJobInput,
  type RemoteJob,
  type RequestRemoteJobInput,
} from "../../src/remote-jobs/repository.js";
import { RunbookCatalogRepository } from "../../src/runbooks/repository.js";
import {
  createMembershipAuthorizationPolicy,
  type AuthorizationScope,
  type MembershipAuthorizationAction,
} from "../../src/tenant-authorization/policy.js";

import { provisionFixtureRoots, removeFixtureRoots } from "./fixture-roots.js";
import { removeRemoteJobRows } from "./remote-job-cleanup.js";
import { createMigratorPool } from "./support.js";

// Synthetic catalogue entries shared with the development seed (ADR-005).
const directRunbookId = "5eed0000-0000-4000-8000-00000000c001";
const approvalRunbookId = "5eed0000-0000-4000-8000-00000000c002";
const repositoryRoot = resolve(import.meta.dirname, "../../../..");

interface Target {
  readonly assetId: string;
  readonly bindingId: string;
  readonly deviceId: string;
}

function target(): Target {
  return { assetId: randomUUID(), bindingId: randomUUID(), deviceId: randomUUID() };
}

const organizationAId = randomUUID();
const organizationBId = randomUUID();
const adminA1 = randomUUID();
const adminA2 = randomUUID();
const operatorA = randomUUID();
const formerOperatorA = randomUUID();
const adminB = randomUUID();
const targetA = target();
const targetA2 = target();
const endedA = target();
const targetB = target();
const siteAId = randomUUID();

const roots = {
  memberships: [
    { organizationId: organizationAId, role: "administrator" as const, userId: adminA1 },
    { organizationId: organizationAId, role: "administrator" as const, userId: adminA2 },
    { organizationId: organizationAId, role: "operator" as const, userId: operatorA },
    { organizationId: organizationAId, role: "operator" as const, userId: formerOperatorA },
    { organizationId: organizationBId, role: "administrator" as const, userId: adminB },
  ],
  organizations: [
    { displayName: "Remote job organization A", id: organizationAId },
    { displayName: "Remote job organization B", id: organizationBId },
  ],
  users: [
    { displayName: "Remote job administrator A1", id: adminA1 },
    { displayName: "Remote job administrator A2", id: adminA2 },
    { displayName: "Remote job operator A", id: operatorA },
    { displayName: "Remote job former operator A", id: formerOperatorA },
    { displayName: "Remote job administrator B", id: adminB },
  ],
};

describe.sequential("remote jobs with runtime-role SQL", () => {
  const migratorPool = createMigratorPool();
  let runtimePool: Pool;
  let jobs: RemoteJobRepository;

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

  function input(overrides: Partial<CreateRemoteJobInput> = {}): CreateRemoteJobInput {
    return {
      assetId: targetA.assetId,
      deviceId: targetA.deviceId,
      expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
      organizationId: organizationAId,
      runbookId: approvalRunbookId,
      runbookVersion: 1,
      ...overrides,
    };
  }

  async function create(userId: string, overrides: Partial<CreateRemoteJobInput> = {}) {
    const job = await jobs.create(await scope(userId, "remote-job:create"), input(overrides));
    if (job === undefined) {
      throw new Error("expected the remote job to be created");
    }
    return job;
  }

  // What a device's form asks for (ADR-008).
  function requested(overrides: Partial<RequestRemoteJobInput> = {}): RequestRemoteJobInput {
    return {
      assetId: targetA.assetId,
      deviceId: targetA.deviceId,
      lifetimeHours: 4,
      organizationId: organizationAId,
      runbookId: approvalRunbookId,
      runbookVersion: 1,
      ...overrides,
    };
  }

  async function auditEvents(job: RemoteJob) {
    const result = await runtimePool.query<{
      actor_role: string;
      actor_user_id: string;
      correlation_id: string;
      event_type: string;
      from_state: string | null;
      reason: string | null;
      to_state: string;
    }>(
      `SELECT event_type, from_state, to_state, actor_user_id, actor_role, reason, correlation_id
       FROM remoteops.remote_job_lifecycle_audit_events
       WHERE organization_id = $1 AND remote_job_id = $2
       ORDER BY occurred_at, id`,
      [job.organizationId, job.id],
    );
    return result.rows;
  }

  // The application with the real repositories and policy, signed in as one user.
  function dashboardApp(userId: string) {
    return createApp({
      assetRepository: {} as ControlPlaneDependencies["assetRepository"],
      authorizationPolicy: createMembershipAuthorizationPolicy(runtimePool),
      credentialRecoveryAuthorizationService:
        {} as ControlPlaneDependencies["credentialRecoveryAuthorizationService"],
      credentialRevocationService: {} as ControlPlaneDependencies["credentialRevocationService"],
      devicePresenceRepository: new DevicePresenceRepository(runtimePool),
      incidentRepository: new IncidentRepository(runtimePool),
      registrationMaterialIssuanceService:
        {} as ControlPlaneDependencies["registrationMaterialIssuanceService"],
      remoteJobRepository: jobs,
      runbookRepository: new RunbookCatalogRepository(runtimePool),
      siteRepository: {} as ControlPlaneDependencies["siteRepository"],
      trustedPrincipalResolver: () => userId,
    });
  }

  async function rowCounts(): Promise<string> {
    const result = await migratorPool.query<{ counts: string }>(
      `SELECT (SELECT count(*) FROM remoteops.remote_jobs WHERE organization_id = ANY($1::uuid[]))::text
              || '/' ||
              (SELECT count(*) FROM remoteops.remote_job_lifecycle_audit_events
               WHERE organization_id = ANY($1::uuid[]))::text AS counts`,
      [[organizationAId, organizationBId]],
    );
    return result.rows[0]?.counts ?? "";
  }

  beforeAll(async () => {
    await provisionFixtureRoots(roots);
    // The synthetic runbooks are immutable catalogue rows, so they are ensured
    // idempotently from the same file the development seed applies.
    await migratorPool.query(
      readFileSync(resolve(repositoryRoot, "database/development-runbooks.sql"), "utf8"),
    );
    const client = await migratorPool.connect();
    try {
      await client.query(
        "INSERT INTO remoteops.sites (id, organization_id, display_name) VALUES ($1, $2, 'Remote job site A')",
        [siteAId, organizationAId],
      );
      for (const [organizationId, fixture, ended, name, siteId] of [
        [organizationAId, targetA, false, "Remote job target A", siteAId],
        [organizationAId, targetA2, false, "Remote job target A2", null],
        [organizationAId, endedA, true, "Remote job ended target A", null],
        [organizationBId, targetB, false, "Remote job target B", null],
      ] as const) {
        await client.query(
          `INSERT INTO remoteops.assets (id, organization_id, display_name, site_id, is_active)
           VALUES ($1, $2, $3, $4, true)`,
          [fixture.assetId, organizationId, name, siteId],
        );
        await client.query(
          "INSERT INTO remoteops.devices (id, organization_id, state) VALUES ($1, $2, 'active')",
          [fixture.deviceId, organizationId],
        );
        await client.query(
          `INSERT INTO remoteops.device_asset_bindings (id, organization_id, device_id, asset_id, activated_at, ended_at)
           VALUES ($1, $2, $3, $4, clock_timestamp() - interval '1 day',
                   CASE WHEN $5 THEN clock_timestamp() ELSE NULL END)`,
          [fixture.bindingId, organizationId, fixture.deviceId, fixture.assetId, ended],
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
      "DELETE FROM remoteops.sites WHERE organization_id = ANY($1::uuid[])",
    ]) {
      await migratorPool.query(statement, [organizationIds]);
    }
    await migratorPool.end();
    await removeFixtureRoots(roots);
  });

  it("creates jobs only for an exact active binding and leaves nothing behind otherwise", async () => {
    const direct = await create(adminA1, { runbookId: directRunbookId });
    expect(direct).toEqual(
      expect.objectContaining({
        approvalRequired: false,
        createdByUserId: adminA1,
        createdWithRole: "administrator",
        deviceAssetBindingId: targetA.bindingId,
        expired: false,
        state: "eligible",
      }),
    );
    const sensitive = await create(operatorA);
    expect(sensitive).toEqual(
      expect.objectContaining({
        approvalRequired: true,
        createdWithRole: "operator",
        state: "pending_approval",
      }),
    );
    expect(await auditEvents(sensitive)).toEqual([
      {
        actor_role: "operator",
        actor_user_id: operatorA,
        correlation_id: sensitive.correlationId,
        event_type: "created",
        from_state: null,
        reason: null,
        to_state: "pending_approval",
      },
    ]);

    const before = await rowCounts();
    const adminScope = await scope(adminA1, "remote-job:create");
    for (const [label, overrides] of [
      ["cross-tenant asset and device", { assetId: targetB.assetId, deviceId: targetB.deviceId }],
      ["cross-tenant device", { deviceId: targetB.deviceId }],
      ["device bound to a different asset", { assetId: targetA2.assetId }],
      ["ended binding", { assetId: endedA.assetId, deviceId: endedA.deviceId }],
      ["unpublished runbook version", { runbookVersion: 2 }],
      ["unknown runbook", { runbookId: randomUUID() }],
      ["expiry in the past", { expiresAt: new Date(Date.now() - 60_000).toISOString() }],
      [
        "expiry beyond 24 hours",
        { expiresAt: new Date(Date.now() + 25 * 3_600_000).toISOString() },
      ],
      [
        "organization without membership",
        { organizationId: organizationBId, assetId: targetB.assetId, deviceId: targetB.deviceId },
      ],
    ] as const) {
      await expect(jobs.create(adminScope, input(overrides)), label).resolves.toBeUndefined();
    }
    expect(await rowCounts()).toBe(before);
  });

  it("requires an administrator other than the creator to review", async () => {
    const job = await create(adminA1);
    const reviewer = await scope(adminA2, "remote-job:review");

    await expect(
      jobs.review(await scope(adminA1, "remote-job:review"), job.id, "approve", undefined),
    ).resolves.toEqual({
      outcome: "forbidden",
    });
    await expect(
      jobs.review(await scope(adminB, "remote-job:review"), job.id, "approve", undefined),
    ).resolves.toEqual({
      outcome: "not-found",
    });
    await expect(
      createMembershipAuthorizationPolicy(runtimePool).authorize(
        { kind: "operator", userId: operatorA },
        "remote-job:review",
      ),
    ).resolves.toBeUndefined();

    const approved = await jobs.review(reviewer, job.id, "approve", "Maintenance window agreed");
    expect(approved).toEqual({
      job: expect.objectContaining({
        reviewReason: "Maintenance window agreed",
        reviewedByUserId: adminA2,
        state: "eligible",
      }) as RemoteJob,
      outcome: "changed",
    });
    await expect(jobs.review(reviewer, job.id, "approve", undefined)).resolves.toEqual({
      outcome: "conflict",
    });
    await expect(jobs.review(reviewer, job.id, "reject", undefined)).resolves.toEqual({
      outcome: "conflict",
    });
    expect(
      (await auditEvents(job)).map((event) => [event.event_type, event.actor_user_id]),
    ).toEqual([
      ["created", adminA1],
      ["approved", adminA2],
    ]);

    const rejectedJob = await create(operatorA);
    const rejected = await jobs.review(reviewer, rejectedJob.id, "reject", "Not needed");
    expect(rejected.outcome).toBe("changed");
    await expect(
      jobs.revoke(await scope(adminA1, "remote-job:revoke"), rejectedJob.id, undefined),
    ).resolves.toEqual({
      outcome: "conflict",
    });
    expect((await auditEvents(rejectedJob)).at(-1)).toEqual(
      expect.objectContaining({
        event_type: "rejected",
        reason: "Not needed",
        to_state: "rejected",
      }),
    );
  });

  it("refuses to review an expired job but still lets its creator revoke it", async () => {
    const expiredId = randomUUID();
    await migratorPool.query(
      `INSERT INTO remoteops.remote_jobs (
         id, organization_id, asset_id, device_id, device_asset_binding_id, runbook_id, runbook_version,
         approval_required, state, created_by_user_id, created_with_role, created_at, expires_at, correlation_id
       ) VALUES ($1, $2, $3, $4, $5, $6, 1, true, 'pending_approval', $7, 'operator',
                 clock_timestamp() - interval '2 hours', clock_timestamp() - interval '1 hour', $8)`,
      [
        expiredId,
        organizationAId,
        targetA.assetId,
        targetA.deviceId,
        targetA.bindingId,
        approvalRunbookId,
        operatorA,
        randomUUID(),
      ],
    );

    const reader = await scope(adminA2, "remote-job:read");
    expect(await jobs.findById(reader, expiredId)).toEqual(
      expect.objectContaining({ expired: true, state: "pending_approval" }),
    );
    await expect(
      jobs.review(await scope(adminA2, "remote-job:review"), expiredId, "approve", undefined),
    ).resolves.toEqual({
      outcome: "conflict",
    });
    const revoked = await jobs.revoke(
      await scope(operatorA, "remote-job:revoke"),
      expiredId,
      undefined,
    );
    expect(revoked.outcome).toBe("changed");
  });

  it("lets operators revoke only their own jobs while they hold the membership, once", async () => {
    const own = await create(operatorA, { runbookId: directRunbookId });
    const others = await create(adminA1, { runbookId: directRunbookId });
    const operatorScope = await scope(operatorA, "remote-job:revoke");

    await expect(jobs.revoke(operatorScope, others.id, undefined)).resolves.toEqual({
      outcome: "forbidden",
    });
    const first = await jobs.revoke(operatorScope, own.id, "Raised by mistake");
    expect(first).toEqual({
      job: expect.objectContaining({
        revocationReason: "Raised by mistake",
        revokedByUserId: operatorA,
        state: "revoked",
      }) as RemoteJob,
      outcome: "changed",
    });
    expect((await jobs.revoke(operatorScope, own.id, undefined)).outcome).toBe("unchanged");
    expect((await auditEvents(own)).filter((event) => event.event_type === "revoked")).toEqual([
      expect.objectContaining({
        actor_role: "operator",
        from_state: "eligible",
        to_state: "revoked",
      }),
    ]);

    const administrator = await jobs.revoke(
      await scope(adminA1, "remote-job:revoke"),
      others.id,
      undefined,
    );
    expect(administrator.outcome).toBe("changed");

    // Authority is checked at revocation time: a scope obtained before the
    // membership was removed no longer finds the job.
    const formerJob = await create(formerOperatorA);
    const staleScope: AuthorizationScope = await scope(formerOperatorA, "remote-job:revoke");
    await migratorPool.query(
      "DELETE FROM remoteops.organization_memberships WHERE organization_id = $1 AND user_id = $2",
      [organizationAId, formerOperatorA],
    );
    await expect(jobs.revoke(staleScope, formerJob.id, undefined)).resolves.toEqual({
      outcome: "not-found",
    });
    // Nor does a form's post, even one that repeats the job's own request.
    for (const requestId of [formerJob.id, randomUUID()]) {
      await expect(jobs.createOnce(staleScope, requested(), requestId)).resolves.toEqual({
        outcome: "not-found",
      });
    }
    expect(
      (await jobs.findById(await scope(adminA1, "remote-job:read"), formerJob.id))?.state,
    ).toBe("pending_approval");
  });

  it("gives competing transitions one authoritative outcome", async () => {
    const reviewerA = await scope(adminA1, "remote-job:review");
    const reviewerB = await scope(adminA2, "remote-job:review");

    const contested = await create(operatorA);
    const decisions = await Promise.all([
      jobs.review(reviewerA, contested.id, "approve", undefined),
      jobs.review(reviewerB, contested.id, "reject", undefined),
    ]);
    expect(decisions.map((decision) => decision.outcome).sort()).toEqual(["changed", "conflict"]);
    expect(
      (await auditEvents(contested)).filter((event) => event.event_type !== "created"),
    ).toHaveLength(1);

    const revokedTwice = await create(operatorA);
    const revokers = [
      await scope(adminA1, "remote-job:revoke"),
      await scope(adminA2, "remote-job:revoke"),
    ];
    const revocations = await Promise.all([
      ...revokers.map((revoker) => jobs.revoke(revoker, revokedTwice.id, undefined)),
      ...revokers.map((revoker) => jobs.revoke(revoker, revokedTwice.id, undefined)),
    ]);
    expect(revocations.map((revocation) => revocation.outcome).sort()).toEqual([
      "changed",
      "unchanged",
      "unchanged",
      "unchanged",
    ]);
    expect(
      (await auditEvents(revokedTwice)).filter((event) => event.event_type === "revoked"),
    ).toHaveLength(1);

    const raced = await create(operatorA);
    const [approval, revocation] = await Promise.all([
      jobs.review(reviewerA, raced.id, "approve", undefined),
      jobs.revoke(revokers[1] as AuthorizationScope, raced.id, undefined),
    ]);
    expect(revocation.outcome).toBe("changed");
    const events = (await auditEvents(raced)).map((event) => [event.event_type, event.from_state]);
    expect(events).toEqual(
      approval.outcome === "changed"
        ? [
            ["created", null],
            ["approved", "pending_approval"],
            ["revoked", "eligible"],
          ]
        : [
            ["created", null],
            ["revoked", "pending_approval"],
          ],
    );
  });

  it("keeps the target, runbook and creation context immutable and undeletable at runtime", async () => {
    const job = await create(operatorA);
    await expect(
      runtimePool.query("UPDATE remoteops.remote_jobs SET asset_id = $1 WHERE id = $2", [
        targetA2.assetId,
        job.id,
      ]),
    ).rejects.toMatchObject({ code: "42501" });
    await expect(
      runtimePool.query("DELETE FROM remoteops.remote_jobs WHERE id = $1", [job.id]),
    ).rejects.toMatchObject({
      code: "42501",
    });
    await expect(
      runtimePool.query(
        "DELETE FROM remoteops.remote_job_lifecycle_audit_events WHERE remote_job_id = $1",
        [job.id],
      ),
    ).rejects.toMatchObject({ code: "42501" });
    await expect(
      migratorPool.query(
        "UPDATE remoteops.remote_jobs SET expires_at = expires_at + interval '1 hour' WHERE id = $1",
        [job.id],
      ),
    ).rejects.toThrow("immutable");
    await expect(
      migratorPool.query(
        `UPDATE remoteops.remote_jobs
         SET state = 'eligible', reviewed_by_user_id = created_by_user_id, reviewed_at = clock_timestamp(),
             updated_at = clock_timestamp()
         WHERE id = $1`,
        [job.id],
      ),
    ).rejects.toMatchObject({ code: "23514" });

    const revoked = await jobs.revoke(await scope(adminA1, "remote-job:revoke"), job.id, undefined);
    expect(revoked.outcome).toBe("changed");
    await expect(
      migratorPool.query(
        `UPDATE remoteops.remote_jobs
         SET state = 'eligible', revoked_by_user_id = NULL, revoked_at = NULL, updated_at = clock_timestamp()
         WHERE id = $1`,
        [job.id],
      ),
    ).rejects.toThrow("transition is not permitted");
  });

  it("isolates organizations", async () => {
    const jobA = await create(adminA1, { runbookId: directRunbookId });
    const jobB = await create(adminB, {
      assetId: targetB.assetId,
      deviceId: targetB.deviceId,
      organizationId: organizationBId,
      runbookId: directRunbookId,
    });

    const readerB = await scope(adminB, "remote-job:read");
    expect(jobA.result).toBeNull();
    expect(await jobs.findById(readerB, jobA.id)).toBeUndefined();
    await expect(jobs.listAuditEvents(readerB, jobA.id)).resolves.toBeUndefined();
    await expect(
      jobs.listAuditEvents(await scope(adminA1, "remote-job:read"), jobB.id),
    ).resolves.toBeUndefined();
    expect(
      (await jobs.listAuditEvents(await scope(adminA1, "remote-job:read"), jobA.id))?.map(
        (event) => [event.eventType, event.correlationId],
      ),
    ).toEqual([["created", jobA.correlationId]]);
    expect((await jobs.list(readerB)).map((job) => job.organizationId)).not.toContain(
      organizationAId,
    );
    expect(
      (await jobs.list(await scope(adminA1, "remote-job:read"))).map((job) => job.id),
    ).not.toContain(jobB.id);
    await expect(
      jobs.revoke(await scope(adminB, "remote-job:revoke"), jobA.id, undefined),
    ).resolves.toEqual({
      outcome: "not-found",
    });
  });

  it("reads the console's names only through the caller's jobs and memberships", async () => {
    const jobA = await create(operatorA);
    const approved = await jobs.review(
      await scope(adminA1, "remote-job:review"),
      jobA.id,
      "approve",
      "Checked",
    );
    expect(approved.outcome).toBe("changed");
    const jobB = await create(adminB, {
      assetId: targetB.assetId,
      deviceId: targetB.deviceId,
      organizationId: organizationBId,
      runbookId: directRunbookId,
    });
    const readerA = await scope(adminA1, "remote-job:read");
    const readerB = await scope(adminB, "remote-job:read");

    // The same jobs as the JSON list, in the same order, with their names.
    const listedA = await jobs.listWithNames(readerA);
    expect(listedA.map(({ job }) => job.id)).toEqual(
      (await jobs.list(readerA)).map((job) => job.id),
    );
    expect(listedA.find(({ job }) => job.id === jobA.id)?.names).toEqual({
      asset: "Remote job target A",
      createdBy: "Remote job operator A",
      devicePage: true,
      organization: "Remote job organization A",
      resolvedBy: null,
      reviewedBy: "Remote job administrator A1",
      revokedBy: null,
      runbookTitle: "Restart service (development)",
      site: "Remote job site A",
    });
    expect(listedA.map(({ job }) => job.id)).not.toContain(jobB.id);
    const namesSeenByB = JSON.stringify(await jobs.listWithNames(readerB));
    expect(namesSeenByB).toContain("Remote job target B");
    for (const hidden of [
      "organization A",
      "target A",
      "site A",
      "operator A",
      "administrator A1",
    ]) {
      expect(namesSeenByB, hidden).not.toContain(`Remote job ${hidden}`);
    }

    // Another organization's job: no names, no history and no actors' names.
    expect(await jobs.findWithViewerRole(readerB, jobA.id)).toBeUndefined();
    await expect(jobs.listAuditEventsWithActorNames(readerB, jobA.id)).resolves.toBeUndefined();
    expect((await jobs.findWithViewerRole(readerA, jobA.id))?.names.site).toBe("Remote job site A");
    expect(
      (await jobs.listAuditEventsWithActorNames(readerA, jobA.id))?.map(({ actorName, event }) => [
        event.eventType,
        actorName,
      ]),
    ).toEqual([
      ["created", "Remote job operator A"],
      ["approved", "Remote job administrator A1"],
    ]);
    expect((await jobs.findWithViewerRole(readerB, jobB.id))?.names.site).toBeNull();

    // The organization filter offers only the caller's own organizations.
    await expect(jobs.listViewerOrganizations(readerA)).resolves.toEqual([
      { id: organizationAId, name: "Remote job organization A" },
    ]);
    await expect(jobs.listViewerOrganizations(readerB)).resolves.toEqual([
      { id: organizationBId, name: "Remote job organization B" },
    ]);
  });

  it("lists a device's recent jobs, newest first, only within the caller's organizations", async () => {
    const older = await create(operatorA, { runbookId: directRunbookId });
    const newer = await create(operatorA);
    const elsewhere = await create(operatorA, {
      assetId: targetA2.assetId,
      deviceId: targetA2.deviceId,
      runbookId: directRunbookId,
    });
    const jobB = await create(adminB, {
      assetId: targetB.assetId,
      deviceId: targetB.deviceId,
      organizationId: organizationBId,
      runbookId: directRunbookId,
    });
    const readerA = await scope(adminA1, "remote-job:read");
    const readerB = await scope(adminB, "remote-job:read");

    // Only this device's jobs, newest first, with their names, up to the limit.
    const recentA = await jobs.listRecentForDevice(readerA, targetA.deviceId, 2);
    expect(recentA.map(({ job }) => job.id)).toEqual([newer.id, older.id]);
    expect(recentA[0]?.names).toMatchObject({
      asset: "Remote job target A",
      devicePage: true,
      runbookTitle: "Restart service (development)",
    });
    const everyA = await jobs.listRecentForDevice(readerA, targetA.deviceId, 1_000);
    expect(everyA.every(({ job }) => job.deviceId === targetA.deviceId)).toBe(true);
    expect(everyA.map(({ job }) => job.id)).not.toContain(elsewhere.id);
    // Neither organization reads the other's.
    await expect(jobs.listRecentForDevice(readerB, targetA.deviceId, 5)).resolves.toEqual([]);
    await expect(jobs.listRecentForDevice(readerA, targetB.deviceId, 5)).resolves.toEqual([]);
    expect(
      (await jobs.listRecentForDevice(readerB, targetB.deviceId, 5)).map(({ job }) => job.id),
    ).toContain(jobB.id);

    // A device whose binding has ended has no page, so its jobs do not link to it.
    const unbound = target();
    await migratorPool.query(
      `INSERT INTO remoteops.assets (id, organization_id, display_name, is_active)
       VALUES ($1, $2, 'Remote job unbound target A', true)`,
      [unbound.assetId, organizationAId],
    );
    await migratorPool.query(
      "INSERT INTO remoteops.devices (id, organization_id, state) VALUES ($1, $2, 'active')",
      [unbound.deviceId, organizationAId],
    );
    await migratorPool.query(
      `INSERT INTO remoteops.device_asset_bindings (id, organization_id, device_id, asset_id, activated_at)
       VALUES ($1, $2, $3, $4, clock_timestamp() - interval '1 day')`,
      [unbound.bindingId, organizationAId, unbound.deviceId, unbound.assetId],
    );
    const unboundJob = await create(operatorA, {
      assetId: unbound.assetId,
      deviceId: unbound.deviceId,
      runbookId: directRunbookId,
    });
    expect((await jobs.findWithViewerRole(readerA, unboundJob.id))?.names.devicePage).toBe(true);
    const ended = await migratorPool.query(
      "UPDATE remoteops.device_asset_bindings SET ended_at = clock_timestamp() WHERE id = $1",
      [unbound.bindingId],
    );
    expect(ended.rowCount).toBe(1);
    expect((await jobs.findWithViewerRole(readerA, unboundJob.id))?.names.devicePage).toBe(false);
  });

  it("serves the dashboard pages only from the caller's organizations", async () => {
    const jobA = await create(adminA1, { runbookId: directRunbookId });
    const jobB = await create(adminB, {
      assetId: targetB.assetId,
      deviceId: targetB.deviceId,
      organizationId: organizationBId,
      runbookId: directRunbookId,
    });

    const appA = dashboardApp(adminA1);
    const appB = dashboardApp(adminB);
    try {
      const collectionB = await appB.inject({ method: "GET", url: "/dashboard/remote-jobs" });
      expect(collectionB.statusCode).toBe(200);
      expect(collectionB.body).toContain(jobB.id);
      expect(collectionB.body).not.toContain(jobA.id);
      expect(collectionB.body).not.toContain(organizationAId);

      const directB = await appB.inject({
        method: "GET",
        url: `/dashboard/remote-jobs/${jobB.id}`,
      });
      expect(directB.statusCode).toBe(200);
      expect(directB.body).toContain(jobB.correlationId);
      expect(directB.body).toContain("Remote job administrator B");
      expect(directB.body).not.toContain("Remote job organization A");
      // The job's device links to its page.
      expect(directB.body).toContain(
        `<a href="/dashboard/devices/${targetB.deviceId}">Remote job target B</a>`,
      );

      // Narrowing to another organization answers 404 and names nothing of it.
      const filterA = await appB.inject({
        method: "GET",
        url: `/dashboard/remote-jobs?organization=${organizationAId}`,
      });
      expect(filterA.statusCode).toBe(404);
      expect(filterA.body).not.toContain("Remote job organization A");
      expect(filterA.body).not.toContain(jobA.id);

      // Another organization's job answers 404 and discloses nothing of it.
      const hiddenA = await appB.inject({
        method: "GET",
        url: `/dashboard/remote-jobs/${jobA.id}`,
      });
      expect(hiddenA.statusCode).toBe(404);
      expect(hiddenA.body).not.toContain(jobA.correlationId);
      expect(hiddenA.body).not.toContain(organizationAId);

      const collectionA = await appA.inject({ method: "GET", url: "/dashboard/remote-jobs" });
      expect(collectionA.statusCode).toBe(200);
      expect(collectionA.body).toContain(jobA.id);
      expect(collectionA.body).not.toContain(jobB.id);
      expect(collectionA.body).not.toContain(organizationBId);
      expect(collectionA.body).not.toContain("Remote job organization B");
      expect(collectionA.body).not.toContain("Remote job target B");
      const hiddenB = await appA.inject({
        method: "GET",
        url: `/dashboard/remote-jobs/${jobB.id}`,
      });
      expect(hiddenB.statusCode).toBe(404);
      expect(hiddenB.body).not.toContain(jobB.correlationId);
    } finally {
      await Promise.all([appA.close(), appB.close()]);
    }
  });

  it("takes dashboard form actions only within the caller's organizations", async () => {
    const pending = await create(operatorA);
    const toRevoke = await create(operatorA);
    const eventsBefore = await auditEvents(pending);
    const postForm = (app: ReturnType<typeof dashboardApp>, url: string, payload: string) =>
      app.inject({
        headers: { "content-type": "application/x-www-form-urlencoded" },
        method: "POST",
        payload,
        url,
      });

    const appA1 = dashboardApp(adminA1);
    const appA2 = dashboardApp(adminA2);
    const appB = dashboardApp(adminB);
    const appOperator = dashboardApp(operatorA);
    try {
      // Another organization's administrator: 404, and nothing changes.
      for (const action of ["approve", "reject", "revoke", "resolve"]) {
        const refused = await postForm(
          appB,
          `/dashboard/remote-jobs/${pending.id}/${action}`,
          action === "resolve" ? "resolution=unverified&reason=Elsewhere" : "reason=Elsewhere",
        );
        expect(refused.statusCode, action).toBe(404);
        expect(refused.body).not.toContain(pending.correlationId);
        expect(refused.body).not.toContain(`/dashboard/remote-jobs/${pending.id}`);
      }
      expect(await auditEvents(pending)).toEqual(eventsBefore);
      expect(
        (await jobs.findById(await scope(adminA1, "remote-job:read"), pending.id))?.state,
      ).toBe("pending_approval");

      // The page offers what each viewer may do: review to another
      // administrator, revocation only to the operator who created the job.
      const jobPage = `/dashboard/remote-jobs/${pending.id}`;
      const administratorPage = await appA1.inject({ method: "GET", url: jobPage });
      expect(administratorPage.body).toContain(`action="${jobPage}/approve"`);
      expect(administratorPage.body).toContain(`action="${jobPage}/revoke"`);
      const operatorPage = await appOperator.inject({ method: "GET", url: jobPage });
      expect(operatorPage.body).not.toContain(`action="${jobPage}/approve"`);
      expect(operatorPage.body).toContain(`action="${jobPage}/revoke"`);

      const approved = await postForm(
        appA1,
        `${jobPage}/approve`,
        "reason=Checked+from+the+dashboard",
      );
      expect(approved.statusCode).toBe(303);
      expect(approved.headers.location).toBe(jobPage);
      expect((await auditEvents(pending)).at(-1)).toEqual(
        expect.objectContaining({
          actor_role: "administrator",
          actor_user_id: adminA1,
          event_type: "approved",
          from_state: "pending_approval",
          reason: "Checked from the dashboard",
          to_state: "eligible",
        }),
      );

      // A second review finds the job no longer pending.
      const late = await postForm(appA2, `${jobPage}/reject`, "reason=");
      expect(late.statusCode).toBe(409);
      expect(late.body).toContain("not waiting for approval");

      const revoked = await postForm(
        appOperator,
        `/dashboard/remote-jobs/${toRevoke.id}/revoke`,
        "reason=",
      );
      expect(revoked.statusCode).toBe(303);
      expect((await auditEvents(toRevoke)).at(-1)).toEqual(
        expect.objectContaining({
          actor_role: "operator",
          actor_user_id: operatorA,
          event_type: "revoked",
          from_state: "pending_approval",
          reason: null,
          to_state: "revoked",
        }),
      );
    } finally {
      await Promise.all([appA1.close(), appA2.close(), appB.close(), appOperator.close()]);
    }
  });

  it("creates a form's job at most once, with its expiry on the database clock", async () => {
    const creator = await scope(operatorA, "remote-job:create");
    const jobB = await create(adminB, {
      assetId: targetB.assetId,
      deviceId: targetB.deviceId,
      organizationId: organizationBId,
      runbookId: directRunbookId,
    });

    // Every lifetime is exact, the longest included: the same clock sets the
    // creation and the expiry.
    const created = new Map<string, RemoteJob>();
    for (const [lifetimeHours, runbookId, state] of [
      [1, directRunbookId, "eligible"],
      [4, approvalRunbookId, "pending_approval"],
      [8, directRunbookId, "eligible"],
      [24, approvalRunbookId, "pending_approval"],
    ] as const) {
      const requestId = randomUUID();
      const creation = await jobs.createOnce(
        creator,
        requested({ lifetimeHours, runbookId }),
        requestId,
      );
      if (creation.outcome !== "created") {
        throw new Error(`expected a new job, not ${creation.outcome}`);
      }
      const { job } = creation;
      expect(job).toMatchObject({
        approvalRequired: state === "pending_approval",
        assetId: targetA.assetId,
        createdByUserId: operatorA,
        createdWithRole: "operator",
        deviceAssetBindingId: targetA.bindingId,
        deviceId: targetA.deviceId,
        expired: false,
        id: requestId,
        organizationId: organizationAId,
        runbookId,
        runbookVersion: 1,
        state,
      });
      expect(job.expiresAt.getTime() - job.createdAt.getTime()).toBe(lifetimeHours * 3_600_000);
      expect(await auditEvents(job)).toEqual([
        {
          actor_role: "operator",
          actor_user_id: operatorA,
          correlation_id: job.correlationId,
          event_type: "created",
          from_state: null,
          reason: null,
          to_state: state,
        },
      ]);
      created.set(requestId, job);
    }

    // The same request again finds its job and writes nothing, whatever expiry
    // it carries: the job keeps the one that its first post set.
    const before = await rowCounts();
    for (const [requestId, job] of created) {
      for (const lifetimeHours of [1, 24] as const) {
        await expect(
          jobs.createOnce(
            creator,
            requested({ lifetimeHours, runbookId: job.runbookId }),
            requestId,
          ),
        ).resolves.toEqual({ job, outcome: "repeated" });
      }
    }

    // Any other request with a job's identifier finds the form used, without
    // the job: also another member's, and one with another organization's job.
    const [usedId] = [...created.keys()];
    if (usedId === undefined) {
      throw new Error("expected a used request identifier");
    }
    const administrator = await scope(adminA1, "remote-job:create");
    const usedRunbook = { runbookId: directRunbookId };
    for (const [label, caller, overrides, requestId] of [
      ["another runbook", creator, {}, usedId],
      [
        "another device",
        creator,
        { ...usedRunbook, assetId: targetA2.assetId, deviceId: targetA2.deviceId },
        usedId,
      ],
      ["another version", creator, { ...usedRunbook, runbookVersion: 2 }, usedId],
      ["another member", administrator, usedRunbook, usedId],
      ["another organization's job", creator, usedRunbook, jobB.id],
    ] as const) {
      await expect(
        jobs.createOnce(caller, requested(overrides), requestId),
        label,
      ).resolves.toEqual({ outcome: "taken" });
    }

    // What `create` refuses, with the reason that the form's answer needs.
    for (const [label, overrides] of [
      ["cross-tenant asset and device", { assetId: targetB.assetId, deviceId: targetB.deviceId }],
      ["cross-tenant device", { deviceId: targetB.deviceId }],
      ["device bound to a different asset", { assetId: targetA2.assetId }],
      ["ended binding", { assetId: endedA.assetId, deviceId: endedA.deviceId }],
      [
        "organization without membership",
        { assetId: targetB.assetId, deviceId: targetB.deviceId, organizationId: organizationBId },
      ],
    ] as const) {
      await expect(
        jobs.createOnce(creator, requested(overrides), randomUUID()),
        label,
      ).resolves.toEqual({ outcome: "not-found" });
    }
    for (const [label, overrides] of [
      ["unpublished runbook version", { runbookVersion: 2 }],
      ["unknown runbook", { runbookId: randomUUID() }],
    ] as const) {
      await expect(
        jobs.createOnce(creator, requested(overrides), randomUUID()),
        label,
      ).resolves.toEqual({ outcome: "version-unavailable" });
    }
    expect(await rowCounts()).toBe(before);
  });

  // The identifier is unique twice, alone and with its organization. An insert
  // that skips only the first conflict fails on the second in some rounds. On a
  // busy machine, all of them can take longer than the default limit.
  it("creates one job when its form is posted several times at once", async () => {
    const creator = await scope(operatorA, "remote-job:create");
    const rounds = 300;
    const [jobsBefore = 0, eventsBefore = 0] = (await rowCounts()).split("/").map(Number);

    for (let round = 0; round < rounds; round += 1) {
      const requestId = randomUUID();
      const posts = await Promise.all(
        Array.from({ length: 4 }, () => jobs.createOnce(creator, requested(), requestId)),
      );
      expect(posts.map(({ outcome }) => outcome).sort()).toEqual([
        "created",
        "repeated",
        "repeated",
        "repeated",
      ]);
    }

    expect(await rowCounts()).toBe(
      `${String(jobsBefore + rounds)}/${String(eventsBefore + rounds)}`,
    );
  }, 20_000);

  it("requests maintenance once from its device's form, only within the caller's organizations", async () => {
    const moving = target();
    const nextAssetId = randomUUID();
    await migratorPool.query(
      `INSERT INTO remoteops.assets (id, organization_id, display_name, is_active)
       VALUES ($1, $3, 'Remote job moving target A', true), ($2, $3, 'Remote job next target A', true)`,
      [moving.assetId, nextAssetId, organizationAId],
    );
    await migratorPool.query(
      "INSERT INTO remoteops.devices (id, organization_id, state) VALUES ($1, $2, 'active')",
      [moving.deviceId, organizationAId],
    );
    await migratorPool.query(
      `INSERT INTO remoteops.device_asset_bindings (id, organization_id, device_id, asset_id, activated_at)
       VALUES ($1, $2, $3, $4, clock_timestamp() - interval '1 day')`,
      [moving.bindingId, organizationAId, moving.deviceId, moving.assetId],
    );
    const jobB = await create(adminB, {
      assetId: targetB.assetId,
      deviceId: targetB.deviceId,
      organizationId: organizationBId,
      runbookId: directRunbookId,
    });

    const devicePath = `/dashboard/devices/${moving.deviceId}`;
    const formPath = `${devicePath}/request-maintenance`;
    const appA = dashboardApp(operatorA);
    const appB = dashboardApp(adminB);
    const post = (
      app: ReturnType<typeof dashboardApp>,
      fields: Readonly<Record<string, string>>,
      url = formPath,
    ) =>
      app.inject({
        headers: { "content-type": "application/x-www-form-urlencoded" },
        method: "POST",
        payload: new URLSearchParams(fields).toString(),
        url,
      });
    const newForm = async (): Promise<string> => {
      const page = await appA.inject({ method: "GET", url: formPath });
      expect(page.statusCode).toBe(200);
      expect(page.body).toContain(`<input type="hidden" name="assetId" value="${moving.assetId}">`);
      for (const runbookId of [directRunbookId, approvalRunbookId]) {
        expect(page.body).toContain(`name="runbook" value="${runbookId}:1"`);
      }
      const requestId = /name="requestId" value="([0-9a-f-]{36})"/.exec(page.body)?.[1];
      if (requestId === undefined) {
        throw new Error("the form carried no request identifier");
      }
      return requestId;
    };
    const fields = {
      assetId: moving.assetId,
      expiry: "PT8H",
      requestId: randomUUID(),
      runbook: `${approvalRunbookId}:1`,
    };

    try {
      // Another organization's administrator reaches neither the device's form
      // nor its post, and a form for their own device that names this one's
      // asset requests nothing.
      const before = await rowCounts();
      const hiddenForm = await appB.inject({ method: "GET", url: formPath });
      expect(hiddenForm.statusCode).toBe(404);
      const hiddenPost = await post(appB, fields);
      expect(hiddenPost.statusCode).toBe(404);
      expect(hiddenPost.body).toContain("This device was not found.");
      const crossAsset = await post(
        appB,
        fields,
        `/dashboard/devices/${targetB.deviceId}/request-maintenance`,
      );
      expect(crossAsset.statusCode).toBe(409);
      for (const { body } of [hiddenForm, hiddenPost, crossAsset]) {
        expect(body).not.toContain("Remote job moving target A");
        expect(body).not.toContain("Remote job organization A");
      }
      expect(await rowCounts()).toBe(before);

      // Its own organization's operator: the device's page leads to the form,
      // whose post creates the job with the form's request identifier.
      const devicePage = await appA.inject({ method: "GET", url: devicePath });
      expect(devicePage.body).toContain(
        `<a class="btn btn-primary" href="${formPath}">Request maintenance</a>`,
      );
      const requestId = await newForm();
      const first = { ...fields, requestId };
      const requestedJob = await post(appA, first);
      expect(requestedJob.statusCode).toBe(303);
      expect(requestedJob.headers.location).toBe(`/dashboard/remote-jobs/${requestId}`);
      const reader = await scope(operatorA, "remote-job:read");
      const job = await jobs.findById(reader, requestId);
      if (job === undefined) {
        throw new Error("expected the form's job");
      }
      expect(job).toMatchObject({
        assetId: moving.assetId,
        createdByUserId: operatorA,
        deviceAssetBindingId: moving.bindingId,
        deviceId: moving.deviceId,
        organizationId: organizationAId,
        runbookId: approvalRunbookId,
        state: "pending_approval",
      });
      expect(job.expiresAt.getTime() - job.createdAt.getTime()).toBe(8 * 3_600_000);
      const jobPage = await appA.inject({
        method: "GET",
        url: `/dashboard/remote-jobs/${requestId}`,
      });
      expect(jobPage.body).toContain("You requested this job.");

      // The same post again, as after a lost response, leads to the same job.
      const repeated = await post(appA, first);
      expect(repeated.statusCode).toBe(303);
      expect(repeated.headers.location).toBe(`/dashboard/remote-jobs/${requestId}`);
      expect((await auditEvents(job)).map(({ event_type }) => event_type)).toEqual(["created"]);

      // A double click: two posts of one form at once create one job.
      const doubleId = await newForm();
      for (const click of await Promise.all([
        post(appA, { ...fields, requestId: doubleId }),
        post(appA, { ...fields, requestId: doubleId }),
      ])) {
        expect(click.statusCode).toBe(303);
        expect(click.headers.location).toBe(`/dashboard/remote-jobs/${doubleId}`);
      }
      const recent = async () =>
        (await jobs.listRecentForDevice(reader, moving.deviceId, 10)).map(({ job: { id } }) => id);
      await expect(recent()).resolves.toEqual([doubleId, requestId]);

      // The used form with another runbook, or with another organization's
      // job's identifier: 409, no write, and nothing about that job.
      const afterDouble = await rowCounts();
      for (const used of [
        { ...first, runbook: `${directRunbookId}:1` },
        { ...first, requestId: jobB.id },
      ]) {
        const refused = await post(appA, used);
        expect(refused.statusCode).toBe(409);
        expect(refused.body).toContain("This form was already used");
        expect(refused.body).not.toContain(jobB.id);
        expect(refused.body).not.toContain("Remote job target B");
      }

      // Once the device is bound to another asset, a form from before the move
      // requests nothing on either asset, and a repeat of the first post still
      // finds its job.
      const ended = await migratorPool.query(
        "UPDATE remoteops.device_asset_bindings SET ended_at = clock_timestamp() WHERE id = $1",
        [moving.bindingId],
      );
      expect(ended.rowCount).toBe(1);
      await migratorPool.query(
        `INSERT INTO remoteops.device_asset_bindings (id, organization_id, device_id, asset_id, activated_at)
         VALUES ($1, $2, $3, $4, clock_timestamp())`,
        [randomUUID(), organizationAId, moving.deviceId, nextAssetId],
      );
      const stale = await post(appA, { ...fields, requestId: randomUUID() });
      expect(stale.statusCode).toBe(409);
      expect(stale.body).toContain("This device has moved to another asset");
      const resent = await post(appA, first);
      expect(resent.statusCode).toBe(303);
      expect(resent.headers.location).toBe(`/dashboard/remote-jobs/${requestId}`);
      expect(await rowCounts()).toBe(afterDouble);
    } finally {
      await Promise.all([appA.close(), appB.close()]);
    }
  });

  it("refuses a withdrawn runbook version", async () => {
    const client: PoolClient = await migratorPool.connect();
    try {
      await client.query("BEGIN");
      const withdrawnId = randomUUID();
      await client.query(
        "INSERT INTO remoteops.runbook_definitions (id, runbook_key) VALUES ($1, 'test-withdrawn-remote-job')",
        [withdrawnId],
      );
      await client.query(
        `INSERT INTO remoteops.runbook_versions (
           runbook_id, version, schema_version, operation_key, operation_revision,
           input_contract_key, input_contract_revision, result_contract_key, result_contract_revision,
           title, summary, approval_required
         ) VALUES ($1, 1, 1, 'development-simulated-operation', 1, 'development-no-input', 1,
                   'development-simulated-result', 1, 'Withdrawn test runbook', 'Withdrawn before use', false)`,
        [withdrawnId],
      );
      await client.query(
        "INSERT INTO remoteops.runbook_version_eligibility (runbook_id, version, state) VALUES ($1, 1, 'active')",
        [withdrawnId],
      );
      const inTransaction = new RemoteJobRepository(client, randomUUID);
      const creator = await scope(adminA1, "remote-job:create");
      const usedId = randomUUID();
      const form = requested({ runbookId: withdrawnId });
      const beforeWithdrawal = await inTransaction.createOnce(creator, form, usedId);
      expect(beforeWithdrawal.outcome).toBe("created");

      await client.query(
        `UPDATE remoteops.runbook_version_eligibility
         SET state = 'withdrawn', withdrawal_reason = 'Withdrawn for the test'
         WHERE runbook_id = $1 AND version = 1`,
        [withdrawnId],
      );
      await client.query("SET CONSTRAINTS ALL IMMEDIATE");

      await expect(
        inTransaction.create(creator, input({ runbookId: withdrawnId })),
      ).resolves.toBeUndefined();
      await expect(
        inTransaction.create(creator, input({ runbookId: directRunbookId })),
      ).resolves.toBeDefined();

      // A new form says that the version is gone. One that had created its job
      // still finds it, and is used for anything else.
      await expect(inTransaction.createOnce(creator, form, randomUUID())).resolves.toEqual({
        outcome: "version-unavailable",
      });
      await expect(inTransaction.createOnce(creator, form, usedId)).resolves.toEqual({
        ...beforeWithdrawal,
        outcome: "repeated",
      });
      await expect(
        inTransaction.createOnce(
          creator,
          { ...form, assetId: targetA2.assetId, deviceId: targetA2.deviceId },
          usedId,
        ),
      ).resolves.toEqual({ outcome: "taken" });
    } finally {
      await client.query("ROLLBACK");
      client.release();
    }
  });
});
