import type { FastifyRequest } from "fastify";
import type { QueryResult, QueryResultRow } from "pg";
import { describe, expect, it } from "vitest";

import { createApp, type RegistrationMaterialIssuanceService } from "../../src/app.js";
import * as deviceRegistrationService from "../../src/device-registration/service.js";
import { RegistrationMaterialIssuanceExpiryConflictError } from "../../src/device-registration/service.js";
import { AssetRepository } from "../../src/inventory/asset-repository.js";
import type { OperatorAuthenticationRouteService } from "../../src/operator-authentication/routes.js";
import { SiteRepository } from "../../src/inventory/site-repository.js";
import {
  createMembershipAuthorizationPolicy,
  type AuthorizationScope,
} from "../../src/tenant-authorization/policy.js";

interface CredentialRevocationTestService {
  revoke(
    scope: AuthorizationScope,
    input: {
      readonly credentialId: string;
      readonly deviceId: string;
      readonly organizationId: string;
    },
  ): Promise<"revoked" | undefined>;
}

interface CredentialRecoveryAuthorizationTestService {
  authorize(
    scope: AuthorizationScope,
    input: {
      readonly credentialId: string;
      readonly deviceId: string;
      readonly expiresAt: string;
      readonly organizationId: string;
    },
  ): Promise<{ readonly materialSecret: string; readonly materialSelector: string } | undefined>;
}

const siteRow = {
  created_at: new Date("2026-07-20T00:00:00.000Z"),
  display_name: "Site A",
  id: "33333333-3333-4333-8333-333333333333",
  organization_id: "22222222-2222-4222-8222-222222222222",
};

class MembershipDatabase {
  readonly queries: { readonly text: string; readonly values: readonly unknown[] }[] = [];

  constructor(
    private readonly hasMembership: boolean,
    private readonly rows: readonly QueryResultRow[] = [],
  ) {}

  query<Row extends QueryResultRow>(
    text: string,
    values: unknown[] = [],
  ): Promise<QueryResult<Row>> {
    this.queries.push({ text, values });
    const rows = text.includes("AS has_membership")
      ? [{ has_membership: this.hasMembership }]
      : this.rows;

    return Promise.resolve({
      command: "SELECT",
      fields: [],
      oid: 0,
      rowCount: rows.length,
      rows: rows as Row[],
    });
  }
}

function createTestApp(
  resolver: () => string | undefined | Promise<string | undefined>,
  hasMembership: boolean,
  rows: readonly QueryResultRow[] = [],
  registrationMaterialIssuanceService: RegistrationMaterialIssuanceService = {
    issue: () => Promise.resolve(undefined),
  },
  credentialRevocationService: CredentialRevocationTestService = {
    revoke: () => Promise.resolve(undefined),
  },
  credentialRecoveryAuthorizationService: CredentialRecoveryAuthorizationTestService = {
    authorize: () => Promise.resolve(undefined),
  },
  operatorAuthentication?: {
    readonly externalOrigin: string;
    readonly service: OperatorAuthenticationRouteService;
  },
) {
  const database = new MembershipDatabase(hasMembership, rows);
  const dependencies = {
    assetRepository: new AssetRepository(database),
    authorizationPolicy: createMembershipAuthorizationPolicy(database),
    credentialRecoveryAuthorizationService,
    credentialRevocationService,
    ...(operatorAuthentication === undefined ? {} : { operatorAuthentication }),
    registrationMaterialIssuanceService,
    siteRepository: new SiteRepository(database),
    trustedPrincipalResolver: resolver,
  };

  return createApp(dependencies);
}

describe("control-plane request boundaries", () => {
  it("fails closed when the credential revocation service is not injected", async () => {
    const database = new MembershipDatabase(true);
    const dependencies = {
      assetRepository: new AssetRepository(database),
      authorizationPolicy: createMembershipAuthorizationPolicy(database),
      registrationMaterialIssuanceService: { issue: () => Promise.resolve(undefined) },
      siteRepository: new SiteRepository(database),
      trustedPrincipalResolver: () => "11111111-1111-4111-8111-111111111111",
    };
    let app: ReturnType<typeof createApp> | undefined;

    try {
      expect(() => {
        app = createApp(dependencies as unknown as Parameters<typeof createApp>[0]);
      }).toThrow("trusted authorization dependencies are required");
    } finally {
      await app?.close();
    }
  });

  it("fails closed when the credential recovery authorization service is not injected", async () => {
    const database = new MembershipDatabase(true);
    const dependencies = {
      assetRepository: new AssetRepository(database),
      authorizationPolicy: createMembershipAuthorizationPolicy(database),
      credentialRevocationService: { revoke: () => Promise.resolve(undefined) },
      registrationMaterialIssuanceService: { issue: () => Promise.resolve(undefined) },
      siteRepository: new SiteRepository(database),
      trustedPrincipalResolver: () => "11111111-1111-4111-8111-111111111111",
    };
    let app: ReturnType<typeof createApp> | undefined;

    try {
      expect(() => {
        app = createApp(dependencies as unknown as Parameters<typeof createApp>[0]);
      }).toThrow("trusted authorization dependencies are required");
    } finally {
      await app?.close();
    }
  });

  it("routes a strict trusted credential-revocation request without returning a body", async () => {
    const credentialId = "33333333-3333-4333-8333-333333333333";
    const deviceId = "22222222-2222-4222-8222-222222222222";
    const organizationId = "11111111-1111-4111-8111-111111111111";
    const principalId = "44444444-4444-4444-8444-444444444444";
    const calls: Array<{
      readonly credentialId: string;
      readonly deviceId: string;
      readonly organizationId: string;
      readonly principalId: string;
    }> = [];
    const revokingService: CredentialRevocationTestService = {
      revoke(scope, input) {
        calls.push({ ...input, principalId: scope.principalId });
        return Promise.resolve("revoked");
      },
    };
    const notFoundService: CredentialRevocationTestService = {
      revoke: () => Promise.resolve(undefined),
    };
    const app = createTestApp(() => principalId, true, [], undefined, revokingService);
    const unauthenticatedApp = createTestApp(() => undefined, true, [], undefined, revokingService);
    const forbiddenApp = createTestApp(() => principalId, false, [], undefined, revokingService);
    const notFoundApp = createTestApp(() => principalId, true, [], undefined, notFoundService);
    const revokePath = `/organizations/${organizationId}/devices/${deviceId}/credentials/${credentialId}/revoke`;

    try {
      const [
        unauthenticated,
        forbidden,
        malformed,
        unexpectedQuery,
        unexpectedBody,
        notFound,
        success,
      ] = await Promise.all([
        unauthenticatedApp.inject({ method: "POST", payload: {}, url: revokePath }),
        forbiddenApp.inject({ method: "POST", payload: {}, url: revokePath }),
        app.inject({
          method: "POST",
          payload: {},
          url: "/organizations/not-a-uuid/devices/not-a-uuid/credentials/not-a-uuid/revoke",
        }),
        app.inject({
          method: "POST",
          payload: {},
          url: `${revokePath}?organizationId=${organizationId}`,
        }),
        app.inject({ method: "POST", payload: { unexpected: true }, url: revokePath }),
        notFoundApp.inject({ method: "POST", payload: {}, url: revokePath }),
        app.inject({ method: "POST", payload: {}, url: revokePath }),
      ]);

      expect(unauthenticated.statusCode).toBe(401);
      expect(unauthenticated.json()).toEqual({ error: "unauthenticated" });
      expect(forbidden.statusCode).toBe(403);
      expect(forbidden.json()).toEqual({ error: "forbidden" });
      for (const response of [malformed, unexpectedQuery, unexpectedBody]) {
        expect(response.statusCode).toBe(400);
        expect(response.json()).toEqual({ error: "invalid request" });
      }
      expect(notFound.statusCode).toBe(404);
      expect(notFound.json()).toEqual({ error: "not found" });
      expect(success.statusCode).toBe(204);
      expect(success.body).toBe("");
      expect(calls).toEqual([{ credentialId, deviceId, organizationId, principalId }]);
    } finally {
      await Promise.all([
        app.close(),
        unauthenticatedApp.close(),
        forbiddenApp.close(),
        notFoundApp.close(),
      ]);
    }
  });

  it("maps the explicit credential-revocation conflict without exposing its internals", async () => {
    const exportedService = deviceRegistrationService as typeof deviceRegistrationService & {
      readonly CredentialRevocationConflictError?: new () => Error;
    };
    const ConflictError = exportedService.CredentialRevocationConflictError;

    expect(ConflictError).toBeTypeOf("function");
    if (ConflictError === undefined) {
      return;
    }

    const credentialId = "33333333-3333-4333-8333-333333333333";
    const deviceId = "22222222-2222-4222-8222-222222222222";
    const organizationId = "11111111-1111-4111-8111-111111111111";
    const app = createTestApp(() => "44444444-4444-4444-8444-444444444444", true, [], undefined, {
      revoke: () => Promise.reject(new ConflictError()),
    });

    try {
      const response = await app.inject({
        method: "POST",
        payload: {},
        url: `/organizations/${organizationId}/devices/${deviceId}/credentials/${credentialId}/revoke`,
      });

      expect(response.statusCode).toBe(409);
      expect(response.json()).toEqual({ error: "conflict" });
      expect(response.body).not.toContain("credential revocation conflict");
    } finally {
      await app.close();
    }
  });

  it("routes strict trusted credential-recovery authorization through the required service", async () => {
    const exportedService = deviceRegistrationService as typeof deviceRegistrationService & {
      readonly CredentialRecoveryAuthorizationConflictError?: new () => Error;
    };
    const ConflictError = exportedService.CredentialRecoveryAuthorizationConflictError;

    expect(ConflictError).toBeTypeOf("function");
    if (ConflictError === undefined) {
      return;
    }

    const credentialId = "33333333-3333-4333-8333-333333333333";
    const deviceId = "22222222-2222-4222-8222-222222222222";
    const expiresAt = "2026-07-24T12:00:00.000Z";
    const organizationId = "11111111-1111-4111-8111-111111111111";
    const principalId = "44444444-4444-4444-8444-444444444444";
    const calls: Array<{
      readonly credentialId: string;
      readonly deviceId: string;
      readonly expiresAt: string;
      readonly organizationId: string;
      readonly principalId: string;
    }> = [];
    const authorizingService: CredentialRecoveryAuthorizationTestService = {
      authorize(scope, input) {
        calls.push({ ...input, principalId: scope.principalId });
        return Promise.resolve({
          materialSecret: "authorized-recovery-material-secret",
          materialSelector: "55555555-5555-4555-8555-555555555555",
        });
      },
    };
    const unavailableService: CredentialRecoveryAuthorizationTestService = {
      authorize: () => Promise.resolve(undefined),
    };
    const conflictService: CredentialRecoveryAuthorizationTestService = {
      authorize: () => Promise.reject(new ConflictError()),
    };
    const app = createTestApp(
      () => principalId,
      true,
      [],
      undefined,
      undefined,
      authorizingService,
    );
    const unauthenticatedApp = createTestApp(
      () => undefined,
      true,
      [],
      undefined,
      undefined,
      authorizingService,
    );
    const forbiddenApp = createTestApp(
      () => principalId,
      false,
      [],
      undefined,
      undefined,
      authorizingService,
    );
    const unavailableApp = createTestApp(
      () => principalId,
      true,
      [],
      undefined,
      undefined,
      unavailableService,
    );
    const conflictApp = createTestApp(
      () => principalId,
      true,
      [],
      undefined,
      undefined,
      conflictService,
    );
    const recoveryPath = `/organizations/${organizationId}/devices/${deviceId}/credentials/${credentialId}/recovery-material`;

    try {
      const [
        unauthenticated,
        forbidden,
        malformed,
        unexpectedQuery,
        unexpectedBody,
        unavailable,
        success,
        conflict,
      ] = await Promise.all([
        unauthenticatedApp.inject({ method: "POST", payload: { expiresAt }, url: recoveryPath }),
        forbiddenApp.inject({ method: "POST", payload: { expiresAt }, url: recoveryPath }),
        app.inject({
          method: "POST",
          payload: { expiresAt: "not-an-rfc3339-time" },
          url: recoveryPath,
        }),
        app.inject({
          method: "POST",
          payload: { expiresAt },
          url: `${recoveryPath}?organizationId=${organizationId}`,
        }),
        app.inject({
          method: "POST",
          payload: { expiresAt, unexpected: true },
          url: recoveryPath,
        }),
        unavailableApp.inject({ method: "POST", payload: { expiresAt }, url: recoveryPath }),
        app.inject({ method: "POST", payload: { expiresAt }, url: recoveryPath }),
        conflictApp.inject({ method: "POST", payload: { expiresAt }, url: recoveryPath }),
      ]);

      expect(unauthenticated.statusCode).toBe(401);
      expect(unauthenticated.json()).toEqual({ error: "unauthenticated" });
      expect(forbidden.statusCode).toBe(403);
      expect(forbidden.json()).toEqual({ error: "forbidden" });
      for (const response of [malformed, unexpectedQuery, unexpectedBody]) {
        expect(response.statusCode).toBe(400);
        expect(response.json()).toEqual({ error: "invalid request" });
      }
      expect(unavailable.statusCode).toBe(404);
      expect(unavailable.json()).toEqual({ error: "not found" });
      expect(success.statusCode).toBe(201);
      expect(success.json()).toEqual({
        materialSecret: "authorized-recovery-material-secret",
        materialSelector: "55555555-5555-4555-8555-555555555555",
      });
      expect(conflict.statusCode).toBe(409);
      expect(conflict.json()).toEqual({ error: "conflict" });
      expect(conflict.body).not.toContain("credential recovery authorization conflict");
      expect(calls).toEqual([{ credentialId, deviceId, expiresAt, organizationId, principalId }]);
    } finally {
      await Promise.all([
        app.close(),
        unauthenticatedApp.close(),
        forbiddenApp.close(),
        unavailableApp.close(),
        conflictApp.close(),
      ]);
    }
  });

  it("fails closed on every authentication route when authentication is disabled", async () => {
    const authenticationService: OperatorAuthenticationRouteService = {
      async beginLogin() {
        return {
          authorizationUrl: new URL("https://identity.example.test/authorize"),
          transactionCookie: {
            name: "__Host-remoteops-oidc-transaction",
            options: {
              httpOnly: true,
              maxAge: 600,
              path: "/",
              sameSite: "lax",
              secure: true,
            },
            value: "q6urq6urq6urq6urq6urq6urq6urq6urq6urq6urq6s",
          },
        };
      },
      async completeLogin() {
        throw new Error("unexpected callback");
      },
      async logout() {
        throw new Error("unexpected logout");
      },
    };
    const enabledApp = createTestApp(() => undefined, false, [], undefined, undefined, undefined, {
      externalOrigin: "https://ops.example.test",
      service: authenticationService,
    });
    const disabledApp = createTestApp(() => undefined, false);

    try {
      const enabledLogin = await enabledApp.inject({ method: "GET", url: "/auth/login" });
      const disabledLogin = await disabledApp.inject({ method: "GET", url: "/auth/login" });
      const disabledCallback = await disabledApp.inject({ method: "GET", url: "/auth/callback" });
      const disabledLogout = await disabledApp.inject({ method: "POST", url: "/auth/logout" });
      const protectedResponse = await enabledApp.inject({
        method: "GET",
        url: "/sites",
      });

      expect(enabledLogin.statusCode).toBe(303);
      for (const response of [disabledLogin, disabledCallback, disabledLogout]) {
        expect(response.statusCode).toBe(401);
        expect(response.json()).toEqual({ error: "unauthenticated" });
        expect(response.headers["set-cookie"]).toBeUndefined();
      }
      expect(protectedResponse.statusCode).toBe(401);
    } finally {
      await Promise.all([enabledApp.close(), disabledApp.close()]);
    }
  });

  it("bounds slow requests and idle connections on its own listener (ADR-009)", async () => {
    const app = createTestApp(() => undefined, false);

    try {
      expect(app.initialConfig).toMatchObject({
        connectionTimeout: 75_000,
        requestTimeout: 30_000,
      });
    } finally {
      await app.close();
    }
  });

  it("keeps health public while rejecting protected collection requests without a trusted principal", async () => {
    const app = createTestApp(() => undefined, false);

    try {
      const health = await app.inject({ method: "GET", url: "/health" });
      const protectedResponse = await app.inject({
        headers: {
          "x-remoteops-organization-id": "22222222-2222-4222-8222-222222222222",
          "x-remoteops-principal-id": "11111111-1111-4111-8111-111111111111",
        },
        method: "GET",
        url: "/sites",
      });

      expect(health.statusCode).toBe(200);
      expect(health.json()).toEqual({ status: "ok" });
      expect(protectedResponse.statusCode).toBe(401);
    } finally {
      await app.close();
    }
  });

  it("fails closed for undefined, malformed, and throwing trusted resolver results", async () => {
    const resolvers: Array<() => string | undefined> = [
      () => undefined,
      () => "not-a-uuid",
      () => {
        throw new Error("resolver failure");
      },
    ];

    for (const resolver of resolvers) {
      const app = createTestApp(resolver, true);

      try {
        const response = await app.inject({ method: "GET", url: "/sites" });

        expect(response.statusCode).toBe(401);
        expect(response.json()).toEqual({ error: "unauthenticated" });
      } finally {
        await app.close();
      }
    }
  });

  it("accepts a valid asynchronously resolved trusted principal", async () => {
    const app = createTestApp(async () => "11111111-1111-4111-8111-111111111111", true);

    try {
      const response = await app.inject({ method: "GET", url: "/sites" });

      expect(response.statusCode).toBe(200);
      expect(response.json()).toEqual([]);
    } finally {
      await app.close();
    }
  });

  it("rejects unauthenticated direct requests before validating client-controlled input", async () => {
    const app = createTestApp(() => undefined, false);

    try {
      const directGet = await app.inject({
        method: "GET",
        url: "/sites/not-a-uuid?organizationId=22222222-2222-4222-8222-222222222222",
      });
      const directPatch = await app.inject({
        method: "PATCH",
        payload: { displayName: "", organizationId: "22222222-2222-4222-8222-222222222222" },
        url: "/sites/not-a-uuid?organizationId=22222222-2222-4222-8222-222222222222",
      });

      expect(directGet.statusCode).toBe(401);
      expect(directGet.json()).toEqual({ error: "unauthenticated" });
      expect(directPatch.statusCode).toBe(401);
      expect(directPatch.json()).toEqual({ error: "unauthenticated" });
    } finally {
      await app.close();
    }
  });

  it("rejects an authenticated principal without current membership before the protected collection handler", async () => {
    const app = createTestApp(() => "11111111-1111-4111-8111-111111111111", false);

    try {
      const response = await app.inject({ method: "GET", url: "/sites" });

      expect(response.statusCode).toBe(403);
      expect(response.json()).toEqual({ error: "forbidden" });
    } finally {
      await app.close();
    }
  });

  it("rejects direct reads and writes by an authenticated principal without membership", async () => {
    const app = createTestApp(() => "11111111-1111-4111-8111-111111111111", false);

    try {
      const directGet = await app.inject({
        method: "GET",
        url: "/sites/33333333-3333-4333-8333-333333333333",
      });
      const directPatch = await app.inject({
        method: "PATCH",
        payload: { displayName: "Updated Site A" },
        url: "/sites/33333333-3333-4333-8333-333333333333",
      });

      expect(directGet.statusCode).toBe(403);
      expect(directGet.json()).toEqual({ error: "forbidden" });
      expect(directPatch.statusCode).toBe(403);
      expect(directPatch.json()).toEqual({ error: "forbidden" });
    } finally {
      await app.close();
    }
  });

  it("uses only the resolver closure principal despite forged principal and organization headers", async () => {
    const trustedPrincipalId = "11111111-1111-4111-8111-111111111111";
    const database = new MembershipDatabase(true, [siteRow]);
    const app = createApp({
      assetRepository: new AssetRepository(database),
      authorizationPolicy: createMembershipAuthorizationPolicy(database),
      credentialRecoveryAuthorizationService: { authorize: () => Promise.resolve(undefined) },
      credentialRevocationService: { revoke: () => Promise.resolve(undefined) },
      registrationMaterialIssuanceService: { issue: () => Promise.resolve(undefined) },
      siteRepository: new SiteRepository(database),
      trustedPrincipalResolver: () => trustedPrincipalId,
    });

    try {
      const response = await app.inject({
        headers: {
          "x-remoteops-organization-id": "44444444-4444-4444-8444-444444444444",
          "x-remoteops-principal-id": "55555555-5555-4555-8555-555555555555",
        },
        method: "GET",
        url: "/sites",
      });

      expect(response.statusCode).toBe(200);
      expect(response.json()).toEqual([
        {
          createdAt: "2026-07-20T00:00:00.000Z",
          displayName: "Site A",
          id: "33333333-3333-4333-8333-333333333333",
          organizationId: "22222222-2222-4222-8222-222222222222",
        },
      ]);
      expect(database.queries.map((query) => query.values)).toEqual([
        [trustedPrincipalId, ["administrator", "operator"]],
        [trustedPrincipalId, ["administrator", "operator"]],
      ]);
    } finally {
      await app.close();
    }
  });

  it("passes the protected request to the trusted resolver while ignoring forged client context", async () => {
    const trustedPrincipalId = "11111111-1111-4111-8111-111111111111";
    let receivedRequest: FastifyRequest | undefined;
    const database = new MembershipDatabase(true, [siteRow]);
    const app = createApp({
      assetRepository: new AssetRepository(database),
      authorizationPolicy: createMembershipAuthorizationPolicy(database),
      credentialRecoveryAuthorizationService: { authorize: () => Promise.resolve(undefined) },
      credentialRevocationService: { revoke: () => Promise.resolve(undefined) },
      registrationMaterialIssuanceService: { issue: () => Promise.resolve(undefined) },
      siteRepository: new SiteRepository(database),
      trustedPrincipalResolver: (request: FastifyRequest) => {
        receivedRequest = request;
        return trustedPrincipalId;
      },
    });

    try {
      const response = await app.inject({
        headers: {
          "x-remoteops-organization-id": "44444444-4444-4444-8444-444444444444",
          "x-remoteops-principal-id": "55555555-5555-4555-8555-555555555555",
        },
        method: "GET",
        url: "/sites",
      });

      expect(response.statusCode).toBe(200);
      expect(receivedRequest).toBeDefined();
      expect(receivedRequest?.url).toBe("/sites");
      expect(database.queries.map((query) => query.values)).toEqual([
        [trustedPrincipalId, ["administrator", "operator"]],
        [trustedPrincipalId, ["administrator", "operator"]],
      ]);
    } finally {
      await app.close();
    }
  });

  it("returns a generic internal-error response when protected authorization fails unexpectedly", async () => {
    const sensitiveFailure = "database credentials leaked: remoteops-runtime-password";
    const database = new MembershipDatabase(true);
    const app = createApp({
      assetRepository: new AssetRepository(database),
      authorizationPolicy: {
        authorize: () => Promise.reject(new Error(sensitiveFailure)),
      },
      credentialRecoveryAuthorizationService: { authorize: () => Promise.resolve(undefined) },
      credentialRevocationService: { revoke: () => Promise.resolve(undefined) },
      registrationMaterialIssuanceService: { issue: () => Promise.resolve(undefined) },
      siteRepository: new SiteRepository(database),
      trustedPrincipalResolver: () => "11111111-1111-4111-8111-111111111111",
    });

    try {
      const response = await app.inject({ method: "GET", url: "/sites" });

      expect(response.statusCode).toBe(500);
      expect(response.json()).toEqual({
        error: "internal server error",
        reference: expect.stringMatching(/^[0-9a-f]{12}$/) as unknown,
      });
      expect(response.body).not.toContain(sensitiveFailure);
    } finally {
      await app.close();
    }
  });

  it("sanitizes malformed JSON for an authenticated protected PATCH", async () => {
    const app = createTestApp(() => "11111111-1111-4111-8111-111111111111", true);

    try {
      const response = await app.inject({
        headers: { "content-type": "application/json" },
        method: "PATCH",
        payload: '{"displayName":',
        url: "/sites/33333333-3333-4333-8333-333333333333",
      });

      expect(response.statusCode).toBe(400);
      expect(response.json()).toEqual({ error: "invalid request" });
      expect(response.body).toBe('{"error":"invalid request"}');
    } finally {
      await app.close();
    }
  });

  it("sanitizes an unsupported content type for an authenticated protected PATCH", async () => {
    const app = createTestApp(() => "11111111-1111-4111-8111-111111111111", true);

    try {
      const response = await app.inject({
        headers: { "content-type": "application/x-remoteops-unsupported" },
        method: "PATCH",
        payload: '{"displayName":"Updated Site A"}',
        url: "/sites/33333333-3333-4333-8333-333333333333",
      });

      expect(response.statusCode).toBe(415);
      expect(response.json()).toEqual({ error: "invalid request" });
      expect(response.body).toBe('{"error":"invalid request"}');
    } finally {
      await app.close();
    }
  });

  it("rejects a client-selected organization query on the protected collection", async () => {
    const app = createTestApp(() => "11111111-1111-4111-8111-111111111111", true, [siteRow]);

    try {
      const response = await app.inject({
        method: "GET",
        url: "/sites?organizationId=22222222-2222-4222-8222-222222222222",
      });

      expect(response.statusCode).toBe(400);
      expect(response.json()).toEqual({ error: "invalid request" });
    } finally {
      await app.close();
    }
  });

  it("uses the same not-found response when a membership-scoped direct site is absent", async () => {
    const app = createTestApp(() => "11111111-1111-4111-8111-111111111111", true);

    try {
      const response = await app.inject({
        method: "GET",
        url: "/sites/33333333-3333-4333-8333-333333333333",
      });

      expect(response.statusCode).toBe(404);
      expect(response.json()).toEqual({ error: "not found" });
    } finally {
      await app.close();
    }
  });

  it("rejects non-UUID direct paths and client-selected organization queries", async () => {
    const app = createTestApp(() => "11111111-1111-4111-8111-111111111111", true, [siteRow]);

    try {
      const malformedPath = await app.inject({
        method: "GET",
        url: "/sites/not-a-uuid",
      });
      const clientOrganizationQuery = await app.inject({
        method: "GET",
        url: "/sites/33333333-3333-4333-8333-333333333333?organizationId=22222222-2222-4222-8222-222222222222",
      });

      expect(malformedPath.statusCode).toBe(400);
      expect(malformedPath.json()).toEqual({ error: "invalid request" });
      expect(clientOrganizationQuery.statusCode).toBe(400);
      expect(clientOrganizationQuery.json()).toEqual({ error: "invalid request" });
    } finally {
      await app.close();
    }
  });

  it("uses the same not-found response when a membership-scoped PATCH target is absent", async () => {
    const app = createTestApp(() => "11111111-1111-4111-8111-111111111111", true);

    try {
      const response = await app.inject({
        method: "PATCH",
        payload: { displayName: "Updated Site A" },
        url: "/sites/33333333-3333-4333-8333-333333333333",
      });

      expect(response.statusCode).toBe(404);
      expect(response.json()).toEqual({ error: "not found" });
    } finally {
      await app.close();
    }
  });

  it("rejects invalid PATCH parameters, client organization fields, and names", async () => {
    const app = createTestApp(() => "11111111-1111-4111-8111-111111111111", true, [siteRow]);

    try {
      const malformedPath = await app.inject({
        method: "PATCH",
        payload: { displayName: "Updated Site A" },
        url: "/sites/not-a-uuid",
      });
      const clientOrganizationQuery = await app.inject({
        method: "PATCH",
        payload: { displayName: "Updated Site A" },
        url: "/sites/33333333-3333-4333-8333-333333333333?organizationId=22222222-2222-4222-8222-222222222222",
      });
      const clientOrganizationBody = await app.inject({
        method: "PATCH",
        payload: {
          displayName: "Updated Site A",
          organizationId: "22222222-2222-4222-8222-222222222222",
        },
        url: "/sites/33333333-3333-4333-8333-333333333333",
      });
      const emptyName = await app.inject({
        method: "PATCH",
        payload: { displayName: "" },
        url: "/sites/33333333-3333-4333-8333-333333333333",
      });
      const unboundedName = await app.inject({
        method: "PATCH",
        payload: { displayName: "a".repeat(1_025) },
        url: "/sites/33333333-3333-4333-8333-333333333333",
      });

      for (const response of [
        malformedPath,
        clientOrganizationQuery,
        clientOrganizationBody,
        emptyName,
        unboundedName,
      ]) {
        expect(response.statusCode).toBe(400);
        expect(response.json()).toEqual({ error: "invalid request" });
      }
    } finally {
      await app.close();
    }
  });

  it("issues asset-bound registration material through the trusted operator boundary", async () => {
    const assetId = "44444444-4444-4444-8444-444444444444";
    const expiresAt = "2026-07-24T12:00:00.000Z";
    const organizationId = "22222222-2222-4222-8222-222222222222";
    const trustedPrincipalId = "11111111-1111-4111-8111-111111111111";
    const calls: Array<{ readonly input: unknown; readonly principalId: string }> = [];
    const app = createTestApp(() => trustedPrincipalId, true, [], {
      issue(scope, input) {
        calls.push({ input, principalId: scope.principalId });
        return Promise.resolve({
          materialSecret: "issued-material-secret",
          materialSelector: "33333333-3333-4333-8333-333333333333",
        });
      },
    });

    try {
      const response = await app.inject({
        method: "POST",
        payload: { expiresAt },
        url: `/organizations/${organizationId}/assets/${assetId}/device-registration-material`,
      });

      expect(response.statusCode).toBe(201);
      expect(response.json()).toEqual({
        materialSecret: "issued-material-secret",
        materialSelector: "33333333-3333-4333-8333-333333333333",
      });
      expect(calls).toEqual([
        {
          input: { assetId, expiresAt, organizationId },
          principalId: trustedPrincipalId,
        },
      ]);
    } finally {
      await app.close();
    }
  });

  it("rejects malformed or unauthorized issuance before invoking the material service", async () => {
    let calls = 0;
    const registrationMaterialIssuanceService = {
      issue: () => {
        calls += 1;
        return Promise.resolve({
          materialSecret: "must-not-be-returned-secret",
          materialSelector: "33333333-3333-4333-8333-333333333333",
        });
      },
    };
    const organizationId = "22222222-2222-4222-8222-222222222222";
    const assetId = "44444444-4444-4444-8444-444444444444";
    const malformedApp = createTestApp(
      () => "11111111-1111-4111-8111-111111111111",
      true,
      [],
      registrationMaterialIssuanceService,
    );
    const unauthorizedApp = createTestApp(
      () => "11111111-1111-4111-8111-111111111111",
      false,
      [],
      registrationMaterialIssuanceService,
    );

    try {
      const malformedResponse = await malformedApp.inject({
        method: "POST",
        payload: { expiresAt: "not-a-timestamp" },
        url: `/organizations/${organizationId}/assets/${assetId}/device-registration-material`,
      });
      expect(malformedResponse.statusCode).toBe(400);
      expect(malformedResponse.json()).toEqual({ error: "invalid request" });

      const unauthorizedResponse = await unauthorizedApp.inject({
        method: "POST",
        payload: { expiresAt: "2026-07-24T12:00:00.000Z" },
        url: `/organizations/${organizationId}/assets/${assetId}/device-registration-material`,
      });
      expect(unauthorizedResponse.statusCode).toBe(403);
      expect(unauthorizedResponse.json()).toEqual({ error: "forbidden" });
      expect(calls).toBe(0);
    } finally {
      await malformedApp.close();
      await unauthorizedApp.close();
    }
  });

  it("rejects unauthenticated and malformed registration-material issuance before invoking its service", async () => {
    const assetId = "44444444-4444-4444-8444-444444444444";
    const organizationId = "22222222-2222-4222-8222-222222222222";
    let calls = 0;
    const registrationMaterialIssuanceService: RegistrationMaterialIssuanceService = {
      issue: () => {
        calls += 1;
        return Promise.resolve({
          materialSecret: "must-not-be-returned-secret",
          materialSelector: "33333333-3333-4333-8333-333333333333",
        });
      },
    };
    const unauthenticatedApp = createTestApp(
      () => undefined,
      true,
      [],
      registrationMaterialIssuanceService,
    );
    const malformedApp = createTestApp(
      () => "11111111-1111-4111-8111-111111111111",
      true,
      [],
      registrationMaterialIssuanceService,
    );

    try {
      const unauthenticatedResponse = await unauthenticatedApp.inject({
        method: "POST",
        payload: { expiresAt: "not-a-timestamp" },
        url: `/organizations/${organizationId}/assets/${assetId}/device-registration-material`,
      });
      const responses = await Promise.all([
        malformedApp.inject({
          method: "POST",
          payload: { expiresAt: "2026-07-24T12:00:00.000Z" },
          url: `/organizations/not-a-uuid/assets/${assetId}/device-registration-material`,
        }),
        malformedApp.inject({
          method: "POST",
          payload: { expiresAt: "2026-07-24T12:00:00.000Z" },
          url: `/organizations/${organizationId}/assets/${assetId}/device-registration-material?organizationId=${organizationId}`,
        }),
        malformedApp.inject({
          method: "POST",
          payload: {
            expiresAt: "2026-07-24T12:00:00.000Z",
            organizationId,
          },
          url: `/organizations/${organizationId}/assets/${assetId}/device-registration-material`,
        }),
      ]);

      expect(unauthenticatedResponse.statusCode).toBe(401);
      expect(unauthenticatedResponse.json()).toEqual({ error: "unauthenticated" });
      for (const response of responses) {
        expect(response.statusCode).toBe(400);
        expect(response.json()).toEqual({ error: "invalid request" });
      }
      expect(calls).toBe(0);
    } finally {
      await unauthenticatedApp.close();
      await malformedApp.close();
    }
  });

  it("maps the explicit issuance expiry conflict and sanitizes unexpected issuance failures", async () => {
    const assetId = "44444444-4444-4444-8444-444444444444";
    const expiresAt = "2026-07-24T12:00:00.000Z";
    const organizationId = "22222222-2222-4222-8222-222222222222";
    const expiryConflictApp = createTestApp(
      () => "11111111-1111-4111-8111-111111111111",
      true,
      [],
      {
        issue: () => Promise.reject(new RegistrationMaterialIssuanceExpiryConflictError()),
      },
    );
    const sensitiveFailure = "issued-secret-must-not-leak";
    const unexpectedFailureApp = createTestApp(
      () => "11111111-1111-4111-8111-111111111111",
      true,
      [],
      {
        issue: () => Promise.reject(new Error(sensitiveFailure)),
      },
    );

    try {
      const [expiryConflictResponse, unexpectedFailureResponse] = await Promise.all([
        expiryConflictApp.inject({
          method: "POST",
          payload: { expiresAt },
          url: `/organizations/${organizationId}/assets/${assetId}/device-registration-material`,
        }),
        unexpectedFailureApp.inject({
          method: "POST",
          payload: { expiresAt },
          url: `/organizations/${organizationId}/assets/${assetId}/device-registration-material`,
        }),
      ]);

      expect(expiryConflictResponse.statusCode).toBe(409);
      expect(expiryConflictResponse.json()).toEqual({ error: "conflict" });
      expect(unexpectedFailureResponse.statusCode).toBe(500);
      expect(unexpectedFailureResponse.json()).toEqual({
        error: "internal server error",
        reference: expect.stringMatching(/^[0-9a-f]{12}$/) as unknown,
      });
      expect(unexpectedFailureResponse.body).not.toContain(sensitiveFailure);
    } finally {
      await expiryConflictApp.close();
      await unexpectedFailureApp.close();
    }
  });

  it("lists membership-scoped assets", async () => {
    const app = createTestApp(() => "11111111-1111-4111-8111-111111111111", true, [
      {
        created_at: new Date("2026-07-20T00:00:00.000Z"),
        display_name: "Asset A",
        id: "44444444-4444-4444-8444-444444444444",
        organization_id: "22222222-2222-4222-8222-222222222222",
        site_id: null,
      },
    ]);

    try {
      const response = await app.inject({ method: "GET", url: "/assets" });

      expect(response.statusCode).toBe(200);
      expect(response.json()).toEqual([
        expect.objectContaining({
          displayName: "Asset A",
          id: "44444444-4444-4444-8444-444444444444",
          organizationId: "22222222-2222-4222-8222-222222222222",
          siteId: null,
        }),
      ]);
    } finally {
      await app.close();
    }
  });

  it("reads a membership-scoped asset by direct identifier", async () => {
    const assetId = "44444444-4444-4444-8444-444444444444";
    const app = createTestApp(() => "11111111-1111-4111-8111-111111111111", true, [
      {
        created_at: new Date("2026-07-20T00:00:00.000Z"),
        display_name: "Asset A",
        id: assetId,
        organization_id: "22222222-2222-4222-8222-222222222222",
        site_id: null,
      },
    ]);

    try {
      const response = await app.inject({ method: "GET", url: `/assets/${assetId}` });

      expect(response.statusCode).toBe(200);
      expect(response.json()).toMatchObject({
        displayName: "Asset A",
        id: assetId,
        organizationId: "22222222-2222-4222-8222-222222222222",
        siteId: null,
      });
    } finally {
      await app.close();
    }
  });

  it("creates an asset through an authorized organization target path", async () => {
    const organizationId = "22222222-2222-4222-8222-222222222222";
    const app = createTestApp(() => "11111111-1111-4111-8111-111111111111", true, [
      {
        created_at: new Date("2026-07-20T00:00:00.000Z"),
        display_name: "Asset A",
        id: "44444444-4444-4444-8444-444444444444",
        organization_id: organizationId,
        site_id: null,
      },
    ]);

    try {
      const response = await app.inject({
        method: "POST",
        payload: { displayName: " Asset A " },
        url: `/organizations/${organizationId}/assets`,
      });

      expect(response.statusCode).toBe(201);
      expect(response.json()).toMatchObject({
        displayName: "Asset A",
        id: "44444444-4444-4444-8444-444444444444",
        organizationId,
        siteId: null,
      });
    } finally {
      await app.close();
    }
  });

  it("updates a membership-scoped asset display name by direct identifier", async () => {
    const assetId = "44444444-4444-4444-8444-444444444444";
    const app = createTestApp(() => "11111111-1111-4111-8111-111111111111", true, [
      {
        created_at: new Date("2026-07-20T00:00:00.000Z"),
        display_name: "Updated Asset A",
        id: assetId,
        organization_id: "22222222-2222-4222-8222-222222222222",
        site_id: null,
      },
    ]);

    try {
      const response = await app.inject({
        method: "PATCH",
        payload: { displayName: " Updated Asset A " },
        url: `/assets/${assetId}`,
      });

      expect(response.statusCode).toBe(200);
      expect(response.json()).toMatchObject({
        displayName: "Updated Asset A",
        id: assetId,
        siteId: null,
      });
    } finally {
      await app.close();
    }
  });

  it("updates a membership-scoped asset site by direct identifier", async () => {
    const assetId = "44444444-4444-4444-8444-444444444444";
    const siteId = "33333333-3333-4333-8333-333333333333";
    const app = createTestApp(() => "11111111-1111-4111-8111-111111111111", true, [
      {
        created_at: new Date("2026-07-20T00:00:00.000Z"),
        display_name: "Asset A",
        id: assetId,
        organization_id: "22222222-2222-4222-8222-222222222222",
        site_id: siteId,
      },
    ]);

    try {
      const response = await app.inject({
        method: "PATCH",
        payload: { siteId },
        url: `/assets/${assetId}`,
      });

      expect(response.statusCode).toBe(200);
      expect(response.json()).toMatchObject({ id: assetId, siteId });
    } finally {
      await app.close();
    }
  });

  it("accepts an explicit null asset site on an authorized create", async () => {
    const organizationId = "22222222-2222-4222-8222-222222222222";
    const app = createTestApp(() => "11111111-1111-4111-8111-111111111111", true, [
      {
        created_at: new Date("2026-07-20T00:00:00.000Z"),
        display_name: "Unassigned Asset A",
        id: "44444444-4444-4444-8444-444444444444",
        organization_id: organizationId,
        site_id: null,
      },
    ]);

    try {
      const response = await app.inject({
        method: "POST",
        payload: { displayName: "Unassigned Asset A", siteId: null },
        url: `/organizations/${organizationId}/assets`,
      });

      expect(response.statusCode).toBe(201);
      expect(response.json()).toMatchObject({ organizationId, siteId: null });
    } finally {
      await app.close();
    }
  });

  it("rejects client-controlled asset target selectors and nonexclusive PATCH bodies", async () => {
    const organizationId = "22222222-2222-4222-8222-222222222222";
    const assetId = "44444444-4444-4444-8444-444444444444";
    const siteId = "33333333-3333-4333-8333-333333333333";
    const app = createTestApp(() => "11111111-1111-4111-8111-111111111111", true);

    try {
      const responses = await Promise.all([
        app.inject({ method: "GET", url: `/assets?organizationId=${organizationId}` }),
        app.inject({ method: "GET", url: `/assets/${assetId}?organizationId=${organizationId}` }),
        app.inject({
          method: "POST",
          payload: { displayName: "Asset A", organizationId },
          url: `/organizations/${organizationId}/assets`,
        }),
        app.inject({
          method: "POST",
          payload: { displayName: "Asset A" },
          url: `/organizations/${organizationId}/assets?organizationId=${organizationId}`,
        }),
        app.inject({
          method: "PATCH",
          payload: { displayName: "Asset A", siteId },
          url: `/assets/${assetId}`,
        }),
        app.inject({ method: "PATCH", payload: {}, url: `/assets/${assetId}` }),
        app.inject({
          method: "PATCH",
          payload: { id: assetId, siteId },
          url: `/assets/${assetId}`,
        }),
        app.inject({
          method: "PATCH",
          payload: { createdAt: "2026-07-20T00:00:00.000Z", displayName: "Asset A" },
          url: `/assets/${assetId}`,
        }),
      ]);

      for (const response of responses) {
        expect(response.statusCode).toBe(400);
        expect(response.json()).toEqual({ error: "invalid request" });
      }
    } finally {
      await app.close();
    }
  });

  it("lists membership-scoped sites", async () => {
    const app = createTestApp(() => "11111111-1111-4111-8111-111111111111", true, [
      {
        created_at: new Date("2026-07-20T00:00:00.000Z"),
        display_name: "Site A",
        id: "33333333-3333-4333-8333-333333333333",
        organization_id: "22222222-2222-4222-8222-222222222222",
      },
    ]);

    try {
      const response = await app.inject({ method: "GET", url: "/sites" });

      expect(response.statusCode).toBe(200);
      expect(response.json()).toEqual([
        expect.objectContaining({
          displayName: "Site A",
          id: "33333333-3333-4333-8333-333333333333",
          organizationId: "22222222-2222-4222-8222-222222222222",
        }),
      ]);
    } finally {
      await app.close();
    }
  });

  it("reads a membership-scoped site by direct identifier", async () => {
    const siteId = "33333333-3333-4333-8333-333333333333";
    const app = createTestApp(() => "11111111-1111-4111-8111-111111111111", true, [
      {
        created_at: new Date("2026-07-20T00:00:00.000Z"),
        display_name: "Site A",
        id: siteId,
        organization_id: "22222222-2222-4222-8222-222222222222",
      },
    ]);

    try {
      const response = await app.inject({ method: "GET", url: `/sites/${siteId}` });

      expect(response.statusCode).toBe(200);
      expect(response.json()).toMatchObject({
        displayName: "Site A",
        id: siteId,
        organizationId: "22222222-2222-4222-8222-222222222222",
      });
    } finally {
      await app.close();
    }
  });

  it("updates a membership-scoped site display name by direct identifier", async () => {
    const siteId = "33333333-3333-4333-8333-333333333333";
    const app = createTestApp(() => "11111111-1111-4111-8111-111111111111", true, [
      {
        created_at: new Date("2026-07-20T00:00:00.000Z"),
        display_name: "Updated Site A",
        id: siteId,
        organization_id: "22222222-2222-4222-8222-222222222222",
      },
    ]);

    try {
      const response = await app.inject({
        method: "PATCH",
        payload: { displayName: " Updated Site A " },
        url: `/sites/${siteId}`,
      });

      expect(response.statusCode).toBe(200);
      expect(response.json()).toMatchObject({ displayName: "Updated Site A", id: siteId });
    } finally {
      await app.close();
    }
  });

  it("creates a site through an authorized organization target path", async () => {
    const organizationId = "22222222-2222-4222-8222-222222222222";
    const app = createTestApp(() => "11111111-1111-4111-8111-111111111111", true, [
      {
        created_at: new Date("2026-07-20T00:00:00.000Z"),
        display_name: "Site A",
        id: "33333333-3333-4333-8333-333333333333",
        organization_id: organizationId,
      },
    ]);

    try {
      const response = await app.inject({
        method: "POST",
        payload: { displayName: " Site A " },
        url: `/organizations/${organizationId}/sites`,
      });

      expect(response.statusCode).toBe(201);
      expect(response.json()).toMatchObject({
        displayName: "Site A",
        id: "33333333-3333-4333-8333-333333333333",
        organizationId,
      });
    } finally {
      await app.close();
    }
  });

  it("refuses a name with a null character, which PostgreSQL cannot store", async () => {
    const organizationId = "22222222-2222-4222-8222-222222222222";
    const app = createTestApp(() => "11111111-1111-4111-8111-111111111111", true);

    try {
      for (const [method, url] of [
        ["POST", `/organizations/${organizationId}/assets`],
        ["PATCH", "/assets/44444444-4444-4444-8444-444444444444"],
        ["POST", `/organizations/${organizationId}/sites`],
        ["PATCH", "/sites/33333333-3333-4333-8333-333333333333"],
      ] as const) {
        const response = await app.inject({
          method,
          payload: { displayName: "Boiler\0room" },
          url,
        });
        expect(response.statusCode, `${method} ${url}`).toBe(400);
        expect(response.json()).toEqual({ error: "invalid request" });
      }
    } finally {
      await app.close();
    }
  });
});
