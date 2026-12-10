import type { FastifyInstance } from "fastify";
import { describe, expect, it } from "vitest";

import { createApp, type ControlPlaneDependencies } from "../../src/app.js";
import { CONSOLE_CONTENT_SECURITY_POLICY } from "../../src/console/reply.js";
import type { RunbookCatalogEntry, RunbookCatalogReader } from "../../src/runbooks/repository.js";
import {
  createMembershipAuthorizationPolicy,
  type AuthorizationScope,
} from "../../src/tenant-authorization/policy.js";

import { MembershipDatabase } from "./support.js";

const actorId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const runbookId = "11111111-1111-4111-8111-111111111111";

const activeRunbook: RunbookCatalogEntry = {
  approvalRequired: false,
  eligibility: { state: "active" },
  inputContract: { key: "collect-service-health-input", revision: 1 },
  operation: { key: "collect-service-health", revision: 1 },
  publishedAt: "2026-08-24T12:00:00.000Z",
  resultContract: { key: "collect-service-health-result", revision: 1 },
  runbookId,
  runbookKey: "collect-service-health",
  schemaVersion: 1,
  summary: "Collect bounded service health facts",
  title: "Collect service health",
  version: 1,
};

const withdrawnRunbook: RunbookCatalogEntry = {
  ...activeRunbook,
  approvalRequired: true,
  eligibility: {
    reason: "Unsafe operation contract",
    state: "withdrawn",
    withdrawnAt: "2026-08-24T13:00:00.000Z",
  },
  version: 2,
};

class RecordingRunbookRepository implements RunbookCatalogReader {
  readonly exactCalls: Array<{
    readonly principalId: string;
    readonly runbookId: string;
    readonly version: number;
  }> = [];
  readonly listCalls: string[] = [];
  readonly catalogueCalls: string[] = [];

  constructor(
    private readonly listResult: readonly RunbookCatalogEntry[],
    private readonly exactResult: RunbookCatalogEntry | undefined,
    private readonly failure?: Error,
  ) {}

  listActive(scope: AuthorizationScope): Promise<readonly RunbookCatalogEntry[]> {
    this.listCalls.push(scope.principalId);
    return this.failure === undefined
      ? Promise.resolve(this.listResult)
      : Promise.reject(this.failure);
  }

  listCatalogue(scope: AuthorizationScope): Promise<readonly RunbookCatalogEntry[]> {
    this.catalogueCalls.push(scope.principalId);
    return this.failure === undefined
      ? Promise.resolve(this.listResult)
      : Promise.reject(this.failure);
  }

  findExact(
    scope: AuthorizationScope,
    requestedRunbookId: string,
    version: number,
  ): Promise<RunbookCatalogEntry | undefined> {
    this.exactCalls.push({
      principalId: scope.principalId,
      runbookId: requestedRunbookId,
      version,
    });
    return this.failure === undefined
      ? Promise.resolve(this.exactResult)
      : Promise.reject(this.failure);
  }
}

function createRunbookApp(
  repository: RunbookCatalogReader,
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
    registrationMaterialIssuanceService:
      {} as ControlPlaneDependencies["registrationMaterialIssuanceService"],
    runbookRepository: repository,
    siteRepository: {} as ControlPlaneDependencies["siteRepository"],
    trustedPrincipalResolver: () => resolvedPrincipalId,
  });
}

function expectNoStore(response: { readonly headers: Record<string, unknown> }): void {
  expect(response.headers["cache-control"]).toBe("no-store");
}

describe("runbook catalogue HTTP boundary", () => {
  it("returns the exact active list and exact withdrawn version under runbook:read", async () => {
    const repository = new RecordingRunbookRepository([activeRunbook], withdrawnRunbook);
    const actions: string[] = [];
    const app = createRunbookApp(repository, actorId, true, actions);

    try {
      const [list, exact] = await Promise.all([
        app.inject({ method: "GET", url: "/runbooks" }),
        app.inject({ method: "GET", url: `/runbooks/${runbookId}/versions/2` }),
      ]);

      expect(list.statusCode).toBe(200);
      expect(list.json()).toEqual([activeRunbook]);
      expectNoStore(list);
      expect(exact.statusCode).toBe(200);
      expect(exact.json()).toEqual(withdrawnRunbook);
      expectNoStore(exact);
      expect(actions).toEqual(["runbook:read", "runbook:read"]);
      expect(repository.listCalls).toEqual([actorId]);
      expect(repository.exactCalls).toEqual([{ principalId: actorId, runbookId, version: 2 }]);
    } finally {
      await app.close();
    }
  });

  it("strictly rejects query, body, noncanonical UUID, and noncanonical version inputs", async () => {
    const repository = new RecordingRunbookRepository([], undefined);
    const app = createRunbookApp(repository, actorId, true);

    try {
      const responses = await Promise.all([
        app.inject({ method: "GET", url: "/runbooks?organizationId=anything" }),
        app.inject({
          headers: { "content-type": "application/json" },
          method: "GET",
          payload: { extra: true },
          url: "/runbooks",
        }),
        app.inject({ method: "GET", url: `/runbooks/${actorId.toUpperCase()}/versions/1` }),
        app.inject({ method: "GET", url: "/runbooks/not-a-uuid/versions/1" }),
        app.inject({ method: "GET", url: `/runbooks/${runbookId}/versions/0` }),
        app.inject({ method: "GET", url: `/runbooks/${runbookId}/versions/01` }),
        app.inject({ method: "GET", url: `/runbooks/${runbookId}/versions/1.0` }),
        app.inject({ method: "GET", url: `/runbooks/${runbookId}%0A/versions/1` }),
        app.inject({ method: "GET", url: `/runbooks/${runbookId}/versions/1%0A` }),
        app.inject({ method: "GET", url: `/runbooks/${runbookId}/versions/1%0D` }),
        app.inject({ method: "GET", url: `/runbooks/${runbookId}/versions/2147483648` }),
        app.inject({
          method: "GET",
          url: `/runbooks/${runbookId}/versions/1?includeWithdrawn=true`,
        }),
      ]);

      for (const response of responses) {
        expect(response.statusCode).toBe(400);
        expect(response.json()).toEqual({ error: "invalid request" });
        expectNoStore(response);
      }
      expect(repository.listCalls).toEqual([]);
      expect(repository.exactCalls).toEqual([]);
    } finally {
      await app.close();
    }
  });

  it("uses non-disclosing authentication, authorization, and absence outcomes with no-store", async () => {
    const repository = new RecordingRunbookRepository([], undefined);
    const unauthenticatedApp = createRunbookApp(repository, undefined, true);
    const forbiddenApp = createRunbookApp(repository, actorId, false);
    const authorizedApp = createRunbookApp(repository, actorId, true);

    try {
      const [unauthenticated, deviceCredential, forbidden, absent] = await Promise.all([
        unauthenticatedApp.inject({ method: "GET", url: "/runbooks" }),
        unauthenticatedApp.inject({
          headers: { authorization: "Bearer device-credential-is-not-an-operator-session" },
          method: "GET",
          url: "/runbooks",
        }),
        forbiddenApp.inject({ method: "GET", url: "/runbooks" }),
        authorizedApp.inject({ method: "GET", url: `/runbooks/${runbookId}/versions/99` }),
      ]);

      expect(unauthenticated.statusCode).toBe(401);
      expect(unauthenticated.json()).toEqual({ error: "unauthenticated" });
      expectNoStore(unauthenticated);
      expect(deviceCredential.statusCode).toBe(401);
      expect(deviceCredential.json()).toEqual({ error: "unauthenticated" });
      expectNoStore(deviceCredential);
      expect(forbidden.statusCode).toBe(403);
      expect(forbidden.json()).toEqual({ error: "forbidden" });
      expectNoStore(forbidden);
      expect(absent.statusCode).toBe(404);
      expect(absent.json()).toEqual({ error: "not found" });
      expectNoStore(absent);
    } finally {
      await Promise.all([unauthenticatedApp.close(), forbiddenApp.close(), authorizedApp.close()]);
    }
  });

  it("registers no aliases or management methods and sanitizes unexpected failures", async () => {
    const repository = new RecordingRunbookRepository(
      [],
      undefined,
      new Error("sensitive failure"),
    );
    const app = createRunbookApp(repository, actorId, true);

    try {
      const [failure, latest, ...aliases] = await Promise.all([
        app.inject({ method: "GET", url: "/runbooks" }),
        app.inject({ method: "GET", url: `/runbooks/${runbookId}/versions/latest` }),
        app.inject({ method: "GET", url: "/runbook" }),
        app.inject({ method: "GET", url: "/runbooks/collect-service-health" }),
        app.inject({ method: "GET", url: `/runbooks/${runbookId}/versions` }),
        app.inject({ method: "GET", url: "/organizations/anything/runbooks" }),
        app.inject({ method: "POST", url: "/runbooks", payload: activeRunbook }),
        app.inject({ method: "PATCH", url: `/runbooks/${runbookId}/versions/1`, payload: {} }),
      ]);

      expect(failure.statusCode).toBe(500);
      expect(failure.json()).toEqual({
        error: "internal server error",
        reference: expect.stringMatching(/^[0-9a-f]{12}$/) as unknown,
      });
      expectNoStore(failure);
      expect(latest.statusCode).toBe(400);
      expect(latest.json()).toEqual({ error: "invalid request" });
      expectNoStore(latest);
      for (const alias of aliases) {
        expect(alias.statusCode).toBe(404);
      }
    } finally {
      await app.close();
    }
  });
});

describe("runbook catalogue page (ADR-008)", () => {
  // Titles and reasons hold markup, so the page shows that they are escaped.
  const markedUp: RunbookCatalogEntry = {
    ...activeRunbook,
    summary: "Reports <state> & disk",
    title: "Collect <service> health",
  };
  const markedUpWithdrawal: RunbookCatalogEntry = {
    ...withdrawnRunbook,
    eligibility: {
      reason: "Replaced by <version 3>",
      state: "withdrawn",
      withdrawnAt: "2026-08-24T13:00:00.000Z",
    },
    summary: "Reports <state> & disk",
    title: "Collect <service> health",
  };

  it("lists every version, withdrawn ones too, each with the row that a job links to", async () => {
    const repository = new RecordingRunbookRepository([markedUpWithdrawal, markedUp], undefined);
    const actions: string[] = [];
    const app = createRunbookApp(repository, actorId, true, actions);

    try {
      const response = await app.inject({ method: "GET", url: "/dashboard/runbooks" });

      expect(response.statusCode).toBe(200);
      expect(response.headers["content-type"]).toBe("text/html; charset=utf-8");
      expect(response.headers["content-security-policy"]).toBe(CONSOLE_CONTENT_SECURITY_POLICY);
      expectNoStore(response);
      expect(response.body).toContain("<title>Runbooks · RemoteOps</title>");
      expect(response.body).toContain(
        '<a href="/dashboard/runbooks" aria-current="page">Runbooks</a>',
      );
      expect(response.body).toContain(
        `<th scope="row" data-l="Runbook"><span id="runbook-${runbookId}-v2">Collect &lt;service&gt; health</span><span class="sub">Reports &lt;state&gt; &amp; disk</span></th><td data-l="Version"><span class="num">2</span></td><td data-l="Approval">Required</td><td data-l="Availability">Withdrawn <time datetime="2026-08-24T13:00:00.000Z">24 Aug 2026, 13:00 UTC</time><span class="sub">Replaced by &lt;version 3&gt;</span></td>`,
      );
      expect(response.body).toContain(
        `<span id="runbook-${runbookId}-v1">Collect &lt;service&gt; health</span>`,
      );
      expect(response.body).toContain(
        '<td data-l="Approval">Not required</td><td data-l="Availability">Available</td>',
      );
      // The page reads the whole catalogue, not the JSON list of active versions.
      expect(actions).toEqual(["runbook:read"]);
      expect(repository.catalogueCalls).toEqual([actorId]);
      expect(repository.listCalls).toEqual([]);
    } finally {
      await app.close();
    }
  });

  it("says when the catalogue is empty", async () => {
    const app = createRunbookApp(new RecordingRunbookRepository([], undefined), actorId, true);
    try {
      const response = await app.inject({ method: "GET", url: "/dashboard/runbooks" });
      expect(response.statusCode).toBe(200);
      expect(response.body).toContain(
        '<div class="empty"><strong>The catalogue has no runbooks yet.</strong></div>',
      );
    } finally {
      await app.close();
    }
  });

  it("denies unauthenticated and non-member requests, and refuses a query, before reading", async () => {
    const repository = new RecordingRunbookRepository([activeRunbook], undefined);
    const unauthenticatedApp = createRunbookApp(repository, undefined, true);
    const forbiddenApp = createRunbookApp(repository, actorId, false);
    const authorizedApp = createRunbookApp(repository, actorId, true);

    try {
      const unauthenticated = await unauthenticatedApp.inject({
        method: "GET",
        url: "/dashboard/runbooks",
      });
      expect(unauthenticated.statusCode).toBe(401);
      expect(unauthenticated.body).toContain("<h1>Sign in to continue</h1>");

      const forbidden = await forbiddenApp.inject({ method: "GET", url: "/dashboard/runbooks" });
      expect(forbidden.statusCode).toBe(403);
      expect(forbidden.body).toContain("<h1>You do not have access</h1>");

      const refused = await authorizedApp.inject({
        method: "GET",
        url: "/dashboard/runbooks?includeWithdrawn=false",
      });
      expect(refused.statusCode).toBe(400);
      expect(refused.body).toContain("<h1>The request was not valid</h1>");
      expect(repository.catalogueCalls).toEqual([]);
    } finally {
      await Promise.all([unauthenticatedApp.close(), forbiddenApp.close(), authorizedApp.close()]);
    }
  });

  it("answers an unexpected failure with the 500 page, which reveals nothing", async () => {
    const repository = new RecordingRunbookRepository(
      [],
      undefined,
      new Error("sensitive failure"),
    );
    const app = createRunbookApp(repository, actorId, true);
    try {
      const response = await app.inject({ method: "GET", url: "/dashboard/runbooks" });
      expect(response.statusCode).toBe(500);
      expect(response.body).toContain("<h1>Something went wrong</h1>");
      expect(response.body).not.toContain("sensitive failure");
    } finally {
      await app.close();
    }
  });
});
