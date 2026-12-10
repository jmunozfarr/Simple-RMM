import { randomUUID } from "node:crypto";

import type { Pool, PoolClient } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { createRuntimePool } from "../../src/database/runtime-pool.js";

import { provisionFixtureRoots, removeFixtureRoots } from "./fixture-roots.js";
import {
  asError,
  expectRejectedWithinSavepoint,
  rollbackAndRelease,
  throwFailures,
} from "./support.js";

async function expectFixtureAbsent(
  pool: Pool,
  roots: {
    readonly organizations: readonly { readonly displayName: string; readonly id: string }[];
    readonly users: readonly { readonly displayName: string; readonly id: string }[];
  },
  siteIds: readonly string[],
  assetIds: readonly string[],
): Promise<void> {
  const [organizations, sites, assets] = await Promise.all([
    pool.query<{ count: string }>(
      "SELECT count(*)::text AS count FROM remoteops.organizations WHERE id = ANY($1::uuid[])",
      [roots.organizations.map((organization) => organization.id)],
    ),
    pool.query<{ count: string }>(
      "SELECT count(*)::text AS count FROM remoteops.sites WHERE id = ANY($1::uuid[])",
      [siteIds],
    ),
    pool.query<{ count: string }>(
      "SELECT count(*)::text AS count FROM remoteops.assets WHERE id = ANY($1::uuid[])",
      [assetIds],
    ),
  ]);
  expect(organizations.rows[0]?.count).toBe("0");
  expect(sites.rows[0]?.count).toBe("0");
  expect(assets.rows[0]?.count).toBe("0");
}

describe("inventory schema boundary", () => {
  let pool: Pool | undefined;

  beforeAll(() => {
    pool = createRuntimePool();
  });

  afterAll(async () => {
    await pool?.end();
  });

  it("allows unassigned assets while rejecting a site from another organization", async () => {
    const testPool = pool;
    if (testPool === undefined) {
      throw new Error("the integration database pool was not initialized");
    }

    const organizationAId = randomUUID();
    const organizationBId = randomUUID();
    const siteAId = randomUUID();
    const assignedAssetId = randomUUID();
    const unassignedAssetId = randomUUID();
    const crossOrganizationAssetId = randomUUID();
    const roots = {
      organizations: [
        { displayName: "Inventory organization A", id: organizationAId },
        { displayName: "Inventory organization B", id: organizationBId },
      ],
      users: [],
    };
    let client: PoolClient | undefined;
    let transactionOpen = false;
    let primaryFailure: Error | undefined;
    const teardownFailures: Error[] = [];

    try {
      client = await testPool.connect();
      const transactionClient = client;
      await provisionFixtureRoots(roots);
      await transactionClient.query("BEGIN");
      transactionOpen = true;
      await transactionClient.query(
        `INSERT INTO remoteops.sites (id, organization_id, display_name)
         VALUES ($1, $2, $3)`,
        [siteAId, organizationAId, "Site A"],
      );
      await transactionClient.query(
        `INSERT INTO remoteops.assets (id, organization_id, site_id, display_name)
         VALUES ($1, $2, $3, $4), ($5, $6, NULL, $7)`,
        [
          assignedAssetId,
          organizationAId,
          siteAId,
          "Assigned asset",
          unassignedAssetId,
          organizationAId,
          "Unassigned asset",
        ],
      );
      await expectRejectedWithinSavepoint(transactionClient, async () =>
        transactionClient.query(
          `INSERT INTO remoteops.assets (id, organization_id, site_id, display_name)
           VALUES ($1, $2, $3, $4)`,
          [crossOrganizationAssetId, organizationBId, siteAId, "Cross-organization asset"],
        ),
      );

      const assets = await transactionClient.query<{ id: string; site_id: string | null }>(
        "SELECT id, site_id FROM remoteops.assets WHERE id = ANY($1::uuid[]) ORDER BY id",
        [[assignedAssetId, unassignedAssetId]],
      );
      expect(assets.rows).toEqual(
        expect.arrayContaining([
          { id: assignedAssetId, site_id: siteAId },
          { id: unassignedAssetId, site_id: null },
        ]),
      );

      await transactionClient.query("ROLLBACK");
      transactionOpen = false;
    } catch (error) {
      primaryFailure = asError(error, "inventory schema behavior failed");
    } finally {
      await rollbackAndRelease(client, transactionOpen, teardownFailures);
      try {
        await removeFixtureRoots(roots);
      } catch (error) {
        teardownFailures.push(asError(error, "inventory schema fixture root cleanup failed"));
      }
      try {
        await expectFixtureAbsent(
          testPool,
          roots,
          [siteAId],
          [assignedAssetId, unassignedAssetId, crossOrganizationAssetId],
        );
      } catch (error) {
        teardownFailures.push(
          asError(error, "inventory schema fixture absence verification failed"),
        );
      }
    }

    throwFailures(primaryFailure, teardownFailures, "inventory schema behavior");
  });
});
