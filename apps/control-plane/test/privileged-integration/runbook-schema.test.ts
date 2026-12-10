import type { PoolClient, QueryResultRow } from "pg";
import { afterAll, describe, expect, it } from "vitest";

import { createRuntimePool } from "../../src/database/runtime-pool.js";

import { createMigratorPool } from "./support.js";

interface RelationRow extends QueryResultRow {
  readonly relation_name: string | null;
}

interface PrivilegeRow extends QueryResultRow {
  readonly column_name: string;
  readonly privilege_type: string;
  readonly table_name: string;
}

interface OwnerRow extends QueryResultRow {
  readonly owner_name: string;
  readonly table_name: string;
}

async function expectSqlState(
  client: PoolClient,
  statement: string,
  values: readonly unknown[],
  expectedCode: string,
): Promise<void> {
  await client.query("SAVEPOINT expected_runbook_failure");
  try {
    await expect(client.query(statement, [...values])).rejects.toMatchObject({
      code: expectedCode,
    });
  } finally {
    await client.query("ROLLBACK TO SAVEPOINT expected_runbook_failure");
    await client.query("RELEASE SAVEPOINT expected_runbook_failure");
  }
}

async function rollbackQuietly(client: PoolClient): Promise<void> {
  try {
    await client.query("ROLLBACK");
  } catch {
    // Preserve the primary assertion or setup failure.
  }
}

const definitionId = "11111111-1111-4111-8111-111111111111";
const secondDefinitionId = "22222222-2222-4222-8222-222222222222";

async function seedRegistry(client: PoolClient): Promise<void> {
  await client.query(
    `INSERT INTO remoteops.runbook_operation_registry (operation_key, revision)
     VALUES ('collect-service-health', 1)`,
  );
  await client.query(
    `INSERT INTO remoteops.runbook_input_contract_registry (contract_key, revision)
     VALUES ('collect-service-health-input', 1)`,
  );
  await client.query(
    `INSERT INTO remoteops.runbook_result_contract_registry (contract_key, revision)
     VALUES ('collect-service-health-result', 1)`,
  );
}

async function insertDefinition(client: PoolClient, id = definitionId): Promise<void> {
  await client.query(
    `INSERT INTO remoteops.runbook_definitions (id, runbook_key)
     VALUES ($1, $2)`,
    [id, id === definitionId ? "collect-service-health" : "second-service-health"],
  );
}

async function insertVersion(
  client: PoolClient,
  version: number,
  runbookId = definitionId,
): Promise<void> {
  await client.query(
    `INSERT INTO remoteops.runbook_versions (
       runbook_id,
       version,
       schema_version,
       operation_key,
       operation_revision,
       input_contract_key,
       input_contract_revision,
       result_contract_key,
       result_contract_revision,
       title,
       summary,
       approval_required
     )
     VALUES ($1, $2, 1, 'collect-service-health', 1,
             'collect-service-health-input', 1,
             'collect-service-health-result', 1,
             'Collect service health', 'Collect bounded service health facts', true)`,
    [runbookId, version],
  );
}

async function insertEligibility(
  client: PoolClient,
  version: number,
  runbookId = definitionId,
): Promise<void> {
  await client.query(
    `INSERT INTO remoteops.runbook_version_eligibility (
       runbook_id, version, state
     ) VALUES ($1, $2, 'active')`,
    [runbookId, version],
  );
}

describe.sequential("versioned runbook catalogue schema", () => {
  const runtimePool = createRuntimePool();
  const migratorPool = createMigratorPool();

  afterAll(async () => {
    await Promise.all([runtimePool.end(), migratorPool.end()]);
  });

  it("creates an empty closed catalogue with exact runtime read-only privileges", async () => {
    const relationNames = [
      "runbook_definitions",
      "runbook_input_contract_registry",
      "runbook_operation_registry",
      "runbook_result_contract_registry",
      "runbook_version_eligibility",
      "runbook_versions",
    ];
    const relations = await runtimePool.query<RelationRow>(
      `SELECT to_regclass('remoteops.' || relation_name)::text AS relation_name
       FROM unnest($1::text[]) AS relation_name
       ORDER BY relation_name`,
      [relationNames],
    );

    expect(relations.rows).toEqual(
      relationNames.map((name) => ({ relation_name: `remoteops.${name}` })),
    );

    const owners = await runtimePool.query<OwnerRow>(
      `SELECT relation.relname AS table_name,
              pg_get_userbyid(relation.relowner) AS owner_name
       FROM pg_class AS relation
       JOIN pg_namespace AS namespace ON namespace.oid = relation.relnamespace
       WHERE namespace.nspname = 'remoteops'
         AND relation.relname = ANY($1::text[])
       ORDER BY relation.relname`,
      [relationNames],
    );
    expect(owners.rows).toEqual(
      relationNames.map((tableName) => ({
        owner_name: "remoteops_migrator",
        table_name: tableName,
      })),
    );

    // Migrations publish nothing (ADR-005); `./scripts/database test` checks that on
    // a fresh database. This shared local database may also hold the synthetic
    // development runbooks (ADR-005), which are excluded by their exact identities.
    const counts = await runtimePool.query<{
      readonly row_count: string;
      readonly table_name: string;
    }>(
      `SELECT 'runbook_definitions' AS table_name, count(*)::text AS row_count
         FROM remoteops.runbook_definitions
         WHERE id <> ALL ($1::uuid[])
       UNION ALL
       SELECT 'runbook_input_contract_registry', count(*)::text
         FROM remoteops.runbook_input_contract_registry
         WHERE contract_key <> 'development-no-input'
       UNION ALL
       SELECT 'runbook_operation_registry', count(*)::text
         FROM remoteops.runbook_operation_registry
         WHERE operation_key <> 'development-simulated-operation'
       UNION ALL
       SELECT 'runbook_result_contract_registry', count(*)::text
         FROM remoteops.runbook_result_contract_registry
         WHERE contract_key <> 'development-simulated-result'
       UNION ALL
       SELECT 'runbook_version_eligibility', count(*)::text
         FROM remoteops.runbook_version_eligibility
         WHERE runbook_id <> ALL ($1::uuid[])
       UNION ALL
       SELECT 'runbook_versions', count(*)::text
         FROM remoteops.runbook_versions
         WHERE runbook_id <> ALL ($1::uuid[])
       ORDER BY table_name`,
      [["5eed0000-0000-4000-8000-00000000c001", "5eed0000-0000-4000-8000-00000000c002"]],
    );
    expect(counts.rows).toEqual(
      relationNames.map((tableName) => ({ row_count: "0", table_name: tableName })),
    );

    const privileges = await runtimePool.query<PrivilegeRow>(
      `SELECT table_name, privilege_type, column_name
       FROM information_schema.column_privileges
       WHERE table_schema = 'remoteops'
         AND table_name = ANY($1::text[])
         AND grantee = current_user
       ORDER BY table_name, privilege_type, column_name`,
      [relationNames],
    );
    const expectedColumns: Readonly<Record<string, readonly string[]>> = {
      runbook_definitions: ["id", "runbook_key"],
      runbook_input_contract_registry: ["contract_key", "revision"],
      runbook_operation_registry: ["operation_key", "revision"],
      runbook_result_contract_registry: ["contract_key", "revision"],
      runbook_version_eligibility: [
        "runbook_id",
        "state",
        "version",
        "withdrawal_reason",
        "withdrawn_at",
      ],
      runbook_versions: [
        "approval_required",
        "input_contract_key",
        "input_contract_revision",
        "operation_key",
        "operation_revision",
        "published_at",
        "result_contract_key",
        "result_contract_revision",
        "runbook_id",
        "schema_version",
        "summary",
        "title",
        "version",
      ],
    };
    expect(privileges.rows).toEqual(
      relationNames.flatMap((tableName) =>
        (expectedColumns[tableName] ?? []).map((columnName) => ({
          column_name: columnName,
          privilege_type: "SELECT",
          table_name: tableName,
        })),
      ),
    );

    for (const relationName of relationNames) {
      const mutationPrivileges = await runtimePool.query<{
        readonly can_delete: boolean;
        readonly can_insert: boolean;
        readonly can_truncate: boolean;
        readonly can_update: boolean;
      }>(
        `SELECT has_table_privilege(current_user, $1, 'DELETE') AS can_delete,
                has_table_privilege(current_user, $1, 'INSERT') AS can_insert,
                has_table_privilege(current_user, $1, 'TRUNCATE') AS can_truncate,
                has_table_privilege(current_user, $1, 'UPDATE') AS can_update`,
        [`remoteops.${relationName}`],
      );
      expect(mutationPrivileges.rows).toEqual([
        { can_delete: false, can_insert: false, can_truncate: false, can_update: false },
      ]);
    }

    for (const functionName of [
      "remoteops.enforce_runbook_eligibility_transition()",
      "remoteops.prepare_runbook_version_insert()",
      "remoteops.reject_runbook_catalog_mutation()",
    ]) {
      const executePrivilege = await runtimePool.query<{ readonly can_execute: boolean }>(
        "SELECT has_function_privilege(current_user, $1, 'EXECUTE') AS can_execute",
        [functionName],
      );
      expect(executePrivilege.rows).toEqual([{ can_execute: false }]);
    }
  });

  it("requires closed registries and atomic active eligibility for each published version", async () => {
    const client = await migratorPool.connect();
    try {
      await client.query("BEGIN");
      await seedRegistry(client);
      await insertDefinition(client);

      await expectSqlState(
        client,
        `INSERT INTO remoteops.runbook_versions (
           runbook_id, version, schema_version,
           operation_key, operation_revision,
           input_contract_key, input_contract_revision,
           result_contract_key, result_contract_revision,
           title, summary, approval_required
         ) VALUES ($1, 1, 1, 'unknown-operation', 1,
                   'collect-service-health-input', 1,
                   'collect-service-health-result', 1,
                   'Unknown', 'Unknown operation must fail closed', false)`,
        [definitionId],
        "23503",
      );

      await insertVersion(client, 1);
      await client.query("SET CONSTRAINTS ALL IMMEDIATE").then(
        () => {
          throw new Error(
            "a version without active eligibility unexpectedly committed its constraints",
          );
        },
        async (error: unknown) => {
          expect(error).toMatchObject({ code: "23503" });
          await client.query("ROLLBACK");
        },
      );

      await client.query("BEGIN");
      await seedRegistry(client);
      await insertDefinition(client);
      await insertVersion(client, 1);
      await insertEligibility(client, 1);
      await client.query("SET CONSTRAINTS ALL IMMEDIATE");

      const published = await client.query<{
        readonly approval_required: boolean;
        readonly published_at: Date;
        readonly state: string;
      }>(
        `SELECT version.approval_required, version.published_at, eligibility.state
         FROM remoteops.runbook_versions AS version
         JOIN remoteops.runbook_version_eligibility AS eligibility
           ON eligibility.runbook_id = version.runbook_id
          AND eligibility.version = version.version
         WHERE version.runbook_id = $1 AND version.version = 1`,
        [definitionId],
      );
      expect(published.rows).toHaveLength(1);
      expect(published.rows[0]).toMatchObject({
        approval_required: true,
        state: "active",
      });
      expect(published.rows[0]?.published_at).toBeInstanceOf(Date);
      await client.query("ROLLBACK");
    } finally {
      await rollbackQuietly(client);
      client.release();
    }
  });

  it("keeps definitions, registries, and published versions immutable with increasing unreused versions", async () => {
    const client = await migratorPool.connect();
    try {
      await client.query("BEGIN");
      await seedRegistry(client);
      await insertDefinition(client);
      await insertVersion(client, 1);
      await insertEligibility(client, 1);

      for (const [statement, values] of [
        [
          "UPDATE remoteops.runbook_definitions SET runbook_key = 'changed' WHERE id = $1",
          [definitionId],
        ],
        ["DELETE FROM remoteops.runbook_definitions WHERE id = $1", [definitionId]],
        [
          "UPDATE remoteops.runbook_operation_registry SET revision = 2 WHERE operation_key = 'collect-service-health' AND revision = 1",
          [],
        ],
        [
          "DELETE FROM remoteops.runbook_input_contract_registry WHERE contract_key = 'collect-service-health-input' AND revision = 1",
          [],
        ],
        [
          "UPDATE remoteops.runbook_versions SET title = 'Changed' WHERE runbook_id = $1 AND version = 1",
          [definitionId],
        ],
        [
          "DELETE FROM remoteops.runbook_versions WHERE runbook_id = $1 AND version = 1",
          [definitionId],
        ],
      ] as const) {
        await expectSqlState(client, statement, values, "P0001");
      }

      await insertVersion(client, 3);
      await insertEligibility(client, 3);
      await expectSqlState(
        client,
        `INSERT INTO remoteops.runbook_versions (
           runbook_id, version, schema_version,
           operation_key, operation_revision,
           input_contract_key, input_contract_revision,
           result_contract_key, result_contract_revision,
           title, summary, approval_required
         ) VALUES ($1, 2, 1, 'collect-service-health', 1,
                   'collect-service-health-input', 1,
                   'collect-service-health-result', 1,
                   'Late version', 'A lower version cannot be inserted later', false)`,
        [definitionId],
        "P0001",
      );
      await expectSqlState(
        client,
        `INSERT INTO remoteops.runbook_versions (
           runbook_id, version, schema_version,
           operation_key, operation_revision,
           input_contract_key, input_contract_revision,
           result_contract_key, result_contract_revision,
           title, summary, approval_required
         ) VALUES ($1, 0, 1, 'collect-service-health', 1,
                   'collect-service-health-input', 1,
                   'collect-service-health-result', 1,
                   'Invalid version', 'Version zero is invalid', false)`,
        [definitionId],
        "P0001",
      );
      await client.query("ROLLBACK");
    } finally {
      await rollbackQuietly(client);
      client.release();
    }
  });

  it("allows only one database-timestamped active-to-withdrawn eligibility transition", async () => {
    const client = await migratorPool.connect();
    try {
      await client.query("BEGIN");
      await seedRegistry(client);
      await insertDefinition(client);
      await insertVersion(client, 1);
      await insertEligibility(client, 1);

      await expectSqlState(
        client,
        `UPDATE remoteops.runbook_version_eligibility
         SET state = 'withdrawn', withdrawal_reason = $2
         WHERE runbook_id = $1 AND version = 1`,
        [definitionId, "x".repeat(1_025)],
        "P0001",
      );

      await client.query(
        `UPDATE remoteops.runbook_version_eligibility
         SET state = 'withdrawn', withdrawal_reason = 'Unsafe operation contract'
         WHERE runbook_id = $1 AND version = 1`,
        [definitionId],
      );
      const withdrawn = await client.query<{
        readonly state: string;
        readonly withdrawal_reason: string;
        readonly withdrawn_at: Date;
      }>(
        `SELECT state, withdrawn_at, withdrawal_reason
         FROM remoteops.runbook_version_eligibility
         WHERE runbook_id = $1 AND version = 1`,
        [definitionId],
      );
      expect(withdrawn.rows).toHaveLength(1);
      expect(withdrawn.rows[0]).toMatchObject({
        state: "withdrawn",
        withdrawal_reason: "Unsafe operation contract",
      });
      expect(withdrawn.rows[0]?.withdrawn_at).toBeInstanceOf(Date);

      await expectSqlState(
        client,
        `UPDATE remoteops.runbook_version_eligibility
         SET state = 'active', withdrawn_at = NULL, withdrawal_reason = NULL
         WHERE runbook_id = $1 AND version = 1`,
        [definitionId],
        "P0001",
      );
      await expectSqlState(
        client,
        `UPDATE remoteops.runbook_version_eligibility
         SET withdrawal_reason = 'Rewritten history'
         WHERE runbook_id = $1 AND version = 1`,
        [definitionId],
        "P0001",
      );
      await expectSqlState(
        client,
        "DELETE FROM remoteops.runbook_version_eligibility WHERE runbook_id = $1 AND version = 1",
        [definitionId],
        "P0001",
      );
      await client.query("ROLLBACK");
    } finally {
      await rollbackQuietly(client);
      client.release();
    }
  });

  it("rejects shape-invalid and oversized registry, definition, version, and contract data", async () => {
    const client = await migratorPool.connect();
    try {
      await client.query("BEGIN");
      await expectSqlState(
        client,
        `INSERT INTO remoteops.runbook_operation_registry (operation_key, revision)
         VALUES ($1, 1)`,
        ["x".repeat(129)],
        "23514",
      );
      await expectSqlState(
        client,
        `INSERT INTO remoteops.runbook_input_contract_registry (contract_key, revision)
         VALUES ('invalid contract', 1)`,
        [],
        "23514",
      );
      await expectSqlState(
        client,
        `INSERT INTO remoteops.runbook_result_contract_registry (contract_key, revision)
         VALUES ('valid-contract', 0)`,
        [],
        "23514",
      );

      await seedRegistry(client);
      await expectSqlState(
        client,
        "INSERT INTO remoteops.runbook_definitions (id, runbook_key) VALUES ($1, 'Invalid Key')",
        [secondDefinitionId],
        "23514",
      );
      await expectSqlState(
        client,
        "INSERT INTO remoteops.runbook_definitions (id, runbook_key) VALUES ($1, $2)",
        [secondDefinitionId, `r${"x".repeat(128)}`],
        "23514",
      );
      await insertDefinition(client);

      for (const invalid of [
        { schemaVersion: 0, summary: "Valid summary", title: "Valid title" },
        { schemaVersion: 1, summary: "Valid summary", title: "x".repeat(201) },
        { schemaVersion: 1, summary: "x".repeat(2_001), title: "Valid title" },
        { schemaVersion: 1, summary: "Valid summary", title: " padded title " },
      ]) {
        await expectSqlState(
          client,
          `INSERT INTO remoteops.runbook_versions (
             runbook_id, version, schema_version,
             operation_key, operation_revision,
             input_contract_key, input_contract_revision,
             result_contract_key, result_contract_revision,
             title, summary, approval_required
           ) VALUES ($1, 1, $2, 'collect-service-health', 1,
                     'collect-service-health-input', 1,
                     'collect-service-health-result', 1,
                     $3, $4, false)`,
          [definitionId, invalid.schemaVersion, invalid.title, invalid.summary],
          "23514",
        );
      }

      for (const [inputContract, resultContract] of [
        ["unknown-input", "collect-service-health-result"],
        ["collect-service-health-input", "unknown-result"],
      ] as const) {
        await expectSqlState(
          client,
          `INSERT INTO remoteops.runbook_versions (
             runbook_id, version, schema_version,
             operation_key, operation_revision,
             input_contract_key, input_contract_revision,
             result_contract_key, result_contract_revision,
             title, summary, approval_required
           ) VALUES ($1, 1, 1, 'collect-service-health', 1,
                     $2, 1, $3, 1, 'Valid title', 'Valid summary', false)`,
          [definitionId, inputContract, resultContract],
          "23503",
        );
      }

      await client.query("ROLLBACK");
    } finally {
      await rollbackQuietly(client);
      client.release();
    }
  });

  it("cannot represent arbitrary executable or ad-hoc code properties", async () => {
    const client = await migratorPool.connect();
    try {
      await client.query("BEGIN");
      await seedRegistry(client);
      await insertDefinition(client);
      await insertDefinition(client, secondDefinitionId);

      for (const forbiddenColumn of [
        "command",
        "script",
        "shell",
        "argv",
        "environment",
        "upload_url",
        "artifact_url",
        "manifest",
        "steps",
        "payload",
        "json_schema",
        "extra_property",
      ]) {
        await expectSqlState(
          client,
          `INSERT INTO remoteops.runbook_versions (runbook_id, version, ${forbiddenColumn})
           VALUES ($1, 1, 'forbidden')`,
          [secondDefinitionId],
          "42703",
        );
      }

      await client.query("ROLLBACK");
    } finally {
      await rollbackQuietly(client);
      client.release();
    }
  });
});
