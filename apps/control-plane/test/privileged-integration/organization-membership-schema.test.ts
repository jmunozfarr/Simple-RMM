import { randomUUID } from "node:crypto";

import type { Pool, PoolClient } from "pg";
import { describe, expect, it } from "vitest";

import { createRuntimePool } from "../../src/database/runtime-pool.js";

import { recoverFixtureCleanupClient } from "./fixture-client-recovery.js";
import {
  asError,
  createMigratorPool,
  expectRejectedWithinSavepoint,
  throwFailures,
} from "./support.js";

async function expectAbsent(
  client: PoolClient,
  organizationIds: readonly string[],
  userIds: readonly string[],
): Promise<void> {
  const organizations = await client.query<{ count: string }>(
    "SELECT count(*)::text AS count FROM remoteops.organizations WHERE id = ANY($1::uuid[])",
    [organizationIds],
  );
  const users = await client.query<{ count: string }>(
    "SELECT count(*)::text AS count FROM remoteops.users WHERE id = ANY($1::uuid[])",
    [userIds],
  );
  const memberships = await client.query<{ count: string }>(
    `SELECT count(*)::text AS count
     FROM remoteops.organization_memberships
     WHERE organization_id = ANY($1::uuid[]) OR user_id = ANY($2::uuid[])`,
    [organizationIds, userIds],
  );

  expect(organizations.rows[0]?.count).toBe("0");
  expect(users.rows[0]?.count).toBe("0");
  expect(memberships.rows[0]?.count).toBe("0");
}

async function cleanup(
  client: PoolClient,
  organizationIds: readonly string[],
  userIds: readonly string[],
): Promise<void> {
  let transactionOpen = false;
  let primaryFailure: Error | undefined;
  const rollbackFailures: Error[] = [];

  try {
    await client.query("BEGIN");
    transactionOpen = true;
    await client.query(
      `DELETE FROM remoteops.organization_memberships
       WHERE organization_id = ANY($1::uuid[]) OR user_id = ANY($2::uuid[])`,
      [organizationIds, userIds],
    );
    await client.query("DELETE FROM remoteops.users WHERE id = ANY($1::uuid[])", [userIds]);
    await client.query("DELETE FROM remoteops.organizations WHERE id = ANY($1::uuid[])", [
      organizationIds,
    ]);
    await client.query("COMMIT");
    transactionOpen = false;
  } catch (error) {
    primaryFailure = asError(error, "exact privileged fixture cleanup failed");
  } finally {
    if (transactionOpen) {
      try {
        await client.query("ROLLBACK");
      } catch (error) {
        rollbackFailures.push(asError(error, "exact privileged fixture cleanup rollback failed"));
      }
    }
  }

  throwFailures(primaryFailure, rollbackFailures, "exact privileged fixture cleanup");
}

describe("organization and membership provisioning boundary", () => {
  it("lets only the migrator create organizations, users and memberships, which the runtime reads", async () => {
    let runtimeDatabase: Pool | undefined;
    let privilegedDatabase: Pool | undefined;
    let runtimeClient: PoolClient | undefined;
    let migratorClient: PoolClient | undefined;
    let migratorTransactionOpen = false;
    let committedRoots = false;
    const organizationIds: string[] = [];
    const userIds: string[] = [];
    let primaryFailure: Error | undefined;
    const teardownFailures: Error[] = [];

    try {
      runtimeDatabase = createRuntimePool();
      privilegedDatabase = createMigratorPool();
      const runtimeConnection = await runtimeDatabase.connect();
      runtimeClient = runtimeConnection;
      const migratorConnection = await privilegedDatabase.connect();
      migratorClient = migratorConnection;

      const firstOrganizationId = randomUUID();
      const secondOrganizationId = randomUUID();
      const globalUserId = randomUUID();
      const secondOrganizationUserId = randomUUID();
      organizationIds.push(firstOrganizationId, secondOrganizationId);
      userIds.push(globalUserId, secondOrganizationUserId);

      await migratorConnection.query("BEGIN");
      migratorTransactionOpen = true;
      await migratorConnection.query(
        `INSERT INTO remoteops.organizations (id, display_name)
         VALUES ($1, 'First organization'), ($2, 'Second organization')`,
        organizationIds,
      );
      await migratorConnection.query(
        `INSERT INTO remoteops.users (id, display_name)
         VALUES ($1, 'Global user'), ($2, 'Second organization user')`,
        userIds,
      );
      await migratorConnection.query(
        `INSERT INTO remoteops.organization_memberships (organization_id, user_id, role)
         VALUES ($1, $3, 'administrator'), ($2, $3, 'administrator'), ($2, $4, 'administrator')`,
        [firstOrganizationId, secondOrganizationId, globalUserId, secondOrganizationUserId],
      );

      await expectRejectedWithinSavepoint(migratorConnection, async () =>
        migratorConnection.query(
          "INSERT INTO remoteops.organization_memberships (organization_id, user_id, role) VALUES ($1, $2, 'administrator')",
          [firstOrganizationId, globalUserId],
        ),
      );
      await expectRejectedWithinSavepoint(migratorConnection, async () =>
        migratorConnection.query(
          "INSERT INTO remoteops.organization_memberships (organization_id, user_id, role) VALUES ($1, $2, 'administrator')",
          [randomUUID(), globalUserId],
        ),
      );
      await expectRejectedWithinSavepoint(migratorConnection, async () =>
        migratorConnection.query(
          "INSERT INTO remoteops.organization_memberships (organization_id, user_id, role) VALUES ($1, $2, 'administrator')",
          [firstOrganizationId, randomUUID()],
        ),
      );
      await migratorConnection.query("COMMIT");
      migratorTransactionOpen = false;
      committedRoots = true;

      const memberships = await runtimeConnection.query<{
        organization_id: string;
        user_id: string;
      }>(
        `SELECT organization_id, user_id
         FROM remoteops.organization_memberships
         WHERE organization_id = ANY($1::uuid[])`,
        [organizationIds],
      );
      expect(memberships.rows).toHaveLength(3);
      expect(memberships.rows).toEqual(
        expect.arrayContaining([
          { organization_id: firstOrganizationId, user_id: globalUserId },
          { organization_id: secondOrganizationId, user_id: globalUserId },
          { organization_id: secondOrganizationId, user_id: secondOrganizationUserId },
        ]),
      );

      await expect(
        runtimeConnection.query(
          "INSERT INTO remoteops.organizations (id, display_name) VALUES ($1, $2)",
          [randomUUID(), "Runtime organization insertion attempt"],
        ),
      ).rejects.toThrow(/permission denied/i);
      await expect(
        runtimeConnection.query("INSERT INTO remoteops.users (id, display_name) VALUES ($1, $2)", [
          randomUUID(),
          "Runtime user insertion attempt",
        ]),
      ).rejects.toThrow(/permission denied/i);
      await expect(
        runtimeConnection.query(
          "INSERT INTO remoteops.organization_memberships (organization_id, user_id, role) VALUES ($1, $2, 'administrator')",
          [firstOrganizationId, globalUserId],
        ),
      ).rejects.toThrow(/permission denied/i);
      await expect(
        runtimeConnection.query("UPDATE remoteops.organizations SET display_name = $1", [
          "not permitted",
        ]),
      ).rejects.toThrow();
      await expect(
        runtimeConnection.query("DELETE FROM remoteops.organizations"),
      ).rejects.toThrow();
      await expect(
        runtimeConnection.query("CREATE TABLE remoteops.runtime_ddl_denial_probe (id integer)"),
      ).rejects.toThrow();
    } catch (error) {
      primaryFailure = asError(error, "organization and membership provisioning boundary failed");
    } finally {
      let cleanupClient = migratorClient;
      if (migratorClient !== undefined && migratorTransactionOpen) {
        try {
          await migratorClient.query("ROLLBACK");
          migratorTransactionOpen = false;
        } catch (error) {
          teardownFailures.push(asError(error, "migrator provisioning rollback failed"));
          const failedMigratorClient = migratorClient;
          migratorClient = undefined;
          cleanupClient = undefined;
          if (privilegedDatabase !== undefined) {
            const recovery = await recoverFixtureCleanupClient<PoolClient>(
              failedMigratorClient,
              privilegedDatabase,
            );
            teardownFailures.push(...recovery.failures);
            cleanupClient = recovery.client;
          } else {
            teardownFailures.push(
              new Error("migrator recovery pool was unavailable for exact fixture cleanup"),
            );
          }
        }
      }
      const hasFixtureRoots = organizationIds.length > 0 || userIds.length > 0;
      if (hasFixtureRoots) {
        if (cleanupClient === undefined) {
          teardownFailures.push(
            new Error(
              "migrator connection was unavailable for exact fixture cleanup and verification",
            ),
          );
        } else {
          if (committedRoots) {
            try {
              await cleanup(cleanupClient, organizationIds, userIds);
            } catch (error) {
              teardownFailures.push(asError(error, "exact committed-root cleanup failed"));
            }
          }
          try {
            await expectAbsent(cleanupClient, organizationIds, userIds);
          } catch (error) {
            teardownFailures.push(asError(error, "exact fixture-root absence verification failed"));
          }
        }
      }
      if (cleanupClient !== undefined && cleanupClient !== migratorClient) {
        try {
          (cleanupClient as unknown as { release(error?: Error | boolean): void }).release(true);
        } catch (error) {
          teardownFailures.push(asError(error, "migrator recovery connection release failed"));
        }
      }
      if (runtimeClient !== undefined) {
        try {
          runtimeClient.release();
        } catch (error) {
          teardownFailures.push(asError(error, "runtime connection release failed"));
        }
      }
      if (migratorClient !== undefined) {
        try {
          migratorClient.release();
        } catch (error) {
          teardownFailures.push(asError(error, "migrator connection release failed"));
        }
      }
      if (runtimeDatabase !== undefined) {
        try {
          await runtimeDatabase.end();
        } catch (error) {
          teardownFailures.push(asError(error, "runtime pool shutdown failed"));
        }
      }
      if (privilegedDatabase !== undefined) {
        try {
          await privilegedDatabase.end();
        } catch (error) {
          teardownFailures.push(asError(error, "migrator pool shutdown failed"));
        }
      }
    }

    throwFailures(
      primaryFailure,
      teardownFailures,
      "organization and membership provisioning boundary",
    );
  });
});
