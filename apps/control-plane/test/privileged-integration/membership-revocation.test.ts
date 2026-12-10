import { randomUUID } from "node:crypto";

import type { Pool, PoolClient } from "pg";
import { describe, expect, it } from "vitest";

import { createRuntimePool } from "../../src/database/runtime-pool.js";
import { AssetRepository } from "../../src/inventory/asset-repository.js";
import { SiteRepository } from "../../src/inventory/site-repository.js";
import { createMembershipAuthorizationPolicy } from "../../src/tenant-authorization/policy.js";

import { createMigratorPool, rollbackIfOpen, throwFailures } from "./support.js";

interface RevocationFixture {
  readonly deniedAssetId: string;
  readonly deniedSiteId: string;
  readonly organizationId: string;
  readonly principalId: string;
  readonly seedAssetId: string;
  readonly seedSiteId: string;
}

function createFixture(): RevocationFixture {
  return {
    deniedAssetId: randomUUID(),
    deniedSiteId: randomUUID(),
    organizationId: randomUUID(),
    principalId: randomUUID(),
    seedAssetId: randomUUID(),
    seedSiteId: randomUUID(),
  };
}

function safePrimaryFailure(error: unknown): Error {
  if (error instanceof Error) {
    return error;
  }

  return new Error("privileged membership-revocation behavior failed");
}

async function cleanupGeneratedRows(client: PoolClient, fixture: RevocationFixture): Promise<void> {
  await client.query("BEGIN");

  try {
    await client.query(
      "DELETE FROM remoteops.assets WHERE id = ANY($1::uuid[]) OR organization_id = $2",
      [[fixture.seedAssetId, fixture.deniedAssetId], fixture.organizationId],
    );
    await client.query(
      "DELETE FROM remoteops.sites WHERE id = ANY($1::uuid[]) OR organization_id = $2",
      [[fixture.seedSiteId, fixture.deniedSiteId], fixture.organizationId],
    );
    await client.query(
      "DELETE FROM remoteops.organization_memberships WHERE organization_id = $1 AND user_id = $2",
      [fixture.organizationId, fixture.principalId],
    );
    await client.query("DELETE FROM remoteops.users WHERE id = $1", [fixture.principalId]);
    await client.query("DELETE FROM remoteops.organizations WHERE id = $1", [
      fixture.organizationId,
    ]);
    await client.query("COMMIT");
  } catch (error) {
    try {
      await client.query("ROLLBACK");
    } catch (rollbackError) {
      throw new AggregateError(
        [safePrimaryFailure(error), safePrimaryFailure(rollbackError)],
        "exact generated-row cleanup and rollback failed",
        { cause: rollbackError },
      );
    }
    throw error;
  }
}

async function expectGeneratedRowsAbsent(fixture: RevocationFixture): Promise<void> {
  let verificationPool: Pool | undefined;
  let verificationClient: PoolClient | undefined;
  let primaryFailure: Error | undefined;
  const teardownFailures: Error[] = [];

  try {
    verificationPool = createRuntimePool();
    verificationClient = await verificationPool.connect();
    const organizations = await verificationClient.query<{ count: string }>(
      "SELECT count(*)::text AS count FROM remoteops.organizations WHERE id = $1",
      [fixture.organizationId],
    );
    const users = await verificationClient.query<{ count: string }>(
      "SELECT count(*)::text AS count FROM remoteops.users WHERE id = $1",
      [fixture.principalId],
    );
    const memberships = await verificationClient.query<{ count: string }>(
      `SELECT count(*)::text AS count
       FROM remoteops.organization_memberships
       WHERE organization_id = $1 AND user_id = $2`,
      [fixture.organizationId, fixture.principalId],
    );
    const sites = await verificationClient.query<{ count: string }>(
      `SELECT count(*)::text AS count
       FROM remoteops.sites
       WHERE id = ANY($1::uuid[]) OR organization_id = $2`,
      [[fixture.seedSiteId, fixture.deniedSiteId], fixture.organizationId],
    );
    const assets = await verificationClient.query<{ count: string }>(
      `SELECT count(*)::text AS count
       FROM remoteops.assets
       WHERE id = ANY($1::uuid[]) OR organization_id = $2`,
      [[fixture.seedAssetId, fixture.deniedAssetId], fixture.organizationId],
    );

    expect(organizations.rows[0]?.count).toBe("0");
    expect(users.rows[0]?.count).toBe("0");
    expect(memberships.rows[0]?.count).toBe("0");
    expect(sites.rows[0]?.count).toBe("0");
    expect(assets.rows[0]?.count).toBe("0");
  } catch (error) {
    primaryFailure = safePrimaryFailure(error);
  } finally {
    if (verificationClient !== undefined) {
      try {
        verificationClient.release();
      } catch (error) {
        teardownFailures.push(safePrimaryFailure(error));
      }
    }
    if (verificationPool !== undefined) {
      try {
        await verificationPool.end();
      } catch (error) {
        teardownFailures.push(safePrimaryFailure(error));
      }
    }
  }

  throwFailures(primaryFailure, teardownFailures, "membership-revocation absence verification");
}

describe("privileged membership revocation between policy scope and repository use", () => {
  it("rechecks membership after a real scope becomes stale without mutating inventory", async () => {
    const fixture = createFixture();
    let runtimePoolForTeardown: Pool | undefined;
    let migratorPoolForTeardown: Pool | undefined;
    let runtimeClient: PoolClient | undefined;
    let migratorClient: PoolClient | undefined;
    let migratorTransactionOpen = false;
    let primaryFailure: Error | undefined;
    const teardownFailures: Error[] = [];

    try {
      const runtimePool = createRuntimePool();
      runtimePoolForTeardown = runtimePool;
      const migratorPool = createMigratorPool();
      migratorPoolForTeardown = migratorPool;
      runtimeClient = await runtimePool.connect();
      migratorClient = await migratorPool.connect();

      await migratorClient.query("BEGIN");
      migratorTransactionOpen = true;
      await migratorClient.query(
        "INSERT INTO remoteops.organizations (id, display_name) VALUES ($1, $2)",
        [fixture.organizationId, "Privileged revocation organization"],
      );
      await migratorClient.query("INSERT INTO remoteops.users (id, display_name) VALUES ($1, $2)", [
        fixture.principalId,
        "Privileged revocation principal",
      ]);
      await migratorClient.query(
        "INSERT INTO remoteops.organization_memberships (organization_id, user_id, role) VALUES ($1, $2, 'administrator')",
        [fixture.organizationId, fixture.principalId],
      );
      await migratorClient.query(
        "INSERT INTO remoteops.sites (id, organization_id, display_name) VALUES ($1, $2, $3)",
        [fixture.seedSiteId, fixture.organizationId, "Seed site before revocation"],
      );
      await migratorClient.query(
        `INSERT INTO remoteops.assets (id, organization_id, site_id, display_name)
         VALUES ($1, $2, $3, $4)`,
        [
          fixture.seedAssetId,
          fixture.organizationId,
          fixture.seedSiteId,
          "Seed asset before revocation",
        ],
      );
      await migratorClient.query("COMMIT");
      migratorTransactionOpen = false;

      const policy = createMembershipAuthorizationPolicy(runtimeClient);
      const staleScope = await policy.authorize(
        { kind: "operator", userId: fixture.principalId },
        "site:read",
      );
      expect(staleScope).toBeDefined();
      if (staleScope === undefined) {
        throw new Error("membership authorization did not create a real scope before revocation");
      }

      await migratorClient.query("BEGIN");
      migratorTransactionOpen = true;
      const revocation = await migratorClient.query(
        "DELETE FROM remoteops.organization_memberships WHERE organization_id = $1 AND user_id = $2",
        [fixture.organizationId, fixture.principalId],
      );
      expect(revocation.rowCount).toBe(1);
      await migratorClient.query("COMMIT");
      migratorTransactionOpen = false;

      const siteRepository = new SiteRepository(runtimeClient);
      const assetRepository = new AssetRepository(runtimeClient);
      const sites = await siteRepository.list(staleScope);
      const assets = await assetRepository.list(staleScope);
      const directSite = await siteRepository.findById(staleScope, fixture.seedSiteId);
      const directAsset = await assetRepository.findById(staleScope, fixture.seedAssetId);
      const deniedSite = await siteRepository.create(staleScope, {
        displayName: "Denied site after revocation",
        organizationId: fixture.organizationId,
      });
      const deniedAsset = await assetRepository.create(staleScope, {
        displayName: "Denied asset after revocation",
        organizationId: fixture.organizationId,
        siteId: fixture.seedSiteId,
      });
      expect(sites).toEqual([]);
      expect(assets).toEqual([]);
      expect(directSite).toBeUndefined();
      expect(directAsset).toBeUndefined();
      expect(deniedSite).toBeUndefined();
      expect(deniedAsset).toBeUndefined();
      expect(
        await siteRepository.updateDisplayName(
          staleScope,
          fixture.seedSiteId,
          "Denied site display-name update",
        ),
      ).toBeUndefined();
      expect(
        await assetRepository.updateDisplayName(
          staleScope,
          fixture.seedAssetId,
          "Denied asset display-name update",
        ),
      ).toBeUndefined();
      expect(
        await assetRepository.updateSiteId(staleScope, fixture.seedAssetId, null),
      ).toBeUndefined();

      const persistedSites = await runtimeClient.query<{ display_name: string; id: string }>(
        "SELECT id, display_name FROM remoteops.sites WHERE id = ANY($1::uuid[]) OR organization_id = $2 ORDER BY id",
        [[fixture.seedSiteId, fixture.deniedSiteId], fixture.organizationId],
      );
      const persistedAssets = await runtimeClient.query<{
        display_name: string;
        id: string;
        site_id: string | null;
      }>(
        "SELECT id, display_name, site_id FROM remoteops.assets WHERE id = ANY($1::uuid[]) OR organization_id = $2 ORDER BY id",
        [[fixture.seedAssetId, fixture.deniedAssetId], fixture.organizationId],
      );
      expect(persistedSites.rows).toEqual([
        { display_name: "Seed site before revocation", id: fixture.seedSiteId },
      ]);
      expect(persistedAssets.rows).toEqual([
        {
          display_name: "Seed asset before revocation",
          id: fixture.seedAssetId,
          site_id: fixture.seedSiteId,
        },
      ]);
    } catch (error) {
      primaryFailure = safePrimaryFailure(error);
    } finally {
      let migratorConnectionBroken = false;
      try {
        await rollbackIfOpen(migratorClient, migratorTransactionOpen);
      } catch (error) {
        migratorConnectionBroken = true;
        teardownFailures.push(safePrimaryFailure(error));
      }

      let cleanupClient = migratorClient;
      if (migratorConnectionBroken && cleanupClient !== undefined) {
        try {
          (cleanupClient as unknown as { release(error?: Error | boolean): void }).release(true);
        } catch (error) {
          teardownFailures.push(safePrimaryFailure(error));
        }
        cleanupClient = undefined;
      }
      if (cleanupClient === undefined && migratorPoolForTeardown !== undefined) {
        try {
          cleanupClient = await migratorPoolForTeardown.connect();
        } catch (error) {
          teardownFailures.push(safePrimaryFailure(error));
        }
      }

      let cleanupConnectionBroken = false;
      if (cleanupClient !== undefined) {
        try {
          await cleanupGeneratedRows(cleanupClient, fixture);
        } catch (error) {
          cleanupConnectionBroken = true;
          teardownFailures.push(safePrimaryFailure(error));
        }
        try {
          if (cleanupConnectionBroken) {
            (cleanupClient as unknown as { release(error?: Error | boolean): void }).release(true);
          } else {
            cleanupClient.release();
          }
        } catch (error) {
          teardownFailures.push(safePrimaryFailure(error));
        }
      } else {
        teardownFailures.push(
          new Error("migrator connection was unavailable for exact generated-row cleanup"),
        );
      }

      if (runtimeClient !== undefined) {
        try {
          if (primaryFailure !== undefined) {
            (runtimeClient as unknown as { release(error?: Error | boolean): void }).release(true);
          } else {
            runtimeClient.release();
          }
        } catch (error) {
          teardownFailures.push(safePrimaryFailure(error));
        }
      }
      try {
        await expectGeneratedRowsAbsent(fixture);
      } catch (error) {
        teardownFailures.push(safePrimaryFailure(error));
      }
      for (const [pool, failure] of [
        [runtimePoolForTeardown, "runtime pool shutdown failed"],
        [migratorPoolForTeardown, "migrator pool shutdown failed"],
      ] as const) {
        if (pool !== undefined) {
          try {
            await pool.end();
          } catch (error) {
            teardownFailures.push(new Error(failure, { cause: error }));
          }
        }
      }
    }

    throwFailures(primaryFailure, teardownFailures, "privileged membership-revocation behavior");
  });
});
