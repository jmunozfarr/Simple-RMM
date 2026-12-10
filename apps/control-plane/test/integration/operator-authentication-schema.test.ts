import type { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { createRuntimePool } from "../../src/database/runtime-pool.js";

describe("operator authentication schema boundary", () => {
  let pool: Pool | undefined;

  beforeAll(() => {
    pool = createRuntimePool();
  });

  afterAll(async () => {
    await pool?.end();
  });

  it("provides the three authentication relations", async () => {
    const testPool = pool;
    if (testPool === undefined) {
      throw new Error("the integration database pool was not initialized");
    }

    const relations = await testPool.query<{
      identity_relation: string | null;
      session_relation: string | null;
      transaction_relation: string | null;
    }>(
      `SELECT
         to_regclass('remoteops.operator_identities')::text AS identity_relation,
         to_regclass('remoteops.operator_sessions')::text AS session_relation,
         to_regclass('remoteops.operator_authentication_transactions')::text
           AS transaction_relation`,
    );

    expect(relations.rows).toEqual([
      {
        identity_relation: "remoteops.operator_identities",
        session_relation: "remoteops.operator_sessions",
        transaction_relation: "remoteops.operator_authentication_transactions",
      },
    ]);
  });

  it("keeps runtime unable to create relations in the authentication schema", async () => {
    const testPool = pool;
    if (testPool === undefined) {
      throw new Error("the integration database pool was not initialized");
    }

    const privileges = await testPool.query<{ runtime_can_create_in_remoteops: boolean }>(
      `SELECT has_schema_privilege(
         'remoteops_runtime',
         'remoteops',
         'CREATE'
       ) AS runtime_can_create_in_remoteops`,
    );

    expect(privileges.rows).toEqual([{ runtime_can_create_in_remoteops: false }]);
  });
});
