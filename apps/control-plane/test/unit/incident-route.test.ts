import type { FastifyInstance } from "fastify";
import { describe, expect, it } from "vitest";

import { createApp, type ControlPlaneDependencies } from "../../src/app.js";
import type { IncidentDetail, IncidentRepository } from "../../src/incidents/repository.js";
import {
  IncidentTransitionConflictError,
  type IncidentService,
  type IncidentSummary,
} from "../../src/incidents/service.js";
import {
  createMembershipAuthorizationPolicy,
  type AuthorizationScope,
} from "../../src/tenant-authorization/policy.js";

import { MembershipDatabase } from "./support.js";

const actorId = "11111111-1111-4111-8111-111111111111";
const organizationId = "22222222-2222-4222-8222-222222222222";
const assetId = "33333333-3333-4333-8333-333333333333";
const deviceId = "44444444-4444-4444-8444-444444444444";
const bindingId = "55555555-5555-4555-8555-555555555555";
const incidentId = "66666666-6666-4666-8666-666666666666";

const incident: IncidentSummary = {
  assetId,
  createdAt: new Date("2026-08-23T02:30:00.000Z"),
  createdByUserId: actorId,
  deviceAssetBindingId: bindingId,
  deviceId,
  id: incidentId,
  organizationId,
  state: "open",
  summary: "Disk replacement follow-up",
  updatedAt: new Date("2026-08-23T02:30:00.000Z"),
};

const detail: IncidentDetail = {
  ...incident,
  history: [],
};

type IncidentReadRepository = Pick<
  IncidentRepository,
  | "findById"
  | "findWithNames"
  | "list"
  | "listUnresolved"
  | "listUnresolvedForDevice"
  | "listViewerOrganizations"
  | "listWithNames"
>;

class RecordingIncidentRepository implements IncidentReadRepository {
  readonly directCalls: Array<{ readonly incidentId: string; readonly principalId: string }> = [];
  readonly listCalls: string[] = [];

  constructor(
    private readonly listResult: readonly IncidentSummary[],
    private readonly directResult: IncidentDetail | undefined,
  ) {}

  list(scope: AuthorizationScope): Promise<IncidentSummary[]> {
    this.listCalls.push(scope.principalId);
    return Promise.resolve([...this.listResult]);
  }

  findById(
    scope: AuthorizationScope,
    requestedIncidentId: string,
  ): Promise<IncidentDetail | undefined> {
    this.directCalls.push({ incidentId: requestedIncidentId, principalId: scope.principalId });
    return Promise.resolve(this.directResult);
  }

  // The JSON routes never read the console's names or organizations.
  findWithNames(): Promise<undefined> {
    return Promise.reject(new Error("a JSON route read the console's incident page"));
  }

  listViewerOrganizations(): Promise<[]> {
    return Promise.reject(new Error("a JSON route read the console's organizations"));
  }

  listWithNames(): Promise<[]> {
    return Promise.reject(new Error("a JSON route read the console's list"));
  }

  listUnresolvedForDevice(): Promise<never> {
    return Promise.reject(new Error("a JSON route read a device's incidents"));
  }

  listUnresolved(): Promise<never> {
    return Promise.reject(new Error("a JSON route read the overview's incidents"));
  }
}

class RecordingIncidentService implements Pick<
  IncidentService,
  "create" | "createOnce" | "transition"
> {
  readonly createCalls: Array<{ readonly input: unknown; readonly principalId: string }> = [];
  readonly transitionCalls: Array<{ readonly input: unknown; readonly principalId: string }> = [];

  constructor(
    private readonly createResult: IncidentSummary | undefined,
    private readonly transitionResult: IncidentSummary | undefined | Error,
  ) {}

  create(scope: AuthorizationScope, input: unknown): Promise<IncidentSummary | undefined> {
    this.createCalls.push({ input, principalId: scope.principalId });
    return Promise.resolve(this.createResult);
  }

  // The JSON routes never record with a form's request identifier.
  createOnce(): Promise<never> {
    return Promise.reject(new Error("a JSON route recorded an incident once"));
  }

  transition(scope: AuthorizationScope, input: unknown): Promise<IncidentSummary | undefined> {
    this.transitionCalls.push({ input, principalId: scope.principalId });
    return this.transitionResult instanceof Error
      ? Promise.reject(this.transitionResult)
      : Promise.resolve(this.transitionResult);
  }
}

function createIncidentApp(
  repository: IncidentReadRepository,
  service: Pick<IncidentService, "create" | "createOnce" | "transition">,
  resolvedPrincipalId: string | undefined,
  hasMembership: boolean,
  actions: string[] = [],
): FastifyInstance {
  const membershipPolicy = createMembershipAuthorizationPolicy(
    new MembershipDatabase(hasMembership),
  );
  const authorizationPolicy: ControlPlaneDependencies["authorizationPolicy"] = {
    authorize(principal, action) {
      actions.push(action);
      return membershipPolicy.authorize(principal, action);
    },
  };

  return createApp({
    assetRepository: {} as ControlPlaneDependencies["assetRepository"],
    authorizationPolicy,
    credentialRecoveryAuthorizationService:
      {} as ControlPlaneDependencies["credentialRecoveryAuthorizationService"],
    credentialRevocationService: {} as ControlPlaneDependencies["credentialRevocationService"],
    incidentRepository: repository,
    incidentService: service,
    registrationMaterialIssuanceService:
      {} as ControlPlaneDependencies["registrationMaterialIssuanceService"],
    siteRepository: {} as ControlPlaneDependencies["siteRepository"],
    trustedPrincipalResolver: () => resolvedPrincipalId,
  });
}

describe("incident HTTP boundary", () => {
  it("enforces separate incident actions, strict request contracts, and no-store responses", async () => {
    const repository = new RecordingIncidentRepository([incident], detail);
    const service = new RecordingIncidentService(incident, { ...incident, state: "acknowledged" });
    const actions: string[] = [];
    const app = createIncidentApp(repository, service, actorId, true, actions);

    try {
      const [collection, direct, created, transitioned, singular, invalid, malformed] =
        await Promise.all([
          app.inject({ method: "GET", url: "/incidents" }),
          app.inject({ method: "GET", url: `/incidents/${incidentId}` }),
          app.inject({
            method: "POST",
            url: `/organizations/${organizationId}/incidents`,
            payload: { assetId, deviceId, summary: "Disk replacement follow-up" },
          }),
          app.inject({
            method: "POST",
            url: `/incidents/${incidentId}/transitions`,
            payload: { expectedState: "open", state: "acknowledged" },
          }),
          app.inject({
            method: "POST",
            url: `/incidents/${incidentId}/transition`,
            payload: { expectedState: "open", state: "acknowledged" },
          }),
          app.inject({ method: "GET", url: `/incidents?organizationId=${organizationId}` }),
          app.inject({
            headers: { "content-type": "application/json" },
            method: "POST",
            payload: '{"assetId":',
            url: `/organizations/${organizationId}/incidents`,
          }),
        ]);

      expect(collection.statusCode).toBe(200);
      expect(collection.json()).toEqual([
        expect.objectContaining({ id: incidentId, state: "open" }),
      ]);
      expect(collection.headers["cache-control"]).toBe("no-store");
      expect(direct.statusCode).toBe(200);
      expect(direct.json()).toEqual(expect.objectContaining({ id: incidentId, history: [] }));
      expect(direct.headers["cache-control"]).toBe("no-store");
      expect(created.statusCode).toBe(201);
      expect(created.json()).toEqual(expect.objectContaining({ id: incidentId, state: "open" }));
      expect(created.headers["cache-control"]).toBe("no-store");
      expect(transitioned.statusCode).toBe(200);
      expect(transitioned.json()).toEqual(
        expect.objectContaining({ id: incidentId, state: "acknowledged" }),
      );
      expect(transitioned.headers["cache-control"]).toBe("no-store");
      expect(singular.statusCode).toBe(404);
      expect(invalid.statusCode).toBe(400);
      expect(invalid.json()).toEqual({ error: "invalid request" });
      expect(invalid.headers["cache-control"]).toBe("no-store");
      expect(malformed.statusCode).toBe(400);
      expect(malformed.json()).toEqual({ error: "invalid request" });
      expect(malformed.headers["cache-control"]).toBe("no-store");
      expect(actions.sort()).toEqual([
        "incident:create",
        "incident:read",
        "incident:read",
        "incident:read",
        "incident:transition",
      ]);
      expect(repository.listCalls).toEqual([actorId]);
      expect(repository.directCalls).toEqual([{ incidentId, principalId: actorId }]);
      expect(service.createCalls).toEqual([
        {
          input: { assetId, deviceId, organizationId, summary: "Disk replacement follow-up" },
          principalId: actorId,
        },
      ]);
      expect(service.transitionCalls).toEqual([
        {
          input: { expectedState: "open", incidentId, state: "acknowledged" },
          principalId: actorId,
        },
      ]);
    } finally {
      await app.close();
    }
  });

  it("refuses a summary with a null character, which PostgreSQL cannot store", async () => {
    const service = new RecordingIncidentService(incident, incident);
    const repository = new RecordingIncidentRepository([incident], detail);
    const app = createIncidentApp(repository, service, actorId, true);

    try {
      const response = await app.inject({
        method: "POST",
        payload: { assetId, summary: "Disk\0replacement" },
        url: `/organizations/${organizationId}/incidents`,
      });

      expect(response.statusCode).toBe(400);
      expect(response.json()).toEqual({ error: "invalid request" });
      expect(service.createCalls).toEqual([]);
    } finally {
      await app.close();
    }
  });

  it("denies access before repositories, hides unavailable records, and reports conflicts without audit leaks", async () => {
    const repository = new RecordingIncidentRepository([], undefined);
    const service = new RecordingIncidentService(undefined, new IncidentTransitionConflictError());
    const unauthenticated = createIncidentApp(repository, service, undefined, true);
    const forbidden = createIncidentApp(repository, service, actorId, false);
    const member = createIncidentApp(repository, service, actorId, true);

    try {
      const [notAuthenticated, notAuthorized, hidden, conflict] = await Promise.all([
        unauthenticated.inject({ method: "GET", url: "/incidents" }),
        forbidden.inject({
          method: "POST",
          url: `/organizations/${organizationId}/incidents`,
          payload: {},
        }),
        member.inject({ method: "GET", url: `/incidents/${incidentId}` }),
        member.inject({
          method: "POST",
          url: `/incidents/${incidentId}/transitions`,
          payload: { expectedState: "open", state: "acknowledged" },
        }),
      ]);

      expect(notAuthenticated.statusCode).toBe(401);
      expect(notAuthorized.statusCode).toBe(403);
      expect(hidden.statusCode).toBe(404);
      expect(hidden.json()).toEqual({ error: "not found" });
      expect(hidden.headers["cache-control"]).toBe("no-store");
      expect(conflict.statusCode).toBe(409);
      expect(conflict.json()).toEqual({ error: "conflict" });
      expect(conflict.headers["cache-control"]).toBe("no-store");
      expect(repository.listCalls).toEqual([]);
      expect(repository.directCalls).toEqual([{ incidentId, principalId: actorId }]);
      expect(service.createCalls).toEqual([]);
      expect(service.transitionCalls).toEqual([
        {
          input: { expectedState: "open", incidentId, state: "acknowledged" },
          principalId: actorId,
        },
      ]);
    } finally {
      await Promise.all([unauthenticated.close(), forbidden.close(), member.close()]);
    }
  });
});
