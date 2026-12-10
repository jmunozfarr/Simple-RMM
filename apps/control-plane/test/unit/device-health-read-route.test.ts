import type { FastifyInstance } from "fastify";
import { describe, expect, it } from "vitest";

import { createApp, type ControlPlaneDependencies } from "../../src/app.js";
import type { DeviceHealthSnapshot } from "../../src/device-health/repository.js";
import {
  createMembershipAuthorizationPolicy,
  type AuthorizationScope,
} from "../../src/tenant-authorization/policy.js";

import { MembershipDatabase } from "./support.js";

const healthCollectionPath = "/device-health";
const principalId = "11111111-1111-4111-8111-111111111111";
const deviceId = "22222222-2222-4222-8222-222222222222";

interface DeviceHealthReadRepository {
  findByDeviceId(
    scope: AuthorizationScope,
    deviceId: string,
  ): Promise<DeviceHealthSnapshot | undefined>;
  list(scope: AuthorizationScope): Promise<DeviceHealthSnapshot[]>;
}

class RecordingRepository implements DeviceHealthReadRepository {
  readonly directCalls: Array<{ readonly deviceId: string; readonly principalId: string }> = [];
  readonly listCalls: string[] = [];

  constructor(
    private readonly listResult: readonly DeviceHealthSnapshot[],
    private readonly directResult: DeviceHealthSnapshot | undefined,
  ) {}

  list(scope: AuthorizationScope): Promise<DeviceHealthSnapshot[]> {
    this.listCalls.push(scope.principalId);
    return Promise.resolve([...this.listResult]);
  }

  findByDeviceId(
    scope: AuthorizationScope,
    requestedDeviceId: string,
  ): Promise<DeviceHealthSnapshot | undefined> {
    this.directCalls.push({ deviceId: requestedDeviceId, principalId: scope.principalId });
    return Promise.resolve(this.directResult);
  }
}

const snapshot: DeviceHealthSnapshot = {
  assetId: "33333333-3333-4333-8333-333333333333",
  deviceId,
  organizationId: "44444444-4444-4444-8444-444444444444",
  receivedAt: new Date("2026-08-21T17:00:00.000Z"),
  schemaVersion: 1,
  serviceState: "degraded",
};

function expectedSnapshotJson() {
  return {
    assetId: snapshot.assetId,
    deviceId: snapshot.deviceId,
    organizationId: snapshot.organizationId,
    receivedAt: "2026-08-21T17:00:00.000Z",
    service: { state: "degraded" },
    version: 1,
  };
}

function createHealthReadApp(
  repository: DeviceHealthReadRepository,
  resolvedPrincipalId: string | undefined,
  hasMembership: boolean,
  authorizationActions: string[] = [],
): FastifyInstance {
  const membershipAuthorizationPolicy = createMembershipAuthorizationPolicy(
    new MembershipDatabase(hasMembership),
  );
  const authorizationPolicy: ControlPlaneDependencies["authorizationPolicy"] = {
    authorize(principal, action) {
      authorizationActions.push(action);
      return membershipAuthorizationPolicy.authorize(principal, action);
    },
  };
  const dependencies = {
    assetRepository: {} as ControlPlaneDependencies["assetRepository"],
    authorizationPolicy,
    credentialRecoveryAuthorizationService:
      {} as ControlPlaneDependencies["credentialRecoveryAuthorizationService"],
    credentialRevocationService: {} as ControlPlaneDependencies["credentialRevocationService"],
    deviceHealthRepository: repository,
    registrationMaterialIssuanceService:
      {} as ControlPlaneDependencies["registrationMaterialIssuanceService"],
    siteRepository: {} as ControlPlaneDependencies["siteRepository"],
    trustedPrincipalResolver: () => resolvedPrincipalId,
  } as ControlPlaneDependencies & { readonly deviceHealthRepository: DeviceHealthReadRepository };

  return createApp(dependencies);
}

describe("device health read HTTP boundary", () => {
  it("returns only authorized current health snapshots and rejects client-selected scope", async () => {
    const repository = new RecordingRepository([snapshot], snapshot);
    const authorizationActions: string[] = [];
    const app = createHealthReadApp(repository, principalId, true, authorizationActions);

    try {
      const [collection, direct, query] = await Promise.all([
        app.inject({ method: "GET", url: healthCollectionPath }),
        app.inject({ method: "GET", url: `${healthCollectionPath}/${deviceId}` }),
        app.inject({
          method: "GET",
          url: `${healthCollectionPath}?organizationId=${snapshot.organizationId}`,
        }),
      ]);

      expect(collection.statusCode).toBe(200);
      expect(collection.json()).toEqual([expectedSnapshotJson()]);
      expect(collection.headers["cache-control"]).toBe("no-store");
      expect(direct.statusCode).toBe(200);
      expect(direct.json()).toEqual(expectedSnapshotJson());
      expect(direct.headers["cache-control"]).toBe("no-store");
      expect(query.statusCode).toBe(400);
      expect(query.json()).toEqual({ error: "invalid request" });
      expect(authorizationActions).toEqual([
        "device-health:read",
        "device-health:read",
        "device-health:read",
      ]);
      expect(repository.listCalls).toEqual([principalId]);
      expect(repository.directCalls).toEqual([{ deviceId, principalId }]);
    } finally {
      await app.close();
    }
  });

  it("enforces authentication and membership before health repositories and hides absent or cross-tenant rows", async () => {
    const repository = new RecordingRepository([], undefined);
    const unauthenticatedApp = createHealthReadApp(repository, undefined, true);
    const forbiddenApp = createHealthReadApp(repository, principalId, false);
    const absentApp = createHealthReadApp(repository, principalId, true);

    try {
      const [unauthenticated, forbidden, absent] = await Promise.all([
        unauthenticatedApp.inject({ method: "GET", url: healthCollectionPath }),
        forbiddenApp.inject({ method: "GET", url: healthCollectionPath }),
        absentApp.inject({ method: "GET", url: `${healthCollectionPath}/${deviceId}` }),
      ]);

      expect(unauthenticated.statusCode).toBe(401);
      expect(unauthenticated.json()).toEqual({ error: "unauthenticated" });
      expect(forbidden.statusCode).toBe(403);
      expect(forbidden.json()).toEqual({ error: "forbidden" });
      expect(absent.statusCode).toBe(404);
      expect(absent.json()).toEqual({ error: "not found" });
      expect(absent.headers["cache-control"]).toBe("no-store");
      expect(repository.listCalls).toEqual([]);
      expect(repository.directCalls).toEqual([{ deviceId, principalId }]);
    } finally {
      await Promise.all([unauthenticatedApp.close(), forbiddenApp.close(), absentApp.close()]);
    }
  });
});
