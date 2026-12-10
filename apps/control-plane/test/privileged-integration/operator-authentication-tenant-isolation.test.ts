import { randomUUID } from "node:crypto";

import type { Pool, PoolClient } from "pg";
import { describe, expect, it } from "vitest";

import { createApp, type ControlPlaneDependencies } from "../../src/app.js";
import { createRuntimePool } from "../../src/database/runtime-pool.js";
import { DevicePresenceRepository } from "../../src/device-presence/repository.js";
import {
  createOpaqueAuthenticationBearer,
  digestOpaqueAuthenticationBearer,
  disposeOpaqueAuthenticationBearer,
  operatorSessionCookie,
} from "../../src/operator-authentication/boundary.js";
import type { OperatorOidcClient } from "../../src/operator-authentication/oidc-client.js";
import { OperatorAuthenticationRepository } from "../../src/operator-authentication/repository.js";
import { OperatorAuthenticationService } from "../../src/operator-authentication/service.js";
import { createMembershipAuthorizationPolicy } from "../../src/tenant-authorization/policy.js";

import { asError, createMigratorPool, throwFailures } from "./support.js";

interface Fixture {
  readonly assetAId: string;
  readonly assetBId: string;
  readonly bindingAId: string;
  readonly bindingBId: string;
  readonly deviceAId: string;
  readonly deviceBId: string;
  readonly organizationAId: string;
  readonly organizationBId: string;
  readonly subject: string;
  readonly userId: string;
}

function createFixture(): Fixture {
  return {
    assetAId: randomUUID(),
    assetBId: randomUUID(),
    bindingAId: randomUUID(),
    bindingBId: randomUUID(),
    deviceAId: randomUUID(),
    deviceBId: randomUUID(),
    organizationAId: randomUUID(),
    organizationBId: randomUUID(),
    subject: `operator-${randomUUID()}`,
    userId: randomUUID(),
  };
}

async function seedFixture(client: PoolClient, fixture: Fixture, issuer: string): Promise<void> {
  await client.query(
    `INSERT INTO remoteops.organizations (id, display_name)
     VALUES ($1, $2), ($3, $4)`,
    [
      fixture.organizationAId,
      "Authenticated organization A",
      fixture.organizationBId,
      "Authenticated organization B",
    ],
  );
  await client.query("INSERT INTO remoteops.users (id, display_name) VALUES ($1, $2)", [
    fixture.userId,
    "Authenticated operator",
  ]);
  await client.query(
    "INSERT INTO remoteops.organization_memberships (organization_id, user_id, role) VALUES ($1, $2, 'administrator')",
    [fixture.organizationAId, fixture.userId],
  );
  await client.query(
    `INSERT INTO remoteops.operator_identities (issuer, subject, user_id)
     VALUES ($1, $2, $3)`,
    [issuer, fixture.subject, fixture.userId],
  );
  await client.query(
    `INSERT INTO remoteops.assets (id, organization_id, display_name)
     VALUES ($1, $2, $3), ($4, $5, $6)`,
    [
      fixture.assetAId,
      fixture.organizationAId,
      "Authenticated asset A",
      fixture.assetBId,
      fixture.organizationBId,
      "Authenticated asset B",
    ],
  );
  await client.query(
    `INSERT INTO remoteops.devices (id, organization_id, state)
     VALUES ($1, $2, 'active'), ($3, $4, 'active')`,
    [fixture.deviceAId, fixture.organizationAId, fixture.deviceBId, fixture.organizationBId],
  );
  await client.query(
    `INSERT INTO remoteops.device_asset_bindings (
       id, organization_id, device_id, asset_id
     ) VALUES ($1, $2, $3, $4), ($5, $6, $7, $8)`,
    [
      fixture.bindingAId,
      fixture.organizationAId,
      fixture.deviceAId,
      fixture.assetAId,
      fixture.bindingBId,
      fixture.organizationBId,
      fixture.deviceBId,
      fixture.assetBId,
    ],
  );
}

async function cleanupFixture(
  client: PoolClient,
  fixture: Fixture,
  authentication: {
    readonly issuer: string;
    readonly sessionDigests: readonly Buffer[];
    readonly stateDigests: readonly Buffer[];
  },
): Promise<void> {
  const failures: Error[] = [];
  const remove = async (statement: string, values: unknown[], failure: string): Promise<void> => {
    try {
      await client.query(statement, values);
    } catch (error) {
      failures.push(asError(error, failure));
    }
  };

  await remove(
    "DELETE FROM remoteops.device_asset_bindings WHERE id = ANY($1::uuid[])",
    [[fixture.bindingAId, fixture.bindingBId]],
    "device asset binding cleanup failed",
  );
  await remove(
    "DELETE FROM remoteops.devices WHERE id = ANY($1::uuid[])",
    [[fixture.deviceAId, fixture.deviceBId]],
    "device cleanup failed",
  );
  await remove(
    "DELETE FROM remoteops.assets WHERE id = ANY($1::uuid[])",
    [[fixture.assetAId, fixture.assetBId]],
    "asset cleanup failed",
  );
  await remove(
    "DELETE FROM remoteops.operator_sessions WHERE token_digest = ANY($1::bytea[])",
    [authentication.sessionDigests],
    "operator session cleanup failed",
  );
  await remove(
    "DELETE FROM remoteops.operator_authentication_transactions WHERE state_digest = ANY($1::bytea[])",
    [authentication.stateDigests],
    "operator authentication transaction cleanup failed",
  );
  await remove(
    "DELETE FROM remoteops.operator_identities WHERE issuer = $1 AND subject = $2",
    [authentication.issuer, fixture.subject],
    "operator identity cleanup failed",
  );
  await remove(
    "DELETE FROM remoteops.organization_memberships WHERE user_id = $1",
    [fixture.userId],
    "organization membership cleanup failed",
  );
  await remove(
    "DELETE FROM remoteops.users WHERE id = $1",
    [fixture.userId],
    "user cleanup failed",
  );
  await remove(
    "DELETE FROM remoteops.organizations WHERE id = ANY($1::uuid[])",
    [[fixture.organizationAId, fixture.organizationBId]],
    "organization cleanup failed",
  );

  if (failures.length === 1) {
    const [failure] = failures;
    if (failure !== undefined) {
      throw failure;
    }
  }
  if (failures.length > 1) {
    throw new AggregateError(failures, "privileged tenant-isolation fixture cleanup failed");
  }
}

async function expectFixtureAbsent(
  client: PoolClient,
  fixture: Fixture,
  authentication: {
    readonly issuer: string;
    readonly sessionDigests: readonly Buffer[];
    readonly stateDigests: readonly Buffer[];
  },
): Promise<void> {
  const failures: Error[] = [];
  const verifyAbsent = async (
    statement: string,
    values: unknown[],
    failure: string,
  ): Promise<void> => {
    try {
      const result = await client.query<{ count: string }>(statement, values);
      expect(result.rows[0]?.count).toBe("0");
    } catch (error) {
      failures.push(asError(error, failure));
    }
  };

  await verifyAbsent(
    "SELECT count(*)::text AS count FROM remoteops.operator_sessions WHERE token_digest = ANY($1::bytea[])",
    [authentication.sessionDigests],
    "operator session absence verification failed",
  );
  await verifyAbsent(
    "SELECT count(*)::text AS count FROM remoteops.operator_authentication_transactions WHERE state_digest = ANY($1::bytea[])",
    [authentication.stateDigests],
    "operator authentication transaction absence verification failed",
  );
  await verifyAbsent(
    "SELECT count(*)::text AS count FROM remoteops.operator_identities WHERE issuer = $1 AND subject = $2",
    [authentication.issuer, fixture.subject],
    "operator identity absence verification failed",
  );
  await verifyAbsent(
    "SELECT count(*)::text AS count FROM remoteops.organization_memberships WHERE user_id = $1",
    [fixture.userId],
    "organization membership absence verification failed",
  );
  await verifyAbsent(
    "SELECT count(*)::text AS count FROM remoteops.device_asset_bindings WHERE id = ANY($1::uuid[])",
    [[fixture.bindingAId, fixture.bindingBId]],
    "device asset binding absence verification failed",
  );
  await verifyAbsent(
    "SELECT count(*)::text AS count FROM remoteops.devices WHERE id = ANY($1::uuid[])",
    [[fixture.deviceAId, fixture.deviceBId]],
    "device absence verification failed",
  );
  await verifyAbsent(
    "SELECT count(*)::text AS count FROM remoteops.assets WHERE id = ANY($1::uuid[])",
    [[fixture.assetAId, fixture.assetBId]],
    "asset absence verification failed",
  );
  await verifyAbsent(
    "SELECT count(*)::text AS count FROM remoteops.users WHERE id = $1",
    [fixture.userId],
    "user absence verification failed",
  );
  await verifyAbsent(
    "SELECT count(*)::text AS count FROM remoteops.organizations WHERE id = ANY($1::uuid[])",
    [[fixture.organizationAId, fixture.organizationBId]],
    "organization absence verification failed",
  );

  throwFailures(undefined, failures, "tenant-isolation fixture absence verification");
}

function applicationDependencies(
  pool: Pool,
  authenticationService: OperatorAuthenticationService,
): ControlPlaneDependencies {
  return {
    assetRepository: {} as ControlPlaneDependencies["assetRepository"],
    authorizationPolicy: createMembershipAuthorizationPolicy(pool),
    credentialRecoveryAuthorizationService: { authorize: () => Promise.resolve(undefined) },
    credentialRevocationService: { revoke: () => Promise.resolve(undefined) },
    devicePresenceRepository: new DevicePresenceRepository(pool),
    registrationMaterialIssuanceService: { issue: () => Promise.resolve(undefined) },
    siteRepository: {} as ControlPlaneDependencies["siteRepository"],
    trustedPrincipalResolver: (request) =>
      authenticationService.resolvePrincipal({
        method: request.method,
        origin: request.headers.origin,
        rawHeaders: request.raw.rawHeaders,
      }),
  };
}

describe("authenticated operator tenant isolation", () => {
  it("derives identity from a live session while memberships alone bound dashboard authority", async () => {
    let runtimePool: Pool | undefined;
    let migratorPool: Pool | undefined;
    const fixture = createFixture();
    const issuer = "https://identity.example.test/tenant";
    const externalOrigin = "https://ops.example.test";
    const sessionBearer = createOpaqueAuthenticationBearer();
    const sessionDigest = digestOpaqueAuthenticationBearer(sessionBearer);
    const sessionCookie = operatorSessionCookie(sessionBearer);
    const oidcClient: OperatorOidcClient = {
      async beginAuthorization() {
        throw new Error("unexpected login initiation");
      },
      async completeAuthorization() {
        throw new Error("unexpected callback completion");
      },
    };
    let migratorClient: PoolClient | undefined;
    let app: ReturnType<typeof createApp> | undefined;
    let primaryFailure: Error | undefined;
    const teardownFailures: Error[] = [];

    try {
      const runtimeDatabase = createRuntimePool();
      runtimePool = runtimeDatabase;
      const migratorDatabase = createMigratorPool();
      migratorPool = migratorDatabase;
      migratorClient = await migratorDatabase.connect();
      await seedFixture(migratorClient, fixture, issuer);
      const repository = new OperatorAuthenticationRepository(runtimeDatabase);
      await expect(
        repository.createSession({
          authenticatedAt: new Date(),
          issuer,
          subject: fixture.subject,
          tokenDigest: sessionDigest,
        }),
      ).resolves.toBe(true);

      const authenticationService = new OperatorAuthenticationService(
        repository,
        oidcClient,
        externalOrigin,
      );
      app = createApp(applicationDependencies(runtimeDatabase, authenticationService));
      const headers = { cookie: `${sessionCookie.name}=${sessionCookie.value}` };

      const authenticated = await app.inject({ headers, method: "GET", url: "/dashboard/devices" });
      expect(authenticated.statusCode).toBe(200);
      // ADR-008: the device by its asset's name, linked to its page.
      expect(authenticated.body).toContain(
        `<a href="/dashboard/devices/${fixture.deviceAId}">Authenticated asset A</a>`,
      );
      expect(authenticated.body).not.toContain("Authenticated asset B");
      expect(authenticated.body).not.toContain("Authenticated organization B");
      expect(authenticated.body).not.toContain(fixture.organizationBId);
      expect(authenticated.body).not.toContain(fixture.assetBId);
      expect(authenticated.body).not.toContain(fixture.deviceBId);

      await migratorClient.query(
        "DELETE FROM remoteops.organization_memberships WHERE organization_id = $1 AND user_id = $2",
        [fixture.organizationAId, fixture.userId],
      );
      const membershipRevoked = await app.inject({
        headers,
        method: "GET",
        url: "/dashboard/devices",
      });
      expect(membershipRevoked.statusCode).toBe(403);

      await migratorClient.query(
        "DELETE FROM remoteops.operator_identities WHERE issuer = $1 AND subject = $2",
        [issuer, fixture.subject],
      );
      const identityRevoked = await app.inject({
        headers,
        method: "GET",
        url: "/dashboard/devices",
      });
      expect(identityRevoked.statusCode).toBe(401);
    } catch (error) {
      primaryFailure = asError(error, "authenticated operator tenant-isolation test failed");
    } finally {
      if (app !== undefined) {
        try {
          await app.close();
        } catch (error) {
          teardownFailures.push(asError(error, "control-plane application shutdown failed"));
        }
      }

      let teardownClient = migratorClient;
      if (teardownClient === undefined && migratorPool !== undefined) {
        try {
          teardownClient = await migratorPool.connect();
        } catch (error) {
          teardownFailures.push(
            asError(error, "tenant-isolation teardown client acquisition failed"),
          );
        }
      }

      let destroyTeardownConnection = primaryFailure !== undefined;
      if (teardownClient !== undefined) {
        const authentication = {
          issuer,
          sessionDigests: [sessionDigest],
          stateDigests: [],
        };
        try {
          await cleanupFixture(teardownClient, fixture, authentication);
        } catch (error) {
          destroyTeardownConnection = true;
          teardownFailures.push(asError(error, "tenant-isolation fixture cleanup failed"));
        }
        try {
          await expectFixtureAbsent(teardownClient, fixture, authentication);
        } catch (error) {
          destroyTeardownConnection = true;
          teardownFailures.push(
            asError(error, "tenant-isolation fixture absence verification failed"),
          );
        }
        try {
          if (destroyTeardownConnection) {
            (teardownClient as unknown as { release(error?: Error | boolean): void }).release(true);
          } else {
            teardownClient.release();
          }
        } catch (error) {
          teardownFailures.push(asError(error, "tenant-isolation teardown release failed"));
        }
      }

      try {
        sessionDigest.fill(0);
      } catch (error) {
        teardownFailures.push(asError(error, "operator session digest disposal failed"));
      }
      try {
        disposeOpaqueAuthenticationBearer(sessionBearer);
      } catch (error) {
        teardownFailures.push(asError(error, "operator session bearer disposal failed"));
      }

      for (const [pool, failure] of [
        [runtimePool, "runtime privileged integration pool shutdown failed"],
        [migratorPool, "migrator privileged integration pool shutdown failed"],
      ] as const) {
        if (pool !== undefined) {
          try {
            await pool.end();
          } catch (error) {
            teardownFailures.push(asError(error, failure));
          }
        }
      }
    }

    throwFailures(primaryFailure, teardownFailures, "authenticated operator tenant-isolation test");
  });
});
