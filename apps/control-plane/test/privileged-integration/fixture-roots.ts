import type { PoolClient, QueryResultRow } from "pg";

import { asError, createMigratorPool, throwFailures } from "./support.js";

export interface PrivilegedFixtureRoots {
  readonly memberships?: readonly {
    readonly organizationId: string;
    readonly role?: "administrator" | "operator";
    readonly userId: string;
  }[];
  readonly organizations: readonly {
    readonly displayName: string;
    readonly id: string;
  }[];
  readonly users: readonly {
    readonly displayName: string;
    readonly id: string;
  }[];
}

interface FixtureRootCountRow extends QueryResultRow {
  readonly root_count: unknown;
}

async function withMigratorTransaction(
  client: PoolClient,
  operation: () => Promise<void>,
  message: string,
): Promise<void> {
  let transactionOpen = false;
  let primaryFailure: Error | undefined;
  const teardownFailures: Error[] = [];

  try {
    await client.query("BEGIN");
    transactionOpen = true;
    await operation();
    await client.query("COMMIT");
    transactionOpen = false;
  } catch (error) {
    primaryFailure = asError(error, message);
  } finally {
    if (transactionOpen) {
      try {
        await client.query("ROLLBACK");
      } catch (error) {
        teardownFailures.push(asError(error, `${message} rollback failed`));
      }
    }
  }

  throwFailures(primaryFailure, teardownFailures, message);
}

async function withMigratorClient(operation: (client: PoolClient) => Promise<void>): Promise<void> {
  const pool = createMigratorPool();
  let client: PoolClient | undefined;
  let primaryFailure: Error | undefined;
  const teardownFailures: Error[] = [];

  try {
    client = await pool.connect();
    await operation(client);
  } catch (error) {
    primaryFailure = asError(error, "privileged fixture operation failed");
  } finally {
    if (client !== undefined) {
      try {
        if (primaryFailure === undefined) {
          client.release();
        } else {
          (client as unknown as { release(error?: Error | boolean): void }).release(true);
        }
      } catch (error) {
        teardownFailures.push(
          asError(error, "privileged fixture migrator connection release failed"),
        );
      }
    }
    try {
      await pool.end();
    } catch (error) {
      teardownFailures.push(asError(error, "privileged fixture migrator pool shutdown failed"));
    }
  }

  throwFailures(primaryFailure, teardownFailures, "privileged fixture operation");
}

export async function provisionFixtureRoots(roots: PrivilegedFixtureRoots): Promise<void> {
  await withMigratorClient(async (client) => {
    await withMigratorTransaction(
      client,
      async () => {
        for (const organization of roots.organizations) {
          await client.query(
            "INSERT INTO remoteops.organizations (id, display_name) VALUES ($1, $2)",
            [organization.id, organization.displayName],
          );
        }
        for (const user of roots.users) {
          await client.query("INSERT INTO remoteops.users (id, display_name) VALUES ($1, $2)", [
            user.id,
            user.displayName,
          ]);
        }
        for (const membership of roots.memberships ?? []) {
          await client.query(
            "INSERT INTO remoteops.organization_memberships (organization_id, user_id, role) VALUES ($1, $2, $3)",
            [membership.organizationId, membership.userId, membership.role ?? "administrator"],
          );
        }
      },
      "privileged fixture root provisioning",
    );
  });
}

async function verifyFixtureRootsAbsent(
  client: PoolClient,
  roots: PrivilegedFixtureRoots,
): Promise<void> {
  const organizationIds = roots.organizations.map((organization) => organization.id);
  const userIds = roots.users.map((user) => user.id);
  const result = await client.query<FixtureRootCountRow>(
    `SELECT count(*)::text AS root_count
     FROM (
       SELECT id FROM remoteops.organizations WHERE id = ANY($1::uuid[])
       UNION ALL
       SELECT id FROM remoteops.users WHERE id = ANY($2::uuid[])
       UNION ALL
       SELECT organization_id
       FROM remoteops.organization_memberships
       WHERE organization_id = ANY($1::uuid[]) OR user_id = ANY($2::uuid[])
     ) AS fixture_roots`,
    [organizationIds, userIds],
  );

  if (result.rows.length !== 1 || result.rows[0]?.root_count !== "0") {
    throw new Error("privileged fixture roots remain after cleanup");
  }
}

export async function removeFixtureRoots(roots: PrivilegedFixtureRoots): Promise<void> {
  const organizationIds = roots.organizations.map((organization) => organization.id);
  const userIds = roots.users.map((user) => user.id);
  let primaryFailure: Error | undefined;
  const teardownFailures: Error[] = [];

  try {
    await withMigratorClient(async (client) => {
      await withMigratorTransaction(
        client,
        async () => {
          await client.query(
            `DELETE FROM remoteops.organization_memberships
             WHERE organization_id = ANY($1::uuid[]) OR user_id = ANY($2::uuid[])`,
            [organizationIds, userIds],
          );
          await client.query("DELETE FROM remoteops.users WHERE id = ANY($1::uuid[])", [userIds]);
          await client.query("DELETE FROM remoteops.organizations WHERE id = ANY($1::uuid[])", [
            organizationIds,
          ]);
        },
        "privileged fixture root cleanup",
      );
    });
  } catch (error) {
    primaryFailure = asError(error, "privileged fixture root cleanup failed");
  }

  try {
    await withMigratorClient(async (client) => verifyFixtureRootsAbsent(client, roots));
  } catch (error) {
    teardownFailures.push(asError(error, "privileged fixture root absence verification failed"));
  }

  throwFailures(primaryFailure, teardownFailures, "privileged fixture root cleanup");
}
