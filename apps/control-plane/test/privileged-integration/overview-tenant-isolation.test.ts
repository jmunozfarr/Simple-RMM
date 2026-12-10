import { randomBytes, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import type { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { createApp, type ControlPlaneDependencies } from "../../src/app.js";
import { createRuntimePool } from "../../src/database/runtime-pool.js";
import type { DeviceCredentialInput } from "../../src/device-authentication/credential-context.js";
import { DevicePresenceRepository } from "../../src/device-presence/repository.js";
import { createPgTransactionRunner } from "../../src/device-registration/transaction-runner.js";
import {
  parseCanonicalUuid,
  parseHighEntropySecret,
} from "../../src/device-registration/validation.js";
import { createDeviceRegistrationVerifier } from "../../src/device-registration/verifier.js";
import { IncidentRepository } from "../../src/incidents/repository.js";
import {
  createIncidentService,
  type IncidentService,
  type IncidentSummary,
} from "../../src/incidents/service.js";
import { UserDirectory } from "../../src/organization-membership/user-directory.js";
import {
  createDeviceJobService,
  type DeviceJobService,
} from "../../src/remote-jobs/device-service.js";
import {
  RemoteJobRepository,
  type RemoteJob,
  type RemoteJobSlice,
} from "../../src/remote-jobs/repository.js";
import {
  createMembershipAuthorizationPolicy,
  type MembershipAuthorizationAction,
} from "../../src/tenant-authorization/policy.js";

import { provisionFixtureRoots, removeFixtureRoots } from "./fixture-roots.js";
import { removeLifecycleAuditEvents } from "./lifecycle-audit-cleanup.js";
import { removeRemoteJobRows } from "./remote-job-cleanup.js";
import { createMigratorPool } from "./support.js";

// ADR-008: the overview reads devices, incidents and jobs for one page. Each
// read keeps its membership predicate in its own statement, so a viewer sees
// and counts only their organizations' records, and the approvals part follows
// the viewer's role in each organization.

const directRunbookId = "5eed0000-0000-4000-8000-00000000c001";
const approvalRunbookId = "5eed0000-0000-4000-8000-00000000c002";
const repositoryRoot = resolve(import.meta.dirname, "../../../..");

interface Device {
  readonly assetId: string;
  readonly assetName: string;
  readonly bindingId: string;
  readonly credentialId: string;
  readonly deviceId: string;
  readonly organizationId: string;
  readonly secret: Buffer;
}

const organizationAId = randomUUID();
const organizationBId = randomUUID();
const adminA = randomUUID();
const operatorA = randomUUID();
const adminB = randomUUID();
// An operator in organization A and an administrator in organization B.
const mixedUser = randomUUID();
const outsider = randomUUID();

function device(organizationId: string, assetName: string): Device {
  return {
    assetId: randomUUID(),
    assetName,
    bindingId: randomUUID(),
    credentialId: randomUUID(),
    deviceId: randomUUID(),
    organizationId,
    secret: randomBytes(32),
  };
}

// Online and degraded; never heard from; never heard from and unhealthy.
const busyDeviceA = device(organizationAId, "Overview busy device A");
const quietDeviceA = device(organizationAId, "Overview quiet device A");
const deviceB = device(organizationBId, "Overview device B");
const devices = [busyDeviceA, quietDeviceA, deviceB];

const roots = {
  memberships: [
    { organizationId: organizationAId, role: "administrator" as const, userId: adminA },
    { organizationId: organizationAId, role: "operator" as const, userId: operatorA },
    { organizationId: organizationAId, role: "operator" as const, userId: mixedUser },
    { organizationId: organizationBId, role: "administrator" as const, userId: adminB },
    { organizationId: organizationBId, role: "administrator" as const, userId: mixedUser },
  ],
  organizations: [
    { displayName: "Overview organization A", id: organizationAId },
    { displayName: "Overview organization B", id: organizationBId },
  ],
  users: [
    { displayName: "Overview administrator A", id: adminA },
    { displayName: "Overview operator A", id: operatorA },
    { displayName: "Overview administrator B", id: adminB },
    { displayName: "Overview mixed member", id: mixedUser },
    { displayName: "Overview outsider", id: outsider },
  ],
};

interface Records {
  readonly acknowledgedA: IncidentSummary;
  readonly ambiguousA: RemoteJob;
  readonly ambiguousB: RemoteJob;
  readonly eligibleA: RemoteJob;
  readonly expiredPendingA: RemoteJob;
  readonly openA1: IncidentSummary;
  readonly openA2: IncidentSummary;
  readonly openB: IncidentSummary;
  readonly pendingA: RemoteJob;
  readonly pendingB: RemoteJob;
  readonly pendingMixedA: RemoteJob;
  readonly resolvedA: IncidentSummary;
  readonly startedA: RemoteJob;
  readonly startedExpiredA: RemoteJob;
}

function jobIds(slice: RemoteJobSlice): string[] {
  return slice.jobs.map(({ job }) => job.id);
}

describe.sequential("overview tenant isolation", () => {
  const migratorPool = createMigratorPool();
  const pepper = randomBytes(32);
  const verifier = createDeviceRegistrationVerifier(pepper);
  let runtimePool: Pool;
  let jobs: RemoteJobRepository;
  let deviceJobs: DeviceJobService;
  let incidents: IncidentService;
  let records: Records;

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
    createdBy: string,
    options: { expiresInMilliseconds?: number; runbookId?: string } = {},
  ): Promise<RemoteJob> {
    const job = await jobs.create(await scope(createdBy, "remote-job:create"), {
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

  /** A job its device has started, and then, when asked, reported `ambiguous`. */
  async function startedJob(
    fixture: Device,
    createdBy: string,
    options: { ambiguous?: boolean; expiresInMilliseconds?: number } = {},
  ): Promise<RemoteJob> {
    const job = await createJob(fixture, createdBy, options);
    const executionAttemptId = attempt();
    await expect(
      deviceJobs.start(credential(fixture), job.id, executionAttemptId),
    ).resolves.toEqual({ decision: "start" });
    if (options.ambiguous === true) {
      await expect(
        deviceJobs.reportOutcome(credential(fixture), job.id, {
          executionAttemptId,
          outcome: "ambiguous",
        }),
      ).resolves.toBe("recorded");
    }
    return job;
  }

  async function createIncident(
    fixture: Device,
    createdBy: string,
    summary: string,
    withDevice = true,
  ): Promise<IncidentSummary> {
    const incident = await incidents.create(await scope(createdBy, "incident:create"), {
      assetId: fixture.assetId,
      ...(withDevice ? { deviceId: fixture.deviceId } : {}),
      organizationId: fixture.organizationId,
      summary,
    });
    if (incident === undefined) {
      throw new Error("expected the incident to be recorded");
    }
    return incident;
  }

  async function transitionIncident(
    incident: IncidentSummary,
    by: string,
    state: "acknowledged" | "resolved",
  ): Promise<void> {
    const changed = await incidents.transition(await scope(by, "incident:transition"), {
      expectedState: "open",
      incidentId: incident.id,
      state,
    });
    if (changed?.state !== state) {
      throw new Error(`expected the incident to become ${state}`);
    }
  }

  /** Waits on the database clock, which decides expiry, until every job has expired. */
  async function waitUntilExpired(ids: readonly string[]): Promise<void> {
    await migratorPool.query(
      `SELECT pg_sleep(GREATEST(0, EXTRACT(EPOCH FROM (max(expires_at) - clock_timestamp()))) + 0.05)
       FROM remoteops.remote_jobs
       WHERE id = ANY($1::uuid[])`,
      [[...ids]],
    );
  }

  // The application with the real repositories and policy, signed in as one user.
  async function overview(userId: string) {
    const app = createApp({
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
      siteRepository: {} as ControlPlaneDependencies["siteRepository"],
      trustedPrincipalResolver: () => userId,
      userDirectory: new UserDirectory(runtimePool),
    });
    try {
      return await app.inject({ method: "GET", url: "/dashboard" });
    } finally {
      await app.close();
    }
  }

  /** The names and identifiers of one organization's records, for absence checks. */
  function traces(organization: "A" | "B"): string[] {
    if (organization === "B") {
      return [
        "Overview organization B",
        "Overview administrator B",
        deviceB.assetName,
        deviceB.deviceId,
        organizationBId,
        records.pendingB.id,
        records.ambiguousB.id,
        records.openB.id,
        records.openB.summary,
      ];
    }
    return [
      "Overview organization A",
      "Overview administrator A",
      "Overview operator A",
      busyDeviceA.assetName,
      quietDeviceA.assetName,
      busyDeviceA.deviceId,
      quietDeviceA.deviceId,
      organizationAId,
      ...[
        records.ambiguousA,
        records.eligibleA,
        records.expiredPendingA,
        records.pendingA,
        records.pendingMixedA,
        records.startedA,
        records.startedExpiredA,
      ].map((job) => job.id),
      ...[records.openA1, records.openA2, records.acknowledgedA, records.resolvedA].flatMap(
        (incident) => [incident.id, incident.summary],
      ),
    ];
  }

  function expectNoTraces(body: string, organization: "A" | "B"): void {
    for (const trace of traces(organization)) {
      expect(body, trace).not.toContain(trace);
    }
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
           VALUES ($1, $2, $3, true)`,
          [fixture.assetId, fixture.organizationId, fixture.assetName],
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
      // A heartbeat for the busy device only, and health reports from two devices.
      await client.query(
        `INSERT INTO remoteops.device_heartbeat_receipts (
           id, organization_id, device_id, asset_id, device_asset_binding_id, credential_id
         ) VALUES ($1, $2, $3, $4, $5, $6)`,
        [
          randomUUID(),
          busyDeviceA.organizationId,
          busyDeviceA.deviceId,
          busyDeviceA.assetId,
          busyDeviceA.bindingId,
          busyDeviceA.credentialId,
        ],
      );
      for (const [fixture, serviceState] of [
        [busyDeviceA, "degraded"],
        [deviceB, "unhealthy"],
      ] as const) {
        await client.query(
          `INSERT INTO remoteops.device_health_snapshots (
             organization_id, device_id, asset_id, device_asset_binding_id, schema_version, service_state
           ) VALUES ($1, $2, $3, $4, 1, $5)`,
          [
            fixture.organizationId,
            fixture.deviceId,
            fixture.assetId,
            fixture.bindingId,
            serviceState,
          ],
        );
      }
    } finally {
      client.release();
    }

    runtimePool = createRuntimePool();
    jobs = new RemoteJobRepository(runtimePool, randomUUID);
    const transactionRunner = createPgTransactionRunner(runtimePool);
    deviceJobs = createDeviceJobService({ transactionRunner, verifier });
    incidents = createIncidentService({ transactionRunner, uuidFactory: randomUUID });

    // In creation order, which the lists follow. The two short-lived jobs
    // come first, so that they have expired once the others exist.
    const startedExpiredA = await startedJob(busyDeviceA, adminA, { expiresInMilliseconds: 3_000 });
    const expiredPendingA = await createJob(busyDeviceA, operatorA, {
      expiresInMilliseconds: 3_000,
      runbookId: approvalRunbookId,
    });
    const ambiguousA = await startedJob(busyDeviceA, adminA, { ambiguous: true });
    const startedA = await startedJob(busyDeviceA, adminA);
    const eligibleA = await createJob(busyDeviceA, operatorA);
    const pendingA = await createJob(busyDeviceA, operatorA, { runbookId: approvalRunbookId });
    const pendingMixedA = await createJob(quietDeviceA, mixedUser, {
      runbookId: approvalRunbookId,
    });
    const pendingB = await createJob(deviceB, adminB, { runbookId: approvalRunbookId });
    const ambiguousB = await startedJob(deviceB, adminB, { ambiguous: true });

    const openA1 = await createIncident(busyDeviceA, operatorA, "Overview incident A1 open");
    const acknowledgedA = await createIncident(
      quietDeviceA,
      adminA,
      "Overview incident A acknowledged",
      false,
    );
    await transitionIncident(acknowledgedA, adminA, "acknowledged");
    const resolvedA = await createIncident(busyDeviceA, adminA, "Overview incident A resolved");
    await transitionIncident(resolvedA, adminA, "resolved");
    const openA2 = await createIncident(quietDeviceA, operatorA, "Overview incident A2 open");
    const openB = await createIncident(deviceB, adminB, "Overview incident B open");

    records = {
      acknowledgedA,
      ambiguousA,
      ambiguousB,
      eligibleA,
      expiredPendingA,
      openA1,
      openA2,
      openB,
      pendingA,
      pendingB,
      pendingMixedA,
      resolvedA,
      startedA,
      startedExpiredA,
    };
    await waitUntilExpired([startedExpiredA.id, expiredPendingA.id]);
  }, 30_000);

  afterAll(async () => {
    await runtimePool?.end();
    const organizationIds = [organizationAId, organizationBId];
    await removeRemoteJobRows(migratorPool, organizationIds);
    await removeLifecycleAuditEvents(migratorPool, "incident", organizationIds);
    for (const statement of [
      "DELETE FROM remoteops.incidents WHERE organization_id = ANY($1::uuid[])",
      "DELETE FROM remoteops.device_heartbeat_receipts WHERE organization_id = ANY($1::uuid[])",
      "DELETE FROM remoteops.device_health_snapshots WHERE organization_id = ANY($1::uuid[])",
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

  it("lists the jobs waiting for a review only where the viewer administers, never their own", async () => {
    const reviewA = await jobs.listAwaitingReview(await scope(adminA, "remote-job:review"), 5);
    expect(jobIds(reviewA)).toEqual([records.pendingMixedA.id, records.pendingA.id]);
    expect(reviewA.total).toBe(2);
    expect(reviewA.jobs.map(({ viewerRole }) => viewerRole)).toEqual([
      "administrator",
      "administrator",
    ]);
    expect(reviewA.jobs[0]?.names).toMatchObject({
      asset: quietDeviceA.assetName,
      createdBy: "Overview mixed member",
      organization: "Overview organization A",
      runbookTitle: "Restart service (development)",
    });
    const firstA = await jobs.listAwaitingReview(await scope(adminA, "remote-job:review"), 1);
    expect(jobIds(firstA)).toEqual([records.pendingMixedA.id]);
    expect(firstA.total).toBe(2);

    // The mixed member reviews only in B, where they administer.
    const reviewMixed = await jobs.listAwaitingReview(
      await scope(mixedUser, "remote-job:review"),
      5,
    );
    expect(jobIds(reviewMixed)).toEqual([records.pendingB.id]);
    expect(reviewMixed.total).toBe(1);
    // B's administrator requested B's only pending job.
    await expect(
      jobs.listAwaitingReview(await scope(adminB, "remote-job:review"), 5),
    ).resolves.toEqual({ jobs: [], total: 0 });
    // An operator everywhere gets no review scope at all.
    await expect(
      createMembershipAuthorizationPolicy(runtimePool).authorize(
        { kind: "operator", userId: operatorA },
        "remote-job:review",
      ),
    ).resolves.toBeUndefined();
  });

  it("lists the viewer's own requests still waiting for approval, and not the expired one", async () => {
    const own = async (userId: string) =>
      jobs.listOwnAwaitingApproval(await scope(userId, "remote-job:read"), 5);

    const operatorRequests = await own(operatorA);
    expect(jobIds(operatorRequests)).toEqual([records.pendingA.id]);
    expect(operatorRequests.total).toBe(1);
    expect(operatorRequests.jobs[0]?.viewerRole).toBe("operator");
    expect(jobIds(await own(mixedUser))).toEqual([records.pendingMixedA.id]);
    expect(jobIds(await own(adminB))).toEqual([records.pendingB.id]);
    await expect(own(adminA)).resolves.toEqual({ jobs: [], total: 0 });
  });

  it("lists the jobs waiting for a resolution with the viewer's role in each organization", async () => {
    const reader = async (userId: string) => scope(userId, "remote-job:read");

    const resolutionsA = await jobs.listAwaitingResolution(await reader(adminA), 5);
    // Not the job still running before its expiry, nor the one never started.
    expect(jobIds(resolutionsA)).toEqual([records.ambiguousA.id, records.startedExpiredA.id]);
    expect(resolutionsA.total).toBe(2);
    expect(resolutionsA.jobs.map(({ job }) => [job.state, job.expired])).toEqual([
      ["ambiguous", false],
      ["execution_started", true],
    ]);

    const resolutionsMixed = await jobs.listAwaitingResolution(await reader(mixedUser), 5);
    expect(resolutionsMixed.jobs.map(({ job, viewerRole }) => [job.id, viewerRole])).toEqual([
      [records.ambiguousB.id, "administrator"],
      [records.ambiguousA.id, "operator"],
      [records.startedExpiredA.id, "operator"],
    ]);
    expect(resolutionsMixed.total).toBe(3);
    const firstMixed = await jobs.listAwaitingResolution(await reader(mixedUser), 1);
    expect(jobIds(firstMixed)).toEqual([records.ambiguousB.id]);
    expect(firstMixed.total).toBe(3);

    const resolutionsB = await jobs.listAwaitingResolution(await reader(adminB), 5);
    expect(jobIds(resolutionsB)).toEqual([records.ambiguousB.id]);
    expect(resolutionsB.total).toBe(1);
  });

  it("lists the unresolved incidents, open first, and counts only the viewer's", async () => {
    const repository = new IncidentRepository(runtimePool);
    const unresolved = async (userId: string, limit: number) =>
      repository.listUnresolved(await scope(userId, "incident:read"), limit);
    const ids = (found: Awaited<ReturnType<typeof unresolved>>) =>
      found.incidents.map(({ incident }) => incident.id);

    const unresolvedA = await unresolved(adminA, 10);
    expect(ids(unresolvedA)).toEqual([
      records.openA2.id,
      records.openA1.id,
      records.acknowledgedA.id,
    ]);
    expect(unresolvedA.unresolved).toBe(3);
    expect(unresolvedA.incidents[2]?.names).toMatchObject({
      asset: quietDeviceA.assetName,
      createdBy: "Overview administrator A",
      organization: "Overview organization A",
    });

    const unresolvedMixed = await unresolved(mixedUser, 10);
    expect(ids(unresolvedMixed)).toEqual([
      records.openB.id,
      records.openA2.id,
      records.openA1.id,
      records.acknowledgedA.id,
    ]);
    expect(unresolvedMixed.unresolved).toBe(4);
    const firstMixed = await unresolved(mixedUser, 2);
    expect(ids(firstMixed)).toEqual([records.openB.id, records.openA2.id]);
    expect(firstMixed.unresolved).toBe(4);

    const unresolvedB = await unresolved(adminB, 10);
    expect(ids(unresolvedB)).toEqual([records.openB.id]);
    expect(unresolvedB.unresolved).toBe(1);
  });

  it("serves each viewer an overview of their own organizations only", async () => {
    // Organization A's administrator: A's fleet, reviews and resolutions.
    const pageA = await overview(adminA);
    expect(pageA.statusCode).toBe(200);
    expect(pageA.body).toContain('<span class="user-name">Overview administrator A</span>');
    expect(pageA.body).toContain("What needs attention in Overview organization A, as of");
    expect(pageA.body).toContain('<span class="count">2 devices</span>');
    for (const legend of [
      "<strong>1</strong> online",
      "<strong>0</strong> offline",
      "<strong>1</strong> unknown",
      "<strong>1</strong> degraded",
      "<strong>0</strong> unhealthy",
      "<strong>1</strong> no report",
    ]) {
      expect(pageA.body, legend).toContain(legend);
    }
    expect(pageA.body).toContain('Waiting for your approval<span class="count">2</span>');
    for (const job of [records.pendingA, records.pendingMixedA]) {
      expect(pageA.body).toContain(`/dashboard/remote-jobs/${job.id}#h-review`);
    }
    expect(pageA.body).toContain('Waiting for a resolution<span class="count">2</span>');
    for (const job of [records.ambiguousA, records.startedExpiredA]) {
      expect(pageA.body).toContain(`/dashboard/remote-jobs/${job.id}#h-resolve`);
    }
    expect(pageA.body).toContain('Not online<span class="count">1</span>');
    expect(pageA.body).toContain(`<a href="/dashboard/devices/${quietDeviceA.deviceId}">`);
    expect(pageA.body).toContain('Unresolved incidents<span class="count">3</span>');
    expect(pageA.body).not.toContain(records.resolvedA.summary);
    for (const job of [records.startedA, records.eligibleA, records.expiredPendingA]) {
      expect(pageA.body).not.toContain(job.id);
    }
    // One organization: no Organization column.
    expect(pageA.body).not.toContain('<th scope="col">Organization</th>');
    expectNoTraces(pageA.body, "B");

    // A's operator: their own request, and no form to review or resolve.
    const operatorPage = await overview(operatorA);
    expect(operatorPage.statusCode).toBe(200);
    expect(operatorPage.body).toContain(
      'Your requests waiting for approval<span class="count">1</span>',
    );
    expect(operatorPage.body).toContain(`/dashboard/remote-jobs/${records.pendingA.id}`);
    expect(operatorPage.body).not.toContain(records.pendingMixedA.id);
    expect(operatorPage.body).not.toContain("#h-review");
    expect(operatorPage.body).not.toContain("#h-resolve");
    expect(operatorPage.body).toContain(
      '<p class="item-meta">An administrator of Overview organization A resolves it.</p>',
    );
    expectNoTraces(operatorPage.body, "B");

    // The mixed member: both organizations, reviews where they administer,
    // and the resolution form only for B's job.
    const mixedPage = await overview(mixedUser);
    expect(mixedPage.statusCode).toBe(200);
    expect(mixedPage.body).toContain(
      "What needs attention in Overview organization A and Overview organization B, as of",
    );
    expect(mixedPage.body).toContain('<span class="count">3 devices</span>');
    expect(mixedPage.body).toContain("<strong>2</strong> unknown");
    expect(mixedPage.body).toContain("<strong>1</strong> unhealthy");
    expect(mixedPage.body).toContain('Waiting for your approval<span class="count">1</span>');
    expect(mixedPage.body).toContain(`/dashboard/remote-jobs/${records.pendingB.id}#h-review`);
    // Their own pending request in A, where they are an operator, is not on the overview.
    expect(mixedPage.body).not.toContain(records.pendingMixedA.id);
    expect(mixedPage.body).not.toContain(records.pendingA.id);
    expect(mixedPage.body).toContain('Waiting for a resolution<span class="count">3</span>');
    expect(mixedPage.body).toContain(`/dashboard/remote-jobs/${records.ambiguousB.id}#h-resolve`);
    expect(mixedPage.body).not.toContain(`${records.ambiguousA.id}#h-resolve`);
    expect(mixedPage.body).not.toContain(`${records.startedExpiredA.id}#h-resolve`);
    expect(mixedPage.body).toContain('Not online<span class="count">2</span>');
    expect(mixedPage.body).toContain('Unresolved incidents<span class="count">4</span>');
    expect(mixedPage.body).toContain('<th scope="col">Organization</th>');

    // Organization B's administrator: nothing of A.
    const pageB = await overview(adminB);
    expect(pageB.statusCode).toBe(200);
    expect(pageB.body).toContain('<span class="count">1 device</span>');
    expect(pageB.body).toContain("No job is waiting for your approval.");
    expect(pageB.body).toContain(`/dashboard/remote-jobs/${records.ambiguousB.id}#h-resolve`);
    expect(pageB.body).toContain('Not online<span class="count">1</span>');
    expect(pageB.body).toContain('Unresolved incidents<span class="count">1</span>');
    expect(pageB.body).not.toContain("Overview mixed member");
    expectNoTraces(pageB.body, "A");

    // Someone who belongs to no organization is refused, without any names.
    const refused = await overview(outsider);
    expect(refused.statusCode).toBe(403);
    expectNoTraces(refused.body, "A");
    expectNoTraces(refused.body, "B");
  }, 20_000);
});
