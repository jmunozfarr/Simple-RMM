import { describe, expect, it } from "vitest";

import { createApp, type ControlPlaneDependencies } from "../../src/app.js";
import type {
  CreateRemoteJobInput,
  RemoteJob,
  RemoteJobAuditEvent,
  RemoteJobResolution,
  RemoteJobReviewDecision,
  RemoteJobStore,
  RemoteJobTransitionResult,
} from "../../src/remote-jobs/repository.js";
import {
  createMembershipAuthorizationPolicy,
  type AuthorizationScope,
} from "../../src/tenant-authorization/policy.js";

import { MembershipDatabase } from "./support.js";

const userId = "11111111-1111-4111-8111-111111111111";
const organizationId = "22222222-2222-4222-8222-222222222222";
const jobId = "33333333-3333-4333-8333-333333333333";
const now = Date.parse("2026-11-29T12:00:00.000Z");

const job: RemoteJob = {
  approvalRequired: true,
  assetId: "44444444-4444-4444-8444-444444444444",
  claimedAt: null,
  completedAt: null,
  correlationId: "55555555-5555-4555-8555-555555555555",
  createdAt: new Date(now),
  createdByUserId: userId,
  createdWithRole: "operator",
  deviceAssetBindingId: "66666666-6666-4666-8666-666666666666",
  deviceId: "77777777-7777-4777-8777-777777777777",
  executionStartedAt: null,
  expired: false,
  expiresAt: new Date(now + 3_600_000),
  id: jobId,
  organizationId,
  resolution: null,
  resolutionReason: null,
  resolvedAt: null,
  resolvedByUserId: null,
  result: null,
  reviewReason: null,
  reviewedAt: null,
  reviewedByUserId: null,
  revocationReason: null,
  revokedAt: null,
  revokedByUserId: null,
  runbookId: "88888888-8888-4888-8888-888888888888",
  runbookVersion: 1,
  state: "pending_approval",
  updatedAt: new Date(now),
};

const createdEvent: RemoteJobAuditEvent = {
  actor: { role: "operator", type: "user", userId },
  authorizationContext: "current-organization-membership",
  correlationId: job.correlationId,
  eventType: "created",
  fromState: null,
  id: "99999999-9999-4999-8999-999999999999",
  occurredAt: new Date(now),
  outcome: "succeeded",
  reason: null,
  toState: "pending_approval",
};

const validCreateBody = {
  assetId: job.assetId,
  deviceId: job.deviceId,
  expiresAt: "2026-11-29T13:00:00.000Z",
  runbookId: job.runbookId,
  runbookVersion: 1,
};

interface RecordedCall {
  readonly arguments_: readonly unknown[];
  readonly method: string;
  readonly roles: readonly string[];
}

function createStore(
  overrides: Partial<{
    create: RemoteJob | undefined;
    resolve: RemoteJobTransitionResult;
    review: RemoteJobTransitionResult;
    revoke: RemoteJobTransitionResult;
  }> = {},
) {
  const calls: RecordedCall[] = [];
  const record = (method: string, scope: AuthorizationScope, ...arguments_: unknown[]): void => {
    calls.push({ arguments_, method, roles: [...scope.allowedRoles] });
  };
  const store: RemoteJobStore = {
    create: (scope: AuthorizationScope, input: CreateRemoteJobInput) => {
      record("create", scope, input);
      return Promise.resolve("create" in overrides ? overrides.create : job);
    },
    createOnce: () => Promise.reject(new Error("a JSON route used the console's creation")),
    findById: (scope: AuthorizationScope, id: string) => {
      record("findById", scope, id);
      return Promise.resolve(id === jobId ? job : undefined);
    },
    // The console's reads; the JSON routes never use them.
    findWithViewerRole: () => Promise.reject(new Error("a JSON route read the console's job")),
    list: (scope: AuthorizationScope) => {
      record("list", scope);
      return Promise.resolve([job]);
    },
    listAuditEvents: (scope: AuthorizationScope, id: string) => {
      record("listAuditEvents", scope, id);
      return Promise.resolve(id === jobId ? [createdEvent] : undefined);
    },
    listAuditEventsWithActorNames: () =>
      Promise.reject(new Error("a JSON route read the console's history")),
    listViewerOrganizations: () =>
      Promise.reject(new Error("a JSON route read the console's organizations")),
    listRecentForDevice: () => Promise.reject(new Error("a JSON route read a device's jobs")),
    listAwaitingResolution: () => Promise.reject(new Error("a JSON route read the overview")),
    listAwaitingReview: () => Promise.reject(new Error("a JSON route read the overview")),
    listOwnAwaitingApproval: () => Promise.reject(new Error("a JSON route read the overview")),
    listWithNames: () => Promise.reject(new Error("a JSON route read the console's list")),
    resolve: (
      scope: AuthorizationScope,
      id: string,
      resolution: RemoteJobResolution,
      reason: string,
    ) => {
      record("resolve", scope, id, resolution, reason);
      return Promise.resolve(overrides.resolve ?? { job, outcome: "changed" });
    },
    review: (
      scope: AuthorizationScope,
      id: string,
      decision: RemoteJobReviewDecision,
      reason: string | undefined,
    ) => {
      record("review", scope, id, decision, reason);
      return Promise.resolve(overrides.review ?? { job, outcome: "changed" });
    },
    revoke: (scope: AuthorizationScope, id: string, reason: string | undefined) => {
      record("revoke", scope, id, reason);
      return Promise.resolve(overrides.revoke ?? { job, outcome: "changed" });
    },
  };
  return { calls, store };
}

function createTestApp(
  store: RemoteJobStore,
  options: { hasMembership?: boolean; resolver?: () => string | undefined } = {},
) {
  const database = new MembershipDatabase(options.hasMembership ?? true);
  return createApp({
    assetRepository: {} as ControlPlaneDependencies["assetRepository"],
    authorizationPolicy: createMembershipAuthorizationPolicy(database),
    credentialRecoveryAuthorizationService:
      {} as ControlPlaneDependencies["credentialRecoveryAuthorizationService"],
    credentialRevocationService: {} as ControlPlaneDependencies["credentialRevocationService"],
    registrationMaterialIssuanceService:
      {} as ControlPlaneDependencies["registrationMaterialIssuanceService"],
    remoteJobRepository: store,
    siteRepository: {} as ControlPlaneDependencies["siteRepository"],
    trustedPrincipalResolver: options.resolver ?? (() => userId),
  });
}

describe("remote job routes", () => {
  it("creates a job with the request's target and the creator's allowed roles", async () => {
    const { calls, store } = createStore();
    const app = createTestApp(store);
    try {
      const response = await app.inject({
        method: "POST",
        payload: { ...validCreateBody, expiresAt: new Date(Date.now() + 3_600_000).toISOString() },
        url: `/organizations/${organizationId}/remote-jobs`,
      });

      expect(response.statusCode).toBe(201);
      expect(response.headers["cache-control"]).toBe("no-store");
      expect(response.json()).toEqual(JSON.parse(JSON.stringify(job)));
      expect(calls).toHaveLength(1);
      expect(calls[0]?.method).toBe("create");
      expect(calls[0]?.roles).toEqual(["administrator", "operator"]);
      expect(calls[0]?.arguments_[0]).toEqual(
        expect.objectContaining({ assetId: job.assetId, organizationId, runbookVersion: 1 }),
      );
    } finally {
      await app.close();
    }
  });

  it("rejects malformed bodies and expiries outside the next 24 hours without calling the store", async () => {
    const { calls, store } = createStore();
    const app = createTestApp(store);
    const inOneHour = new Date(Date.now() + 3_600_000).toISOString();
    try {
      for (const payload of [
        {},
        { ...validCreateBody, expiresAt: inOneHour, extra: true },
        { ...validCreateBody, expiresAt: inOneHour, runbookVersion: 1.5 },
        { ...validCreateBody, expiresAt: inOneHour, runbookVersion: "1" },
        { ...validCreateBody, expiresAt: inOneHour, deviceId: "not-a-uuid" },
        { ...validCreateBody, expiresAt: "2026-11-29T13:00:00Z" },
        { ...validCreateBody, expiresAt: new Date(Date.now() - 60_000).toISOString() },
        { ...validCreateBody, expiresAt: new Date(Date.now() + 25 * 3_600_000).toISOString() },
      ]) {
        const response = await app.inject({
          method: "POST",
          payload,
          url: `/organizations/${organizationId}/remote-jobs`,
        });
        expect(response.statusCode, JSON.stringify(payload)).toBe(400);
      }
      expect(calls).toHaveLength(0);
    } finally {
      await app.close();
    }
  });

  it("answers 404 when the target, binding or runbook version is not valid for the organization", async () => {
    const { store } = createStore({ create: undefined });
    const app = createTestApp(store);
    try {
      const response = await app.inject({
        method: "POST",
        payload: { ...validCreateBody, expiresAt: new Date(Date.now() + 3_600_000).toISOString() },
        url: `/organizations/${organizationId}/remote-jobs`,
      });
      expect(response.statusCode).toBe(404);
    } finally {
      await app.close();
    }
  });

  it("reviews with administrator scope only and maps every outcome", async () => {
    for (const [result, status] of [
      [{ job, outcome: "changed" }, 200],
      [{ outcome: "conflict" }, 409],
      [{ outcome: "forbidden" }, 403],
      [{ outcome: "not-found" }, 404],
    ] as const) {
      for (const decision of ["approve", "reject"] as const) {
        const { calls, store } = createStore({ review: result });
        const app = createTestApp(store);
        try {
          const response = await app.inject({
            method: "POST",
            payload: { reason: "  Checked with the site  " },
            url: `/remote-jobs/${jobId}/${decision}`,
          });
          expect(response.statusCode).toBe(status);
          expect(calls[0]?.roles).toEqual(["administrator"]);
          expect(calls[0]?.arguments_).toEqual([jobId, decision, "Checked with the site"]);
        } finally {
          await app.close();
        }
      }
    }
  });

  it("revokes idempotently with the roles allowed to revoke", async () => {
    const { calls, store } = createStore({ revoke: { job, outcome: "unchanged" } });
    const app = createTestApp(store);
    try {
      const response = await app.inject({ method: "POST", url: `/remote-jobs/${jobId}/revoke` });
      expect(response.statusCode).toBe(200);
      expect(calls[0]?.roles).toEqual(["administrator", "operator"]);
      expect(calls[0]?.arguments_).toEqual([jobId, undefined]);
    } finally {
      await app.close();
    }
  });

  it("answers 409 when revocation comes after execution start", async () => {
    const { store } = createStore({ revoke: { outcome: "late" } });
    const app = createTestApp(store);
    try {
      const response = await app.inject({ method: "POST", url: `/remote-jobs/${jobId}/revoke` });
      expect(response.statusCode).toBe(409);
      expect(response.json()).toEqual({ error: "execution already started" });
    } finally {
      await app.close();
    }
  });

  it("resolves with administrator scope only and maps every outcome", async () => {
    for (const [result, status, body] of [
      [{ job, outcome: "changed" }, 200, JSON.parse(JSON.stringify(job)) as unknown],
      [{ job, outcome: "unchanged" }, 200, JSON.parse(JSON.stringify(job)) as unknown],
      [{ outcome: "conflict" }, 409, { error: "conflict" }],
      [{ outcome: "not-expired" }, 409, { error: "job has not expired" }],
      [{ outcome: "not-found" }, 404, { error: "not found" }],
    ] as const) {
      const { calls, store } = createStore({ resolve: result });
      const app = createTestApp(store);
      try {
        const response = await app.inject({
          method: "POST",
          payload: {
            reason: "  Checked on site: service restarted  ",
            resolution: "effect-applied",
          },
          url: `/remote-jobs/${jobId}/resolve`,
        });
        expect(response.statusCode, result.outcome).toBe(status);
        expect(response.headers["cache-control"]).toBe("no-store");
        expect(response.json()).toEqual(body);
        expect(calls).toEqual([
          {
            arguments_: [jobId, "effect-applied", "Checked on site: service restarted"],
            method: "resolve",
            roles: ["administrator"],
          },
        ]);
      } finally {
        await app.close();
      }
    }
  });

  it("requires a resolution and a reason, and denies non-members", async () => {
    const { calls, store } = createStore();
    const app = createTestApp(store);
    const anonymous = createTestApp(store, { resolver: () => undefined });
    const nonMember = createTestApp(store, { hasMembership: false });
    const valid = { reason: "Asset replaced", resolution: "unverified" };
    try {
      for (const [url, payload] of [
        [`/remote-jobs/${jobId}/resolve`, undefined],
        [`/remote-jobs/${jobId}/resolve`, {}],
        [`/remote-jobs/${jobId}/resolve`, { resolution: "effect-applied" }],
        [`/remote-jobs/${jobId}/resolve`, { reason: "Asset replaced" }],
        [`/remote-jobs/${jobId}/resolve`, { ...valid, reason: "   " }],
        [`/remote-jobs/${jobId}/resolve`, { ...valid, reason: "x".repeat(1_025) }],
        // PostgreSQL cannot store a null character.
        [`/remote-jobs/${jobId}/resolve`, { ...valid, reason: "Asset\0replaced" }],
        [`/remote-jobs/${jobId}/resolve`, { ...valid, resolution: "succeeded" }],
        [`/remote-jobs/${jobId}/resolve`, { ...valid, resolution: ["unverified"] }],
        [`/remote-jobs/${jobId}/resolve`, { ...valid, result: { simulatedEffect: "recorded" } }],
        [`/remote-jobs/${jobId}/resolve?force=true`, valid],
        ["/remote-jobs/not-a-uuid/resolve", valid],
      ] as const) {
        const response = await app.inject({
          method: "POST",
          ...(payload === undefined ? {} : { payload }),
          url,
        });
        expect(response.statusCode, `${url} ${JSON.stringify(payload)}`).toBe(400);
      }
      expect(calls).toHaveLength(0);

      for (const resolution of ["effect-applied", "effect-not-applied", "unverified"]) {
        const response = await app.inject({
          method: "POST",
          payload: { ...valid, resolution },
          url: `/remote-jobs/${jobId}/resolve`,
        });
        expect(response.statusCode, resolution).toBe(200);
      }
      expect(calls.map((call) => call.arguments_[1])).toEqual([
        "effect-applied",
        "effect-not-applied",
        "unverified",
      ]);

      const url = `/remote-jobs/${jobId}/resolve`;
      expect((await anonymous.inject({ method: "POST", payload: valid, url })).statusCode).toBe(
        401,
      );
      expect((await nonMember.inject({ method: "POST", payload: valid, url })).statusCode).toBe(
        403,
      );
      expect(calls).toHaveLength(3);
    } finally {
      await Promise.all([app.close(), anonymous.close(), nonMember.close()]);
    }
  });

  it("rejects invalid decision bodies and identifiers", async () => {
    const { calls, store } = createStore();
    const app = createTestApp(store);
    try {
      for (const [url, payload] of [
        [`/remote-jobs/${jobId}/approve`, { reason: "" }],
        [`/remote-jobs/${jobId}/reject`, { reason: "x".repeat(1_025) }],
        // PostgreSQL cannot store a null character.
        [`/remote-jobs/${jobId}/approve`, { reason: "Asset\0checked" }],
        [`/remote-jobs/${jobId}/reject`, { reason: "Asset\0checked" }],
        [`/remote-jobs/${jobId}/revoke`, { reason: "Asset\0checked" }],
        [`/remote-jobs/${jobId}/revoke`, { reason: "ok", extra: true }],
        ["/remote-jobs/not-a-uuid/revoke", undefined],
      ] as const) {
        const response = await app.inject({
          method: "POST",
          ...(payload === undefined ? {} : { payload }),
          url,
        });
        expect(response.statusCode, url).toBe(400);
      }
      expect(calls).toHaveLength(0);
    } finally {
      await app.close();
    }
  });

  it("reads jobs through the store and denies unauthenticated and non-member requests", async () => {
    const { store } = createStore();
    const app = createTestApp(store);
    const anonymous = createTestApp(store, { resolver: () => undefined });
    const nonMember = createTestApp(store, { hasMembership: false });
    try {
      expect((await app.inject({ method: "GET", url: "/remote-jobs" })).json()).toHaveLength(1);
      expect((await app.inject({ method: "GET", url: `/remote-jobs/${jobId}` })).statusCode).toBe(
        200,
      );
      expect(
        (await app.inject({ method: "GET", url: `/remote-jobs/${organizationId}` })).statusCode,
      ).toBe(404);
      expect((await anonymous.inject({ method: "GET", url: "/remote-jobs" })).statusCode).toBe(401);
      expect((await nonMember.inject({ method: "GET", url: "/remote-jobs" })).statusCode).toBe(403);
    } finally {
      await Promise.all([app.close(), anonymous.close(), nonMember.close()]);
    }
  });

  it("reads a job's audit timeline with read scope, and 404 for jobs it cannot see", async () => {
    const { calls, store } = createStore();
    const app = createTestApp(store);
    const anonymous = createTestApp(store, { resolver: () => undefined });
    const nonMember = createTestApp(store, { hasMembership: false });
    try {
      const response = await app.inject({
        method: "GET",
        url: `/remote-jobs/${jobId}/audit-events`,
      });
      expect(response.statusCode).toBe(200);
      expect(response.headers["cache-control"]).toBe("no-store");
      expect(response.json()).toEqual([JSON.parse(JSON.stringify(createdEvent))]);
      expect(calls).toEqual([
        { arguments_: [jobId], method: "listAuditEvents", roles: ["administrator", "operator"] },
      ]);

      expect(
        (await app.inject({ method: "GET", url: `/remote-jobs/${organizationId}/audit-events` }))
          .statusCode,
      ).toBe(404);
      for (const url of [
        "/remote-jobs/not-a-uuid/audit-events",
        `/remote-jobs/${jobId}/audit-events?eventType=created`,
      ]) {
        expect((await app.inject({ method: "GET", url })).statusCode, url).toBe(400);
      }
      expect(calls).toHaveLength(2);
      expect(
        (await anonymous.inject({ method: "GET", url: `/remote-jobs/${jobId}/audit-events` }))
          .statusCode,
      ).toBe(401);
      expect(
        (await nonMember.inject({ method: "GET", url: `/remote-jobs/${jobId}/audit-events` }))
          .statusCode,
      ).toBe(403);
    } finally {
      await Promise.all([app.close(), anonymous.close(), nonMember.close()]);
    }
  });
});
