import { randomBytes, randomUUID } from "node:crypto";

import type { FastifyInstance, LightMyRequestResponse } from "fastify";
import type { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { createApp, type ControlPlaneDependencies } from "../../src/app.js";
import { createRuntimePool } from "../../src/database/runtime-pool.js";
import createDeviceHeartbeatService from "../../src/device-heartbeat/service.js";
import {
  createDeviceRateLimiter,
  createSourceRejectionLimiter,
} from "../../src/device-ingress/rate-limit.js";
import { DEVICE_ENROLLMENT_PATH } from "../../src/device-registration/enrollment-routes.js";
import { createPgTransactionRunner } from "../../src/device-registration/transaction-runner.js";
import { parseHighEntropySecret } from "../../src/device-registration/validation.js";
import { createDeviceRegistrationVerifier } from "../../src/device-registration/verifier.js";
import { createDeviceJobService } from "../../src/remote-jobs/device-service.js";
import { createMembershipAuthorizationPolicy } from "../../src/tenant-authorization/policy.js";

import { provisionFixtureRoots, removeFixtureRoots } from "./fixture-roots.js";
import { createMigratorPool, device, type Device } from "./support.js";

// ADR-009: per-device allowances after
// verification, and a per-source limit on rejected requests before it.

const organizationAId = randomUUID();
const organizationBId = randomUUID();

const busy = device(organizationAId);
const neighbour = device(organizationAId);
const otherTenant = device(organizationBId);
const devices = [busy, neighbour, otherTenant];
const roots = {
  memberships: [],
  organizations: [
    { displayName: "Device ingress limits organization A", id: organizationAId },
    { displayName: "Device ingress limits organization B", id: organizationBId },
  ],
  users: [],
};

const authorization = (fixture: Device, secret: Buffer = fixture.secret): string =>
  `Bearer ${fixture.credentialId}.${secret.toString("base64url")}`;
const wrongSecret = (fixture: Device): string => authorization(fixture, randomBytes(32));

function expectRateLimited(response: LightMyRequestResponse, retryAfter: string): void {
  expect(response.statusCode).toBe(429);
  expect(response.headers["retry-after"]).toBe(retryAfter);
  expect(response.json()).toEqual({ error: "too many requests" });
}

describe.sequential("device ingress limits", () => {
  const migratorPool = createMigratorPool();
  const pepper = randomBytes(32);
  const verifier = createDeviceRegistrationVerifier(pepper);
  let runtimePool: Pool;

  function createDeviceApp(): FastifyInstance {
    const transactionRunner = createPgTransactionRunner(runtimePool);
    const deviceRateLimiter = createDeviceRateLimiter();
    const dependencies: ControlPlaneDependencies = {
      assetRepository: {} as ControlPlaneDependencies["assetRepository"],
      authorizationPolicy: createMembershipAuthorizationPolicy(runtimePool),
      credentialRecoveryAuthorizationService: { authorize: () => Promise.resolve(undefined) },
      credentialRevocationService: { revoke: () => Promise.resolve(undefined) },
      deviceEnrollmentService: {
        completeWithOutcome: () => Promise.reject(new Error("enrollment is not exercised here")),
      },
      deviceHeartbeatService: createDeviceHeartbeatService({
        deviceRateLimiter,
        transactionRunner,
        uuidFactory: randomUUID,
        verifier,
      }),
      deviceJobService: createDeviceJobService({ deviceRateLimiter, transactionRunner, verifier }),
      deviceSourceRejectionLimiter: createSourceRejectionLimiter(),
      registrationMaterialIssuanceService: { issue: () => Promise.resolve(undefined) },
      siteRepository: {} as ControlPlaneDependencies["siteRepository"],
      trustedPrincipalResolver: () => undefined,
    };
    return createApp(dependencies);
  }

  function post(
    app: FastifyInstance,
    url: string,
    headers: Record<string, string>,
    remoteAddress = "192.0.2.10",
  ): Promise<LightMyRequestResponse> {
    return app.inject({ headers, method: "POST", remoteAddress, url });
  }

  const heartbeat = (app: FastifyInstance, header: string, remoteAddress?: string) =>
    post(app, "/v1/device/heartbeat", { authorization: header }, remoteAddress);
  const poll = (app: FastifyInstance, header: string, remoteAddress?: string) =>
    post(app, "/v1/device/jobs/poll", { authorization: header }, remoteAddress);

  async function receipts(fixture: Device): Promise<number> {
    const result = await migratorPool.query<{ count: string }>(
      "SELECT count(*) FROM remoteops.device_heartbeat_receipts WHERE device_id = $1",
      [fixture.deviceId],
    );
    return Number(result.rows[0]?.count);
  }

  beforeAll(async () => {
    await provisionFixtureRoots(roots);
    for (const fixture of devices) {
      await migratorPool.query(
        `INSERT INTO remoteops.assets (id, organization_id, display_name, is_active)
         VALUES ($1, $2, 'Device ingress limits target', true)`,
        [fixture.assetId, fixture.organizationId],
      );
      await migratorPool.query(
        "INSERT INTO remoteops.devices (id, organization_id, state) VALUES ($1, $2, 'active')",
        [fixture.deviceId, fixture.organizationId],
      );
      await migratorPool.query(
        `INSERT INTO remoteops.device_asset_bindings (id, organization_id, device_id, asset_id, activated_at)
         VALUES ($1, $2, $3, $4, clock_timestamp() - interval '1 day')`,
        [fixture.bindingId, fixture.organizationId, fixture.deviceId, fixture.assetId],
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
    }
    runtimePool = createRuntimePool();
  });

  afterAll(async () => {
    await runtimePool?.end();
    const organizationIds = [organizationAId, organizationBId];
    await migratorPool.query(
      "DELETE FROM remoteops.device_heartbeat_receipts WHERE organization_id = ANY($1::uuid[])",
      [organizationIds],
    );
    await migratorPool.query(
      "DELETE FROM remoteops.device_credentials WHERE id = ANY($1::uuid[])",
      [devices.map((fixture) => fixture.credentialId)],
    );
    for (const table of ["device_asset_bindings", "devices", "assets"]) {
      await migratorPool.query(
        `DELETE FROM remoteops.${table} WHERE organization_id = ANY($1::uuid[])`,
        [organizationIds],
      );
    }
    await migratorPool.end();
    await removeFixtureRoots(roots);
    pepper.fill(0);
  });

  it("limits a verified device across its routes without affecting other devices", async () => {
    const app = createDeviceApp();
    try {
      for (let index = 0; index < 5; index += 1) {
        expect((await heartbeat(app, authorization(busy))).statusCode).toBe(204);
        expect((await poll(app, authorization(busy))).statusCode).toBe(200);
      }
      expectRateLimited(await heartbeat(app, authorization(busy)), "2");
      expectRateLimited(await poll(app, authorization(busy)), "2");
      expect(await receipts(busy)).toBe(5);

      // The same address and another tenant's device are unaffected.
      expect((await heartbeat(app, authorization(neighbour))).statusCode).toBe(204);
      expect((await heartbeat(app, authorization(otherTenant))).statusCode).toBe(204);

      // A wrong secret is refused as before, never accepted or limited.
      expect((await heartbeat(app, wrongSecret(busy))).statusCode).toBe(401);
    } finally {
      await app.close();
    }
  });

  it("does not let a wrong secret spend a device's allowance", async () => {
    const app = createDeviceApp();
    try {
      for (let index = 0; index < 20; index += 1) {
        expect((await heartbeat(app, wrongSecret(neighbour), "192.0.2.20")).statusCode).toBe(401);
      }
      const before = await receipts(neighbour);
      for (let index = 0; index < 10; index += 1) {
        expect((await heartbeat(app, authorization(neighbour), "192.0.2.21")).statusCode).toBe(204);
      }
      expectRateLimited(await heartbeat(app, authorization(neighbour), "192.0.2.21"), "2");
      expect(await receipts(neighbour)).toBe(before + 10);
    } finally {
      await app.close();
    }
  });

  it("refuses a source with too many rejected requests before authenticating it", async () => {
    const app = createDeviceApp();
    const source = "198.51.100.9";
    try {
      // Thirty failed enrollments and thirty wrong secrets spend the 60 tokens:
      // each enrollment attempt counts once.
      for (let index = 0; index < 30; index += 1) {
        expect((await post(app, DEVICE_ENROLLMENT_PATH, {}, source)).statusCode).toBe(401);
        expect((await heartbeat(app, wrongSecret(otherTenant), source)).statusCode).toBe(401);
      }

      const before = await receipts(otherTenant);
      expectRateLimited(await heartbeat(app, authorization(otherTenant), source), "2");
      expectRateLimited(await post(app, DEVICE_ENROLLMENT_PATH, {}, source), "2");
      expectRateLimited(await heartbeat(app, wrongSecret(otherTenant), source), "2");
      expect(await receipts(otherTenant)).toBe(before);

      // Another address is a separate source.
      expect((await heartbeat(app, authorization(otherTenant), "198.51.100.10")).statusCode).toBe(
        204,
      );
      // The refused requests did not spend the device's allowance either.
      for (let index = 0; index < 9; index += 1) {
        expect((await heartbeat(app, authorization(otherTenant), "198.51.100.10")).statusCode).toBe(
          204,
        );
      }
      expect(await receipts(otherTenant)).toBe(before + 10);
    } finally {
      await app.close();
    }
  });

  it("keeps operator routes outside the device limits", async () => {
    const app = createDeviceApp();
    const source = "203.0.113.5";
    try {
      for (let index = 0; index < 60; index += 1) {
        await heartbeat(app, wrongSecret(busy), source);
      }
      expectRateLimited(await heartbeat(app, authorization(busy), source), "2");
      const health = await app.inject({ method: "GET", remoteAddress: source, url: "/health" });
      expect(health.statusCode).toBe(200);
      const operator = await app.inject({
        method: "GET",
        remoteAddress: source,
        url: "/sites",
      });
      expect(operator.statusCode).toBe(401);
    } finally {
      await app.close();
    }
  });
});
