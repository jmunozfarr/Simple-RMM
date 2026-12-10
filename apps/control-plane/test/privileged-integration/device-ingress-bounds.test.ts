import { randomBytes, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import type { FastifyInstance, LightMyRequestResponse } from "fastify";
import type { Pool, PoolClient } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { createApp, type ControlPlaneDependencies } from "../../src/app.js";
import { createRuntimePool } from "../../src/database/runtime-pool.js";
import createDeviceHeartbeatService from "../../src/device-heartbeat/service.js";
import {
  createAdmittedTransactionRunner,
  createDeviceIngressAdmission,
  DEVICE_INGRESS_MAXIMUM_ACTIVE,
  type DeviceIngressAdmission,
} from "../../src/device-ingress/admission.js";
import {
  createPgTransactionRunner,
  type TransactionRunner,
} from "../../src/device-registration/transaction-runner.js";
import { parseHighEntropySecret } from "../../src/device-registration/validation.js";
import { createDeviceRegistrationVerifier } from "../../src/device-registration/verifier.js";
import { createDeviceJobService } from "../../src/remote-jobs/device-service.js";
import { RemoteJobRepository } from "../../src/remote-jobs/repository.js";
import { createMembershipAuthorizationPolicy } from "../../src/tenant-authorization/policy.js";

import { provisionFixtureRoots, removeFixtureRoots } from "./fixture-roots.js";
import { removeRemoteJobRows } from "./remote-job-cleanup.js";
import { createMigratorPool } from "./support.js";

// ADR-009: bounded device admission, statement timeout and 503.

const directRunbookId = "5eed0000-0000-4000-8000-00000000c001";
const repositoryRoot = resolve(import.meta.dirname, "../../../..");

const organizationId = randomUUID();
const administratorId = randomUUID();
const fixture = {
  assetId: randomUUID(),
  bindingId: randomUUID(),
  credentialId: randomUUID(),
  deviceId: randomUUID(),
  secret: randomBytes(32),
};
const roots = {
  memberships: [{ organizationId, role: "administrator" as const, userId: administratorId }],
  organizations: [{ displayName: "Device ingress bounds organization", id: organizationId }],
  users: [{ displayName: "Device ingress bounds administrator", id: administratorId }],
};

const validAuthorization = `Bearer ${fixture.credentialId}.${fixture.secret.toString("base64url")}`;
const invalidAuthorization = `Bearer ${fixture.credentialId}.${randomBytes(32).toString("base64url")}`;

function expectUnavailable(response: LightMyRequestResponse): void {
  expect(response.statusCode).toBe(503);
  expect(response.headers["retry-after"]).toBe("5");
  expect(response.json()).toEqual({ error: "service unavailable" });
}

describe.sequential("device ingress bounds", () => {
  const migratorPool = createMigratorPool();
  const pepper = randomBytes(32);
  const verifier = createDeviceRegistrationVerifier(pepper);
  let runtimePool: Pool;

  function createDeviceApp(runner: TransactionRunner): FastifyInstance {
    const dependencies: ControlPlaneDependencies = {
      assetRepository: {} as ControlPlaneDependencies["assetRepository"],
      authorizationPolicy: createMembershipAuthorizationPolicy(runtimePool),
      credentialRecoveryAuthorizationService: { authorize: () => Promise.resolve(undefined) },
      credentialRevocationService: { revoke: () => Promise.resolve(undefined) },
      deviceHeartbeatService: createDeviceHeartbeatService({
        transactionRunner: runner,
        uuidFactory: randomUUID,
        verifier,
      }),
      deviceJobService: createDeviceJobService({ transactionRunner: runner, verifier }),
      registrationMaterialIssuanceService: { issue: () => Promise.resolve(undefined) },
      siteRepository: {} as ControlPlaneDependencies["siteRepository"],
      trustedPrincipalResolver: () => undefined,
    };
    return createApp(dependencies);
  }

  function post(
    app: FastifyInstance,
    url: string,
    authorization: string,
    payload?: object,
  ): Promise<LightMyRequestResponse> {
    return app.inject({
      headers: { authorization },
      method: "POST",
      url,
      ...(payload === undefined ? {} : { payload }),
    });
  }

  async function receiptCount(): Promise<number> {
    const result = await migratorPool.query<{ count: string }>(
      "SELECT count(*) FROM remoteops.device_heartbeat_receipts WHERE device_id = $1",
      [fixture.deviceId],
    );
    return Number(result.rows[0]?.count);
  }

  async function jobState(jobId: string): Promise<string | undefined> {
    const result = await migratorPool.query<{ state: string }>(
      "SELECT state FROM remoteops.remote_jobs WHERE id = $1",
      [jobId],
    );
    return result.rows[0]?.state;
  }

  async function jobEventTypes(jobId: string): Promise<string[]> {
    const result = await migratorPool.query<{ event_type: string }>(
      `SELECT event_type FROM remoteops.remote_job_lifecycle_audit_events
       WHERE remote_job_id = $1 ORDER BY occurred_at, id`,
      [jobId],
    );
    return result.rows.map((row) => row.event_type);
  }

  /** Holds every admission slot until the returned function is called. */
  async function saturate(admission: DeviceIngressAdmission, slots: number) {
    const releases = await Promise.all(Array.from({ length: slots }, () => admission.acquire()));
    return () => {
      for (const release of releases) {
        release();
      }
    };
  }

  // Counts, from the session holding the device row, the transactions queued
  // behind it: the first waits on its transaction, the rest on the row's tuple.
  async function waitForLockWaiters(blocker: PoolClient, count: number): Promise<void> {
    const deadline = Date.now() + 3_000;
    while (Date.now() < deadline) {
      const result = await blocker.query<{ count: string }>(
        `SELECT count(*) FROM pg_locks
         WHERE NOT granted
           AND ((locktype = 'transactionid' AND transactionid = xid(pg_current_xact_id()))
             OR (locktype = 'tuple' AND relation = 'remoteops.devices'::regclass))`,
      );
      if (Number(result.rows[0]?.count) >= count) {
        return;
      }
      await new Promise((settle) => setTimeout(settle, 25));
    }
    throw new Error(`expected ${count} device transactions waiting on the held lock`);
  }

  beforeAll(async () => {
    await provisionFixtureRoots(roots);
    await migratorPool.query(
      readFileSync(resolve(repositoryRoot, "database/development-runbooks.sql"), "utf8"),
    );
    await migratorPool.query(
      `INSERT INTO remoteops.assets (id, organization_id, display_name, is_active)
       VALUES ($1, $2, 'Device ingress target', true)`,
      [fixture.assetId, organizationId],
    );
    await migratorPool.query(
      "INSERT INTO remoteops.devices (id, organization_id, state) VALUES ($1, $2, 'active')",
      [fixture.deviceId, organizationId],
    );
    await migratorPool.query(
      `INSERT INTO remoteops.device_asset_bindings (id, organization_id, device_id, asset_id, activated_at)
       VALUES ($1, $2, $3, $4, clock_timestamp() - interval '1 day')`,
      [fixture.bindingId, organizationId, fixture.deviceId, fixture.assetId],
    );
    const secret = parseHighEntropySecret(Buffer.from(fixture.secret));
    const verifierBytes = verifier.createDeviceCredentialVerifier(fixture.credentialId, secret);
    try {
      await migratorPool.query(
        `INSERT INTO remoteops.device_credentials (id, device_id, secret_verifier, verifier_key_id, state)
         VALUES ($1, $2, $3, $4, 'active')`,
        [fixture.credentialId, fixture.deviceId, verifierBytes, verifier.keyId],
      );
    } finally {
      verifierBytes.fill(0);
    }
    runtimePool = createRuntimePool();
  });

  afterAll(async () => {
    await runtimePool?.end();
    await removeRemoteJobRows(migratorPool, [organizationId]);
    await migratorPool.query(
      "DELETE FROM remoteops.device_heartbeat_receipts WHERE organization_id = $1",
      [organizationId],
    );
    await migratorPool.query("DELETE FROM remoteops.device_credentials WHERE device_id = $1", [
      fixture.deviceId,
    ]);
    for (const statement of [
      "DELETE FROM remoteops.device_asset_bindings WHERE organization_id = $1",
      "DELETE FROM remoteops.devices WHERE organization_id = $1",
      "DELETE FROM remoteops.assets WHERE organization_id = $1",
    ]) {
      await migratorPool.query(statement, [organizationId]);
    }
    await migratorPool.end();
    await removeFixtureRoots(roots);
    pepper.fill(0);
  });

  it("answers 503 with Retry-After within the wait bound, whatever the credential, and records nothing", async () => {
    const admission = createDeviceIngressAdmission({
      maximumActive: 1,
      maximumWaiting: 4,
      waitMilliseconds: 200,
    });
    const app = createDeviceApp(
      createAdmittedTransactionRunner(createPgTransactionRunner(runtimePool), admission),
    );
    try {
      const releaseAll = await saturate(admission, 1);
      const started = performance.now();
      const responses = await Promise.all([
        post(app, "/v1/device/heartbeat", validAuthorization),
        post(app, "/v1/device/heartbeat", invalidAuthorization),
        post(app, "/v1/device/jobs/poll", validAuthorization),
        post(app, "/v1/device/jobs/poll", invalidAuthorization),
      ]);
      const elapsed = performance.now() - started;
      releaseAll();

      for (const response of responses) {
        expectUnavailable(response);
      }
      expect(elapsed).toBeLessThan(1_000);
      expect(await receiptCount()).toBe(0);

      // A full wait queue refuses at once rather than growing.
      const fullQueue = createDeviceIngressAdmission({
        maximumActive: 1,
        maximumWaiting: 0,
        waitMilliseconds: 60_000,
      });
      const fullApp = createDeviceApp(
        createAdmittedTransactionRunner(createPgTransactionRunner(runtimePool), fullQueue),
      );
      try {
        const releaseFull = await saturate(fullQueue, 1);
        expectUnavailable(await post(fullApp, "/v1/device/heartbeat", validAuthorization));
        releaseFull();
      } finally {
        await fullApp.close();
      }

      // Once capacity returns, the same device is served normally, and a bad
      // credential is still refused: overload never turns into acceptance.
      expect((await post(app, "/v1/device/heartbeat", validAuthorization)).statusCode).toBe(204);
      expect((await post(app, "/v1/device/heartbeat", invalidAuthorization)).statusCode).toBe(401);
      expect(await receiptCount()).toBe(1);
    } finally {
      await app.close();
    }
  });

  it("lets a device repeat a poll or start refused with 503 without repeating its effect", async () => {
    const admission = createDeviceIngressAdmission({
      maximumActive: 1,
      maximumWaiting: 1,
      waitMilliseconds: 100,
    });
    const app = createDeviceApp(
      createAdmittedTransactionRunner(createPgTransactionRunner(runtimePool), admission),
    );
    try {
      const authorized = await createMembershipAuthorizationPolicy(runtimePool).authorize(
        { kind: "operator", userId: administratorId },
        "remote-job:create",
      );
      if (authorized === undefined) {
        throw new Error("expected the administrator to be authorized");
      }
      const job = await new RemoteJobRepository(runtimePool, randomUUID).create(authorized, {
        assetId: fixture.assetId,
        deviceId: fixture.deviceId,
        expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
        organizationId,
        runbookId: directRunbookId,
        runbookVersion: 1,
      });
      if (job === undefined) {
        throw new Error("expected the remote job to be created");
      }
      const startUrl = `/v1/device/jobs/${job.id}/start`;
      const startBody = { executionAttemptId: randomBytes(16).toString("base64url") };

      let releaseAll = await saturate(admission, 1);
      expectUnavailable(await post(app, "/v1/device/jobs/poll", validAuthorization));
      releaseAll();
      expect(await jobState(job.id)).toBe("eligible");

      const polled = await post(app, "/v1/device/jobs/poll", validAuthorization);
      expect(polled.statusCode).toBe(200);
      expect(
        (polled.json<{ jobs: { jobId: string }[] }>().jobs ?? []).map((entry) => entry.jobId),
      ).toEqual([job.id]);
      expect(await jobState(job.id)).toBe("claimed");

      releaseAll = await saturate(admission, 1);
      expectUnavailable(await post(app, startUrl, validAuthorization, startBody));
      releaseAll();
      expect(await jobState(job.id)).toBe("claimed");

      for (let attempt = 0; attempt < 2; attempt += 1) {
        const started = await post(app, startUrl, validAuthorization, startBody);
        expect(started.statusCode).toBe(200);
        expect(started.json()).toEqual({ decision: "start" });
      }
      expect(await jobEventTypes(job.id)).toEqual(["created", "claimed", "execution-started"]);
    } finally {
      await app.close();
    }
  });

  it("keeps runtime connections for operators while device work is stuck, then answers 503 and rolls back", async () => {
    const admission = createDeviceIngressAdmission();
    const app = createDeviceApp(
      createAdmittedTransactionRunner(createPgTransactionRunner(runtimePool), admission),
    );
    const receiptsBefore = await receiptCount();
    const blocker = await migratorPool.connect();
    let blockerOpen = false;
    try {
      // Holding the device row makes every device transaction wait on it.
      await blocker.query("BEGIN");
      blockerOpen = true;
      await blocker.query("SELECT id FROM remoteops.devices WHERE id = $1 FOR UPDATE", [
        fixture.deviceId,
      ]);

      const stuck = Array.from({ length: DEVICE_INGRESS_MAXIMUM_ACTIVE }, () =>
        post(app, "/v1/device/heartbeat", validAuthorization),
      );
      await waitForLockWaiters(blocker, DEVICE_INGRESS_MAXIMUM_ACTIVE);

      // Every device slot is taken: the next device request waits out the
      // bound and is refused, while operator work still gets a connection.
      const queued = post(app, "/v1/device/heartbeat", validAuthorization);
      const operatorStarted = performance.now();
      const operatorRead = await runtimePool.query<{ value: number }>("SELECT 1 AS value");
      expect(operatorRead.rows[0]?.value).toBe(1);
      expect(performance.now() - operatorStarted).toBeLessThan(1_000);
      expectUnavailable(await queued);

      // statement_timeout cancels each stuck transaction, which rolls back.
      for (const response of await Promise.all(stuck)) {
        expectUnavailable(response);
      }
      await blocker.query("ROLLBACK");
      blockerOpen = false;
      expect(await receiptCount()).toBe(receiptsBefore);

      expect((await post(app, "/v1/device/heartbeat", validAuthorization)).statusCode).toBe(204);
      expect(await receiptCount()).toBe(receiptsBefore + 1);
    } finally {
      if (blockerOpen) {
        await blocker.query("ROLLBACK");
      }
      blocker.release();
      await app.close();
    }
  }, 20_000);
});
