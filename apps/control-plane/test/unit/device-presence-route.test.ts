import type { FastifyInstance } from "fastify";
import { describe, expect, it } from "vitest";

import {
  createApp,
  type ControlPlaneDependencies,
  type DevicePresenceReadRepository,
} from "../../src/app.js";
import type { DevicePresence } from "../../src/device-presence/repository.js";
import {
  createMembershipAuthorizationPolicy,
  type AuthorizationScope,
} from "../../src/tenant-authorization/policy.js";

import { MembershipDatabase } from "./support.js";

class RecordingPresenceRepository implements DevicePresenceReadRepository {
  readonly directCalls: Array<{ readonly deviceId: string; readonly principalId: string }> = [];
  readonly listCalls: string[] = [];

  constructor(
    private readonly listResult: readonly DevicePresence[],
    private readonly directResult: DevicePresence | undefined,
  ) {}

  list(scope: AuthorizationScope): Promise<DevicePresence[]> {
    this.listCalls.push(scope.principalId);
    return Promise.resolve([...this.listResult]);
  }

  findByDeviceId(scope: AuthorizationScope, deviceId: string): Promise<DevicePresence | undefined> {
    this.directCalls.push({ deviceId, principalId: scope.principalId });
    return Promise.resolve(this.directResult);
  }

  // The JSON routes never read the console's names, health or organizations.
  findWithNames(): Promise<undefined> {
    return Promise.reject(new Error("a JSON route read the console's device page"));
  }

  listViewerOrganizations(): Promise<[]> {
    return Promise.reject(new Error("a JSON route read the console's organizations"));
  }

  listWithNames(): Promise<[]> {
    return Promise.reject(new Error("a JSON route read the console's device list"));
  }
}

function createPresenceApp(
  repository: DevicePresenceReadRepository,
  principalId: string | undefined,
  hasMembership: boolean,
): FastifyInstance {
  const database = new MembershipDatabase(hasMembership);

  return createApp({
    assetRepository: {} as ControlPlaneDependencies["assetRepository"],
    authorizationPolicy: createMembershipAuthorizationPolicy(database),
    credentialRecoveryAuthorizationService:
      {} as ControlPlaneDependencies["credentialRecoveryAuthorizationService"],
    credentialRevocationService: {} as ControlPlaneDependencies["credentialRevocationService"],
    devicePresenceRepository: repository,
    registrationMaterialIssuanceService:
      {} as ControlPlaneDependencies["registrationMaterialIssuanceService"],
    siteRepository: {} as ControlPlaneDependencies["siteRepository"],
    trustedPrincipalResolver: () => principalId,
  });
}

const principalId = "11111111-1111-4111-8111-111111111111";
const deviceId = "22222222-2222-4222-8222-222222222222";
const presence: DevicePresence = {
  assetId: "33333333-3333-4333-8333-333333333333",
  deviceId,
  evaluatedAt: new Date("2026-08-05T12:00:00.000Z"),
  lastHeartbeatReceivedAt: new Date("2026-08-05T11:59:00.000Z"),
  organizationId: "44444444-4444-4444-8444-444444444444",
  status: "online",
  statusReason: null,
};

function expectedPresenceJson() {
  return {
    assetId: presence.assetId,
    deviceId: presence.deviceId,
    evaluatedAt: "2026-08-05T12:00:00.000Z",
    lastHeartbeatReceivedAt: "2026-08-05T11:59:00.000Z",
    organizationId: presence.organizationId,
    status: "online",
    statusReason: null,
  };
}

describe("device presence HTTP boundary", () => {
  it("returns the authorized collection and rejects client-supplied query scope", async () => {
    const repository = new RecordingPresenceRepository([presence], presence);
    const app = createPresenceApp(repository, principalId, true);

    try {
      const success = await app.inject({ method: "GET", url: "/device-presences" });
      const unexpectedQuery = await app.inject({
        method: "GET",
        url: `/device-presences?organizationId=${presence.organizationId}`,
      });

      expect(success.statusCode).toBe(200);
      expect(success.json()).toEqual([expectedPresenceJson()]);
      expect(unexpectedQuery.statusCode).toBe(400);
      expect(unexpectedQuery.json()).toEqual({ error: "invalid request" });
      expect(repository.listCalls).toEqual([principalId]);
    } finally {
      await app.close();
    }
  });

  it("enforces operator authentication and current membership before collection access", async () => {
    const repository = new RecordingPresenceRepository([presence], presence);
    const unauthenticatedApp = createPresenceApp(repository, undefined, true);
    const forbiddenApp = createPresenceApp(repository, principalId, false);

    try {
      const [unauthenticated, forbidden] = await Promise.all([
        unauthenticatedApp.inject({ method: "GET", url: "/device-presences" }),
        forbiddenApp.inject({ method: "GET", url: "/device-presences" }),
      ]);

      expect(unauthenticated.statusCode).toBe(401);
      expect(unauthenticated.json()).toEqual({ error: "unauthenticated" });
      expect(forbidden.statusCode).toBe(403);
      expect(forbidden.json()).toEqual({ error: "forbidden" });
      expect(repository.listCalls).toEqual([]);
    } finally {
      await Promise.all([unauthenticatedApp.close(), forbiddenApp.close()]);
    }
  });

  it("returns direct presence through a validated device identifier", async () => {
    const repository = new RecordingPresenceRepository([presence], presence);
    const app = createPresenceApp(repository, principalId, true);

    try {
      const success = await app.inject({ method: "GET", url: `/device-presences/${deviceId}` });
      const malformed = await app.inject({
        method: "GET",
        url: "/device-presences/not-a-uuid",
      });
      const unexpectedQuery = await app.inject({
        method: "GET",
        url: `/device-presences/${deviceId}?organizationId=${presence.organizationId}`,
      });

      expect(success.statusCode).toBe(200);
      expect(success.json()).toEqual(expectedPresenceJson());
      for (const response of [malformed, unexpectedQuery]) {
        expect(response.statusCode).toBe(400);
        expect(response.json()).toEqual({ error: "invalid request" });
      }
      expect(repository.directCalls).toEqual([{ deviceId, principalId }]);
    } finally {
      await app.close();
    }
  });

  it("uses the same generic absence response for a direct device not visible to the repository", async () => {
    const repository = new RecordingPresenceRepository([], undefined);
    const app = createPresenceApp(repository, principalId, true);

    try {
      const response = await app.inject({ method: "GET", url: `/device-presences/${deviceId}` });

      expect(response.statusCode).toBe(404);
      expect(response.json()).toEqual({ error: "not found" });
      expect(repository.directCalls).toEqual([{ deviceId, principalId }]);
    } finally {
      await app.close();
    }
  });
});
