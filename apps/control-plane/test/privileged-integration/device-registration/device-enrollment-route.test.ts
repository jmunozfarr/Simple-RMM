import { randomUUID } from "node:crypto";

import type { PoolClient } from "pg";
import { describe, expect, it } from "vitest";

import { createApp, type ControlPlaneDependencies } from "../../../src/app.js";
import { createInitialDeviceEnrollmentService } from "../../../src/device-registration/service.js";
import { createDeviceRegistrationVerifier } from "../../../src/device-registration/verifier.js";
import {
  beginRollbackTestTransaction,
  createFixture,
  createSavepointTransactionRunner,
  expectFixtureAbsent,
  parseTrackedHighEntropySecret,
  seedFixture,
  seedInitialRegistrationRecord,
  trackedBufferAlloc,
  trackedBufferFrom,
  type RollbackTestTransaction,
  useRuntimePool,
} from "./support.js";

const silentLogger = {
  child() {
    return silentLogger;
  },
  debug() {},
  error() {},
  fatal() {},
  info() {},
  level: "info",
  trace() {},
  warn() {},
};

function createEnrollmentApp(
  client: PoolClient,
  verifier: ReturnType<typeof createDeviceRegistrationVerifier>,
) {
  const dependencies = {
    assetRepository: {} as ControlPlaneDependencies["assetRepository"],
    authorizationPolicy: {} as ControlPlaneDependencies["authorizationPolicy"],
    credentialRecoveryAuthorizationService:
      {} as ControlPlaneDependencies["credentialRecoveryAuthorizationService"],
    credentialRevocationService: {} as ControlPlaneDependencies["credentialRevocationService"],
    deviceEnrollmentService: createInitialDeviceEnrollmentService({
      transactionRunner: createSavepointTransactionRunner(client),
      uuidFactory: randomUUID,
      verifier,
    }),
    registrationMaterialIssuanceService:
      {} as ControlPlaneDependencies["registrationMaterialIssuanceService"],
    siteRepository: {} as ControlPlaneDependencies["siteRepository"],
    trustedPrincipalResolver: () => undefined,
  } as ControlPlaneDependencies;

  return createApp(dependencies, { disableRequestLogging: true, logger: silentLogger });
}

describe("device enrollment route with runtime-role SQL", () => {
  const getPool = useRuntimePool();

  it("enrolls over HTTP, replays idempotently and denies wrong material or foreign assets", async () => {
    const fixture = createFixture();
    const foreignFixture = createFixture();
    const registrationSecretBytes = trackedBufferFrom(
      "registration-secret-for-route-integration-0001",
    );
    const credentialSecretBytes = trackedBufferFrom("credential-secret-for-route-integration-0001");
    const verifier = createDeviceRegistrationVerifier(trackedBufferAlloc(32, 73));
    const authorization = `Bearer ${fixture.selector}.${registrationSecretBytes.toString("base64url")}`;
    const body = {
      assetId: fixture.assetId,
      deviceCredentialSecret: credentialSecretBytes.toString("base64url"),
      enrollmentAttemptId: "routeAttemptAAAAAAAAAAA",
    };
    let transaction: RollbackTestTransaction | undefined;
    let app: ReturnType<typeof createEnrollmentApp> | undefined;

    try {
      transaction = await beginRollbackTestTransaction(getPool());
      const client = transaction.client;
      await seedFixture(client, fixture);
      await seedFixture(client, foreignFixture);
      await seedInitialRegistrationRecord(
        client,
        fixture,
        verifier,
        parseTrackedHighEntropySecret(Buffer.from(registrationSecretBytes)),
      );
      app = createEnrollmentApp(client, verifier);
      const enroll = (headers: Record<string, string>, payload: object) =>
        app!.inject({
          headers: { "content-type": "application/json", ...headers },
          method: "POST",
          payload: JSON.stringify(payload),
          url: "/v1/device/enrollment",
        });

      const wrongSecret = await enroll(
        { authorization: `Bearer ${fixture.selector}.${"A".repeat(43)}` },
        body,
      );
      expect([wrongSecret.statusCode, wrongSecret.json()]).toEqual([
        401,
        { error: "unauthenticated" },
      ]);

      const foreignAsset = await enroll(
        { authorization },
        { ...body, assetId: foreignFixture.assetId },
      );
      expect(foreignAsset.statusCode).toBe(401);

      const unknownAsset = await enroll({ authorization }, { ...body, assetId: randomUUID() });
      expect(unknownAsset.statusCode).toBe(401);

      const first = await enroll({ authorization }, body);
      expect(first.statusCode).toBe(201);
      const identifiers = first.json<{ credentialId: string; deviceId: string }>();
      expect(Object.keys(identifiers).sort()).toEqual(["credentialId", "deviceId"]);
      expect(first.body).not.toContain(body.deviceCredentialSecret);

      const retry = await enroll({ authorization }, body);
      expect(retry.statusCode).toBe(200);
      expect(retry.json()).toEqual(identifiers);

      const rows = await client.query<{ credentials: string; devices: string }>(
        `SELECT
           (SELECT count(*)::text FROM remoteops.devices WHERE organization_id = $1) AS devices,
           (SELECT count(*)::text FROM remoteops.device_credentials AS credential
              JOIN remoteops.devices AS device ON device.id = credential.device_id
             WHERE device.organization_id = $1) AS credentials`,
        [fixture.organizationId],
      );
      expect(rows.rows[0]).toEqual({ credentials: "1", devices: "1" });

      const foreignRows = await client.query<{ devices: string }>(
        "SELECT count(*)::text AS devices FROM remoteops.devices WHERE organization_id = $1",
        [foreignFixture.organizationId],
      );
      expect(foreignRows.rows[0]).toEqual({ devices: "0" });
    } finally {
      await app?.close();
      await transaction?.rollbackAndRelease();
      await expectFixtureAbsent(fixture);
      await expectFixtureAbsent(foreignFixture);
    }
  });
});
