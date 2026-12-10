import { randomUUID } from "node:crypto";

import type { Pool, PoolClient } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { createApp } from "../../src/app.js";
import { createRuntimePool } from "../../src/database/runtime-pool.js";
import { AssetRepository } from "../../src/inventory/asset-repository.js";
import { SiteRepository } from "../../src/inventory/site-repository.js";
import { createMembershipAuthorizationPolicy } from "../../src/tenant-authorization/policy.js";

import { provisionFixtureRoots, removeFixtureRoots } from "./fixture-roots.js";
import {
  asError,
  expectDatabaseFailureWithinSavepoint,
  rollbackAndRelease,
  throwFailures,
} from "./support.js";

interface InventoryIsolationFixture {
  readonly assetAId: string;
  readonly assetBId: string;
  readonly assetCId: string;
  readonly missingSiteId: string;
  readonly multiMemberUserId: string;
  readonly noMemberUserId: string;
  readonly organizationAId: string;
  readonly organizationBId: string;
  readonly organizationCId: string;
  readonly randomAssetId: string;
  readonly randomOrganizationId: string;
  readonly randomSiteId: string;
  readonly runtimeCrossOrganizationAssetId: string;
  readonly runtimeGrantAssetId: string;
  readonly runtimeGrantSiteId: string;
  readonly siteAId: string;
  readonly siteBId: string;
  readonly siteCId: string;
  readonly userAId: string;
  readonly userBId: string;
}

function createFixture(): InventoryIsolationFixture {
  return {
    assetAId: randomUUID(),
    assetBId: randomUUID(),
    assetCId: randomUUID(),
    missingSiteId: randomUUID(),
    multiMemberUserId: randomUUID(),
    noMemberUserId: randomUUID(),
    organizationAId: randomUUID(),
    organizationBId: randomUUID(),
    organizationCId: randomUUID(),
    randomAssetId: randomUUID(),
    randomOrganizationId: randomUUID(),
    randomSiteId: randomUUID(),
    runtimeCrossOrganizationAssetId: randomUUID(),
    runtimeGrantAssetId: randomUUID(),
    runtimeGrantSiteId: randomUUID(),
    siteAId: randomUUID(),
    siteBId: randomUUID(),
    siteCId: randomUUID(),
    userAId: randomUUID(),
    userBId: randomUUID(),
  };
}

function collectionIds(value: unknown): string[] {
  if (!Array.isArray(value)) {
    throw new Error("expected a collection response");
  }

  const items: readonly unknown[] = value;

  return items
    .map((item) => {
      if (
        typeof item !== "object" ||
        item === null ||
        !("id" in item) ||
        typeof item.id !== "string"
      ) {
        throw new Error("expected every collection item to have an identifier");
      }
      return item.id;
    })
    .sort();
}

function responseId(value: unknown): string {
  if (
    typeof value !== "object" ||
    value === null ||
    !("id" in value) ||
    typeof value.id !== "string"
  ) {
    throw new Error("expected a resource response with an identifier");
  }

  return value.id;
}

async function seedFixture(client: PoolClient, fixture: InventoryIsolationFixture): Promise<void> {
  await provisionFixtureRoots({
    memberships: [
      { organizationId: fixture.organizationAId, userId: fixture.userAId },
      { organizationId: fixture.organizationBId, userId: fixture.userBId },
      { organizationId: fixture.organizationAId, userId: fixture.multiMemberUserId },
      { organizationId: fixture.organizationBId, userId: fixture.multiMemberUserId },
    ],
    organizations: [
      { displayName: "Inventory organization A", id: fixture.organizationAId },
      { displayName: "Inventory organization B", id: fixture.organizationBId },
      { displayName: "Inventory organization C", id: fixture.organizationCId },
    ],
    users: [
      { displayName: "Inventory user A", id: fixture.userAId },
      { displayName: "Inventory user B", id: fixture.userBId },
      { displayName: "Inventory multi-member user", id: fixture.multiMemberUserId },
      { displayName: "Inventory non-member user", id: fixture.noMemberUserId },
    ],
  });
  await client.query(
    `INSERT INTO remoteops.sites (id, organization_id, display_name)
     VALUES ($1, $2, $3), ($4, $5, $6), ($7, $8, $9)`,
    [
      fixture.siteAId,
      fixture.organizationAId,
      "Seed site A",
      fixture.siteBId,
      fixture.organizationBId,
      "Seed site B",
      fixture.siteCId,
      fixture.organizationCId,
      "Seed site C",
    ],
  );
  await client.query(
    `INSERT INTO remoteops.assets (id, organization_id, site_id, display_name)
     VALUES ($1, $2, $3, $4), ($5, $6, $7, $8), ($9, $10, $11, $12)`,
    [
      fixture.assetAId,
      fixture.organizationAId,
      fixture.siteAId,
      "Seed asset A",
      fixture.assetBId,
      fixture.organizationBId,
      fixture.siteBId,
      "Seed asset B",
      fixture.assetCId,
      fixture.organizationCId,
      fixture.siteCId,
      "Seed asset C",
    ],
  );
}

async function expectRollbackAbsence(
  fixture: InventoryIsolationFixture,
  siteIds: readonly string[],
  assetIds: readonly string[],
): Promise<void> {
  const verificationPool = createRuntimePool();
  let primaryFailure: Error | undefined;
  const teardownFailures: Error[] = [];

  try {
    const [organizations, users, memberships, sites, assets] = await Promise.all([
      verificationPool.query<{ count: string }>(
        "SELECT count(*)::text AS count FROM remoteops.organizations WHERE id = ANY($1::uuid[])",
        [
          [
            fixture.organizationAId,
            fixture.organizationBId,
            fixture.organizationCId,
            fixture.randomOrganizationId,
          ],
        ],
      ),
      verificationPool.query<{ count: string }>(
        "SELECT count(*)::text AS count FROM remoteops.users WHERE id = ANY($1::uuid[])",
        [[fixture.userAId, fixture.userBId, fixture.multiMemberUserId, fixture.noMemberUserId]],
      ),
      verificationPool.query<{ count: string }>(
        `SELECT count(*)::text AS count
         FROM remoteops.organization_memberships
         WHERE organization_id = ANY($1::uuid[]) OR user_id = ANY($2::uuid[])`,
        [
          [fixture.organizationAId, fixture.organizationBId, fixture.organizationCId],
          [fixture.userAId, fixture.userBId, fixture.multiMemberUserId, fixture.noMemberUserId],
        ],
      ),
      verificationPool.query<{ count: string }>(
        `SELECT count(*)::text AS count
         FROM remoteops.sites
         WHERE id = ANY($1::uuid[]) OR organization_id = ANY($2::uuid[])`,
        [siteIds, [fixture.organizationAId, fixture.organizationBId, fixture.organizationCId]],
      ),
      verificationPool.query<{ count: string }>(
        `SELECT count(*)::text AS count
         FROM remoteops.assets
         WHERE id = ANY($1::uuid[]) OR organization_id = ANY($2::uuid[])`,
        [assetIds, [fixture.organizationAId, fixture.organizationBId, fixture.organizationCId]],
      ),
    ]);

    expect(organizations.rows[0]?.count).toBe("0");
    expect(users.rows[0]?.count).toBe("0");
    expect(memberships.rows[0]?.count).toBe("0");
    expect(sites.rows[0]?.count).toBe("0");
    expect(assets.rows[0]?.count).toBe("0");
  } catch (error) {
    primaryFailure = asError(
      error,
      "inventory tenant-isolation fixture absence verification failed",
    );
  } finally {
    try {
      await verificationPool.end();
    } catch (error) {
      teardownFailures.push(
        asError(error, "inventory tenant-isolation verification pool shutdown failed"),
      );
    }
  }

  throwFailures(
    primaryFailure,
    teardownFailures,
    "inventory tenant-isolation fixture absence verification",
  );
}

describe("inventory tenant isolation runtime boundary", () => {
  let pool: Pool | undefined;

  beforeAll(() => {
    pool = createRuntimePool();
  });

  afterAll(async () => {
    await pool?.end();
  });

  it("enforces site and asset tenant isolation, same-organization relationships, runtime grants, and rollback cleanup", async () => {
    const testPool = pool;
    if (testPool === undefined) {
      throw new Error("the integration database pool was not initialized");
    }

    const fixture = createFixture();
    const siteIds = [
      fixture.siteAId,
      fixture.siteBId,
      fixture.siteCId,
      fixture.missingSiteId,
      fixture.randomSiteId,
      fixture.runtimeGrantSiteId,
    ];
    const assetIds = [
      fixture.assetAId,
      fixture.assetBId,
      fixture.assetCId,
      fixture.randomAssetId,
      fixture.runtimeCrossOrganizationAssetId,
      fixture.runtimeGrantAssetId,
    ];
    let client: PoolClient | undefined;
    let app: ReturnType<typeof createApp> | undefined;
    let transactionOpen = false;
    let primaryFailure: Error | undefined;
    const teardownFailures: Error[] = [];

    try {
      client = await testPool.connect();
      let trustedPrincipalId: string | undefined = fixture.userAId;
      let resolverThrows = false;
      const transactionClient = client;
      app = createApp({
        assetRepository: new AssetRepository(transactionClient),
        authorizationPolicy: createMembershipAuthorizationPolicy(transactionClient),
        credentialRecoveryAuthorizationService: { authorize: () => Promise.resolve(undefined) },
        credentialRevocationService: { revoke: () => Promise.resolve(undefined) },
        registrationMaterialIssuanceService: { issue: () => Promise.resolve(undefined) },
        siteRepository: new SiteRepository(transactionClient),
        trustedPrincipalResolver: () => {
          if (resolverThrows) {
            throw new Error("test resolver failure");
          }
          return trustedPrincipalId;
        },
      });

      await transactionClient.query("BEGIN");
      transactionOpen = true;
      await seedFixture(transactionClient, fixture);

      const genericNotFound = { error: "not found" };
      const forgedHeaders = {
        "x-remoteops-action": "asset:create",
        "x-remoteops-organization-id": fixture.organizationBId,
        "x-remoteops-principal-id": fixture.userBId,
      };

      const forgedHeaderCollection = await app.inject({
        headers: forgedHeaders,
        method: "GET",
        url: "/sites",
      });
      expect(forgedHeaderCollection.statusCode).toBe(200);
      expect(collectionIds(forgedHeaderCollection.json())).toEqual([fixture.siteAId]);

      const targetCountsBefore = await client.query<{ assets: string; sites: string }>(
        `SELECT
           (SELECT count(*)::text FROM remoteops.sites WHERE organization_id = $1) AS sites,
           (SELECT count(*)::text FROM remoteops.assets WHERE organization_id = $1) AS assets`,
        [fixture.organizationAId],
      );
      const targetOrganizationDenials = [
        await app.inject({
          method: "POST",
          payload: { displayName: "A cannot create a B site" },
          url: `/organizations/${fixture.organizationBId}/sites`,
        }),
        await app.inject({
          method: "POST",
          payload: { displayName: "A cannot create a missing site" },
          url: `/organizations/${fixture.randomOrganizationId}/sites`,
        }),
        await app.inject({
          method: "POST",
          payload: { displayName: "A cannot create a B asset", siteId: null },
          url: `/organizations/${fixture.organizationBId}/assets`,
        }),
        await app.inject({
          method: "POST",
          payload: { displayName: "A cannot create a missing asset", siteId: null },
          url: `/organizations/${fixture.randomOrganizationId}/assets`,
        }),
      ];
      for (const response of targetOrganizationDenials) {
        expect(response.statusCode).toBe(404);
        expect(response.json()).toEqual(genericNotFound);
      }
      const targetCountsAfter = await client.query<{ assets: string; sites: string }>(
        `SELECT
           (SELECT count(*)::text FROM remoteops.sites WHERE organization_id = $1) AS sites,
           (SELECT count(*)::text FROM remoteops.assets WHERE organization_id = $1) AS assets`,
        [fixture.organizationAId],
      );
      expect(targetCountsAfter.rows).toEqual(targetCountsBefore.rows);

      const createdSiteA = await app.inject({
        method: "POST",
        payload: { displayName: "Created site A" },
        url: `/organizations/${fixture.organizationAId}/sites`,
      });
      expect(createdSiteA.statusCode).toBe(201);
      const createdSiteAId = responseId(createdSiteA.json());
      siteIds.push(createdSiteAId);

      const createdUnattachedAssetA = await app.inject({
        method: "POST",
        payload: { displayName: "Created unattached asset A", siteId: null },
        url: `/organizations/${fixture.organizationAId}/assets`,
      });
      expect(createdUnattachedAssetA.statusCode).toBe(201);
      expect(createdUnattachedAssetA.json()).toMatchObject({
        organizationId: fixture.organizationAId,
        siteId: null,
      });
      const createdUnattachedAssetAId = responseId(createdUnattachedAssetA.json());
      assetIds.push(createdUnattachedAssetAId);

      const createdAttachedAssetA = await app.inject({
        method: "POST",
        payload: { displayName: "Created attached asset A", siteId: fixture.siteAId },
        url: `/organizations/${fixture.organizationAId}/assets`,
      });
      expect(createdAttachedAssetA.statusCode).toBe(201);
      expect(createdAttachedAssetA.json()).toMatchObject({
        organizationId: fixture.organizationAId,
        siteId: fixture.siteAId,
      });
      const createdAttachedAssetAId = responseId(createdAttachedAssetA.json());
      assetIds.push(createdAttachedAssetAId);

      const directSiteA = await app.inject({ method: "GET", url: `/sites/${fixture.siteAId}` });
      const directAssetA = await app.inject({ method: "GET", url: `/assets/${fixture.assetAId}` });
      expect(directSiteA.statusCode).toBe(200);
      expect(directSiteA.json()).toMatchObject({
        id: fixture.siteAId,
        organizationId: fixture.organizationAId,
      });
      expect(directAssetA.statusCode).toBe(200);
      expect(directAssetA.json()).toMatchObject({
        id: fixture.assetAId,
        organizationId: fixture.organizationAId,
        siteId: fixture.siteAId,
      });

      const updatedSiteA = await app.inject({
        method: "PATCH",
        payload: { displayName: "Updated seed site A" },
        url: `/sites/${fixture.siteAId}`,
      });
      const updatedAssetA = await app.inject({
        method: "PATCH",
        payload: { displayName: "Updated seed asset A" },
        url: `/assets/${fixture.assetAId}`,
      });
      expect(updatedSiteA.statusCode).toBe(200);
      expect(updatedSiteA.json()).toMatchObject({
        displayName: "Updated seed site A",
        id: fixture.siteAId,
      });
      expect(updatedAssetA.statusCode).toBe(200);
      expect(updatedAssetA.json()).toMatchObject({
        displayName: "Updated seed asset A",
        id: fixture.assetAId,
      });

      const assetStateBeforeRelationshipDenials = await client.query(
        "SELECT id, site_id FROM remoteops.assets WHERE id = $1",
        [fixture.assetAId],
      );
      const relationshipDenials = [
        await app.inject({
          method: "POST",
          payload: { displayName: "Cross-site asset", siteId: fixture.siteBId },
          url: `/organizations/${fixture.organizationAId}/assets`,
        }),
        await app.inject({
          method: "POST",
          payload: { displayName: "Missing-site asset", siteId: fixture.missingSiteId },
          url: `/organizations/${fixture.organizationAId}/assets`,
        }),
        await app.inject({
          method: "PATCH",
          payload: { siteId: fixture.siteBId },
          url: `/assets/${fixture.assetAId}`,
        }),
        await app.inject({
          method: "PATCH",
          payload: { siteId: fixture.missingSiteId },
          url: `/assets/${fixture.assetAId}`,
        }),
      ];
      for (const response of relationshipDenials) {
        expect(response.statusCode).toBe(404);
        expect(response.json()).toEqual(genericNotFound);
      }
      const assetStateAfterRelationshipDenials = await client.query(
        "SELECT id, site_id FROM remoteops.assets WHERE id = $1",
        [fixture.assetAId],
      );
      expect(assetStateAfterRelationshipDenials.rows).toEqual(
        assetStateBeforeRelationshipDenials.rows,
      );

      const unassignedAssetA = await app.inject({
        method: "PATCH",
        payload: { siteId: null },
        url: `/assets/${fixture.assetAId}`,
      });
      const reassignedAssetA = await app.inject({
        method: "PATCH",
        payload: { siteId: fixture.siteAId },
        url: `/assets/${fixture.assetAId}`,
      });
      expect(unassignedAssetA.statusCode).toBe(200);
      expect(unassignedAssetA.json()).toMatchObject({ id: fixture.assetAId, siteId: null });
      expect(reassignedAssetA.statusCode).toBe(200);
      expect(reassignedAssetA.json()).toMatchObject({
        id: fixture.assetAId,
        siteId: fixture.siteAId,
      });

      const aSites = await app.inject({ method: "GET", url: "/sites" });
      const aAssets = await app.inject({ method: "GET", url: "/assets" });
      expect(aSites.statusCode).toBe(200);
      expect(aAssets.statusCode).toBe(200);
      expect(collectionIds(aSites.json())).toEqual([fixture.siteAId, createdSiteAId].sort());
      expect(collectionIds(aAssets.json())).toEqual(
        [fixture.assetAId, createdUnattachedAssetAId, createdAttachedAssetAId].sort(),
      );

      trustedPrincipalId = fixture.userBId;
      const createdSiteB = await app.inject({
        method: "POST",
        payload: { displayName: "Created site B" },
        url: `/organizations/${fixture.organizationBId}/sites`,
      });
      expect(createdSiteB.statusCode).toBe(201);
      const createdSiteBId = responseId(createdSiteB.json());
      siteIds.push(createdSiteBId);

      const createdAttachedAssetB = await app.inject({
        method: "POST",
        payload: { displayName: "Created attached asset B", siteId: fixture.siteBId },
        url: `/organizations/${fixture.organizationBId}/assets`,
      });
      expect(createdAttachedAssetB.statusCode).toBe(201);
      const createdAttachedAssetBId = responseId(createdAttachedAssetB.json());
      assetIds.push(createdAttachedAssetBId);

      const directSiteB = await app.inject({ method: "GET", url: `/sites/${fixture.siteBId}` });
      const directAssetB = await app.inject({ method: "GET", url: `/assets/${fixture.assetBId}` });
      const updatedSiteB = await app.inject({
        method: "PATCH",
        payload: { displayName: "Updated seed site B" },
        url: `/sites/${fixture.siteBId}`,
      });
      const updatedAssetB = await app.inject({
        method: "PATCH",
        payload: { displayName: "Updated seed asset B" },
        url: `/assets/${fixture.assetBId}`,
      });
      expect(directSiteB.statusCode).toBe(200);
      expect(directAssetB.statusCode).toBe(200);
      expect(updatedSiteB.statusCode).toBe(200);
      expect(updatedAssetB.statusCode).toBe(200);
      expect(updatedSiteB.json()).toMatchObject({
        displayName: "Updated seed site B",
        id: fixture.siteBId,
      });
      expect(updatedAssetB.json()).toMatchObject({
        displayName: "Updated seed asset B",
        id: fixture.assetBId,
      });

      const bSites = await app.inject({ method: "GET", url: "/sites" });
      const bAssets = await app.inject({ method: "GET", url: "/assets" });
      expect(collectionIds(bSites.json())).toEqual([fixture.siteBId, createdSiteBId].sort());
      expect(collectionIds(bAssets.json())).toEqual(
        [fixture.assetBId, createdAttachedAssetBId].sort(),
      );

      trustedPrincipalId = fixture.userAId;
      const protectedBStateBeforeCrossTenantRequests = await client.query(
        `SELECT id, display_name, site_id
         FROM remoteops.assets
         WHERE id = $1
         UNION ALL
         SELECT id, display_name, NULL::uuid AS site_id
         FROM remoteops.sites
         WHERE id = $2
         ORDER BY id`,
        [fixture.assetBId, fixture.siteBId],
      );
      const crossTenantResponses = [
        await app.inject({ method: "GET", url: `/sites/${fixture.siteBId}` }),
        await app.inject({ method: "GET", url: `/sites/${fixture.randomSiteId}` }),
        await app.inject({
          method: "PATCH",
          payload: { displayName: "Cross-tenant site mutation" },
          url: `/sites/${fixture.siteBId}`,
        }),
        await app.inject({
          method: "PATCH",
          payload: { displayName: "Missing site mutation" },
          url: `/sites/${fixture.randomSiteId}`,
        }),
        await app.inject({ method: "GET", url: `/assets/${fixture.assetBId}` }),
        await app.inject({ method: "GET", url: `/assets/${fixture.randomAssetId}` }),
        await app.inject({
          method: "PATCH",
          payload: { displayName: "Cross-tenant asset mutation" },
          url: `/assets/${fixture.assetBId}`,
        }),
        await app.inject({
          method: "PATCH",
          payload: { displayName: "Missing asset mutation" },
          url: `/assets/${fixture.randomAssetId}`,
        }),
      ];
      for (const response of crossTenantResponses) {
        expect(response.statusCode).toBe(404);
        expect(response.json()).toEqual(genericNotFound);
      }
      const protectedBStateAfterCrossTenantRequests = await client.query(
        `SELECT id, display_name, site_id
         FROM remoteops.assets
         WHERE id = $1
         UNION ALL
         SELECT id, display_name, NULL::uuid AS site_id
         FROM remoteops.sites
         WHERE id = $2
         ORDER BY id`,
        [fixture.assetBId, fixture.siteBId],
      );
      expect(protectedBStateAfterCrossTenantRequests.rows).toEqual(
        protectedBStateBeforeCrossTenantRequests.rows,
      );

      trustedPrincipalId = fixture.noMemberUserId;
      const noMembershipResponses = [
        await app.inject({
          method: "GET",
          url: `/sites?organizationId=${fixture.organizationAId}`,
        }),
        await app.inject({
          method: "GET",
          url: `/assets?organizationId=${fixture.organizationAId}`,
        }),
        await app.inject({ method: "GET", url: `/sites/${fixture.siteAId}` }),
        await app.inject({
          method: "POST",
          payload: { organizationId: fixture.organizationBId },
          url: "/organizations/not-a-uuid/sites",
        }),
        await app.inject({
          method: "POST",
          payload: { displayName: "", organizationId: fixture.organizationBId },
          url: `/organizations/${fixture.organizationAId}/assets?organizationId=${fixture.organizationBId}`,
        }),
        await app.inject({
          method: "PATCH",
          payload: { displayName: "", organizationId: fixture.organizationBId },
          url: `/sites/not-a-uuid?organizationId=${fixture.organizationBId}`,
        }),
        await app.inject({
          method: "PATCH",
          payload: { organizationId: fixture.organizationBId, siteId: fixture.siteBId },
          url: `/assets/not-a-uuid?organizationId=${fixture.organizationBId}`,
        }),
      ];
      for (const response of noMembershipResponses) {
        expect(response.statusCode).toBe(403);
        expect(response.json()).toEqual({ error: "forbidden" });
      }

      trustedPrincipalId = undefined;
      const missingResolverResponse = await app.inject({
        headers: forgedHeaders,
        method: "GET",
        url: `/assets?organizationId=${fixture.organizationBId}`,
      });
      resolverThrows = true;
      const throwingResolverResponse = await app.inject({
        method: "PATCH",
        payload: { organizationId: fixture.organizationBId, siteId: fixture.siteBId },
        url: `/assets/not-a-uuid?organizationId=${fixture.organizationBId}`,
      });
      resolverThrows = false;
      expect(missingResolverResponse.statusCode).toBe(401);
      expect(missingResolverResponse.json()).toEqual({ error: "unauthenticated" });
      expect(throwingResolverResponse.statusCode).toBe(401);
      expect(throwingResolverResponse.json()).toEqual({ error: "unauthenticated" });

      trustedPrincipalId = fixture.userAId;
      const strictAuthenticatedResponses = [
        await app.inject({
          headers: forgedHeaders,
          method: "GET",
          url: `/assets?organizationId=${fixture.organizationBId}`,
        }),
        await app.inject({ method: "GET", url: "/sites?action=asset:create" }),
        await app.inject({
          method: "POST",
          payload: {
            action: "asset:create",
            displayName: "Forged organization site",
            organizationId: fixture.organizationBId,
          },
          url: `/organizations/${fixture.organizationAId}/sites`,
        }),
        await app.inject({
          method: "PATCH",
          payload: { displayName: "Forged asset update", organizationId: fixture.organizationBId },
          url: `/assets/${fixture.assetAId}`,
        }),
      ];
      for (const response of strictAuthenticatedResponses) {
        expect(response.statusCode).toBe(400);
        expect(response.json()).toEqual({ error: "invalid request" });
      }

      trustedPrincipalId = fixture.multiMemberUserId;
      const multiMemberCreatedSiteA = await app.inject({
        method: "POST",
        payload: { displayName: "Multi-member site A" },
        url: `/organizations/${fixture.organizationAId}/sites`,
      });
      const multiMemberCreatedAssetB = await app.inject({
        method: "POST",
        payload: { displayName: "Multi-member asset B", siteId: fixture.siteBId },
        url: `/organizations/${fixture.organizationBId}/assets`,
      });
      expect(multiMemberCreatedSiteA.statusCode).toBe(201);
      expect(multiMemberCreatedAssetB.statusCode).toBe(201);
      const multiMemberCreatedSiteAId = responseId(multiMemberCreatedSiteA.json());
      const multiMemberCreatedAssetBId = responseId(multiMemberCreatedAssetB.json());
      siteIds.push(multiMemberCreatedSiteAId);
      assetIds.push(multiMemberCreatedAssetBId);

      const multiMemberDirectB = await app.inject({
        method: "GET",
        url: `/assets/${fixture.assetBId}`,
      });
      const multiMemberPatchedB = await app.inject({
        method: "PATCH",
        payload: { displayName: "Multi-member updated asset B" },
        url: `/assets/${fixture.assetBId}`,
      });
      expect(multiMemberDirectB.statusCode).toBe(200);
      expect(multiMemberPatchedB.statusCode).toBe(200);
      expect(multiMemberPatchedB.json()).toMatchObject({
        displayName: "Multi-member updated asset B",
        id: fixture.assetBId,
        organizationId: fixture.organizationBId,
      });
      const multiMemberDirectSiteB = await app.inject({
        method: "GET",
        url: `/sites/${fixture.siteBId}`,
      });
      const multiMemberPatchedSiteB = await app.inject({
        method: "PATCH",
        payload: { displayName: "Multi-member updated site B" },
        url: `/sites/${fixture.siteBId}`,
      });
      expect(multiMemberDirectSiteB.statusCode).toBe(200);
      expect(multiMemberPatchedSiteB.statusCode).toBe(200);
      expect(multiMemberPatchedSiteB.json()).toMatchObject({
        displayName: "Multi-member updated site B",
        id: fixture.siteBId,
        organizationId: fixture.organizationBId,
      });

      const multiMemberSites = await app.inject({ method: "GET", url: "/sites" });
      const multiMemberAssets = await app.inject({ method: "GET", url: "/assets" });
      expect(multiMemberSites.statusCode).toBe(200);
      expect(multiMemberAssets.statusCode).toBe(200);
      expect(collectionIds(multiMemberSites.json())).toEqual(
        [
          fixture.siteAId,
          createdSiteAId,
          fixture.siteBId,
          createdSiteBId,
          multiMemberCreatedSiteAId,
        ].sort(),
      );
      expect(collectionIds(multiMemberAssets.json())).toEqual(
        [
          fixture.assetAId,
          createdUnattachedAssetAId,
          createdAttachedAssetAId,
          fixture.assetBId,
          createdAttachedAssetBId,
          multiMemberCreatedAssetBId,
        ].sort(),
      );

      // A member of two organizations reaches nothing of a third one.
      const unjoinedOrganizationResponses = [
        await app.inject({ method: "GET", url: `/sites/${fixture.siteCId}` }),
        await app.inject({
          method: "PATCH",
          payload: { displayName: "Unjoined site mutation" },
          url: `/sites/${fixture.siteCId}`,
        }),
        await app.inject({ method: "GET", url: `/assets/${fixture.assetCId}` }),
        await app.inject({
          method: "PATCH",
          payload: { displayName: "Unjoined asset mutation" },
          url: `/assets/${fixture.assetCId}`,
        }),
      ];
      for (const response of unjoinedOrganizationResponses) {
        expect(response.statusCode).toBe(404);
        expect(response.json()).toEqual(genericNotFound);
      }
      const unjoinedOrganizationNames = await client.query<{ display_name: string }>(
        `SELECT display_name FROM remoteops.sites WHERE id = $1
         UNION ALL
         SELECT display_name FROM remoteops.assets WHERE id = $2
         ORDER BY display_name`,
        [fixture.siteCId, fixture.assetCId],
      );
      expect(unjoinedOrganizationNames.rows).toEqual([
        { display_name: "Seed asset C" },
        { display_name: "Seed site C" },
      ]);

      await expectDatabaseFailureWithinSavepoint(
        transactionClient,
        "expected_inventory_fk_insert_failure",
        "23503",
        async () =>
          transactionClient.query(
            `INSERT INTO remoteops.assets (id, organization_id, site_id, display_name)
             VALUES ($1, $2, $3, $4)`,
            [
              fixture.runtimeCrossOrganizationAssetId,
              fixture.organizationAId,
              fixture.siteBId,
              "Runtime cross-organization foreign-key denial",
            ],
          ),
      );
      await expectDatabaseFailureWithinSavepoint(
        transactionClient,
        "expected_inventory_fk_update_failure",
        "23503",
        async () =>
          transactionClient.query("UPDATE remoteops.assets SET site_id = $2 WHERE id = $1", [
            fixture.assetAId,
            fixture.siteBId,
          ]),
      );
      await client.query("UPDATE remoteops.assets SET site_id = NULL WHERE id = $1", [
        fixture.assetAId,
      ]);
      await client.query("UPDATE remoteops.assets SET site_id = $2 WHERE id = $1", [
        fixture.assetAId,
        fixture.siteAId,
      ]);

      const runtimeSelect = await client.query(
        `SELECT site.id AS site_id, asset.id AS asset_id
         FROM remoteops.sites AS site
         JOIN remoteops.assets AS asset ON asset.site_id = site.id
         WHERE site.id = $1 AND asset.id = $2`,
        [fixture.siteAId, fixture.assetAId],
      );
      expect(runtimeSelect.rows).toEqual([
        { asset_id: fixture.assetAId, site_id: fixture.siteAId },
      ]);

      await client.query(
        "INSERT INTO remoteops.sites (id, organization_id, display_name) VALUES ($1, $2, $3)",
        [fixture.runtimeGrantSiteId, fixture.organizationAId, "Runtime grant site"],
      );
      await client.query(
        `INSERT INTO remoteops.assets (id, organization_id, site_id, display_name)
         VALUES ($1, $2, $3, $4)`,
        [
          fixture.runtimeGrantAssetId,
          fixture.organizationAId,
          fixture.runtimeGrantSiteId,
          "Runtime grant asset",
        ],
      );
      const allowedSiteUpdate = await client.query(
        "UPDATE remoteops.sites SET display_name = $2 WHERE id = $1",
        [fixture.runtimeGrantSiteId, "Runtime grant site updated"],
      );
      const allowedAssetDisplayNameUpdate = await client.query(
        "UPDATE remoteops.assets SET display_name = $2 WHERE id = $1",
        [fixture.runtimeGrantAssetId, "Runtime grant asset updated"],
      );
      const allowedAssetNullSiteUpdate = await client.query(
        "UPDATE remoteops.assets SET site_id = NULL WHERE id = $1",
        [fixture.runtimeGrantAssetId],
      );
      const allowedAssetSameOrganizationSiteUpdate = await client.query(
        "UPDATE remoteops.assets SET site_id = $2 WHERE id = $1",
        [fixture.runtimeGrantAssetId, fixture.runtimeGrantSiteId],
      );
      expect(allowedSiteUpdate.rowCount).toBe(1);
      expect(allowedAssetDisplayNameUpdate.rowCount).toBe(1);
      expect(allowedAssetNullSiteUpdate.rowCount).toBe(1);
      expect(allowedAssetSameOrganizationSiteUpdate.rowCount).toBe(1);

      const disposableRuntimeTable = `runtime_inventory_${randomUUID().replaceAll("-", "_")}`;
      const deniedRuntimeStatements: Array<{
        readonly savepoint: string;
        readonly statement: () => Promise<unknown>;
      }> = [
        {
          savepoint: "expected_runtime_inventory_delete_denial",
          statement: async () =>
            transactionClient.query("DELETE FROM remoteops.assets WHERE id = $1", [
              fixture.runtimeGrantAssetId,
            ]),
        },
        {
          savepoint: "expected_runtime_site_delete_denial",
          statement: async () =>
            transactionClient.query("DELETE FROM remoteops.sites WHERE id = $1", [
              fixture.runtimeGrantSiteId,
            ]),
        },
        {
          savepoint: "expected_runtime_inventory_truncate_denial",
          statement: async () => transactionClient.query("TRUNCATE TABLE remoteops.assets"),
        },
        {
          savepoint: "expected_runtime_inventory_ddl_denial",
          statement: async () =>
            transactionClient.query(
              `CREATE TABLE remoteops.${disposableRuntimeTable} (id integer)`,
            ),
        },
        {
          savepoint: "expected_runtime_site_organization_update_denial",
          statement: async () =>
            transactionClient.query(
              "UPDATE remoteops.sites SET organization_id = $2 WHERE id = $1",
              [fixture.runtimeGrantSiteId, fixture.organizationBId],
            ),
        },
        {
          savepoint: "expected_runtime_asset_organization_update_denial",
          statement: async () =>
            transactionClient.query(
              "UPDATE remoteops.assets SET organization_id = $2 WHERE id = $1",
              [fixture.runtimeGrantAssetId, fixture.organizationBId],
            ),
        },
        {
          savepoint: "expected_runtime_site_created_at_update_denial",
          statement: async () =>
            transactionClient.query(
              "UPDATE remoteops.sites SET created_at = CURRENT_TIMESTAMP WHERE id = $1",
              [fixture.runtimeGrantSiteId],
            ),
        },
        {
          savepoint: "expected_runtime_asset_created_at_update_denial",
          statement: async () =>
            transactionClient.query(
              "UPDATE remoteops.assets SET created_at = CURRENT_TIMESTAMP WHERE id = $1",
              [fixture.runtimeGrantAssetId],
            ),
        },
      ];
      for (const deniedRuntimeStatement of deniedRuntimeStatements) {
        await expectDatabaseFailureWithinSavepoint(
          transactionClient,
          deniedRuntimeStatement.savepoint,
          "42501",
          deniedRuntimeStatement.statement,
        );
      }

      await transactionClient.query("ROLLBACK");
      transactionOpen = false;
    } catch (error) {
      primaryFailure = asError(error, "inventory tenant-isolation behavior failed");
    } finally {
      if (app !== undefined) {
        try {
          await app.close();
        } catch (error) {
          teardownFailures.push(
            asError(error, "inventory tenant-isolation application shutdown failed"),
          );
        }
      }
      await rollbackAndRelease(client, transactionOpen, teardownFailures);
      try {
        await removeFixtureRoots({
          memberships: [
            { organizationId: fixture.organizationAId, userId: fixture.userAId },
            { organizationId: fixture.organizationBId, userId: fixture.userBId },
            { organizationId: fixture.organizationAId, userId: fixture.multiMemberUserId },
            { organizationId: fixture.organizationBId, userId: fixture.multiMemberUserId },
          ],
          organizations: [
            { displayName: "Inventory organization A", id: fixture.organizationAId },
            { displayName: "Inventory organization B", id: fixture.organizationBId },
            { displayName: "Inventory organization C", id: fixture.organizationCId },
          ],
          users: [
            { displayName: "Inventory user A", id: fixture.userAId },
            { displayName: "Inventory user B", id: fixture.userBId },
            { displayName: "Inventory multi-member user", id: fixture.multiMemberUserId },
            { displayName: "Inventory non-member user", id: fixture.noMemberUserId },
          ],
        });
      } catch (error) {
        teardownFailures.push(
          asError(error, "inventory tenant-isolation fixture root cleanup failed"),
        );
      }
      try {
        await expectRollbackAbsence(fixture, siteIds, assetIds);
      } catch (error) {
        teardownFailures.push(
          asError(error, "inventory tenant-isolation fixture absence verification failed"),
        );
      }
    }

    throwFailures(primaryFailure, teardownFailures, "inventory tenant-isolation behavior");
  });
});
